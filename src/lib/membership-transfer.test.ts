import test from "node:test"
import assert from "node:assert/strict"
import {
    equivalenceBlockers,
    planMembershipChange,
    buildMembershipChangeFingerprint,
    getAttendeeMatricula,
    getChangeAttendees,
    locateTicketAttendee,
    isMembershipTicketType,
    resolveAttendeeMatricula,
    type MembershipChangeSnapshot,
    type MembershipTicketTypeSnapshot,
} from "@/lib/membership-transfer"
import type { MembershipScheduleInput } from "@/lib/membership-schedule"

// ── Fixtures ──────────────────────────────────────────────────────────────────

const NON_DATE_TYPE_FIELDS = {
    packageDaysCount: null,
    validDays: [],
    capacityByDate: false,
    allowMultipleDailyScans: false,
    eventCategory: "ACADEMIA",
    eventStartDate: new Date("2026-01-01T00:00:00Z"),
    eventEndDate: new Date("2026-12-31T00:00:00Z"),
    dateInventories: [],
    servilexSucursalCode: null,
    servilexServiceCode: null,
    servilexDisciplineCode: null,
    servilexPoolCode: null,
    servilexExtraConfig: null,
} satisfies Partial<MembershipTicketTypeSnapshot>

// Horario BRONCE ninos L-M-V 15:00-16:00 en VIDENA (03). Coincide con el caso
// real de scripts/set-membership-schedule.ts.
const VIDENA_BRONCE_TYPE: MembershipTicketTypeSnapshot = {
    id: "tt-videna-bronce",
    eventId: "ev-videna",
    sucursalCode: "03",
    name: "MEMBRESIA SEMESTRAL BRONCE",
    price: 1090,
    capacity: 0,
    sold: 40,
    isActive: true,
    isPackage: false,
    ...NON_DATE_TYPE_FIELDS,
    monthlyClassLimit: 12,
    membershipDurationMonths: 6,
    membershipScheduleKey: "BRONCE",
}

function baseSnapshot(overrides: Partial<MembershipChangeSnapshot> = {}): MembershipChangeSnapshot {
    return {
        ticket: {
            id: "tk-1",
            status: "ACTIVE",
            eventId: "ev-videna",
            ticketTypeId: "tt-videna-bronce",
            membershipSchedule: {
                profileKey: "BRONCE",
                sucursalCode: "03",
                category: "NINOS",
                categoryLabel: "Ninos",
                frequency: "LMV",
                frequencyLabel: "Lun - Mie - Vie",
                sessions: [
                    { weekday: 1, start: "16:00", end: "17:00" },
                    { weekday: 3, start: "16:00", end: "17:00" },
                    { weekday: 5, start: "16:00", end: "17:00" },
                ],
                groups: [
                    { id: "main", label: "Lun, Mie y Vie", weekdays: [1, 3, 5], start: "16:00", end: "17:00" },
                ],
            },
            monthlySchedules: [],
            currentMonthIndex: 0,
        },
        order: {
            id: "or-1",
            status: "PAID",
            provider: "IZIPAY",
            invoices: [
                {
                    id: "inv-1",
                    status: "ISSUED",
                    servilexGroupKey: "AC:03:matricula:2299469",
                    invoiceNumber: "B001-123",
                },
            ],
        },
        orderItem: {
            id: "oi-1",
            ticketTypeId: "tt-videna-bronce",
            quantity: 1,
            attendeeData: [{ matricula: "2299469", name: "Aylin Oriana Lachira Panta" }],
        },
        sourceType: VIDENA_BRONCE_TYPE,
        ...overrides,
    }
}

// ── getAttendeeMatricula ──────────────────────────────────────────────────────

test("getAttendeeMatricula lee la matricula del unico asistente", () => {
    assert.equal(getAttendeeMatricula([{ matricula: "2299469" }]), "2299469")
})

test("getAttendeeMatricula devuelve null si hay mas de un asistente", () => {
    assert.equal(getAttendeeMatricula([{ matricula: "1" }, { matricula: "2" }]), null)
})

test("getAttendeeMatricula devuelve null si no es un arreglo", () => {
    assert.equal(getAttendeeMatricula({ matricula: "1" }), null)
})

test("getAttendeeMatricula devuelve null si el asistente no tiene matricula", () => {
    assert.equal(getAttendeeMatricula([{ name: "Sin matricula" }]), null)
})

// ── resolveAttendeeMatricula (compra familiar) ────────────────────────────────

test("resolveAttendeeMatricula devuelve la matricula del unico asistente", () => {
    const result = resolveAttendeeMatricula([{ matricula: "2299469", dni: "12345678" }], "87654321")
    assert.equal(result.matricula, "2299469")
    assert.equal(result.attendeeCount, 1)
    assert.equal(result.isFamilyPurchase, false)
})

test("resolveAttendeeMatricula ubica al hermano correcto por DNI", () => {
    const result = resolveAttendeeMatricula(
        [
            { matricula: "1000001", dni: "11111111", name: "Hermano A" },
            { matricula: "1000002", dni: "22222222", name: "Hermano B" },
        ],
        "22222222"
    )
    assert.equal(result.matricula, "1000002")
    assert.equal(result.attendeeCount, 2)
    // Sigue siendo compra familiar aunque se haya podido desambiguar: el
    // transfer se bloquea igual, solo el diagnostico mejora.
    assert.equal(result.isFamilyPurchase, true)
})

test("resolveAttendeeMatricula no adivina si el carnet no trae DNI", () => {
    const result = resolveAttendeeMatricula(
        [
            { matricula: "1000001", dni: "11111111" },
            { matricula: "1000002", dni: "22222222" },
        ],
        null
    )
    assert.equal(result.matricula, null)
    assert.equal(result.isFamilyPurchase, true)
})

test("resolveAttendeeMatricula no adivina si dos asistentes comparten el DNI", () => {
    const result = resolveAttendeeMatricula(
        [
            { matricula: "1000001", dni: "11111111" },
            { matricula: "1000002", dni: "11111111" },
        ],
        "11111111"
    )
    assert.equal(result.matricula, null)
    assert.equal(result.isFamilyPurchase, true)
})

test("resolveAttendeeMatricula sobre un attendeeData vacio no reporta compra familiar", () => {
    const result = resolveAttendeeMatricula(null, "11111111")
    assert.equal(result.matricula, null)
    assert.equal(result.attendeeCount, 0)
    assert.equal(result.isFamilyPurchase, false)
})

// ── isMembershipTicketType ────────────────────────────────────────────────────

test("isMembershipTicketType exige cupo mensual Y duracion", () => {
    assert.equal(
        isMembershipTicketType({ monthlyClassLimit: 12, membershipDurationMonths: 6 }),
        true
    )
    assert.equal(
        isMembershipTicketType({ monthlyClassLimit: 12, membershipDurationMonths: null }),
        false
    )
    assert.equal(
        isMembershipTicketType({ monthlyClassLimit: null, membershipDurationMonths: 6 }),
        false
    )
    assert.equal(isMembershipTicketType({ monthlyClassLimit: 0, membershipDurationMonths: 0 }), false)
})

// ── SCHEDULE: camino feliz ────────────────────────────────────────────────────

test("SCHEDULE cambia la hora del grupo y produce las sesiones nuevas", () => {
    const plan = planMembershipChange(baseSnapshot(), {
        kind: "SCHEDULE",
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "15:00-16:00" } },
    })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.kind, "SCHEDULE")
    assert.deepEqual(plan.before.sessions, ["1:16:00-17:00", "3:16:00-17:00", "5:16:00-17:00"])
    assert.deepEqual(plan.after.sessions, ["1:15:00-16:00", "3:15:00-16:00", "5:15:00-16:00"])
})

