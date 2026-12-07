import {
    normalizeScheduleSelections,
    type ScheduleSelection,
} from "@/lib/ticket-schedule"

type RawAttendee = {
    name?: unknown
    dni?: unknown
    scheduleSelections?: unknown
}

export const TICKET_SCHEDULE_REVIEW_MESSAGE = "No pudimos confirmar el turno de esta entrada. Comunícate con soporte con el código de tu entrada."

const normalizeName = (value: unknown): string =>
    typeof value === "string" ? value.trim().toLowerCase().replace(/\s+/g, " ") : ""

const normalizeDocument = (value: unknown): string =>
    typeof value === "string" ? value.trim().toUpperCase().replace(/\s+/g, "") : ""

export function resolveTicketSchedule(input: {
    storedSelections?: unknown
    attendees: unknown
    attendeeName: string | null
    attendeeDni: string | null
    ticketDates: string[]
}): { selections: ScheduleSelection[]; needsReview: boolean } {
    if (Array.isArray(input.storedSelections)) {
        return { selections: normalizeScheduleSelections(input.storedSelections), needsReview: false }
    }
    if (!Array.isArray(input.attendees)) return { selections: [], needsReview: false }

    const candidates = input.attendees.flatMap((raw) => {
        if (!raw || typeof raw !== "object") return []
        const attendee = raw as RawAttendee
        return [{
            name: normalizeName(attendee.name),
            dni: normalizeDocument(attendee.dni),
            selections: normalizeScheduleSelections(attendee.scheduleSelections),
        }]
    })
    if (!candidates.some((candidate) => candidate.selections.length > 0)) {
        return { selections: [], needsReview: false }
    }

    const targetName = normalizeName(input.attendeeName)
    const targetDni = normalizeDocument(input.attendeeDni)
    const matchingDocument = targetDni ? candidates.filter((candidate) => candidate.dni === targetDni) : []
    const compatible = candidates.filter((candidate) => !targetDni || !candidate.dni || candidate.dni === targetDni)
    const matchingName = targetName ? compatible.filter((candidate) => candidate.name === targetName) : []
    const matchingBoth = matchingDocument.filter((candidate) => targetName && candidate.name === targetName)
    const matchingIdentity = matchingBoth.length ? matchingBoth : matchingDocument.length ? matchingDocument : matchingName
    const anonymous = compatible.filter((candidate) => !candidate.name && !candidate.dni)
    const eligible = matchingIdentity.length ? matchingIdentity : anonymous

    const ticketDates = new Set(input.ticketDates)
    const ticketDateKey = [...ticketDates].sort().join(";")
    const exactDates = eligible.filter(({ selections }) =>
        buildTicketDateGroupKey(selections) === ticketDateKey
    )
    const matchingDates = ticketDates.size === 0 ? eligible : exactDates.length ? exactDates : eligible.filter(
        ({ selections }) => selections.length > 0 && selections.every(({ date }) => ticketDates.has(date))
    )

    const distinct = new Map(matchingDates.map(({ selections }) => {
        const key = JSON.stringify(selections.map(({ date, shift }) => [date, shift]).sort())
        return [key, selections] as const
    }))
    if (distinct.size === 1) {
        return { selections: distinct.values().next().value ?? [], needsReview: false }
    }

    // Los carnés antiguos no guardan qué fila del pedido los originó.
    return { selections: [], needsReview: true }
}

/** The group identity deliberately ignores shifts and ticket categories. */
export function buildTicketDateGroupKey(selections: ScheduleSelection[]): string | null {
    const dates = Array.from(new Set(selections.map((selection) => selection.date).filter(Boolean))).sort()
    return dates.length > 0 ? dates.join(";") : null
}

export function mergeGroupScheduleSelections(
    selections: ScheduleSelection[][]
): ScheduleSelection[] {
    const unique = new Map<string, ScheduleSelection>()
    for (const selection of selections.flat()) {
        const shift = (selection.shift ?? "").trim()
        unique.set(`${selection.date}|${shift}`, { date: selection.date, shift })
    }
    return Array.from(unique.values()).sort(
        (left, right) => left.date.localeCompare(right.date)
            || (left.shift ?? "").localeCompare(right.shift ?? "")
    )
}
