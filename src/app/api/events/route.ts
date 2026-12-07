import { NextRequest, NextResponse } from "next/server"
import { randomBytes } from "crypto"
import { prisma } from "@/lib/prisma"
import { getCurrentUser, hasRole } from "@/lib/auth"
import { parseDateOnly } from "@/lib/utils"
import { getCachedPublishedEvents } from "@/lib/cached-queries"
import { getAbioEventSucursalByCode, getDefaultAbioEventSucursal } from "@/lib/abio-sucursales"
import { eventSiteNeedsReview } from "@/lib/ticket-site"
import { normalizeRichTextForDb } from "@/lib/sanitize-rich-text"
import slugify from "slugify"
import { EventCategory, EventVisibility, EventTicketLayout, Prisma } from "@prisma/client"

function generateAccessToken(): string {
    return randomBytes(24).toString("base64url")
}
export const runtime = "nodejs"

const PUBLIC_CACHE_CONTROL = "public, s-maxage=60, stale-while-revalidate=300"

type TicketTypePayload = {
    name: string
    price: number | string
    capacity: number | string
    isPackage?: boolean
    packageDaysCount?: number | string | null
    validDays?: unknown
    servilexEnabled?: boolean
    servilexIndicator?: string | null
    servilexSucursalCode?: string | null
    servilexServiceCode?: string | null
    servilexDisciplineCode?: string | null
    servilexScheduleCode?: string | null
    servilexPoolCode?: string | null
    servilexExtraConfig?: unknown
}

type EventDayPayload = {
    date: string | Date
    openTime: string
    closeTime: string
    capacity: number | string
}

type EventPayload = {
    title: string
    description: string
    location: string
    venue: string
    servilexSucursalCode?: string | null
    startDate: string | Date
    endDate: string | Date
    mode: "RANGE" | "DAYS"
    category?: EventCategory
    advanceAmount?: number | string
    academiaWeeklyFrequency?: number | string | null
    isPublished?: boolean
    visibility?: EventVisibility
    bannerUrl?: string
    discipline?: string
    ticketLayout?: EventTicketLayout
    membershipStartFixed?: string | null
    membershipStartMin?: string | null
    membershipStartMax?: string | null
    ticketTypes?: TicketTypePayload[]
    eventDays?: EventDayPayload[]
}

// GET /api/events - List events (public or admin)
export async function GET(request: NextRequest) {
    try {
        const { searchParams } = new URL(request.url)
        const isAdmin = searchParams.get("admin") === "true"

        // If admin request, verify role
        if (isAdmin) {
            const user = await getCurrentUser()
            if (!user || !hasRole(user.role, "ADMIN")) {
                return NextResponse.json(
                    { success: false, error: "No autorizado" },
                    { status: 401 }
                )
            }

            // Admin: fetch fresh data (no cache)
            const events = await prisma.event.findMany({
                include: {
                    ticketTypes: true,
                    eventDays: {
                        select: { id: true, date: true },
                        orderBy: { date: "asc" },
                    },
                    _count: {
                        select: { tickets: true },
                    },
                },
                orderBy: { startDate: "asc" },
            })

            return NextResponse.json({
                success: true,
                data: events,
            })
        }

        // Public: use cached data
        const cachedEvents = await getCachedPublishedEvents()

        return NextResponse.json({
            success: true,
            data: cachedEvents,
        }, {
            headers: {
                "Cache-Control": PUBLIC_CACHE_CONTROL,
            },
        })
    } catch (error) {
        console.error("Error fetching events:", error)
        return NextResponse.json(
            { success: false, error: "Error al obtener eventos" },
            { status: 500 }
        )
    }
}

