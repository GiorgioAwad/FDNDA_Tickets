import { NextRequest, NextResponse } from "next/server"
import { Prisma, UserRole } from "@prisma/client"

import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { getCurrentUser } from "@/lib/auth"
import { invalidateUserCache } from "@/lib/cache"
import { lockMembershipTicket, MembershipChangeAbort } from "@/lib/membership-change-apply"
import {
    ATTENDEE_DOCUMENT_CHANGE_FIELD,
    AttendeeDocumentError,
    normalizeAttendeeDocument,
    planAttendeeDocumentChange,
} from "@/lib/membership-attendee-document"
import { prisma } from "@/lib/prisma"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * Cambia el documento del asistente de un carnet (Ticket.attendeeDni + su entrada
 * en OrderItem.attendeeData). Nombre, matrícula, horario y boleta no cambian.
 * Queda en el historial (membership_admin_changes, field ATTENDEE_DNI).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ ticketId: string }> }) {
    try {
        const user = await getCurrentUser()
        if (!user || user.role !== UserRole.ADMIN) {
            return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
        }
        const { ticketId } = await params
        const body = (await request.json().catch(() => null)) as {
            documentType?: string
            documentNumber?: string
            expectedCurrentDocument?: string | null
            reason?: string
        } | null
        const reason = body?.reason?.trim() ?? ""
        if (reason.length < 5) {
            return NextResponse.json({ success: false, error: ADMIN_MESSAGES.reasonRequired }, { status: 400 })
        }
        const document = normalizeAttendeeDocument(body?.documentType, body?.documentNumber)

        const result = await prisma.$transaction(async (tx) => {
            await lockMembershipTicket(tx, ticketId)
            const ticket = await tx.ticket.findUnique({
                where: { id: ticketId },
                select: {
                    id: true,
                    userId: true,
                    status: true,
                    eventId: true,
                    ticketTypeId: true,
                    attendeeName: true,
                    attendeeDni: true,
                    ticketType: { select: { name: true, event: { select: { servilexSucursalCode: true } } } },
                    order: { select: { status: true, orderItems: { select: { id: true, ticketTypeId: true, attendeeData: true } } } },
                },
            })
            if (!ticket) throw new MembershipChangeAbort(ADMIN_MESSAGES.ticketNotFound)
            if ((body?.expectedCurrentDocument ?? null) !== ticket.attendeeDni) {
                throw new MembershipChangeAbort("El documento del carnet cambió desde que abriste la ficha. Recarga la página y vuelve a intentarlo.")
            }
            const items = ticket.order.orderItems.filter((item) => item.ticketTypeId === ticket.ticketTypeId)
            if (items.length !== 1) throw new MembershipChangeAbort(ADMIN_MESSAGES.orderItemAmbiguous)
            const duplicates = await tx.ticket.findMany({
                where: { eventId: ticket.eventId, status: "ACTIVE", attendeeDni: document.number, id: { not: ticket.id } },
                select: { ticketCode: true, attendeeName: true },
                take: 5,
            })
            const plan = planAttendeeDocumentChange({
                ticket,
                orderStatus: ticket.order.status,
                attendeeData: items[0].attendeeData,
                document,
                duplicates,
            })
            const summary = {
                field: ATTENDEE_DOCUMENT_CHANGE_FIELD,
                ticketTypeName: ticket.ticketType.name,
                sucursalCode: ticket.ticketType.event.servilexSucursalCode,
            }
            await tx.ticket.update({ where: { id: ticketId }, data: { attendeeDni: plan.afterDocument } })
            await tx.orderItem.update({ where: { id: items[0].id }, data: { attendeeData: plan.attendeeData as Prisma.InputJsonValue } })
            await tx.membershipAdminChange.create({
                data: {
                    ticketId,
                    actorId: user.id,
                    kind: "SCHEDULE",
                    reason,
                    before: { ...summary, scheduleSummary: `Documento ${plan.beforeDocument}` },
                    after: { ...summary, scheduleSummary: `Documento ${document.type} ${plan.afterDocument}` },
                },
            })
            return { userId: ticket.userId, before: plan.beforeDocument, after: plan.afterDocument }
        })
        await invalidateUserCache(result.userId).catch(() => {})
        return NextResponse.json({ success: true, data: result })
    } catch (error) {
        if (error instanceof MembershipChangeAbort || error instanceof AttendeeDocumentError) {
            return NextResponse.json({ success: false, error: error.message }, { status: 409 })
        }
        console.error("Error al cambiar el documento del asistente:", error)
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unexpected }, { status: 500 })
    }
}
