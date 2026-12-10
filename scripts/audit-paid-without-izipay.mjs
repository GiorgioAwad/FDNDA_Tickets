/**
 * SOLO LECTURA. Auditoría inversa a match-izipay-charged.ts: órdenes que en
 * NUESTRA BD están PAID por Izipay pero cuyo nº de pedido NO figura como
 * cobrado (ABONADA / DEPOSITADA / AUTORIZADA) en el reporte de Izipay.
 *
 * Motivo: hasta el fix de 2026-12-10, el webhook Web Core y redirect-result
 * solo verificaban la firma "si venía"; un POST sin firma con code "00"
 * emitía entradas sin cobro. Una orden PAID sin transacción cobrada en Izipay
 * es sospechosa (o fue recuperada a mano / cortesía mal etiquetada).
 *
 * Uso (desde la PC, driver HTTP de Neon; el 5432 sale bloqueado en la oficina):
 *   node --env-file=.env.production scripts/audit-paid-without-izipay.mjs <reporte.csv> desde=YYYY-MM-DD [hasta=YYYY-MM-DD]
 *
 * El CSV es el export de transacciones del back office de Izipay (mismo formato
 * que usa match-izipay-charged.ts: col1=pedido, col2=monto, col3=estado).
 * Debe cubrir TODO el periodo desde/hasta (mejor con un día de margen a cada
 * lado), si no, las órdenes fuera del CSV salen como falsos positivos.
 */
import fs from "node:fs"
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
    const file = `${dir}audit-paid-without-izipay-${stamp}.txt`
    try {
        __mkdirOut(dir, { recursive: true })
        __writeOut(file, __outLines.join("\n") + "\n", "utf8")
        __origLog(`\n📄 Salida completa guardada en: ${file}`)
    } catch (e) {
        console.error("No se pudo guardar la salida:", e)
    }
})

const PAID_STATES = new Set(["ABONADA", "DEPOSITADA", "AUTORIZADA"])

const args = process.argv.slice(2)
const csvPath = args.find((a) => !a.includes("="))
const arg = (name) => args.find((a) => a.startsWith(`${name}=`))?.split("=")[1]

if (!csvPath || !arg("desde")) {
    console.error("Uso: node --env-file=.env.production scripts/audit-paid-without-izipay.mjs <reporte.csv> desde=YYYY-MM-DD [hasta=YYYY-MM-DD]")
    process.exit(1)
}
if (!process.env.DATABASE_URL) {
    console.error("Falta DATABASE_URL (usa --env-file=.env.production)")
    process.exit(1)
}

const since = new Date(`${arg("desde")}T00:00:00-05:00`)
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

// --- CSV de Izipay: pedidos cobrados -> montos
const charged = new Map()
let csvRows = 0
const lines = fs.readFileSync(csvPath, "utf8").split(/\r?\n/).filter((l) => l.trim())
for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",")
    const orderNumber = (cols[1] ?? "").trim().toLowerCase()
    const monto = Number((cols[2] ?? "").trim())
    const estado = (cols[3] ?? "").trim().toUpperCase()
    if (!orderNumber) continue
    csvRows++
    if (!PAID_STATES.has(estado)) continue
    charged.set(orderNumber, (charged.get(orderNumber) ?? 0) + (Number.isFinite(monto) ? monto : 0))
}

const host = (() => {
    try {
        return new URL(process.env.DATABASE_URL).host
    } catch {
        return "(no parseable)"
    }
})()

console.log(`DB destino: ${host}`)
console.log(`Periodo BD: ${limaTime(since)} -> ${limaTime(until)} (hora Lima)`)
console.log(`CSV: ${csvRows} filas, ${charged.size} pedidos cobrados\n`)

const sql = neon(process.env.DATABASE_URL)
const orders = await sql`
  SELECT o.id, o."totalAmount", o."paidAt", o."createdAt", o."providerOrderNumber",
         o."providerTransactionId", o."providerResponse"->>'source' AS source,
         u.name AS user_name, u.email AS user_email,
         (SELECT count(*) FROM tickets t WHERE t."orderId" = o.id)        AS tickets,
         (SELECT string_agg(oi.quantity || 'x ' || COALESCE(tt.name, '?'), ' | ')
            FROM order_items oi LEFT JOIN ticket_types tt ON tt.id = oi."ticketTypeId"
           WHERE oi."orderId" = o.id)                                     AS items
  FROM orders o
  JOIN users u ON u.id = o."userId"
  WHERE o.provider = 'IZIPAY'
    AND o.status = 'PAID'
    AND o."totalAmount" > 0
    AND COALESCE(o."paidAt", o."createdAt") BETWEEN ${since.toISOString()} AND ${until.toISOString()}
  ORDER BY COALESCE(o."paidAt", o."createdAt") DESC
`

const missing = []
const amountMismatch = []
for (const o of orders) {
    const keys = [pedido(o.id), o.providerOrderNumber?.toLowerCase()].filter(Boolean)
    const key = keys.find((k) => charged.has(k))
    if (!key) {
        missing.push(o)
        continue
    }
    const total = Number(o.totalAmount)
    if (Math.abs(charged.get(key) - total) > 0.01) amountMismatch.push({ o, csv: charged.get(key) })
}

console.log("══════════════════════════════════════════")
console.log(`Órdenes PAID Izipay en BD (monto > 0): ${orders.length}`)
console.log(`✅ Con cobro en Izipay: ${orders.length - missing.length}`)
console.log(`🚨 PAID SIN cobro en el CSV de Izipay: ${missing.length}`)
console.log(`⚠️  Monto BD != monto cobrado: ${amountMismatch.length}`)
console.log("══════════════════════════════════════════")

for (const o of missing) {
    console.log("──────────────────────────────────────────")
    console.log(`  #${o.id.slice(-8).toUpperCase()}  ${o.user_name} <${o.user_email}>   S/${Number(o.totalAmount)}  tickets=${o.tickets}`)
    console.log(`  Pagada: ${dbTime(o.paidAt ?? o.createdAt)}   vía=${o.source ?? "-"}   tx=${o.providerTransactionId ?? "-"}`)
    console.log(`  Ítems: ${o.items ?? "-"}`)
    console.log(`  Pedido Izipay: ${pedido(o.id)}${o.providerOrderNumber ? ` / ${o.providerOrderNumber}` : ""}`)
}

if (amountMismatch.length) {
    console.log("\n=== MONTO DISTINTO (revisar descuentos / pagos parciales) ===")
    for (const { o, csv } of amountMismatch) {
        console.log(`  #${o.id.slice(-8).toUpperCase()}  BD S/${Number(o.totalAmount)}  Izipay S/${csv}  ${o.user_email}`)
    }
}

console.log(`
Antes de concluir fraude, descartar: recuperaciones manuales (fulfill-order-manual),
órdenes cobradas fuera del rango del CSV, y pagos con otro nº de pedido.`)
