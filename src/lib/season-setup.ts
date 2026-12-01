/**
 * Asistente de temporadas/preventas (/admin/temporadas): enlace ABIO y chequeo
 * "listo para publicar". Reemplaza a los scripts
 *   configure-summer-presale-2027-abio.ts  (enlace ABIO por franja)
 *   set-summer-presale-2027-published.ts   (publicar con verificación)
 *   set-summer-presale-2027-prices.ts      (precios + textos)
 * sin códigos fijos: el código ABIO de cada franja se busca en el catálogo
 * sincronizado (abio_catalog_schedules) por días y hora.
 */
import { Prisma } from "@prisma/client"

import { prisma } from "@/lib/prisma"
import { getMembershipScheduleProfile, type MembershipScheduleProfile } from "@/lib/membership-schedule"
import { getTodayDateString } from "@/lib/qr"
import { matchAbioScheduleCode } from "@/lib/abio-schedule-match"
import { replacePriceInText } from "@/lib/price-text"

const CODIGO_EMP = "001"
/** NATACION en el catálogo ABIO. */
export const DEFAULT_ABIO_DISCIPLINE = "00"

const DAY_SHORT = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"]

export interface AbioLinkRow {
    key: string
    category: string
    frequency: string
    days: string
    start: string
    end: string
    capacity: number
    code: string | null
}

export interface AbioLinkPlanType {
    ticketTypeId: string
    name: string
    profileKey: string
    serviceCode: string
    serviceDescription: string | null
    rows: AbioLinkRow[]
}

export interface AbioLinkPlan {
    eventId: string
    sucursalCode: string
    pool: string | null
    discipline: string
    serviceStartDate: string
    types: AbioLinkPlanType[]
    errors: string[]
}

/** Días del patrón ABIO de una frecuencia: la unión de todos sus grupos (M-J-S = Mar, Jue y Sáb). */
function frequencyWeekdays(frequency: MembershipScheduleProfile["categories"][number]["frequencies"][number]): number[] {
    return [...new Set(frequency.dayGroups.flatMap((g) => g.weekdays))].sort()
}

