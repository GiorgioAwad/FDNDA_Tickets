import test from "node:test"
import assert from "node:assert/strict"

import {
    holidaysBetween,
    listDates,
    planPoolBulkEdit,
    planPoolMonthClone,
    suggestReferenceDates,
    weekdayOf,
    type PoolMatrix,
} from "@/lib/pool-month-plan"

const SLOTS = [
    { id: "s9", name: "09:00 - 10:00", scheduleCode: "P09" },
    { id: "s18", name: "18:00 - 19:00", scheduleCode: "P18" },
]

/** Noviembre 2026: todos los días 9am=60 abierto y 6pm=40 abierto, salvo excepciones. */
function november(exceptions: Record<string, { s9?: [number, boolean]; s18?: [number, boolean] }> = {}): PoolMatrix {
    const dates = listDates("2026-11-01", "2026-11-30")
    return {
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        slots: SLOTS,
        cells: dates.flatMap((date) =>
            SLOTS.map((slot) => {
                const override = exceptions[date]?.[slot.id as "s9" | "s18"]
                const base: [number, boolean] = slot.id === "s9" ? [60, true] : [40, true]
                const [capacity, isEnabled] = override ?? base
                return { ticketTypeId: slot.id, date, capacity, sold: 0, isEnabled }
            })
        ),
    }
}

function emptyDecember(cells: PoolMatrix["cells"] = []): PoolMatrix {
    return {
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        slots: [
            { id: "d9", name: "09:00 - 10:00", scheduleCode: "P09" },
            { id: "d18", name: "18:00 - 19:00", scheduleCode: "P18" },
        ],
        cells,
    }
}

test("feriados de Perú: incluye fijos y Semana Santa", () => {
    const dec = holidaysBetween("2026-12-01", "2026-12-31").map((h) => h.date)
    assert.deepEqual(dec, ["2026-12-08", "2026-12-09", "2026-12-25"])
    const april = holidaysBetween("2026-04-01", "2026-04-30").map((h) => h.date)
    assert.deepEqual(april, ["2026-04-02", "2026-04-03"]) // Jueves y Viernes Santo 2026
})

test("la referencia sugerida ignora un cierre puntual y elige el diseño habitual", () => {
    // Jueves 2026-11-26 se cerró el 6pm a mano: no puede ser la referencia.
    const refs = suggestReferenceDates(november({ "2026-11-26": { s18: [40, false] } }))
    assert.equal(weekdayOf(refs[4]!), 4)
    assert.notEqual(refs[4], "2026-11-26")
    // El feriado 01/11 (domingo) nunca es referencia.
    assert.notEqual(refs[0], "2026-11-01")
})

test("copiar el mes: aplica referencia por día y plantilla de feriado", () => {
    const source = november()
    const refs = suggestReferenceDates(source)
    const plan = planPoolMonthClone({
        source,
        target: emptyDecember(),
        referenceByDow: refs,
        holidays: ["2026-12-25"],
        holidayTemplate: { openSlotNames: ["09:00 - 10:00"], capacity: 50 },
    })
    assert.deepEqual(plan.errors, [])
    assert.equal(plan.cells.length, 31 * 2)
    const xmas9 = plan.cells.find((c) => c.date === "2026-12-25" && c.slotName === "09:00 - 10:00")!
    const xmas18 = plan.cells.find((c) => c.date === "2026-12-25" && c.slotName === "18:00 - 19:00")!
    assert.deepEqual([xmas9.capacity, xmas9.isEnabled, xmas9.rule], [50, true, "FERIADO"])
    assert.equal(xmas18.isEnabled, false)
    const normal = plan.cells.find((c) => c.date === "2026-12-02" && c.slotName === "18:00 - 19:00")!
    assert.deepEqual([normal.capacity, normal.isEnabled, normal.action], [40, true, "INSERT"])
})

test("copiar el mes: bloquea horarios distintos y referencias del día equivocado", () => {
    const target = emptyDecember()
    target.slots[1] = { id: "d18", name: "18:00 - 19:00", scheduleCode: "OTRO" }
    const plan = planPoolMonthClone({ source: november(), target, referenceByDow: { 0: "2026-11-02" } })
    assert.ok(plan.errors.some((e) => e.includes("otro código ABIO")))
    assert.ok(plan.errors.some((e) => e.includes("no cae domingo")))
    assert.ok(plan.errors.some((e) => e.includes("Elige la fecha de referencia para los lunes")))
})

test("nunca baja el cupo por debajo de lo vendido", () => {
    const target = emptyDecember([{ ticketTypeId: "d9", date: "2026-12-02", capacity: 80, sold: 70, isEnabled: true }])
    const plan = planPoolMonthClone({ source: november(), target, referenceByDow: suggestReferenceDates(november()) })
    const cell = plan.cells.find((c) => c.date === "2026-12-02" && c.ticketTypeId === "d9")!
    assert.equal(cell.capacity, 70)
    assert.ok(plan.warnings.some((w) => w.includes("70 vendidos")))
})

test("edición en bloque: cerrar el 6pm todos los días del mes", () => {
    const base = planPoolMonthClone({ source: november(), target: emptyDecember(), referenceByDow: suggestReferenceDates(november()) })
    const target = emptyDecember(base.cells.map((c) => ({ ticketTypeId: c.ticketTypeId, date: c.date, capacity: c.capacity, sold: 0, isEnabled: c.isEnabled })))
    const plan = planPoolBulkEdit({
        target,
        dateFrom: "2026-12-01",
        dateTo: "2026-12-31",
        weekdays: [],
        slotIds: ["d18"],
        operation: { kind: "CLOSE" },
    })
    assert.equal(plan.cells.length, 31)
    assert.ok(plan.cells.every((c) => !c.isEnabled && c.action === "UPDATE"))
})

test("edición en bloque: plantilla de feriado y cupo 0 rechazado", () => {
    const target = emptyDecember()
    const holiday = planPoolBulkEdit({
        target,
        dateFrom: "",
        dateTo: "",
        weekdays: [],
        extraDates: ["2026-12-08"],
        slotIds: [],
        operation: { kind: "DAY_TEMPLATE", openSlotIds: ["d9"], capacity: 50 },
    })
    assert.deepEqual(
        holiday.cells.map((c) => [c.slotName, c.isEnabled, c.capacity]),
        [["09:00 - 10:00", true, 50], ["18:00 - 19:00", false, 0]]
    )
    const zero = planPoolBulkEdit({
        target,
        dateFrom: "2026-12-01",
        dateTo: "2026-12-02",
        weekdays: [],
        slotIds: ["d9"],
        operation: { kind: "SET_CAPACITY", capacity: 0 },
    })
    assert.ok(zero.errors.some((e) => e.includes("mayor que 0")))
})
