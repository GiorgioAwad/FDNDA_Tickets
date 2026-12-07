import { NextRequest, NextResponse } from "next/server"
import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { locateTicketAttendee } from "@/lib/membership-transfer"
import { Prisma, UserRole } from "@prisma/client"

import { getCurrentUser } from "@/lib/auth"
import { onEventUpdated } from "@/lib/cached-queries"
import {
    membershipChangeInclude,
    toChangeSnapshot,
} from "@/lib/membership-admin-snapshot"
import {
    lockMembershipTicket,
    MembershipChangeAbort,
} from "@/lib/membership-change-apply"
import { isPoolBagTicketType } from "@/lib/pool-bag"
import { prisma } from "@/lib/prisma"
import { formatDateUTC, getTodayDateString } from "@/lib/qr"
import {
    getTicketSelectableDates,
    usesTicketDateCapacity,
} from "@/lib/ticket-date-capacity"
import {
    releaseTicketTypeDateInventory,
    reserveTicketTypeDateInventory,
} from "@/lib/ticket-date-inventory"
import {
    getShiftOptionsForDate,
    normalizeScheduleSelections,
    parseTicketScheduleConfig,
} from "@/lib/ticket-schedule"
import { parseDateOnly } from "@/lib/utils"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type DateChangeInput = {
    sourceDate: string
    targetDate: string
    targetShift: string | null
    allowOverCapacity: boolean
}

