import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/prisma"
import { canScanEvent, getScannerAccess } from "@/lib/scanner-access"
import { parseQRPayload, verifySignature, getTodayDateString, getLimaTime, formatDateUTC } from "@/lib/qr"
import { resolveQRToken } from "@/lib/qr-token"
import { looksLikeQRToken } from "@/lib/qr-token-format"
import { getShiftOptionsForDate, normalizeShiftLabel, parseTicketScheduleConfig } from "@/lib/ticket-schedule"
import {
    matchMembershipSession,
    formatSessionsDaysLabel,
    formatSlotLabel,
    weekdayFromDateKey,
} from "@/lib/membership-schedule"
import {
    getExpectedShiftForDate,
    getMatchingShift,
    matchesPurchasedShift,
    shiftsMatch,
} from "@/lib/ticket-shift"
import { getPurchasedTicketSchedule } from "@/lib/ticket-purchased-schedule"
import { TICKET_SCHEDULE_REVIEW_MESSAGE } from "@/lib/ticket-grouping"
import { eventSiteNeedsReview, TICKET_SITE_REVIEW_MESSAGE } from "@/lib/ticket-site"
import { canReassignToScanDate, getPurchasedDateKeys, ticketUsesPurchasedDates } from "@/lib/ticket-date-policy"
import {
    isPoolBagTicketType,
    getPoolBagCredits,
    pickReservationForShift,
} from "@/lib/pool-bag"
import { rateLimit } from "@/lib/rate-limit"
import {
    type ScanResultType,
    type ScanTicket,
    matchesToday,
    buildAttendanceSummary,
    buildMembershipMonthlySummary,
    generateEntitlements,
    isMembershipTicket,
    isFixedTermMembership,
    getMembershipAccessStatus,
    getEffectiveScheduleSelection,
    membershipAllowsMultipleDailyScans,
    getMembershipAnchor,
    getMembershipPeriod,
    getMembershipQuotaPeriod,
    isWithinEventRange,
    getMembershipMonthlyClassLimit,
} from "@/lib/scan-helpers"

export const runtime = "nodejs"

// Doble asistencia en planes con horario semanal (BRONCE/PLATA con
// allowMultipleDailyScans): el QR aplica el mismo tope de 2 ingresos/día que el
// panel manual, para proteger el cupo mensual chico (8-12 clases). ORO (sin
// horario semanal, acceso libre) mantiene ingresos ilimitados por día.
const SCHEDULED_MEMBERSHIP_MAX_DAILY_SCANS = 2

// Prewarms this route and its database connection before the first scan.
export async function GET() {
    try {
        if (!(await getScannerAccess())) {
            return NextResponse.json({ success: false, error: "No autorizado" }, { status: 401 })
        }
        return new NextResponse(null, {
            status: 204,
            headers: { "Cache-Control": "no-store" },
        })
    } catch (error) {
        console.error("Scanner warmup error:", error)
        return NextResponse.json({ success: false }, { status: 503 })
    }
}

/**
 * Marca hitos del camino de validacion para poder responder, con datos y no con
 * suposiciones, en que tramo se van los milisegundos de un escaneo en la puerta.
 * Se publica como cabecera `Server-Timing`, que Chrome grafica en la pestana Red
 * y que el escaner ademas imprime en consola.
 */
type ScanTimeline = (label: string) => void

export async function POST(request: NextRequest) {
    const startedAt = performance.now()
    const marks: string[] = []
    const mark: ScanTimeline = (label) => {
        marks.push(`${label};dur=${Math.round(performance.now() - startedAt)}`)
    }

    const response = await handleValidate(request, mark)

    mark("total")
    response.headers.set("Server-Timing", marks.join(", "))
    return response
}

