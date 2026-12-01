import test from "node:test"
import assert from "node:assert/strict"

import { buildExceptionalSelection, catalogHoursForDay, substituteExceptionalSelection } from "@/lib/membership-exceptional-schedule"
import { getCodeMembershipScheduleProfile } from "@/lib/membership-schedule"
import { planMembershipChange, type MembershipChangeSnapshot } from "@/lib/membership-transfer"

const VIDENA_BRONCE = getCodeMembershipScheduleProfile("03", "BRONCE")!

test("catalogHoursForDay une las horas de todas las frecuencias de la categoría", () => {
    const jueves = catalogHoursForDay(VIDENA_BRONCE, "ADULTOS", 4)
    assert.ok(jueves.length > 0)
    assert.ok(jueves.some((h) => h.start === "20:00"))
})

test("L-J-V 8-9pm: combinación válida de franjas que existen", () => {
    const result = buildExceptionalSelection({
        profile: VIDENA_BRONCE,
        sucursalCode: "03",
        category: "ADULTOS",
        sessions: [1, 4, 5].map((weekday) => ({ weekday, start: "20:00", end: "21:00" })),
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.selection.sessions.map((s) => s.weekday), [1, 4, 5])
    assert.equal(result.selection.profileKey, "BRONCE")
    assert.match(result.selection.frequencyLabel, /horario especial/)
    assert.equal(result.selection.groups.length, 1)
})

test("rechaza una franja que la sede no atiende", () => {
    const result = buildExceptionalSelection({
        profile: VIDENA_BRONCE,
        sucursalCode: "03",
        category: "ADULTOS",
        sessions: [{ weekday: 1, start: "03:00", end: "04:00" }],
    })
    assert.equal(result.ok, false)
})

test("bloquea planes con cupo por franja (verano)", () => {
    const summer = getCodeMembershipScheduleProfile("01", "VERANO_2027_3X")!
    const result = buildExceptionalSelection({ profile: summer, sucursalCode: "01", category: "ADULTOS", sessions: [{ weekday: 1, start: "06:00", end: "07:00" }] })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /cupo por horario/)
})

test("la sustitución escribe la excepción en el carnet y solo en la entrada del alumno", () => {
    const built = buildExceptionalSelection({
        profile: VIDENA_BRONCE,
        sucursalCode: "03",
        category: "ADULTOS",
        sessions: [1, 4, 5].map((weekday) => ({ weekday, start: "20:00", end: "21:00" })),
    })
    assert.equal(built.ok, true)
    if (!built.ok) return
    const snapshot: MembershipChangeSnapshot = {
        ticket: { id: "t", status: "ACTIVE", eventId: "e", ticketTypeId: "tt", attendeeName: "Alexis", attendeeDni: "1", membershipSchedule: null, monthlySchedules: [], currentMonthIndex: 0 },
        order: { id: "o", status: "PAID", provider: "PRESENCIAL", invoices: [] },
        orderItem: { id: "oi", ticketTypeId: "tt", quantity: 2, unitPrice: 100, attendeeData: [{ name: "Hermano", dni: "2" }, { name: "Alexis", dni: "1" }] },
        sourceType: {
            id: "tt", eventId: "e", sucursalCode: "03", name: "BRONCE", price: 100, capacity: 0, sold: 2, isActive: true, isPackage: false,
            packageDaysCount: null, validDays: [], capacityByDate: false, allowMultipleDailyScans: false, monthlyClassLimit: 12, membershipDurationMonths: 6,
            membershipScheduleKey: "BRONCE", eventCategory: "ACADEMIA", eventStartDate: new Date(), eventEndDate: new Date(), dateInventories: [],
            servilexSucursalCode: null, servilexServiceCode: null, servilexDisciplineCode: null, servilexPoolCode: null, servilexExtraConfig: null,
        },
    }
    const plan = planMembershipChange(snapshot, { kind: "SCHEDULE", scheduleInput: built.baseInput })
    assert.equal(plan.ok, true, plan.ok ? "" : plan.blockers.map((b) => b.message).join(" | "))
    if (!plan.ok) return
    const result = substituteExceptionalSelection(plan, built.selection, "Lun, Jue, Vie 8-9pm")
    assert.equal(result.writes.ticket.membershipSchedule, built.selection)
    const data = result.writes.orderItem.attendeeData as Array<Record<string, unknown>>
    assert.equal(data[0].membershipSchedule, undefined)
    assert.equal(data[1].membershipSchedule, built.selection)
    assert.match(result.after.monthlyNote ?? "", /se perderá/)
})
