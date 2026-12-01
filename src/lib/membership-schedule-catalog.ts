/**
 * Catálogo de horarios editable desde el panel (/admin/horarios) — lado servidor.
 *
 * - Carga la tabla membership_schedule_catalogs al registro en memoria de
 *   membership-schedule.ts (getMembershipScheduleProfile la consulta primero).
 * - Antes de guardar un cambio revisa su impacto: ningún carnet vendido ni compra
 *   en curso puede quedar con un horario que ya no exista, ni una franja con más
 *   alumnos que su cupo. Si eso pasara, TODAS las ventas y confirmaciones de pago
 *   del plan fallarían (assertMembershipSlotCapacity re-valida cada reserva).
 */
import type { Prisma } from "@prisma/client"

import {
    formatScheduleSummary,
    getMembershipScheduleCatalogLoadedAt,
    parseMembershipScheduleSelection,
    scheduleSelectionToInput,
    setMembershipScheduleCatalog,
    validateMembershipScheduleSelection,
    type MembershipScheduleCatalogEntry,
    type MembershipScheduleProfile,
} from "@/lib/membership-schedule"
import {
    applySlotCapacityOverrides,
    countMembershipSlotReservations,
    listMembershipLimitedSlots,
} from "@/lib/membership-slot-capacity"

type Db = Pick<Prisma.TransactionClient, "membershipScheduleCatalog" | "ticketType" | "ticket" | "orderItem" | "membershipMonthlySchedule">

const DEFAULT_MAX_AGE_MS = 30_000
let inFlight: Promise<void> | null = null
let lastFailureAt = 0
/** Tras un fallo de carga, no reintentar en cada request (evita martillar la BD caída). */
const FAILURE_BACKOFF_MS = 10_000

export async function readMembershipScheduleCatalogEntries(db?: Pick<Db, "membershipScheduleCatalog">): Promise<MembershipScheduleCatalogEntry[]> {
    // Import perezoso: este módulo lo importan libs puras (cupos por franja) que
    // también corren en tests sin base de datos.
    const client = db ?? (await import("@/lib/prisma")).prisma
    const rows = await client.membershipScheduleCatalog.findMany({
        select: { sucursalCode: true, key: true, isActive: true, profile: true },
    })
    return rows.map((row) => ({
        sucursalCode: row.sucursalCode,
        key: row.key,
        isActive: row.isActive,
        profile: row.profile,
    }))
}

/** Recarga el registro desde la BD (siempre). */
export async function loadMembershipScheduleCatalog(): Promise<void> {
    if (inFlight) return inFlight
    inFlight = (async () => {
        try {
            setMembershipScheduleCatalog(await readMembershipScheduleCatalogEntries())
        } catch (error) {
            // Se conserva el último catálogo cargado: una caída momentánea de la
            // BD no puede cambiar los horarios válidos.
            lastFailureAt = Date.now()
            console.error("[membership-schedule-catalog] no se pudo cargar el catálogo:", error instanceof Error ? error.message : error)
        } finally {
            inFlight = null
        }
    })()
    return inFlight
}

/**
 * Garantiza que el registro esté cargado y fresco. Llamarlo al inicio de toda
 * ruta que valide horarios: es barato (TTL de 30 s) y evita que un proceso recién
 * levantado valide contra el catálogo del código sin lo editado en el panel.
 */
export async function ensureMembershipScheduleCatalog(maxAgeMs = DEFAULT_MAX_AGE_MS): Promise<void> {
    const loadedAt = getMembershipScheduleCatalogLoadedAt()
    if (loadedAt > 0 && Date.now() - loadedAt < maxAgeMs) return
    if (lastFailureAt > 0 && Date.now() - lastFailureAt < FAILURE_BACKOFF_MS) return
    await loadMembershipScheduleCatalog()
}

const REFRESH_SYMBOL = "__fdndaMembershipScheduleCatalogTimer"

/** Refresco periódico (servidor y worker). Idempotente. */
export function startMembershipScheduleCatalogRefresh(intervalMs = 60_000): void {
    const holder = globalThis as unknown as Record<string, unknown>
    if (holder[REFRESH_SYMBOL]) return
    void loadMembershipScheduleCatalog()
    const timer = setInterval(() => void loadMembershipScheduleCatalog(), intervalMs)
    if (typeof timer === "object" && timer && "unref" in timer) (timer as { unref: () => void }).unref()
    holder[REFRESH_SYMBOL] = timer
}

// ── Impacto de un cambio ──────────────────────────────────────────────────────

export interface CatalogImpactProblem {
    kind: "HORARIO_INEXISTENTE" | "CUPO_INSUFICIENTE" | "PLAN_CON_ALUMNOS"
    message: string
}

export interface CatalogImpact {
    ticketTypes: Array<{ id: string; name: string; eventTitle: string }>
    paidStudents: number
    pendingStudents: number
    problems: CatalogImpactProblem[]
}

