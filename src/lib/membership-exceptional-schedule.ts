/**
 * Horario excepcional de membresía (combinación de días que el catálogo no
 * ofrece, p. ej. Lun-Jue-Vie) desde el panel. Reemplaza a los scripts
 * change-alexis-flores-schedule.ts / issue-emiliano-zubia-membership.ts.
 *
 * Patrón "validar y sustituir":
 *  1. Se valida con una entrada REAL del catálogo (misma categoría) para heredar
 *     los bloqueos y etiquetas del cambio de horario normal.
 *  2. Se sustituyen sessions/groups/frequencyLabel por la combinación pedida,
 *     conservando profileKey, category y frequency del plan.
 *  3. Cada sesión por separado debe existir en el catálogo de la sede (algún
 *     grupo de días de esa categoría ofrece ese día y esa hora): la excepción
 *     es la COMBINACIÓN, nunca abre una franja que la piscina no atiende.
 *
 * Prohibido en planes con cupo por franja (verano): ahí cada reserva se revalida
 * contra el catálogo y un horario fuera de él bloquearía TODAS las ventas.
 */
import {
    formatSessionsDaysLabel,
    type MembershipScheduleInput,
    type MembershipScheduleProfile,
    type MembershipScheduleSelection,
    type ScheduleCategoryId,
    type Weekday,
} from "@/lib/membership-schedule"
import { profileHasSlotCapacity } from "@/lib/membership-slot-capacity"
import type { MembershipChangePlan } from "@/lib/membership-transfer"

export interface ExceptionalSession {
    weekday: number
    start: string
    end: string
}

type Ok = Extract<MembershipChangePlan, { ok: true }>

/** Horas que la sede ofrece para un día y categoría (unión de todas sus frecuencias). */
export function catalogHoursForDay(profile: MembershipScheduleProfile, category: string, weekday: number): Array<{ start: string; end: string }> {
    const cat = profile.categories.find((c) => c.id === category)
    const seen = new Map<string, { start: string; end: string }>()
    for (const frequency of cat?.frequencies ?? []) {
        for (const group of frequency.dayGroups) {
            if (!group.weekdays.includes(weekday as Weekday)) continue
            for (const hour of group.hours) seen.set(`${hour.start}-${hour.end}`, { start: hour.start, end: hour.end })
        }
    }
    return [...seen.values()].sort((a, b) => a.start.localeCompare(b.start))
}

export function buildExceptionalSelection(input: {
    profile: MembershipScheduleProfile
    sucursalCode: string
    category: string
    sessions: ExceptionalSession[]
}): { ok: true; baseInput: MembershipScheduleInput; selection: MembershipScheduleSelection } | { ok: false; error: string } {
    const { profile } = input
    // Boolean(): evita que el type guard estreche `profile` a never en la rama falsa.
    const hasSlotCapacity = Boolean(profileHasSlotCapacity(profile))
    if (hasSlotCapacity) {
        return {
            ok: false,
            error: "Este plan tiene cupo por horario (como verano): un horario especial bloquearía las ventas de todo el plan. Usa un horario del catálogo o agrega la franja en Horarios de membresía.",
        }
    }
    const category = profile.categories.find((c) => c.id === input.category)
    if (!category) return { ok: false, error: "Elige si el alumno es adulto o niño." }
    const weekdays = input.sessions.map((s) => s.weekday)
    if (input.sessions.length === 0) return { ok: false, error: "Marca al menos un día con su horario." }
    if (new Set(weekdays).size !== weekdays.length) return { ok: false, error: "Cada día puede tener un solo horario." }
    for (const session of input.sessions) {
        const offered = catalogHoursForDay(profile, category.id, session.weekday)
        if (!offered.some((h) => h.start === session.start && h.end === session.end)) {
            const dayName = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"][session.weekday] ?? "ese día"
            return {
                ok: false,
                error: `La sede no atiende a ${category.label.toLowerCase()} el ${dayName} de ${session.start} a ${session.end}. El horario especial solo puede combinar franjas que ya existen.`,
            }
        }
    }
    // Entrada real del catálogo: primera frecuencia de la categoría, primera hora de cada grupo.
    const baseFrequency = category.frequencies[0]
    const baseInput: MembershipScheduleInput = {
        category: category.id,
        frequency: baseFrequency.id,
        hours: Object.fromEntries(baseFrequency.dayGroups.map((g) => [g.id, `${g.hours[0]?.start}-${g.hours[0]?.end}`])),
    }
    const sessions = [...input.sessions]
        .sort((a, b) => ((a.weekday + 6) % 7) - ((b.weekday + 6) % 7))
        .map((s) => ({ weekday: s.weekday as Weekday, start: s.start, end: s.end }))
    // Un grupo por hora distinta (como el carnet muestra "Lun y Vie: 8-9pm").
    const byHour = new Map<string, Weekday[]>()
    for (const s of sessions) byHour.set(`${s.start}-${s.end}`, [...(byHour.get(`${s.start}-${s.end}`) ?? []), s.weekday])
    const groups = [...byHour.entries()].map(([range, days], index) => {
        const [start, end] = range.split("-")
        return { id: `especial-${index + 1}`, label: formatSessionsDaysLabel(days.map((d) => ({ weekday: d, start, end }))), weekdays: days, start, end }
    })
    return {
        ok: true,
        baseInput,
        selection: {
            profileKey: profile.key,
            sucursalCode: input.sucursalCode,
            category: category.id as ScheduleCategoryId,
            categoryLabel: category.label,
            frequency: baseFrequency.id,
            frequencyLabel: `${formatSessionsDaysLabel(sessions)} (horario especial)`,
            sessions,
            groups,
        },
    }
}

/** Reemplaza en un plan de cambio de horario la selección validada por la excepcional. */
export function substituteExceptionalSelection(plan: Ok, selection: MembershipScheduleSelection, summary: string): Ok {
    const writes = structuredClone(plan.writes)
    writes.ticket.membershipSchedule = selection
    if (Array.isArray(plan.writes.orderItem.attendeeData)) {
        // Se recorre el plan ORIGINAL: la entrada del alumno comparte la misma
        // referencia de selección validada (structuredClone la rompería).
        const validated = plan.writes.ticket.membershipSchedule
        writes.orderItem.attendeeData = plan.writes.orderItem.attendeeData.map((entry) => {
            if (!entry || typeof entry !== "object") return entry
            const record = entry as Record<string, unknown>
            // Solo la entrada del alumno de este carnet trae la selección validada.
            return record.membershipSchedule === validated ? { ...record, membershipSchedule: selection } : entry
        })
    }
    if (writes.monthlySchedules?.upsert) writes.monthlySchedules.upsert.selection = selection
    return {
        ...plan,
        label: "Horario especial (fuera del catálogo)",
        writes,
        after: {
            ...plan.after,
            sessions: selection.sessions.map((s) => `${s.weekday}:${s.start}-${s.end}`).sort(),
            scheduleSummary: summary,
            monthlyNote: [
                plan.after.monthlyNote,
                "Ojo: si el alumno cambia su horario del próximo mes desde su carnet, solo verá los horarios normales y el horario especial se perderá desde ese mes.",
            ]
                .filter(Boolean)
                .join(" "),
        },
    }
}
