import { NextRequest, NextResponse } from "next/server"
import { Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { getCurrentUser } from "@/lib/auth"
import { buildBillingSnapshot, buildNaturalPersonFullName, getCheckoutBillingContact, getCheckoutBillingLocation } from "@/lib/billing"
import { rateLimit } from "@/lib/rate-limit"
import { createOrderSchema } from "@/lib/validations"
import { onTicketSold } from "@/lib/cached-queries"
import { isPoolFreeEventCategory } from "@/lib/pool-free"
import { isPoolBagTicketType } from "@/lib/pool-bag"
import { reserveTicketTypeDateInventory } from "@/lib/ticket-date-inventory"
import {
    buildTicketDateReservationCounts,
    usesTicketDateCapacity,
} from "@/lib/ticket-date-capacity"
import { validateMembershipStartDate, resolveMembershipStartSetup } from "@/lib/membership-config"
import {
    getMembershipScheduleProfile,
    validateMembershipScheduleSelection,
} from "@/lib/membership-schedule"
import { getTodayDateString, formatDateUTC } from "@/lib/qr"
import {
    getFixedAcademiaScheduleDates,
    getCurrentOrFutureScheduleDates,
    getShiftOptionsForDate,
    normalizeScheduleSelections,
    parseTicketScheduleConfig,
} from "@/lib/ticket-schedule"
import { getMatchingShift } from "@/lib/ticket-shift"
import { eventSiteNeedsReview } from "@/lib/ticket-site"
import { calculateDiscountAmount, getDiscountEligibleSubtotal, getDiscountTicketTypeIds, type DiscountCartItem } from "@/lib/discounts"
import { z } from "zod"
import { enforceMembershipSlotInventory } from "@/lib/membership-slot-inventory"
import { isSummerMembership } from "@/lib/membership-config"
import { resolveAcademiaAbioSchedule } from "@/lib/abio-membership-schedule"
import { ensureMembershipScheduleCatalog } from "@/lib/membership-schedule-catalog"
import { getUniqueSortedEventIds } from "@/lib/order-events"

export const runtime = "nodejs"

const orderRequestSchema = createOrderSchema.extend({
    discountCodeId: z.string().optional().nullable(),
    rememberBilling: z.boolean().optional().default(false),
})

const normalizeServilexIndicator = (value: unknown): "AC" | "OS" | "PN" | "PA" => {
    if (typeof value !== "string") return "AC"
    const normalized = value.trim().toUpperCase()
    if (normalized === "OS" || normalized === "PN" || normalized === "PA") {
        return normalized
    }
    return "AC"
}

const buildGeneratedServilexMatricula = (seed: string): string => {
    let hash = 0
    for (const char of seed) {
        hash = (hash * 31 + char.charCodeAt(0)) % 10_000_000
    }
    return String(hash).padStart(7, "0")
}

export async function POST(request: NextRequest) {
    await ensureMembershipScheduleCatalog()
    try {
        const user = await getCurrentUser()

        if (!user) {
            return NextResponse.json(
                { success: false, error: "No autorizado" },
                { status: 401 }
            )
        }

        const currentUser = await prisma.user.findUnique({
            where: { id: user.id },
            select: { emailVerifiedAt: true, email: true, phone: true, departamento: true, provincia: true, distrito: true },
        })

        if (!currentUser?.emailVerifiedAt) {
            return NextResponse.json(
                { success: false, error: "Debes verificar tu correo antes de comprar" },
                { status: 403 }
            )
        }

        // Rate limiting para pagos: 10 intentos por minuto por usuario
        const { success: rateLimitOk } = await rateLimit(`payment:${user.id}`, "payment")
        if (!rateLimitOk) {
            return NextResponse.json(
                { success: false, error: "Demasiados intentos. Espera un momento." },
                { status: 429 }
            )
        }

        const rawBody = await request.json()
        if (rawBody?.billing && typeof rawBody.billing === "object") {
            rawBody.billing = {
                ...rawBody.billing,
                ...getCheckoutBillingLocation(currentUser, rawBody.billing.buyerUbigeo),
                ...getCheckoutBillingContact(currentUser, rawBody.billing),
            }
        }
        const parsedBody = orderRequestSchema.safeParse(rawBody)

        if (!parsedBody.success) {
            return NextResponse.json(
                {
                    success: false,
                    error: parsedBody.error.issues[0]?.message || "Datos de orden invalidos",
                },
                { status: 400 }
            )
        }

        // El `eventId` del cuerpo ya no se usa: el carrito puede mezclar eventos
        // (p. ej. planes de dos sedes) y el evento de cada ítem es el de su
        // TicketType en la BD. Se sigue aceptando por compatibilidad con
        // navegadores que tengan el checkout anterior en caché.
        const { items, billing, discountCodeId, rememberBilling } = parsedBody.data
        const billingSnapshot = buildBillingSnapshot(billing, user.email)
        const cacheInvalidations = new Set<string>()
        const orderSeedTimestamp = Date.now()

        // Transaccion con reserva atomica de stock para evitar sobreventa.
        const order = await prisma.$transaction(async (tx) => {
            const itemTicketTypes = await tx.ticketType.findMany({
                where: { id: { in: Array.from(new Set(items.map((item) => item.ticketTypeId))) } },
                select: { id: true, eventId: true },
            })
            const eventIdByTicketType = new Map(itemTicketTypes.map((ticketType) => [ticketType.id, ticketType.eventId]))
            for (const item of items) {
                if (!eventIdByTicketType.has(item.ticketTypeId)) {
                    throw new Error(`Tipo de entrada no encontrado: ${item.ticketTypeId}`)
                }
            }
            const orderEventIds = getUniqueSortedEventIds(itemTicketTypes.map((ticketType) => ticketType.eventId))

            // Las compras concurrentes comparten el lock. Una edición de sede
            // espera hasta que la orden y su reserva queden confirmadas. Con varios
            // eventos se bloquean en orden fijo (ids ordenados) para evitar deadlocks.
            for (const lockEventId of orderEventIds) {
                await tx.$queryRaw`SELECT "id" FROM "events" WHERE "id" = ${lockEventId} FOR SHARE`
            }
            const eventRows = await tx.event.findMany({
                where: { id: { in: orderEventIds } },
                select: {
                    id: true,
                    title: true,
                    category: true,
                    startDate: true,
                    endDate: true,
                    servilexSucursalCode: true,
                    venue: true,
                    location: true,
                    membershipStartFixed: true,
                    membershipStartMin: true,
                    membershipStartMax: true,
                },
            })
            const eventConfigById = new Map(eventRows.map((eventRow) => [eventRow.id, eventRow]))
            const getItemEventConfig = (ticketTypeId: string) => {
                const itemEventConfig = eventConfigById.get(eventIdByTicketType.get(ticketTypeId) ?? "")
                if (!itemEventConfig) {
                    throw new Error("Evento no encontrado")
                }
                return itemEventConfig
            }

            // Una etiqueta por evento solo cuando la orden mezcla eventos, para que
            // el mensaje diga cuál falla; con un evento los mensajes no cambian.
            const eventLabel = (eventRow: { title: string }) =>
                orderEventIds.length > 1 ? ` "${eventRow.title}"` : ""

            for (const item of items) {
                const itemEventConfig = getItemEventConfig(item.ticketTypeId)
                if (eventSiteNeedsReview(itemEventConfig)) {
                    throw new Error(`La sede del evento${eventLabel(itemEventConfig)} requiere revisión. Comunícate con soporte antes de comprar.`)
                }
            }
            for (const item of items) {
                const itemEventConfig = getItemEventConfig(item.ticketTypeId)
                if (item.eventSucursalCode && item.eventSucursalCode !== itemEventConfig.servilexSucursalCode) {
                    throw new Error(`La sede del evento${eventLabel(itemEventConfig)} cambió. Vuelve a elegir tus entradas desde la página del evento.`)
                }
            }

            // Modo de inicio de membresía de cada evento (fija / rango / libre),
            // para validar la fecha que envía el comprador (o ignorarla si es fija).
            const todayLima = getTodayDateString()
            const membershipStartSetupByEventId = new Map<string, ReturnType<typeof resolveMembershipStartSetup>>()
            for (const eventRow of eventRows) {
                membershipStartSetupByEventId.set(
                    eventRow.id,
                    resolveMembershipStartSetup(
                        {
                            fixed: eventRow.membershipStartFixed ? formatDateUTC(eventRow.membershipStartFixed) : null,
                            min: eventRow.membershipStartMin ? formatDateUTC(eventRow.membershipStartMin) : null,
                            max: eventRow.membershipStartMax ? formatDateUTC(eventRow.membershipStartMax) : null,
                        },
                        todayLima
                    )
                )
            }

            // Ventana de venta = rango del evento, SOLO para ACADEMIA (membresías):
            // el rango define cuándo se puede comprar, no la duración. Para EVENTO y
            // PISCINA_LIBRE la venta anticipada sigue siendo válida (se controla por
            // isActive/stock). El día se compara en hora Lima (no UTC del contenedor).
            for (const eventRow of eventRows) {
                if (eventRow.category === "ACADEMIA" && eventRow.startDate && eventRow.endDate) {
                    const todayStr = getTodayDateString()
                    const saleStart = formatDateUTC(eventRow.startDate)
                    const saleEnd = formatDateUTC(eventRow.endDate)
                    if (todayStr < saleStart || todayStr > saleEnd) {
                        throw new Error(
                            orderEventIds.length > 1
                                ? `La venta de "${eventRow.title}" no está disponible en esta fecha`
                                : "La venta de este plan no está disponible en esta fecha"
                        )
                    }
                }
            }

            let totalAmount = 0
            let discountAmount = 0
            let hasServilexItems = false
            let hasNonServilexItems = false
            let validatedDiscountCode: {
                id: string
                minPurchase: Prisma.Decimal | null
                value: Prisma.Decimal
                type: "PERCENTAGE" | "FIXED"
                ticketTypeIds: string[]
                validDate: string | null
                eventId: string | null
            } | null = null
            const orderItemsData: Prisma.OrderItemUncheckedCreateWithoutOrderInput[] = []
            const discountCartItems: DiscountCartItem[] = []
            // Reservas de stock DIFERIDAS: se ejecutan al final de la transaccion,
            // justo antes del COMMIT, para minimizar el tiempo que se sostiene el
            // lock de la fila del ticket type (sube el throughput de compras
            // concurrentes ~2-2.5x). La atomicidad se mantiene: todo va en la misma
            // transaccion, asi que si una reserva falla, la orden hace rollback.
            const simpleReserves: Array<{ ticketTypeId: string; eventId: string; quantity: number; name: string }> = []
            const limitedMembershipTypeIds = new Set<string>()
            const dateReserves: Array<{
                ticketTypeId: string
                quantity: number
                templateCapacity: number
                reservations: ReturnType<typeof buildTicketDateReservationCounts>
                ticketLabel: string
                requireConfigured: boolean
            }> = []

            if (discountCodeId) {
                const discountCode = await tx.discountCode.findUnique({
                    where: { id: discountCodeId },
                    include: { ticketTypes: true, _count: { select: { usages: true } } },
                })

                if (!discountCode || !discountCode.isActive) {
                    throw new Error("Codigo de descuento no valido")
                }

                const now = new Date()
                if (discountCode.validFrom && now < discountCode.validFrom) {
                    throw new Error("Codigo de descuento aun no vigente")
                }
                if (discountCode.validUntil && now > discountCode.validUntil) {
                    throw new Error("Codigo de descuento expirado")
                }
                if (discountCode.maxUses && discountCode._count.usages >= discountCode.maxUses) {
                    throw new Error("Codigo de descuento agotado")
                }
                // Código de un evento: válido si ese evento está en la orden. En una
                // orden con varios eventos solo descuenta los ítems de ese evento.
                if (discountCode.eventId && !eventConfigById.has(discountCode.eventId)) {
                    throw new Error("Codigo de descuento no valido para este evento")
                }

                if (discountCode.maxUsesPerUser) {
                    const userUsages = await tx.discountUsage.count({
                        where: { discountCodeId, userId: user.id },
                    })
                    if (userUsages >= discountCode.maxUsesPerUser) {
                        throw new Error("Ya usaste este codigo el maximo permitido")
                    }
                }

                validatedDiscountCode = {
                    id: discountCode.id,
                    minPurchase: discountCode.minPurchase,
                    value: discountCode.value,
                    type: discountCode.type,
                    ticketTypeIds: getDiscountTicketTypeIds(discountCode),
                    validDate: discountCode.validDate ? formatDateUTC(discountCode.validDate) : null,
                    eventId: discountCode.eventId,
                }
            }

            for (const item of items) {
                if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
                    throw new Error("La cantidad debe ser un entero mayor que cero")
                }

                // Evento de ESTE ítem (la orden puede mezclar eventos).
                const eventConfig = getItemEventConfig(item.ticketTypeId)
                const eventId = eventConfig.id
                const membershipStartSetup = membershipStartSetupByEventId.get(eventId)
                if (!membershipStartSetup) {
                    throw new Error("Evento no encontrado")
                }

                let attendeeData = Array.isArray(item.attendees)
                    ? item.attendees.map((attendee) => ({ ...attendee }))
                    : []

                // Membresías a término fijo: validar la fecha de inicio enviada
                // contra la config del evento. En modo "fija" se ignora (el
                // fulfillment fuerza la fecha del evento). El día es en hora Lima.
                if (membershipStartSetup.mode !== "fixed") {
                    for (const attendee of attendeeData) {
                        if (attendee.membershipStartDate) {
                            const result = validateMembershipStartDate(attendee.membershipStartDate, todayLima, {
                                min: membershipStartSetup.min,
                                max: membershipStartSetup.max,
                            })
                            if (!result.ok) {
                                throw new Error(result.error)
                            }
                        }
                    }
                }

                const usesPoolDailyCapacity = isPoolFreeEventCategory(eventConfig.category)
                let usesDateCapacity = false

                let reservedTicketType:
                    | {
                        id: string
                        name: string
                        price: Prisma.Decimal
                        eventId: string
                        capacity: number
                        capacityByDate: boolean
                        isPackage: boolean
                        packageDaysCount: number | null
                        membershipScheduleKey: string | null
                        validDays: Prisma.JsonValue | null
                        servilexEnabled: boolean
                        servilexIndicator: string | null
                        servilexSucursalCode: string | null
                        servilexServiceCode: string | null
                        servilexDisciplineCode: string | null
                        servilexScheduleCode: string | null
                        servilexPoolCode: string | null
                        servilexExtraConfig: Prisma.JsonValue | null
                    }
                    | undefined

                if (usesPoolDailyCapacity) {
                    const ticketType = await tx.ticketType.findUnique({
                        where: { id: item.ticketTypeId },
                        select: {
                            id: true,
                            name: true,
                            price: true,
                            eventId: true,
                            capacity: true,
                            capacityByDate: true,
                            isPackage: true,
                            packageDaysCount: true,
                            membershipScheduleKey: true,
                            validDays: true,
                            isActive: true,
                            servilexEnabled: true,
                            servilexIndicator: true,
                            servilexSucursalCode: true,
                            servilexServiceCode: true,
                            servilexDisciplineCode: true,
                            servilexScheduleCode: true,
                            servilexPoolCode: true,
                            servilexExtraConfig: true,
                        },
                    })

                    if (!ticketType) {
                        throw new Error(`Tipo de entrada no encontrado: ${item.ticketTypeId}`)
                    }

                    if (ticketType.eventId !== eventId) {
                        throw new Error(`El tipo de entrada "${ticketType.name}" no pertenece a este evento`)
                    }

                    if (!ticketType.isActive) {
                        throw new Error(`El tipo de entrada "${ticketType.name}" no esta disponible`)
                    }

                    if (
                        isPoolBagTicketType({
                            eventCategory: eventConfig.category,
                            isPackage: ticketType.isPackage,
                            packageDaysCount: ticketType.packageDaysCount,
                        })
                    ) {
                        // Bolsa de piscina libre: se vende como entrada simple (no tiene
                        // cupo por-fecha propio). Las visitas se reservan luego desde
                        // "Mi cuenta" y ahí se descuenta el cupo del horario elegido.
                        // Reserva diferida del sold de la bolsa (ver simpleReserves).
                        simpleReserves.push({
                            ticketTypeId: ticketType.id,
                            eventId,
                            quantity: item.quantity,
                            name: ticketType.name,
                        })
                    } else {
                        usesDateCapacity = true
                    }

                    reservedTicketType = ticketType
                } else {
                    // Lectura SIN lock del ticket type. La reserva atomica (UPDATE)
                    // se difiere al final de la transaccion (ver simpleReserves).
                    const rows = await tx.$queryRaw<
                        Array<{
                            id: string
                            name: string
                            price: Prisma.Decimal
                            eventId: string
                            capacity: number
                            capacityByDate: boolean
                            sold: number
                            isActive: boolean
                            isPackage: boolean
                            packageDaysCount: number | null
                            membershipScheduleKey: string | null
                            validDays: Prisma.JsonValue | null
                            servilexEnabled: boolean
                            servilexIndicator: string | null
                            servilexSucursalCode: string | null
                            servilexServiceCode: string | null
                            servilexDisciplineCode: string | null
                            servilexScheduleCode: string | null
                            servilexPoolCode: string | null
                            servilexExtraConfig: Prisma.JsonValue | null
                            servilexBindingId: string | null
                        }>
                    >(Prisma.sql`
                        SELECT
                            "id", "name", "price", "eventId", "capacity", "capacityByDate", "sold", "isActive",
                            "isPackage", "packageDaysCount", "membershipScheduleKey", "validDays",
                            "servilexEnabled", "servilexIndicator", "servilexSucursalCode",
                            "servilexServiceCode", "servilexDisciplineCode", "servilexScheduleCode",
                            "servilexPoolCode", "servilexExtraConfig", "servilexBindingId"
                        FROM "ticket_types"
                        WHERE "id" = ${item.ticketTypeId}
                    `)

                    const row = rows[0]

                    if (!row) {
                        throw new Error(`Tipo de entrada no encontrado: ${item.ticketTypeId}`)
                    }

                    if (row.eventId !== eventId) {
                        throw new Error(`El tipo de entrada "${row.name}" no pertenece a este evento`)
                    }

                    if (!row.isActive) {
                        throw new Error(`El tipo de entrada "${row.name}" no esta disponible`)
                    }

                    reservedTicketType = row
                    usesDateCapacity = usesTicketDateCapacity({
                        eventCategory: eventConfig.category,
                        capacityByDate: row.capacityByDate,
                    })

                    if (!usesDateCapacity) {
                        // Chequeo suave de stock para fallar temprano con mensaje claro.
                        // El control real anti-sobreventa es el UPDATE atomico diferido.
                        if (row.capacity !== 0 && row.sold + item.quantity > row.capacity) {
                            throw new Error(`El tipo de entrada "${row.name}" esta agotado`)
                        }

                        simpleReserves.push({
                            ticketTypeId: item.ticketTypeId,
                            eventId,
                            quantity: item.quantity,
                            name: row.name,
                        })
                    }
                }

                const isPoolBag = isPoolBagTicketType({
                    eventCategory: eventConfig.category,
                    isPackage: reservedTicketType.isPackage,
                    packageDaysCount: reservedTicketType.packageDaysCount,
                })
                const scheduleConfig = parseTicketScheduleConfig(reservedTicketType.validDays)
                const selectableScheduleDates = getCurrentOrFutureScheduleDates(scheduleConfig.dates)
                const fixedAcademiaDates = getFixedAcademiaScheduleDates({
                    eventCategory: eventConfig.category,
                    isPackage: reservedTicketType.isPackage,
                    packageDaysCount: reservedTicketType.packageDaysCount,
                    validDays: reservedTicketType.validDays,
                })
                const requiredScheduleSelections =
                    isPoolBag
                        ? 0
                        : scheduleConfig.dates.length > 0
                          ? reservedTicketType.isPackage && reservedTicketType.packageDaysCount
                              ? reservedTicketType.packageDaysCount
                              : 1
                          : 0
                // EVENTO y PISCINA_LIBRE no piden identidad del asistente (las
                // entradas usan el nombre del comprador). Solo ACADEMIA exige
                // nombre/DNI por asistente (ABIO/SUNAT).
                const requiresAttendeeDetails =
                    eventConfig.category !== "EVENTO" &&
                    eventConfig.category !== "PISCINA_LIBRE"

                if (requiresAttendeeDetails) {
                    if (attendeeData.length < item.quantity) {
                        throw new Error(`Debes completar todos los asistentes para "${reservedTicketType.name}"`)
                    }

                    attendeeData = attendeeData.slice(0, item.quantity).map((attendee) => {
                        const hasCompleteName =
                            attendee.firstName.trim().length >= 2 &&
                            attendee.lastNamePaternal.trim().length >= 2 &&
                            attendee.lastNameMaternal.trim().length >= 2
                        const hasValidDocument =
                            attendee.dni.trim().length >= 8 &&
                            attendee.dni.trim().length <= 12

                        if (!hasCompleteName || !hasValidDocument) {
                            throw new Error(`Debes completar todos los asistentes para "${reservedTicketType.name}"`)
                        }

                        return attendee
                    })
                }

                if (requiredScheduleSelections > 0) {
                    if (fixedAcademiaDates.length > 0) {
                        attendeeData = attendeeData.slice(0, item.quantity).map((attendee) => ({
                            ...attendee,
                            scheduleSelections: fixedAcademiaDates.map((date) => ({ date })),
                        }))
                    } else {
                        const availableDates = new Set(selectableScheduleDates)
                        const requiresShift =
                            scheduleConfig.requireShiftSelection && scheduleConfig.shifts.length > 0

                        if (availableDates.size === 0) {
                            throw new Error(`No hay fechas futuras disponibles para "${reservedTicketType.name}"`)
                        }

                        if (attendeeData.length < item.quantity) {
                            throw new Error(`Selecciona dia${requiresShift ? " y turno" : ""} para cada entrada de "${reservedTicketType.name}"`)
                        }

                        attendeeData = attendeeData.slice(0, item.quantity).map((attendee) => {
                            const selections = normalizeScheduleSelections(attendee.scheduleSelections)
                            if (selections.length < requiredScheduleSelections) {
                                throw new Error(`Selecciona dia${requiresShift ? " y turno" : ""} para "${reservedTicketType.name}"`)
                            }

                            const selectedDates = new Set<string>()
                            const scheduleSelections: Array<{ date: string; shift?: string }> = []

                            for (let i = 0; i < requiredScheduleSelections; i++) {
                                const selection = selections[i]
                                if (!selection?.date || !availableDates.has(selection.date)) {
                                    throw new Error(`Selecciona un dia valido para "${reservedTicketType.name}"`)
                                }

                                if (selectedDates.has(selection.date)) {
                                    throw new Error(`No repitas el mismo dia en "${reservedTicketType.name}"`)
                                }
                                selectedDates.add(selection.date)

                                if (requiresShift) {
                                    const allowedShifts = getShiftOptionsForDate(scheduleConfig, selection.date)
                                    const selectedShift = getMatchingShift(allowedShifts, selection.shift)
                                    if (!selectedShift) {
                                        throw new Error(`Selecciona un turno valido para "${reservedTicketType.name}"`)
                                    }
                                    scheduleSelections.push({ date: selection.date, shift: selectedShift })
                                } else {
                                    scheduleSelections.push({ date: selection.date })
                                }
                            }

                            return {
                                ...attendee,
                                scheduleSelections,
                            }
                        })
                    }
                }

                if (usesDateCapacity) {
                    const reservationCounts = buildTicketDateReservationCounts({
                        attendees: attendeeData,
                        quantity: item.quantity,
                        validDays: reservedTicketType.validDays,
                        eventStartDate: eventConfig.startDate,
                        eventEndDate: eventConfig.endDate,
                        ticketLabel: reservedTicketType.name,
                        requiredSelections: requiredScheduleSelections || 1,
                    })

                    dateReserves.push({
                        ticketTypeId: reservedTicketType.id,
                        quantity: item.quantity,
                        templateCapacity: reservedTicketType.capacity,
                        reservations: reservationCounts,
                        ticketLabel: reservedTicketType.name,
                        requireConfigured:
                            eventConfig.category === "EVENTO" &&
                            reservedTicketType.capacityByDate,
                    })
                }

                // Membresías de natación con horario semanal fijo: validar la
                // selección (frecuencia + hora) contra el perfil de la sede y
                // guardar la versión normalizada (con sesiones) en attendeeData,
                // para que el fulfillment la copie al ticket. Solo aplica si el
                // ticket type tiene membershipScheduleKey y existe perfil de sede.
                const membershipScheduleProfile = getMembershipScheduleProfile(
                    eventConfig.servilexSucursalCode,
                    reservedTicketType.membershipScheduleKey
                )
                if (membershipScheduleProfile) {
                    if (isSummerMembership(reservedTicketType.membershipScheduleKey)) limitedMembershipTypeIds.add(reservedTicketType.id)
                    if (attendeeData.length < item.quantity) {
                        throw new Error(`Selecciona el horario de membresía para "${reservedTicketType.name}"`)
                    }
                    attendeeData = attendeeData.slice(0, item.quantity).map((attendee) => {
                        const result = validateMembershipScheduleSelection(
                            membershipScheduleProfile,
                            attendee.membershipSchedule,
                            eventConfig.servilexSucursalCode || ""
                        )
                        if (!result.ok) {
                            throw new Error(result.error)
                        }
                        return { ...attendee, membershipSchedule: result.selection }
                    }) as unknown as typeof attendeeData
                }

                // Igual que EVENTO, piscina libre no guarda identidad del
                // asistente. Se conserva siempre scheduleSelections porque el dia
                // elegido define la capacidad y el entitlement por fecha.
                if (
                    eventConfig.category === "EVENTO" ||
                    eventConfig.category === "PISCINA_LIBRE"
                ) {
                    const keepScheduleSelections =
                        requiredScheduleSelections > 0 ||
                        eventConfig.category === "PISCINA_LIBRE"
                    attendeeData = keepScheduleSelections
                        ? attendeeData.slice(0, item.quantity).map((attendee) => ({
                              ...attendee,
                              name: "",
                              firstName: "",
                              secondName: "",
                              lastNamePaternal: "",
                              lastNameMaternal: "",
                              dni: "",
                              matricula: undefined,
                              scheduleSelections: attendee.scheduleSelections,
                          }))
                        : []
                }

                const subtotal = Number(reservedTicketType.price) * item.quantity
                totalAmount += subtotal

                if (reservedTicketType.servilexEnabled) {
                    hasServilexItems = true
                    const indicator = normalizeServilexIndicator(
                        reservedTicketType.servilexIndicator,
                    )
                    const commonRequiredCodes = [
                        reservedTicketType.servilexIndicator,
                        eventConfig.servilexSucursalCode,
                        reservedTicketType.servilexServiceCode,
                    ]

                    if (commonRequiredCodes.some((value) => !String(value || "").trim())) {
                        throw new Error(`El tipo de entrada "${reservedTicketType.name}" no tiene configuracion Servilex base completa`)
                    }

                    if (indicator === "AC") {
                        const requiredCodes = [
                            reservedTicketType.servilexDisciplineCode,
                            reservedTicketType.servilexPoolCode,
                        ]

                        if (requiredCodes.some((value) => !String(value || "").trim())) {
                            throw new Error(`El tipo de entrada "${reservedTicketType.name}" no tiene configuracion Servilex AC completa`)
                        }

                        const attendees = attendeeData
                        if (attendees.length < item.quantity) {
                            throw new Error(`Debes completar todos los asistentes para "${reservedTicketType.name}"`)
                        }

                        for (const attendee of attendees) {
                            resolveAcademiaAbioSchedule({
                                extraConfig: reservedTicketType.servilexExtraConfig,
                                scheduleCode: reservedTicketType.servilexScheduleCode,
                                selection: attendee.membershipSchedule,
                                sucursalCode: eventConfig.servilexSucursalCode,
                            })
                        }

                        attendeeData = attendees.map((attendee, attendeeIndex) => ({
                            ...attendee,
                            name:
                                buildNaturalPersonFullName({
                                    firstName: attendee.firstName,
                                    secondName: attendee.secondName,
                                    lastNamePaternal: attendee.lastNamePaternal,
                                    lastNameMaternal: attendee.lastNameMaternal,
                                }) || attendee.name,
                            matricula:
                                typeof attendee.matricula === "string" && attendee.matricula.trim()
                                    ? attendee.matricula.trim()
                                    : buildGeneratedServilexMatricula(
                                        `${orderSeedTimestamp}:${eventId}:${reservedTicketType.id}:${user.id}:${attendeeIndex}`
                                    ),
                        }))
                    }

                    if (indicator === "PN" || indicator === "PA") {
                        if (!String(reservedTicketType.servilexPoolCode || "").trim()) {
                            throw new Error(`El tipo de entrada "${reservedTicketType.name}" requiere codigo de piscina`)
                        }

                        const extraConfig =
                            reservedTicketType.servilexExtraConfig &&
                            typeof reservedTicketType.servilexExtraConfig === "object" &&
                            !Array.isArray(reservedTicketType.servilexExtraConfig)
                                ? (reservedTicketType.servilexExtraConfig as Record<string, unknown>)
                                : null

                        const horaInicio =
                            typeof extraConfig?.horaInicio === "string" ? extraConfig.horaInicio.trim() : ""
                        const horaFin =
                            typeof extraConfig?.horaFin === "string" ? extraConfig.horaFin.trim() : ""
                        const duracion = Number(extraConfig?.duracion)

                        if (!horaInicio || !horaFin || !Number.isFinite(duracion) || duracion <= 0) {
                            throw new Error(`El tipo de entrada "${reservedTicketType.name}" requiere horaInicio, horaFin y duracion en Servilex`)
                        }
                    }
                } else {
                    hasNonServilexItems = true
                }

                if (hasServilexItems && hasNonServilexItems) {
                    // Con varios eventos el carrito pudo juntar entradas que emiten
                    // comprobante por canales distintos: decir cuál y qué hacer.
                    throw new Error(
                        orderEventIds.length > 1
                            ? `"${reservedTicketType.name}" no puede pagarse junto con las demás entradas del carrito. No se cobró nada: quítala del carrito, paga el resto y cómprala por separado.`
                            : "No se pueden mezclar items Servilex y no Servilex en la misma compra"
                    )
                }

                orderItemsData.push({
                    ticketTypeId: item.ticketTypeId,
                    quantity: item.quantity,
                    unitPrice: reservedTicketType.price,
                    subtotal,
                    attendeeData: attendeeData as Prisma.InputJsonValue,
                })
                discountCartItems.push({
                    ticketTypeId: item.ticketTypeId,
                    eventId,
                    quantity: item.quantity,
                    unitPrice: Number(reservedTicketType.price),
                    attendees: attendeeData,
                })

                cacheInvalidations.add(`${eventId}:${item.ticketTypeId}`)
            }

            if (validatedDiscountCode) {
                const minPurchase = validatedDiscountCode.minPurchase
                    ? Number(validatedDiscountCode.minPurchase)
                    : 0
                const discountValue = Number(validatedDiscountCode.value)
                const eligibleSubtotal = getDiscountEligibleSubtotal({
                    items: discountCartItems,
                    ticketTypeIds: validatedDiscountCode.ticketTypeIds,
                    validDate: validatedDiscountCode.validDate,
                    eventId: validatedDiscountCode.eventId,
                })
                // Compra mínima: con código de evento se mide sobre lo comprado de ese
                // evento (con un solo evento es igual al total, como antes).
                const minPurchaseBase = validatedDiscountCode.eventId
                    ? getDiscountEligibleSubtotal({
                        items: discountCartItems,
                        eventId: validatedDiscountCode.eventId,
                    })
                    : totalAmount

                if (minPurchase > 0 && minPurchaseBase < minPurchase) {
                    throw new Error(`Compra minima requerida: S/ ${minPurchase.toFixed(2)}`)
                }

                if (eligibleSubtotal <= 0) {
                    throw new Error("El codigo de descuento no aplica a las entradas o fecha seleccionadas")
                }

                discountAmount = calculateDiscountAmount({
                    eligibleSubtotal,
                    type: validatedDiscountCode.type,
                    value: discountValue,
                })
            }

            const finalAmount = Math.max(0, totalAmount - discountAmount)

            const newOrder = await tx.order.create({
                data: {
                    userId: user.id,
                    status: "PENDING",
                    totalAmount: finalAmount,
                    currency: "PEN",
                    provider: (() => {
                        const pm = process.env.PAYMENTS_MODE || "mock"
                        if (pm === "openpay") return "OPENPAY"
                        if (pm === "izipay") return "IZIPAY"
                        return "MOCK"
                    })(),
                    documentType: billingSnapshot.documentType,
                    buyerDocType: billingSnapshot.buyerDocType,
                    buyerDocNumber: billingSnapshot.buyerDocNumber,
                    buyerName: billingSnapshot.buyerName,
                    buyerAddress: billingSnapshot.buyerAddress,
                    buyerEmail: billingSnapshot.buyerEmail,
                    buyerPhone: billingSnapshot.buyerPhone,
                    buyerUbigeo: billingSnapshot.buyerUbigeo,
                    buyerFirstName: billingSnapshot.buyerFirstName,
                    buyerSecondName: billingSnapshot.buyerSecondName,
                    buyerLastNamePaternal: billingSnapshot.buyerLastNamePaternal,
                    buyerLastNameMaternal: billingSnapshot.buyerLastNameMaternal,
                    orderItems: {
                        create: orderItemsData,
                    },
                },
                include: {
                    orderItems: true,
                },
            })

            if (validatedDiscountCode) {
                await tx.discountUsage.create({
                    data: {
                        discountCodeId: validatedDiscountCode.id,
                        userId: user.id,
                        orderId: newOrder.id,
                        amountSaved: discountAmount,
                    },
                })
            }

            // ===== Reserva de stock (ULTIMAS escrituras antes del COMMIT) =====
            // Atomico anti-sobreventa: el UPDATE solo afecta filas con cupo. Si no
            // hay cupo (carrera con otra compra), no retorna fila -> throw -> rollback
            // de TODA la transaccion (incluida la orden recien creada). El lock de la
            // fila se sostiene solo durante estos UPDATE + COMMIT, no durante los
            // INSERT de la orden -> mayor throughput bajo concurrencia.
            for (const r of simpleReserves) {
                const reserved = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                    UPDATE "ticket_types"
                    SET "sold" = "sold" + ${r.quantity}
                    WHERE "id" = ${r.ticketTypeId}
                      AND "eventId" = ${r.eventId}
                      AND "isActive" = true
                      AND ("capacity" = 0 OR "sold" + ${r.quantity} <= "capacity")
                    RETURNING "id"
                `)

                if (!reserved[0]) {
                    throw new Error(`El tipo de entrada "${r.name}" esta agotado`)
                }

                if (limitedMembershipTypeIds.has(r.ticketTypeId)) await enforceMembershipSlotInventory(tx, r.ticketTypeId)
            }

            for (const r of dateReserves) {
                await reserveTicketTypeDateInventory(tx, {
                    ticketTypeId: r.ticketTypeId,
                    templateCapacity: r.templateCapacity,
                    reservations: r.reservations,
                    ticketLabel: r.ticketLabel,
                    requireConfigured: r.requireConfigured,
                })

                await tx.ticketType.update({
                    where: { id: r.ticketTypeId },
                    data: { sold: { increment: r.quantity } },
                })
            }

            return { order: newOrder, discountAmount }
        }, {
            maxWait: 15000,
            timeout: 20000,
        })

        await Promise.all(
            Array.from(cacheInvalidations).map((entry) => {
                const [cacheEventId, cacheTicketTypeId] = entry.split(":")
                return onTicketSold(cacheEventId, cacheTicketTypeId)
            })
        )

        // Opt-in "recordar mis datos de comprobante": guardamos los valores TAL
        // CUAL los ingresó (dirección sin componer con ubigeo, nombre desglosado)
        // para poder autorrellenar el formulario sin duplicar el ubigeo. Si destildó
        // la casilla, olvidamos cualquier perfil previo. Best-effort: nunca rompe la
        // orden ya creada. Fuera de la transacción de stock para no alargar el lock.
        try {
            if (rememberBilling) {
                const profileData = {
                    documentType: billing.documentType,
                    buyerDocType: billingSnapshot.buyerDocType,
                    buyerDocNumber: billing.buyerDocNumber,
                    buyerName: billing.buyerName ?? null,
                    buyerAddress: billing.buyerAddress ?? null,
                    buyerEmail: billing.buyerEmail ?? null,
                    buyerPhone: billing.buyerPhone ?? null,
                    buyerUbigeo: billing.buyerUbigeo ?? null,
                    buyerFirstName: billing.buyerFirstName ?? null,
                    buyerSecondName: billing.buyerSecondName ?? null,
                    buyerLastNamePaternal: billing.buyerLastNamePaternal ?? null,
                    buyerLastNameMaternal: billing.buyerLastNameMaternal ?? null,
                }
                await prisma.userBillingProfile.upsert({
                    where: { userId: user.id },
                    create: { userId: user.id, ...profileData },
                    update: profileData,
                })
            } else {
                await prisma.userBillingProfile.deleteMany({ where: { userId: user.id } })
            }
        } catch (billingProfileError) {
            console.error("No se pudo guardar el perfil de comprobante:", billingProfileError)
        }

        return NextResponse.json({
            success: true,
            data: {
                orderId: order.order.id,
                totalAmount: order.order.totalAmount,
                discountAmount: order.discountAmount,
                currency: order.order.currency,
            },
        })
    } catch (error) {
        console.error("Error creating order:", error)
        const message = (error as Error).message || "Error al crear orden"
        const isValidationError =
            message.includes("no valido") ||
            message.includes("invalid") ||
            message.includes("agotad") ||
            message.includes("disponible") ||
            message.includes("minima") ||
            message.includes("maximo") ||
            message.includes("entero") ||
            message.includes("pertenece") ||
            message.includes("dígitos") ||
            message.includes("fiscal") ||
            message.includes("Direccion") ||
            message.includes("Email") ||
            message.includes("Ubigeo") ||
            message.includes("matricula") ||
            message.includes("asistentes") ||
            message.includes("fecha") ||
            message.includes("dia") ||
            message.includes("turno") ||
            message.includes("Servilex") ||
            message.includes("por separado") ||
            message.includes("ABIO") ||
            message.includes("horario") ||
            message.includes("sede del evento")

        return NextResponse.json(
            { success: false, error: message },
            { status: isValidationError ? 400 : 500 }
        )
    }
}
