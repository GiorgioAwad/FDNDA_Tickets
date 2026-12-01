/**
 * Duplicar un evento (con sus tipos de entrada, días e inventario por fecha).
 *
 * Lo usan el botón "Duplicar evento" (/api/admin/events/[id]/duplicate) y el
 * asistente de temporadas (/admin/temporadas), que además cambia nombre, precio
 * y estado de cada tipo de entrada y la fecha de inicio de las membresías.
 */
import { randomBytes } from "crypto"
import slugify from "slugify"
import { Prisma } from "@prisma/client"

import { prisma } from "@/lib/prisma"
import { parseDateOnly } from "@/lib/utils"
import { parseTicketScheduleConfig, buildTicketValidDaysPayload } from "@/lib/ticket-schedule"
import {
    formatFrequencyLabel,
    frequencyKeyFromDates,
    getDuplicateScheduleFrequencies,
    getFirstFrequencyDate,
    isValidDateKey,
    parseFrequencyKey,
    remapDatesByFrequency,
    weekdayOfDateKey,
} from "@/lib/event-duplication-schedule"
import { replacePriceInBenefits, replacePriceInText } from "@/lib/price-text"

export { formatPriceText, replacePriceInText } from "@/lib/price-text"

export class EventDuplicationError extends Error {
    constructor(message: string, public status = 400) {
        super(message)
        this.name = "EventDuplicationError"
    }
}

export interface TicketTypeOverride {
    name?: string
    price?: number
    isActive?: boolean
}

export interface DuplicateEventInput {
    title?: string
    startDate?: string
    endDate?: string
    isPublished?: boolean
    remapByDayOfWeek?: boolean
    frequencyStartDates?: Record<string, string>
    /** Por id del tipo de entrada ORIGEN. */
    ticketTypeOverrides?: Record<string, TicketTypeOverride>
    /** undefined = copiar la del origen; null = sin fecha fija; "YYYY-MM-DD" = esa. */
    membershipStartFixed?: string | null
    /** Reemplaza "S/ <precio viejo>" por el nuevo en beneficios y descripción. */
    updatePriceTexts?: boolean
}

function toDateKeyUTC(date: Date): string {
    const year = date.getUTCFullYear()
    const month = String(date.getUTCMonth() + 1).padStart(2, "0")
    const day = String(date.getUTCDate()).padStart(2, "0")
    return `${year}-${month}-${day}`
}

function listDateKeysBetween(start: Date, end: Date): string[] {
    const out: string[] = []
    const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate(), 12))
    const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), 12))
    while (cursor.getTime() <= last.getTime()) {
        out.push(toDateKeyUTC(cursor))
        cursor.setUTCDate(cursor.getUTCDate() + 1)
    }
    return out
}

async function ensureUniqueSlug(base: string): Promise<string> {
    const baseSlug = slugify(base || "evento", { lower: true, strict: true }) || "evento"
    let candidate = baseSlug
    let counter = 0
    while (await prisma.event.findUnique({ where: { slug: candidate } })) {
        counter++
        candidate = `${baseSlug}-${counter}`
    }
    return candidate
}

