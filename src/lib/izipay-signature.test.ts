import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"

// La clave se lee al cargar el módulo: fijarla antes del import dinámico.
const HASH_KEY = "test-hash-key"
process.env.IZIPAY_HASH_KEY = HASH_KEY

const sign = (payload: string) =>
    crypto.createHmac("sha256", Buffer.from(HASH_KEY, "utf-8")).update(payload, "utf-8").digest("base64")

// Forma real del aviso Web Core (medido en prod 2026-12-10: 57/57 traen
// payloadHttp + signature y verifican con HMAC-SHA256(payloadHttp)).
const payloadHttp = JSON.stringify({
    code: "00",
    message: "Aprobado",
    response: { order: [{ orderNumber: "i1r01pa5ul1aivz", amount: "20.00", currency: "PEN" }] },
})

test("aviso firmado correctamente: verificado", async () => {
    const { isVerifiedIzipaySdkPayment } = await import("@/lib/izipay")
    assert.equal(isVerifiedIzipaySdkPayment(payloadHttp, sign(payloadHttp)), true)
})

test("aviso SIN firma: no verificado (antes se procesaba igual)", async () => {
    const { isVerifiedIzipaySdkPayment } = await import("@/lib/izipay")
    assert.equal(isVerifiedIzipaySdkPayment(payloadHttp, ""), false)
    assert.equal(isVerifiedIzipaySdkPayment(payloadHttp, undefined), false)
})

test("aviso con firma falsa o payload alterado: no verificado", async () => {
    const { isVerifiedIzipaySdkPayment } = await import("@/lib/izipay")
    assert.equal(isVerifiedIzipaySdkPayment(payloadHttp, sign("otro payload")), false)
    const tampered = payloadHttp.replace("20.00", "0.01")
    assert.equal(isVerifiedIzipaySdkPayment(tampered, sign(payloadHttp)), false)
})

test("payload vacío: no verificado", async () => {
    const { isVerifiedIzipaySdkPayment } = await import("@/lib/izipay")
    assert.equal(isVerifiedIzipaySdkPayment("", sign("")), false)
})
