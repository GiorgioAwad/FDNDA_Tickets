import { NextRequest, NextResponse } from "next/server"
import { Prisma, UserRole } from "@prisma/client"

import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { ABIO_EVENT_SUCURSALES, resolveAbioSucursalName } from "@/lib/abio-sucursales"
import { getCurrentUser } from "@/lib/auth"
import { onEventUpdated } from "@/lib/cached-queries"
import {
    getCodeMembershipScheduleKeys,
    getCodeMembershipScheduleProfile,
    getMembershipScheduleProfile,
    getMembershipScheduleSucursales,
    validateMembershipScheduleProfileDefinition,
    type MembershipScheduleProfile,
} from "@/lib/membership-schedule"
import {
    checkMembershipScheduleCatalogImpact,
    loadMembershipScheduleCatalog,
} from "@/lib/membership-schedule-catalog"
import { prisma } from "@/lib/prisma"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

async function requireAdmin() {
    const user = await getCurrentUser()
    if (!user || user.role !== UserRole.ADMIN) return null
    return user
}

/** Listado de sedes y planes con su origen (código / panel) y uso. */
export async function GET() {
    const user = await requireAdmin()
    if (!user) return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
    try {
        await loadMembershipScheduleCatalog()
        const [rows, usage, history, eventSucursales] = await Promise.all([
            prisma.membershipScheduleCatalog.findMany({ orderBy: [{ sucursalCode: "asc" }, { key: "asc" }] }),
            prisma.ticketType.findMany({
                where: { membershipScheduleKey: { not: null } },
                select: {
                    membershipScheduleKey: true,
                    sold: true,
                    event: { select: { servilexSucursalCode: true, title: true, isPublished: true } },
                },
            }),
            prisma.membershipScheduleCatalogChange.findMany({ orderBy: { createdAt: "desc" }, take: 30 }),
            prisma.event.findMany({ distinct: ["servilexSucursalCode"], select: { servilexSucursalCode: true } }),
        ])
        const rowById = new Map(rows.map((row) => [`${row.sucursalCode}|${row.key}`, row]))
        const sucursales = new Set<string>([
            ...getMembershipScheduleSucursales(),
            ...rows.map((row) => row.sucursalCode),
        ])
        const data = [...sucursales].sort().map((code) => {
            const keys = new Set<string>([
                ...getCodeMembershipScheduleKeys(code),
                ...rows.filter((row) => row.sucursalCode === code).map((row) => row.key),
            ])
            return {
                sucursalCode: code,
                sucursalName: resolveAbioSucursalName(code),
                plans: [...keys].sort().map((key) => {
                    const row = rowById.get(`${code}|${key}`)
                    const codeProfile = getCodeMembershipScheduleProfile(code, key)
                    const effective = getMembershipScheduleProfile(code, key)
                    const types = usage.filter(
                        (t) => t.membershipScheduleKey === key && t.event.servilexSucursalCode === code
                    )
                    return {
                        key,
                        label: effective?.label ?? row?.label ?? codeProfile?.label ?? key,
                        source: row ? (codeProfile ? "PANEL_SOBRE_CODIGO" : "PANEL") : "CODIGO",
                        isActive: row ? row.isActive : true,
                        hasCodeProfile: codeProfile !== null,
                        profile: effective ?? (row?.profile as unknown as MembershipScheduleProfile | null) ?? codeProfile,
                        updatedAt: row?.updatedAt ?? null,
                        updatedBy: row?.updatedBy ?? null,
                        ticketTypes: types.length,
                        sold: types.reduce((sum, t) => sum + t.sold, 0),
                        events: [...new Set(types.map((t) => t.event.title))],
                    }
                }),
            }
        })
        const knownSucursales = [...new Set([
            ...ABIO_EVENT_SUCURSALES.map((s) => s.code),
            ...eventSucursales.map((e) => e.servilexSucursalCode).filter(Boolean),
            ...sucursales,
        ])].sort().map((code) => ({ code, name: resolveAbioSucursalName(code) }))
        return NextResponse.json({ success: true, data: { sucursales: data, knownSucursales, history } })
    } catch (error) {
        console.error("Error al listar horarios:", error)
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unexpected }, { status: 500 })
    }
}

type Body = {
    action?: "SAVE" | "RESTORE" | "DISABLE" | "ENABLE"
    sucursalCode?: string
    key?: string
    profile?: unknown
    reason?: string
    preview?: boolean
}

/**
 * Guardar / restaurar / desactivar / activar un plan. Siempre revisa primero el
 * impacto sobre lo vendido; con `preview: true` solo devuelve ese impacto.
 */
