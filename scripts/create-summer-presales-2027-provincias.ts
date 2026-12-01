/**
 * Crea las preventas 1 y 2 de verano 2027 en provincia ("CUPOS_x_Horario_2027_PROVINCIA.xlsx"):
 * Trujillo-Mansiche (02), Huanchaco (05), Videnita (06), Tingo María (07) y
 * Piscina Olímpica de Piura (08). 10 eventos ACADEMIA (layout PLANS) con UN plan:
 * 3 veces por semana (L-M-V o M-J-S, VERANO_2027_3X). Mismas pautas que Lima
 * (create-summer-presales-2027.ts): inicio fijo 04/01/2027, 2 meses, vence 28/02.
 *
 * Los eventos quedan SIN PUBLICAR y SIN ABIO (servilexEnabled=false). Enlazar ABIO con
 * configure-summer-presale-2027-abio.ts (--svc3x <código> --pool 01) y publicar con
 * set-summer-presale-2027-published.ts.
 *
 * Dry run por defecto; --apply escribe en una transacción y verifica.
 * Uso: npx tsx scripts/create-summer-presales-2027-provincias.ts [--apply]
 */
import fs from "node:fs"
import crypto from "node:crypto"
import path from "node:path"
import pg from "pg"
import { formatTime12h, getMembershipScheduleProfile, type HourSlot } from "../src/lib/membership-schedule"
import { listMembershipLimitedSlots, maxMembershipStudents } from "../src/lib/membership-slot-capacity"
import { SUMMER_2027_3X_SCHEDULE_KEY } from "../src/lib/membership-config"

const apply = process.argv.includes("--apply")
const env = fs.readFileSync(path.resolve(".env.production"), "utf8")
const connectionString = env.match(/^DATABASE_URL="?([^"\r\n]+)"?/m)?.[1]
if (!connectionString) throw new Error("DATABASE_URL missing")
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15000 })

const TEMPLATE_SLUG = "preventa-verano-2027-academia-fdnda"
const END_DATE = "2027-02-28 12:00:00"
const MEMBERSHIP_START_FIXED = "2027-01-04" // igual que Lima (confirmado por el usuario 2026-12-01)

interface Sede {
    code: string
    name: string
    titleName: string
    slugName: string
    venue: string
    location: string
    prices: [number, number] // [preventa 1, preventa 2]
    starts: [string, string]
    capacity: number // alumnos del plan: 50 L-M-V + M-J-S limitado por el sábado
}
const SEDES: Sede[] = [
    { code: "02", name: "Trujillo (Mansiche)", titleName: "TRUJILLO (MANSICHE)", slugName: "trujillo-mansiche", venue: "Trujillo - Mansiche", location: "Trujillo, Perú", prices: [680, 720], starts: ["2026-11-26", "2026-12-03"], capacity: 78 },
    { code: "05", name: "Huanchaco", titleName: "HUANCHACO", slugName: "huanchaco", venue: "Huanchaco", location: "Huanchaco, Trujillo, Perú", prices: [300, 320], starts: ["2026-11-26", "2026-12-03"], capacity: 93 },
    { code: "06", name: "Videnita (Piura)", titleName: "VIDENITA PIURA", slugName: "videnita-piura", venue: "Videnita - Piura", location: "Piura, Perú", prices: [460, 480], starts: ["2026-11-26", "2026-12-03"], capacity: 81 },
    { code: "07", name: "Tingo María", titleName: "TINGO MARÍA", slugName: "tingo-maria", venue: "Tingo María", location: "Piscina Olímpica UNAS, Tingo María", prices: [300, 320], starts: ["2026-11-30", "2026-12-09"], capacity: 90 },
    { code: "08", name: "Piscina Olímpica de Piura", titleName: "PISCINA OLÍMPICA PIURA", slugName: "piura-olimpica", venue: "Piscina Olímpica - Piura", location: "Manuel Dieguez 114, Piura", prices: [480, 520], starts: ["2026-11-26", "2026-12-03"], capacity: 81 },
]

const money = (n: number) => `S/ ${n}`