async function handleValidate(request: NextRequest, mark: ScanTimeline) {
    try {
        const user = await getScannerAccess()

        if (!user) {
            return NextResponse.json(
                { success: false, error: "No autorizado" },
                { status: 401 }
            )
        }

        // Start the remote limiter immediately so request parsing and the
        // ticket lookup can overlap it instead of adding serial latency.
        const rateLimitPromise = rateLimit(`scanner:${user.id}`, "scanner")
        const enforceRateLimit = async () => {
            const { success } = await rateLimitPromise
            return success
                ? null
                : NextResponse.json(
                      { success: false, error: "Demasiados escaneos. Espera un momento." },
                      { status: 429 }
                  )
        }

        mark("auth")

        const body = await request.json()
        const { qrData, eventId } = body
        const currentShift = normalizeShiftLabel(body.currentShift)
        // Forzado de ingreso de emergencia: omite la validación estricta de
        // día/turno para piscina libre (ej. el usuario no vino el día que compró).
        // Lo pueden activar Staff y Admin (la ruta ya exige STAFF+) y queda registrado.
        const override = body.override === true

        if (typeof qrData !== "string" || !qrData.trim() || typeof eventId !== "string" || !eventId.trim()) {
            const rateLimitError = await enforceRateLimit()
            if (rateLimitError) return rateLimitError
            return NextResponse.json(
                { success: false, error: "Datos incompletos" },
                { status: 400 }
            )
        }

        if (!(await canScanEvent(user, eventId))) {
            const rateLimitError = await enforceRateLimit()
            if (rateLimitError) return rateLimitError
            return NextResponse.json(
                { success: false, valid: false, message: "Evento no disponible para tu cuenta." },
                { status: 404 }
            )
        }

        const payload = looksLikeQRToken(qrData)
            ? await resolveQRToken(qrData)
            : parseQRPayload(qrData)
        const today = getTodayDateString()
        const todayDate = new Date(`${today}T12:00:00Z`)

        if (!payload) {
            const rateLimitError = await enforceRateLimit()
            if (rateLimitError) return rateLimitError
            await logScan(null, user.id, eventId, "INVALID", "QR invalido o mal formado")
            return NextResponse.json({
                success: false,
                valid: false,
                reason: "INVALID",
                message: "Codigo QR invalido",
            })
        }

        if (!verifySignature(payload)) {
            const rateLimitError = await enforceRateLimit()
            if (rateLimitError) return rateLimitError
            if (!user.sucursalCode) await logScan(payload.ticketId, user.id, eventId, "INVALID", "Firma invalida")
            return NextResponse.json({
                success: false,
                valid: false,
                reason: "INVALID_SIGNATURE",
                message: "Codigo QR manipulado o invalido",
            })
        }

        const ticketPromise = prisma.ticket.findUnique({
            where: { id: payload.ticketId, event: user.eventFilter },
            include: {
                event: true,
                ticketType: true,
                entitlements: true,
                monthlySchedules: { select: { monthIndex: true, selection: true } },
                membershipFreeze: true,
            },
        })
        const [rateLimitError, ticketResult] = await Promise.all([
            enforceRateLimit(),
            ticketPromise,
        ])
        if (rateLimitError) return rateLimitError
        mark("ticket")
        const ticket = ticketResult as ScanTicket | null

        if (!ticket) {
            if (!user.sucursalCode) await logScan(payload.ticketId, user.id, eventId, "INVALID", "Ticket no existe")
            return NextResponse.json({
                success: false,
                valid: false,
                reason: "TICKET_NOT_FOUND",
                message: "Ticket no encontrado",
            })
        }

        const isPiscina = ticket.event?.category === "PISCINA_LIBRE"
        const clasesLabel = isPiscina ? "asistencias" : "clases"
        const scheduleConfig = parseTicketScheduleConfig(ticket.ticketType.validDays)

        if (ticket.status !== "ACTIVE") {
            await logScan(ticket.id, user.id, eventId, "EXPIRED", `Estado: ${ticket.status}`)
            return NextResponse.json({
                success: false,
                valid: false,
                reason: ticket.status === "CANCELLED" ? "CANCELLED" : "EXPIRED",
                message: ticket.status === "CANCELLED" ? "Ticket cancelado" : "Ticket expirado",
            })
        }

        if (ticket.eventId !== eventId || ticket.ticketType.eventId !== ticket.eventId) {
            await logScan(ticket.id, user.id, eventId, "WRONG_EVENT", "Evento incorrecto")
            return NextResponse.json({
                success: false,
                valid: false,
                reason: "WRONG_EVENT",
                message: "Este ticket es para otro evento",
            })
        }

        if (eventSiteNeedsReview(ticket.event)) {
            return NextResponse.json({
                success: false,
                valid: false,
                reason: "WRONG_EVENT",
                message: TICKET_SITE_REVIEW_MESSAGE,
            })
        }

        const { selections: scheduleSelections, needsReview } = isMembershipTicket(ticket)
            ? { selections: [], needsReview: false }
            : await getPurchasedTicketSchedule(ticket)
        if (needsReview && !override) {
            return NextResponse.json({
                success: false,
                valid: false,
                reason: "SCHEDULE_REVIEW",
                message: TICKET_SCHEDULE_REVIEW_MESSAGE,
            })
        }

        const validDays = generateEntitlements(ticket, getPurchasedDateKeys(scheduleSelections))
        if (validDays.length > 0) {
            await prisma.ticketDayEntitlement.createMany({
                data: validDays.map((date) => ({
                    ticketId: ticket.id,
                    date,
                    status: "AVAILABLE",
                })),
                skipDuplicates: true,
            })

            ticket.entitlements = await prisma.ticketDayEntitlement.findMany({
                where: { ticketId: ticket.id },
                orderBy: { date: "asc" },
            })
            mark("backfill")
        }

        // Validación de fecha:
        // - Piscina libre conserva la validación estricta por fecha comprada (los cupos
        //   se controlan por día, no se puede ingresar otro día con el mismo ticket).
        // - El resto de eventos permite ingresar cualquier día dentro del rango del evento.
        //   Esto cubre el fallback "compró su entrada para un día pero asiste otro día".
        const withinEventRange = isWithinEventRange(ticket, today)
        // Las fechas explícitas del tipo pueden extenderse unos días más allá
        // del rango general del evento (p. ej., el último sábado del ciclo).
        const withinConfiguredSchedule = scheduleConfig.dates.includes(today)
        // Membresías a término fijo (anual/semestral): la vigencia se desacopla del
        // rango del evento. Aplica blackout enero/febrero (freeze + extend) y la
        // ventana inicio→expiración anclada a la fecha elegida por el comprador.
        // Las membresías legacy NO entran aquí y siguen acotadas por el evento.
        const fixedTermMembership = isFixedTermMembership(ticket)
        if (isPiscina) {
            if (payload.date !== today && !override) {
                await logScan(ticket.id, user.id, eventId, "INVALID", "QR fuera de fecha")
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "QR_EXPIRED",
                    isPiscina: true,
                    message: "El QR no corresponde al dia de hoy. Abre tu ticket para actualizarlo.",
                })
            }
        } else if (fixedTermMembership && !override) {
            const access = getMembershipAccessStatus(ticket, today)
            if (access.status === "BLACKOUT") {
                await logScan(ticket.id, user.id, eventId, "WRONG_DAY", "Membresía en blackout (ene/feb)")
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "MEMBERSHIP_BLACKOUT",
                    message: "Tu membresía no aplica para enero y febrero por términos y condiciones.",
                })
            }
            if (access.status === "FROZEN") {
                await logScan(ticket.id, user.id, eventId, "WRONG_DAY", "Membresía congelada")
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "MEMBERSHIP_FROZEN",
                    message: `Tu membresía está congelada del ${formatDmy(access.freeze?.startStr ?? "")} al ${formatDmy(lastValidDay(access.freeze?.endStr ?? ""))}.`,
                })
            }
            if (access.status === "NOT_STARTED") {
                await logScan(ticket.id, user.id, eventId, "EXPIRED", "Membresía aún no inicia")
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "MEMBERSHIP_NOT_STARTED",
                    message: `Tu membresía inicia el ${formatDmy(access.startStr)}.`,
                })
            }
            if (access.status === "EXPIRED") {
                await logScan(ticket.id, user.id, eventId, "EXPIRED", "Membresía vencida")
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "MEMBERSHIP_EXPIRED",
                    message: `Tu membresía venció el ${formatDmy(lastValidDay(access.expiryStr))}.`,
                })
            }
            // status OK → continúa con el flujo normal (cupo mensual, etc.)
        } else if (!fixedTermMembership && !withinEventRange && !withinConfiguredSchedule) {
            await logScan(ticket.id, user.id, eventId, "EXPIRED", "Fecha fuera del rango del evento")
            return NextResponse.json({
                success: false,
                valid: false,
                reason: "QR_EXPIRED",
                message: "El evento no esta activo en esta fecha.",
            })
        }

        // ===== Bolsa de piscina libre: consumir una PoolVisitReservation =====
        // La bolsa no usa entitlements; cada visita es una reserva (día + horario) que
        // ya descontó su cupo. Aquí se consume la reserva de hoy que casa el turno del
        // QR (payload.shift). El día==hoy ya se validó arriba (piscina estricta).
        if (
            isPoolBagTicketType({
                eventCategory: ticket.event?.category,
                isPackage: ticket.ticketType.isPackage,
                packageDaysCount: ticket.ticketType.packageDaysCount,
            })
        ) {
            const packageDaysCount = ticket.ticketType.packageDaysCount ?? 0
            const allReservations = await prisma.poolVisitReservation.findMany({
                where: { ticketId: ticket.id, status: { in: ["RESERVED", "USED"] } },
            })
            const credits = getPoolBagCredits(allReservations, packageDaysCount)
            const qrShift = normalizeShiftLabel(payload.shift)
            const todayReservations = allReservations.filter((r) => matchesToday(r.date, today))

            let target = pickReservationForShift(todayReservations, qrShift)
            // Override de emergencia: si no hay reserva para hoy, consume la próxima
            // RESERVED (queda registrado como ingreso forzado).
            if ((!target || target.status !== "RESERVED") && override) {
                target =
                    allReservations
                        .filter((r) => r.status === "RESERVED")
                        .sort(
                            (a, b) =>
                                formatDateUTC(a.date).localeCompare(formatDateUTC(b.date)) ||
                                a.shift.localeCompare(b.shift)
                        )[0] ?? target
            }

            const ticketInfo = {
                id: ticket.id,
                ticketCode: ticket.ticketCode,
                attendeeName: ticket.attendeeName,
                attendeeDni: ticket.attendeeDni,
                eventTitle: ticket.event.title,
                ticketTypeName: ticket.ticketType.name,
            }

            if (!target) {
                const usedToday = todayReservations.some((r) => r.status === "USED")
                await logScan(
                    ticket.id,
                    user.id,
                    eventId,
                    usedToday ? "ALREADY_USED" : "WRONG_DAY",
                    usedToday ? "Bolsa: ya registrada hoy" : "Bolsa: sin reserva para hoy",
                    qrShift,
                    todayDate
                )
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: usedToday ? "ALREADY_USED" : "NO_RESERVATION",
                    isPiscina: true,
                    message: usedToday
                        ? "Ya registraste tu visita de hoy"
                        : "No tienes una reserva para hoy con esta bolsa",
                    ...(usedToday ? { ticket: ticketInfo } : {}),
                    attendance: { total: credits.total, used: credits.used, remaining: Math.max(credits.total - credits.used, 0) },
                })
            }

            if (target.status === "USED") {
                await logScan(ticket.id, user.id, eventId, "ALREADY_USED", "Bolsa: reserva ya usada", target.shift, todayDate)
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "ALREADY_USED",
                    isPiscina: true,
                    message: "Ya registraste esta visita",
                    ticket: ticketInfo,
                    scannedAt: (target.usedAt ?? new Date()).toISOString(),
                    attendance: { total: credits.total, used: credits.used, remaining: Math.max(credits.total - credits.used, 0) },
                })
            }

            const usedAt = new Date()
            const consumed = await prisma.poolVisitReservation.updateMany({
                where: { id: target.id, status: "RESERVED" },
                data: { status: "USED", usedAt },
            })
            if (consumed.count === 0) {
                await logScan(ticket.id, user.id, eventId, "ALREADY_USED", "Bolsa: ya usada por otro scanner", target.shift, todayDate)
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "ALREADY_USED",
                    isPiscina: true,
                    message: "Asistencia ya registrada",
                    ticket: ticketInfo,
                    attendance: { total: credits.total, used: credits.used, remaining: Math.max(credits.total - credits.used, 0) },
                })
            }

            await logScan(
                ticket.id,
                user.id,
                eventId,
                "VALID",
                override ? "Bolsa: OVERRIDE emergencia (fuera de dia/turno)" : "Bolsa: visita",
                target.shift,
                todayDate
            )
            const newUsed = credits.used + 1
            // Horarios seguidos el mismo día: cada uno tiene su QR (el carnet pasa
            // solo al siguiente tras este escaneo). Se avisa al personal.
            const pendingToday = todayReservations
                .filter((r) => r.status === "RESERVED" && r.id !== target.id)
                .map((r) => r.shift)
                .sort((a, b) => a.localeCompare(b))
            const baseMessage = override ? "Asistencia registrada (ingreso forzado)" : "Asistencia registrada"
            const pendingNote =
                pendingToday.length > 0
                    ? ` · Tiene ${pendingToday.length === 1 ? "1 visita más" : `${pendingToday.length} visitas más`} hoy (${pendingToday.join(", ")}): escanee el siguiente QR de su carnet`
                    : ""
            return NextResponse.json({
                success: true,
                valid: true,
                reason: "VALID",
                overridden: override,
                isPiscina: true,
                message: `${baseMessage}${pendingNote}`,
                pendingTodayShifts: pendingToday,
                ticket: { ...ticketInfo, entryDate: today },
                scannedAt: usedAt.toISOString(),
                attendance: { total: credits.total, used: newUsed, remaining: Math.max(credits.total - newUsed, 0) },
            })
        }

        // Membresías de natación con horario semanal fijo: el ingreso solo es
        // válido en los días de la frecuencia elegida y dentro de la franja horaria
        // elegida (hora Lima). El override de emergencia (Staff/Admin) lo omite y
        // queda registrado en Scan.notes (ver el logScan del flujo de éxito).
        // Horario efectivo del ciclo vigente (aplica el cambio mensual; si no
        // hay, hereda el horario de checkout). Su índice permanece anclado a la
        // fecha de inicio y es independiente del cupo por mes calendario.
        const scheduleAnchor = getMembershipAnchor(ticket)
        const scheduleMonthIndex = scheduleAnchor
            ? getMembershipPeriod(today, scheduleAnchor)?.index ?? 0
            : 0
        const weeklySchedule = getEffectiveScheduleSelection(ticket, scheduleMonthIndex)
        if (weeklySchedule && !override) {
            const weekday = weekdayFromDateKey(today)
            const match = matchMembershipSession(weeklySchedule.sessions, weekday, getLimaTime())
            if (!match.ok && match.reason === "WRONG_DAY") {
                const daysLabel = formatSessionsDaysLabel(weeklySchedule.sessions)
                await logScan(ticket.id, user.id, eventId, "WRONG_DAY", `Día fuera del horario de membresía (${daysLabel})`)
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "MEMBERSHIP_WRONG_DAY",
                    allowOverride: true,
                    message: `Tu horario de membresía es ${daysLabel}. Hoy no te corresponde.`,
                })
            }
            if (!match.ok && match.reason === "WRONG_TIME") {
                const slotLabel = formatSlotLabel({ start: match.session.start, end: match.session.end })
                await logScan(ticket.id, user.id, eventId, "WRONG_DAY", `Hora fuera de la franja de membresía (${slotLabel})`)
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "MEMBERSHIP_WRONG_TIME",
                    allowOverride: true,
                    message: `Tu horario de membresía es de ${slotLabel}. Ya no aplica a esta hora.`,
                })
            }
        }

        const strictDateSchedule = scheduleConfig.dates.length > 0
        const configuredShifts = getShiftOptionsForDate(scheduleConfig, today)
        const hasMultipleShifts = configuredShifts.length > 1

        const initialScanCount = await prisma.scan.count({
            where: { ticketId: ticket.id, result: "VALID" },
        })
        mark("schedule")
        const usesPurchasedDates = ticketUsesPurchasedDates({
            eventCategory: ticket.event?.category,
            isMembership: isMembershipTicket(ticket),
            scheduleSelections,
        })
        const expectedShift = getExpectedShiftForDate(scheduleSelections, today)
        const requiresShiftSelection = Boolean(expectedShift)
            || (scheduleConfig.requireShiftSelection && configuredShifts.length > 0)
        const qrShift = normalizeShiftLabel(payload.shift)

        // Para tickets por turno, el turno esperado viene de la compra.
        // Para full day, el turno es opcional, pero si se envia debe existir para el dia.
        // override (emergencia): se omite toda la validación de turno/hora.
        if (!override && requiresShiftSelection) {
            if (qrShift && expectedShift && !matchesPurchasedShift(configuredShifts, expectedShift, qrShift)) {
                await logScan(ticket.id, user.id, eventId, "INVALID", "Turno del QR no coincide")
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "INVALID_SHIFT",
                    message: "El QR no coincide con el turno configurado para este ticket.",
                })
            }

            if (!currentShift) {
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "SHIFT_REQUIRED",
                    message: expectedShift
                        ? `Selecciona el turno actual (${expectedShift}) para validar este ticket.`
                        : `Selecciona el turno actual para validar este ticket.`,
                })
            }

            if (expectedShift && !matchesPurchasedShift(configuredShifts, expectedShift, currentShift)) {
                await logScan(
                    ticket.id,
                    user.id,
                    eventId,
                    "WRONG_DAY",
                    `Turno incorrecto. Esperado: ${expectedShift}`
                )
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "WRONG_SHIFT",
                    message: `Este ticket es valido para el turno "${expectedShift}".`,
                })
            }

            if (!expectedShift && !getMatchingShift(configuredShifts, currentShift)) {
                await logScan(ticket.id, user.id, eventId, "WRONG_DAY", `Turno no configurado: ${currentShift}`)
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "WRONG_SHIFT",
                    message: `Este turno no esta configurado para este dia.`,
                })
            }
        } else if (!override && hasMultipleShifts && currentShift) {
            const isValidShift = getMatchingShift(configuredShifts, currentShift)
            if (!isValidShift) {
                await logScan(ticket.id, user.id, eventId, "WRONG_DAY", `Turno no configurado: ${currentShift}`)
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "WRONG_SHIFT",
                    message: `Este turno no esta configurado para este dia.`,
                })
            }
        }

        const nameMatch = ticket.ticketType.name.match(/(\d+)\s*clases?/i)
        let isPackageLike = Boolean(
            ticket.ticketType.isPackage || ticket.ticketType.packageDaysCount || nameMatch
        )
        let packageLimit = isPackageLike
            ? (ticket.ticketType.packageDaysCount ?? (nameMatch ? Number(nameMatch[1]) : null))
            : null

        // Piscina libre: tratar como paquete de 1 asistencia
        if (isPiscina) {
            isPackageLike = true
            packageLimit = 1
        }

        // Membresías: el cupo es por mes (reinicio sin acumular). Se comporta como
        // paquete, pero el "límite" y las clases usadas se cuentan dentro del mes
        // en curso (ver computeAttendance + buildMembershipMonthlySummary).
        const isMembership = isMembershipTicket(ticket)
        if (isMembership) {
            isPackageLike = true
            packageLimit = ticket.ticketType.monthlyClassLimit ?? null
        }
        const noClassesMessage = isMembership
            ? "Cupo mensual de clases agotado"
            : `No tiene ${clasesLabel} disponibles`

        // Scans validos previos del ticket. En tickets full-day (varios turnos por dia)
        // cada turno escaneado es una entrada independiente, asi que contamos por scans,
        // no por dias/entitlements.
        const multiShiftAttendance = !requiresShiftSelection && hasMultipleShifts
        let scanCount = initialScanCount

        const computeAttendance = () => {
            // Membresía: cupo del mes en curso (las clases de meses anteriores no
            // descuentan del mes actual).
            if (isMembership) {
                return buildMembershipMonthlySummary(ticket, today)
            }
            const shiftMultiplier = multiShiftAttendance ? configuredShifts.length : 1
            if (isPackageLike && packageLimit) {
                const adjustedTotal = packageLimit * shiftMultiplier
                const usedEntitlements = ticket.entitlements.filter((item) => item.status === "USED").length
                const used = Math.max(usedEntitlements, scanCount)
                return { total: adjustedTotal, used, remaining: Math.max(adjustedTotal - used, 0) }
            }
            const summary = buildAttendanceSummary(ticket)
            if (multiShiftAttendance) {
                const used = Math.max(summary.used, scanCount)
                return { total: summary.total, used, remaining: Math.max(summary.total - used, 0) }
            }
            return summary
        }

        // Membresía con varios ingresos por día (ORO, BRONCE/PLATA con doble
        // asistencia): no se bloquea el reingreso del mismo día; cada escaneo
        // cuenta como 1 clase del cupo mensual. Se cuenta por SCANS VALID del mes
        // (hay un solo entitlement por día, así que contar entitlements no
        // serviría). Se resuelve aquí, antes de la lógica normal de entitlement
        // (que sí bloquea el reingreso). Para planes con horario semanal ya pasó
        // la validación de día+hora de más arriba.
        if (membershipAllowsMultipleDailyScans(ticket)) {
            const anchor = getMembershipAnchor(ticket)
            const period = anchor ? getMembershipQuotaPeriod(today, anchor) : null
            const limit = getMembershipMonthlyClassLimit(ticket, today)
            const monthlyUsedPromise = period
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
                : Promise.resolve(0)
            const todayScansPromise = weeklySchedule
                ? prisma.scan.count({
                      where: { ticketId: ticket.id, result: "VALID", date: todayDate },
                  })
                : Promise.resolve(0)
            const [monthlyUsed, todayScans] = await Promise.all([
                monthlyUsedPromise,
                todayScansPromise,
            ])

            // Planes con horario semanal (BRONCE/PLATA): tope de 2 ingresos/día,
            // igual que el panel manual. ORO (sin horario) no tiene tope.
            if (weeklySchedule) {
                if (todayScans >= SCHEDULED_MEMBERSHIP_MAX_DAILY_SCANS) {
                    await logScan(ticket.id, user.id, eventId, "ALREADY_USED", "Límite 2 ingresos/día (doble asistencia)", currentShift, todayDate)
                    return NextResponse.json({
                        success: false,
                        valid: false,
                        reason: "ALREADY_USED",
                        message: "Límite de 2 ingresos por día alcanzado",
                        ticket: {
                            id: ticket.id,
                            ticketCode: ticket.ticketCode,
                            attendeeName: ticket.attendeeName,
                            attendeeDni: ticket.attendeeDni,
                            eventTitle: ticket.event.title,
                            ticketTypeName: ticket.ticketType.name,
                        },
                        scannedAt: new Date().toISOString(),
                        attendance: { total: limit, used: monthlyUsed, remaining: Math.max(limit - monthlyUsed, 0) },
                    })
                }
            }

            if (limit > 0 && monthlyUsed >= limit) {
                await logScan(ticket.id, user.id, eventId, "WRONG_DAY", "Cupo mensual de clases agotado", currentShift, todayDate)
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "NO_CLASSES",
                    message: "Cupo mensual de clases agotado",
                    scannedAt: new Date().toISOString(),
                    attendance: { total: limit, used: monthlyUsed, remaining: Math.max(limit - monthlyUsed, 0) },
                })
            }

            // Marca el día como asistido (para el carnet) y registra el ingreso.
            const usedAt = new Date()
            await prisma.ticketDayEntitlement.upsert({
                where: { ticketId_date: { ticketId: ticket.id, date: todayDate } },
                create: { ticketId: ticket.id, date: todayDate, status: "USED", usedAt },
                update: { status: "USED", usedAt },
            })
            await logScan(ticket.id, user.id, eventId, "VALID", "Ingreso multiple/dia (membresia)", currentShift, todayDate)

            const newUsed = monthlyUsed + 1
            return NextResponse.json({
                success: true,
                valid: true,
                reason: "VALID",
                isMembership: true,
                message: weeklySchedule && todayScans >= 1 ? "Segunda asistencia registrada" : "Asistencia registrada",
                ticket: {
                    id: ticket.id,
                    ticketCode: ticket.ticketCode,
                    attendeeName: ticket.attendeeName,
                    attendeeDni: ticket.attendeeDni,
                    eventTitle: ticket.event.title,
                    ticketTypeName: ticket.ticketType.name,
                    entryDate: today,
                },
                scannedAt: usedAt.toISOString(),
                attendance: { total: limit, used: newUsed, remaining: Math.max(limit - newUsed, 0) },
            })
        }

        // Buscar entitlement para hoy
        let entitlement = ticket.entitlements.find((e) => matchesToday(e.date, today))

        // Reasignacion automatica: se permite en tickets flexibles y, como fallback,
        // en cualquier ticket (salvo piscina libre) que se escanee dentro del rango del
        // evento. Asi, si el comprador eligio un dia pero asiste otro, su entrada
        // disponible se mueve al dia del escaneo y se contabiliza alli.
        const canReassign =
            canReassignToScanDate({
                strictDateSchedule,
                isPackageLike,
                usesPurchasedDates,
            }) || (!strictDateSchedule && !isPiscina && withinEventRange) || override
        if (!entitlement && canReassign) {
            const availableEntitlement = ticket.entitlements.find((e) => e.status === "AVAILABLE")

            if (availableEntitlement) {
                const reassignedDate = todayDate
                const moved = await prisma.ticketDayEntitlement.updateMany({
                    where: {
                        id: availableEntitlement.id,
                        status: "AVAILABLE",
                    },
                    data: { date: reassignedDate },
                })

                if (moved.count > 0) {
                    entitlement = {
                        ...availableEntitlement,
                        date: reassignedDate,
                    }
                    const idx = ticket.entitlements.findIndex((e) => e.id === availableEntitlement.id)
                    if (idx >= 0) {
                        ticket.entitlements[idx] = entitlement
                    }
                } else {
                    const latestEntitlement = await prisma.ticketDayEntitlement.findUnique({
                        where: { id: availableEntitlement.id },
                    })
                    if (latestEntitlement) {
                        entitlement = latestEntitlement
                    }
                }
            }
        }

        if (!entitlement && isPackageLike && (override || (!strictDateSchedule && !usesPurchasedDates))) {
            const attendance = computeAttendance()
            if (packageLimit && attendance.remaining <= 0) {
                await logScan(ticket.id, user.id, eventId, "WRONG_DAY", `Sin ${clasesLabel} disponibles`)
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "NO_CLASSES",
                    message: noClassesMessage,
                    scannedAt: new Date().toISOString(),
                    attendance,
                })
            }

            entitlement = await prisma.ticketDayEntitlement.create({
                data: {
                    ticketId: ticket.id,
                    date: todayDate,
                    status: "AVAILABLE",
                },
            })
            ticket.entitlements.push(entitlement)
        }

        if (!entitlement) {
            const attendance = computeAttendance()
            if (packageLimit && attendance.remaining <= 0) {
                await logScan(ticket.id, user.id, eventId, "WRONG_DAY", `Sin ${clasesLabel} disponibles`)
                return NextResponse.json({
                    success: false,
                    valid: false,
                    reason: "NO_CLASSES",
                    message: `No tiene ${clasesLabel} disponibles`,
                    scannedAt: new Date().toISOString(),
                    attendance,
                })
            }

            const wrongDayMessage = strictDateSchedule
                ? "Este ticket no es valido para hoy"
                : noClassesMessage
            await logScan(ticket.id, user.id, eventId, "WRONG_DAY", wrongDayMessage)
            return NextResponse.json({
                success: false,
                valid: false,
                reason: strictDateSchedule ? "WRONG_DAY" : "NO_CLASSES",
                message: wrongDayMessage,
                scannedAt: new Date().toISOString(),
                attendance,
            })
        }

        if (entitlement.status === "USED") {
            // Si hay multiples turnos, permitir un scan por cada turno distinto
            if (!requiresShiftSelection && hasMultipleShifts && currentShift) {
                const todayScans = await prisma.scan.findMany({
                    where: {
                        ticketId: ticket.id,
                        result: "VALID",
                        date: entitlement.date,
                    },
                    select: { shift: true },
                })

                const alreadyScannedThisShift = todayScans.some(
                    (scanItem) => shiftsMatch(scanItem.shift, currentShift)
                )

                if (!alreadyScannedThisShift) {
                    // Turno diferente, permitir scan
                    const usedAt = new Date()
                    await logScan(ticket.id, user.id, eventId, "VALID", undefined, currentShift, entitlement.date)
                    scanCount += 1

                    return NextResponse.json({
                        success: true,
                        valid: true,
                        reason: "VALID",
                        message: "Asistencia registrada",
                        ticket: {
                            id: ticket.id,
                            ticketCode: ticket.ticketCode,
                            attendeeName: ticket.attendeeName,
                            attendeeDni: ticket.attendeeDni,
                            eventTitle: ticket.event.title,
                            ticketTypeName: ticket.ticketType.name,
                            entryDate: today,
                        },
                        scannedAt: usedAt.toISOString(),
                        attendance: computeAttendance(),
                    })
                }
            }

            await logScan(ticket.id, user.id, eventId, "ALREADY_USED", "Ya usado hoy", currentShift)
            return NextResponse.json({
                success: false,
                valid: false,
                reason: "ALREADY_USED",
                message: hasMultipleShifts && currentShift
                    ? "Ya registrado en este turno"
                    : "Asistencia ya registrada hoy",
                ticket: {
                    id: ticket.id,
                    ticketCode: ticket.ticketCode,
                    attendeeName: ticket.attendeeName,
                    attendeeDni: ticket.attendeeDni,
                    eventTitle: ticket.event.title,
                    ticketTypeName: ticket.ticketType.name,
                    usedAt: entitlement.usedAt,
                },
                scannedAt: (entitlement.usedAt ?? new Date()).toISOString(),
                attendance: computeAttendance(),
            })
        }

        const usedAt = new Date()
        const markUsed = await prisma.ticketDayEntitlement.updateMany({
            where: {
                id: entitlement.id,
                status: "AVAILABLE",
            },
            data: {
                status: "USED",
                usedAt,
            },
        })

        mark("markUsed")

        if (markUsed.count === 0) {
            const latest = await prisma.ticketDayEntitlement.findUnique({
                where: { id: entitlement.id },
                select: { usedAt: true },
            })

            await logScan(ticket.id, user.id, eventId, "ALREADY_USED", "Ya usado por otro scanner", currentShift)
            return NextResponse.json({
                success: false,
                valid: false,
                reason: "ALREADY_USED",
                message: "Asistencia ya registrada hoy",
                ticket: {
                    id: ticket.id,
                    ticketCode: ticket.ticketCode,
                    attendeeName: ticket.attendeeName,
                    attendeeDni: ticket.attendeeDni,
                    eventTitle: ticket.event.title,
                    ticketTypeName: ticket.ticketType.name,
                    usedAt: latest?.usedAt ?? null,
                },
                scannedAt: (latest?.usedAt ?? new Date()).toISOString(),
                attendance: computeAttendance(),
            })
        }

        entitlement.status = "USED"
        entitlement.usedAt = usedAt

        await logScan(
            ticket.id,
            user.id,
            eventId,
            "VALID",
            override ? "OVERRIDE emergencia (fuera de dia/turno)" : undefined,
            currentShift,
            entitlement.date
        )

        return NextResponse.json({
            success: true,
            valid: true,
            reason: "VALID",
            overridden: override,
            isMembership,
            message: override ? "Asistencia registrada (ingreso forzado)" : "Asistencia registrada",
            ticket: {
                id: ticket.id,
                ticketCode: ticket.ticketCode,
                attendeeName: ticket.attendeeName,
                attendeeDni: ticket.attendeeDni,
                eventTitle: ticket.event.title,
                ticketTypeName: ticket.ticketType.name,
                entryDate: today,
            },
            scannedAt: usedAt.toISOString(),
            attendance: computeAttendance(),
        })
    } catch (error) {
        console.error("Scan validation error:", error)
        return NextResponse.json(
            { success: false, error: "Error al validar" },
            { status: 500 }
        )
    }
}