export async function planAbioMembershipLink(input: {
    eventId: string
    services: Record<string, string>
    pool?: string | null
    serviceStartDate?: string | null
    discipline?: string
}): Promise<AbioLinkPlan> {
    const errors: string[] = []
    const discipline = input.discipline ?? DEFAULT_ABIO_DISCIPLINE
    const event = await prisma.event.findUnique({
        where: { id: input.eventId },
        select: {
            id: true,
            category: true,
            servilexSucursalCode: true,
            startDate: true,
            membershipStartFixed: true,
            ticketTypes: {
                orderBy: { sortOrder: "asc" },
                select: { id: true, name: true, membershipScheduleKey: true, membershipSlotCapacities: true, _count: { select: { orderItems: true } } },
            },
        },
    })
    if (!event) throw new Error("No se encontró el evento.")
    const sucursalCode = event.servilexSucursalCode

    // Piscina: la que ya usa la sede en sus planes de academia con boleta.
    const pools = await prisma.ticketType.findMany({
        where: {
            servilexEnabled: true,
            servilexDisciplineCode: discipline,
            servilexPoolCode: { not: null },
            event: { servilexSucursalCode: sucursalCode, category: "ACADEMIA" },
        },
        distinct: ["servilexPoolCode"],
        select: { servilexPoolCode: true },
    })
    const knownPools = pools.map((p) => p.servilexPoolCode!).filter(Boolean)
    let pool: string | null = input.pool?.trim() || null
    if (!pool) {
        if (knownPools.length === 1) pool = knownPools[0]
        else if (knownPools.length > 1) errors.push(`La sede ${sucursalCode} usa varias piscinas ABIO (${knownPools.join(", ")}). Indica cuál corresponde.`)
        else errors.push(`La sede ${sucursalCode} todavía no tiene piscina ABIO conocida. Indica el código de piscina (pregúntalo a ABIO; suele ser 01).`)
    } else if (!/^\d{2}$/.test(pool)) {
        errors.push("El código de piscina debe tener 2 dígitos (ej. 01).")
    }

    const startSource = event.membershipStartFixed ?? event.startDate
    const defaultServiceDate = `${startSource.toISOString().slice(0, 7)}-01`
    const serviceStartDate = input.serviceStartDate?.trim() || defaultServiceDate
    if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceStartDate)) errors.push("La fecha de inicio del servicio ABIO debe ser AAAA-MM-DD.")

    const types: AbioLinkPlanType[] = []
    for (const type of event.ticketTypes) {
        const profile = getMembershipScheduleProfile(sucursalCode, type.membershipScheduleKey)
        if (!profile) continue
        const serviceCode = input.services[type.id]?.trim().toUpperCase() ?? ""
        if (!serviceCode) {
            errors.push(`Falta el código de servicio ABIO de "${type.name}".`)
            continue
        }
        if (type._count.orderItems > 0) {
            errors.push(`"${type.name}" ya tiene compras. El enlace ABIO no se cambia con ventas hechas: pide ayuda a soporte técnico.`)
            continue
        }
        const service = await prisma.abioCatalogService.findUnique({
            where: { codigoEmp_sucursalCodigo_servicioCodigo: { codigoEmp: CODIGO_EMP, sucursalCodigo: sucursalCode, servicioCodigo: serviceCode } },
            select: { servicioDescripcion: true, isActive: true },
        })
        if (!service || !service.isActive) {
            errors.push(`El servicio ${serviceCode} no existe o no está activo en ABIO para la sede ${sucursalCode}. Revisa el código con ABIO (Diagnóstico ABIO → catálogo).`)
        }

        const rows: AbioLinkRow[] = []
        for (const category of profile.categories) {
            for (const frequency of category.frequencies) {
                const weekdays = frequencyWeekdays(frequency)
                const first = frequency.dayGroups[0]
                for (const hour of first?.hours ?? []) {
                    rows.push({
                        key: `${category.id}:${frequency.id}:${hour.start}-${hour.end}`,
                        category: category.label,
                        frequency: frequency.id,
                        days: weekdays.map((d) => DAY_SHORT[d]).join("-"),
                        start: hour.start,
                        end: hour.end,
                        capacity: hour.capacity ?? 0,
                        code: null,
                    })
                }
            }
        }
        // Una consulta por tipo: todos los horarios NATACION con esas horas.
        const candidates = await prisma.abioCatalogSchedule.findMany({
            where: {
                codigoEmp: CODIGO_EMP,
                disciplinaCodigo: discipline,
                isActive: true,
                horaInicio: { in: [...new Set(rows.map((r) => r.start))] },
            },
            orderBy: { horarioCodigo: "asc" },
        })
        for (const row of rows) {
            const frequency = profile.categories.flatMap((c) => c.frequencies).find((f) => f.id === row.frequency)!
            const wanted = new Set(frequencyWeekdays(frequency))
            row.code = matchAbioScheduleCode(candidates, { start: row.start, end: row.end, weekdays: [...wanted] })
            if (!row.code) {
                errors.push(`"${type.name}": ABIO no tiene un horario de natación ${row.days} ${row.start}-${row.end}. Pide a ABIO que lo cree y sincroniza el catálogo.`)
            }
        }
        types.push({
            ticketTypeId: type.id,
            name: type.name,
            profileKey: profile.key,
            serviceCode,
            serviceDescription: service?.servicioDescripcion ?? null,
            rows,
        })
    }
    if (types.length === 0 && errors.length === 0) {
        errors.push("Este evento no tiene tipos de entrada con plan de horario. El enlace ABIO por franja solo aplica a membresías con horario.")
    }
    return { eventId: event.id, sucursalCode, pool, discipline, serviceStartDate, types, errors }
}

