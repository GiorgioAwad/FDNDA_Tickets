import test from "node:test"
import assert from "node:assert/strict"
import { parseScheduleTimeWindow } from "@/lib/abio-catalog"

test("Clavados 000051 conserva la hora cuando ABIO incluye segundos", () => {
    assert.deepEqual(parseScheduleTimeWindow("Lun Mie Vie 11:00:00 - 12:00:00"), {
        horaInicio: "11:00",
        horaFin: "12:00",
        duracionHoras: 1,
    })
})

test("parseScheduleTimeWindow soporta segundos solo en un extremo", () => {
    assert.deepEqual(parseScheduleTimeWindow("Mar Jue 16:00:00 - 17:30"), {
        horaInicio: "16:00",
        horaFin: "17:30",
        duracionHoras: 1.5,
    })
})

test("parseScheduleTimeWindow extrae horas y duracion desde descripcion de horario", () => {
    assert.deepEqual(parseScheduleTimeWindow("Lun Mar Mie Jue Vie 06:00 - 07:00"), {
        horaInicio: "06:00",
        horaFin: "07:00",
        duracionHoras: 1,
    })
})

test("parseScheduleTimeWindow soporta medias horas", () => {
    assert.deepEqual(parseScheduleTimeWindow("Sab Dom 09:30 - 11:00"), {
        horaInicio: "09:30",
        horaFin: "11:00",
        duracionHoras: 1.5,
    })
})

test("parseScheduleTimeWindow devuelve null si no encuentra rango valido", () => {
    assert.deepEqual(parseScheduleTimeWindow("Horario sin rango"), {
        horaInicio: null,
        horaFin: null,
        duracionHoras: null,
    })
})
