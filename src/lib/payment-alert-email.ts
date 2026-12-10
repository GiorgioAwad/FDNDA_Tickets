// Aviso por correo al equipo cuando Izipay COBRÓ pero no se pudo emitir la
// entrada (p. ej. el reintento aprobado llegó sobre una orden cancelada y ya no
// había cupo). La marca "Revision manual" sola no alcanza: la reconciliación
// también la pone a carritos abandonados (1.662 al 2026-12-10), así que un
// cobro real quedaba escondido entre el ruido.
//
// Funciones puras (testeables); el envío vive en izipay-payment.ts.

export function parseAlertRecipients(value: string | null | undefined): string[] {
    if (!value) return []
    const seen = new Set<string>()
    for (const raw of value.split(/[;,]/)) {
        const email = raw.trim().toLowerCase()
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            seen.add(email)
        }
    }
    return [...seen]
}

// codeAuth puede venir como objeto ("codeAuth":"833478") o dentro de un
// payloadHttp serializado (\"codeAuth\":\"833478\").
const CODE_AUTH_PATTERN = /codeAuth\\?"\s*:\s*\\?"([^"\\]+)/g

export function extractIzipayAuthCode(providerResponse: unknown): string | null {
    if (providerResponse === null || providerResponse === undefined) return null
    const text = typeof providerResponse === "string" ? providerResponse : JSON.stringify(providerResponse)
    for (const match of text.matchAll(CODE_AUTH_PATTERN)) {
        const code = match[1].trim()
        if (code) return code
    }
    return null
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
}

// "Número de pedido" de Izipay = últimos 15 alfanuméricos del order.id.
function izipayOrderNumber(orderId: string): string {
    return orderId.replace(/[^a-zA-Z0-9]/g, "").slice(-15).toLowerCase()
}

export interface PaidWithoutTicketAlertInput {
    orderId: string
    buyerName: string | null
    buyerEmail: string | null
    buyerPhone: string | null
    totalAmount: number
    items: string[]
    providerOrderNumber: string | null | undefined
    providerTransactionId: string | null | undefined
    authCode: string | null
    reason: string
    appUrl: string
}

export function buildPaidWithoutTicketAlert(input: PaidWithoutTicketAlertInput): {
    subject: string
    html: string
} {
    const shortCode = input.orderId.slice(-8).toUpperCase()
    const pedido = (input.providerOrderNumber || izipayOrderNumber(input.orderId)).toLowerCase()
    // nroOperacion de la boleta admite <=20 caracteres: código de autorización
    // si lo hay; si no, el nº de pedido (como match-izipay-charged.ts).
    const txid = input.authCode || pedido
    const amount = `S/ ${input.totalAmount.toFixed(2)}`
    const command =
        "docker compose -f docker-compose.prod.yml exec worker ./node_modules/.bin/tsx " +
        `scripts/fulfill-order-manual.ts ${pedido} --recover-cancelled --ordernum=${pedido} --txid=${txid}`
    const e = (value: string | null | undefined) => escapeHtml(value || "-")

    const row = (label: string, value: string) => `
        <tr>
            <td style="padding:6px 12px 6px 0; color:#64748b; white-space:nowrap; vertical-align:top;">${label}</td>
            <td style="padding:6px 0; color:#0f172a;">${value}</td>
        </tr>`

    const subject = `[ALERTA] Cobrado sin entrada: orden #${shortCode} (${amount})`

    const html = `<!DOCTYPE html>
<html lang="es">
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif; background:#f8fafc; margin:0; padding:24px;">
  <table align="center" cellpadding="0" cellspacing="0" width="100%" style="max-width:640px; background:#ffffff; border-radius:12px; overflow:hidden; border:1px solid #fecaca;">
    <tr>
      <td style="padding:20px 24px; background:#b91c1c; color:#ffffff;">
        <div style="font-size:12px; text-transform:uppercase; letter-spacing:0.05em; opacity:0.9;">Aviso automático de pagos</div>
        <h1 style="margin:6px 0 0; font-size:20px;">Izipay cobró pero no se emitió la entrada</h1>
        <p style="margin:6px 0 0; font-size:14px; opacity:0.95;">Orden #${shortCode} · ${amount}</p>
      </td>
    </tr>
    <tr>
      <td style="padding:20px 24px;">
        <p style="margin:0 0 12px; color:#0f172a;">
          Llegó un pago <strong>aprobado y firmado por Izipay</strong>, pero el sistema no pudo emitir la entrada.
          El comprador <strong>ya pagó</strong> y no tiene entrada. La orden quedó cancelada con "Revision manual".
        </p>
        <p style="margin:0 0 16px; padding:10px 12px; background:#fef2f2; border-radius:8px; color:#7f1d1d;">
          <strong>Motivo:</strong> ${e(input.reason)}
        </p>
        <table cellpadding="0" cellspacing="0" style="font-size:14px; margin-bottom:16px;">
          ${row("Comprador", e(input.buyerName))}
          ${row("Correo", e(input.buyerEmail))}
          ${row("Teléfono", e(input.buyerPhone))}
          ${row("Monto", e(amount))}
          ${row("Ítems", input.items.length ? input.items.map((item) => e(item)).join("<br>") : "-")}
          ${row("Nº de pedido Izipay", e(pedido))}
          ${row("Cód. autorización", e(input.authCode))}
          ${row("Transacción", e(input.providerTransactionId))}
        </table>
        <div style="font-size:14px; color:#0f172a;">
          <strong>Qué hacer (hoy):</strong>
          <ol style="margin:8px 0 0; padding-left:20px;">
            <li style="margin-bottom:6px;">Confirmar el cobro en el panel de Izipay buscando el nº de pedido <strong>${e(pedido)}</strong> (Estado = Autorizada).</li>
            <li style="margin-bottom:6px;">Si hay cupo (o se puede abrir uno), recuperar la orden en el VPS, primero sin <code>--confirm</code> y luego con <code>--confirm</code>:
              <pre style="margin:6px 0 0; padding:10px; background:#0f172a; color:#e2e8f0; border-radius:6px; font-size:12px; white-space:pre-wrap; word-break:break-all;">${escapeHtml(command)}</pre>
            </li>
            <li>Si no hay cupo o la fecha ya pasó: contactar al comprador para reprogramar o reembolsar.</li>
          </ol>
        </div>
        <p style="margin:16px 0 0; font-size:13px; color:#64748b;">
          Panel: <a href="${escapeHtml(input.appUrl)}/admin/ingresos" style="color:#1d4ed8;">${escapeHtml(input.appUrl)}/admin/ingresos</a>
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`

    return { subject, html }
}