function buildDateChangePlan(
    record: Awaited<ReturnType<typeof loadRecord>>,
    input: DateChangeInput
) {
    if (!record) throw new MembershipChangeAbort(ADMIN_MESSAGES.ticketNotFound)
    const snapshot = toChangeSnapshot(record)
    if (!snapshot) {
        throw new MembershipChangeAbort(ADMIN_MESSAGES.orderItemAmbiguous)
    }
    if (record.status !== "ACTIVE" || record.order.status !== "PAID") {
        throw new MembershipChangeAbort("Esta entrada está anulada o su compra no está pagada. Solo se cambian fechas de entradas activas y pagadas.")
    }
    if (
        !usesTicketDateCapacity({
            eventCategory: record.event.category,
            capacityByDate: record.ticketType.capacityByDate,
        })
    ) {
        throw new MembershipChangeAbort("Esta entrada no tiene fechas que elegir (no usa cupos por día), así que no hay fecha que cambiar.")
    }
    if (
        isPoolBagTicketType({
            eventCategory: record.event.category,
            isPackage: record.ticketType.isPackage,
            packageDaysCount: record.ticketType.packageDaysCount,
        })
    ) {
        throw new MembershipChangeAbort(
            "Las visitas de una bolsa se cambian desde sus reservas."
        )
    }

    const attendees = Array.isArray(snapshot.orderItem.attendeeData)
        ? snapshot.orderItem.attendeeData
        : []
    // Compra de varias personas en el mismo grupo: se cambia solo la fecha de
    // la persona de ESTA entrada (ubicada por DNI o nombre).
    const { index: attendeeIndex } = locateTicketAttendee(attendees, {
        attendeeName: record.attendeeName,
        attendeeDni: record.attendeeDni,
    })
    const rawAttendee = attendeeIndex === null ? null : attendees[attendeeIndex]
    const attendee =
        rawAttendee && typeof rawAttendee === "object" && !Array.isArray(rawAttendee)
            ? (rawAttendee as Record<string, unknown>)
            : null
    if (!attendee || attendeeIndex === null) {
        throw new MembershipChangeAbort(
            attendees.length > 1
                ? `Esta compra incluye ${attendees.length} personas y no se pudo saber cuál es la de esta entrada (ni el DNI ni el nombre coinciden con una sola). Corrige primero el nombre del asistente para que sea igual al de la compra.`
                : "La compra no guardó los datos del asistente, así que no se puede cambiar la fecha. Escribe a soporte técnico con el código de la entrada."
        )
    }
    const selections = normalizeScheduleSelections(record.scheduleSelections ?? attendee.scheduleSelections)
    const sourceIndex = selections.findIndex((item) => item.date === input.sourceDate)
    if (sourceIndex < 0) {
        throw new MembershipChangeAbort("La fecha que quieres cambiar ya no está en esta entrada (quizá ya la cambiaron). Recarga la página.")
    }
    const source = selections[sourceIndex]
    const entitlement = record.entitlements.find(
        (item) => formatDateUTC(item.date) === input.sourceDate
    )
    if (!entitlement || entitlement.status !== "AVAILABLE") {
        throw new MembershipChangeAbort(
            "La fecha de origen ya fue usada o no está disponible para cambiar."
        )
    }
    if (
        input.sourceDate !== input.targetDate &&
        record.entitlements.some(
            (item) => formatDateUTC(item.date) === input.targetDate
        )
    ) {
        throw new MembershipChangeAbort(
            "La entrada ya tiene un derecho de acceso para la fecha destino."
        )
    }

    const today = getTodayDateString()
    const allowedDates = new Set(
        getTicketSelectableDates({
            validDays: record.ticketType.validDays,
            eventStartDate: record.event.startDate,
            eventEndDate: record.event.endDate,
        })
    )
    if (input.targetDate < today || !allowedDates.has(input.targetDate)) {
        throw new MembershipChangeAbort("La nueva fecha no está dentro de los días que permite esta entrada. Elige otra.")
    }
    if (
        selections.some(
            (item, index) => index !== sourceIndex && item.date === input.targetDate
        )
    ) {
        throw new MembershipChangeAbort("Esta entrada ya tiene esa fecha. Elige un día distinto.")
    }

    const schedule = parseTicketScheduleConfig(record.ticketType.validDays)
    const shifts = getShiftOptionsForDate(schedule, input.targetDate)
    let targetShift = input.targetShift?.trim() || null
    if (
        !targetShift &&
        source.shift &&
        (shifts.length === 0 || shifts.includes(source.shift))
    ) {
        targetShift = source.shift
    }
    if (!targetShift && shifts.length === 1) targetShift = shifts[0]
    if (schedule.requireShiftSelection && shifts.length > 0 && !targetShift) {
        throw new MembershipChangeAbort("Elige el turno (horario) para la nueva fecha.")
    }
    if (targetShift && shifts.length > 0 && !shifts.includes(targetShift)) {
        throw new MembershipChangeAbort("Ese turno no se ofrece en la nueva fecha. Elige otro turno.")
    }
    if (input.sourceDate === input.targetDate && source.shift === targetShift) {
        throw new MembershipChangeAbort("La fecha y el turno elegidos son los mismos que ya tiene. No hay nada que cambiar.")
    }

    const inventory = record.ticketType.dateInventories.find(
        (item) => formatDateUTC(item.date) === input.targetDate
    )
    const changesDate = input.sourceDate !== input.targetDate
    if (changesDate && (!inventory || !inventory.isEnabled)) {
        throw new MembershipChangeAbort("La fecha destino está cerrada (sin cupos abiertos). Ábrela en el evento, en cupos por día, o elige otra fecha.")
    }
    const isFull =
        changesDate &&
        Boolean(inventory && inventory.capacity > 0 && inventory.sold + 1 > inventory.capacity)
    if (isFull && !input.allowOverCapacity) {
        throw new MembershipChangeAbort(
            `La fecha destino está llena (${inventory?.sold ?? 0} de ${inventory?.capacity ?? 0}). Elige otra fecha o marca "Permitir sobrecupo" con un motivo.`
        )
    }

    const updatedSelections = selections.map((item, index) =>
        index === sourceIndex
            ? { date: input.targetDate, shift: targetShift }
            : item
    )
    const before = {
        ticketTypeName: record.ticketType.name,
        sucursalCode: record.ticketType.event.servilexSucursalCode,
        scheduleSummary: [input.sourceDate, source.shift].filter(Boolean).join(" · "),
        date: input.sourceDate,
        shift: source.shift,
    }
    const after = {
        ticketTypeName: record.ticketType.name,
        sucursalCode: record.ticketType.event.servilexSucursalCode,
        scheduleSummary: [input.targetDate, targetShift].filter(Boolean).join(" · "),
        date: input.targetDate,
        shift: targetShift,
        capacityOverride: isFull && input.allowOverCapacity,
    }
    const fingerprint = JSON.stringify({
        ticketStatus: record.status,
        orderStatus: record.order.status,
        itemId: snapshot.orderItem.id,
        quantity: snapshot.orderItem.quantity,
        attendeeIndex,
        source,
        targetDate: input.targetDate,
        targetShift,
        inventory: inventory
            ? {
                  sold: inventory.sold,
                  capacity: inventory.capacity,
                  isEnabled: inventory.isEnabled,
              }
            : null,
        allowOverCapacity: input.allowOverCapacity,
    })

    return {
        snapshot,
        attendee,
        attendeeIndex,
        attendees,
        updatedSelections,
        changesDate,
        before,
        after,
        fingerprint,
        overCapacityOverride: isFull && input.allowOverCapacity,
    }
}

function loadRecord(ticketId: string) {
    return prisma.ticket.findUnique({
        where: { id: ticketId },
        include: membershipChangeInclude,
    })
}

