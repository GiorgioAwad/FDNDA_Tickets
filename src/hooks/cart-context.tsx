"use client"

import React, { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react"
import { useSession } from "next-auth/react"
import { buildNaturalPersonFullName, splitNaturalPersonName } from "@/lib/billing"
import { resolveBuyerDocType } from "@/lib/identity-document"

export interface CartScheduleConfig {
    dates: string[]
    shifts: string[]
    slots?: CartScheduleSlot[]
    dateAvailability?: Record<string, CartDateAvailability>
    usesDateCapacity?: boolean
    requiredDays: number | null
    requireShiftSelection: boolean
    /** Calendario cerrado: las fechas se asignan automáticamente y no se editan. */
    lockedDates?: boolean
}

export interface CartDateAvailability {
    available: number | null
    isEnabled: boolean
}

export interface CartScheduleSlot {
    date: string
    shifts: string[]
}

export interface CartScheduleSelection {
    date: string
    shift: string
}

// Membresías de natación: selección de horario semanal fijo del checkout.
// `category` (ADULTOS/NINOS) y `frequency` los elige el comprador; `hours` mapea
// id-de-grupo → "HH:MM-HH:MM" (ver lib/membership-schedule.ts).
export interface CartMembershipSchedule {
    category: string
    frequency: string
    hours: Record<string, string>
}

export interface CartAttendee {
    name: string
    firstName: string
    secondName: string
    lastNamePaternal: string
    lastNameMaternal: string
    dni: string
    matricula?: string
    // Membresías a término fijo: fecha de inicio elegida ("YYYY-MM-DD").
    membershipStartDate?: string
    scheduleSelections?: CartScheduleSelection[]
    // Membresías de natación con horario semanal fijo.
    membershipSchedule?: CartMembershipSchedule
}

export interface CartItem {
    lineKey?: string
    ticketTypeId: string
    ticketTypeName: string
    eventId: string
    eventTitle: string
    eventCategory?: "EVENTO" | "PISCINA_LIBRE" | "ACADEMIA"
    price: number
    quantity: number
    attendees: CartAttendee[]
    scheduleConfig?: CartScheduleConfig
    servilexEnabled?: boolean
    servilexIndicator?: string | null
    // Membresías a término fijo (ACADEMIA): habilitan el selector de fecha de inicio.
    monthlyClassLimit?: number | null
    membershipDurationMonths?: number | null
    // Membresías de natación con horario semanal fijo: clave del perfil + sede
    // (servilexSucursalCode del evento) para resolverlo en el checkout.
    membershipScheduleKey?: string | null
    membershipScheduleSucursal?: string | null
}

export interface BillingData {
    documentType: "BOLETA" | "FACTURA"
    buyerDocType: "1" | "6" | "4" | "7"
    buyerDocNumber: string
    buyerName: string
    buyerAddress: string
    buyerEmail: string
    buyerPhone: string
    buyerUbigeo: string
    buyerFirstName: string
    buyerSecondName: string
    buyerLastNamePaternal: string
    buyerLastNameMaternal: string
}

interface CartContextType {
    items: CartItem[]
    addItem: (item: Omit<CartItem, "attendees">) => void
    removeItem: (lineKey: string) => void
    updateQuantity: (lineKey: string, quantity: number) => void
    updateAttendee: (
        lineKey: string,
        index: number,
        field: "firstName" | "secondName" | "lastNamePaternal" | "lastNameMaternal" | "dni" | "matricula",
        value: string
    ) => void
    updateAttendeeMembershipStartDate: (
        lineKey: string,
        index: number,
        value: string
    ) => void
    updateAttendeeScheduleSelection: (
        lineKey: string,
        attendeeIndex: number,
        selectionIndex: number,
        field: "date" | "shift",
        value: string
    ) => void
    updateAttendeeMembershipSchedule: (
        lineKey: string,
        index: number,
        patch: { category?: string; frequency?: string; groupId?: string; hour?: string }
    ) => void
    billingData: BillingData
    updateBillingData: (field: keyof BillingData, value: string) => void
    prefillBillingData: (data: Partial<BillingData>) => void
    clearCart: () => void
    total: number
    itemCount: number
}

const CartContext = createContext<CartContextType | undefined>(undefined)

const DEFAULT_BILLING_DATA: BillingData = {
    documentType: "BOLETA",
    buyerDocType: "1",
    buyerDocNumber: "",
    buyerName: "",
    buyerAddress: "",
    buyerEmail: "",
    buyerPhone: "",
    buyerUbigeo: "",
    buyerFirstName: "",
    buyerSecondName: "",
    buyerLastNamePaternal: "",
    buyerLastNameMaternal: "",
}

const LEGACY_CART_KEY = "fdnda-cart"
const GUEST_CART_KEY = "fdnda-cart:guest"
const GUEST_CART_TS_KEY = `${GUEST_CART_KEY}:ts`
const GUEST_CART_TTL_MS = 60 * 60 * 1000 // 1 hour
type CartListener = () => void
const cartListeners = new Set<CartListener>()

const emitCartChange = () => {
    cartListeners.forEach((listener) => listener())
}

const getServerSnapshot = () => "[]"

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

const normalizeDates = (values: unknown): string[] => {
    if (!Array.isArray(values)) return []
    const normalized = values
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter((value) => DATE_REGEX.test(value))
    return Array.from(new Set(normalized))
}

const normalizeShifts = (values: unknown): string[] => {
    if (!Array.isArray(values)) return []
    const normalized = values
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean)
    return Array.from(new Set(normalized))
}

