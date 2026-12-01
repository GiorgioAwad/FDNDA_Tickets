import { NextRequest, NextResponse } from "next/server"
import { UserRole } from "@prisma/client"

import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { getCurrentUser } from "@/lib/auth"
import { membershipChangeInclude, toChangeSnapshot, type MembershipChangeRecord } from "@/lib/membership-admin-snapshot"
import { applyMembershipChange, lockMembershipTicket, MembershipChangeAbort } from "@/lib/membership-change-apply"
import {
    buildExceptionalSelection,
    substituteExceptionalSelection,
    type ExceptionalSession,
} from "@/lib/membership-exceptional-schedule"
import { formatScheduleSummary, getMembershipScheduleProfile } from "@/lib/membership-schedule"
import { ensureMembershipScheduleCatalog } from "@/lib/membership-schedule-catalog"
import { isMembershipTicketType, NOT_A_MEMBERSHIP_ERROR, planMembershipChange } from "@/lib/membership-transfer"
import { prisma } from "@/lib/prisma"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Body = { category?: string; sessions?: ExceptionalSession[]; reason?: string; preview?: boolean; fingerprint?: string }

/** Planifica la excepción sobre un carnet ya leído. Lanza MembershipChangeAbort con el motivo. */
function planExceptional(record: MembershipChangeRecord, body: Body) {
    if (!isMembershipTicketType(record.ticketType)) throw new MembershipChangeAbort(NOT_A_MEMBERSHIP_ERROR)
    const snapshot = toChangeSnapshot(record)
    if (!snapshot) throw new MembershipChangeAbort(ADMIN_MESSAGES.orderItemAmbiguous)
    const sucursalCode = record.ticketType.event.servilexSucursalCode
    const profile = getMembershipScheduleProfile(sucursalCode, record.ticketType.membershipScheduleKey)
    if (!profile) {
        throw new MembershipChangeAbort("Este carnet no tiene plan de horario semanal; en esta sede el horario se cambia moviendo el tipo de entrada.")
    }
    const built = buildExceptionalSelection({
        profile,
        sucursalCode,
        category: body.category ?? "",
        sessions: Array.isArray(body.sessions) ? body.sessions : [],
    })
    if (!built.ok) throw new MembershipChangeAbort(built.error)
    const plan = planMembershipChange(snapshot, { kind: "SCHEDULE", scheduleInput: built.baseInput })
    if (!plan.ok) throw new MembershipChangeAbort(plan.blockers.map((b) => b.message).join(" "))
    const result = substituteExceptionalSelection(plan, built.selection, formatScheduleSummary(built.selection))
    // La huella incluye las sesiones pedidas: aplicar otra combinación que la previsualizada aborta.
    return {
        snapshot,
        plan: { ...result, fingerprint: `${plan.fingerprint}|${JSON.stringify(built.selection.sessions)}` },
    }
}

/**
 * Horario especial (combinación de días fuera del catálogo, p. ej. Lun-Jue-Vie)
 * para un carnet. Solo ADMIN; queda en el historial del carnet.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ ticketId: string }> }) {
    await ensureMembershipScheduleCatalog()
    try {
        const user = await getCurrentUser()
        if (!user || user.role !== UserRole.ADMIN) {
            return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
        }
        const { ticketId } = await params
        const body = ((await request.json().catch(() => null)) ?? {}) as Body
        const reason = body.reason?.trim() ?? ""
        if (!body.preview && reason.length < 10) {
            return NextResponse.json(
                { success: false, error: "Un horario especial necesita un motivo detallado (mínimo 10 caracteres): quién lo autorizó y por qué." },
                { status: 400 }
            )
        }

        const record = await prisma.ticket.findUnique({ where: { id: ticketId }, include: membershipChangeInclude })
        if (!record) return NextResponse.json({ success: false, error: ADMIN_MESSAGES.ticketNotFound }, { status: 404 })
        const { plan } = planExceptional(record, body)
        if (body.preview) return NextResponse.json({ success: true, data: { plan } })

        const applied = await prisma.$transaction(async (tx) => {
            await lockMembershipTicket(tx, ticketId)
            const fresh = await tx.ticket.findUnique({ where: { id: ticketId }, include: membershipChangeInclude })
            if (!fresh) throw new MembershipChangeAbort(ADMIN_MESSAGES.ticketNotFound)
            const replanned = planExceptional(fresh, body)
            if (replanned.plan.fingerprint !== (body.fingerprint ?? plan.fingerprint)) {
                throw new MembershipChangeAbort(ADMIN_MESSAGES.staleTicket)
            }
            await applyMembershipChange(tx, {
                plan: replanned.plan,
                ticketId,
                orderItemId: replanned.snapshot.orderItem.id,
                actorId: user.id,
                reason: `[HORARIO ESPECIAL] ${reason}`,
            })
            return replanned.plan
        })
        return NextResponse.json({ success: true, data: { plan: applied } })
    } catch (error) {
        if (error instanceof MembershipChangeAbort) {
            return NextResponse.json({ success: false, error: error.message }, { status: 409 })
        }
        console.error("Error al aplicar horario especial:", error)
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unexpected }, { status: 500 })
    }
}