/** "de 6:00 a. m. a 8:00 a. m. y de 6:00 p. m. a 9:00 p. m." a partir de franjas contiguas. */
function describeRanges(hours: HourSlot[]): string {
    const sorted = [...hours].sort((a, b) => a.start.localeCompare(b.start))
    const ranges: Array<{ start: string; end: string }> = []
    for (const h of sorted) {
        const last = ranges[ranges.length - 1]
        if (last && last.end === h.start) last.end = h.end
        else ranges.push({ start: h.start, end: h.end })
    }
    const fmt = (t: string) => formatTime12h(t).replace("a.m.", "a. m.").replace("p.m.", "p. m.")
    const parts = ranges.map(r => `de ${fmt(r.start)} a ${fmt(r.end)}`)
    return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} y ${parts[parts.length - 1]}` : parts[0]
}

function buildPresale(sede: Sede, index: number) {
    const n = index + 1
    const price = sede.prices[index]
    const profile = getMembershipScheduleProfile(sede.code, SUMMER_2027_3X_SCHEDULE_KEY)
    if (!profile) throw new Error(`Sin perfil de verano 2027 para la sede ${sede.code}`)
    const capacity = maxMembershipStudents(listMembershipLimitedSlots(profile))
    if (capacity !== sede.capacity) throw new Error(`Capacidad inesperada en ${sede.code}: ${capacity} (esperado ${sede.capacity})`)

    const LABELS: Record<string, string> = {
        ADULTOS: "🧑 <strong>Adultos de 18 años a más:</strong>",
        NINOS: "👧 <strong>Niños de 6 a 17 años:</strong>",
        GENERAL: "🏊 <strong>Niños y adultos de 6 a 64 años:</strong>",
    }
    // Niños primero (como Lima), luego adultos; GENERAL va solo.
    const order = ["NINOS", "ADULTOS", "GENERAL"]
    const categoryLines = [...profile.categories].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)).map(category => {
        const weekday = category.frequencies.find(f => f.id === "LMV")!.dayGroups[0].hours
        const saturday = category.frequencies.find(f => f.id === "MJS")!.dayGroups.find(g => g.id === "saturday")
        if (!saturday) throw new Error(`M-J-S sin grupo de sábado en ${sede.code}`)
        const ranges = describeRanges(weekday)
        return `<p>${LABELS[category.id]} turnos de una hora ${ranges.endsWith(".") ? ranges : `${ranges}.`} En martes, jueves y sábado eliges una hora para martes y jueves y otra para el sábado (sábados ${describeRanges(saturday.hours)}).</p>`
    })

    const title = `PREVENTA ${n} VERANO 2027 - ${sede.titleName}`
    const slug = `preventa-${n}-verano-2027-${sede.slugName}`
    const description = [
        `<p>Preventa ${n} de verano 2027 en <strong>${sede.name}</strong>.</p>`,
        `<p>¡Haz de este verano una temporada de movimiento, aprendizaje y natación! Disfruta de una rutina de entrenamiento durante <strong>enero y febrero de 2027</strong>, con un <strong>pago único</strong>:</p>`,
        `<ul>`,
        `<li><p><strong>3 veces por semana (${money(price)}):</strong> lunes, miércoles y viernes o martes, jueves y sábado.</p></li>`,
        `<li><p><strong>Duración:</strong> una hora por clase.</p></li>`,
        `<li><p><strong>Vigencia:</strong> enero y febrero de 2027.</p></li>`,
        `<li><p><strong>Horario fijo:</strong> elige un turno disponible y mantenlo durante ambos meses. En martes, jueves y sábado eliges una hora para martes y jueves y otra para el sábado.</p></li>`,
        `<li><p><strong>Cupos limitados:</strong> cada horario tiene una capacidad definida.</p></li>`,
        `</ul>`,
        ...categoryLines,
        `<p>📌 <strong>Condiciones de la preventa</strong></p>`,
        `<p>La inscripción es <strong>personal e intransferible</strong> y corresponde exclusivamente al alumno registrado. La compra incluye únicamente el plan y la frecuencia elegidos, dentro de la categoría y el horario seleccionados, sujetos a disponibilidad.</p>`,
    ].join("")

    const plan = {
        name: "VERANO 2027 · 3 VECES POR SEMANA",
        description: "Enero y febrero · Lun-Mié-Vie o Mar-Jue-Sáb · Una hora por clase",
        price, capacity, monthlyClassLimit: 12, key: SUMMER_2027_3X_SCHEDULE_KEY, sortOrder: 0,
        benefits: [
            { text: `Pago único de ${money(price)} por enero y febrero de 2027` },
            { text: "3 veces por semana: lunes, miércoles y viernes o martes, jueves y sábado" },
            { text: "Vigencia: enero y febrero de 2027" },
            { text: "Elige una hora fija para ambos meses, según categoría y cupos" },
        ],
    }
    return { sede, n, title, slug, description, startDate: `${sede.starts[index]} 12:00:00`, plan }
}

async function main() {
    let inTransaction = false
    try {
        const presales = SEDES.flatMap(sede => [0, 1].map(i => buildPresale(sede, i)))
        await client.connect()
        await client.query(apply ? "BEGIN ISOLATION LEVEL SERIALIZABLE" : "BEGIN READ ONLY")
        inTransaction = true

        const template = (await client.query(`SELECT * FROM events WHERE slug=$1`, [TEMPLATE_SLUG])).rows[0]
        if (!template || template.category !== "ACADEMIA" || template.ticketLayout !== "PLANS") throw new Error("No se encontró la primera preventa de CDM como plantilla")
        const existing = (await client.query(`SELECT slug FROM events WHERE slug = ANY($1)`, [presales.map(p => p.slug)])).rows
        if (existing.length) throw new Error(`Ya existen: ${existing.map(r => r.slug).join(", ")} (no se sobrescribe nada)`)

        console.log(`${apply ? "APPLY" : "DRY RUN"}: ${presales.length} eventos (1 plan 3x c/u); plantilla ${TEMPLATE_SLUG}; inicio clases ${MEMBERSHIP_START_FIXED}`)
        console.table(presales.map(p => ({ slug: p.slug, sede: p.sede.code, ventaDesde: p.startDate.slice(0, 10), precio: p.plan.price, alumnos: p.plan.capacity })))
        for (const sede of SEDES) {
            const profile = getMembershipScheduleProfile(sede.code, SUMMER_2027_3X_SCHEDULE_KEY)!
            console.log(`\nCupos por franja ${sede.name} (cada frecuencia los suyos, por preventa):`)
            console.table(listMembershipLimitedSlots(profile).map(s => ({ categoria: s.categoryLabel, frecuencia: s.frequency, grupo: s.groupId, horario: `${s.start}-${s.end}`, cupos: s.capacity })))
        }
        console.log("\nDescripción (ejemplo Mansiche P1):\n" + presales[0].description.replace(/<\/p>|<\/li>/g, "\n").replace(/<[^>]+>/g, ""))

        if (!apply) {
            await client.query("ROLLBACK")
            inTransaction = false
            console.log("\nDRY RUN: no se escribió nada. Repite con --apply para crear.")
            return
        }

        fs.mkdirSync(path.resolve("tmp"), { recursive: true })
        const created: Array<{ eventId: string; slug: string; planId: string }> = []
        for (const p of presales) {
            const eventId = crypto.randomUUID()
            await client.query(`INSERT INTO events
              (id,slug,title,description,location,venue,"bannerUrl","startDate","endDate",mode,"isPublished",discipline,
               "updatedAt","createdBy",category,"advanceAmount",visibility,"accessToken","servilexSucursalCode",
               "academiaWeeklyFrequency","ticketLayout","membershipStartFixed","membershipBlackoutExceptions")
              VALUES ($1,$2,$3,$4,$5,$6,NULL,$7::timestamp,$8::timestamp,'RANGE',false,$9,
               NOW(),$10,'ACADEMIA',0,'PUBLIC',NULL,$11,NULL,'PLANS',$12::date,ARRAY[]::text[])`,
              [eventId, p.slug, p.title, p.description, p.sede.location, p.sede.venue,
               p.startDate, END_DATE, template.discipline, template.createdBy, p.sede.code, MEMBERSHIP_START_FIXED])
            const planId = crypto.randomUUID()
            await client.query(`INSERT INTO ticket_types
              (id,"eventId",name,description,price,capacity,"monthlyClassLimit","membershipDurationMonths",
               "membershipScheduleKey",benefits,"isActive","sortOrder","servilexEnabled","updatedAt")
              VALUES ($1,$2,$3,$4,$5,$6,$7,2,$8,$9::jsonb,true,$10,false,NOW())`,
              [planId, eventId, p.plan.name, p.plan.description, p.plan.price, p.plan.capacity, p.plan.monthlyClassLimit, p.plan.key, JSON.stringify(p.plan.benefits), p.plan.sortOrder])
            created.push({ eventId, slug: p.slug, planId })
        }

        // Verificación post-escritura contra lo planeado.
        for (const p of presales) {
            const row = (await client.query(`SELECT e.*, e."startDate"::text AS s, e."endDate"::text AS en, e."membershipStartFixed"::text AS f FROM events e WHERE slug=$1`, [p.slug])).rows[0]
            const plans = (await client.query(`SELECT * FROM ticket_types WHERE "eventId"=$1 ORDER BY "sortOrder"`, [row.id])).rows
            const ok = row && !row.isPublished && row.servilexSucursalCode === p.sede.code && row.ticketLayout === "PLANS" && row.category === "ACADEMIA" &&
                row.s === p.startDate && row.en === END_DATE && row.f === MEMBERSHIP_START_FIXED && plans.length === 1 &&
                Number(plans[0].price) === p.plan.price && plans[0].capacity === p.plan.capacity &&
                plans[0].membershipScheduleKey === p.plan.key && plans[0].membershipDurationMonths === 2 &&
                plans[0].monthlyClassLimit === p.plan.monthlyClassLimit && plans[0].sold === 0 && !plans[0].servilexEnabled
            if (!ok) throw new Error(`Verificación falló para ${p.slug}`)
        }
        await client.query("COMMIT")
        inTransaction = false
        const log = path.resolve(`tmp/summer-presales-2027-provincias-created-${Date.now()}.json`)
        fs.writeFileSync(log, JSON.stringify(created, null, 2), { flag: "wx" })
        console.log(`\nOK: ${created.length} eventos creados y verificados (sin publicar, sin ABIO). Registro: ${log}`)
    } catch (error) {
        if (inTransaction) await client.query("ROLLBACK").catch(() => {})
        console.error(error instanceof Error ? error.message : "Creación fallida")
        process.exitCode = 1
    } finally { await client.end() }
}
void main()