export async function applyAbioMembershipLink(plan: AbioLinkPlan, source: string): Promise<void> {
    if (plan.errors.length > 0 || !plan.pool) throw new Error(plan.errors.join(" ") || "Falta la piscina ABIO.")
    await prisma.$transaction(async (tx) => {
        for (const type of plan.types) {
            const current = await tx.ticketType.findUniqueOrThrow({ where: { id: type.ticketTypeId }, select: { servilexExtraConfig: true } })
            const extra = current.servilexExtraConfig && typeof current.servilexExtraConfig === "object" && !Array.isArray(current.servilexExtraConfig)
                ? (current.servilexExtraConfig as Record<string, unknown>)
                : {}
            const codes = Object.fromEntries(type.rows.map((r) => [r.key, r.code!]))
            await tx.ticketType.update({
                where: { id: type.ticketTypeId },
                data: {
                    servilexEnabled: true,
                    servilexIndicator: "AC",
                    servilexSucursalCode: plan.sucursalCode,
                    servilexServiceCode: type.serviceCode,
                    servilexDisciplineCode: plan.discipline,
                    servilexPoolCode: plan.pool,
                    servilexScheduleCode: null,
                    servilexBindingId: null,
                    servilexExtraConfig: {
                        ...extra,
                        membershipSchedules: { profileKey: type.profileKey, serviceStartDate: plan.serviceStartDate, codes },
                    } as Prisma.InputJsonValue,
                },
            })
            await tx.abioCatalogBinding.createMany({
                data: type.rows.map((row) => ({
                    codigoEmp: CODIGO_EMP,
                    sucursalCodigo: plan.sucursalCode,
                    servicioCodigo: type.serviceCode,
                    disciplinaCodigo: plan.discipline,
                    piscinaCodigo: plan.pool!,
                    horarioCodigo: row.code!,
                    numeroCupos: row.capacity,
                    isActive: true,
                    source,
                    rawPayload: row as unknown as Prisma.InputJsonValue,
                })),
                skipDuplicates: true,
            })
        }
    })
}

// ── Listo para publicar ───────────────────────────────────────────────────────

export interface ReadinessItem {
    ok: boolean
    /** true = no impide publicar, solo avisa. */
    warning?: boolean
    label: string
    detail?: string
}

export async function getSeasonReadiness(eventId: string): Promise<{ items: ReadinessItem[]; ready: boolean; withoutAbio: boolean }> {
    const event = await prisma.event.findUnique({
        where: { id: eventId },
        select: {
            title: true,
            bannerUrl: true,
            endDate: true,
            servilexSucursalCode: true,
            membershipStartFixed: true,
            ticketTypes: {
                orderBy: { sortOrder: "asc" },
                select: {
                    name: true,
                    price: true,
                    isActive: true,
                    membershipScheduleKey: true,
                    servilexEnabled: true,
                    servilexServiceCode: true,
                    servilexPoolCode: true,
                    servilexExtraConfig: true,
                },
            },
        },
    })
    if (!event) throw new Error("No se encontró el evento.")
    const items: ReadinessItem[] = []
    const today = getTodayDateString()
    const endKey = event.endDate.toISOString().slice(0, 10)
    items.push({
        ok: endKey >= today,
        label: "Fechas de venta vigentes",
        detail: endKey >= today ? `Se vende hasta el ${endKey}.` : `La venta terminó el ${endKey}. Cambia la fecha de fin en el evento.`,
    })
    items.push({
        ok: Boolean(event.bannerUrl),
        warning: !event.bannerUrl,
        label: "Banner",
        detail: event.bannerUrl ? "Tiene banner." : "Sin banner: la tarjeta del evento se verá vacía. Súbelo en el editor del evento.",
    })
    const active = event.ticketTypes.filter((t) => t.isActive)
    items.push({
        ok: active.length > 0,
        label: "Tipos de entrada activos",
        detail: active.length ? active.map((t) => `${t.name} (S/ ${Number(t.price)})`).join(" · ") : "No hay ningún tipo de entrada activo.",
    })
    let withoutAbio = false
    for (const type of active) {
        if (Number(type.price) <= 0) {
            items.push({ ok: false, label: `Precio de "${type.name}"`, detail: "El precio es 0. Corrígelo antes de publicar." })
        }
        if (!type.membershipScheduleKey) continue
        const profile = getMembershipScheduleProfile(event.servilexSucursalCode, type.membershipScheduleKey)
        items.push({
            ok: Boolean(profile),
            label: `Horarios de "${type.name}"`,
            detail: profile
                ? `Plan ${profile.label} en la sede ${event.servilexSucursalCode}.`
                : `El plan ${type.membershipScheduleKey} no tiene horarios en la sede ${event.servilexSucursalCode}. Créalo en Operación → Horarios de membresía.`,
        })
        if (!type.servilexEnabled) {
            withoutAbio = true
            items.push({
                ok: false,
                label: `Boleta ABIO de "${type.name}"`,
                detail: "No está enlazado a ABIO: las ventas no emitirán boleta. Enlázalo en el paso ABIO (o publica sin ABIO indicando el motivo).",
            })
            continue
        }
        const config = type.servilexExtraConfig && typeof type.servilexExtraConfig === "object" ? (type.servilexExtraConfig as Record<string, unknown>) : {}
        const map = config.membershipSchedules as { profileKey?: string; codes?: Record<string, string>; serviceStartDate?: string } | undefined
        const missing: string[] = []
        if (profile) {
            for (const category of profile.categories)
                for (const frequency of category.frequencies)
                    for (const hour of frequency.dayGroups[0]?.hours ?? []) {
                        const key = `${category.id}:${frequency.id}:${hour.start}-${hour.end}`
                        if (!map?.codes?.[key]) missing.push(`${category.label} ${frequency.id} ${hour.start}`)
                    }
        }
        const abioOk = Boolean(type.servilexServiceCode && type.servilexPoolCode && map && map.profileKey === profile?.key && missing.length === 0)
        items.push({
            ok: abioOk,
            label: `Boleta ABIO de "${type.name}"`,
            detail: abioOk
                ? `Servicio ${type.servilexServiceCode}, piscina ${type.servilexPoolCode}, ${Object.keys(map?.codes ?? {}).length} horarios enlazados.`
                : missing.length
                  ? `Faltan códigos ABIO para: ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? "…" : ""}. Vuelve a correr el paso ABIO.`
                  : "Falta el servicio, la piscina o el enlace de horarios. Corre el paso ABIO.",
        })
    }
    const ready = items.every((i) => i.ok || i.warning)
    return { items, ready, withoutAbio }
}

