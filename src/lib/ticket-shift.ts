import { normalizeScheduleDate, normalizeShiftLabel, type ScheduleSelection } from "@/lib/ticket-schedule"

export function getExpectedShiftForDate(selections: ScheduleSelection[], date: string): string | null {
    const normalizedDate = normalizeScheduleDate(date)
    if (!normalizedDate) return null
    return selections.find((selection) => selection.date === normalizedDate)?.shift ?? null
}

export function shortShiftLabel(shift: string): string {
    return shift.replace(/\s*\(\d{1,2}:\d{2}\s*[-–]\s*\d{1,2}:\d{2}\)\s*$/, "").trim()
}

export function shiftsMatch(left: string | null | undefined, right: string | null | undefined): boolean {
    const a = normalizeShiftLabel(left)?.toLowerCase() ?? null
    const b = normalizeShiftLabel(right)?.toLowerCase() ?? null
    if (a === b) return true
    // Compatibilidad con las etiquetas antiguas que omitían el rango de horas.
    return Boolean(a && b && (shortShiftLabel(a) === b || shortShiftLabel(b) === a))
}

export function getMatchingShift(options: string[], selected: string | null | undefined): string | null {
    const key = normalizeShiftLabel(selected)?.toLowerCase()
    if (!key) return null
    const exact = options.find((option) => normalizeShiftLabel(option)?.toLowerCase() === key)
    if (exact) return exact
    const matches = options.filter((option) => shiftsMatch(option, selected))
    return matches.length === 1 ? matches[0] : null
}

export function matchesPurchasedShift(options: string[], expected: string, selected: string): boolean {
    const canonicalExpected = getMatchingShift(options, expected) ?? expected
    const possibleShifts = Array.from(new Set([...options, canonicalExpected]))
    return getMatchingShift(possibleShifts, selected) === canonicalExpected
}