test("SCHEDULE escribe el horario en el ticket y en el attendeeData", () => {
    const plan = planMembershipChange(baseSnapshot(), {
        kind: "SCHEDULE",
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "15:00-16:00" } },
    })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    const selection = plan.writes.ticket.membershipSchedule
    assert.ok(selection)
    assert.equal(selection.sessions.length, 3)
    // La copia del checkout va en sincronia: editar solo una de las dos no
    // cambia nada en la puerta.
    const attendees = plan.writes.orderItem.attendeeData as Array<Record<string, unknown>>
    assert.equal(attendees.length, 1)
    assert.equal(attendees[0].matricula, "2299469")
    assert.deepEqual(attendees[0].membershipSchedule, selection)
    // SCHEDULE no mueve cupo ni tipo.
    assert.equal(plan.writes.soldDecrementTypeId, undefined)
    assert.equal(plan.writes.soldIncrementTypeId, undefined)
    assert.equal(plan.writes.ticket.ticketTypeId, undefined)
})

// ── SCHEDULE: bloqueos ────────────────────────────────────────────────────────

function blockerCodes(snapshot: MembershipChangeSnapshot) {
    const plan = planMembershipChange(snapshot, {
        kind: "SCHEDULE",
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "15:00-16:00" } },
    })
    assert.equal(plan.ok, false)
    if (plan.ok) return []
    return plan.blockers.map((b) => b.code)
}

test("SCHEDULE bloquea si el carnet no esta ACTIVE", () => {
    const snapshot = baseSnapshot()
    snapshot.ticket.status = "CANCELLED"
    assert.ok(blockerCodes(snapshot).includes("TICKET_NOT_ACTIVE"))
})

test("SCHEDULE bloquea si la orden no esta PAID", () => {
    const snapshot = baseSnapshot()
    snapshot.order.status = "PENDING"
    assert.ok(blockerCodes(snapshot).includes("ORDER_NOT_PAID"))
})

// Horario por mes elegido por el alumno: L-M-V 17:00-18:00.
const MONTHLY_17H = {
    ...(baseSnapshot().ticket.membershipSchedule as Record<string, unknown>),
    sessions: [1, 3, 5].map((weekday) => ({ weekday, start: "17:00", end: "18:00" })),
    groups: [{ id: "main", label: "Lun, Mie y Vie", weekdays: [1, 3, 5], start: "17:00", end: "18:00" }],
}

const TO_15H: MembershipScheduleInput = {
    category: "NINOS",
    frequency: "LMV",
    hours: { main: "15:00-16:00" },
}

test("SCHEDULE sin horarios por mes no toca la tabla mensual", () => {
    const plan = planMembershipChange(baseSnapshot(), { kind: "SCHEDULE", scheduleInput: TO_15H })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.writes.monthlySchedules, undefined)
    assert.equal(plan.after.monthlyNote, undefined)
})

test("SCHEDULE con horarios por mes rige desde el mes en curso y descarta los siguientes", () => {
    const snapshot = baseSnapshot()
    snapshot.ticket.currentMonthIndex = 2
    snapshot.ticket.monthlySchedules = [
        { monthIndex: 1, selection: MONTHLY_17H },
        { monthIndex: 3, selection: MONTHLY_17H },
    ]
    const plan = planMembershipChange(snapshot, { kind: "SCHEDULE", scheduleInput: TO_15H })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    // Lo que rige hoy es el override del mes #2 (heredado), no la base 16:00.
    assert.deepEqual(plan.before.sessions, ["1:17:00-18:00", "3:17:00-18:00", "5:17:00-18:00"])
    assert.deepEqual(plan.after.sessions, ["1:15:00-16:00", "3:15:00-16:00", "5:15:00-16:00"])
    assert.equal(plan.writes.monthlySchedules?.deleteFromIndex, 3)
    // Hay un override anterior (mes 1): la base sola no ganaria en la puerta.
    assert.equal(plan.writes.monthlySchedules?.upsert?.monthIndex, 2)
    assert.equal(plan.writes.monthlySchedules?.upsert?.selection.groups[0].start, "15:00")
    assert.equal(plan.writes.ticket.membershipSchedule?.groups[0].start, "15:00")
    assert.match(plan.after.monthlyNote ?? "", /#4/)
})

test("SCHEDULE con solo meses futuros escribe la base y los borra, sin override", () => {
    const snapshot = baseSnapshot()
    snapshot.ticket.currentMonthIndex = 0
    snapshot.ticket.monthlySchedules = [{ monthIndex: 1, selection: MONTHLY_17H }]
    const plan = planMembershipChange(snapshot, { kind: "SCHEDULE", scheduleInput: TO_15H })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.writes.monthlySchedules?.deleteFromIndex, 1)
    assert.equal(plan.writes.monthlySchedules?.upsert, undefined)
})

test("TRANSFER con horarios por mes conserva el que rige hoy y los descarta todos", () => {
    const snapshot = plataSnapshot()
    const monthly = {
        ...(snapshot.ticket.membershipSchedule as Record<string, unknown>),
        sessions: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: "08:00", end: "09:00" })),
        groups: [{ id: "main", label: "Lun a Vie", weekdays: [1, 2, 3, 4, 5], start: "08:00", end: "09:00" }],
    }
    snapshot.ticket.currentMonthIndex = 1
    snapshot.ticket.monthlySchedules = [{ monthIndex: 1, selection: monthly }]
    const plan = transferPlan(snapshot)
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.writes.ticket.membershipSchedule?.groups[0].start, "08:00")
    assert.deepEqual(plan.writes.monthlySchedules, { deleteFromIndex: 0 })
    assert.ok(plan.after.monthlyNote)
})

test("el fingerprint cambia si cambian los horarios por mes o el mes en curso", () => {
    const withMonthly = baseSnapshot()
    withMonthly.ticket.monthlySchedules = [{ monthIndex: 1, selection: MONTHLY_17H }]
    const nextMonth = baseSnapshot()
    nextMonth.ticket.currentMonthIndex = 1
    const base = buildMembershipChangeFingerprint(baseSnapshot())
    assert.notEqual(buildMembershipChangeFingerprint(withMonthly), base)
    assert.notEqual(buildMembershipChangeFingerprint(nextMonth), base)
})

test("SCHEDULE bloquea si el attendeeData trae mas de una persona", () => {
    const snapshot = baseSnapshot()
    snapshot.orderItem.attendeeData = [{ matricula: "1" }, { matricula: "2" }]
    assert.ok(blockerCodes(snapshot).includes("ATTENDEE_DATA_INVALID"))
})

for (const provider of ["PRESENCIAL", "COURTESY", " presencial "]) {
    test(`SCHEDULE permite ${provider} sin matricula y conserva los datos del asistente`, () => {
        const snapshot = baseSnapshot()
        snapshot.order.provider = provider
        snapshot.order.invoices = []
        const attendee = { name: "Mathyas", dni: "77727393", membershipStartDate: "2026-07-01" }
        snapshot.orderItem.attendeeData = [attendee]
        const plan = planMembershipChange(snapshot, { kind: "SCHEDULE", scheduleInput: TO_15H })
        assert.equal(plan.ok, true)
        if (!plan.ok) return
        assert.deepEqual(plan.writes.orderItem.attendeeData, [{
            ...attendee,
            membershipSchedule: plan.writes.ticket.membershipSchedule,
        }])
    })
}

test("SCHEDULE conserva el requisito de matricula para ventas web", () => {
    const snapshot = baseSnapshot()
    snapshot.orderItem.attendeeData = [{ name: "Sin matricula" }]
    assert.ok(blockerCodes(snapshot).includes("ATTENDEE_DATA_INVALID"))
})

