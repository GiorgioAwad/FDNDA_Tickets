import assert from "node:assert/strict"
import test from "node:test"
import { normalizeAccountPhone } from "./account-phone"

test("el celular del perfil se guarda con los nueve dígitos del registro", () => {
    for (const phone of ["987654321", " 987 654 321 ", "+51 987-654-321"]) {
        assert.equal(normalizeAccountPhone(phone), "987654321")
    }
})

test("el perfil rechaza celulares vacíos, incompletos, con letras o con dígitos de más", () => {
    for (const phone of ["", " ", "98765432", "9876543210", "987a654321", "+52 987654321", null, 987654321, ["987654321"]]) {
        assert.equal(normalizeAccountPhone(phone), null)
    }
})
