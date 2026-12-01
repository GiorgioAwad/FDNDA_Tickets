/**
 * Formato del horario como en la hoja comercial de inscripciones
 * ("LUN-MIE-VIE 5 A 6PM", "MAR-JUE 7 A 8PM / SAB 9 A 10AM"), para que el
 * reporte del panel reemplace a la hoja llenada a mano. Módulo puro.
 */
import type { MembershipScheduleSelection } from "@/lib/membership-schedule"

const DAY = ["DOM", "LUN", "MAR", "MIE", "JUE", "VIE", "SAB"]
const ORDER = [1, 2, 3, 4, 5, 6, 0]

function hour12(hhmm: string): { h: number; m: number; pm: boolean } {
    const [hRaw, m] = hhmm.split(":").map(Number)
    return { h: hRaw % 12 === 0 ? 12 : hRaw % 12, m, pm: hRaw >= 12 }
}

function formatRange(start: string, end: string): string {
    const a = hour12(start)
    const b = hour12(end)
    const part = (t: { h: number; m: number }) => (t.m ? `${t.h}:${String(t.m).padStart(2, "0")}` : String(t.h))
    const suffixA = a.pm === b.pm ? "" : a.pm ? "PM" : "AM"
    return `${part(a)}${suffixA} A ${part(b)}${b.pm ? "PM" : "AM"}`
}

export function formatScheduleForSheet(selection: MembershipScheduleSelection | null): string {
    if (!selection) return ""
    const groups = selection.groups.length
        ? selection.groups
        : [{ weekdays: selection.sessions.map((s) => s.weekday), start: selection.sessions[0]?.start ?? "", end: selection.sessions[0]?.end ?? "" }]
    return groups
        .filter((g) => g.start && g.end)
        .map((g) => {
            const days = ORDER.filter((d) => g.weekdays.includes(d as never)).map((d) => DAY[d]).join("-")
            return `${days} ${formatRange(g.start, g.end)}`
        })
        .join(" / ")
}