// "YYYY-MM-DD" -> "DD/MM/YYYY" (string-based, sin Date para evitar desfases TZ).
function formatDmy(isoDate: string): string {
    const [y, m, d] = isoDate.split("-")
    if (!y || !m || !d) return isoDate
    return `${d}/${m}/${y}`
}

// Último día vigente (la expiración es exclusiva). Resta un día sobre una fecha
// pura UTC; es solo para el mensaje al staff.
function lastValidDay(expiryExclusive: string): string {
    if (!expiryExclusive) return expiryExclusive
    const d = new Date(`${expiryExclusive}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() - 1)
    return formatDateUTC(d)
}

async function logScan(
    ticketId: string | null,
    staffId: string,
    eventId: string,
    result: ScanResultType,
    notes?: string,
    shift?: string | null,
    scanDate?: Date | null
) {
    if (!ticketId) return

    // El registro de auditoría NO bloquea la respuesta. Antes cada camino hacía
    // `await` de este INSERT, así que el operador en la puerta pagaba un viaje
    // completo a Neon por escaneo para una escritura que nadie lee dentro del
    // request (`initialScanCount` y `todayScans` se leen al inicio, antes de
    // este log). El proceso es un Node de larga vida en Docker, no serverless,
    // así que la escritura se completa igual después de responder.
    void prisma.scan
        .create({
            data: {
                ticketId,
                staffId,
                eventId,
                // `date` es el DÍA de la entrada consumida (no el timestamp del escaneo,
                // que vive en `scannedAt`). Guardar el día del entitlement evita el
                // desfase de zona horaria que dejaba los cuadros del carnet en 0 e
                // inflaba el total con entitlements fantasma.
                date: scanDate ?? new Date(),
                result,
                shift: shift || null,
                notes,
            },
        })
        .catch((error) => {
            console.error("Failed to log scan:", error)
        })
}
