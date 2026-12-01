import test from "node:test"
import assert from "node:assert/strict"

import { formatScheduleForSheet } from "@/lib/membership-report-format"
import type { MembershipScheduleSelection } from "@/lib/membership-schedule"

const base = { profileKey: "BRONCE", sucursalCode: "01", category: "NINOS", categoryLabel: "", frequency: "LMV", frequencyLabel: "", sessions: [] } as unknown as MembershipScheduleSelection

test("formato de la hoja comercial", () => {
    assert.equal(formatScheduleForSheet({ ...base, groups: [{ id: "main", label: "", weekdays: [1, 3, 5], start: "17:00", end: "18:00" }] }), "LUN-MIE-VIE 5 A 6PM")
    assert.equal(formatScheduleForSheet({ ...base, groups: [{ id: "main", label: "", weekdays: [1, 3, 5], start: "11:00", end: "12:00" }] }), "LUN-MIE-VIE 11AM A 12PM")
    assert.equal(
        formatScheduleForSheet({
            ...base,
            groups: [
                { id: "weekday", label: "", weekdays: [2, 4], start: "19:00", end: "20:00" },
                { id: "saturday", label: "", weekdays: [6], start: "07:00", end: "08:00" },
            ],
        }),
        "MAR-JUE 7 A 8PM / SAB 7 A 8AM"
    )
    assert.equal(formatScheduleForSheet(null), "")
})