for (const attendeeData of [null, [], {}, [null], ["persona"], [[]], [{}, {}]]) {
    test(`SCHEDULE presencial bloquea datos de asistente invalidos: ${JSON.stringify(attendeeData)}`, () => {
        const snapshot = baseSnapshot()
        snapshot.order.provider = "PRESENCIAL"
        snapshot.orderItem.attendeeData = attendeeData
        assert.ok(blockerCodes(snapshot).includes("ATTENDEE_DATA_INVALID"))
    })
}

test("SCHEDULE bloquea en una sede sin catalogo de horarios", () => {
    const snapshot = baseSnapshot()
    snapshot.sourceType = { ...VIDENA_BRONCE_TYPE, sucursalCode: "04" }
    assert.ok(blockerCodes(snapshot).includes("NO_SCHEDULE_PROFILE"))
})

test("SCHEDULE bloquea si la hora elegida no existe en el catalogo", () => {
    const plan = planMembershipChange(baseSnapshot(), {
        kind: "SCHEDULE",
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "23:00-00:00" } },
    })
    assert.equal(plan.ok, false)
    if (plan.ok) return
    assert.ok(plan.blockers.some((b) => b.code === "SCHEDULE_INVALID"))
})

test("SCHEDULE acumula todos los bloqueos, no solo el primero", () => {
    const snapshot = baseSnapshot()
    snapshot.ticket.status = "EXPIRED"
    snapshot.order.status = "PENDING"
    const codes = blockerCodes(snapshot)
    assert.ok(codes.includes("TICKET_NOT_ACTIVE"))
    assert.ok(codes.includes("ORDER_NOT_PAID"))
})

// ── Fingerprint ───────────────────────────────────────────────────────────────

test("el fingerprint es estable para el mismo estado", () => {
    assert.equal(
        buildMembershipChangeFingerprint(baseSnapshot()),
        buildMembershipChangeFingerprint(baseSnapshot())
    )
})

test("el fingerprint cambia si el horario cambia", () => {
    const moved = baseSnapshot()
    moved.ticket.membershipSchedule = {
        ...(moved.ticket.membershipSchedule as Record<string, unknown>),
        sessions: [{ weekday: 1, start: "07:00", end: "08:00" }],
        groups: [{ id: "main", label: "Lun", weekdays: [1], start: "07:00", end: "08:00" }],
    }
    assert.notEqual(
        buildMembershipChangeFingerprint(baseSnapshot()),
        buildMembershipChangeFingerprint(moved)
    )
})

test("el fingerprint cambia si el contador sold del tipo origen cambia", () => {
    const sold = baseSnapshot()
    sold.sourceType = { ...VIDENA_BRONCE_TYPE, sold: 41 }
    assert.notEqual(
        buildMembershipChangeFingerprint(baseSnapshot()),
        buildMembershipChangeFingerprint(sold)
    )
})

// ── Fingerprint: la intencion, no solo el estado ──────────────────────────────

test("el fingerprint es estable para la misma intencion de horario", () => {
    const intent = {
        kind: "SCHEDULE" as const,
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "15:00-16:00" } },
    }
    assert.equal(
        buildMembershipChangeFingerprint(baseSnapshot(), intent),
        buildMembershipChangeFingerprint(baseSnapshot(), intent)
    )
})

test("el fingerprint no depende del orden de las claves de horas", () => {
    const a = {
        kind: "SCHEDULE" as const,
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { a: "07:00-08:00", b: "08:00-09:00" } },
    }
    const b = {
        kind: "SCHEDULE" as const,
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { b: "08:00-09:00", a: "07:00-08:00" } },
    }
    assert.equal(
        buildMembershipChangeFingerprint(baseSnapshot(), a),
        buildMembershipChangeFingerprint(baseSnapshot(), b)
    )
})

test("el fingerprint cambia si cambia la hora elegida", () => {
    assert.notEqual(
        buildMembershipChangeFingerprint(baseSnapshot(), {
            kind: "SCHEDULE",
            scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "15:00-16:00" } },
        }),
        buildMembershipChangeFingerprint(baseSnapshot(), {
            kind: "SCHEDULE",
            scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "16:00-17:00" } },
        })
    )
})

test("el fingerprint cambia si cambia el tipo de entrada destino", () => {
    assert.notEqual(
        buildMembershipChangeFingerprint(plataSnapshot(), {
            kind: "TRANSFER",
            targetType: CDM_PLATA_TYPE,
            scheduleInput: null,
        }),
        buildMembershipChangeFingerprint(plataSnapshot(), {
            kind: "TRANSFER",
            targetType: { ...CDM_PLATA_TYPE, id: "tt-otra-sede" },
            scheduleInput: null,
        })
    )
})

test("el plan de horario sella su intencion en la huella que devuelve", () => {
    // Es la huella que la UI reenvia al aplicar: si el body cambia la seleccion
    // entre la vista previa y el "Aplicar", la replanificacion produce otra
    // huella y la ruta aborta en vez de escribir algo que nadie previsualizo.
    const a = planMembershipChange(baseSnapshot(), {
        kind: "SCHEDULE",
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "15:00-16:00" } },
    })
    const b = planMembershipChange(baseSnapshot(), {
        kind: "SCHEDULE",
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "16:00-17:00" } },
    })
    assert.equal(a.ok && b.ok, true)
    if (!a.ok || !b.ok) return
    assert.notEqual(a.fingerprint, b.fingerprint)
})

test("el plan de transfer sella el tipo destino en la huella que devuelve", () => {
    const a = transferPlan(plataSnapshot(), CDM_PLATA_TYPE)
    const b = transferPlan(plataSnapshot(), { ...CDM_PLATA_TYPE, id: "tt-cdm-plata-2" })
    assert.equal(a.ok && b.ok, true)
    if (!a.ok || !b.ok) return
    assert.notEqual(a.fingerprint, b.fingerprint)
})

// ── TRANSFER ──────────────────────────────────────────────────────────────────

// Campo de Marte (01), PLATA L-V. Equivalente en todo salvo la sede: es el
// destino valido de un carnet PLATA de VIDENA.
const CDM_PLATA_TYPE: MembershipTicketTypeSnapshot = {
    id: "tt-cdm-plata",
    eventId: "ev-cdm",
    sucursalCode: "01",
    name: "MEMBRESIA SEMESTRAL PLATA",
    price: 1240,
    capacity: 0,
    sold: 10,
    isActive: true,
    isPackage: false,
    ...NON_DATE_TYPE_FIELDS,
    monthlyClassLimit: 20,
    membershipDurationMonths: 6,
    membershipScheduleKey: "PLATA",
}

const VIDENA_PLATA_TYPE: MembershipTicketTypeSnapshot = {
    ...CDM_PLATA_TYPE,
    id: "tt-videna-plata",
    eventId: "ev-videna",
    sucursalCode: "03",
    sold: 25,
}

