/**
 * Busca el código de horario ABIO de una franja: misma hora de inicio y fin y
 * exactamente los mismos días (M-J-S = martes, jueves y sábado). Si hay varios
 * (series duplicadas en ABIO), gana el código más bajo: la serie original, igual
 * que se eligió a mano para las preventas 2027.
 */
const DAY_FIELDS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"] as const

export interface AbioScheduleCandidate {
    horarioCodigo: string
    horaInicio: string | null
    horaFin: string | null
    domingo?: string | null
    lunes?: string | null
    martes?: string | null
    miercoles?: string | null
    jueves?: string | null
    viernes?: string | null
    sabado?: string | null
}

export function isAbioDayOn(value: unknown): boolean {
    if (typeof value !== "string") return Boolean(value)
    const v = value.trim().toUpperCase()
    return v !== "" && !["N", "NO", "0", "FALSE"].includes(v)
}

export function matchAbioScheduleCode(
    candidates: AbioScheduleCandidate[],
    slot: { start: string; end: string; weekdays: number[] }
): string | null {
    const wanted = new Set(slot.weekdays)
    const matches = candidates
        .filter(
            (c) =>
                c.horaInicio === slot.start &&
                c.horaFin === slot.end &&
                DAY_FIELDS.every((field, index) => isAbioDayOn(c[field]) === wanted.has(index))
        )
        .map((c) => c.horarioCodigo)
        .sort()
    return matches[0] ?? null
}
