import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/prisma"
import { getCurrentAcademyPresaleFilter } from "@/lib/academy-presales"
import { getScannerAccess } from "@/lib/scanner-access"
import {
    type ScanTicket,
    type MembershipDisplay,
    buildAttendanceSummary,
    buildMembershipDisplay,
    generateEntitlements,
    getMembershipAnchor,
    getMembershipQuotaPeriod,
    matchesToday,
    membershipAllowsMultipleDailyScans,
    getMembershipMonthlyClassLimit,
    isMembershipTicket,
} from "@/lib/scan-helpers"
import { getTodayDateString } from "@/lib/qr"
import { getPurchasedTicketSchedule } from "@/lib/ticket-purchased-schedule"
import { getPurchasedDateKeys } from "@/lib/ticket-date-policy"
import { eventSiteNeedsReview } from "@/lib/ticket-site"
import {
    buildMembershipGuestPassSummary,
    isGoldMembershipDisplay,
    type MembershipGuestPassSummary,
} from "@/lib/membership-guest-pass"

// Tope del panel manual para membresías con varios ingresos por día (ORO,
// BRONCE/PLATA con doble asistencia). Debe coincidir con lookup/route.ts.
const MEMBERSHIP_MAX_DAILY_SCANS = 2
const SEARCH_LIMIT = 20

export const runtime = "nodejs"

