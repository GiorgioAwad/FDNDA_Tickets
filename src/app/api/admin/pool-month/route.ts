import { NextRequest, NextResponse } from "next/server"
import { UserRole } from "@prisma/client"

import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { listAdminActions, logAdminAction } from "@/lib/admin-action-log"
import { getCurrentUser } from "@/lib/auth"
import { invalidateTicketTypeCache } from "@/lib/cache"
import { onEventUpdated } from "@/lib/cached-queries"
import { applyPoolPlan, listPoolEvents, readPoolMatrix } from "@/lib/pool-month"
import {
    holidaysBetween,
    planPoolBulkEdit,
    planPoolMonthClone,
    suggestReferenceDates,
    summarizePlan,
    type BulkOperation,
    type HolidayTemplate,
    type PoolMatrix,
} from "@/lib/pool-month-plan"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

async function admin() {
    const user = await getCurrentUser()
    return user && user.role === UserRole.ADMIN ? user : null
}

/**
 * Sin eventId: lista de eventos de piscina. Con eventId: su matriz, feriados del
 * rango y, si viene sourceEventId (o se deduce el mes anterior de la misma sede),
 * la matriz de origen y la referencia sugerida por día de semana.
 */
export async function GET(request: NextRequest) {
    const user = await admin()
    if (!user) return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
    try {
        const params = request.nextUrl.searchParams
        const events = await listPoolEvents()
        const eventId = params.get("eventId")
        if (!eventId) return NextResponse.json({ success: true, data: { events } })

        const target = await readPoolMatrix(eventId)
        let sourceEventId = params.get("sourceEventId")
        if (!sourceEventId) {
            // Mes anterior de la misma sede: el que termina justo antes de que empiece este.
            const previous = events
                .filter((e) => e.id !== eventId && e.servilexSucursalCode === target.sucursalCode && e.endDate < target.startDate)
                .sort((a, b) => b.endDate.localeCompare(a.endDate))[0]
            sourceEventId = previous?.id ?? null
        }
        const source = sourceEventId ? await readPoolMatrix(sourceEventId) : null
        return NextResponse.json({
            success: true,
            data: {
                events,
                target: { id: eventId, ...target },
                source: source ? { id: sourceEventId, ...source } : null,
                suggestedReferences: source ? suggestReferenceDates(source) : null,
                holidays: holidaysBetween(target.startDate, target.endDate),
                sourceHolidays: source ? holidaysBetween(source.startDate, source.endDate) : [],
                history: await listAdminActions("PISCINA", eventId, 15),
            },
        })
    } catch (error) {
        const message = error instanceof Error && error.message.startsWith("Esta herramienta") ? error.message : ADMIN_MESSAGES.unexpected
        if (message === ADMIN_MESSAGES.unexpected) console.error("pool-month GET:", error)
        return NextResponse.json({ success: false, error: message }, { status: 500 })
    }
}

type Body = {
    eventId?: string
    preview?: boolean
    reason?: string
} & (
    | {
          mode: "CLONE"
          sourceEventId: string
          referenceByDow: Record<number, string | null>
          holidays?: string[]
          holidayTemplate?: HolidayTemplate | null
      }
    | {
          mode: "BULK"
          dateFrom: string
          dateTo: string
          weekdays: number[]
          extraDates?: string[]
          slotIds: string[]
          operation: BulkOperation
      }
)

export async function POST(request: NextRequest) {
    const user = await admin()
    if (!user) return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
    try {
        const body = (await request.json().catch(() => null)) as Body | null
        if (!body?.eventId || !body.mode) {
            return NextResponse.json({ success: false, error: "Elige el evento de piscina." }, { status: 400 })
        }
        const reason = body.reason?.trim() ?? ""
        if (!body.preview && reason.length < 5) {
            return NextResponse.json({ success: false, error: "Escribe el motivo del cambio (mínimo 5 caracteres). Queda en el historial." }, { status: 400 })
        }

        let source: PoolMatrix | null = null
        if (body.mode === "CLONE") {
            if (!body.sourceEventId) return NextResponse.json({ success: false, error: "Elige el mes de origen." }, { status: 400 })
            if (body.sourceEventId === body.eventId) {
                return NextResponse.json({ success: false, error: "El mes de origen y el nuevo mes son el mismo evento." }, { status: 400 })
            }
            source = await readPoolMatrix(body.sourceEventId)
        }
        const replan = (target: PoolMatrix) =>
            body.mode === "CLONE"
                ? planPoolMonthClone({
                      source: source!,
                      target,
                      referenceByDow: body.referenceByDow ?? {},
                      holidays: body.holidays ?? [],
                      holidayTemplate: body.holidayTemplate ?? null,
                  })
                : planPoolBulkEdit({
                      target,
                      dateFrom: body.dateFrom,
                      dateTo: body.dateTo,
                      weekdays: body.weekdays ?? [],
                      extraDates: body.extraDates ?? [],
                      slotIds: body.slotIds ?? [],
                      operation: body.operation,
                  })

        if (body.preview) {
            const plan = replan(await readPoolMatrix(body.eventId))
            return NextResponse.json(
                { success: plan.errors.length === 0, data: { plan, summary: summarizePlan(plan) }, errors: plan.errors, error: plan.errors.length ? "Hay datos por corregir:" : undefined },
                { status: plan.errors.length ? 409 : 200 }
            )
        }

        const result = await applyPoolPlan(body.eventId, replan)
        await invalidateTicketTypeCache(body.eventId)
        await onEventUpdated(body.eventId)
        const summary = summarizePlan(result.plan)
        await logAdminAction({
            actorEmail: user.email,
            area: "PISCINA",
            action: body.mode === "CLONE" ? "COPIAR_MES" : `EDICION_${body.operation.kind}`,
            targetId: body.eventId,
            reason,
            summary: {
                ...summary,
                written: result.written,
                ...(body.mode === "CLONE"
                    ? { sourceEventId: body.sourceEventId, referenceByDow: body.referenceByDow, holidays: body.holidays }
                    : { dateFrom: body.dateFrom, dateTo: body.dateTo, weekdays: body.weekdays, extraDates: body.extraDates, slots: body.slotIds.length }),
            },
        })
        return NextResponse.json({ success: true, data: { written: result.written, summary, warnings: result.plan.warnings } })
    } catch (error) {
        console.error("pool-month POST:", error)
        const message = error instanceof Error && !/prisma|database|ECONN|timeout/i.test(error.message) ? error.message : ADMIN_MESSAGES.unexpected
        return NextResponse.json({ success: false, error: message }, { status: 500 })
    }
}