/** Caso Jose Vasquez: compro VIDENA, asiste en CDM; L-V 7-8am existe en ambas. */
function plataSnapshot(): MembershipChangeSnapshot {
    return {
        ticket: {
            id: "tk-2",
            status: "ACTIVE",
            eventId: "ev-videna",
            ticketTypeId: "tt-videna-plata",
            membershipSchedule: {
                profileKey: "PLATA",
                sucursalCode: "03",
                category: "ADULTOS",
                categoryLabel: "Adultos",
                frequency: "LV",
                frequencyLabel: "Lun a Vie",
                sessions: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: "07:00", end: "08:00" })),
                groups: [
                    { id: "main", label: "Lun a Vie", weekdays: [1, 2, 3, 4, 5], start: "07:00", end: "08:00" },
                ],
            },
            monthlySchedules: [],
            currentMonthIndex: 0,
        },
        order: {
            id: "or-2",
            status: "PAID",
            provider: "IZIPAY",
            invoices: [
                {
                    id: "inv-2",
                    status: "ISSUED",
                    servilexGroupKey: "AC:03:matricula:7300631",
                    invoiceNumber: "B001-999",
                },
            ],
        },
        orderItem: {
            id: "oi-2",
            ticketTypeId: "tt-videna-plata",
            quantity: 1,
            attendeeData: [{ matricula: "7300631", name: "Jose Francisco Vasquez Hiyo" }],
        },
        sourceType: VIDENA_PLATA_TYPE,
    }
}

function transferPlan(
    snapshot: MembershipChangeSnapshot,
    targetType: MembershipTicketTypeSnapshot = CDM_PLATA_TYPE,
    scheduleInput: MembershipScheduleInput | null = null
) {
    return planMembershipChange(snapshot, { kind: "TRANSFER", targetType, scheduleInput })
}

function transferBlockers(
    snapshot: MembershipChangeSnapshot,
    targetType: MembershipTicketTypeSnapshot = CDM_PLATA_TYPE
) {
    const plan = transferPlan(snapshot, targetType)
    assert.equal(plan.ok, false)
    if (plan.ok) return []
    return plan.blockers.map((b) => b.code)
}

test("TRANSFER entre eventos mueve tipo, evento y cupo", () => {
    const plan = transferPlan(plataSnapshot())
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.kind, "TRANSFER")
    assert.equal(plan.label, "Cambio de sede")
    assert.equal(plan.writes.ticket.eventId, "ev-cdm")
    assert.equal(plan.writes.ticket.ticketTypeId, "tt-cdm-plata")
    assert.equal(plan.writes.orderItem.ticketTypeId, "tt-cdm-plata")
    assert.equal(plan.writes.soldDecrementTypeId, "tt-videna-plata")
    assert.equal(plan.writes.soldIncrementTypeId, "tt-cdm-plata")
})

test("TRANSFER reescribe el horario con la sucursal destino", () => {
    const plan = transferPlan(plataSnapshot())
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    // Mismas horas, pero la seleccion queda sellada con la sede nueva.
    assert.equal(plan.writes.ticket.membershipSchedule?.sucursalCode, "01")
    assert.deepEqual(plan.after.sessions, [
        "1:07:00-08:00",
        "2:07:00-08:00",
        "3:07:00-08:00",
        "4:07:00-08:00",
        "5:07:00-08:00",
    ])
})

test("TRANSFER exige horario nuevo si el actual no existe en la sede destino", () => {
    const snapshot = plataSnapshot()
    // 23:00-00:00 no esta en el catalogo PLATA de ninguna sede.
    snapshot.ticket.membershipSchedule = {
        profileKey: "PLATA",
        sucursalCode: "03",
        category: "ADULTOS",
        categoryLabel: "Adultos",
        frequency: "LV",
        frequencyLabel: "Lun a Vie",
        sessions: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: "23:00", end: "00:00" })),
        groups: [
            { id: "main", label: "Lun a Vie", weekdays: [1, 2, 3, 4, 5], start: "23:00", end: "00:00" },
        ],
    }
    assert.ok(transferBlockers(snapshot).includes("SCHEDULE_REQUIRED"))
})

test("TRANSFER acepta el horario nuevo cuando se indica", () => {
    const snapshot = plataSnapshot()
    const plan = transferPlan(snapshot, CDM_PLATA_TYPE, {
        category: "ADULTOS",
        frequency: "LV",
        hours: { main: "08:00-09:00" },
    })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.deepEqual(plan.after.sessions, [
        "1:08:00-09:00",
        "2:08:00-09:00",
        "3:08:00-09:00",
        "4:08:00-09:00",
        "5:08:00-09:00",
    ])
})

test("TRANSFER entre sedes acepta codigos ABIO propios de la sede destino", () => {
    // Cada sede factura con su sucursal, servicio y piscina ABIO: un cambio de
    // sede NUNCA tiene esos codigos iguales. La boleta emitida no se toca.
    const snapshot = plataSnapshot()
    snapshot.sourceType = {
        ...VIDENA_PLATA_TYPE,
        servilexSucursalCode: "03",
        servilexServiceCode: "K51",
        servilexDisciplineCode: "00",
        servilexPoolCode: "03",
    }
    const plan = transferPlan(snapshot, {
        ...CDM_PLATA_TYPE,
        servilexSucursalCode: "01",
        servilexServiceCode: "K14",
        servilexDisciplineCode: "01",
        servilexPoolCode: "01",
    })
    assert.equal(plan.ok, true, plan.ok ? "" : JSON.stringify(plan.blockers))
})

test("TRANSFER nunca pasa de un tipo sin boleta a uno con boleta en una orden online", () => {
    // Si el destino factura y el origen no, re-procesar la orden pagada (IPN
    // tardio, reconcile) crearia una boleta NUEVA. Un cambio no emite boleta.
    const snapshot = plataSnapshot()
    snapshot.order.invoices = []
    snapshot.sourceType = { ...VIDENA_PLATA_TYPE, servilexEnabled: false }
    assert.ok(
        transferBlockers(snapshot, { ...CDM_PLATA_TYPE, servilexEnabled: true }).includes(
            "TARGET_WOULD_INVOICE"
        )
    )
})

test("TRANSFER sin boleta a con boleta se permite en venta presencial", () => {
    const snapshot = plataSnapshot()
    snapshot.order.provider = "PRESENCIAL"
    snapshot.order.invoices = []
    snapshot.sourceType = { ...VIDENA_PLATA_TYPE, servilexEnabled: false }
    const plan = transferPlan(snapshot, { ...CDM_PLATA_TYPE, servilexEnabled: true })
    assert.equal(plan.ok, true, plan.ok ? "" : JSON.stringify(plan.blockers))
})

const twiceWeekly: MembershipTicketTypeSnapshot = {
    ...VIDENA_BRONCE_TYPE,
    id: "tt-videna-bronce-2",
    name: "BRONCE 2 veces",
    membershipScheduleKey: "BRONCE_2X",
    monthlyClassLimit: 8,
    price: 989.90,
    servilexServiceCode: "K52",
}
const twiceSchedule = { category: "NINOS", frequency: "MJ", hours: { main: "16:00-17:00" } }
const refund = { confirmed: true, operation: "REFUND", amountCents: 10010, reference: "  DEV-291  " }
const downgrade = {
    kind: "TRANSFER" as const,
    targetType: twiceWeekly,
    scheduleInput: twiceSchedule,
}

