/**
 * SOLO LECTURA. Busca órdenes Izipay que quedaron CANCELADAS POR UN RECHAZO
 * (tarjeta denegada, etc.). Son las candidatas al bug "rechazo -> reintento
 * aprobado en el mismo formulario -> cobrado sin entrada" (caso #5UL1AIVZ,
 * 2026-12-10): la notificación aprobada se descartaba y NO dejaba rastro en la
 * BD, así que la BD sola no distingue "rechazo y se fue" de "rechazo y luego
 * pagó". Para cada candidata imprime el "Número de pedido" a buscar en el panel
 * de Izipay con Estado = Autorizada.
 *
 * Confirmación definitiva (recomendada): exportar del back office de Izipay las
 * transacciones del periodo y correr scripts/match-izipay-charged.ts <csv>, que
 * cruza TODAS las autorizadas contra la BD.
 *
 * También lista las CANCELLED con "Revision manual" Y pago aprobado (code 00): desde el fix,
 * un pago aprobado que no se pudo emitir (p. ej. sin cupo) queda así.
 *
 * Usa el driver HTTP de Neon (443): corre igual desde la oficina (5432 bloqueado).
 *
 * Uso:
 *   node --env-file=.env.production scripts/find-refused-then-charged.mjs [desde=YYYY-MM-DD] [hasta=YYYY-MM-DD]
 *   (por defecto: últimos 60 días)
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
    const file = `${dir}find-refused-then-charged-${stamp}.txt`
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

const sql = neon(process.env.DATABASE_URL)

const arg = (name) =>
    process.argv.slice(2).find((a) => a.startsWith(`${name}=`))?.split("=")[1]

const until = arg("hasta") ? new Date(`${arg("hasta")}T23:59:59-05:00`) : new Date()
const since = arg("desde")
    ? new Date(`${arg("desde")}T00:00:00-05:00`)
    : new Date(until.getTime() - 60 * 24 * 60 * 60 * 1000)

const host = (() => {
    try {
        return new URL(process.env.DATABASE_URL).host
    } catch {
        return "(no parseable)"
    }
})()

// "Número de pedido" de Izipay = últimos 15 alfanuméricos del order.id.
const pedido = (id) => id.replace(/[^a-zA-Z0-9]/g, "").slice(-15).toLowerCase()
const limaTime = (d) =>
    new Date(d).toLocaleString("es-PE", { timeZone: "America/Lima", hour12: false })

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

console.log(`DB destino: ${host}`)
console.log(`Periodo: ${limaTime(since)} -> ${limaTime(until)} (hora Lima)\n`)

// providerResponse según la vía que canceló:
//   webhook/validate Web Core -> {source, data: {code, ...}}
//   redirect-result           -> {code, ...} (payload crudo)
//   embedded (kr-answer)      -> {source, data: {orderStatus, ...}}
// Las expiradas por cron no tocan providerResponse (quedan con "session" o null)
// y no entran: esas nunca recibieron respuesta de pago.
const rows = await sql`
  WITH c AS (
    SELECT o.id, o."userId", o."totalAmount", o."createdAt", o."updatedAt",
           o."paymentNeedsReview", o."providerTransactionId",
           o."providerResponse"->>'source'                          AS source,
           COALESCE(o."providerResponse"->'data'->>'code',
                    o."providerResponse"->>'code')                  AS code,
           o."providerResponse"->'data'->>'orderStatus'             AS kr_status,
           COALESCE(o."providerResponse"->'data'->>'messageUser',
                    o."providerResponse"->>'messageUser',
                    o."providerResponse"->'data'->>'message',
                    o."providerResponse"->>'message')               AS message
    FROM orders o
    WHERE o.provider = 'IZIPAY'
      AND o.status = 'CANCELLED'
      AND o."createdAt" BETWEEN ${since.toISOString()} AND ${until.toISOString()}
  )
  SELECT c.*, u.name AS user_name, u.email AS user_email,
         (SELECT string_agg(oi.quantity || 'x ' || COALESCE(tt.name, '?'), ' | ')
            FROM order_items oi LEFT JOIN ticket_types tt ON tt.id = oi."ticketTypeId"
           WHERE oi."orderId" = c.id)                                AS items,
         -- ¿Volvió a comprar lo mismo y SÍ recibió entrada? Si además se le
         -- cobró la orden cancelada, es COBRO DOBLE: reembolsar, no emitir.
         (SELECT string_agg(DISTINCT '#' || upper(right(o2.id, 8)), ' ')
            FROM orders o2
            JOIN order_items oi2 ON oi2."orderId" = o2.id
           WHERE o2."userId" = c."userId"
             AND o2.status = 'PAID'
             AND o2."createdAt" > c."createdAt"
             AND oi2."ticketTypeId" IN (SELECT oi3."ticketTypeId" FROM order_items oi3
                                         WHERE oi3."orderId" = c.id))  AS rebought
  FROM c
  JOIN users u ON u.id = c."userId"
  -- "Revision manual" a secas NO es cobro: la reconciliación también marca así
  -- carritos abandonados que no pudo confirmar. Solo cuenta con code 00 (lo
  -- que guarda el fix al no poder emitir un pago aprobado).
  WHERE (c."paymentNeedsReview" = true AND c.code = '00')
     OR (c.code IS NOT NULL AND c.code NOT IN ('00', '021'))
     OR c.kr_status IN ('UNPAID', 'CANCELLED', 'ABANDONED', 'ERROR')
  ORDER BY c."createdAt" DESC
`

const flagged = rows.filter((r) => r.paymentNeedsReview && r.code === "00")
const refused = rows.filter((r) => !(r.paymentNeedsReview && r.code === "00"))
// Primero las que NO volvieron a comprar: si se les cobró, están sin entrada
// (el caso de #5UL1AIVZ). Las que recompraron solo arriesgan cobro doble.
const refusedNoRebuy = refused.filter((r) => !r.rebought)
const refusedRebought = refused.filter((r) => r.rebought)

const print = (r) => {
    const code = r.id.slice(-8).toUpperCase()
    console.log("──────────────────────────────────────────")
    console.log(`  #${code}  ${r.user_name} <${r.user_email}>   S/${Number(r.totalAmount)}`)
    console.log(`  Creada: ${dbTime(r.createdAt)}   Cancelada: ${dbTime(r.updatedAt)}`)
    console.log(`  Ítems: ${r.items ?? "-"}`)
    console.log(`  Rechazo: code=${r.code ?? "-"} ${r.kr_status ?? ""} via=${r.source ?? "redirect"}  ${r.message ?? ""}`)
    console.log(`  >> Buscar en Izipay (Estado=Autorizada) Número de pedido: ${pedido(r.id)}`)
    if (r.rebought) {
        console.log(`  ⚠️  Volvió a comprar y tiene entrada en ${r.rebought}: si esta también se cobró es COBRO DOBLE -> reembolsar, NO emitir.`)
    }
}

console.log("══════════════════════════════════════════")
console.log(`🚨 Pago aprobado que no se pudo emitir (Revision manual + code 00): ${flagged.length}`)
console.log(`🔎 Canceladas por rechazo SIN recompra (revisar primero en Izipay): ${refusedNoRebuy.length}`)
console.log(`   Canceladas por rechazo que luego recompraron (riesgo de cobro doble): ${refusedRebought.length}`)
console.log("══════════════════════════════════════════")

if (flagged.length) {
    console.log("\n=== PAGO APROBADO SIN EMITIR (recuperar o reembolsar) ===")
    flagged.forEach(print)
}
if (refusedNoRebuy.length) {
    console.log("\n=== RECHAZADAS SIN RECOMPRA (es caso si el MISMO pedido figura Autorizada en Izipay) ===")
    refusedNoRebuy.forEach(print)
}
if (refusedRebought.length) {
    console.log("\n=== RECHAZADAS QUE RECOMPRARON (solo si el pedido figura Autorizada: cobro doble -> reembolsar) ===")
    refusedRebought.forEach(print)
}

console.log(`
Si un pedido figura Autorizada en Izipay y NO volvió a comprar, recuperar en el VPS:
  docker compose -f docker-compose.prod.yml exec worker ./node_modules/.bin/tsx \\
    scripts/fulfill-order-manual.ts <pedido> --recover-cancelled --ordernum=<pedido> --txid=<cod. autorización>
  (primero sin --confirm; piscina: si la fecha ya pasó o no hay cupo, reprogramar/reembolsar)`)