export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ ticketId: string }> }
) {
    try {
        const user = await getCurrentUser()
        if (!user || user.role !== UserRole.ADMIN) {
            return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
        }
        const { ticketId } = await params
        const body = (await request.json().catch(() => null)) as {
            sourceDate?: string
            targetDate?: string
            targetShift?: string | null
            allowOverCapacity?: boolean
            preview?: boolean
            fingerprint?: string
            reason?: string
        } | null
        const sourceDate = body?.sourceDate?.trim() ?? ""
        const targetDate = body?.targetDate?.trim() ?? ""
        const datePattern = /^\d{4}-\d{2}-\d{2}$/
        if (!datePattern.test(sourceDate) || !datePattern.test(targetDate)) {
            return NextResponse.json(
                { success: false, error: "Elige la fecha que quieres cambiar y la nueva fecha." },
                { status: 400 }
            )
        }
        const reason = body?.reason?.trim() ?? ""
        const preview = body?.preview === true
        if (!preview && reason.length < 5) {
            return NextResponse.json(
                { success: false, error: ADMIN_MESSAGES.reasonRequired },
                { status: 400 }
            )
        }
        if (!preview && body?.allowOverCapacity && reason.length < 10) {
            return NextResponse.json(
                { success: false, error: "Para permitir sobrecupo escribe un motivo más detallado (mínimo 10 caracteres): quién lo autorizó y por qué." },
                { status: 400 }
            )
        }

        const input: DateChangeInput = {
            sourceDate,
            targetDate,
            targetShift: body?.targetShift?.trim() || null,
            allowOverCapacity: body?.allowOverCapacity === true,
        }
        const record = await loadRecord(ticketId)
        const plan = buildDateChangePlan(record, input)
        const publicPlan = {
            kind: "SCHEDULE" as const,
            label: "Cambio de fecha o turno",
            before: plan.before,
            after: plan.after,
            fingerprint: plan.fingerprint,
            overCapacityOverride: plan.overCapacityOverride,
        }
        if (preview) {
            return NextResponse.json({ success: true, data: { plan: publicPlan } })
        }

        const applied = await prisma.$transaction(async (tx) => {
            await lockMembershipTicket(tx, ticketId)
            const fresh = await tx.ticket.findUnique({
                where: { id: ticketId },
                include: membershipChangeInclude,
            })
            const freshPlan = buildDateChangePlan(fresh, input)
            if (freshPlan.fingerprint !== (body?.fingerprint ?? plan.fingerprint)) {
                throw new MembershipChangeAbort(
                    "La entrada o los cupos cambiaron desde la vista previa. Recarga la página y vuelve a revisar."
                )
            }

            if (freshPlan.changesDate) {
                await reserveTicketTypeDateInventory(tx, {
                    ticketTypeId: freshPlan.snapshot.sourceType.id,
                    templateCapacity: freshPlan.snapshot.sourceType.capacity,
                    reservations: new Map([[targetDate, 1]]),
                    ticketLabel: freshPlan.snapshot.sourceType.name,
                    requireConfigured: true,
                    allowOverCapacity: input.allowOverCapacity,
                })
                await releaseTicketTypeDateInventory(tx, {
                    ticketTypeId: freshPlan.snapshot.sourceType.id,
                    reservations: new Map([[sourceDate, 1]]),
                    requireExisting: true,
                })
                const moved = await tx.ticketDayEntitlement.updateMany({
                    where: {
                        ticketId,
                        date: parseDateOnly(sourceDate),
                        status: "AVAILABLE",
                    },
                    data: { date: parseDateOnly(targetDate) },
                })
                if (moved.count !== 1) {
                    throw new MembershipChangeAbort(
                        "La fecha original ya fue usada o cambiada mientras revisabas. Recarga la página."
                    )
                }
            }

            await tx.ticket.update({
                where: { id: ticketId },
                data: {
                    scheduleSelections: freshPlan.updatedSelections.map(({ date, shift }) => ({ date, shift })),
                },
            })
            await tx.orderItem.update({
                where: { id: freshPlan.snapshot.orderItem.id },
                data: {
                    attendeeData: freshPlan.attendees.map((raw, index) =>
                        index === freshPlan.attendeeIndex
                            ? { ...freshPlan.attendee, scheduleSelections: freshPlan.updatedSelections }
                            : raw
                    ) as unknown as Prisma.InputJsonValue,
                },
            })
            await tx.membershipAdminChange.create({
                data: {
                    ticketId,
                    actorId: user.id,
                    kind: "SCHEDULE",
                    reason: freshPlan.overCapacityOverride
                        ? `Sobrecupo autorizado: ${reason}`
                        : reason,
                    before: freshPlan.before,
                    after: freshPlan.after,
                },
            })
            return {
                ...publicPlan,
                before: freshPlan.before,
                after: freshPlan.after,
                fingerprint: freshPlan.fingerprint,
                overCapacityOverride: freshPlan.overCapacityOverride,
            }
        })

        await onEventUpdated(record!.eventId)
        return NextResponse.json({ success: true, data: { plan: applied } })
    } catch (error) {
        if (error instanceof MembershipChangeAbort) {
            return NextResponse.json({ success: false, error: error.message }, { status: 409 })
        }
        console.error("Error al cambiar fecha o turno:", error)
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unexpected }, { status: 500 })
    }
}
