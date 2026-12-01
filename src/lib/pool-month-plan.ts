/**
 * Cupos de piscina libre por (horario × fecha): planificador PURO para
 * /admin/piscina. Reemplaza a los scripts configure-piscina-<mes>-from-<mes>.mjs
 * y adjust-piscina-*.mjs.
 *
 * Convención del inventario (ticket_type_date_inventories): capacity 0 = SIN
 * LÍMITE; cerrar un horario es isEnabled=false (conserva el cupo).
 */

export interface PoolSlot {
    id: string
    name: string
    scheduleCode: string | null
}

export interface PoolCell {
    ticketTypeId: string
    date: string
    capacity: number
    sold: number
    isEnabled: boolean
}

export interface PoolMatrix {
    startDate: string
    endDate: string
    slots: PoolSlot[]
    cells: PoolCell[]
}

export interface PlannedCell {
    ticketTypeId: string
    slotName: string
    date: string
    capacity: number
    isEnabled: boolean
    sold: number
    /** De dónde sale el valor: fecha de referencia, FERIADO o EDICION. */
    rule: string
    action: "INSERT" | "UPDATE" | "NOOP"
}

export interface PoolPlan {
    cells: PlannedCell[]
    errors: string[]
    warnings: string[]
}

const DAY_NAMES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"]

export function weekdayOf(dateKey: string): number {
    return new Date(`${dateKey}T12:00:00Z`).getUTCDay()
}

export function listDates(start: string, end: string): string[] {
    const out: string[] = []
    const cursor = new Date(`${start}T12:00:00Z`)
    const last = new Date(`${end}T12:00:00Z`)
    while (cursor.getTime() <= last.getTime()) {
        out.push(cursor.toISOString().slice(0, 10))
        cursor.setUTCDate(cursor.getUTCDate() + 1)
    }
    return out
}

function cellKey(ticketTypeId: string, date: string) {
    return `${ticketTypeId}|${date}`
}

// ── Feriados nacionales de Perú (sugerencia; el equipo puede editar la lista) ──

function easterSunday(year: number): Date {
    // Algoritmo de Meeus/Jones/Butcher.
    const a = year % 19
    const b = Math.floor(year / 100)
    const c = year % 100
    const d = Math.floor(b / 4)
    const e = b % 4
    const f = Math.floor((b + 8) / 25)
    const g = Math.floor((b - f + 1) / 3)
    const h = (19 * a + b - d - g + 15) % 30
    const i = Math.floor(c / 4)
    const k = c % 4
    const l = (32 + 2 * e + 2 * i - h - k) % 7
    const m = Math.floor((a + 11 * h + 22 * l) / 451)
    const month = Math.floor((h + l - 7 * m + 114) / 31)
    const day = ((h + l - 7 * m + 114) % 31) + 1
    return new Date(Date.UTC(year, month - 1, day, 12))
}

export function peruHolidays(year: number): Array<{ date: string; name: string }> {
    const fixed: Array<[string, string]> = [
        ["01-01", "Año Nuevo"],
        ["05-01", "Día del Trabajo"],
        ["06-07", "Batalla de Arica y Día de la Bandera"],
        ["06-29", "San Pedro y San Pablo"],
        ["07-23", "Día de la Fuerza Aérea"],
        ["07-28", "Fiestas Patrias"],
        ["07-29", "Fiestas Patrias"],
        ["08-06", "Batalla de Junín"],
        ["08-30", "Santa Rosa de Lima"],
        ["10-08", "Combate de Angamos"],
        ["11-01", "Todos los Santos"],
        ["12-08", "Inmaculada Concepción"],
        ["12-09", "Batalla de Ayacucho"],
        ["12-25", "Navidad"],
    ]
    const easter = easterSunday(year)
    const shift = (days: number) => {
        const d = new Date(easter)
        d.setUTCDate(d.getUTCDate() + days)
        return d.toISOString().slice(0, 10)
    }
    return [
        ...fixed.map(([md, name]) => ({ date: `${year}-${md}`, name })),
        { date: shift(-3), name: "Jueves Santo" },
        { date: shift(-2), name: "Viernes Santo" },
    ].sort((a, b) => a.date.localeCompare(b.date))
}

