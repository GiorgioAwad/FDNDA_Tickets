import assert from "node:assert/strict"
import test from "node:test"
import {
    buildTicketDateGroupKey,
    mergeGroupScheduleSelections,
    resolveTicketSchedule,
} from "./ticket-grouping"
import { getMatchingShift, matchesPurchasedShift, shiftsMatch } from "./ticket-shift"

test("groups ticket categories by date even when their shifts differ", () => {
    const general = [{ date: "2026-08-01", shift: "Mañana" }]
    const child = [{ date: "2026-08-01", shift: "Tarde" }]

    assert.equal(buildTicketDateGroupKey(general), "2026-08-01")
    assert.equal(buildTicketDateGroupKey(child), "2026-08-01")
    assert.deepEqual(mergeGroupScheduleSelections([general, child]), [
        { date: "2026-08-01", shift: "Mañana" },
        { date: "2026-08-01", shift: "Tarde" },
    ])
})

test("keeps different purchased dates in different groups", () => {
    assert.notEqual(
        buildTicketDateGroupKey([{ date: "2026-08-01", shift: "Mañana" }]),
        buildTicketDateGroupKey([{ date: "2026-08-02", shift: "Mañana" }])
    )
})

test("leaves tickets without a purchased date outside date groups", () => {
    assert.equal(buildTicketDateGroupKey([]), null)
})

const date = "2026-08-01"
const morning = { date, shift: "AM" }
const afternoon = { date, shift: "PM" }
const legacyOrder = {
    attendees: [{ scheduleSelections: [morning] }, { scheduleSelections: [afternoon] }],
    attendeeName: "Comprador",
    attendeeDni: null,
    ticketDates: [date],
}

test("the PM ticket uses its own selection when the same order also contains AM", () => {
    assert.deepEqual(resolveTicketSchedule({ ...legacyOrder, storedSelections: [afternoon] }), {
        selections: [afternoon], needsReview: false,
    })
    assert.deepEqual(resolveTicketSchedule({ ...legacyOrder, storedSelections: [] }), {
        selections: [], needsReview: false,
    })
})

test("legacy anonymous tickets on the same date with different shifts require review", () => {
    assert.deepEqual(resolveTicketSchedule(legacyOrder), { selections: [], needsReview: true })
})

test("recovers an anonymous legacy ticket when its issued date distinguishes the selection", () => {
    const nextAfternoon = { date: "2026-08-02", shift: "PM" }
    assert.deepEqual(resolveTicketSchedule({
        ...legacyOrder,
        attendees: [{ scheduleSelections: [morning] }, { scheduleSelections: [nextAfternoon] }],
        ticketDates: [nextAfternoon.date],
    }), { selections: [nextAfternoon], needsReview: false })
})

test("a named attendee never receives the shift of a different document", () => {
    assert.deepEqual(resolveTicketSchedule({
        ...legacyOrder,
        attendeeDni: "11111111",
        attendees: [
            { name: "Comprador", dni: "22222222", scheduleSelections: [morning] },
            { name: "Comprador", dni: "11111111", scheduleSelections: [afternoon] },
        ],
    }), { selections: [afternoon], needsReview: false })
})

test("turn labels with different suffixes or time ranges are distinct at purchase and scan", () => {
    const namedShifts = ["Turno (AM)", "Turno (PM)"]
    assert.equal(getMatchingShift(namedShifts, "Turno"), null)
    assert.equal(getMatchingShift(namedShifts, "turno (pm)"), "Turno (PM)")
    assert.equal(matchesPurchasedShift(namedShifts, "Turno (PM)", "Turno (AM)"), false)

    const timedShifts = ["Turno (09:00-12:00)", "Turno (14:00-17:00)"]
    assert.equal(shiftsMatch(timedShifts[0], timedShifts[1]), false)
    assert.equal(getMatchingShift(timedShifts, "Turno"), null)
    assert.equal(matchesPurchasedShift(timedShifts, timedShifts[1], "Turno"), false)
    assert.equal(matchesPurchasedShift(timedShifts, timedShifts[1], timedShifts[1]), true)
    assert.equal(getMatchingShift([timedShifts[1]], "Turno"), timedShifts[1])
})
