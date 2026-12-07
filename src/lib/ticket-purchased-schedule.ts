import { prisma } from "@/lib/prisma"
import { formatDateUTC } from "@/lib/qr"
import { resolveTicketSchedule } from "@/lib/ticket-grouping"

export async function getPurchasedTicketSchedule(ticket: {
    orderId: string
    ticketTypeId: string
    attendeeName: string | null
    attendeeDni: string | null
    scheduleSelections?: unknown
    entitlements: { date: Date }[]
}) {
    const orderItems = Array.isArray(ticket.scheduleSelections) ? [] : await prisma.orderItem.findMany({
        where: { orderId: ticket.orderId, ticketTypeId: ticket.ticketTypeId },
        select: { attendeeData: true },
    })

    return resolveTicketSchedule({
        storedSelections: ticket.scheduleSelections,
        attendees: orderItems.flatMap((item) => Array.isArray(item.attendeeData) ? item.attendeeData : []),
        attendeeName: ticket.attendeeName,
        attendeeDni: ticket.attendeeDni,
        ticketDates: ticket.entitlements.map(({ date }) => formatDateUTC(date)),
    })
}