export async function duplicateEvent(sourceId: string, input: DuplicateEventInput, userId: string) {
    const startDateRaw = input.startDate?.trim()
    const endDateRaw = input.endDate?.trim()
    if (!startDateRaw || !endDateRaw || !isValidDateKey(startDateRaw) || !isValidDateKey(endDateRaw)) {
        throw new EventDuplicationError("Indica la fecha de inicio y de fin del nuevo evento.")
    }
    const newStartDate = parseDateOnly(startDateRaw)
    const newEndDate = parseDateOnly(endDateRaw)
    if (newStartDate.getTime() > newEndDate.getTime()) {
        throw new EventDuplicationError("La fecha de inicio no puede ser posterior a la fecha de fin.")
    }
    if (input.membershipStartFixed && !isValidDateKey(input.membershipStartFixed)) {
        throw new EventDuplicationError("La fecha de inicio de clases no es válida.")
    }

    const source = await prisma.event.findUnique({
        where: { id: sourceId },
        include: {
            ticketTypes: {
                orderBy: { sortOrder: "asc" },
                include: { dateInventories: { orderBy: { date: "asc" } } },
            },
            eventDays: { orderBy: { date: "asc" } },
        },
    })
    if (!source) throw new EventDuplicationError("No se encontró el evento a copiar.", 404)

    const overrides = input.ticketTypeOverrides ?? {}
    for (const [id, override] of Object.entries(overrides)) {
        if (!source.ticketTypes.some((t) => t.id === id)) {
            throw new EventDuplicationError("Uno de los tipos de entrada ya no existe en el evento original. Recarga la página.")
        }
        if (override.price !== undefined && (!Number.isFinite(override.price) || override.price < 0)) {
            throw new EventDuplicationError("Los precios deben ser números de 0 o más.")
        }
        if (override.name !== undefined && override.name.trim().length < 2) {
            throw new EventDuplicationError("Cada tipo de entrada necesita un nombre.")
        }
    }

    const newTitle = (input.title?.trim() || `${source.title} (copia)`).slice(0, 200)
    const newSlug = await ensureUniqueSlug(newTitle)
    const remap = input.remapByDayOfWeek !== false

    const newDateKeys = listDateKeysBetween(newStartDate, newEndDate)
    const newDateKeysSet = new Set(newDateKeys)
    const availableFrequencies = getDuplicateScheduleFrequencies(source.ticketTypes)
    const availableFrequencyKeys = new Set(availableFrequencies.map((frequency) => frequency.key))
    const frequencyStartDates: Record<string, string> = {}

    if (
        input.frequencyStartDates !== undefined &&
        (!input.frequencyStartDates || typeof input.frequencyStartDates !== "object" || Array.isArray(input.frequencyStartDates))
    ) {
        throw new EventDuplicationError("Las fechas de inicio por frecuencia no tienen un formato válido.")
    }
    for (const [frequencyKey, value] of Object.entries(input.frequencyStartDates ?? {})) {
        const weekdays = parseFrequencyKey(frequencyKey)
        if (!weekdays || !availableFrequencyKeys.has(frequencyKey)) {
            throw new EventDuplicationError("Se recibió una frecuencia que no existe en el evento original.")
        }
        if (!isValidDateKey(value) || value < startDateRaw || value > endDateRaw) {
            throw new EventDuplicationError(`El inicio de ${formatFrequencyLabel(weekdays)} debe estar dentro de las fechas del nuevo evento.`)
        }
        if (!getFirstFrequencyDate(weekdays, value, endDateRaw)) {
            throw new EventDuplicationError(`No hay fechas de ${formatFrequencyLabel(weekdays)} desde el inicio elegido.`)
        }
        frequencyStartDates[frequencyKey] = value
    }

    const isPublished = Boolean(input.isPublished)
    const visibility = source.visibility
    const accessToken = visibility === "PRIVATE" ? randomBytes(16).toString("hex") : null

    let description = source.description
    if (input.updatePriceTexts) {
        for (const ticketType of source.ticketTypes) {
            const newPrice = overrides[ticketType.id]?.price
            if (newPrice !== undefined) description = replacePriceInText(description, Number(ticketType.price), newPrice)
        }
    }

    const membershipStartFixed =
        input.membershipStartFixed === undefined
            ? source.membershipStartFixed
            : input.membershipStartFixed === null
              ? null
              : parseDateOnly(input.membershipStartFixed)

    return prisma.$transaction(async (tx) => {
        const event = await tx.event.create({
            data: {
                slug: newSlug,
                title: newTitle,
                description,
                location: source.location,
                venue: source.venue,
                servilexSucursalCode: source.servilexSucursalCode,
                bannerUrl: source.bannerUrl,
                startDate: newStartDate,
                endDate: newEndDate,
                mode: source.mode,
                category: source.category,
                advanceAmount: source.advanceAmount,
                academiaWeeklyFrequency: source.academiaWeeklyFrequency,
                ticketLayout: source.ticketLayout,
                membershipStartFixed,
                membershipStartMin: source.membershipStartMin,
                membershipStartMax: source.membershipStartMax,
                isPublished,
                visibility,
                accessToken,
                discipline: source.discipline,
                createdBy: userId,
            },
        })

        for (const day of source.eventDays) {
            const sourceKey = toDateKeyUTC(day.date)
            const candidates = newDateKeys.filter((key) => weekdayOfDateKey(key) === weekdayOfDateKey(sourceKey))
            const targetKey = candidates[0]
            if (!targetKey) continue
            await tx.eventDay.create({
                data: {
                    eventId: event.id,
                    date: parseDateOnly(targetKey),
                    openTime: day.openTime,
                    closeTime: day.closeTime,
                    capacity: day.capacity,
                },
            })
        }

        for (const ticketType of source.ticketTypes) {
            const override = overrides[ticketType.id] ?? {}
            const schedule = parseTicketScheduleConfig(ticketType.validDays)
            const frequencyKey = frequencyKeyFromDates(schedule.dates)
            const frequencyStartDate = frequencyKey ? frequencyStartDates[frequencyKey] : undefined
            let nextDates = schedule.dates
            if (remap && schedule.dates.length > 0) {
                nextDates = remapDatesByFrequency(schedule.dates, newDateKeys, frequencyStartDate)
            } else if (schedule.dates.length > 0) {
                nextDates = schedule.dates.filter((date) => newDateKeysSet.has(date))
            }

            const nextSlotsByDate = new Map<string, string[]>()
            for (const slot of schedule.slots ?? []) {
                const targetDates = remap
                    ? remapDatesByFrequency([slot.date], newDateKeys, frequencyStartDate)
                    : nextDates.includes(slot.date)
                      ? [slot.date]
                      : []
                for (const targetDate of targetDates) {
                    const current = nextSlotsByDate.get(targetDate) ?? []
                    nextSlotsByDate.set(targetDate, Array.from(new Set([...current, ...slot.shifts])))
                }
            }

            const validDaysPayload = buildTicketValidDaysPayload({
                dates: nextDates,
                shifts: schedule.shifts,
                slots: Array.from(nextSlotsByDate.entries()).map(([date, shifts]) => ({ date, shifts })),
                requireShiftSelection: schedule.requireShiftSelection,
            })

            const oldPrice = Number(ticketType.price)
            const newPrice = override.price ?? oldPrice
            const benefits =
                input.updatePriceTexts && override.price !== undefined
                    ? replacePriceInBenefits(ticketType.benefits, oldPrice, newPrice)
                    : ticketType.benefits
            const ticketDescription =
                input.updatePriceTexts && override.price !== undefined && ticketType.description
                    ? replacePriceInText(ticketType.description, oldPrice, newPrice)
                    : ticketType.description

            const newTicketType = await tx.ticketType.create({
                data: {
                    eventId: event.id,
                    name: override.name?.trim() || ticketType.name,
                    description: ticketDescription,
                    price: newPrice,
                    currency: ticketType.currency,
                    capacity: ticketType.capacity,
                    sold: 0,
                    capacityByDate: ticketType.capacityByDate,
                    isPackage: ticketType.isPackage,
                    packageDaysCount: ticketType.packageDaysCount,
                    monthlyClassLimit: ticketType.monthlyClassLimit,
                    membershipDurationMonths: ticketType.membershipDurationMonths,
                    allowMultipleDailyScans: ticketType.allowMultipleDailyScans,
                    membershipScheduleKey: ticketType.membershipScheduleKey,
                    // Cupos por franja editados en el admin: sin esto la copia
                    // volvía a los cupos por defecto del catálogo.
                    membershipSlotCapacities: (ticketType.membershipSlotCapacities ?? Prisma.JsonNull) as Prisma.InputJsonValue,
                    originalPrice: ticketType.originalPrice,
                    benefits: (benefits ?? Prisma.JsonNull) as Prisma.InputJsonValue,
                    isFeatured: ticketType.isFeatured,
                    highlightLabel: ticketType.highlightLabel,
                    accentColor: ticketType.accentColor,
                    validDays: validDaysPayload as Prisma.InputJsonValue,
                    servilexEnabled: ticketType.servilexEnabled,
                    servilexIndicator: ticketType.servilexIndicator,
                    servilexSucursalCode: ticketType.servilexSucursalCode,
                    servilexServiceCode: ticketType.servilexServiceCode,
                    servilexDisciplineCode: ticketType.servilexDisciplineCode,
                    servilexScheduleCode: ticketType.servilexScheduleCode,
                    servilexPoolCode: ticketType.servilexPoolCode,
                    servilexExtraConfig: (ticketType.servilexExtraConfig ?? Prisma.JsonNull) as Prisma.InputJsonValue,
                    servilexServiceId: ticketType.servilexServiceId,
                    servilexBindingId: ticketType.servilexBindingId,
                    isActive: override.isActive ?? ticketType.isActive,
                    sortOrder: ticketType.sortOrder,
                },
            })

            const sourceInventoryByKey = new Map(
                ticketType.dateInventories.map((inventory) => [toDateKeyUTC(inventory.date), inventory])
            )
            const templateCapacity = ticketType.capacity
            for (const dateKey of nextDates) {
                const sourceKey = remap
                    ? Array.from(sourceInventoryByKey.keys()).find((key) => weekdayOfDateKey(key) === weekdayOfDateKey(dateKey))
                    : dateKey
                const sourceInventory = sourceKey ? sourceInventoryByKey.get(sourceKey) : null
                await tx.ticketTypeDateInventory.create({
                    data: {
                        ticketTypeId: newTicketType.id,
                        date: parseDateOnly(dateKey),
                        capacity: sourceInventory?.capacity ?? templateCapacity,
                        sold: 0,
                        isEnabled: sourceInventory?.isEnabled ?? true,
                    },
                })
            }
        }

        return event
    })
}
