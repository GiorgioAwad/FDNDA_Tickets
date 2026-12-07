import { NextRequest, NextResponse } from "next/server"
import { randomBytes } from "crypto"
import { prisma } from "@/lib/prisma"
import { getCurrentUser, hasRole } from "@/lib/auth"
import { parseDateOnly } from "@/lib/utils"
import { getCachedEventWithTicketTypes, onEventUpdated } from "@/lib/cached-queries"
import { getAbioEventSucursalByCode } from "@/lib/abio-sucursales"
import { eventSiteNeedsReview } from "@/lib/ticket-site"
import { normalizeRichTextForDb } from "@/lib/sanitize-rich-text"
import { EventCategory, EventVisibility } from "@prisma/client"
export const runtime = "nodejs"

const PUBLIC_CACHE_CONTROL = "public, s-maxage=60, stale-while-revalidate=300"

// Este GET es publico (sin auth) y ademas se cachea en el CDN, asi que nunca
// puede devolver accessToken: es el secreto que abre los eventos PRIVATE. Lo
// quitamos aca y no solo en cached-queries porque (a) el fallback a DB directa
// devuelve el evento entero y (b) las entradas ya guardadas en Redis todavia
// traen el token hasta que expiran.
function withoutAccessToken<T extends object>(data: T): Omit<T, "accessToken"> {
    const { accessToken: _accessToken, ...rest } = data as T & { accessToken?: unknown }
    return rest as Omit<T, "accessToken">
}

// GET /api/events/[id] - Get event details
export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { id } = await params
        const { searchParams } = new URL(request.url)
        const skipCache = searchParams.get("fresh") === "true"

        // Para requests públicos, usar cache
        if (!skipCache) {
            const cachedEvent = await getCachedEventWithTicketTypes(id)
            if (cachedEvent) {
                return NextResponse.json({
                    success: true,
                    data: withoutAccessToken(cachedEvent),
                }, {
                    headers: {
                        "Cache-Control": PUBLIC_CACHE_CONTROL,
                    },
                })
            }
        }

        // Fallback a DB directa
        const event = await prisma.event.findUnique({
            where: { id },
            include: {
                ticketTypes: {
                    where: { isActive: true },
                    orderBy: { sortOrder: "asc" },
                },
                eventDays: {
                    orderBy: { date: "asc" },
                },
            },
        })

        if (!event) {
            return NextResponse.json(
                { success: false, error: "Evento no encontrado" },
                { status: 404 }
            )
        }

        return NextResponse.json({
            success: true,
            data: withoutAccessToken(event),
        }, {
            headers: {
                "Cache-Control": skipCache ? "no-store" : PUBLIC_CACHE_CONTROL,
            },
        })
    } catch (error) {
        console.error("Error fetching event:", error)
        return NextResponse.json(
            { success: false, error: "Error al obtener evento" },
            { status: 500 }
        )
    }
}

