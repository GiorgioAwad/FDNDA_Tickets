import { NextRequest, NextResponse } from "next/server"
import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { UserRole } from "@prisma/client"

import { getCurrentUser } from "@/lib/auth"
import {
    membershipChangeInclude,
    ticketTypeSnapshotSelect,
    toChangeSnapshot,
    toTicketTypeSnapshot,
} from "@/lib/membership-admin-snapshot"
import {
    applyMembershipChange,
    lockMembershipTicket,
    MembershipChangeAbort,
} from "@/lib/membership-change-apply"
import {
    getChangeAttendees,
    isMembershipTicketType,
    NOT_A_MEMBERSHIP_ERROR,
    planMembershipChange,
    type MembershipChangeIntent,
} from "@/lib/membership-transfer"
import { onEventUpdated } from "@/lib/cached-queries"
import { prisma } from "@/lib/prisma"
import {
    buildTicketDateReservationCounts,
    getRequiredTicketDateSelections,
    usesTicketDateCapacity,
} from "@/lib/ticket-date-capacity"
import {
    releaseTicketTypeDateInventory,
    reserveTicketTypeDateInventory,
} from "@/lib/ticket-date-inventory"
import { ensureMembershipScheduleCatalog } from "@/lib/membership-schedule-catalog"
import { assertMembershipSlotCapacityForScheduleChange } from "@/lib/membership-slot-inventory"
import { describeSlotCapacityErrorForAdmin, MembershipSlotCapacityExceededError } from "@/lib/membership-slot-capacity"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const SNAPSHOT_MISSING = ADMIN_MESSAGES.orderItemAmbiguous

