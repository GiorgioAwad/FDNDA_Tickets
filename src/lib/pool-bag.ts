import { normalizeShiftLabel } from "@/lib/ticket-schedule"
import { shiftsMatch } from "@/lib/ticket-shift"

// ==================== BOLSA DE PISCINA LIBRE ("10 visitas") ====================
//
// Una "bolsa" es un TicketType paquete dentro de un evento PISCINA_LIBRE: se compra
// una vez (N créditos = packageDaysCount) y luego el titular reserva cada visita
// eligiendo fecha + horario. Cada reserva consume el cupo del horario elegido en
// ticket_type_date_inventories y se guarda en PoolVisitReservation. Los "horarios"
// son los TicketTypes NO-paquete del mismo evento (los slots vendibles sueltos).

export { isPoolBagTicketType, isPoolSlotTicketType } from "@/lib/pool-bag-classification"

export type PoolReservationStatusLike = "RESERVED" | "USED" | "CANCELLED"

export interface PoolBagCredits {
    total: number
    used: number
    reserved: number
    // Reservas RESERVED de un día ya pasado (no asistió): el crédito se pierde.
    missed: number
    available: number
}

const toDateKey = (value: Date | string): string =>
    typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10)

// Créditos de la bolsa a partir de sus reservas. `available` = lo que aún puede
// reservar; `reserved` = tomadas para hoy o adelante; `used` = ya escaneadas;
// `missed` = reservadas para un día que ya pasó sin escanear (no-show: el crédito
// queda consumido). Sin `today` no se separan los no-show (cuentan en reserved).
export function getPoolBagCredits(
    reservations: Array<{ status: PoolReservationStatusLike; date?: Date | string }>,
    packageDaysCount: number | null | undefined,
    today?: string
): PoolBagCredits {
    const total = typeof packageDaysCount === "number" && packageDaysCount > 0 ? packageDaysCount : 0
    const used = reservations.filter((r) => r.status === "USED").length
    const pending = reservations.filter((r) => r.status === "RESERVED")
    const missed = today
        ? pending.filter((r) => r.date !== undefined && toDateKey(r.date) < today).length
        : 0
    const reserved = pending.length - missed
    return { total, used, reserved, missed, available: Math.max(total - used - reserved - missed, 0) }
}

// Minutos desde medianoche del inicio / fin de un label "HH:MM-HH:MM". null si el
// label no tiene ese formato (p. ej. un horario sin horas configuradas).
const SHIFT_RANGE_REGEX = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/
export function getShiftBoundsMinutes(shift: string | null | undefined): { start: number; end: number } | null {
    const match = SHIFT_RANGE_REGEX.exec((shift ?? "").trim())
    if (!match) return null
    return {
        start: Number(match[1]) * 60 + Number(match[2]),
        end: Number(match[3]) * 60 + Number(match[4]),
    }
}

// El titular puede cancelar una reserva hasta que empiece su horario (hora Lima):
// cualquier día futuro, o hoy si el horario aún no empezó. Si no se conoce la hora
// de inicio, hoy ya no se puede cancelar.
export function canCancelPoolReservation(input: {
    date: string
    startMinutes: number | null
    today: string
    nowMinutes: number
}): boolean {
    if (input.date > input.today) return true
    if (input.date < input.today) return false
    return input.startMinutes !== null && input.startMinutes > input.nowMinutes
}

// Reserva de HOY cuyo QR se muestra en el carnet: la primera RESERVED por horario
// que aún no terminó; si todas terminaron, la primera RESERVED (el escáner decide).
// Así, tras escanear la primera, el carnet pasa sola a la siguiente.
export function pickTodayQrReservation<T extends { shift: string; status: PoolReservationStatusLike }>(
    todayReservations: T[],
    nowMinutes: number
): T | null {
    const pending = todayReservations
        .filter((r) => r.status === "RESERVED")
        .sort((a, b) => a.shift.localeCompare(b.shift))
    if (pending.length === 0) return null
    const notEnded = pending.find((r) => {
        const bounds = getShiftBoundsMinutes(r.shift)
        return !bounds || bounds.end > nowMinutes
    })
    return notEnded ?? pending[0]
}

export function limaTimeToMinutes(hhmm: string): number {
    const [h, m] = hhmm.split(":").map(Number)
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0)
}

// Etiqueta canónica del horario ("07:00-08:00") a partir del servilexExtraConfig del
// slot. Es la que se guarda en PoolVisitReservation.shift y viaja en el QR; el
// escáner la compara con shiftsMatch. Si no hay horas configuradas, cae al nombre.
export function getPoolSlotShiftLabel(input: {
    name: string
    servilexExtraConfig?: unknown
}): string {
    const cfg = input.servilexExtraConfig
    if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) {
        const record = cfg as Record<string, unknown>
        const horaInicio = typeof record.horaInicio === "string" ? record.horaInicio.trim() : ""
        const horaFin = typeof record.horaFin === "string" ? record.horaFin.trim() : ""
        if (horaInicio && horaFin) return `${horaInicio}-${horaFin}`
    }
    return input.name.trim()
}

// Minutos desde medianoche de la hora de inicio del horario (para ordenar y filtrar
// slots ya pasados hoy). null si no hay horaInicio configurada.
export function getPoolSlotStartMinutes(input: { servilexExtraConfig?: unknown }): number | null {
    const cfg = input.servilexExtraConfig
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null
    const raw = (cfg as Record<string, unknown>).horaInicio
    if (typeof raw !== "string") return null
    const match = /^(\d{2}):(\d{2})$/.exec(raw.trim())
    if (!match) return null
    const hours = Number(match[1])
    const minutes = Number(match[2])
    if (Number.isNaN(hours) || Number.isNaN(minutes)) return null
    return hours * 60 + minutes
}

// Elige la reserva objetivo entre las de un mismo día. Prioriza la que coincide con
// el turno pedido (del QR o del escáner); si no hay match, cae a la primera RESERVED
// por horario (orden alfabético del label = orden horario en "HH:MM-HH:MM").
export function pickReservationForShift<
    T extends { shift: string; status: PoolReservationStatusLike }
>(reservations: T[], requestedShift: string | null | undefined): T | null {
    if (reservations.length === 0) return null

    const wanted = normalizeShiftLabel(requestedShift)
    if (wanted) {
        const exact = reservations.find((r) => shiftsMatch(r.shift, wanted))
        if (exact) return exact
    }

    const reserved = reservations
        .filter((r) => r.status === "RESERVED")
        .sort((a, b) => a.shift.localeCompare(b.shift))
    if (reserved.length > 0) return reserved[0]

    // Todas USED: devuelve la que casa el turno pedido, o la primera, para responder
    // "ya registrada" con datos correctos.
    return reservations.slice().sort((a, b) => a.shift.localeCompare(b.shift))[0] ?? null
}