const normalizeScheduleSlots = (values: unknown): CartScheduleSlot[] => {
    if (!Array.isArray(values)) return []

    const byDate = new Map<string, string[]>()
    for (const value of values) {
        if (!value || typeof value !== "object") continue
        const record = value as Record<string, unknown>
        const date = typeof record.date === "string" ? record.date.trim() : ""
        if (!DATE_REGEX.test(date)) continue

        const shifts = normalizeShifts(record.shifts)
        if (shifts.length === 0) continue

        const current = byDate.get(date) ?? []
        byDate.set(date, Array.from(new Set([...current, ...shifts])))
    }

    return Array.from(byDate.entries())
        .map(([date, shifts]) => ({ date, shifts }))
        .sort((a, b) => a.date.localeCompare(b.date))
}

const getShiftOptionsForDate = (
    scheduleConfig: CartScheduleConfig | undefined,
    date: string
): string[] => {
    if (!scheduleConfig) return []
    const slot = scheduleConfig.slots?.find((entry) => entry.date === date)
    return slot?.shifts.length ? slot.shifts : scheduleConfig.shifts
}

const normalizeScheduleConfig = (input: unknown): CartScheduleConfig | undefined => {
    if (!input || typeof input !== "object") return undefined

    const record = input as Record<string, unknown>
    const requiredDaysRaw = record.requiredDays
    const requiredDaysNum =
        typeof requiredDaysRaw === "number"
            ? requiredDaysRaw
            : typeof requiredDaysRaw === "string"
              ? Number(requiredDaysRaw)
              : NaN
    const requiredDays =
        Number.isFinite(requiredDaysNum) && requiredDaysNum > 0 ? Math.floor(requiredDaysNum) : null

    const slots = normalizeScheduleSlots(record.slots)
    const dates = Array.from(new Set([...normalizeDates(record.dates), ...slots.map((slot) => slot.date)]))
    const shifts = Array.from(new Set([...normalizeShifts(record.shifts), ...slots.flatMap((slot) => slot.shifts)]))
    const requireShiftSelectionRaw = record.requireShiftSelection
    const shiftOptionalRaw = record.shiftOptional
    const requireShiftSelection =
        shifts.length === 0
            ? false
            : typeof requireShiftSelectionRaw === "boolean"
              ? requireShiftSelectionRaw
              : typeof shiftOptionalRaw === "boolean"
                ? !shiftOptionalRaw
                : true

    const dateAvailability = Object.fromEntries(
        Object.entries(
            record.dateAvailability && typeof record.dateAvailability === "object"
                ? (record.dateAvailability as Record<string, unknown>)
                : {}
        ).flatMap(([date, value]) => {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !value || typeof value !== "object") {
                return []
            }
            const availability = value as Record<string, unknown>
            const available = availability.available
            if (available !== null && (typeof available !== "number" || !Number.isFinite(available))) {
                return []
            }
            return [[date, {
                available: available === null ? null : Math.max(0, Math.floor(available)),
                isEnabled: availability.isEnabled !== false,
            }]]
        })
    )

    if (dates.length === 0 && shifts.length === 0 && requiredDays === null) {
        return undefined
    }

    return {
        dates,
        shifts,
        slots,
        dateAvailability,
        usesDateCapacity: record.usesDateCapacity === true,
        requiredDays,
        requireShiftSelection,
        lockedDates: record.lockedDates === true,
    }
}

