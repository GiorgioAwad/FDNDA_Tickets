import test from "node:test"
import assert from "node:assert/strict"

import { replacePriceInBenefits, replacePriceInText } from "@/lib/price-text"

test("cambia el precio escrito con o sin espacio y con decimales", () => {
    assert.equal(replacePriceInText("Pago único de S/ 460 (3x)", 460, 450), "Pago único de S/ 450 (3x)")
    assert.equal(replacePriceInText("Solo S/460.00 hoy", 460, 450), "Solo S/ 450 hoy")
    assert.equal(replacePriceInText("Plan (S/ 640) y (S/ 520)", 640, 680), "Plan (S/ 680) y (S/ 520)")
})

test("no toca precios que solo empiezan igual", () => {
    assert.equal(replacePriceInText("S/ 4600 y S/ 46", 460, 450), "S/ 4600 y S/ 46")
})

test("beneficios como texto o como objeto {text}", () => {
    const result = replacePriceInBenefits([{ text: "Pago único de S/ 400", icon: "x" }, "Precio S/ 400"], 400, 390) as unknown[]
    assert.deepEqual(result, [{ text: "Pago único de S/ 390", icon: "x" }, "Precio S/ 390"])
})