export async function POST(request: NextRequest) {
    const user = await requireAdmin()
    if (!user) return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
    try {
        const body = ((await request.json().catch(() => null)) ?? {}) as Body
        const action = body.action ?? "SAVE"
        const sucursalCode = body.sucursalCode?.trim() ?? ""
        const reason = body.reason?.trim() ?? ""
        if (!/^\d{2}$/.test(sucursalCode)) {
            return NextResponse.json({ success: false, error: "Elige la sede (código ABIO de 2 dígitos, ej. 01)." }, { status: 400 })
        }
        if (!body.preview && reason.length < 5) {
            return NextResponse.json({ success: false, error: "Escribe el motivo del cambio (mínimo 5 caracteres). Queda en el historial." }, { status: 400 })
        }

        let key = body.key?.trim().toUpperCase() ?? ""
        let nextProfile: MembershipScheduleProfile | null = null
        if (action === "SAVE") {
            const checked = validateMembershipScheduleProfileDefinition(body.profile)
            if (!checked.ok) {
                return NextResponse.json({ success: false, errors: checked.errors, error: "Hay datos por corregir en el plan." }, { status: 400 })
            }
            nextProfile = checked.profile
            key = checked.profile.key
        } else if (!key) {
            return NextResponse.json({ success: false, error: "Falta el código del plan." }, { status: 400 })
        }

        await loadMembershipScheduleCatalog()
        const current = await prisma.membershipScheduleCatalog.findUnique({
            where: { sucursalCode_key: { sucursalCode, key } },
        })
        const codeProfile = getCodeMembershipScheduleProfile(sucursalCode, key)
        const before = getMembershipScheduleProfile(sucursalCode, key)

        // Qué quedaría vigente después de la acción.
        let after: MembershipScheduleProfile | null
        if (action === "SAVE") after = nextProfile
        else if (action === "RESTORE") after = codeProfile
        else if (action === "DISABLE") after = null
        else {
            const stored = current?.profile ? validateMembershipScheduleProfileDefinition({ ...(current.profile as object), key }) : null
            after = stored?.ok ? stored.profile : codeProfile
        }
        if (action === "RESTORE" && !current) {
            return NextResponse.json({ success: false, error: "Este plan no tiene cambios del panel; ya está como en el sistema." }, { status: 400 })
        }
        if (action === "ENABLE" && !after) {
            return NextResponse.json({ success: false, error: "No hay definición guardada para activar este plan. Edítalo y guárdalo." }, { status: 400 })
        }

        const impact = await checkMembershipScheduleCatalogImpact(prisma, { sucursalCode, key, profile: after })
        if (body.preview) {
            return NextResponse.json({ success: true, data: { impact, before, after } })
        }
        if (impact.problems.length > 0) {
            return NextResponse.json(
                {
                    success: false,
                    error: "No se guardó: el cambio dejaría a alumnos con un horario que ya no existe o sin cupo. Resuelve primero lo siguiente:",
                    errors: impact.problems.map((p) => p.message),
                },
                { status: 409 }
            )
        }

        await prisma.$transaction(async (tx) => {
            if (action === "SAVE") {
                await tx.membershipScheduleCatalog.upsert({
                    where: { sucursalCode_key: { sucursalCode, key } },
                    create: {
                        sucursalCode,
                        key,
                        label: nextProfile!.label,
                        profile: nextProfile as unknown as Prisma.InputJsonValue,
                        isActive: true,
                        updatedBy: user.email,
                    },
                    update: {
                        label: nextProfile!.label,
                        profile: nextProfile as unknown as Prisma.InputJsonValue,
                        isActive: true,
                        updatedBy: user.email,
                    },
                })
            } else if (action === "RESTORE") {
                await tx.membershipScheduleCatalog.delete({ where: { sucursalCode_key: { sucursalCode, key } } })
            } else {
                const base = current?.profile ?? before ?? codeProfile
                if (!base) throw new Error("Sin definición para el plan")
                await tx.membershipScheduleCatalog.upsert({
                    where: { sucursalCode_key: { sucursalCode, key } },
                    create: {
                        sucursalCode,
                        key,
                        label: before?.label ?? codeProfile?.label ?? key,
                        profile: base as unknown as Prisma.InputJsonValue,
                        isActive: action === "ENABLE",
                        updatedBy: user.email,
                    },
                    update: { isActive: action === "ENABLE", updatedBy: user.email },
                })
            }
            await tx.membershipScheduleCatalogChange.create({
                data: {
                    sucursalCode,
                    key,
                    action,
                    actorEmail: user.email,
                    reason,
                    before: (before ?? Prisma.JsonNull) as unknown as Prisma.InputJsonValue,
                    after: (after ?? Prisma.JsonNull) as unknown as Prisma.InputJsonValue,
                },
            })
        })

        await loadMembershipScheduleCatalog()
        // Las páginas de eventos cacheadas muestran el horario: se invalidan.
        const events = await prisma.event.findMany({
            where: { servilexSucursalCode: sucursalCode, ticketTypes: { some: { membershipScheduleKey: key } } },
            select: { id: true },
        })
        await Promise.all(events.map((event) => onEventUpdated(event.id)))

        return NextResponse.json({ success: true, data: { impact, after } })
    } catch (error) {
        console.error("Error al guardar el horario:", error)
        return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unexpected }, { status: 500 })
    }
}
