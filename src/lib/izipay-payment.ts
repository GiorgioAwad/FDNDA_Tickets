import { Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { fulfillPaidOrder, type FulfillOrderResult } from "@/lib/order-fulfillment"
import { decideIzipayPaidHandling } from "@/lib/izipay-paid-recovery"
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
