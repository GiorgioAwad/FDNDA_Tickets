import assert from "node:assert/strict"
import test from "node:test"
import {
    formatOrderEventTitles,
    getUniqueSortedEventIds,
} from "./order-events"

test("ids de evento únicos y ordenados, ignorando vacíos", () => {
    assert.deepEqual(getUniqueSortedEventIds(["evB", "evA", "evB", null, undefined, ""]), ["evA", "evB"])
    assert.deepEqual(getUniqueSortedEventIds([]), [])
})

test("título de orden con un solo evento queda igual", () => {
    assert.equal(formatOrderEventTitles(["Academia CDM Enero", "Academia CDM Enero"]), "Academia CDM Enero")
})

test("título de orden con varios eventos los junta en orden de ítems", () => {
    assert.equal(
        formatOrderEventTitles(["Academia CDM Enero", "Academia VIDENA Enero", "Academia CDM Enero"]),
        "Academia CDM Enero + Academia VIDENA Enero"
    )
})

test("título de orden sin eventos es null", () => {
    assert.equal(formatOrderEventTitles([null, undefined, "  "]), null)
})