test("3 a 2 veces: permite previsualizar y exige el reembolso exacto al aplicar", () => {
    const snapshot = baseSnapshot()
    assert.deepEqual(equivalenceBlockers(snapshot.sourceType, twiceWeekly), [])
    const preview = planMembershipChange(snapshot, { ...downgrade, preview: true })
    assert.ok(preview.ok, JSON.stringify(preview))
    assert.equal(preview.after.frequencyChange?.operation, "REFUND")
    assert.equal(preview.after.frequencyChange?.amountCents, 10010)
    assert.equal(preview.after.frequencyChange?.reference, undefined)
    for (const settlement of [
        undefined, true, { ...refund, confirmed: false }, { ...refund, confirmed: "true" },
        { ...refund, operation: "PAYMENT" }, { ...refund, amountCents: 10009 },
        { ...refund, reference: "   " }, { ...refund, reference: "x".repeat(121) },
    ]) {
        const rejected = planMembershipChange(snapshot, { ...downgrade, settlement })
        assert.ok(!rejected.ok && rejected.blockers.some(b => b.code === "SETTLEMENT_REQUIRED"))
    }
    const result = planMembershipChange(snapshot, { ...downgrade, settlement: refund })
    assert.ok(result.ok)
    assert.equal(result.fingerprint, preview.fingerprint)
    assert.equal(result.after.frequencyChange?.reference, "DEV-291")
    assert.equal(result.writes.ticket.ticketTypeId, twiceWeekly.id)
    assert.equal(result.writes.ticket.membershipSchedule?.sessions.length, 2)
    assert.equal(result.writes.orderItem.ticketTypeId, twiceWeekly.id)
    assert.equal(result.writes.soldDecrementTypeId, snapshot.sourceType.id)
    assert.equal(result.writes.soldIncrementTypeId, twiceWeekly.id)
})

test("2 a 3 veces desde Cupos: exige el pago incluso con la orden original pagada", () => {
    const snapshot = baseSnapshot()
    const previous = planMembershipChange(snapshot, { ...downgrade, settlement: refund })
    assert.ok(previous.ok)
    snapshot.sourceType = twiceWeekly
    snapshot.ticket.ticketTypeId = snapshot.orderItem.ticketTypeId = twiceWeekly.id
    snapshot.ticket.membershipSchedule = previous.writes.ticket.membershipSchedule
    snapshot.orderItem.unitPrice = VIDENA_BRONCE_TYPE.price
    const upgrade = {
        kind: "TRANSFER" as const,
        allowAnySameEventTicket: true,
        targetType: VIDENA_BRONCE_TYPE,
        scheduleInput: { category: "NINOS", frequency: "LMV", hours: { main: "16:00-17:00" } },
    }
    for (const settlement of [undefined, refund]) {
        const rejected = planMembershipChange(snapshot, { ...upgrade, settlement })
        assert.ok(!rejected.ok && rejected.blockers.some(b => b.code === "SETTLEMENT_REQUIRED"))
    }
    const result = planMembershipChange(snapshot, {
        ...upgrade,
        settlement: { confirmed: true, operation: "PAYMENT", amountCents: 10010, reference: "OP-123" },
    })
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.after.frequencyChange?.operation, "PAYMENT")
    assert.equal(result.after.frequencyChange?.fromWeekly, 2)
    assert.equal(result.after.frequencyChange?.toWeekly, 3)
    assert.equal(result.after.frequencyChange?.reference, "OP-123")
    assert.equal(result.writes.ticket.membershipSchedule?.sessions.length, 3)
    assert.ok(Array.isArray(snapshot.orderItem.attendeeData))
    assert.deepEqual(result.writes.orderItem.attendeeData, [{
        ...snapshot.orderItem.attendeeData[0], membershipSchedule: result.writes.ticket.membershipSchedule,
    }])
})

test("cambio de frecuencia conserva duración, sede, disciplina, cupos y validación del horario", () => {
    const snapshot = baseSnapshot()
    for (const target of [
        { membershipDurationMonths: 12 }, { eventId: "otro" }, { servilexDisciplineCode: "99" },
        { servilexPoolCode: "03" }, { membershipScheduleKey: "INEXISTENTE" },
        { price: 1200 }, { monthlyClassLimit: null }, { eventCategory: "EVENTO" },
    ]) {
        assert.ok(equivalenceBlockers(snapshot.sourceType, { ...twiceWeekly, ...target }).length > 0)
    }
    const full = planMembershipChange(snapshot, {
        ...downgrade, targetType: { ...twiceWeekly, capacity: twiceWeekly.sold }, settlement: refund,
    })
    assert.ok(!full.ok && full.blockers.some(b => b.code === "TARGET_FULL"))
    const missing = planMembershipChange(snapshot, { ...downgrade, scheduleInput: null, settlement: refund })
    assert.ok(!missing.ok && missing.blockers.some(b => b.code === "SCHEDULE_REQUIRED"))
    const samePrice = planMembershipChange(snapshot, {
        ...downgrade, targetType: { ...twiceWeekly, price: snapshot.sourceType.price },
    })
    assert.ok(samePrice.ok && samePrice.after.frequencyChange?.operation === "NONE")
})

test("verano 2027: solo cambia el carnet elegido en una compra familiar y mantiene los importes originales", () => {
    const snapshot = familySnapshot()
    snapshot.sourceType = { ...snapshot.sourceType, membershipScheduleKey: "VERANO_2027_3X", membershipDurationMonths: 2 }
    snapshot.ticket.monthlySchedules = [{ monthIndex: 1, selection: snapshot.ticket.membershipSchedule }]
    const result = planMembershipChange(snapshot, {
        ...downgrade,
        targetType: { ...twiceWeekly, membershipScheduleKey: "VERANO_2027_2X", membershipDurationMonths: 2 },
        settlement: refund,
    })
    assert.ok(result.ok, JSON.stringify(result))
    const split = result.writes.orderItemSplit
    assert.ok(split && split.target.mode === "CREATE")
    assert.equal(split.target.unitPrice, 1090)
    assert.deepEqual(split.source.attendeeData, [HERMANO_A])
    assert.deepEqual(split.target.attendeeData, [{ ...HERMANO_B, membershipSchedule: result.writes.ticket.membershipSchedule }])
    assert.equal(result.writes.ticket.membershipSchedule?.profileKey, "VERANO_2027_2X")
    assert.deepEqual(result.writes.monthlySchedules, { deleteFromIndex: 0 })
})

test("la vista previa queda obsoleta si cambian las tarifas, las clases o el carnet", () => {
    const snapshot = baseSnapshot()
    const fingerprint = buildMembershipChangeFingerprint(snapshot, downgrade)
    for (const target of [{ price: 999 }, { monthlyClassLimit: 9 }]) {
        assert.notEqual(buildMembershipChangeFingerprint(snapshot, {
            ...downgrade, targetType: { ...twiceWeekly, ...target },
        }), fingerprint)
    }
    snapshot.ticket.id = "otro"
    assert.notEqual(buildMembershipChangeFingerprint(snapshot, downgrade), fingerprint)
})

test("TRANSFER dentro del mismo evento sigue exigiendo el mismo servicio ABIO", () => {
    const snapshot = plataSnapshot()
    snapshot.sourceType = { ...VIDENA_PLATA_TYPE, servilexServiceCode: "K51" }
    assert.ok(
        transferBlockers(snapshot, {
            ...VIDENA_PLATA_TYPE,
            id: "tt-videna-plata-2",
            servilexServiceCode: "K52",
        }).includes("TARGET_NOT_EQUIVALENT")
    )
})

test("TRANSFER dentro del mismo evento bloquea si el destino cuesta distinto", () => {
    assert.ok(
        transferBlockers(plataSnapshot(), {
            ...VIDENA_PLATA_TYPE,
            id: "tt-videna-plata-2",
            price: 890,
        }).includes("TARGET_NOT_EQUIVALENT")
    )
})

test("TRANSFER entre sedes permite precio distinto (el desbalance lo gestiona el equipo)", () => {
    const plan = transferPlan(plataSnapshot(), { ...CDM_PLATA_TYPE, price: 890 })
    assert.equal(plan.ok, true, plan.ok ? "" : JSON.stringify(plan.blockers))
})

test("TRANSFER bloquea si el destino tiene otro cupo mensual de clases", () => {
    assert.ok(
        transferBlockers(plataSnapshot(), { ...CDM_PLATA_TYPE, monthlyClassLimit: 12 }).includes(
            "TARGET_NOT_EQUIVALENT"
        )
    )
})