const getRequiredScheduleSelections = (scheduleConfig?: CartScheduleConfig): number => {
    if (!scheduleConfig) return 0
    if (typeof scheduleConfig.requiredDays === "number" && scheduleConfig.requiredDays > 0) {
        return scheduleConfig.requiredDays
    }
    return scheduleConfig.dates.length > 0 ? 1 : 0
}

const createDefaultScheduleSelection = (
    scheduleConfig?: CartScheduleConfig
): CartScheduleSelection => {
    const date = scheduleConfig?.dates.length === 1 ? scheduleConfig.dates[0] : ""
    const shiftOptions = getShiftOptionsForDate(scheduleConfig, date)
    return {
        date,
        shift:
            shiftOptions.length === 1 && (scheduleConfig?.requireShiftSelection ?? true)
                ? shiftOptions[0]
                : "",
    }
}

const createEmptySelections = (
    count: number,
    scheduleConfig?: CartScheduleConfig
): CartScheduleSelection[] => {
    if (scheduleConfig?.lockedDates) {
        return scheduleConfig.dates.slice(0, count).map((date) => {
            const shiftOptions = getShiftOptionsForDate(scheduleConfig, date)
            return {
                date,
                shift:
                    shiftOptions.length === 1 && scheduleConfig.requireShiftSelection
                        ? shiftOptions[0]
                        : "",
            }
        })
    }
    return Array.from({ length: count }, () => createDefaultScheduleSelection(scheduleConfig))
}

const normalizeScheduleSelections = (
    input: unknown,
    scheduleConfig?: CartScheduleConfig
): CartScheduleSelection[] => {
    const required = getRequiredScheduleSelections(scheduleConfig)
    if (scheduleConfig?.lockedDates) {
        return createEmptySelections(required, scheduleConfig)
    }
    const rawSelections = Array.isArray(input) ? input : []
    const selections = rawSelections
        .map((entry) => {
            if (!entry || typeof entry !== "object") return { date: "", shift: "" }
            const record = entry as Record<string, unknown>
            return {
                date: typeof record.date === "string" ? record.date.trim() : "",
                shift: typeof record.shift === "string" ? record.shift.trim() : "",
            }
        })
        .slice(0, Math.max(required, rawSelections.length))

    while (selections.length < required) {
        selections.push(createDefaultScheduleSelection(scheduleConfig))
    }

    return selections
}

const normalizeMembershipSchedule = (input: unknown): CartMembershipSchedule | undefined => {
    if (!input || typeof input !== "object") return undefined
    const record = input as Record<string, unknown>
    const categoryRaw = typeof record.category === "string" ? record.category.trim() : ""
    const category = categoryRaw === "ADULTOS" || categoryRaw === "NINOS" || categoryRaw === "GENERAL" ? categoryRaw : ""
    const frequency = typeof record.frequency === "string" ? record.frequency.trim() : ""
    const hours: Record<string, string> = {}
    if (record.hours && typeof record.hours === "object") {
        for (const [key, value] of Object.entries(record.hours as Record<string, unknown>)) {
            if (typeof value === "string" && value.trim()) hours[key] = value.trim()
        }
    }
    if (!category && !frequency && Object.keys(hours).length === 0) return undefined
    return { category, frequency, hours }
}

const createEmptyAttendee = (scheduleConfig?: CartScheduleConfig): CartAttendee => {
    const requiredSelections = getRequiredScheduleSelections(scheduleConfig)
    return {
        name: "",
        firstName: "",
        secondName: "",
        lastNamePaternal: "",
        lastNameMaternal: "",
        dni: "",
        matricula: "",
        membershipStartDate: "",
        scheduleSelections: requiredSelections > 0 ? createEmptySelections(requiredSelections, scheduleConfig) : [],
    }
}

