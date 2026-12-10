import test from "node:test"
import assert from "node:assert/strict"
import {
    buildPaidWithoutTicketAlert,
    extractIzipayAuthCode,
    parseAlertRecipients,
} from "@/lib/payment-alert-email"

test("destinatarios: separa por coma/; , limpia, deduplica y descarta inválidos", () => {
    assert.deepEqual(
        parseAlertRecipients(" Pagos@fdnda.org ; tesoreria@fdnda.org,pagos@fdnda.org, , no-es-email "),
        ["pagos@fdnda.org", "tesoreria@fdnda.org"]
    )
    assert.deepEqual(parseAlertRecipients(undefined), [])
    assert.deepEqual(parseAlertRecipients(""), [])
})

test("código de autorización: objeto, payloadHttp serializado y vacío", () => {
    assert.equal(
        extractIzipayAuthCode({ source: "webhook", data: { response: { order: [{ codeAuth: "833478" }] } } }),
        "833478"
    )
    assert.equal(
        extractIzipayAuthCode({
            data: { payloadHttp: JSON.stringify({ response: { order: [{ codeAuth: "002227" }] } }) },
        }),
        "002227"
    )
    assert.equal(extractIzipayAuthCode({ data: { response: { order: [{ codeAuth: "" }] } } }), null)
    assert.equal(extractIzipayAuthCode(null), null)
})

const baseInput = {
    orderId: "cmxhrzohf0i1r01pa5ul1aivz",
    buyerName: "Cielo Espinoza",
    buyerEmail: "cliente@example.com",
    buyerPhone: "999888777",
    totalAmount: 20,
    items: ["1x 06:00 - 07:00 (PISCINA LIBRE DICIEMBRE 2026)"],
    providerOrderNumber: "i1r01pa5ul1aivz",
    providerTransactionId: "1796925090197mxhuswa80l8f01paxyfua9kr",
    authCode: "833478",
    reason: 'No hay cupos disponibles para recuperar "06:00 - 07:00"',
    appUrl: "https://ticketingfdnda.pe",
}

test("aviso: asunto con código corto y monto; cuerpo con datos y comando de recuperación", () => {
    const { subject, html } = buildPaidWithoutTicketAlert(baseInput)
    assert.match(subject, /#5UL1AIVZ/)
    assert.match(subject, /S\/ ?20\.00/)
    assert.match(html, /Cielo Espinoza/)
    assert.match(html, /cliente@example\.com/)
    assert.match(html, /No hay cupos disponibles/)
    assert.match(html, /i1r01pa5ul1aivz/)
    // Comando listo para copiar, con el código de autorización como txid.
    assert.match(
        html,
        /fulfill-order-manual\.ts i1r01pa5ul1aivz --recover-cancelled --ordernum=i1r01pa5ul1aivz --txid=833478/
    )
})

test("aviso: escapa HTML de datos del comprador", () => {
    const { html } = buildPaidWithoutTicketAlert({
        ...baseInput,
        buyerName: '<img src=x onerror="alert(1)">',
    })
    assert.doesNotMatch(html, /<img src=x/)
    assert.match(html, /&lt;img src=x/)
})

test("aviso: sin código de autorización usa el nº de pedido como txid (boleta: <=20 caracteres)", () => {
    const { html } = buildPaidWithoutTicketAlert({ ...baseInput, authCode: null })
    assert.match(html, /--txid=i1r01pa5ul1aivz/)
})