export function holidaysBetween(start: string, end: string): Array<{ date: string; name: string }> {
    const years = new Set([Number(start.slice(0, 4)), Number(end.slice(0, 4))])
    return [...years].flatMap((y) => peruHolidays(y)).filter((h) => h.date >= start && h.date <= end)
}

// ── Semana de referencia ──────────────────────────────────────────────────────

/** Firma de un día: cupo/abierto de cada horario. Dos días con la misma firma tienen el mismo diseño. */
function daySignature(matrix: PoolMatrix, date: string, byKey: Map<string, PoolCell>): string | null {
    const parts: string[] = []
    for (const slot of matrix.slots) {
        const cell = byKey.get(cellKey(slot.id, date))
        if (!cell) return null
        parts.push(cell.isEnabled ? String(cell.capacity) : "x")
    }
    return parts.join(",")
}

/**
 * Para cada día de la semana, la fecha del mes origen con el diseño MÁS
 * REPETIDO (sin contar feriados). Un cierre puntual o un feriado nunca gana a
 * las demás semanas, que es justamente el error que había que evitar a mano.
 * Ante empate gana la fecha más reciente.
 */
export function suggestReferenceDates(source: PoolMatrix, excluded: string[] = []): Record<number, string | null> {
    const byKey = new Map(source.cells.map((c) => [cellKey(c.ticketTypeId, c.date), c]))
    const skip = new Set([...excluded, ...holidaysBetween(source.startDate, source.endDate).map((h) => h.date)])
    const result: Record<number, string | null> = {}
    for (let dow = 0; dow < 7; dow++) {
        const dates = listDates(source.startDate, source.endDate).filter((d) => weekdayOf(d) === dow && !skip.has(d))
        const counts = new Map<string, { count: number; latest: string }>()
        for (const date of dates) {
            const signature = daySignature(source, date, byKey)
            if (signature === null) continue
            const current = counts.get(signature)
            counts.set(signature, { count: (current?.count ?? 0) + 1, latest: date })
        }
        let best: { count: number; latest: string } | null = null
        for (const entry of counts.values()) {
            if (!best || entry.count > best.count || (entry.count === best.count && entry.latest > best.latest)) best = entry
        }
        result[dow] = best?.latest ?? null
    }
    return result
}

// ── Copiar del mes anterior ───────────────────────────────────────────────────

export interface HolidayTemplate {
    /** Horarios abiertos en feriado (por nombre, ej. "09:00 - 10:00"). */
    openSlotNames: string[]
    capacity: number
}