const normalizeAttendee = (input: unknown, scheduleConfig?: CartScheduleConfig): CartAttendee => {
    const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
    const rawName = typeof record.name === "string" ? record.name : ""
    const fallbackNames = splitNaturalPersonName(rawName)
    const firstName = typeof record.firstName === "string" ? record.firstName : fallbackNames.firstName
    const secondName = typeof record.secondName === "string" ? record.secondName : fallbackNames.secondName
    const lastNamePaternal =
        typeof record.lastNamePaternal === "string" ? record.lastNamePaternal : fallbackNames.lastNamePaternal
    const lastNameMaternal =
        typeof record.lastNameMaternal === "string" ? record.lastNameMaternal : fallbackNames.lastNameMaternal

    return {
        name:
            buildNaturalPersonFullName({
                firstName,
                secondName,
                lastNamePaternal,
                lastNameMaternal,
            }) || rawName,
        firstName,
        secondName,
        lastNamePaternal,
        lastNameMaternal,
        dni: typeof record.dni === "string" ? record.dni : "",
        matricula: typeof record.matricula === "string" ? record.matricula : "",
        membershipStartDate:
            typeof record.membershipStartDate === "string" ? record.membershipStartDate : "",
        scheduleSelections: normalizeScheduleSelections(record.scheduleSelections, scheduleConfig),
        membershipSchedule: normalizeMembershipSchedule(record.membershipSchedule),
    }
}

const normalizeCartItem = (input: unknown): CartItem | null => {
    if (!input || typeof input !== "object") return null

    const record = input as Record<string, unknown>
    const ticketTypeId = typeof record.ticketTypeId === "string" ? record.ticketTypeId : ""
    if (!ticketTypeId) return null
    const lineKey =
        typeof record.lineKey === "string" && record.lineKey.trim()
            ? record.lineKey.trim()
            : ticketTypeId

    const quantityRaw =
        typeof record.quantity === "number"
            ? record.quantity
            : typeof record.quantity === "string"
              ? Number(record.quantity)
              : 1
    const quantity = Number.isFinite(quantityRaw) && quantityRaw > 0 ? Math.floor(quantityRaw) : 1
    const eventCategory =
        record.eventCategory === "EVENTO" ||
        record.eventCategory === "PISCINA_LIBRE" ||
        record.eventCategory === "ACADEMIA"
            ? record.eventCategory
            : undefined
    const parsedScheduleConfig = normalizeScheduleConfig(record.scheduleConfig)
    // Migra carritos creados antes de que existiera `lockedDates`: en academia,
    // un calendario sin turnos representa las clases fijas del paquete.
    const inferLockedAcademiaDates =
        eventCategory === "ACADEMIA" &&
        Boolean(parsedScheduleConfig?.dates.length) &&
        parsedScheduleConfig?.shifts.length === 0 &&
        parsedScheduleConfig.requiredDays === null
    const scheduleConfig = parsedScheduleConfig
        ? {
              ...parsedScheduleConfig,
              lockedDates: parsedScheduleConfig.lockedDates || inferLockedAcademiaDates,
              requiredDays: inferLockedAcademiaDates
                  ? parsedScheduleConfig.dates.length
                  : parsedScheduleConfig.requiredDays,
          }
        : undefined

    const rawAttendees = Array.isArray(record.attendees) ? record.attendees : []
    const attendees = rawAttendees
        .slice(0, quantity)
        .map((attendee) => normalizeAttendee(attendee, scheduleConfig))

    while (attendees.length < quantity) {
        attendees.push(createEmptyAttendee(scheduleConfig))
    }

    const priceRaw =
        typeof record.price === "number"
            ? record.price
            : typeof record.price === "string"
              ? Number(record.price)
              : 0
    return {
        lineKey,
        ticketTypeId,
        ticketTypeName: typeof record.ticketTypeName === "string" ? record.ticketTypeName : "",
        eventId: typeof record.eventId === "string" ? record.eventId : "",
        eventTitle: typeof record.eventTitle === "string" ? record.eventTitle : "",
        eventCategory,
        price: Number.isFinite(priceRaw) ? priceRaw : 0,
        quantity,
        attendees,
        scheduleConfig,
        servilexEnabled: Boolean(record.servilexEnabled),
        servilexIndicator:
            typeof record.servilexIndicator === "string" ? record.servilexIndicator : null,
        monthlyClassLimit:
            typeof record.monthlyClassLimit === "number" ? record.monthlyClassLimit : null,
        membershipDurationMonths:
            typeof record.membershipDurationMonths === "number" ? record.membershipDurationMonths : null,
        membershipScheduleKey:
            typeof record.membershipScheduleKey === "string" ? record.membershipScheduleKey : null,
        membershipScheduleSucursal:
            typeof record.membershipScheduleSucursal === "string" ? record.membershipScheduleSucursal : null,
    }
}

