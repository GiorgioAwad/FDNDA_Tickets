import test from "node:test"
import assert from "node:assert/strict"
import { isPoolBagTicketType, isPoolSlotTicketType } from "@/lib/pool-bag-classification"
import {
    canCancelPoolReservation,
    getPoolBagCredits,
    getShiftBoundsMinutes,
    pickTodayQrReservation,
} from "@/lib/pool-bag"

test("a past RESERVED visit counts as missed (credit consumed), not as reserved", () => {
    const credits = getPoolBagCredits(
        [
            { status: "USED", date: "2026-12-03" },
            { status: "USED", date: "2026-12-03" },
            { status: "RESERVED", date: "2026-12-03" },
            { status: "RESERVED", date: "2026-12-12" },
        ],
        10,
        "2026-12-10"
    )
    assert.deepEqual(credits, { total: 10, used: 2, reserved: 1, missed: 1, available: 6 })
})

test("without today, credits keep the legacy split (no missed)", () => {
    const credits = getPoolBagCredits([{ status: "RESERVED", date: new Date("2026-12-03T00:00:00Z") }], 10)
    assert.equal(credits.missed, 0)
    assert.equal(credits.reserved, 1)
    assert.equal(credits.available, 9)
})

test("cancel is allowed until the slot starts (Lima clock)", () => {
    const base = { today: "2026-12-03", startMinutes: 12 * 60 }
    assert.equal(canCancelPoolReservation({ ...base, date: "2026-12-04", nowMinutes: 0 }), true)
    assert.equal(canCancelPoolReservation({ ...base, date: "2026-12-03", nowMinutes: 9 * 60 + 40 }), true)
    assert.equal(canCancelPoolReservation({ ...base, date: "2026-12-03", nowMinutes: 12 * 60 }), false)
    assert.equal(canCancelPoolReservation({ ...base, date: "2026-12-02", nowMinutes: 0 }), false)
    assert.equal(canCancelPoolReservation({ ...base, date: "2026-12-03", startMinutes: null, nowMinutes: 0 }), false)
})

test("shift bounds parse HH:MM-HH:MM labels", () => {
    assert.deepEqual(getShiftBoundsMinutes("10:00-11:00"), { start: 600, end: 660 })
    assert.equal(getShiftBoundsMinutes("Turno libre"), null)
})

test("today's QR advances to the next pending visit and skips ended slots", () => {
    const visits = [
        { id: "a", shift: "10:00-11:00", status: "USED" as const },
        { id: "b", shift: "11:00-12:00", status: "RESERVED" as const },
        { id: "c", shift: "12:00-13:00", status: "RESERVED" as const },
    ]
    assert.equal(pickTodayQrReservation(visits, 9 * 60 + 41)?.id, "b")
    assert.equal(pickTodayQrReservation(visits, 12 * 60 + 5)?.id, "c")
    assert.equal(pickTodayQrReservation(visits, 14 * 60)?.id, "b")
    assert.equal(pickTodayQrReservation([visits[0]], 0), null)
})

test("pool bags are not classified as sellable time slots", () => {
    const bag = {
        eventCategory: "PISCINA_LIBRE",
        isPackage: true,
        packageDaysCount: 10,
    }

    assert.equal(isPoolBagTicketType(bag), true)
    assert.equal(isPoolSlotTicketType(bag), false)
})

test("single pool tickets are classified as sellable time slots", () => {
    const slot = {
        eventCategory: "PISCINA_LIBRE",
        isPackage: false,
    }

    assert.equal(isPoolSlotTicketType(slot), true)
})
