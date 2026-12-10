import test from "node:test"
import assert from "node:assert/strict"
import { decideIzipayPaidHandling } from "@/lib/izipay-paid-recovery"

// Caso real 2026-12-10 (#5UL1AIVZ): tarjeta denegada -> la notificación de
// rechazo cancela la orden; 30 s después el comprador reintenta en el MISMO
// formulario (mismo nº de pedido) y se aprueba. La notificación aprobada
// llegaba sobre una orden CANCELLED y se descartaba: cobrado y sin entrada.

test("pago aprobado y firmado sobre orden cancelada: se recupera", () => {
    assert.deepEqual(
        decideIzipayPaidHandling({
            orderStatus: "CANCELLED",
            orderType: "TICKET",
            signatureVerified: true,
        }),
        { allowCancelledRecovery: true, flagForReviewOnFailure: true }
    )
})

test("pago aprobado SIN firma verificada sobre orden cancelada: no se recupera ni se marca", () => {
    assert.deepEqual(
        decideIzipayPaidHandling({
            orderStatus: "CANCELLED",
            orderType: "TICKET",
            signatureVerified: false,
        }),
        { allowCancelledRecovery: false, flagForReviewOnFailure: false }
    )
})

test("merch cancelado y firmado: no se recupera solo (stock), pero queda para revisión", () => {
    assert.deepEqual(
        decideIzipayPaidHandling({
            orderStatus: "CANCELLED",
            orderType: "MERCH",
            signatureVerified: true,
        }),
        { allowCancelledRecovery: false, flagForReviewOnFailure: true }
    )
})

test("orden pendiente: flujo normal, sin recuperación", () => {
    assert.deepEqual(
        decideIzipayPaidHandling({
            orderStatus: "PENDING",
            orderType: "TICKET",
            signatureVerified: true,
        }),
        { allowCancelledRecovery: false, flagForReviewOnFailure: false }
    )
})

test("orden reembolsada: nunca se reactiva", () => {
    assert.deepEqual(
        decideIzipayPaidHandling({
            orderStatus: "REFUNDED",
            orderType: "TICKET",
            signatureVerified: true,
        }),
        { allowCancelledRecovery: false, flagForReviewOnFailure: false }
    )
})
