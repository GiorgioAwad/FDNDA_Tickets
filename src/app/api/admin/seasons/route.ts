import { NextRequest, NextResponse } from "next/server"
import { UserRole } from "@prisma/client"

import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { logAdminAction } from "@/lib/admin-action-log"
import { resolveAbioSucursalName } from "@/lib/abio-sucursales"
import { getCurrentUser } from "@/lib/auth"
import { onEventUpdated } from "@/lib/cached-queries"
import { duplicateEvent, EventDuplicationError, type TicketTypeOverride } from "@/lib/event-duplication"
import { prisma } from "@/lib/prisma"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** Eventos que pueden servir de base para una temporada nueva. */
export async function GET(request: NextRequest) {
    const user = await getCurrentUser()
    if (!user || user.role !== UserRole.ADMIN) {
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
    }
    try {
        const q = request.nextUrl.searchParams.get("q")?.trim() ?? ""
        const events = await prisma.event.findMany({
            where: {
                ...(q ? { title: { contains: q, mode: "insensitive" as const } } : {}),
            },
            orderBy: { createdAt: "desc" },
            take: 60,
            select: {
                id: true,
                slug: true,
                title: true,
                category: true,
                isPublished: true,
                startDate: true,
                endDate: true,
                membershipStartFixed: true,
                servilexSucursalCode: true,
                bannerUrl: true,
                ticketTypes: {
                    orderBy: { sortOrder: "asc" },
                    select: {
                        id: true,
                        name: true,
                        price: true,
                        sold: true,
                        isActive: true,
                        membershipScheduleKey: true,
                        servilexEnabled: true,
                        servilexServiceCode: true,
                    },
                },
            },
        })
        return NextResponse.json({
            success: true,
            data: events.map((event) => ({
                ...event,
                sucursalName: resolveAbioSucursalName(event.servilexSucursalCode),
                ticketTypes: event.ticketTypes.map((t) => ({ ...t, price: Number(t.price) })),
            })),
        })
    } catch (error) {
        console.error("Error al listar eventos base:", error)
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unexpected }, { status: 500 })
    }
}

/** Crea la temporada copiando un evento (queda en borrador, sin publicar). */
export async function POST(request: NextRequest) {
    const user = await getCurrentUser()
    if (!user || user.role !== UserRole.ADMIN) {
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
    }
    try {
        const body = (await request.json().catch(() => null)) as {
            sourceEventId?: string
            title?: string
            startDate?: string
            endDate?: string
            membershipStartFixed?: string | null
            ticketTypes?: Record<string, TicketTypeOverride>
            updatePriceTexts?: boolean
        } | null
        if (!body?.sourceEventId) {
            return NextResponse.json({ success: false, error: "Elige el evento que quieres copiar." }, { status: 400 })
        }
        if (!body.title || body.title.trim().length < 5) {
            return NextResponse.json({ success: false, error: "Escribe el nombre del nuevo evento (mínimo 5 caracteres)." }, { status: 400 })
        }
        const created = await duplicateEvent(
            body.sourceEventId,
            {
                title: body.title,
                startDate: body.startDate,
                endDate: body.endDate,
                isPublished: false,
                remapByDayOfWeek: true,
                ticketTypeOverrides: body.ticketTypes ?? {},
                membershipStartFixed: body.membershipStartFixed,
                updatePriceTexts: body.updatePriceTexts !== false,
            },
            user.id
        )
        await onEventUpdated(created.id)
        await logAdminAction({
            actorEmail: user.email,
            area: "TEMPORADA",
            action: "CREAR_DESDE_COPIA",
            targetId: created.id,
            summary: { sourceEventId: body.sourceEventId, title: created.title, startDate: body.startDate, endDate: body.endDate },
        })
        return NextResponse.json({ success: true, data: { id: created.id, slug: created.slug, title: created.title } })
    } catch (error) {
        if (error instanceof EventDuplicationError) {
            return NextResponse.json({ success: false, error: error.message }, { status: error.status })
        }
        console.error("Error al crear temporada:", error)
        return NextResponse.json({ success: false, error: "No se pudo crear el evento y no se guardó nada. Intenta de nuevo." }, { status: 500 })
    }
}
