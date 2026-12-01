import test from "node:test"
import assert from "node:assert/strict"
import { SUMMER_2027_2X_SCHEDULE_KEY, SUMMER_2027_3X_SCHEDULE_KEY } from "@/lib/membership-config"
import {
    getMembershipScheduleProfile,
    parseMembershipScheduleSelection,
    validateMembershipScheduleSelection,
} from "@/lib/membership-schedule"
import { listMembershipLimitedSlots, maxMembershipStudents } from "@/lib/membership-slot-capacity"

// "CUPOS_x_Horario_2027_PROVINCIA.xlsx": cupos por hora de inicio (iguales en L-M-V y M-J-S).
const EXCEL: Record<string, number[]> = {
    "02": [2, 3, 5, 5, 4, 4, 3, 2, 2, 3, 4, 4, 4, 3, 2], // Mansiche 6am-8pm
    "05": [7, 7, 7, 5, 3, 3, 4, 7, 7], // Huanchaco 9am-5pm
    "06": [5, 5, 5, 5, 3, 3, 3, 3, 5, 5, 5, 3], // Videnita 8am-7pm
    "07": [5, 5, 5, 5, 3, 2, 2, 3, 5, 5, 5, 3, 2], // Tingo María 8am-8pm
    "08": [3, 5, 5, 5, 5, 3, 2, 2, 3, 4, 4, 4, 3, 2], // Piura Olímpica 7am-8pm
}
const FIRST_HOUR: Record<string, number> = { "02": 6, "05": 9, "06": 8, "07": 8, "08": 7 }
// Sábado (pedido del usuario 2026-12-01), última clase = hora anterior al cierre.
const SATURDAY: Record<string, [number, number]> = { "02": [6, 14], "05": [7, 14], "06": [7, 14], "07": [8, 18], "08": [6, 14] }
const hh = (h: number) => `${String(h).padStart(2, "0")}:00`

const freqOf = (code: string, frequency: string) =>
    getMembershipScheduleProfile(code, SUMMER_2027_3X_SCHEDULE_KEY)!.categories.flatMap(c =>
        c.frequencies.filter(f => f.id === frequency).map(f => ({ category: c.id, groups: f.dayGroups })))

for (const code of Object.keys(EXCEL)) {
    test(`provincia ${code}: solo plan 3x, cupos del Excel en L-M-V y Mar/Jue`, () => {
        assert.ok(getMembershipScheduleProfile(code, SUMMER_2027_3X_SCHEDULE_KEY))
        assert.equal(getMembershipScheduleProfile(code, SUMMER_2027_2X_SCHEDULE_KEY), null)
        const expected = EXCEL[code].map((capacity, i) => ({ start: hh(FIRST_HOUR[code] + i), capacity }))
        for (const [frequency, groupId] of [["LMV", "main"], ["MJS", "weekday"]]) {
            const hours = freqOf(code, frequency)
                .flatMap(f => f.groups.find(g => g.id === groupId)!.hours)
                .sort((a, b) => a.start.localeCompare(b.start))
                .map(h => ({ start: h.start, capacity: h.capacity }))
            assert.deepEqual(hours, expected, `${frequency} ${groupId}`)
        }
        assert.equal(EXCEL[code].reduce((a, b) => a + b, 0), 50)
    })

    test(`provincia ${code}: sábado con el horario de la sede`, () => {
        const [from, to] = SATURDAY[code]
        const starts = freqOf(code, "MJS").flatMap(f => f.groups.find(g => g.id === "saturday")!.hours.map(h => h.start)).sort()
        assert.deepEqual(starts, Array.from({ length: to - from }, (_, i) => hh(from + i)))
    })
}