test("TRANSFER bloquea si el destino dura distinto", () => {
    assert.ok(
        transferBlockers(plataSnapshot(), {
            ...CDM_PLATA_TYPE,
            membershipDurationMonths: 12,
        }).includes("TARGET_NOT_EQUIVALENT")
    )
})

test("TRANSFER bloquea si el destino es paquete y el origen no", () => {
    assert.ok(
        transferBlockers(plataSnapshot(), { ...CDM_PLATA_TYPE, isPackage: true }).includes(
            "TARGET_NOT_EQUIVALENT"
        )
    )
})

test("TRANSFER bloquea si el destino es de otro plan", () => {
    assert.ok(
        transferBlockers(plataSnapshot(), {
            ...CDM_PLATA_TYPE,
            membershipScheduleKey: "BRONCE",
        }).includes("TARGET_NOT_EQUIVALENT")
    )
})

test("TRANSFER bloquea si el destino esta inactivo", () => {
    assert.ok(
        transferBlockers(plataSnapshot(), { ...CDM_PLATA_TYPE, isActive: false }).includes(
            "TARGET_INACTIVE"
        )
    )
})

test("TRANSFER bloquea si el destino esta lleno", () => {
    assert.ok(
        transferBlockers(plataSnapshot(), { ...CDM_PLATA_TYPE, capacity: 10, sold: 10 }).includes(
            "TARGET_FULL"
        )
    )
})

test("TRANSFER permite capacity 0 (sin tope) aunque sold sea alto", () => {
    const plan = transferPlan(plataSnapshot(), { ...CDM_PLATA_TYPE, capacity: 0, sold: 9999 })
    assert.equal(plan.ok, true)
})

test("TRANSFER bloquea si el contador sold del origen ya esta en cero", () => {
    const snapshot = plataSnapshot()
    snapshot.sourceType = { ...VIDENA_PLATA_TYPE, sold: 0 }
    assert.ok(transferBlockers(snapshot).includes("SOURCE_SOLD_EMPTY"))
})

test("TRANSFER bloquea si el destino es el mismo tipo que el origen", () => {
    assert.ok(transferBlockers(plataSnapshot(), VIDENA_PLATA_TYPE).includes("TARGET_SAME_AS_SOURCE"))
})

// ── Deriva entre Ticket.eventId y TicketType.eventId ──────────────────────────

test("TRANSFER bloquea si el carnet y su tipo de entrada apuntan a eventos distintos", () => {
    const snapshot = plataSnapshot()
    // El carnet quedo en otro evento que su propio tipo (deriva previa).
    snapshot.ticket.eventId = "ev-cdm"
    assert.ok(transferBlockers(snapshot).includes("TICKET_EVENT_DRIFT"))
})

test("con deriva, el destino en el evento del ticket NO se toma por 'mismo evento'", () => {
    // Sin el bloqueo, `sameEvent` decidido contra sourceType.eventId daria
    // false y el plan reescribiria el ticketTypeId dejando el eventId roto: el
    // carnet quedaria a medio mover, en silencio.
    const snapshot = plataSnapshot()
    snapshot.ticket.eventId = "ev-cdm"
    const plan = transferPlan(snapshot, CDM_PLATA_TYPE)
    assert.equal(plan.ok, false)
})

test("sin deriva, el mismo evento del ticket no reescribe eventId", () => {
    const plan = transferPlan(plataSnapshot(), { ...CDM_PLATA_TYPE, eventId: "ev-videna" })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.writes.ticket.eventId, undefined)
    assert.equal(plan.label, "Cambio de horario (la franja es el tipo de entrada)")
})

// ── Comprobante segun el origen de la venta ───────────────────────────────────

test("IZIPAY sin boleta emitida de la matricula bloquea", () => {
    const snapshot = plataSnapshot()
    snapshot.order.invoices = []
    assert.ok(transferBlockers(snapshot).includes("INVOICE_MISSING"))
})

test("IZIPAY con boleta de OTRA matricula bloquea", () => {
    const snapshot = plataSnapshot()
    snapshot.order.invoices = [
        { id: "inv-x", status: "ISSUED", servilexGroupKey: "AC:03:matricula:0000001", invoiceNumber: "B001-1" },
    ]
    assert.ok(transferBlockers(snapshot).includes("INVOICE_MISSING"))
})

test("IZIPAY con boleta no emitida bloquea", () => {
    const snapshot = plataSnapshot()
    snapshot.order.invoices = [
        { id: "inv-y", status: "PENDING", servilexGroupKey: "AC:03:matricula:7300631", invoiceNumber: null },
    ]
    assert.ok(transferBlockers(snapshot).includes("INVOICE_MISSING"))
})

test("PRESENCIAL no consulta comprobantes: en venta presencial no se emite boleta", () => {
    const snapshot = plataSnapshot()
    snapshot.order.provider = "PRESENCIAL"
    snapshot.order.invoices = []
    const plan = transferPlan(snapshot)
    assert.equal(plan.ok, true)
})

test("COURTESY no consulta comprobantes", () => {
    const snapshot = plataSnapshot()
    snapshot.order.provider = "COURTESY"
    snapshot.order.invoices = []
    const plan = transferPlan(snapshot)
    assert.equal(plan.ok, true)
})

for (const provider of ["PRESENCIAL", "COURTESY"]) {
    test(`TRANSFER permite ${provider} sin matricula al mover un carnet individual`, () => {
        const snapshot = plataSnapshot()
        snapshot.order.provider = provider
        snapshot.order.invoices = []
        snapshot.orderItem.attendeeData = [{ name: "Alumno", dni: "12345678" }]
        assert.equal(transferPlan(snapshot).ok, true)
    })
}

test("TRANSFER sigue exigiendo matricula para vincular boletas de ventas web", () => {
    const snapshot = plataSnapshot()
    snapshot.orderItem.attendeeData = [{ name: "Sin matricula" }]
    assert.ok(transferBlockers(snapshot).includes("ATTENDEE_DATA_INVALID"))
})

test("MOCK bloquea: viene del incidente de pagos simulados en produccion", () => {
    const snapshot = plataSnapshot()
    snapshot.order.provider = "MOCK"
    assert.ok(transferBlockers(snapshot).includes("ORDER_PROVIDER_MOCK"))
})

test("un provider desconocido exige boleta, como IZIPAY", () => {
    const snapshot = plataSnapshot()
    snapshot.order.provider = "PASARELA_NUEVA"
    snapshot.order.invoices = []
    assert.ok(transferBlockers(snapshot).includes("INVOICE_MISSING"))
})

// ── TRANSFER dentro del mismo evento (VMT) ────────────────────────────────────

const VMT_LMV_4PM: MembershipTicketTypeSnapshot = {
    id: "tt-vmt-lmv-4pm",
    eventId: "ev-vmt",
    sucursalCode: "04",
    name: "LUN - MIE - VIE 4PM A 5PM",
    price: 700,
    capacity: 30,
    sold: 12,
    isActive: true,
    isPackage: false,
    ...NON_DATE_TYPE_FIELDS,
    monthlyClassLimit: 12,
    membershipDurationMonths: 6,
    membershipScheduleKey: null,
}

const VMT_MJS_5PM: MembershipTicketTypeSnapshot = {
    ...VMT_LMV_4PM,
    id: "tt-vmt-mjs-5pm",
    name: "MAR - JUE - SAB 5PM A 6PM",
    sold: 8,
}

