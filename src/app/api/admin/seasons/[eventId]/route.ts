import { NextRequest, NextResponse } from "next/server"
import { UserRole } from "@prisma/client"

import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { logAdminAction } from "@/lib/admin-action-log"
import { getCurrentUser } from "@/lib/auth"
import { onEventUpdated } from "@/lib/cached-queries"
import { ensureMembershipScheduleCatalog } from "@/lib/membership-schedule-catalog"
import { prisma } from "@/lib/prisma"
import {
    applyAbioMembershipLink,
    getSeasonReadiness,
    planAbioMembershipLink,
    updateSeasonPrices,
} from "@/lib/season-setup"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

async function admin() {
    const user = await getCurrentUser()
    return user && user.role === UserRole.ADMIN ? user : null
}

/** Estado del evento: tipos de entrada + checklist "listo para publicar". */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ eventId: string }> }) {
    const user = await admin()
    if (!user) return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
    try {
        await ensureMembershipScheduleCatalog()
        const { eventId } = await params
        const event = await prisma.event.findUnique({
            where: { id: eventId },
            select: {
                id: true,
                slug: true,
                title: true,
                isPublished: true,
                servilexSucursalCode: true,
                startDate: true,
                endDate: true,
                membershipStartFixed: true,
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
                        servilexPoolCode: true,
                    },
                },
            },
        })
        if (!event) return NextResponse.json({ success: false, error: "No se encontró el evento." }, { status: 404 })
        const readiness = await getSeasonReadiness(eventId)
        return NextResponse.json({
            success: true,
            data: { event: { ...event, ticketTypes: event.ticketTypes.map((t) => ({ ...t, price: Number(t.price) })) }, readiness },
        })
    } catch (error) {
        console.error("Error al leer la temporada:", error)
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unexpected }, { status: 500 })
    }
}

type Body =
    | { action: "ABIO"; services: Record<string, string>; pool?: string | null; serviceStartDate?: string | null; preview?: boolean }
    | { action: "PRICES"; prices: Record<string, number>; updateTexts?: boolean; reason?: string }
    | { action: "PUBLISH"; publish: boolean; withoutAbioReason?: string }

export async function POST(request: NextRequest, { params }: { params: Promise<{ eventId: string }> }) {
    const user = await admin()
    if (!user) return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
    try {
        await ensureMembershipScheduleCatalog()
        const { eventId } = await params
        const body = (await request.json().catch(() => null)) as Body | null
        if (!body?.action) return NextResponse.json({ success: false, error: "Acción no reconocida." }, { status: 400 })

        if (body.action === "ABIO") {
            const plan = await planAbioMembershipLink({
                eventId,
                services: body.services ?? {},
                pool: body.pool,
                serviceStartDate: body.serviceStartDate,
            })
            if (body.preview || plan.errors.length > 0) {
                return NextResponse.json(
                    { success: plan.errors.length === 0, data: { plan }, error: plan.errors.length ? "Hay datos por corregir antes de enlazar ABIO." : undefined, errors: plan.errors },
                    { status: plan.errors.length ? 409 : 200 }
                )
            }
            await applyAbioMembershipLink(plan, `ASISTENTE_TEMPORADA:${user.email}`)
            await onEventUpdated(eventId)
            await logAdminAction({
                actorEmail: user.email,
                area: "TEMPORADA",
                action: "ENLAZAR_ABIO",
                targetId: eventId,
                summary: { pool: plan.pool, serviceStartDate: plan.serviceStartDate, types: plan.types.map((t) => ({ name: t.name, service: t.serviceCode, horarios: t.rows.length })) },
            })
            return NextResponse.json({ success: true, data: { plan } })
        }

        if (body.action === "PRICES") {
            const changes = await updateSeasonPrices({ eventId, prices: body.prices ?? {}, updateTexts: body.updateTexts !== false })
            await onEventUpdated(eventId)
            await logAdminAction({ actorEmail: user.email, area: "TEMPORADA", action: "CAMBIAR_PRECIOS", targetId: eventId, reason: body.reason ?? null, summary: changes })
            return NextResponse.json({ success: true, data: { changes } })
        }

        if (body.action === "PUBLISH") {
            if (body.publish) {
                const readiness = await getSeasonReadiness(eventId)
                const blocking = readiness.items.filter((i) => !i.ok && !i.warning)
                const onlyAbio = blocking.every((i) => i.label.startsWith("Boleta ABIO"))
                const reason = body.withoutAbioReason?.trim() ?? ""
                if (blocking.length > 0 && !(onlyAbio && reason.length >= 10)) {
                    return NextResponse.json(
                        {
                            success: false,
                            error: onlyAbio
                                ? "Falta enlazar ABIO. Enlázalo o, si de verdad se debe vender sin boleta, escribe el motivo (mínimo 10 caracteres)."
                                : "Todavía no se puede publicar. Corrige lo siguiente:",
                            errors: blocking.map((i) => `${i.label}: ${i.detail ?? ""}`),
                        },
                        { status: 409 }
                    )
                }
            }
            await prisma.event.update({ where: { id: eventId }, data: { isPublished: body.publish } })
            await logAdminAction({
                actorEmail: user.email,
                area: "TEMPORADA",
                action: body.publish ? (body.withoutAbioReason?.trim() ? "PUBLICAR_SIN_ABIO" : "PUBLICAR") : "OCULTAR",
                targetId: eventId,
                reason: body.withoutAbioReason?.trim() || null,
            })
            // Limpia la caché del evento y del listado: sin esto la web seguía
            // mostrando (u ocultando) el evento hasta que expirara.
            await onEventUpdated(eventId)
            return NextResponse.json({ success: true, data: { isPublished: body.publish } })
        }

        return NextResponse.json({ success: false, error: "Acción no reconocida." }, { status: 400 })
    } catch (error) {
        console.error("Error en la temporada:", error)
        const message = error instanceof Error && /^[A-ZÁÉÍÓÚ"]/.test(error.message) && !/prisma|database|ECONN/i.test(error.message)
            ? error.message
            : ADMIN_MESSAGES.unexpected
        return NextResponse.json({ success: false, error: message }, { status: 500 })
    }
}
