/**
 * SOLO LECTURA. Auditoría SIN el reporte de Izipay: órdenes PAID por Izipay
 * cuya respuesta guardada (orders.providerResponse) NO trae código de
 * autorización (codeAuth). Un cobro real siempre lo trae (6 dígitos); una
 * respuesta rechazada trae "codeAuth":"". Hasta el fix 3f3a5d1 (2026-12-10) el
 * webhook Web Core y redirect-result aceptaban un POST SIN firma: alguien podía
 * copiar su respuesta rechazada, cambiar code a "00" y recibir entradas gratis;
 * esa orden quedaría PAID con codeAuth vacío. Mismo criterio que ya usa
 * src/lib/izipay.ts para no confiar en "00" sin codeAuth.
 *
 * No es prueba definitiva (un falsificador cuidadoso podría inventar un
 * codeAuth): es un filtro. Cada orden listada se busca en el panel de Izipay
 * por su Número de pedido; si allí no figura Autorizada, no hubo cobro.
 *
 * Falsos positivos esperables (revisar la columna "vía"):
 *   - recuperaciones manuales (fulfill-order-manual) y respuestas de otras
 *     formas (embedded kr-answer, webhook legado) que no usan codeAuth;
 *   - órdenes cuyo providerResponse se sobrescribió después.
 *
 * Uso (desde la PC; driver HTTP de Neon, el 5432 sale bloqueado en la oficina):
 *   node --env-file=.env.production scripts/find-paid-without-auth-code.mjs [desde=YYYY-MM-DD] [hasta=YYYY-MM-DD]
 *   (por defecto: toda la historia)
 */
import { neon } from "@neondatabase/serverless"

// Guarda TODO lo impreso en scripts/out/ (gitignored: trae datos de
// compradores) para revisarlo completo aunque la consola corte la salida.
import { writeFileSync as __writeOut, mkdirSync as __mkdirOut } from "node:fs"
import { fileURLToPath as __toPath } from "node:url"
const __outLines = []
const __origLog = console.log
console.log = (...args) => {
    __origLog(...args)
    __outLines.push(args.map(String).join(" "))
}
process.on("exit", () => {
    const dir = __toPath(new URL("./out/", import.meta.url))
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")
    const file = `${dir}find-paid-without-auth-code-${stamp}.txt`
    try {
        __mkdirOut(dir, { recursive: true })
        __writeOut(file, __outLines.join("\n") + "\n", "utf8")
        __origLog(`\n📄 Salida completa guardada en: ${file}`)
    } catch (e) {
        console.error("No se pudo guardar la salida:", e)
    }
})

if (!process.env.DATABASE_URL) {
    console.error("Falta DATABASE_URL (usa --env-file=.env.production)")
    process.exit(1)
}

const arg = (name) =>
    process.argv.slice(2).find((a) => a.startsWith(`${name}=`))?.split("=")[1]

const since = arg("desde") ? new Date(`${arg("desde")}T00:00:00-05:00`) : new Date("2000-01-01T00:00:00Z")
const until = arg("hasta") ? new Date(`${arg("hasta")}T23:59:59-05:00`) : new Date()
const limaTime = (d) => new Date(d).toLocaleString("es-PE", { timeZone: "America/Lima", hour12: false })

// Las columnas de fecha son "timestamp" sin zona guardado en UTC, y el driver
// las parsea como hora LOCAL de la máquina: se rearman como UTC antes de pasar
// a hora Lima (si no, en una PC de Lima salen +5 h).
const dbTime = (value) => {
    if (!value) return "-"
    const x = value instanceof Date ? value : new Date(value)
    return limaTime(
        new Date(Date.UTC(x.getFullYear(), x.getMonth(), x.getDate(), x.getHours(), x.getMinutes(), x.getSeconds()))
    )
}
const pedido = (id) => id.replace(/[^a-zA-Z0-9]/g, "").slice(-15).toLowerCase()
const host = (() => {
    try {
        return new URL(process.env.DATABASE_URL).host
    } catch {
        return "(no parseable)"
    }
})()

const sql = neon(process.env.DATABASE_URL)

// Regex POSIX (Postgres): `\\?` = barra invertida opcional (payloadHttp
// serializado escapa las comillas). Va como parámetro para no perder barras.
const CODE_AUTH_PATTERN = String.raw`codeAuth\\?"\s*:\s*\\?"([^"\\]+)`