export async function POST(request: NextRequest) {
    try {
        const access = await getScannerAccess()

        if (!access) {
            return NextResponse.json(
                { success: false, error: "No autorizado" },
                { status: 401 }
            )
        }

        const body = await request.json()
        const eventId = typeof body?.eventId === "string" ? body.eventId.trim() : ""
        const query = typeof body?.query === "string" ? body.query.trim() : ""
        const allPresales = body?.scope === "presales"

        if (!eventId && !allPresales) {
            return NextResponse.json(
                { success: false, error: "Evento requerido" },
                { status: 400 }
            )
        }

        if (query.length < 3) {
            return NextResponse.json(
                { success: false, error: "Ingresa al menos 3 caracteres" },
                { status: 400 }
            )
        }

        const today = getTodayDateString()
        const month = today.slice(0, 7)
        const isFullDni = /^\d{8}$/.test(query)
        const documentMatch = isFullDni ? { equals: query } : { contains: query }
        const tickets = await prisma.ticket.findMany({
            where: {
                ...(allPresales ? {} : { eventId }),
                event: {
                    ...access.eventFilter,
                    ...(allPresales ? getCurrentAcademyPresaleFilter() : {}),
                },
                status: "ACTIVE",
                OR: [
                    { attendeeDni: documentMatch },
                    { attendeeName: { contains: query, mode: "insensitive" } },
                    { user: { dni: documentMatch } },
                    { user: { name: { contains: query, mode: "insensitive" } } },
                    ...(isFullDni ? [{ order: { buyerDocType: "1", buyerDocNumber: query } }] : []),
                ],
            },
            include: {
                event: true,
                ticketType: true,
                entitlements: { orderBy: { date: "asc" } },
                monthlySchedules: true,
                _count: { select: { membershipGuestPasses: { where: { month } } } },
                user: { select: { name: true, dni: true } },
            },
            take: SEARCH_LIMIT + 1,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        })

        const todayDate = new Date(`${today}T12:00:00Z`)

        const results = await Promise.all(
            tickets.slice(0, SEARCH_LIMIT).filter((ticket) =>
                ticket.ticketType.eventId === ticket.eventId && !eventSiteNeedsReview(ticket.event)
            ).map(async (ticket) => {
                const scanTicket = ticket as unknown as ScanTicket

                // Generate entitlements if missing
                const schedule = scanTicket.entitlements.length === 0 && !isMembershipTicket(scanTicket)
                    ? await getPurchasedTicketSchedule(scanTicket)
                    : { selections: [], needsReview: false }
                const validDays = schedule.needsReview ? [] : generateEntitlements(scanTicket, getPurchasedDateKeys(schedule.selections))
                if (validDays.length > 0) {
                    await prisma.ticketDayEntitlement.createMany({
                        data: validDays.map((date) => ({
                            ticketId: ticket.id,
                            date,
                            status: "AVAILABLE" as const,
                        })),
                        skipDuplicates: true,
                    })

                    scanTicket.entitlements = await prisma.ticketDayEntitlement.findMany({
                        where: { ticketId: ticket.id },
                        orderBy: { date: "asc" },
                    })
                }

                let attendance = buildAttendanceSummary(scanTicket)

                const todayEntitlement = scanTicket.entitlements.find((e) =>
                    matchesToday(e.date, today)
                )
                let todayStatus: "AVAILABLE" | "USED" | "NO_ENTITLEMENT" = "NO_ENTITLEMENT"
                if (todayEntitlement) {
                    todayStatus = todayEntitlement.status === "USED" ? "USED" : "AVAILABLE"
                } else if (attendance.remaining > 0) {
                    // Package tickets can create entitlements on the fly
                    todayStatus = "AVAILABLE"
                }

                // Info de membresía (plan/horario/frecuencia) para mostrar en la tarjeta.
                const display = buildMembershipDisplay(scanTicket, today)

                // Varios ingresos por día (ORO, BRONCE/PLATA con doble asistencia):
                // el cupo se cuenta por SCANS VALID del mes (no por entitlements-día).
                // Se expone también el conteo del día para el tope de 2/día del panel.
                let membership:
                    | (MembershipDisplay & {
                          dailyLimit?: number
                          dailyUsed?: number
                          guestPasses?: MembershipGuestPassSummary
                      })
                    | null = display

                const guestPasses = isGoldMembershipDisplay(display)
                    ? buildMembershipGuestPassSummary(ticket._count.membershipGuestPasses)
                    : undefined

                if (membership && guestPasses) {
                    membership = { ...membership, guestPasses }
                }

                if (display && membershipAllowsMultipleDailyScans(scanTicket)) {
                    const anchor = getMembershipAnchor(scanTicket)
                    const period = anchor ? getMembershipQuotaPeriod(today, anchor) : null
                    const limit = getMembershipMonthlyClassLimit(scanTicket, today)

                    const [monthlyUsed, dailyUsed] = await Promise.all([
                        period
                            ? prisma.scan.count({
                                  where: {
                                      ticketId: ticket.id,
                                      result: "VALID",
                                      date: {
                                          gte: new Date(`${period.startStr}T00:00:00Z`),
                                          lt: new Date(`${period.endStr}T00:00:00Z`),
                                      },
                                  },
                              })
                            : Promise.resolve(0),
                        prisma.scan.count({
                            where: { ticketId: ticket.id, result: "VALID", date: todayDate },
                        }),
                    ])

                    attendance = {
                        total: limit > 0 ? limit : monthlyUsed,
                        used: monthlyUsed,
                        remaining: limit > 0 ? Math.max(limit - monthlyUsed, 0) : 0,
                    }
                    membership = {
                        ...display,
                        dailyLimit: MEMBERSHIP_MAX_DAILY_SCANS,
                        dailyUsed,
                        ...(guestPasses ? { guestPasses } : {}),
                    }
                }

                return {
                    id: ticket.id,
                    ticketCode: ticket.ticketCode,
                    attendeeName: ticket.attendeeName || ticket.user?.name || null,
                    attendeeDni: ticket.attendeeDni || ticket.user?.dni || null,
                    event: { id: ticket.eventId, title: ticket.event.title, venue: ticket.event.venue },
                    ticketType: {
                        name: ticket.ticketType.name,
                        isPackage: ticket.ticketType.isPackage,
                    },
                    attendance,
                    todayStatus,
                    membership,
                }
            })
        )

        return NextResponse.json({ success: true, data: results, truncated: tickets.length > SEARCH_LIMIT })
    } catch (error) {
        console.error("Scan search error:", error)
        return NextResponse.json(
            { success: false, error: "Error al buscar tickets" },
            { status: 500 }
        )
    }
}
