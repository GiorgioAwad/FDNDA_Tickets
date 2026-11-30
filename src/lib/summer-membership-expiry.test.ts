import test from "node:test"
import assert from "node:assert/strict"
import { SUMMER_2027_2X_SCHEDULE_KEY, SUMMER_2027_3X_SCHEDULE_KEY } from "@/lib/membership-config"
import { getMembershipAccessStatus, getPlanMembershipExpiry, type ScanTicket } from "@/lib/scan-helpers"

const summerTicket = (start: string, key = SUMMER_2027_3X_SCHEDULE_KEY) => ({
    status: "ACTIVE", membershipStartDate: new Date(`${start}T12:00:00Z`),
    event: { startDate: new Date("2026-11-30"), endDate: new Date("2027-02-28") },
    ticketType: { monthlyClassLimit: 12, membershipDurationMonths: 2, membershipScheduleKey: key },
}) as ScanTicket

test("summer started mid-January still dies on February 28 (whole calendar months)", () => {
    for (const key of [SUMMER_2027_3X_SCHEDULE_KEY, SUMMER_2027_2X_SCHEDULE_KEY]) {
        const ticket = summerTicket("2027-01-11", key)
        assert.equal(getMembershipAccessStatus(ticket, "2027-01-10").status, "NOT_STARTED")
        assert.equal(getMembershipAccessStatus(ticket, "2027-01-11").status, "OK")
        assert.equal(getMembershipAccessStatus(ticket, "2027-02-28").status, "OK")
        assert.equal(getMembershipAccessStatus(ticket, "2027-03-01").status, "EXPIRED")
        assert.equal(getMembershipAccessStatus(ticket, "2027-03-05").status, "EXPIRED")
        assert.equal(getMembershipAccessStatus(ticket, "2027-01-20").expiryStr, "2027-03-01")
    }
    assert.equal(getMembershipAccessStatus(summerTicket("2027-01-04"), "2027-03-02").status, "EXPIRED")
})

test("getPlanMembershipExpiry: summer counts calendar months; other plans keep the anchored cycle", () => {
    const jan11 = new Date("2027-01-11T12:00:00Z")
    assert.equal(getPlanMembershipExpiry(SUMMER_2027_3X_SCHEDULE_KEY, jan11, 2), "2027-03-01")
    assert.equal(getPlanMembershipExpiry(SUMMER_2027_2X_SCHEDULE_KEY, new Date("2027-01-01T12:00:00Z"), 2), "2027-03-01")
    // Semestral BRONCE desde el 11/03: 6 meses anclados al día 11, sin tocar.
    assert.equal(getPlanMembershipExpiry("BRONCE", new Date("2027-03-11T12:00:00Z"), 6), "2027-09-11")
})