// codeAuth puede estar como objeto JSON ("codeAuth":"833478") o dentro de un
// payloadHttp serializado (\"codeAuth\":\"833478\"): se busca sobre el texto.
// Se toma el primer valor NO vacío; si no hay ninguno, la orden se lista.
const rows = await sql`
  WITH paid AS (
    SELECT o.id, o."userId", o."totalAmount", o."paidAt", o."createdAt",
           o."providerTransactionId", o."providerOrderNumber",
           o."providerResponse"::text AS pr_text,
           o."providerResponse"->>'source' AS source
    FROM orders o
    WHERE o.provider = 'IZIPAY'
      AND o.status = 'PAID'
      AND o."totalAmount" > 0
      AND COALESCE(o."paidAt", o."createdAt") BETWEEN ${since.toISOString()} AND ${until.toISOString()}
  ),
  auth AS (
    SELECT p.*,
           (SELECT m[1]
              FROM regexp_matches(COALESCE(p.pr_text, ''), ${CODE_AUTH_PATTERN}, 'g') AS m
             WHERE btrim(m[1]) <> ''
             LIMIT 1)                                             AS code_auth,
           (p.pr_text IS NULL)                                    AS no_response,
           (COALESCE(p.pr_text, '') ~ 'codeAuth')                 AS has_field
    FROM paid p
  )
  SELECT a.id, a."totalAmount", a."paidAt", a."createdAt", a."providerTransactionId",
         a."providerOrderNumber", a.source, a.no_response, a.has_field,
         u.name AS user_name, u.email AS user_email,
         (SELECT count(*) FROM tickets t WHERE t."orderId" = a.id)        AS tickets,
         (SELECT string_agg(oi.quantity || 'x ' || COALESCE(tt.name, '?'), ' | ')
            FROM order_items oi LEFT JOIN ticket_types tt ON tt.id = oi."ticketTypeId"
           WHERE oi."orderId" = a.id)                                     AS items,
         (SELECT count(*) FROM paid) AS total_paid
  FROM auth a
  JOIN users u ON u.id = a."userId"
  WHERE a.code_auth IS NULL
  ORDER BY COALESCE(a."paidAt", a."createdAt") DESC
`

const totalPaid = rows[0]?.total_paid ?? (await sql`
  SELECT count(*) AS n FROM orders
  WHERE provider = 'IZIPAY' AND status = 'PAID' AND "totalAmount" > 0
    AND COALESCE("paidAt", "createdAt") BETWEEN ${since.toISOString()} AND ${until.toISOString()}
`)[0].n

// Las que TIENEN el campo codeAuth pero vacío son las más sospechosas: es la
// forma exacta de una respuesta rechazada reutilizada.
const emptyField = rows.filter((r) => r.has_field)
const noField = rows.filter((r) => !r.has_field)

console.log(`DB destino: ${host}`)
console.log(`Periodo: ${limaTime(since)} -> ${limaTime(until)} (hora Lima)\n`)
console.log("══════════════════════════════════════════")
console.log(`Órdenes PAID Izipay (monto > 0): ${totalPaid}`)
console.log(`🚨 Con campo codeAuth VACÍO (forma de respuesta rechazada): ${emptyField.length}`)
console.log(`🔎 Sin campo codeAuth (otra forma de respuesta / sin respuesta): ${noField.length}`)
console.log("══════════════════════════════════════════")

const print = (r) => {
    console.log("──────────────────────────────────────────")
    console.log(`  #${r.id.slice(-8).toUpperCase()}  ${r.user_name} <${r.user_email}>   S/${Number(r.totalAmount)}  tickets=${r.tickets}`)
    console.log(`  Pagada: ${dbTime(r.paidAt ?? r.createdAt)}   vía=${r.no_response ? "(sin providerResponse)" : r.source ?? "redirect"}   tx=${r.providerTransactionId ?? "-"}`)
    console.log(`  Ítems: ${r.items ?? "-"}`)
    console.log(`  >> Buscar en Izipay Número de pedido: ${pedido(r.id)}${r.providerOrderNumber && r.providerOrderNumber.toLowerCase() !== pedido(r.id) ? ` (o ${r.providerOrderNumber})` : ""}`)
}

if (emptyField.length) {
    console.log("\n=== codeAuth VACÍO (revisar primero) ===")
    emptyField.forEach(print)
}
if (noField.length) {
    console.log("\n=== SIN campo codeAuth ===")
    noField.forEach(print)
}

console.log(`
Si un pedido NO figura Autorizada en Izipay: la orden se emitió sin cobro.
No anules nada a mano todavía: pásame la lista y vemos anulación de entradas + boleta.`)
