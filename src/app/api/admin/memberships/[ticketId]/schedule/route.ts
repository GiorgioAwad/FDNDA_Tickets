import { NextRequest, NextResponse } from "next/server"
import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { UserRole } from "@prisma/client"

import { getCurrentUser } from "@/lib/auth"
import { membershipChangeInclude, toChangeSnapshot } from "@/lib/membership-admin-snapshot"
import {
    applyMembershipChange,
    lockMembershipTicket,
    MembershipChangeAbort,
} from "@/lib/membership-change-apply"
import {
    isMembershipTicketType,
    NOT_A_MEMBERSHIP_ERROR,
    planMembershipChange,
} from "@/lib/membership-transfer"
import { prisma } from "@/lib/prisma"
import {
    describeSlotCapacityErrorForAdmin,
    MembershipSlotCapacityExceededError,
} from "@/lib/membership-slot-capacity"
import { assertMembershipSlotCapacityForScheduleChange } from "@/lib/membership-slot-inventory"
import { ensureMembershipScheduleCatalog } from "@/lib/membership-schedule-catalog"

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
            selection?: { category?: string; frequency?: string; hours?: Record<string, string> }
            reason?: string
            preview?: boolean
            // Contrato con la UI (Tarea 10): la huella (`plan.fingerprint`) que
            // la respuesta de preview le devolvio al admin. Al confirmar, la
            // ruta la reenvia tal cual y ES ESA la que se compara contra el
            // estado releido dentro de la transaccion -no la recalculada en
            // este mismo POST-, porque la ventana que hay que proteger es la
            // que va desde que el admin vio la vista previa hasta que apreto
            // "Aplicar", no la de esta request. Si no viene (compatibilidad
            // hacia atras), se cae a comparar contra la huella recalculada
            // aqui mismo, que solo protege la ventana de esta request.
            fingerprint?: string
        }

        const reason = body.reason?.trim() ?? ""
        const isPreview = body.preview === true
        if (!isPreview && reason.length < 5) {
            return NextResponse.json(
                { success: false, error: ADMIN_MESSAGES.reasonRequired },
                { status: 400 }
            )
        }

        const record = await prisma.ticket.findUnique({
            where: { id: ticketId },
            include: membershipChangeInclude,
        })
        if (!record) {
            return NextResponse.json({ success: false, error: ADMIN_MESSAGES.ticketNotFound }, { status: 404 })
        }
        // Mismo criterio que la ficha: esta ruta escribe, asi que tiene que
        // exigir lo mismo que el GET. `NO_SCHEDULE_PROFILE` no cubre el hueco —
        // el horario semanal es independiente del cupo mensual, y una entrada
        // que no es membresia pero cuelga de una sede con catalogo pasaria.
        if (!isMembershipTicketType(record.ticketType)) {
            return NextResponse.json(
                { success: false, error: NOT_A_MEMBERSHIP_ERROR },
                { status: 404 }
            )
        }
        const snapshot = toChangeSnapshot(record)
        if (!snapshot) {
            return NextResponse.json({ success: false, error: SNAPSHOT_MISSING }, { status: 409 })
        }

        const plan = planMembershipChange(snapshot, {
            kind: "SCHEDULE",
            scheduleInput: body.selection ?? {},
        })
        if (!plan.ok) {
            return NextResponse.json({ success: false, blockers: plan.blockers }, { status: 409 })
        }
        if (isPreview) {
            // Avisar ya en la vista previa si la franja elegida está llena (planes
            // con cupo por franja, p. ej. verano), no recién al aplicar.
            if (plan.writes.ticket.membershipSchedule) {
                try {
                    await assertMembershipSlotCapacityForScheduleChange(
                        prisma,
                        record.ticketTypeId,
                        ticketId,
                        plan.writes.ticket.membershipSchedule
                    )
                } catch (error) {
                    if (error instanceof MembershipSlotCapacityExceededError) {
                        return NextResponse.json(
                            { success: false, error: describeSlotCapacityErrorForAdmin(error) },
                            { status: 409 }
                        )
                    }
                    throw error
                }
            }
            return NextResponse.json({ success: true, data: { plan } })
        }

        // Replanificar dentro de la transaccion: si el carnet cambio desde que
        // el admin vio la vista previa, se aborta en vez de escribir. El lock
        // de fila va ANTES de releer: sin el, dos "Aplicar" concurrentes
        // podrian releer el mismo estado, pasar ambos la comparacion de huella
        // y aplicar el cambio dos veces.
        const appliedPlan = await prisma.$transaction(async (tx) => {
            await lockMembershipTicket(tx, ticketId)

            const fresh = await tx.ticket.findUnique({
                where: { id: ticketId },
                include: membershipChangeInclude,
            })
            const freshSnapshot = fresh ? toChangeSnapshot(fresh) : null
            if (!freshSnapshot) throw new MembershipChangeAbort(SNAPSHOT_MISSING)

            const freshPlan = planMembershipChange(freshSnapshot, {
                kind: "SCHEDULE",
                scheduleInput: body.selection ?? {},
            })
            if (!freshPlan.ok) {
                throw new MembershipChangeAbort(freshPlan.blockers.map((b) => b.message).join(" "))
            }
            // La huella que el admin realmente vio (enviada por la UI) manda;
            // la recalculada en este mismo POST solo es respaldo si no vino.
            const expectedFingerprint = body.fingerprint ?? plan.fingerprint
            if (freshPlan.fingerprint !== expectedFingerprint) {
                throw new MembershipChangeAbort(
                    ADMIN_MESSAGES.staleTicket
                )
            }

            await applyMembershipChange(tx, {
                plan: freshPlan,
                ticketId,
                orderItemId: freshSnapshot.orderItem.id,
                actorId: user.id,
                reason,
            })

            // Se devuelve el plan REPLANIFICADO y efectivamente escrito, no el
            // de la lectura inicial: en TRANSFER (Tarea 7) el fingerprint no
            // incluye el `sold` del tipo destino, asi que `plan.after` podria
            // mostrarle al admin un `targetSold` desfasado del que se escribio.
            return freshPlan
        })

        return NextResponse.json({ success: true, data: { plan: appliedPlan } })
    } catch (error) {
        if (error instanceof MembershipChangeAbort) {
            return NextResponse.json({ success: false, error: error.message }, { status: 409 })
        }
        console.error("Error al cambiar el horario de la membresia:", error)
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unexpected }, { status: 500 })
    }
}