// ── Precios (y los textos que los mencionan) ──────────────────────────────────

export async function updateSeasonPrices(input: {
    eventId: string
    prices: Record<string, number>
    updateTexts: boolean
}): Promise<Array<{ name: string; before: number; after: number; sold: number }>> {
    return prisma.$transaction(async (tx) => {
        const event = await tx.event.findUniqueOrThrow({
            where: { id: input.eventId },
            select: { description: true, ticketTypes: { select: { id: true, name: true, price: true, benefits: true, description: true, sold: true } } },
        })
        let description = event.description
        const changes: Array<{ name: string; before: number; after: number; sold: number }> = []
        for (const [ticketTypeId, price] of Object.entries(input.prices)) {
            const type = event.ticketTypes.find((t) => t.id === ticketTypeId)
            if (!type) throw new Error("Uno de los tipos de entrada ya no existe. Recarga la página.")
            if (!Number.isFinite(price) || price <= 0) throw new Error(`El precio de "${type.name}" debe ser mayor que 0.`)
            const before = Number(type.price)
            if (before === price) continue
            const data: Prisma.TicketTypeUpdateInput = { price }
            if (input.updateTexts) {
                description = replacePriceInText(description, before, price)
                if (Array.isArray(type.benefits)) {
                    data.benefits = type.benefits.map((b) =>
                        typeof b === "string"
                            ? replacePriceInText(b, before, price)
                            : b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string"
                              ? { ...(b as object), text: replacePriceInText((b as { text: string }).text, before, price) }
                              : b
                    ) as Prisma.InputJsonValue
                }
                if (type.description) data.description = replacePriceInText(type.description, before, price)
            }
            await tx.ticketType.update({ where: { id: type.id }, data })
            changes.push({ name: type.name, before, after: price, sold: type.sold })
        }
        if (input.updateTexts && description !== event.description) {
            await tx.event.update({ where: { id: input.eventId }, data: { description } })
        }
        return changes
    })
}