export function planPoolMonthClone(input: {
    source: PoolMatrix
    target: PoolMatrix
    referenceByDow: Record<number, string | null | undefined>
    holidays?: string[]
    holidayTemplate?: HolidayTemplate | null
}): PoolPlan {
    const { source, target } = input
    const errors: string[] = []
    const warnings: string[] = []

    // Los horarios deben coincidir por nombre y código ABIO.
    const sourceByName = new Map(source.slots.map((s) => [s.name, s]))
    for (const slot of target.slots) {
        const from = sourceByName.get(slot.name)
        if (!from) {
            errors.push(`El horario "${slot.name}" no existe en el mes de origen. Revisa que ambos eventos tengan los mismos horarios activos.`)
        } else if ((from.scheduleCode ?? "") !== (slot.scheduleCode ?? "")) {
            errors.push(`El horario "${slot.name}" tiene otro código ABIO en el mes de origen (${from.scheduleCode ?? "—"} vs ${slot.scheduleCode ?? "—"}).`)
        }
    }
    for (const slot of source.slots) {
        if (!target.slots.some((t) => t.name === slot.name)) {
            warnings.push(`El horario "${slot.name}" del mes de origen no existe en el nuevo mes; no se copia.`)
        }
    }

    const targetDates = listDates(target.startDate, target.endDate)
    const neededDows = new Set(targetDates.map(weekdayOf))
    for (const dow of neededDows) {
        const ref = input.referenceByDow[dow]
        if (!ref) {
            errors.push(`Elige la fecha de referencia para los ${DAY_NAMES[dow]}.`)
        } else if (weekdayOf(ref) !== dow) {
            errors.push(`La referencia de los ${DAY_NAMES[dow]} (${ref}) no cae ${DAY_NAMES[dow]}.`)
        } else if (ref < source.startDate || ref > source.endDate) {
            errors.push(`La referencia de los ${DAY_NAMES[dow]} (${ref}) está fuera del mes de origen.`)
        }
    }
    const holidays = new Set(input.holidays ?? [])
    const template = input.holidayTemplate ?? null
    if (holidays.size > 0 && template) {
        const unknown = template.openSlotNames.filter((n) => !target.slots.some((s) => s.name === n))
        if (unknown.length) errors.push(`La plantilla de feriado usa horarios que no existen: ${unknown.join(", ")}.`)
        if (!Number.isInteger(template.capacity) || template.capacity < 1) errors.push("El cupo de feriado debe ser un número entero mayor que 0.")
    }
    if (errors.length > 0) return { cells: [], errors, warnings }

    const sourceByKey = new Map(source.cells.map((c) => [cellKey(c.ticketTypeId, c.date), c]))
    const targetByKey = new Map(target.cells.map((c) => [cellKey(c.ticketTypeId, c.date), c]))
    const cells: PlannedCell[] = []
    for (const date of targetDates) {
        const ref = input.referenceByDow[weekdayOf(date)]!
        for (const slot of target.slots) {
            const from = sourceByName.get(slot.name)!
            const sourceCell = sourceByKey.get(cellKey(from.id, ref))
            if (!sourceCell) {
                errors.push(`Falta el cupo de "${slot.name}" el ${ref} en el mes de origen.`)
                continue
            }
            let capacity = sourceCell.capacity
            let isEnabled = sourceCell.isEnabled
            let rule = ref
            if (holidays.has(date) && template) {
                isEnabled = template.openSlotNames.includes(slot.name)
                capacity = isEnabled ? template.capacity : sourceCell.capacity
                rule = "FERIADO"
            }
            const current = targetByKey.get(cellKey(slot.id, date))
            const sold = current?.sold ?? 0
            if (sold > 0 && capacity > 0 && capacity < sold) {
                warnings.push(`${date} ${slot.name}: ya hay ${sold} vendidos; el cupo queda en ${sold} (no se puede bajar de lo vendido).`)
                capacity = sold
            }
            if (sold > 0 && !isEnabled) {
                warnings.push(`${date} ${slot.name}: se cierra a nuevas ventas, pero los ${sold} ya vendidos siguen válidos.`)
            }
            cells.push({
                ticketTypeId: slot.id,
                slotName: slot.name,
                date,
                capacity,
                isEnabled,
                sold,
                rule,
                action: !current ? "INSERT" : current.capacity === capacity && current.isEnabled === isEnabled ? "NOOP" : "UPDATE",
            })
        }
    }
    return { cells, errors, warnings }
}

// ── Edición en bloque ─────────────────────────────────────────────────────────

export type BulkOperation =
    | { kind: "OPEN" }
    | { kind: "CLOSE" }
    | { kind: "SET_CAPACITY"; capacity: number }
    | { kind: "OPEN_WITH_CAPACITY"; capacity: number }
    /** Plantilla de día (ej. feriado): abre estos horarios con el cupo y cierra los demás. */
    | { kind: "DAY_TEMPLATE"; openSlotIds: string[]; capacity: number }

