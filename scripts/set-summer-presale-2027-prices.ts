/**
 * Cambia los precios (3x / 2x) de una preventa de verano 2027 ya creada:
 * ticket_types.price, el texto "Pago único de S/ N" de los beneficios y los
 * "(S/ N)" de la descripción del evento. Solo si la preventa no tiene órdenes.
 * Tras --apply limpia la caché Redis del evento (mismas claves que
 * set-summer-presale-2027-published.ts).
 *
 * Dry run por defecto.
 * Uso: npx tsx scripts/set-summer-presale-2027-prices.ts --slug preventa-2-verano-2027-vmt --price3x 450 --price2x 390 [--apply]
 */
import fs from "node:fs"
import path from "node:path"
import pg from "pg"
import { Redis } from "@upstash/redis"
import { SUMMER_2027_2X_SCHEDULE_KEY, SUMMER_2027_3X_SCHEDULE_KEY } from "../src/lib/membership-config"

const args = process.argv.slice(2)
const apply = args.includes("--apply")
const valueOf = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined }
const slug = valueOf("--slug")
const price3 = Number(valueOf("--price3x"))
const price2 = Number(valueOf("--price2x"))
if (!slug?.match(/^preventa-[123]-verano-2027-/) || !(price3 > 0) || !(price2 > 0)) {
    console.error("Uso: --slug preventa-N-verano-2027-<sede> --price3x N --price2x N [--apply]")
    process.exit(1)
}

const env = fs.readFileSync(path.resolve(".env.production"), "utf8")
const envValue = (key: string) => env.match(new RegExp(`^${key}="?([^"\r\n]+)"?`, "m"))?.[1]
const connectionString = envValue("DATABASE_URL")
if (!connectionString) throw new Error("DATABASE_URL missing")
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15000 })

const money = (n: number) => `S/ ${n}`
const replaceOnce = (text: string, from: string, to: string, what: string) => {
    const count = text.split(from).length - 1
    if (count !== 1) throw new Error(`${what}: se esperaba 1 vez "${from}", hay ${count}`)
    return text.replace(from, to)
}

async function invalidateCache(event: { id: string; slug: string }) {
    const url = envValue("UPSTASH_REDIS_REST_URL")
    const token = envValue("UPSTASH_REDIS_REST_TOKEN")
    if (!url || !token) {
        console.warn("Aviso: sin credenciales Upstash; la caché se limpiará sola (o guarda el evento en el admin).")
        return
    }
    const redis = new Redis({ url, token })
    const listKeys = (await redis.smembers("cache:ns:events:list")) as string[]
    const keys = [
        `event:${event.id}`, `ticket-types:${event.id}`, `event:stats:${event.id}`, `event:slug:${event.slug}`,
        "events:published", ...listKeys, "cache:ns:events:list",
    ]
    await redis.del(...keys)
    console.log(`Caché limpiada (${keys.length} claves).`)
}

async function main() {
    await client.connect()
    await client.query(apply ? "BEGIN ISOLATION LEVEL SERIALIZABLE" : "BEGIN READ ONLY")
    try {
        const lock = apply ? "FOR UPDATE" : ""
        const event = (await client.query(`SELECT id,slug,title,description,"isPublished" FROM events WHERE slug=$1 ${lock}`, [slug])).rows[0]
        if (!event) throw new Error(`No existe ${slug}`)
        const plans = (await client.query(`SELECT * FROM ticket_types WHERE "eventId"=$1 ORDER BY "sortOrder" ${lock}`, [event.id])).rows
        if (plans.length !== 2 || plans[0].membershipScheduleKey !== SUMMER_2027_3X_SCHEDULE_KEY || plans[1].membershipScheduleKey !== SUMMER_2027_2X_SCHEDULE_KEY) {
            throw new Error(`${slug}: planes inesperados`)
        }
        const orders = (await client.query(`SELECT count(*)::int n FROM order_items WHERE "ticketTypeId" = ANY($1)`, [plans.map(t => t.id)])).rows[0].n
        if (orders || plans.some(t => t.sold)) throw new Error(`${slug} ya tiene órdenes/ventas (${orders}); no se toca`)

        const targets = [price3, price2]
        const updates = plans.map((plan, i) => {
            const oldPrice = Number(plan.price)
            const benefits = (plan.benefits as Array<{ text: string }>).map(b => ({ ...b }))
            const idx = benefits.findIndex(b => b.text.startsWith(`Pago único de ${money(oldPrice)} `))
            if (idx < 0) throw new Error(`${plan.name}: no encuentro el beneficio "Pago único de ${money(oldPrice)}"`)
            benefits[idx].text = benefits[idx].text.replace(money(oldPrice), money(targets[i]))
            return { plan, oldPrice, newPrice: targets[i], benefits }
        })
        let description: string = event.description
        for (const u of updates) description = replaceOnce(description, `(${money(u.oldPrice)})`, `(${money(u.newPrice)})`, "descripción")

        console.log(`${apply ? "APPLY" : "DRY RUN"}: ${event.title} (${event.isPublished ? "publicado" : "sin publicar"})`)
        console.table(updates.map(u => ({ plan: u.plan.name, precio: `${u.oldPrice} -> ${u.newPrice}`, beneficio: u.benefits.find(b => b.text.startsWith("Pago único"))!.text })))

        if (!apply) {
            await client.query("ROLLBACK")
            console.log("DRY RUN: no se escribió nada. Repite con --apply.")
            return
        }
        for (const u of updates) {
            await client.query(`UPDATE ticket_types SET price=$2,benefits=$3::jsonb,"updatedAt"=NOW() WHERE id=$1`, [u.plan.id, u.newPrice, JSON.stringify(u.benefits)])
        }
        await client.query(`UPDATE events SET description=$2,"updatedAt"=NOW() WHERE id=$1`, [event.id, description])
        const check = (await client.query(`SELECT price FROM ticket_types WHERE "eventId"=$1 ORDER BY "sortOrder"`, [event.id])).rows.map(r => Number(r.price))
        if (check[0] !== price3 || check[1] !== price2) throw new Error(`Verificación falló: ${check.join("/")}`)
        await client.query("COMMIT")
        console.log(`OK: ${slug} ahora ${price3}/${price2}.`)
        await invalidateCache(event)
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {})
        throw error
    }
}

main().catch(error => { console.error(error); process.exitCode = 1 }).finally(() => client.end())