// POST /api/events - Create event (Admin only)
export async function POST(request: NextRequest) {
    try {
        const user = await getCurrentUser()

        if (!user || !hasRole(user.role, "ADMIN")) {
            return NextResponse.json(
                { success: false, error: "No autorizado" },
                { status: 401 }
            )
        }

        const body = await request.json() as EventPayload
        const {
            title,
            description,
            location,
            servilexSucursalCode,
            startDate,
            endDate,
            mode,
            category,
            advanceAmount,
            academiaWeeklyFrequency,
            isPublished,
            visibility,
            bannerUrl,
            discipline,
            ticketLayout,
            membershipStartFixed,
            membershipStartMin,
            membershipStartMax,
            ticketTypes, // Optional array of ticket types to create
            eventDays,   // Optional array of days to create
        } = body
        const resolvedTicketLayout: EventTicketLayout = ticketLayout === "PLANS" ? "PLANS" : "LIST"
        // Fechas de inicio de membresía (@db.Date). "" / null = sin valor.
        const parseMembershipDate = (value: string | null | undefined): Date | null => {
            if (!value) return null
            const parsed = parseDateOnly(value)
            return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null
        }
        const parsedAdvanceAmount = Number(advanceAmount || 0)
        const parsedAcademiaWeeklyFrequency = (() => {
            if (academiaWeeklyFrequency === undefined || academiaWeeklyFrequency === null || academiaWeeklyFrequency === "") {
                return null
            }
            const n = Number(academiaWeeklyFrequency)
            if (!Number.isFinite(n) || n < 1 || n > 7) return null
            return Math.floor(n)
        })()
        const resolvedVisibility: EventVisibility = visibility === "PRIVATE" ? "PRIVATE" : "PUBLIC"
        const accessToken = resolvedVisibility === "PRIVATE" ? generateAccessToken() : null
        const selectedSucursal = getAbioEventSucursalByCode(servilexSucursalCode)
        if (servilexSucursalCode !== undefined && !selectedSucursal) {
            return NextResponse.json(
                { success: false, error: "Sede ABIO invalida" },
                { status: 400 }
            )
        }
        const resolvedSucursal = selectedSucursal || getDefaultAbioEventSucursal()
        if (eventSiteNeedsReview({ servilexSucursalCode: resolvedSucursal.code, location })) {
            return NextResponse.json(
                { success: false, error: "La ubicación y el código ABIO corresponden a sedes distintas." },
                { status: 400 }
            )
        }

        if (!Number.isFinite(parsedAdvanceAmount) || parsedAdvanceAmount < 0) {
            return NextResponse.json(
                { success: false, error: "El adelanto debe ser un monto valido." },
                { status: 400 }
            )
        }

        // Generate slug
        let slug = slugify(title, { lower: true, strict: true })

        // Ensure unique slug
        let count = 0
        while (await prisma.event.findUnique({ where: { slug } })) {
            count++
            slug = `${slugify(title, { lower: true, strict: true })}-${count}`
        }

        // Create event with nested relations if provided
        const event = await prisma.event.create({
            data: {
                title,
                slug,
                description: normalizeRichTextForDb(description),
                location,
                venue: resolvedSucursal.name,
                servilexSucursalCode: resolvedSucursal.code,
                startDate: parseDateOnly(startDate),
                endDate: parseDateOnly(endDate),
                mode,
                category: category || "EVENTO",
                advanceAmount: parsedAdvanceAmount,
                academiaWeeklyFrequency: parsedAcademiaWeeklyFrequency,
                isPublished,
                visibility: resolvedVisibility,
                accessToken,
                bannerUrl,
                discipline,
                membershipStartFixed: parseMembershipDate(membershipStartFixed),
                membershipStartMin: parseMembershipDate(membershipStartMin),
                membershipStartMax: parseMembershipDate(membershipStartMax),
                ticketLayout: resolvedTicketLayout,
                createdBy: user.id,
                ticketTypes: ticketTypes
                    ? {
                        create: ticketTypes.map((ticketType) => {
                            const packageDaysCountRaw = ticketType.packageDaysCount
                            const packageDaysCount =
                                packageDaysCountRaw === undefined ||
                                    packageDaysCountRaw === null ||
                                    packageDaysCountRaw === ""
                                    ? null
                                    : Number(packageDaysCountRaw)

                            return {
                                name: ticketType.name,
                                price: Number(ticketType.price),
                                capacity: Number(ticketType.capacity),
                                isPackage: ticketType.isPackage || false,
                                packageDaysCount: Number.isNaN(packageDaysCount)
                                    ? null
                                    : packageDaysCount,
                                validDays: ticketType.validDays || [],
                                servilexEnabled: Boolean(ticketType.servilexEnabled),
                                servilexIndicator: ticketType.servilexIndicator || "AC",
                                servilexSucursalCode: resolvedSucursal.code,
                                servilexServiceCode: ticketType.servilexServiceCode || null,
                                servilexDisciplineCode: ticketType.servilexDisciplineCode || null,
                                servilexScheduleCode: ticketType.servilexScheduleCode || null,
                                servilexPoolCode: ticketType.servilexPoolCode || null,
                                servilexExtraConfig:
                                    ticketType.servilexExtraConfig &&
                                    typeof ticketType.servilexExtraConfig === "object" &&
                                    !Array.isArray(ticketType.servilexExtraConfig)
                                        ? ticketType.servilexExtraConfig
                                        : Prisma.JsonNull,
                            }
                        }),
                    }
                    : undefined,
                eventDays: eventDays
                    ? {
                        create: eventDays.map((day) => ({
                            date: parseDateOnly(day.date),
                            openTime: day.openTime,
                            closeTime: day.closeTime,
                            capacity: Number(day.capacity),
                        })),
                    }
                    : undefined,
            },
            include: {
                ticketTypes: true,
                eventDays: true,
            },
        })

        return NextResponse.json({
            success: true,
            data: event,
        })
    } catch (error) {
        console.error("Error creating event:", error)
        return NextResponse.json(
            { success: false, error: "Error al crear evento" },
            { status: 500 }
        )
    }
}