export function planPoolBulkEdit(input: {
    target: PoolMatrix
    dateFrom: string
    dateTo: string
    weekdays: number[]
    /** Fechas sueltas (además del rango). */
    extraDates?: string[]
    slotIds: string[]
    operation: BulkOperation
}): PoolPlan {
    const errors: string[] = []
    const warnings: string[] = []
    const { target, operation } = input
    const inRange = input.dateFrom && input.dateTo
        ? listDates(input.dateFrom, input.dateTo).filter((d) => input.weekdays.length === 0 || input.weekdays.includes(weekdayOf(d)))
        : []
    const dates = [...new Set([...inRange, ...(input.extraDates ?? [])])]
        .filter((d) => d >= target.startDate && d <= target.endDate)
        .sort()
    if (dates.length === 0) errors.push("No hay fechas que cambiar: revisa el rango, los días de la semana y que estén dentro del evento.")
    const slotIds = operation.kind === "DAY_TEMPLATE" ? target.slots.map((s) => s.id) : input.slotIds
    if (slotIds.length === 0) errors.push("Elige al menos un horario.")
    if ("capacity" in operation && (!Number.isInteger(operation.capacity) || operation.capacity < 1)) {
        errors.push("El cupo debe ser un número entero mayor que 0. Para cerrar un horario usa \"Cerrar\".")
    }
    if (errors.length) return { cells: [], errors, warnings }

    const byKey = new Map(target.cells.map((c) => [cellKey(c.ticketTypeId, c.date), c]))
    const cells: PlannedCell[] = []
    for (const date of dates) {
        for (const slotId of slotIds) {
            const slot = target.slots.find((s) => s.id === slotId)
            if (!slot) continue
            const current = byKey.get(cellKey(slotId, date))
            const sold = current?.sold ?? 0
            let capacity = current?.capacity ?? 0
            let isEnabled = current?.isEnabled ?? false
            switch (operation.kind) {
                case "OPEN":
                    isEnabled = true
                    if (!current) warnings.push(`${date} ${slot.name}: no tenía cupo configurado; se abre SIN LÍMITE. Usa "Abrir con cupo" para fijarlo.`)
                    break
                case "CLOSE":
                    isEnabled = false
                    break
                case "SET_CAPACITY":
                    capacity = operation.capacity
                    break
                case "OPEN_WITH_CAPACITY":
                    capacity = operation.capacity
                    isEnabled = true
                    break
                case "DAY_TEMPLATE":
                    isEnabled = operation.openSlotIds.includes(slotId)
                    if (isEnabled) capacity = operation.capacity
                    break
            }
            if (sold > 0 && capacity > 0 && capacity < sold) {
                warnings.push(`${date} ${slot.name}: ya hay ${sold} vendidos; el cupo queda en ${sold}.`)
                capacity = sold
            }
            if (sold > 0 && !isEnabled && current?.isEnabled) {
                warnings.push(`${date} ${slot.name}: se cierra a nuevas ventas; los ${sold} ya vendidos siguen válidos.`)
            }
            cells.push({
                ticketTypeId: slotId,
                slotName: slot.name,
                date,
                capacity,
                isEnabled,
                sold,
                rule: "EDICION",
                action: !current ? "INSERT" : current.capacity === capacity && current.isEnabled === isEnabled ? "NOOP" : "UPDATE",
            })
        }
    }
    return { cells, errors, warnings }
}

export function summarizePlan(plan: PoolPlan) {
    const changed = plan.cells.filter((c) => c.action !== "NOOP")
    return {
        cells: plan.cells.length,
        insert: plan.cells.filter((c) => c.action === "INSERT").length,
        update: plan.cells.filter((c) => c.action === "UPDATE").length,
        unchanged: plan.cells.length - changed.length,
        openSeats: plan.cells.filter((c) => c.isEnabled).reduce((sum, c) => sum + c.capacity, 0),
    }
}