function vmtSnapshot(): MembershipChangeSnapshot {
    return {
        ticket: {
            id: "tk-3",
            status: "ACTIVE",
            eventId: "ev-vmt",
            ticketTypeId: "tt-vmt-lmv-4pm",
            membershipSchedule: null,
            monthlySchedules: [],
            currentMonthIndex: 0,
        },
        order: {
            id: "or-3",
            status: "PAID",
            provider: "PRESENCIAL",
            invoices: [],
        },
        orderItem: {
            id: "oi-3",
            ticketTypeId: "tt-vmt-lmv-4pm",
            quantity: 1,
            attendeeData: [{ matricula: "9001122", name: "Alumno VMT" }],
        },
        sourceType: VMT_LMV_4PM,
    }
}

test("TRANSFER dentro del mismo evento se etiqueta como cambio de horario", () => {
    const plan = transferPlan(vmtSnapshot(), VMT_MJS_5PM)
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.label, "Cambio de horario (la franja es el tipo de entrada)")
    assert.equal(plan.writes.ticket.ticketTypeId, "tt-vmt-mjs-5pm")
    // Mismo evento: no se reescribe eventId.
    assert.equal(plan.writes.ticket.eventId, undefined)
    assert.equal(plan.writes.soldDecrementTypeId, "tt-vmt-lmv-4pm")
    assert.equal(plan.writes.soldIncrementTypeId, "tt-vmt-mjs-5pm")
})

test("TRANSFER en sede sin catalogo no toca membershipSchedule", () => {
    const plan = transferPlan(vmtSnapshot(), VMT_MJS_5PM)
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.writes.ticket.membershipSchedule, undefined)
    assert.equal(plan.writes.orderItem.attendeeData, undefined)
})

test("TRANSFER refleja los contadores sold de origen y destino en el plan", () => {
    const plan = transferPlan(vmtSnapshot(), VMT_MJS_5PM)
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.before.sourceSold, 12)
    assert.equal(plan.before.targetSold, 8)
    assert.equal(plan.after.sourceSold, 11)
    assert.equal(plan.after.targetSold, 9)
})

test("TRANSFER bloquea un horario VMT lleno por defecto", () => {
    const fullTarget = { ...VMT_MJS_5PM, sold: VMT_MJS_5PM.capacity }
    const plan = planMembershipChange(vmtSnapshot(), {
        kind: "TRANSFER",
        targetType: fullTarget,
    })
    assert.equal(plan.ok, false)
    if (plan.ok) return
    assert.ok(plan.blockers.some((blocker) => blocker.code === "TARGET_FULL"))
})

test("TRANSFER permite y marca el sobrecupo cuando el admin lo autoriza", () => {
    const fullTarget = { ...VMT_MJS_5PM, sold: VMT_MJS_5PM.capacity }
    const plan = planMembershipChange(vmtSnapshot(), {
        kind: "TRANSFER",
        targetType: fullTarget,
        allowOverCapacity: true,
    })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.overCapacityOverride, true)
    assert.equal(plan.after.capacityOverride, true)
    assert.equal(plan.after.targetSold, fullTarget.capacity + 1)
})

test("autorizar sobrecupo no lo registra si el destino aun tiene espacio", () => {
    const plan = planMembershipChange(vmtSnapshot(), {
        kind: "TRANSFER",
        targetType: VMT_MJS_5PM,
        allowOverCapacity: true,
    })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.overCapacityOverride, false)
    assert.equal(plan.after.capacityOverride, false)
})

test("la autorizacion de sobrecupo forma parte de la huella de confirmacion", () => {
    const withoutOverride = buildMembershipChangeFingerprint(vmtSnapshot(), {
        kind: "TRANSFER",
        targetType: VMT_MJS_5PM,
    })
    const withOverride = buildMembershipChangeFingerprint(vmtSnapshot(), {
        kind: "TRANSFER",
        targetType: VMT_MJS_5PM,
        allowOverCapacity: true,
    })
    assert.notEqual(withoutOverride, withOverride)
})

test("el alcance del evento permite academia mensual aunque no tenga metadatos de membresia", () => {
    const sourceType = {
        ...VMT_LMV_4PM,
        monthlyClassLimit: null,
        membershipDurationMonths: null,
    }
    const targetType = {
        ...VMT_MJS_5PM,
        monthlyClassLimit: null,
        membershipDurationMonths: null,
    }
    const snapshot: MembershipChangeSnapshot = {
        ...vmtSnapshot(),
        sourceType,
        orderItem: {
            ...vmtSnapshot().orderItem,
            attendeeData: [{ name: "Ximena Quispe", email: "ximena@example.com" }],
        },
    }
    const plan = planMembershipChange(snapshot, {
        kind: "TRANSFER",
        targetType,
        allowAnySameEventTicket: true,
    })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.label, "Cambio de tipo, horario o turno")
})

test("el alcance generico nunca permite mover una entrada a otro evento", () => {
    const plan = planMembershipChange(vmtSnapshot(), {
        kind: "TRANSFER",
        targetType: { ...VMT_MJS_5PM, eventId: "ev-otro" },
        allowAnySameEventTicket: true,
    })
    assert.equal(plan.ok, false)
    if (plan.ok) return
    assert.ok(plan.blockers.some((blocker) => blocker.code === "TARGET_OTHER_EVENT"))
})

test("el panel bloquea items que agrupan varias entradas", () => {
    const snapshot = vmtSnapshot()
    snapshot.orderItem.quantity = 2
    snapshot.orderItem.attendeeData = [
        { name: "Asistente uno" },
        { name: "Asistente dos" },
    ]
    const plan = planMembershipChange(snapshot, {
        kind: "TRANSFER",
        targetType: VMT_MJS_5PM,
        allowAnySameEventTicket: true,
    })
    assert.equal(plan.ok, false)
    if (plan.ok) return
    assert.ok(plan.blockers.some((blocker) => blocker.code === "ORDER_ITEM_NOT_INDIVIDUAL"))
})

test("la equivalencia generica conserva la cantidad de dias comprada", () => {
    const plan = planMembershipChange(vmtSnapshot(), {
        kind: "TRANSFER",
        targetType: { ...VMT_MJS_5PM, packageDaysCount: 10 },
        allowAnySameEventTicket: true,
    })
    assert.equal(plan.ok, false)
    if (plan.ok) return
    assert.ok(plan.blockers.some((blocker) => blocker.code === "TARGET_NOT_EQUIVALENT"))
})

test("piscina usa el cupo diario aunque el contador global supere la capacidad base", () => {
    const sourceType: MembershipTicketTypeSnapshot = {
        ...VMT_LMV_4PM,
        eventCategory: "PISCINA_LIBRE",
        validDays: { dates: ["2026-09-10"] },
        eventStartDate: new Date("2026-09-01T00:00:00Z"),
        eventEndDate: new Date("2026-09-30T00:00:00Z"),
        capacity: 10,
        sold: 30,
        monthlyClassLimit: null,
        membershipDurationMonths: null,
    }
    const targetType: MembershipTicketTypeSnapshot = {
        ...sourceType,
        id: "tt-piscina-tarde",
        name: "17:00-18:00",
        dateInventories: [
            {
                date: new Date("2026-09-10T00:00:00Z"),
                capacity: 10,
                sold: 2,
                isEnabled: true,
            },
        ],
    }
    const snapshot: MembershipChangeSnapshot = {
        ...vmtSnapshot(),
        sourceType,
        orderItem: {
            ...vmtSnapshot().orderItem,
            attendeeData: [
                {
                    name: "Entrada piscina",
                    scheduleSelections: [{ date: "2026-09-10", shift: "07:00-08:00" }],
                },
            ],
        },
    }
    const plan = planMembershipChange(snapshot, {
        kind: "TRANSFER",
        targetType,
        allowAnySameEventTicket: true,
    })
    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.writes.soldIncrementUsesDateCapacity, true)
    assert.equal(plan.overCapacityOverride, false)
})

