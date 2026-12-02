import test from "node:test"
import assert from "node:assert/strict"
import { SUMMER_2027_2X_SCHEDULE_KEY, SUMMER_2027_3X_SCHEDULE_KEY } from "@/lib/membership-config"
import {
    buildMembershipMonthlySummary,
    getMembershipAccessStatus,
    getMembershipClassesByMonth,
    getMembershipMonthlyClassLimit,
    isPackageLimitReached,
    type ScanTicket,
} from "@/lib/scan-helpers"

const sessions = (weekdays: number[]) => weekdays.map(weekday => ({ weekday, start: "07:00", end: "08:00" }))
const LMV = [1, 3, 5]
const MJS = [2, 4, 6]
const MJ = [2, 4]

function ticket(start: string, weekdays: number[], key = SUMMER_2027_3X_SCHEDULE_KEY, limit = 12, used: string[] = []): ScanTicket {
    return {
        id: "t", orderId: "o", ticketTypeId: "tt", ticketCode: "C", attendeeName: null, attendeeDni: null,
        status: "ACTIVE", eventId: "e",
        membershipStartDate: new Date(`${start}T12:00:00Z`),
        membershipSchedule: {
            profileKey: key, sucursalCode: "04", category: "ADULTOS", categoryLabel: "Adultos", frequency: "LMV", frequencyLabel: "",
            sessions: sessions(weekdays), groups: [],
        },
        event: { title: "", startDate: new Date("2026-11-26"), endDate: new Date("2027-02-28") },
        ticketType: { name: "", isPackage: false, packageDaysCount: null, monthlyClassLimit: limit, membershipDurationMonths: 2, membershipScheduleKey: key, validDays: null },
        entitlements: used.map(d => ({ id: d, date: new Date(`${d}T00:00:00Z`), status: "USED", usedAt: null })),
    } as unknown as ScanTicket
}

test("VMT (inicio 11 de enero): 9 clases en enero y 12 en febrero (3x); 6 y 8 (2x)", () => {
    assert.deepEqual(getMembershipClassesByMonth(ticket("2027-01-11", LMV)), [{ month: "2027-01", classes: 9 }, { month: "2027-02", classes: 12 }])
    assert.deepEqual(getMembershipClassesByMonth(ticket("2027-01-11", MJS)), [{ month: "2027-01", classes: 9 }, { month: "2027-02", classes: 12 }])
    assert.deepEqual(getMembershipClassesByMonth(ticket("2027-01-11", MJ, SUMMER_2027_2X_SCHEDULE_KEY, 8)), [{ month: "2027-01", classes: 6 }, { month: "2027-02", classes: 8 }])
})

test("inicio 4 de enero (CDM/VIDENA): 12 y 12 (3x); 8 y 8 (2x)", () => {
    assert.deepEqual(getMembershipClassesByMonth(ticket("2027-01-04", LMV)), [{ month: "2027-01", classes: 12 }, { month: "2027-02", classes: 12 }])
    assert.deepEqual(getMembershipClassesByMonth(ticket("2027-01-04", MJ, SUMMER_2027_2X_SCHEDULE_KEY, 8)), [{ month: "2027-01", classes: 8 }, { month: "2027-02", classes: 8 }])
})

test("el cupo del mes (carnet y escáner) usa las clases reales; antes del inicio muestra el de enero", () => {
    const t = ticket("2027-01-11", LMV)
    assert.equal(getMembershipMonthlyClassLimit(t, "2026-12-15"), 9)
    assert.equal(getMembershipMonthlyClassLimit(t, "2027-01-20"), 9)
    assert.equal(getMembershipMonthlyClassLimit(t, "2027-02-10"), 12)
    const nine = ["2027-01-11", "2027-01-13", "2027-01-15", "2027-01-18", "2027-01-20", "2027-01-22", "2027-01-25", "2027-01-27", "2027-01-29"]
    const full = ticket("2027-01-11", LMV, SUMMER_2027_3X_SCHEDULE_KEY, 12, nine)
    assert.deepEqual(buildMembershipMonthlySummary(full, "2027-01-29"), { total: 9, used: 9, remaining: 0 })
    assert.equal(isPackageLimitReached(full, "2027-01-29"), true)
    assert.deepEqual(buildMembershipMonthlySummary(full, "2027-02-01"), { total: 12, used: 0, remaining: 12 })
})

test("el cierre de verano configurado por evento deja 9 clases (3x) o 6 (2x) en febrero de VIDENA", () => {
    const videna = (weekdays: number[], key: string, limit: number) => {
        const t = ticket("2027-01-04", weekdays, key, limit)
        return { ...t, event: { ...t.event, summerMembershipLastDay: new Date("2027-02-21T00:00:00Z") } }
    }

    for (const weekdays of [LMV, MJS]) {
        const t = videna(weekdays, SUMMER_2027_3X_SCHEDULE_KEY, 12)
        assert.deepEqual(getMembershipClassesByMonth(t), [
            { month: "2027-01", classes: 12 },
            { month: "2027-02", classes: 9 },
        ])
        assert.equal(getMembershipMonthlyClassLimit(t, "2027-02-19"), 9)
        assert.equal(getMembershipAccessStatus(t, "2027-02-21").status, "OK")
        assert.equal(getMembershipAccessStatus(t, "2027-02-22").status, "EXPIRED")
    }

    const twice = videna(MJ, SUMMER_2027_2X_SCHEDULE_KEY, 8)
    assert.deepEqual(getMembershipClassesByMonth(twice), [
        { month: "2027-01", classes: 8 },
        { month: "2027-02", classes: 6 },
    ])
    assert.equal(getMembershipMonthlyClassLimit(twice, "2027-02-18"), 6)
    assert.equal(getMembershipAccessStatus(twice, "2027-02-23").status, "EXPIRED")
    const withoutCutoff = { ...twice, event: { ...twice.event, summerMembershipLastDay: null } }
    assert.equal(getMembershipMonthlyClassLimit(withoutCutoff, "2027-02-18"), 8)
    assert.equal(getMembershipAccessStatus(withoutCutoff, "2027-02-23").status, "OK")
    const otherPlan = { ...twice, ticketType: { ...twice.ticketType, membershipScheduleKey: "BRONCE" } }
    assert.equal(getMembershipClassesByMonth(otherPlan), null)
    assert.equal(getMembershipAccessStatus(otherPlan, "2027-02-22").status, "BLACKOUT")
    assert.equal(getMembershipAccessStatus(ticket("2027-01-04", LMV), "2027-02-22").status, "OK")
})

test("planes que no son de verano o sin horario conservan el tope del plan", () => {
    const bronce = ticket("2027-03-11", LMV, "BRONCE", 12)
    assert.equal(getMembershipClassesByMonth(bronce), null)
    assert.equal(getMembershipMonthlyClassLimit(bronce, "2027-03-20"), 12)
    const noSchedule = { ...ticket("2027-01-11", LMV), membershipSchedule: null } as ScanTicket
    assert.equal(getMembershipClassesByMonth(noSchedule), null)
    assert.equal(getMembershipMonthlyClassLimit(noSchedule, "2027-01-20"), 12)
})