export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ ticketId: string }> }
) {
    await ensureMembershipScheduleCatalog()
    try {
        const user = await getCurrentUser()
        if (!user || user.role !== UserRole.ADMIN) {
            return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
        }
        const { ticketId } = await params
        const body = (await request.json()) as {
            targetTicketTypeId?: string
            selection?: { category?: string; frequency?: string; hours?: Record<string, string> }
            reason?: string
            preview?: boolean
            allowOverCapacity?: boolean
            eventTicketsScope?: boolean
            settlement?: unknown
            // Contrato con la UI (Tarea 10), igual que en schedule/route.ts: la
            // huella (`plan.fingerprint`) que la respuesta de preview le
            // devolvio al admin. Al confirmar, la ruta la reenvia tal cual y ES
            // ESA la que se compara contra el estado releido dentro de la
            // transaccion -no la recalculada en este mismo POST-, porque la
            // ventana que hay que proteger es la que va desde que el admin vio
            // la vista previa hasta que apreto "Aplicar". Si no viene
            // (compatibilidad hacia atras), se cae a comparar contra la huella
            // recalculada aqui mismo.
            fingerprint?: string
        }

        const targetTicketTypeId = body.targetTicketTypeId?.trim() ?? ""
        if (!targetTicketTypeId) {
            return NextResponse.json(
                { success: false, error: "Elige a qué horario o sede quieres mover al alumno." },
                { status: 400 }
            )
        }
        const reason = body.reason?.trim() ?? ""
        const isPreview = body.preview === true
        if (!isPreview && reason.length < 5) {
            return NextResponse.json(
                { success: false, error: ADMIN_MESSAGES.reasonRequired },
                { status: 400 }
            )
        }
        if (!isPreview && body.allowOverCapacity === true && reason.length < 10) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Para permitir sobrecupo escribe un motivo más detallado (mínimo 10 caracteres): quién lo autorizó y por qué.",
                },
                { status: 400 }
            )
        }

        const [record, targetRecord] = await Promise.all([
            prisma.ticket.findUnique({ where: { id: ticketId }, include: membershipChangeInclude }),
            prisma.ticketType.findUnique({
                where: { id: targetTicketTypeId },
                select: ticketTypeSnapshotSelect,
            }),
        ])
        if (!record) {
            return NextResponse.json({ success: false, error: ADMIN_MESSAGES.ticketNotFound }, { status: 404 })
        }
        if (!targetRecord) {
            return NextResponse.json(
                { success: false, error: "El horario o sede destino ya no existe. Recarga la página." },
                { status: 404 }
            )
        }
        // Mismo criterio que la ficha: esta ruta mueve el `ticketTypeId` y el
        // `sold` entre tipos. Sin este filtro un ADMIN podria, con una request
        // a mano, mover de evento una entrada que no es membresia y arrastrarle
        // el contador de vendidos. Aqui no hay ni siquiera un requisito de
        // perfil de horario que lo tapara por accidente.
        if (!body.eventTicketsScope && !isMembershipTicketType(record.ticketType)) {
            return NextResponse.json(
                { success: false, error: NOT_A_MEMBERSHIP_ERROR },
                { status: 404 }
            )
        }
        const snapshot = toChangeSnapshot(record)
        if (!snapshot) {
            return NextResponse.json({ success: false, error: SNAPSHOT_MISSING }, { status: 409 })
        }

        const intent: MembershipChangeIntent = {
            kind: "TRANSFER",
            targetType: toTicketTypeSnapshot(targetRecord),
            scheduleInput: body.selection ?? null,
            allowOverCapacity: body.allowOverCapacity === true,
            allowAnySameEventTicket: body.eventTicketsScope === true,
            preview: isPreview,
            settlement: body.settlement,
        }

        const plan = planMembershipChange(snapshot, intent)
        if (!plan.ok) {
            return NextResponse.json({ success: false, blockers: plan.blockers }, { status: 409 })
        }
        if (isPreview) {
            if (plan.after.frequencyChange && plan.writes.ticket.membershipSchedule) {
                await assertMembershipSlotCapacityForScheduleChange(
                    prisma, targetTicketTypeId, ticketId, plan.writes.ticket.membershipSchedule
                )
            }
            return NextResponse.json({ success: true, data: { plan } })
        }

        // Replanificar dentro de la transaccion: si el carnet o el tipo destino
        // cambiaron desde que el admin vio la vista previa, se aborta en vez de
        // escribir. El lock de fila va ANTES de releer: sin el, dos "Aplicar"
        // concurrentes sobre el mismo carnet podrian releer el mismo estado,
        // pasar ambos la comparacion de huella, y mover el cupo dos veces con
        // un solo carnet movido.
        const appliedPlan = await prisma.$transaction(async (tx) => {
            await lockMembershipTicket(tx, ticketId)
            if (plan.after.frequencyChange) {
                // Mantener ambas tarifas estables desde la relectura hasta mover los cupos.
                await tx.$queryRaw`
                    SELECT id FROM ticket_types
                    WHERE id IN (${record.ticketTypeId}, ${targetTicketTypeId})
                    ORDER BY id FOR UPDATE
                `
            }

            const [fresh, freshTarget] = await Promise.all([
                tx.ticket.findUnique({ where: { id: ticketId }, include: membershipChangeInclude }),
                tx.ticketType.findUnique({
                    where: { id: targetTicketTypeId },
                    select: ticketTypeSnapshotSelect,
                }),
            ])
            const freshSnapshot = fresh ? toChangeSnapshot(fresh) : null
            if (!freshSnapshot || !freshTarget) throw new MembershipChangeAbort(SNAPSHOT_MISSING)

            const freshPlan = planMembershipChange(freshSnapshot, {
                ...intent,
                targetType: toTicketTypeSnapshot(freshTarget),
            })
            if (!freshPlan.ok) {
                throw new MembershipChangeAbort(freshPlan.blockers.map((b) => b.message).join(" "))
            }
            // Cambiar la frecuencia exige la huella de la vista previa.
            const expectedFingerprint = body.fingerprint ?? (freshPlan.after.frequencyChange ? null : plan.fingerprint)
            if (freshPlan.fingerprint !== expectedFingerprint) {
                throw new MembershipChangeAbort(
                    ADMIN_MESSAGES.staleTicket
                )
            }

            if (
                usesTicketDateCapacity({
                    eventCategory: freshSnapshot.sourceType.eventCategory,
                    capacityByDate: freshSnapshot.sourceType.capacityByDate,
                })
            ) {
                // Compra familiar: solo se libera/reserva lo del alumno que se mueve.
                const { attendees, quantity } = getChangeAttendees(freshSnapshot)
                const sourceReservations = buildTicketDateReservationCounts({
                    attendees,
                    quantity,
                    validDays: freshSnapshot.sourceType.validDays,
                    eventStartDate: freshSnapshot.sourceType.eventStartDate,
                    eventEndDate: freshSnapshot.sourceType.eventEndDate,
                    ticketLabel: freshSnapshot.sourceType.name,
                    requiredSelections: getRequiredTicketDateSelections(freshSnapshot.sourceType),
                })
                const targetSnapshot = toTicketTypeSnapshot(freshTarget)
                const targetReservations = buildTicketDateReservationCounts({
                    attendees,
                    quantity,
                    validDays: targetSnapshot.validDays,
                    eventStartDate: targetSnapshot.eventStartDate,
                    eventEndDate: targetSnapshot.eventEndDate,
                    ticketLabel: targetSnapshot.name,
                    requiredSelections: getRequiredTicketDateSelections(targetSnapshot),
                })
                await releaseTicketTypeDateInventory(tx, {
                    ticketTypeId: freshSnapshot.sourceType.id,
                    reservations: sourceReservations,
                    requireExisting: true,
                })
                await reserveTicketTypeDateInventory(tx, {
                    ticketTypeId: targetSnapshot.id,
                    templateCapacity: targetSnapshot.capacity,
                    reservations: targetReservations,
                    ticketLabel: targetSnapshot.name,
                    requireConfigured: true,
                    allowOverCapacity: body.allowOverCapacity === true,
                })
            }

            await applyMembershipChange(tx, {
                plan: freshPlan,
                ticketId,
                orderItemId: freshSnapshot.orderItem.id,
                actorId: user.id,
                reason,
            })

            // Se devuelve el plan REPLANIFICADO y efectivamente escrito, no el
            // de la lectura inicial: la huella no incluye el `sold` del tipo
            // destino, asi que `plan.after` podria mostrarle al admin un
            // `targetSold` desfasado del que realmente se escribio.
            return freshPlan
        })

        await Promise.all(
            Array.from(new Set([record.eventId, targetRecord.eventId])).map((eventId) =>
                onEventUpdated(eventId)
            )
        )

        return NextResponse.json({ success: true, data: { plan: appliedPlan } })
    } catch (error) {
        if (error instanceof MembershipSlotCapacityExceededError) {
            return NextResponse.json({ success: false, error: describeSlotCapacityErrorForAdmin(error) }, { status: 409 })
        }
        if (error instanceof MembershipChangeAbort) {
            return NextResponse.json({ success: false, error: error.message }, { status: 409 })
        }
        console.error("Error al mover el carnet de tipo:", error)
        return NextResponse.json(
            { success: false, error: ADMIN_MESSAGES.unexpected },
            { status: 500 }
        )
    }
}