// PUT /api/events/[id] - Update event (Admin only)
export async function PUT(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const user = await getCurrentUser()

        if (!user || !hasRole(user.role, "ADMIN")) {
            return NextResponse.json(
                { success: false, error: "No autorizado" },
                { status: 401 }
            )
        }

        const { id } = await params
        const body = await request.json()

        // Extract fields to update
        const {
            title,
            description,
            location,
            venue,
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
        } = body as {
            title?: string
            description?: string
            location?: string
            venue?: string
            servilexSucursalCode?: string | null
            startDate?: string | Date
            endDate?: string | Date
            mode?: string
            category?: EventCategory
            advanceAmount?: number | string
            academiaWeeklyFrequency?: number | string | null
            isPublished?: boolean
            visibility?: EventVisibility
            bannerUrl?: string
            discipline?: string
            ticketLayout?: "LIST" | "PLANS"
            membershipStartFixed?: string | null
            membershipStartMin?: string | null
            membershipStartMax?: string | null
        }
        // Fechas de inicio de membresía (@db.Date). "" o null limpian el campo;
        // undefined no lo toca. parseDateOnly normaliza "YYYY-MM-DD".
        const parseMembershipDate = (value: string | null | undefined): Date | null | undefined => {
            if (value === undefined) return undefined
            if (!value) return null
            const parsed = parseDateOnly(value)
            return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null
        }
        const parsedMembershipStartFixed = parseMembershipDate(membershipStartFixed)
        const parsedMembershipStartMin = parseMembershipDate(membershipStartMin)
        const parsedMembershipStartMax = parseMembershipDate(membershipStartMax)
        const resolvedTicketLayout =
            ticketLayout === undefined ? undefined : ticketLayout === "PLANS" ? "PLANS" : "LIST"

        const parsedStartDate = startDate ? parseDateOnly(startDate) : undefined
        const parsedEndDate = endDate ? parseDateOnly(endDate) : undefined

        if (parsedStartDate && Number.isNaN(parsedStartDate.getTime())) {
            return NextResponse.json(
                { success: false, error: "Fecha de inicio inválida" },
                { status: 400 }
            )
        }

        if (parsedEndDate && Number.isNaN(parsedEndDate.getTime())) {
            return NextResponse.json(
                { success: false, error: "Fecha de fin inválida" },
                { status: 400 }
            )
        }

        if (parsedStartDate && parsedEndDate && parsedStartDate > parsedEndDate) {
            return NextResponse.json(
                { success: false, error: "La fecha de fin no puede ser anterior a la fecha de inicio" },
                { status: 400 }
            )
        }

        const parsedAdvanceAmount =
            advanceAmount === undefined || advanceAmount === null || advanceAmount === ""
                ? undefined
                : Number(advanceAmount)

        if (
            parsedAdvanceAmount !== undefined &&
            (!Number.isFinite(parsedAdvanceAmount) || parsedAdvanceAmount < 0)
        ) {
            return NextResponse.json(
                { success: false, error: "El adelanto debe ser un monto valido." },
                { status: 400 }
            )
        }

        let parsedAcademiaWeeklyFrequency: number | null | undefined = undefined
        if (academiaWeeklyFrequency !== undefined) {
            if (academiaWeeklyFrequency === null || academiaWeeklyFrequency === "") {
                parsedAcademiaWeeklyFrequency = null
            } else {
                const n = Number(academiaWeeklyFrequency)
                if (!Number.isFinite(n) || n < 1 || n > 7) {
                    return NextResponse.json(
                        { success: false, error: "Frecuencia semanal de academia invalida (1-7)" },
                        { status: 400 }
                    )
                }
                parsedAcademiaWeeklyFrequency = Math.floor(n)
            }
        }

        let tokenPatch: { accessToken?: string } = {}
        if (visibility === "PRIVATE") {
            const existing = await prisma.event.findUnique({
                where: { id },
                select: { accessToken: true },
            })
            if (!existing?.accessToken) {
                tokenPatch = { accessToken: randomBytes(24).toString("base64url") }
            }
        }

        const selectedSucursal =
            servilexSucursalCode !== undefined
                ? getAbioEventSucursalByCode(servilexSucursalCode)
                : null

        if (servilexSucursalCode !== undefined && !selectedSucursal) {
            return NextResponse.json(
                { success: false, error: "Sede ABIO invalida" },
                { status: 400 }
            )
        }

        const result = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "events" WHERE "id" = ${id} FOR UPDATE`
            const current = await tx.event.findUnique({
                where: { id },
                select: { servilexSucursalCode: true, venue: true, location: true },
            })
            if (!current) return { error: "Evento no encontrado", status: 404 } as const

            const changesSucursal = selectedSucursal && selectedSucursal.code !== current.servilexSucursalCode
            // Enviar el mismo código en el formulario no debe renombrar la sede
            // histórica de un evento al editar otros datos.
            const nextVenue = changesSucursal ? selectedSucursal.name : selectedSucursal ? undefined : venue?.trim()
            const changesVenue = nextVenue !== undefined && nextVenue !== current.venue
            const changesLocation = location !== undefined && location !== current.location
            if ((changesSucursal || changesVenue || changesLocation) && eventSiteNeedsReview({
                venue: nextVenue ?? current.venue,
                location: location ?? current.location,
                servilexSucursalCode: selectedSucursal?.code ?? current.servilexSucursalCode,
            })) {
                return { error: "La sede o ubicación y su código ABIO corresponden a sedes distintas.", status: 400 } as const
            }
            if (changesSucursal || changesVenue) {
                const [orderItem, ticket] = await Promise.all([
                    tx.orderItem.findFirst({ where: { ticketType: { eventId: id } }, select: { id: true } }),
                    tx.ticket.findFirst({ where: { eventId: id }, select: { id: true } }),
                ])
                if (orderItem || ticket) {
                    return {
                        error: "Este evento ya tiene órdenes o entradas emitidas. Usa el cambio de sede individual desde el carné cuando corresponda.",
                        status: 409,
                    } as const
                }
            }

            const event = await tx.event.update({
                where: { id },
                data: {
                    title,
                    description: description !== undefined ? normalizeRichTextForDb(description) : undefined,
                    location,
                    venue: nextVenue,
                    servilexSucursalCode: selectedSucursal ? selectedSucursal.code : undefined,
                    startDate: parsedStartDate,
                    endDate: parsedEndDate,
                    mode: mode as "RANGE" | "DAYS" | undefined,
                    category: category || undefined,
                    advanceAmount: parsedAdvanceAmount,
                    academiaWeeklyFrequency: parsedAcademiaWeeklyFrequency,
                    isPublished,
                    visibility,
                    bannerUrl,
                    discipline,
                    ticketLayout: resolvedTicketLayout,
                    membershipStartFixed: parsedMembershipStartFixed,
                    membershipStartMin: parsedMembershipStartMin,
                    membershipStartMax: parsedMembershipStartMax,
                    ...tokenPatch,
                },
            })
            return { event }
        })
        if ("error" in result) {
            return NextResponse.json({ success: false, error: result.error }, { status: result.status })
        }
        const { event } = result

        // Invalidar cache
        await onEventUpdated(id, event.slug)

        return NextResponse.json({
            success: true,
            data: event,
        })
    } catch (error) {
        console.error("Error updating event:", error)
        return NextResponse.json(
            {
                success: false,
                error: error instanceof Error ? error.message : "Error al actualizar evento",
            },
            { status: 500 }
        )
    }
}

// DELETE /api/events/[id] - Delete event (Admin only)
export async function DELETE(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const user = await getCurrentUser()

        if (!user || !hasRole(user.role, "ADMIN")) {
            return NextResponse.json(
                { success: false, error: "No autorizado" },
                { status: 401 }
            )
        }

        const { id } = await params

        // Check if event has tickets sold
        const ticketsSold = await prisma.ticket.count({
            where: { eventId: id },
        })

        if (ticketsSold > 0) {
            return NextResponse.json(
                { success: false, error: "No se puede eliminar un evento con entradas vendidas" },
                { status: 400 }
            )
        }

        // Obtener slug antes de eliminar para invalidar cache
        const eventToDelete = await prisma.event.findUnique({
            where: { id },
            select: { slug: true },
        })

        await prisma.event.delete({
            where: { id },
        })

        // Invalidar cache
        if (eventToDelete) {
            await onEventUpdated(id, eventToDelete.slug)
        }

        return NextResponse.json({
            success: true,
            message: "Evento eliminado",
        })
    } catch (error) {
        console.error("Error deleting event:", error)
        return NextResponse.json(
            { success: false, error: "Error al eliminar evento" },
            { status: 500 }
        )
    }
}

