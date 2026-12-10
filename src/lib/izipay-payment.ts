import { Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { fulfillPaidOrder, type FulfillOrderResult } from "@/lib/order-fulfillment"
import { decideIzipayPaidHandling } from "@/lib/izipay-paid-recovery"
import { acquireLockWithStatus, releaseLock } from "@/lib/cache"
import { sendTransactionalEmail } from "@/lib/email-provider"
import { resolveEmailBaseUrl } from "@/lib/email-url"
import {
    buildPaidWithoutTicketAlert,
    extractIzipayAuthCode,
    parseAlertRecipients,
} from "@/lib/payment-alert-email"
import { onTicketSold } from "@/lib/cached-queries"
import { isPoolBagTicketType } from "@/lib/pool-bag"
import { releaseTicketTypeDateInventory } from "@/lib/ticket-date-inventory"
import {
    buildTicketDateReservationCounts,
    getRequiredTicketDateSelections,
    usesTicketDateCapacity,
} from "@/lib/ticket-date-capacity"

type IzipayStoredSource = "db" | "ipn" | "query"

export function buildIzipayProviderResponse(
    source: "webhook" | "validate" | "redirect" | "query" | "session" | "embedded",
    data: Prisma.InputJsonValue
): Prisma.InputJsonValue {
    return {
        source,
        receivedAt: new Date().toISOString(),
        data,
    }
}

export function getIzipayStoredSource(
    providerResponse: Prisma.JsonValue | null | undefined
): IzipayStoredSource {
    if (
        providerResponse &&
        typeof providerResponse === "object" &&
        !Array.isArray(providerResponse)
    ) {
        const source = (providerResponse as Record<string, unknown>).source

        if (source === "query") {
            return "query"
        }

        if (source === "webhook" || source === "embedded") {
            return "ipn"
        }
    }

    return "db"
}

export async function resolveIzipayOrderId(orderReference: string): Promise<string | null> {
    if (!orderReference) {
        return null
    }

    const exact = await prisma.order.findUnique({
        where: { id: orderReference },
        select: { id: true },
    })

    if (exact) {
        return exact.id
    }

    const byProviderOrderNumber = await prisma.order.findFirst({
        where: { providerOrderNumber: orderReference },
        select: { id: true },
    })

    if (byProviderOrderNumber) {
        return byProviderOrderNumber.id
    }

    const matches = await prisma.order.findMany({
        where: {
            id: {
                endsWith: orderReference,
            },
        },
        select: { id: true },
        take: 2,
    })

    if (matches.length === 1) {
        return matches[0].id
    }

    return null
}

export async function storeIzipayOrderCorrelation(input: {
    orderId: string
    providerOrderNumber: string
    providerTransactionId: string
}) {
    return prisma.order.update({
        where: { id: input.orderId },
        data: {
            providerOrderNumber: input.providerOrderNumber,
            providerTransactionId: input.providerTransactionId,
            paymentSyncAttempts: 0,
            paymentLastSyncAt: null,
            paymentNeedsReview: false,
        },
        select: { id: true },
    })
}

export async function fulfillIzipayOrder(input: {
    orderId: string
    providerRef?: string
    providerResponse: Prisma.InputJsonValue
    providerOrderNumber?: string
    providerTransactionId?: string
    /**
     * true solo si la firma de Izipay del pago aprobado se verificó en ESTA
     * llamada. Habilita reactivar una orden ya cancelada (rechazo previo o
     * expiración) — ver decideIzipayPaidHandling.
     */
    signatureVerified?: boolean
}): Promise<FulfillOrderResult> {
    const current = await prisma.order.findUnique({
        where: { id: input.orderId },
        select: { status: true, orderType: true },
    })
    const handling = decideIzipayPaidHandling({
        orderStatus: current?.status,
        orderType: current?.orderType,
        signatureVerified: input.signatureVerified === true,
    })

    if (handling.allowCancelledRecovery) {
        console.warn("[izipay] pago aprobado sobre orden CANCELLED: reactivando", {
            orderId: input.orderId,
            providerOrderNumber: input.providerOrderNumber,
            providerTransactionId: input.providerTransactionId,
        })
    }

    let result: FulfillOrderResult
    try {
        result = await fulfillPaidOrder({
            orderId: input.orderId,
            providerRef: input.providerRef,
            providerResponse: input.providerResponse,
            providerOrderNumber: input.providerOrderNumber,
            providerTransactionId: input.providerTransactionId,
            allowCancelledRecovery: handling.allowCancelledRecovery,
        })
    } catch (error) {
        if (handling.flagForReviewOnFailure) {
            await flagPaidCancelledOrderForReview(input, error)
        }
        throw error
    }

    if (!result.success && handling.flagForReviewOnFailure) {
        await flagPaidCancelledOrderForReview(input, result.error)
    }

    return result
}

// Cobrado pero no se pudo emitir (sin cupo, merch, etc.): la orden sigue
// CANCELLED pero guarda el pago y sale como "Revision manual" en /admin/ingresos
// para recuperarla con fulfill-order-manual.ts o reembolsar.
async function flagPaidCancelledOrderForReview(
    input: {
        orderId: string
        providerRef?: string
        providerResponse: Prisma.InputJsonValue
        providerOrderNumber?: string
        providerTransactionId?: string
    },
    reason: unknown
) {
    console.error("[izipay] COBRADO SIN ENTRADA: pago aprobado sobre orden CANCELLED no se pudo emitir", {
        orderId: input.orderId,
        providerOrderNumber: input.providerOrderNumber,
        providerTransactionId: input.providerTransactionId,
        reason: reason instanceof Error ? reason.message : reason,
    })

    try {
        await prisma.order.updateMany({
            where: { id: input.orderId, status: "CANCELLED" },
            data: {
                paymentNeedsReview: true,
                providerResponse: input.providerResponse,
                ...(input.providerRef ? { providerRef: input.providerRef } : {}),
                ...(input.providerOrderNumber
                    ? { providerOrderNumber: input.providerOrderNumber }
                    : {}),
                ...(input.providerTransactionId
                    ? { providerTransactionId: input.providerTransactionId }
                    : {}),
            },
        })
    } catch (flagError) {
        console.error("[izipay] no se pudo marcar la orden para revisión", {
            orderId: input.orderId,
            flagError,
        })
    }

    try {
        await notifyTeamPaidWithoutTicket(input, reason)
    } catch (alertError) {
        // El aviso nunca debe romper el manejo del pago.
        console.error("[izipay] no se pudo enviar el aviso de cobrado sin entrada", {
            orderId: input.orderId,
            alertError,
        })
    }
}

// Izipay reintenta el aviso (IPN) varias veces cuando respondemos error: un
// solo correo por orden durante 7 días.
const PAID_WITHOUT_TICKET_ALERT_TTL_SECONDS = 7 * 24 * 60 * 60

// Destinatarios: PAYMENT_ALERT_EMAILS (coma o ;) si está definida; si no, todos
// los usuarios ADMIN y TREASURY (se administran desde el panel, sin tocar código).
async function resolvePaymentAlertRecipients(): Promise<string[]> {
    const configured = parseAlertRecipients(process.env.PAYMENT_ALERT_EMAILS)
    if (configured.length > 0) {
        return configured
    }
    const staff = await prisma.user.findMany({
        where: { role: { in: ["ADMIN", "TREASURY"] } },
        select: { email: true },
    })
    return parseAlertRecipients(staff.map((user) => user.email).join(","))
}

async function notifyTeamPaidWithoutTicket(
    input: {
        orderId: string
        providerResponse: Prisma.InputJsonValue
        providerOrderNumber?: string
        providerTransactionId?: string
    },
    reason: unknown
) {
    const dedup = await acquireLockWithStatus(
        `alert:paid-without-ticket:${input.orderId}`,
        PAID_WITHOUT_TICKET_ALERT_TTL_SECONDS
    )
    // "busy" = ya se avisó. Si el lock no está disponible, mejor un correo
    // repetido que ninguno.
    if (dedup === "busy") {
        return
    }

    const recipients = await resolvePaymentAlertRecipients()
    if (recipients.length === 0) {
        console.error("[izipay] aviso cobrado sin entrada: no hay destinatarios (PAYMENT_ALERT_EMAILS ni usuarios ADMIN/TREASURY)", {
            orderId: input.orderId,
        })
        return
    }

    const order = await prisma.order.findUnique({
        where: { id: input.orderId },
        select: {
            totalAmount: true,
            buyerName: true,
            buyerEmail: true,
            buyerPhone: true,
            user: { select: { name: true, email: true, phone: true } },
            orderItems: {
                select: {
                    quantity: true,
                    ticketType: { select: { name: true, event: { select: { title: true } } } },
                    merchVariant: { select: { size: true, product: { select: { name: true } } } },
                },
            },
        },
    })

    const items = (order?.orderItems ?? []).map((item) => {
        if (item.ticketType) {
            const event = item.ticketType.event?.title
            return `${item.quantity}x ${item.ticketType.name}${event ? ` (${event})` : ""}`
        }
        if (item.merchVariant) {
            const size = item.merchVariant.size ? ` talla ${item.merchVariant.size}` : ""
            return `${item.quantity}x ${item.merchVariant.product.name}${size} (merch)`
        }
        return `${item.quantity}x ?`
    })

    const { subject, html } = buildPaidWithoutTicketAlert({
        orderId: input.orderId,
        buyerName: order?.user.name || order?.buyerName || null,
        buyerEmail: order?.user.email || order?.buyerEmail || null,
        buyerPhone: order?.buyerPhone || order?.user.phone || null,
        totalAmount: Number(order?.totalAmount ?? 0),
        items,
        providerOrderNumber: input.providerOrderNumber,
        providerTransactionId: input.providerTransactionId,
        authCode: extractIzipayAuthCode(input.providerResponse),
        reason: reason instanceof Error ? reason.message : String(reason ?? "desconocido"),
        appUrl: resolveEmailBaseUrl(),
    })

    const results = await Promise.allSettled(
        recipients.map((to) => sendTransactionalEmail({ to, subject, html }))
    )
    const failed = results.filter((result) => result.status === "rejected")
    console.warn("[izipay] aviso cobrado sin entrada enviado", {
        orderId: input.orderId,
        recipients: recipients.length,
        failed: failed.length,
    })
    if (failed.length === recipients.length) {
        // Nadie lo recibió: soltar el lock para que el próximo reintento de
        // Izipay vuelva a intentar el aviso.
        await releaseLock(`alert:paid-without-ticket:${input.orderId}`)
        throw (failed[0] as PromiseRejectedResult).reason
    }
}

export async function cancelIzipayOrder(input: {
    orderId: string
    providerResponse: Prisma.InputJsonValue
    providerOrderNumber?: string
    providerTransactionId?: string
}) {
    const cancellationResult = await prisma.$transaction(async (tx) => {
        const cancelled = await tx.order.updateMany({
            where: {
                id: input.orderId,
                status: "PENDING",
            },
            data: {
                status: "CANCELLED",
                providerResponse: input.providerResponse,
                providerOrderNumber: input.providerOrderNumber,
                providerTransactionId: input.providerTransactionId,
            },
        })

        if (cancelled.count === 0) {
            return {
                cancelled: false,
                invalidations: [] as Array<{ eventId: string; ticketTypeId: string }>,
            }
        }

        const orderItems = await tx.orderItem.findMany({
            where: { orderId: input.orderId },
            select: {
                ticketTypeId: true,
                merchVariantId: true,
                quantity: true,
                attendeeData: true,
                ticketType: {
                    select: {
                        eventId: true,
                        validDays: true,
                        name: true,
                        capacityByDate: true,
                        isPackage: true,
                        packageDaysCount: true,
                        event: {
                            select: {
                                category: true,
                                startDate: true,
                                endDate: true,
                            },
                        },
                    },
                },
            },
        })

        for (const item of orderItems) {
            // Liberar reserva merch (no necesita invalidations de cache)
            if (item.merchVariantId) {
                await tx.$queryRaw`
                    UPDATE "merch_variants"
                    SET "reserved" = GREATEST("reserved" - ${item.quantity}, 0),
                        "updatedAt" = NOW()
                    WHERE "id" = ${item.merchVariantId}
                `
                continue
            }

            if (!item.ticketType || !item.ticketTypeId) continue
            const ticketType = item.ticketType
            const ticketTypeId = item.ticketTypeId

            const isBag = isPoolBagTicketType({
                eventCategory: ticketType.event.category,
                isPackage: ticketType.isPackage,
                packageDaysCount: ticketType.packageDaysCount,
            })
            if (
                usesTicketDateCapacity({
                    eventCategory: ticketType.event.category,
                    capacityByDate: ticketType.capacityByDate,
                }) && !isBag
            ) {
                const reservationCounts = buildTicketDateReservationCounts({
                    attendees: Array.isArray(item.attendeeData) ? item.attendeeData : [],
                    quantity: item.quantity,
                    validDays: ticketType.validDays,
                    eventStartDate: ticketType.event.startDate,
                    eventEndDate: ticketType.event.endDate,
                    ticketLabel: ticketType.name,
                    requiredSelections: getRequiredTicketDateSelections(ticketType),
                    strict: false,
                })

                if (reservationCounts.size > 0) {
                    await releaseTicketTypeDateInventory(tx, {
                        ticketTypeId,
                        reservations: reservationCounts,
                    })
                }
            }

            await tx.ticketType.updateMany({
                where: {
                    id: ticketTypeId,
                    sold: { gte: item.quantity },
                },
                data: {
                    sold: { decrement: item.quantity },
                },
            })
        }

        return {
            cancelled: true,
            invalidations: orderItems
                .filter((item) => item.ticketType && item.ticketTypeId)
                .map((item) => ({
                    eventId: item.ticketType!.eventId,
                    ticketTypeId: item.ticketTypeId!,
                })),
        }
    })

    if (cancellationResult.cancelled) {
        await Promise.all(
            cancellationResult.invalidations.map((item) =>
                onTicketSold(item.eventId, item.ticketTypeId)
            )
        )
    }

    return cancellationResult
}
