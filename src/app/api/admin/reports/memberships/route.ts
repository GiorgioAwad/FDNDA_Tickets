import { NextRequest, NextResponse } from "next/server"
import { UserRole } from "@prisma/client"

import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { resolveAbioSucursalName } from "@/lib/abio-sucursales"
import { getCurrentUser } from "@/lib/auth"
import { toScanTicket } from "@/lib/membership-admin-snapshot"
import { formatScheduleForSheet } from "@/lib/membership-report-format"
import { formatScheduleSummary, getMembershipScheduleProfile } from "@/lib/membership-schedule"
import { ensureMembershipScheduleCatalog } from "@/lib/membership-schedule-catalog"
import { isMembershipTicketType, locateTicketAttendee } from "@/lib/membership-transfer"
import { prisma } from "@/lib/prisma"
import { getTodayDateString } from "@/lib/qr"
import { getAcMatriculaFromGroupKey } from "@/lib/servilex-invoice-guard"
import {
    getEffectiveScheduleSelection,
    getMembershipAccessStatus,
    getMembershipAnchor,
    getMembershipPeriod,
} from "@/lib/scan-helpers"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const STATUS_LABEL: Record<string, string> = {
    OK: "Vigente",
    NOT_STARTED: "Por empezar",
    EXPIRED: "Vencida",
    FROZEN: "Congelada",
    BLACKOUT: "Pausa (verano)",
    NOT_APPLICABLE: "Vigente",
}

/**
 * Reporte de membresías vendidas, armado desde la base de datos (reemplaza la
 * hoja de inscripciones llenada a mano): una fila por carnet activo con su sede,
 * plan, horario vigente del mes, estado, vencimiento, boleta y contacto.
 */
export async function GET(request: NextRequest) {
    const user = await getCurrentUser()
    if (!user || user.role !== UserRole.ADMIN) {
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
    }
    try {
        await ensureMembershipScheduleCatalog()
        const params = request.nextUrl.searchParams
        const sucursal = params.get("sucursal") || undefined
        const eventId = params.get("eventId") || undefined
        const today = getTodayDateString()

        const tickets = await prisma.ticket.findMany({
            where: {
                status: "ACTIVE",
                order: { status: "PAID" },
                ticketType: { monthlyClassLimit: { gt: 0 }, membershipDurationMonths: { gt: 0 } },
                ...(eventId ? { eventId } : {}),
                ...(sucursal ? { event: { servilexSucursalCode: sucursal } } : {}),
            },
            orderBy: [{ eventId: "asc" }, { attendeeName: "asc" }],
            take: 10_000,
            select: {
                id: true,
                ticketCode: true,
                attendeeName: true,
                attendeeDni: true,
                status: true,
                eventId: true,
                ticketTypeId: true,
                membershipStartDate: true,
                membershipSchedule: true,
                createdAt: true,
                monthlySchedules: { select: { monthIndex: true, selection: true } },
                membershipFreeze: { select: { month: true, additionalMonths: true, startDate: true, endDate: true } },
                event: {
                    select: {
                        title: true,
                        startDate: true,
                        endDate: true,
                        servilexSucursalCode: true,
                        membershipStartFixed: true,
                        summerMembershipLastDay: true,
                        membershipFreezeStart: true,
                        membershipFreezeEnd: true,
                        membershipFreezeExtensionMonths: true,
                        membershipBlackoutExceptions: true,
                    },
                },
                ticketType: {
                    select: {
                        name: true,
                        price: true,
                        isPackage: true,
                        monthlyClassLimit: true,
                        membershipDurationMonths: true,
                        membershipScheduleKey: true,
                    },
                },
                order: {
                    select: {
                        provider: true,
                        buyerName: true,
                        buyerEmail: true,
                        buyerPhone: true,
                        paidAt: true,
                        orderItems: { select: { ticketTypeId: true, attendeeData: true } },
                        invoices: { select: { status: true, servilexGroupKey: true, invoiceNumber: true } },
                    },
                },
                user: { select: { email: true } },
            },
        })

        const rows = tickets
            .filter((t) => isMembershipTicketType(t.ticketType))
            .map((t) => {
                const scanTicket = toScanTicket({ ...t, entitlements: [] })
                const anchor = getMembershipAnchor(scanTicket)
                const period = anchor ? getMembershipPeriod(today, anchor) : null
                const selection = getEffectiveScheduleSelection(scanTicket, period?.index ?? 0)
                const access = getMembershipAccessStatus(scanTicket, today)
                const item = t.order.orderItems.find((i) => i.ticketTypeId === t.ticketTypeId)
                const attendees = Array.isArray(item?.attendeeData) ? item!.attendeeData : []
                const located = locateTicketAttendee(attendees, t)
                const attendee = located.index === null ? null : (attendees[located.index] as Record<string, unknown> | null)
                const matricula = attendee && (typeof attendee.matricula === "string" || typeof attendee.matricula === "number") ? String(attendee.matricula) : ""
                const invoice = matricula
                    ? t.order.invoices.find((inv) => inv.status === "ISSUED" && getAcMatriculaFromGroupKey(inv.servilexGroupKey) === matricula.toUpperCase())
                    : undefined
                const profile = getMembershipScheduleProfile(t.event.servilexSucursalCode, t.ticketType.membershipScheduleKey)
                return {
                    carnet: t.ticketCode,
                    alumno: t.attendeeName ?? "",
                    documento: t.attendeeDni ?? "",
                    matricula,
                    sede: resolveAbioSucursalName(t.event.servilexSucursalCode),
                    sedeCodigo: t.event.servilexSucursalCode,
                    evento: t.event.title,
                    tipoEntrada: t.ticketType.name,
                    plan: profile?.label ?? t.ticketType.membershipScheduleKey ?? "",
                    categoria: selection?.categoryLabel ?? "",
                    horario: selection ? formatScheduleSummary(selection) : t.ticketType.name,
                    horarioHoja: selection ? formatScheduleForSheet(selection) : "",
                    inicio: access.startStr || (anchor ? anchor.toISOString().slice(0, 10) : ""),
                    vence: access.expiryStr,
                    estado: STATUS_LABEL[access.status] ?? access.status,
                    congelado: t.membershipFreeze?.month ?? "",
                    precio: Number(t.ticketType.price),
                    medioPago: t.order.provider,
                    boleta: invoice?.invoiceNumber ?? (["PRESENCIAL", "COURTESY"].includes(t.order.provider) ? "Sin boleta (presencial/cortesía)" : matricula ? "Pendiente" : ""),
                    comprador: t.order.buyerName ?? "",
                    email: t.order.buyerEmail ?? t.user?.email ?? "",
                    telefono: t.order.buyerPhone ?? "",
                    fechaCompra: (t.order.paidAt ?? t.createdAt).toISOString().slice(0, 10),
                    ticketId: t.id,
                }
            })

        return NextResponse.json({ success: true, data: { rows, generatedAt: new Date().toISOString(), truncated: tickets.length >= 10_000 } })
    } catch (error) {
        console.error("Error en reporte de membresías:", error)
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unexpected }, { status: 500 })
    }
}