function describeWho(name: string | null | undefined, code: string | null | undefined): string {
    const who = name?.trim() || "(sin nombre)"
    return code ? `${who} (carnet ${code})` : who
}

/**
 * ¿Qué pasaría con lo ya vendido si el plan (sede + código) pasara a `profile`?
 * `profile = null` significa desactivar el plan.
 */
export async function checkMembershipScheduleCatalogImpact(
    db: Db,
    input: { sucursalCode: string; key: string; profile: MembershipScheduleProfile | null }
): Promise<CatalogImpact> {
    const types = await db.ticketType.findMany({
        where: { membershipScheduleKey: input.key, event: { servilexSucursalCode: input.sucursalCode } },
        select: { id: true, name: true, membershipSlotCapacities: true, event: { select: { title: true } } },
    })
    const impact: CatalogImpact = {
        ticketTypes: types.map((t) => ({ id: t.id, name: t.name, eventTitle: t.event.title })),
        paidStudents: 0,
        pendingStudents: 0,
        problems: [],
    }
    if (types.length === 0) return impact

    for (const type of types) {
        const [tickets, pendingItems] = await Promise.all([
            db.ticket.findMany({
                where: { ticketTypeId: type.id, status: "ACTIVE", order: { status: "PAID" } },
                select: {
                    ticketCode: true,
                    attendeeName: true,
                    membershipSchedule: true,
                    monthlySchedules: { select: { monthIndex: true, selection: true } },
                },
            }),
            db.orderItem.findMany({
                where: { ticketTypeId: type.id, order: { status: "PENDING" } },
                select: { attendeeData: true, order: { select: { id: true } } },
            }),
        ])
        const reserved: Array<{ schedule: unknown; who: string; source: string }> = []
        for (const ticket of tickets) {
            reserved.push({ schedule: ticket.membershipSchedule, who: describeWho(ticket.attendeeName, ticket.ticketCode), source: "" })
            for (const month of ticket.monthlySchedules) {
                reserved.push({
                    schedule: month.selection,
                    who: describeWho(ticket.attendeeName, ticket.ticketCode),
                    source: ` (horario elegido para el mes ${month.monthIndex + 1})`,
                })
            }
        }
        const pendingSchedules: unknown[] = []
        for (const item of pendingItems) {
            const attendees = Array.isArray(item.attendeeData) ? item.attendeeData : []
            for (const raw of attendees) {
                const attendee = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
                pendingSchedules.push(attendee.membershipSchedule)
                reserved.push({
                    schedule: attendee.membershipSchedule,
                    who: `${typeof attendee.name === "string" ? attendee.name : "(sin nombre)"} (compra en curso)`,
                    source: "",
                })
            }
        }
        impact.paidStudents += tickets.length
        impact.pendingStudents += pendingSchedules.length

        if (!input.profile) {
            if (tickets.length + pendingSchedules.length > 0) {
                impact.problems.push({
                    kind: "PLAN_CON_ALUMNOS",
                    message: `"${type.name}" (${type.event.title}) tiene ${tickets.length} alumno(s) con carnet y ${pendingSchedules.length} compra(s) en curso con este plan. No se puede desactivar mientras tenga alumnos; desactiva la venta del tipo de entrada en el evento.`,
                })
            }
            continue
        }

        for (const row of reserved) {
            const selection = parseMembershipScheduleSelection(row.schedule)
            if (!selection) continue
            const checked = validateMembershipScheduleSelection(
                input.profile,
                scheduleSelectionToInput(selection),
                input.sucursalCode
            )
            if (!checked.ok) {
                impact.problems.push({
                    kind: "HORARIO_INEXISTENTE",
                    message: `${row.who}${row.source} tiene ${formatScheduleSummary(selection)}, que ya no existiría. Muévelo primero a otro horario desde su carnet.`,
                })
            }
        }

        // Solo los horarios vigentes de carnet + compras en curso ocupan cupo
        // (igual que enforceMembershipSlotInventory).
        const capacitySchedules = [...tickets.map((t) => t.membershipSchedule), ...pendingSchedules]
        const profile = applySlotCapacityOverrides(input.profile, type.membershipSlotCapacities)
        const { occupancy } = countMembershipSlotReservations(profile, capacitySchedules)
        for (const slot of listMembershipLimitedSlots(profile)) {
            const taken = occupancy.get(slot.key) ?? 0
            if (taken > slot.capacity) {
                impact.problems.push({
                    kind: "CUPO_INSUFICIENTE",
                    message: `"${type.name}": la franja ${slot.categoryLabel} ${slot.frequencyLabel} ${slot.start}-${slot.end} ya tiene ${taken} alumnos y el cupo quedaría en ${slot.capacity}. Sube el cupo a ${taken} o más.`,
                })
            }
        }
    }
    return impact
}