test("Mansiche separa adultos (6-8am, 6-9pm) y niños; sábado adultos 6-8am, niños 8am-2pm", () => {
    const profile = getMembershipScheduleProfile("02", SUMMER_2027_3X_SCHEDULE_KEY)!
    assert.deepEqual(profile.categories.map(c => c.id), ["ADULTOS", "NINOS"])
    const starts = (category: string, groupId: string) =>
        freqOf("02", "MJS").find(f => f.category === category)!.groups.find(g => g.id === groupId)!.hours.map(h => h.start)
    assert.deepEqual(starts("ADULTOS", "weekday"), ["06:00", "07:00", "18:00", "19:00", "20:00"])
    assert.deepEqual(starts("ADULTOS", "saturday"), ["06:00", "07:00"])
    assert.deepEqual(starts("NINOS", "saturday"), ["08:00", "09:00", "10:00", "11:00", "12:00", "13:00"])
})

test("sedes sin separación usan una sola categoría GENERAL (6 a 64 años)", () => {
    for (const code of ["05", "06", "07", "08"]) {
        const profile = getMembershipScheduleProfile(code, SUMMER_2027_3X_SCHEDULE_KEY)!
        assert.deepEqual(profile.categories.map(c => [c.id, c.label]), [["GENERAL", "Niños y adultos (6 a 64 años)"]])
    }
})

test("horas de sábado sin par entre semana toman el cupo de la hora más cercana", () => {
    const satCap = (code: string, start: string) =>
        freqOf(code, "MJS")[0].groups.find(g => g.id === "saturday")!.hours.find(h => h.start === start)!.capacity
    assert.equal(satCap("05", "07:00"), 7)
    assert.equal(satCap("05", "08:00"), 7)
    assert.equal(satCap("06", "07:00"), 5)
    assert.equal(satCap("08", "06:00"), 3)
})

test("capacidad del plan 3x = 50 L-M-V + M-J-S limitado por el sábado", () => {
    const capacity = (code: string) => maxMembershipStudents(listMembershipLimitedSlots(getMembershipScheduleProfile(code, SUMMER_2027_3X_SCHEDULE_KEY)!))
    assert.deepEqual(Object.fromEntries(Object.keys(EXCEL).map(code => [code, capacity(code)])), { "02": 78, "05": 93, "06": 81, "07": 90, "08": 81 })
})

test("una selección GENERAL se valida y sobrevive al guardado (no se vuelve ADULTOS)", () => {
    const profile = getMembershipScheduleProfile("07", SUMMER_2027_3X_SCHEDULE_KEY)!
    const result = validateMembershipScheduleSelection(profile, { category: "GENERAL", frequency: "MJS", hours: { weekday: "19:00-20:00", saturday: "17:00-18:00" } }, "07")
    assert.ok(result.ok)
    const parsed = parseMembershipScheduleSelection(JSON.parse(JSON.stringify(result.selection)))!
    assert.equal(parsed.category, "GENERAL")
    assert.deepEqual(parsed.sessions.map(s => [s.weekday, s.start]), [[2, "19:00"], [4, "19:00"], [6, "17:00"]])
    // El sábado de Tingo María termina a las 6pm: 6-7pm no existe.
    assert.equal(validateMembershipScheduleSelection(profile, { category: "GENERAL", frequency: "MJS", hours: { weekday: "19:00-20:00", saturday: "18:00-19:00" } }, "07").ok, false)
})

test("ABIO resuelve el código de horario de una selección GENERAL (clave GENERAL:MJS:<hora Mar/Jue>)", async () => {
    const { resolveAcademiaAbioSchedule } = await import("@/lib/abio-membership-schedule")
    const profile = getMembershipScheduleProfile("05", SUMMER_2027_3X_SCHEDULE_KEY)!
    const result = validateMembershipScheduleSelection(profile, { category: "GENERAL", frequency: "MJS", hours: { weekday: "16:00-17:00", saturday: "07:00-08:00" } }, "05")
    assert.ok(result.ok)
    const resolved = resolveAcademiaAbioSchedule({
        extraConfig: { membershipSchedules: { profileKey: SUMMER_2027_3X_SCHEDULE_KEY, serviceStartDate: "2027-01-01", codes: { "GENERAL:MJS:16:00-17:00": "000041" } } },
        scheduleCode: null,
        selection: JSON.parse(JSON.stringify(result.selection)),
        sucursalCode: "05",
    })
    assert.deepEqual(resolved, { scheduleCode: "000041", serviceDate: "2027-01-01" })
})