// ── Compra familiar (un item con varios alumnos) ──────────────────────────────

const HERMANO_A = { matricula: "2299469", name: "Mathias Omar Vera Irene", dni: "70000001" }
const HERMANO_B = { matricula: "2299470", name: "Mateo Alonso Vera Irene", dni: "70000002" }

function familySnapshot(overrides: { attendeeDni?: string | null; attendeeName?: string | null } = {}): MembershipChangeSnapshot {
    const base = baseSnapshot()
    return {
        ...base,
        ticket: {
            ...base.ticket,
            attendeeName: "Mateo Alonso Vera Irene",
            attendeeDni: "70000002",
            ...overrides,
        },
        order: {
            ...base.order,
            invoices: [
                { id: "inv-a", status: "ISSUED", servilexGroupKey: "AC:03:matricula:2299469", invoiceNumber: "B001-1" },
                { id: "inv-b", status: "ISSUED", servilexGroupKey: "AC:03:matricula:2299470", invoiceNumber: "B001-2" },
            ],
            items: [
                { id: "oi-1", ticketTypeId: "tt-videna-bronce", quantity: 2, unitPrice: 1090, attendeeData: [HERMANO_A, HERMANO_B] },
            ],
        },
        orderItem: {
            id: "oi-1",
            ticketTypeId: "tt-videna-bronce",
            quantity: 2,
            unitPrice: 1090,
            attendeeData: [HERMANO_A, HERMANO_B],
        },
    }
}

const BRONCE_LMV_5PM: MembershipScheduleInput = {
    category: "NINOS",
    frequency: "LMV",
    hours: { main: "17:00-18:00" },
}

test("locateTicketAttendee ubica al hermano por DNI y, si no alcanza, por nombre", () => {
    assert.equal(locateTicketAttendee([HERMANO_A, HERMANO_B], { attendeeDni: "70000002" }).index, 1)
    // Mismo DNI (el del padre) en los dos: decide el nombre, sin tildes ni mayusculas.
    const sameDni = [{ ...HERMANO_A, dni: "40000000" }, { ...HERMANO_B, dni: "40000000" }]
    assert.equal(
        locateTicketAttendee(sameDni, { attendeeDni: "40000000", attendeeName: "mateo alonso VERA IRENE" }).index,
        1
    )
    assert.equal(locateTicketAttendee(sameDni, { attendeeDni: "40000000" }).index, null)
})

test("compra familiar: el cambio de horario solo toca al alumno del carnet", () => {
    const plan = planMembershipChange(familySnapshot(), { kind: "SCHEDULE", scheduleInput: BRONCE_LMV_5PM })
    assert.equal(plan.ok, true, plan.ok ? "" : plan.blockers.map((b) => b.message).join(" | "))
    if (!plan.ok) return
    const data = plan.writes.orderItem.attendeeData as Array<Record<string, unknown>>
    assert.equal(data.length, 2)
    assert.deepEqual(data[0], HERMANO_A)
    assert.equal(data[1].name, HERMANO_B.name)
    assert.ok(data[1].membershipSchedule)
    assert.equal(plan.writes.orderItemSplit, undefined)
})

test("compra familiar: el cambio de sede separa al alumno en un item propio", () => {
    const snapshot = familySnapshot()
    const target = { ...VIDENA_BRONCE_TYPE, id: "tt-cdm-bronce", eventId: "ev-cdm", sucursalCode: "01", price: 1190 }
    const plan = planMembershipChange(snapshot, { kind: "TRANSFER", targetType: target, scheduleInput: BRONCE_LMV_5PM })
    assert.equal(plan.ok, true, plan.ok ? "" : plan.blockers.map((b) => b.message).join(" | "))
    if (!plan.ok) return
    assert.equal(plan.writes.orderItem.ticketTypeId, undefined)
    const split = plan.writes.orderItemSplit!
    assert.deepEqual(split.source, { quantity: 1, subtotal: 1090, attendeeData: [HERMANO_A] })
    assert.equal(split.target.mode, "CREATE")
    if (split.target.mode !== "CREATE") return
    // Conserva el precio pagado, no el del destino: el total de la orden no cambia.
    assert.equal(split.target.unitPrice, 1090)
    assert.equal(split.target.ticketTypeId, "tt-cdm-bronce")
    assert.equal((split.target.attendeeData[0] as Record<string, unknown>).matricula, "2299470")
    assert.ok(plan.after.familyNote?.includes("Solo se mueve a este alumno"))
})

test("compra familiar: si el hermano ya esta en el destino, se juntan en un item", () => {
    const snapshot = familySnapshot()
    const target = { ...VIDENA_BRONCE_TYPE, id: "tt-cdm-bronce", eventId: "ev-cdm", sucursalCode: "01" }
    snapshot.order.items = [
        ...snapshot.order.items!,
        { id: "oi-9", ticketTypeId: "tt-cdm-bronce", quantity: 1, unitPrice: 1090, attendeeData: [{ name: "Primo", matricula: "1" }] },
    ]
    const plan = planMembershipChange(snapshot, { kind: "TRANSFER", targetType: target, scheduleInput: BRONCE_LMV_5PM })
    assert.equal(plan.ok, true, plan.ok ? "" : plan.blockers.map((b) => b.message).join(" | "))
    if (!plan.ok) return
    const split = plan.writes.orderItemSplit!
    assert.equal(split.target.mode, "MERGE")
    if (split.target.mode !== "MERGE") return
    assert.equal(split.target.itemId, "oi-9")
    assert.equal(split.target.quantity, 2)
    assert.equal(split.target.subtotal, 2180)
    assert.equal(split.target.attendeeData.length, 2)
})

test("compra familiar: no junta items pagados a precios distintos", () => {
    const snapshot = familySnapshot()
    const target = { ...VIDENA_BRONCE_TYPE, id: "tt-cdm-bronce", eventId: "ev-cdm", sucursalCode: "01" }
    snapshot.order.items = [
        ...snapshot.order.items!,
        { id: "oi-9", ticketTypeId: "tt-cdm-bronce", quantity: 1, unitPrice: 990, attendeeData: [{ name: "Primo" }] },
    ]
    const plan = planMembershipChange(snapshot, { kind: "TRANSFER", targetType: target, scheduleInput: BRONCE_LMV_5PM })
    assert.equal(plan.ok, false)
    if (plan.ok) return
    assert.ok(plan.blockers.some((b) => b.code === "TARGET_NOT_EQUIVALENT" && b.message.includes("otro precio")))
})

test("compra familiar ambigua: el mensaje nombra a los alumnos y dice que hacer", () => {
    const plan = planMembershipChange(familySnapshot({ attendeeDni: null, attendeeName: "Otro Nombre" }), {
        kind: "SCHEDULE",
        scheduleInput: BRONCE_LMV_5PM,
    })
    assert.equal(plan.ok, false)
    if (plan.ok) return
    const blocker = plan.blockers.find((b) => b.code === "ORDER_ITEM_NOT_INDIVIDUAL")
    assert.ok(blocker)
    assert.ok(blocker!.message.includes("Mathias Omar Vera Irene"))
    assert.ok(blocker!.message.includes("Corrige primero el nombre"))
})

test("getChangeAttendees solo devuelve al alumno que se mueve", () => {
    const result = getChangeAttendees(familySnapshot())
    assert.equal(result.quantity, 1)
    assert.deepEqual(result.attendees, [HERMANO_B])
})
