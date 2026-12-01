import test from "node:test"
import assert from "node:assert/strict"

import { matchAbioScheduleCode } from "@/lib/abio-schedule-match"

const row = (code: string, start: string, end: string, days: number[]) => {
    const fields = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"]
    return {
        horarioCodigo: code,
        horaInicio: start,
        horaFin: end,
        ...Object.fromEntries(fields.map((f, i) => [f, days.includes(i) ? "S" : null])),
    }
}

const CATALOG = [
    row("000002", "07:00", "08:00", [1, 3, 5]),
    row("000014", "07:00", "08:00", [2, 4, 6]),
    row("000025", "07:00", "08:00", [2, 4]),
    row("000348", "07:00", "08:00", [2, 4, 6]), // serie duplicada: pierde ante la original
]

test("elige por días exactos: L-M-V, M-J-S y M-J no se confunden", () => {
    assert.equal(matchAbioScheduleCode(CATALOG, { start: "07:00", end: "08:00", weekdays: [1, 3, 5] }), "000002")
    assert.equal(matchAbioScheduleCode(CATALOG, { start: "07:00", end: "08:00", weekdays: [2, 4, 6] }), "000014")
    assert.equal(matchAbioScheduleCode(CATALOG, { start: "07:00", end: "08:00", weekdays: [2, 4] }), "000025")
})

test("sin horario en ABIO devuelve null (el asistente lo reporta)", () => {
    assert.equal(matchAbioScheduleCode(CATALOG, { start: "22:00", end: "23:00", weekdays: [1, 3, 5] }), null)
})

test("los días marcados con N cuentan como apagados", () => {
    const withN = [{ ...row("000099", "09:00", "10:00", [1, 3, 5]), martes: "N", jueves: "N" }]
    assert.equal(matchAbioScheduleCode(withN, { start: "09:00", end: "10:00", weekdays: [1, 3, 5] }), "000099")
})
