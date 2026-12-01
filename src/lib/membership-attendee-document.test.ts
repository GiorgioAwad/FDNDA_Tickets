import test from "node:test"
import assert from "node:assert/strict"

import {
    AttendeeDocumentError,
    normalizeAttendeeDocument,
    planAttendeeDocumentChange,
} from "@/lib/membership-attendee-document"

const ticket = { status: "ACTIVE", attendeeName: "Mateo Alonso Vera Irene", attendeeDni: "40000000" }
const hermanos = [
    { name: "Mathias Omar Vera Irene", dni: "40000000", matricula: "1" },
    { name: "Mateo Alonso Vera Irene", dni: "40000000", matricula: "2" },
]

test("normaliza y valida el formato por tipo de documento", () => {
    assert.deepEqual(normalizeAttendeeDocument("DNI", " 7015-8090 "), { type: "DNI", number: "70158090" })
    assert.throws(() => normalizeAttendeeDocument("DNI", "1234"), /8 números/)
    assert.deepEqual(normalizeAttendeeDocument("CE", "001234567"), { type: "CE", number: "001234567" })
    assert.throws(() => normalizeAttendeeDocument("PASAPORTE", "AB"), /pasaporte/)
})

test("en una compra familiar con el DNI del padre, cambia solo al alumno del carnet (por nombre)", () => {
    const plan = planAttendeeDocumentChange({
        ticket,
        orderStatus: "PAID",
        attendeeData: hermanos,
        document: { type: "DNI", number: "78000002" },
        duplicates: [],
    })
    assert.equal(plan.index, 1)
    assert.equal((plan.attendeeData[0] as { dni: string }).dni, "40000000")
    assert.equal((plan.attendeeData[1] as { dni: string; matricula: string }).dni, "78000002")
    assert.equal((plan.attendeeData[1] as { matricula: string }).matricula, "2")
    assert.equal(plan.beforeDocument, "40000000")
})

test("bloquea documentos usados por otro carnet activo y explica qué hacer", () => {
    assert.throws(
        () =>
            planAttendeeDocumentChange({
                ticket,
                orderStatus: "PAID",
                attendeeData: hermanos,
                document: { type: "DNI", number: "78000002" },
                duplicates: [{ ticketCode: "AAAA-BBBB-CCCC", attendeeName: "Otro Alumno" }],
            }),
        (error: unknown) => error instanceof AttendeeDocumentError && /AAAA-BBBB-CCCC/.test(error.message)
    )
})

test("rechaza carnets anulados y el mismo documento", () => {
    assert.throws(
        () => planAttendeeDocumentChange({ ticket: { ...ticket, status: "CANCELLED" }, orderStatus: "PAID", attendeeData: hermanos, document: { type: "DNI", number: "11111111" }, duplicates: [] }),
        /activos/
    )
    assert.throws(
        () => planAttendeeDocumentChange({ ticket, orderStatus: "PAID", attendeeData: hermanos, document: { type: "DNI", number: "40000000" }, duplicates: [] }),
        /igual al actual/
    )
})