const getCartItemKey = (item: Pick<CartItem, "lineKey" | "ticketTypeId">): string =>
    item.lineKey || item.ticketTypeId

const parseCartItems = (value: string): CartItem[] => {
    try {
        const parsed = JSON.parse(value) as unknown
        if (!Array.isArray(parsed)) return []
        return parsed
            .map((item) => normalizeCartItem(item))
            .filter((item): item is CartItem => Boolean(item))
    } catch {
        return []
    }
}

export function CartProvider({ children }: { children: React.ReactNode }) {
    const { data: session, status } = useSession()
    const userKey = session?.user?.id || session?.user?.email || null
    const cartKey = userKey ? `fdnda-cart:${userKey}` : GUEST_CART_KEY

    const getSnapshot = useCallback(() => {
        if (typeof window === "undefined") return "[]"

        // Check TTL for guest cart
        if (cartKey === GUEST_CART_KEY) {
            const ts = window.localStorage.getItem(GUEST_CART_TS_KEY)
            if (ts && Date.now() - Number(ts) > GUEST_CART_TTL_MS) {
                window.localStorage.removeItem(GUEST_CART_KEY)
                window.localStorage.removeItem(GUEST_CART_TS_KEY)
                window.localStorage.removeItem(`${GUEST_CART_KEY}:billing`)
                return "[]"
            }
        }

        return window.localStorage.getItem(cartKey) ?? "[]"
    }, [cartKey])

    const subscribe = useCallback((listener: CartListener) => {
        cartListeners.add(listener)

        if (typeof window !== "undefined") {
            const handler = (event: StorageEvent) => {
                if (event.key === cartKey) {
                    listener()
                }
            }
            window.addEventListener("storage", handler)
            return () => {
                cartListeners.delete(listener)
                window.removeEventListener("storage", handler)
            }
        }

        return () => {
            cartListeners.delete(listener)
        }
    }, [cartKey])

    const rawItems = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
    const items = useMemo(() => parseCartItems(rawItems), [rawItems])

    useEffect(() => {
        if (typeof window === "undefined") return
        if (status !== "authenticated" || !userKey) return

        const authenticatedCartKey = `fdnda-cart:${userKey}`
        const authenticatedBillingKey = `${authenticatedCartKey}:billing`

        // Migrate guest cart items
        const guestItems = window.localStorage.getItem(GUEST_CART_KEY)
        if (guestItems && guestItems !== "[]") {
            const existingUserItems = window.localStorage.getItem(authenticatedCartKey)
            if (!existingUserItems || existingUserItems === "[]") {
                window.localStorage.setItem(authenticatedCartKey, guestItems)
            } else {
                const userParsed = parseCartItems(existingUserItems)
                const guestParsed = parseCartItems(guestItems)
                const userTicketIds = new Set(userParsed.map((i) => getCartItemKey(i)))
                const merged = [
                    ...userParsed,
                    ...guestParsed.filter((g) => !userTicketIds.has(getCartItemKey(g)))
                ]
                window.localStorage.setItem(authenticatedCartKey, JSON.stringify(merged))
            }
            window.localStorage.removeItem(GUEST_CART_KEY)
        }

        // Migrate guest billing data
        const guestBillingKey = `${GUEST_CART_KEY}:billing`
        const guestBilling = window.localStorage.getItem(guestBillingKey)
        if (guestBilling) {
            if (!window.localStorage.getItem(authenticatedBillingKey)) {
                window.localStorage.setItem(authenticatedBillingKey, guestBilling)
            }
            window.localStorage.removeItem(guestBillingKey)
        }

        // Clean up legacy key
        if (window.localStorage.getItem(LEGACY_CART_KEY)) {
            window.localStorage.removeItem(LEGACY_CART_KEY)
        }

        emitCartChange()
    }, [status, userKey])

    const updateItems = (updater: (current: CartItem[]) => CartItem[]) => {
        if (typeof window === "undefined") return
        if (!cartKey) return
        const current = parseCartItems(window.localStorage.getItem(cartKey) ?? "[]")
        const next = updater(current)
        window.localStorage.setItem(cartKey, JSON.stringify(next))
        // Refresh TTL timestamp for guest cart
        if (cartKey === GUEST_CART_KEY && next.length > 0) {
            window.localStorage.setItem(GUEST_CART_TS_KEY, String(Date.now()))
        }
        emitCartChange()
    }

    const addItem = (newItem: Omit<CartItem, "attendees">) => {
        updateItems((current) => {
            const targetKey = getCartItemKey(newItem)
            const existing = current.find((i) => getCartItemKey(i) === targetKey)
            if (existing) {
                const scheduleConfig = newItem.scheduleConfig ?? existing.scheduleConfig
                const newQuantity = existing.quantity + newItem.quantity
                const attendees = existing.attendees.map((attendee) =>
                    normalizeAttendee(attendee, scheduleConfig)
                )
                if (newQuantity > attendees.length) {
                    for (let i = attendees.length; i < newQuantity; i++) {
                        attendees.push(createEmptyAttendee(scheduleConfig))
                    }
                } else if (newQuantity < attendees.length) {
                    attendees.length = newQuantity
                }

                return current.map((i) =>
                    getCartItemKey(i) === targetKey
                        ? { ...i, quantity: newQuantity, attendees, scheduleConfig }
                        : i
                )
            }

            const attendees = Array.from(
                { length: newItem.quantity },
                () => createEmptyAttendee(newItem.scheduleConfig)
            )
            return [...current, { ...newItem, attendees }]
        })
    }

    const removeItem = (lineKey: string) => {
        updateItems((current) => current.filter((i) => getCartItemKey(i) !== lineKey))
    }

    const updateQuantity = (lineKey: string, quantity: number) => {
        if (quantity <= 0) {
            removeItem(lineKey)
            return
        }

        updateItems((current) =>
            current.map((item) => {
                if (getCartItemKey(item) === lineKey) {
                    const attendees = [...item.attendees]
                    if (quantity > attendees.length) {
                        for (let i = attendees.length; i < quantity; i++) {
                            attendees.push(createEmptyAttendee(item.scheduleConfig))
                        }
                    } else if (quantity < attendees.length) {
                        attendees.length = quantity
                    }
                    return { ...item, quantity, attendees }
                }
                return item
            })
        )
    }

    const updateAttendee = (
        lineKey: string,
        index: number,
        field: "firstName" | "secondName" | "lastNamePaternal" | "lastNameMaternal" | "dni" | "matricula",
        value: string
    ) => {
        updateItems((current) =>
            current.map((item) => {
                if (getCartItemKey(item) === lineKey) {
                    const newAttendees = [...item.attendees]
                    if (newAttendees[index]) {
                        const updatedAttendee = { ...newAttendees[index], [field]: value }
                        newAttendees[index] = {
                            ...updatedAttendee,
                            name: buildNaturalPersonFullName({
                                firstName: updatedAttendee.firstName,
                                secondName: updatedAttendee.secondName,
                                lastNamePaternal: updatedAttendee.lastNamePaternal,
                                lastNameMaternal: updatedAttendee.lastNameMaternal,
                            }),
                        }
                    }
                    return { ...item, attendees: newAttendees }
                }
                return item
            })
        )
    }

    const updateAttendeeMembershipStartDate = (
        lineKey: string,
        index: number,
        value: string
    ) => {
        updateItems((current) =>
            current.map((item) => {
                if (getCartItemKey(item) === lineKey) {
                    const newAttendees = [...item.attendees]
                    if (newAttendees[index]) {
                        newAttendees[index] = {
                            ...newAttendees[index],
                            membershipStartDate: value,
                        }
                    }
                    return { ...item, attendees: newAttendees }
                }
                return item
            })
        )
    }

    const updateAttendeeScheduleSelection = (
        lineKey: string,
        attendeeIndex: number,
        selectionIndex: number,
        field: "date" | "shift",
        value: string
    ) => {
        updateItems((current) =>
            current.map((item) => {
                if (getCartItemKey(item) !== lineKey) return item

                const attendees = [...item.attendees]
                const attendee = attendees[attendeeIndex]
                if (!attendee) return item

                const selectionCount = Math.max(
                    getRequiredScheduleSelections(item.scheduleConfig),
                    selectionIndex + 1
                )
                const scheduleSelections = [
                    ...(attendee.scheduleSelections ?? createEmptySelections(selectionCount, item.scheduleConfig)),
                ]
                while (scheduleSelections.length < selectionCount) {
                    scheduleSelections.push(createDefaultScheduleSelection(item.scheduleConfig))
                }

                const target = scheduleSelections[selectionIndex] ?? { date: "", shift: "" }
                const nextSelection = {
                    ...target,
                    [field]: value,
                }
                if (
                    field === "date" &&
                    nextSelection.shift &&
                    !getShiftOptionsForDate(item.scheduleConfig, value).includes(nextSelection.shift)
                ) {
                    nextSelection.shift = ""
                }
                scheduleSelections[selectionIndex] = {
                    ...nextSelection,
                }

                attendees[attendeeIndex] = {
                    ...attendee,
                    scheduleSelections,
                }
                return {
                    ...item,
                    attendees,
                }
            })
        )
    }

    const updateAttendeeMembershipSchedule = (
        lineKey: string,
        index: number,
        patch: { category?: string; frequency?: string; groupId?: string; hour?: string }
    ) => {
        updateItems((current) =>
            current.map((item) => {
                if (getCartItemKey(item) !== lineKey) return item
                const attendees = [...item.attendees]
                const attendee = attendees[index]
                if (!attendee) return item

                const prev = attendee.membershipSchedule ?? { category: "", frequency: "", hours: {} }
                let category = prev.category
                let frequency = prev.frequency
                let hours = { ...prev.hours }
                // Cambiar de categoría reinicia frecuencia + horas (cambian las opciones).
                if (typeof patch.category === "string" && patch.category !== prev.category) {
                    category = patch.category
                    frequency = ""
                    hours = {}
                }
                // Cambiar de frecuencia limpia las horas (los grupos difieren).
                if (typeof patch.frequency === "string" && patch.frequency !== frequency) {
                    frequency = patch.frequency
                    hours = {}
                }
                if (patch.groupId) {
                    // Una hora puede traer su categoría/frecuencia (PLATA fija LV).
                    if (typeof patch.category === "string") category = patch.category
                    if (typeof patch.frequency === "string") frequency = patch.frequency
                    hours[patch.groupId] = patch.hour ?? ""
                } else if (typeof patch.category !== "string" && typeof patch.frequency !== "string") {
                    return item
                }

                attendees[index] = { ...attendee, membershipSchedule: { category, frequency, hours } }
                return { ...item, attendees }
            })
        )
    }

    const billingKey = cartKey ? `${cartKey}:billing` : null

    const getBillingSnapshot = useCallback(() => {
        if (typeof window === "undefined") return JSON.stringify(DEFAULT_BILLING_DATA)
        if (!billingKey) return JSON.stringify(DEFAULT_BILLING_DATA)
        return window.localStorage.getItem(billingKey) ?? JSON.stringify(DEFAULT_BILLING_DATA)
    }, [billingKey])

    const rawBilling = useSyncExternalStore(subscribe, getBillingSnapshot, () => JSON.stringify(DEFAULT_BILLING_DATA))
    const billingData = useMemo<BillingData>(() => {
        try {
            const parsed = JSON.parse(rawBilling)
            return {
                documentType: parsed.documentType === "FACTURA" ? "FACTURA" : "BOLETA",
                buyerDocType: resolveBuyerDocType(parsed.documentType, parsed.buyerDocType),
                buyerDocNumber: typeof parsed.buyerDocNumber === "string" ? parsed.buyerDocNumber : "",
                buyerName: typeof parsed.buyerName === "string" ? parsed.buyerName : "",
                buyerAddress: typeof parsed.buyerAddress === "string" ? parsed.buyerAddress : "",
                buyerEmail: typeof parsed.buyerEmail === "string" ? parsed.buyerEmail : "",
                buyerPhone: typeof parsed.buyerPhone === "string" ? parsed.buyerPhone : "",
                buyerUbigeo: typeof parsed.buyerUbigeo === "string" ? parsed.buyerUbigeo : "",
                buyerFirstName: typeof parsed.buyerFirstName === "string" ? parsed.buyerFirstName : "",
                buyerSecondName: typeof parsed.buyerSecondName === "string" ? parsed.buyerSecondName : "",
                buyerLastNamePaternal: typeof parsed.buyerLastNamePaternal === "string" ? parsed.buyerLastNamePaternal : "",
                buyerLastNameMaternal: typeof parsed.buyerLastNameMaternal === "string" ? parsed.buyerLastNameMaternal : "",
            }
        } catch {
            return DEFAULT_BILLING_DATA
        }
    }, [rawBilling])

    const updateBillingData = (field: keyof BillingData, value: string) => {
        if (typeof window === "undefined") return
        if (!billingKey) return
        const current = JSON.parse(window.localStorage.getItem(billingKey) ?? JSON.stringify(DEFAULT_BILLING_DATA))
        const updated = { ...current, [field]: value }
        // Reset doc number and address when switching document type
        if (field === "documentType") {
            updated.buyerDocType = value === "FACTURA" ? "6" : "1"
            updated.buyerDocNumber = ""
            updated.buyerName = ""
            updated.buyerAddress = ""
            updated.buyerFirstName = ""
            updated.buyerSecondName = ""
            updated.buyerLastNamePaternal = ""
            updated.buyerLastNameMaternal = ""
        }
        if (field === "buyerDocType") {
            updated.buyerDocType = resolveBuyerDocType(current.documentType, value)
            updated.buyerDocNumber = ""
        }
        window.localStorage.setItem(billingKey, JSON.stringify(updated))
        emitCartChange()
    }

    // Rellena varios campos de una sola escritura (p. ej. autorrelleno desde el
    // perfil guardado). No aplica el reseteo de documentType de updateBillingData.
    const prefillBillingData = (data: Partial<BillingData>) => {
        if (typeof window === "undefined") return
        if (!billingKey) return
        const current = JSON.parse(
            window.localStorage.getItem(billingKey) ?? JSON.stringify(DEFAULT_BILLING_DATA)
        )
        const updated = { ...current, ...data }
        window.localStorage.setItem(billingKey, JSON.stringify(updated))
        emitCartChange()
    }

    const clearCart = () => {
        if (typeof window === "undefined") return
        if (!cartKey) return
        window.localStorage.setItem(cartKey, "[]")
        if (billingKey) {
            window.localStorage.removeItem(billingKey)
        }
        emitCartChange()
    }

    const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0)
    const itemCount = items.reduce((sum, item) => sum + item.quantity, 0)

    return (
        <CartContext.Provider
            value={{
                items,
                addItem,
                removeItem,
                updateQuantity,
                updateAttendee,
                updateAttendeeMembershipStartDate,
                updateAttendeeScheduleSelection,
                updateAttendeeMembershipSchedule,
                billingData,
                updateBillingData,
                prefillBillingData,
                clearCart,
                total,
                itemCount,
            }}
        >
            {children}
        </CartContext.Provider>
    )
}

export function useCart() {
    const context = useContext(CartContext)
    if (context === undefined) {
        return {
            items: [],
            addItem: () => {},
            removeItem: () => {},
            updateQuantity: () => {},
            updateAttendee: () => {},
            updateAttendeeMembershipStartDate: () => {},
            updateAttendeeScheduleSelection: () => {},
            updateAttendeeMembershipSchedule: () => {},
            billingData: DEFAULT_BILLING_DATA,
            updateBillingData: () => {},
            prefillBillingData: () => {},
            clearCart: () => {},
            total: 0,
            itemCount: 0,
        }
    }
    return context
}
