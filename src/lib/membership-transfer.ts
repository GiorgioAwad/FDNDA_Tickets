/**
 * Planificador de correcciones administrativas de membresias: cambio de horario
 * semanal y movimiento de carnet entre TicketTypes (horario VMT / cambio de
 * sede).
 *
 * Modulo PURO (sin Prisma ni env): recibe un snapshot de datos planos y la
 * intencion, y devuelve un plan con bloqueos y escrituras. La ruta de API lee
 * el snapshot, planifica, y —al confirmar— vuelve a leer y replanificar DENTRO
 * de la transaccion antes de escribir. Ahi reviven los `assertEqual` de los
 * scripts que este modulo reemplaza: dejan de ser "esperado X, recibido Y" y
 * pasan a ser "este carnet cambio desde que abriste la pantalla".
 *
 * Reemplaza la logica de decision de:
 *   · scripts/set-membership-schedule.ts   (SCHEDULE)
 *   · scripts/change-academia-schedule.ts  (TRANSFER, mismo evento)
 *   · scripts/reassign-membership-sites.ts (TRANSFER, otro evento)
 */
import {
    formatScheduleSummary,
    getEffectiveMembershipSchedule,
    getMembershipScheduleProfile,
    parseMembershipScheduleSelection,
    validateMembershipScheduleSelection,
    type MembershipScheduleInput,
    type MembershipScheduleSelection,
} from "@/lib/membership-schedule"
import { getAcMatriculaFromGroupKey } from "@/lib/servilex-invoice-guard"
import {
    buildTicketDateReservationCounts,
    getRequiredTicketDateSelections,
    usesTicketDateCapacity,
} from "@/lib/ticket-date-capacity"
import { normalizeScheduleSelections } from "@/lib/ticket-schedule"

// ── Snapshot ──────────────────────────────────────────────────────────────────

export interface MembershipTicketTypeSnapshot {
    id: string
    eventId: string
    sucursalCode: string | null
    name: string
    price: number
    capacity: number
    sold: number
    isActive: boolean
    isPackage: boolean
    packageDaysCount: number | null
    validDays: unknown
    capacityByDate: boolean
    allowMultipleDailyScans: boolean
    monthlyClassLimit: number | null
    membershipDurationMonths: number | null
    membershipScheduleKey: string | null
    eventCategory: string
    eventStartDate: Date
    eventEndDate: Date
    dateInventories: Array<{
        date: Date
        capacity: number
        sold: number
        isEnabled: boolean
    }>
    servilexSucursalCode: string | null
    servilexServiceCode: string | null
    servilexDisciplineCode: string | null
    servilexPoolCode: string | null
    servilexExtraConfig: unknown
    /** Si el tipo emite boleta ABIO al pagarse. Ausente = desconocido (no bloquea). */
    servilexEnabled?: boolean
}

export interface MembershipInvoiceSnapshot {
    id: string
    status: string
    servilexGroupKey: string
    invoiceNumber: string | null
}

export interface MembershipChangeSnapshot {
    ticket: {
        id: string
        status: string
        eventId: string
        ticketTypeId: string
        membershipSchedule: unknown
        /** Filas de MembershipMonthlySchedule: el horario que el alumno fijo
         *  para un mes concreto. Rige ese mes y los siguientes hasta el proximo
         *  cambio; el escaner lo prefiere sobre `membershipSchedule`. */
        monthlySchedules: Array<{ monthIndex: number; selection: unknown }>
        /** Mes de la membresia que corre hoy (0-based desde el ancla), el mismo
         *  indice que usa el escaner. 0 si hoy cae fuera de la vigencia. */
        currentMonthIndex: number
    }
    order: {
        id: string
        status: string
        provider: string
        invoices: MembershipInvoiceSnapshot[]
    }
    orderItem: {
        id: string
        ticketTypeId: string
        quantity: number
        attendeeData: unknown
    }
    sourceType: MembershipTicketTypeSnapshot
}

export type MembershipChangeIntent =
    | { kind: "SCHEDULE"; scheduleInput: MembershipScheduleInput }
    | {
          kind: "TRANSFER"
          targetType: MembershipTicketTypeSnapshot
          /** Requerido cuando el destino tiene catalogo y el horario actual no
           *  existe alla. Si se omite y el actual si existe, se conserva. */
          scheduleInput?: MembershipScheduleInput | null
          /** Excepcion administrativa: permite que el destino supere su cupo.
           *  Solo se registra como sobrecupo cuando el movimiento realmente
           *  deja sold por encima de capacity. */
          allowOverCapacity?: boolean
          /** Habilita entradas comunes, pero exclusivamente dentro del mismo evento. */
          allowAnySameEventTicket?: boolean
      }

// ── Resultado ─────────────────────────────────────────────────────────────────

export type MembershipChangeBlockerCode =
    | "TICKET_NOT_ACTIVE"
    | "ORDER_NOT_PAID"
    | "ATTENDEE_DATA_INVALID"
    | "TICKET_EVENT_DRIFT"
    | "NO_SCHEDULE_PROFILE"
    | "SCHEDULE_INVALID"
    | "SCHEDULE_REQUIRED"
    | "TARGET_SAME_AS_SOURCE"
    | "TARGET_INACTIVE"
    | "TARGET_FULL"
    | "SOURCE_SOLD_EMPTY"
    | "TARGET_NOT_EQUIVALENT"
    | "INVOICE_MISSING"
    | "TARGET_WOULD_INVOICE"
    | "ORDER_PROVIDER_MOCK"
    | "ORDER_ITEM_NOT_INDIVIDUAL"
    | "TARGET_OTHER_EVENT"

export interface MembershipChangeBlocker {
    code: MembershipChangeBlockerCode
    /** Texto en espanol que la UI muestra tal cual. */
    message: string
}

export interface MembershipChangeState {
    eventId: string
    ticketTypeId: string
    ticketTypeName: string
    sucursalCode: string | null
    /** "1:15:00-16:00" por sesion, ordenado — forma comparable de un horario. */
    sessions: string[]
    scheduleSummary: string
    sourceSold: number
    targetSold: number | null
    /** Queda persistido en el JSON de auditoria del estado destino. */
    capacityOverride?: boolean
    /** Que pasa con los horarios por mes del carnet. Solo cuando tiene alguno;
     *  la UI lo muestra tal cual y queda en el historial. */
    monthlyNote?: string
}

export interface MembershipChangeWrites {
    ticket: {
        eventId?: string
        ticketTypeId?: string
        membershipSchedule?: MembershipScheduleSelection
    }
    orderItem: {
        ticketTypeId?: string
        attendeeData?: unknown[]
    }
    soldDecrementTypeId?: string
    soldIncrementTypeId?: string
    /** El límite real ya se validó y reservó en el inventario diario. */
    soldIncrementUsesDateCapacity?: boolean
    /** Horarios por mes: se borran los de `monthIndex >= deleteFromIndex` y,
     *  si viene `upsert`, se fija el del mes en curso. */
    monthlySchedules?: {
        deleteFromIndex: number
        upsert?: { monthIndex: number; selection: MembershipScheduleSelection }
    }
}

export type MembershipChangePlan =
    | { ok: false; blockers: MembershipChangeBlocker[] }
    | {
          ok: true
          kind: "SCHEDULE" | "TRANSFER"
          /** Etiqueta para la UI y el historial. */
          label: string
          before: MembershipChangeState
          after: MembershipChangeState
          writes: MembershipChangeWrites
          fingerprint: string
          overCapacityOverride: boolean
      }

// ── Helpers ───────────────────────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    return value as Record<string, unknown>
}

/**
 * Un ticket es carnet de membresia cuando su tipo tiene cupo mensual de clases
 * Y duracion en meses.
 *
 * Vive aqui, en un solo sitio, porque las TRES rutas del panel (ficha, cambio
 * de horario, cambio de tipo/sede) tienen que rechazar exactamente lo mismo. Si
 * solo lo exigiera la ficha, un ADMIN podria mover de evento —con una request a
 * mano— una entrada que no es membresia y arrastrarle el `sold`.
 * `NO_SCHEDULE_PROFILE` no tapa ese hueco: el horario semanal es independiente
 * del cupo mensual (ver `hasWeeklySchedule` en scan-helpers.ts) y en TRANSFER no
 * hay ni siquiera requisito de perfil.
 */
export function isMembershipTicketType(type: {
    monthlyClassLimit: number | null
    membershipDurationMonths: number | null
}): boolean {
    return (type.monthlyClassLimit ?? 0) > 0 && (type.membershipDurationMonths ?? 0) > 0
}

/** Texto del 404 que devuelven las tres rutas cuando el ticket no es membresia. */
export const NOT_A_MEMBERSHIP_ERROR = "Este ticket no es un carnet de membresia"

/**
 * Providers cuyas ordenes NO generan comprobante: la venta se cobro fuera de la
 * web y no se emite boleta. Lista explicita a proposito — agregar una pasarela
 * nueva debe ser anadir una fila aqui, no descubrir el hueco en produccion.
 *
 * Se exporta porque es POLITICA de comprobantes, no un helper del planificador:
 * la ficha del admin la usa para etiquetar el origen de la venta. Duplicada,
 * la ficha y el planificador podrian decir cosas distintas del mismo carnet.
 */
export const PROVIDERS_SIN_BOLETA = new Set(["PRESENCIAL", "COURTESY"])

function readMatricula(entry: unknown): string | null {
    const matricula = asRecord(entry).matricula
    if (typeof matricula !== "string" && typeof matricula !== "number") return null
    const text = String(matricula).trim()
    return text.length > 0 ? text : null
}

function normalizeDoc(value: unknown): string {
    if (typeof value !== "string" && typeof value !== "number") return ""
    return String(value).trim().toUpperCase()
}

/**
 * Matricula del unico asistente del item. Es lo que liga el carnet con su
 * comprobante ABIO. Devuelve null si el item no trae exactamente una persona
 * con matricula — en los scripts esto va hardcodeado por caso.
 */
export function getAttendeeMatricula(attendeeData: unknown): string | null {
    if (!Array.isArray(attendeeData) || attendeeData.length !== 1) return null
    return readMatricula(attendeeData[0])
}

export interface AttendeeMatriculaResolution {
    /** Matricula del asistente de ESTE carnet, o null si no se pudo ubicar. */
    matricula: string | null
    /** Cuantas personas cubre el item de la orden. */
    attendeeCount: number
    /** El item cubre a mas de una persona: dos hermanos en una compra familiar. */
    isFamilyPurchase: boolean
}

/**
 * Ubica la matricula del asistente que corresponde a UN carnet concreto.
 *
 * Cuando dos hermanos compran el mismo plan eso es un solo OrderItem con
 * `quantity: 2` y dos asistentes: `getAttendeeMatricula` devuelve null y el
 * cambio se bloquea (mover el `ticketTypeId` del item arrastraria al hermano),
 * pero el DIAGNOSTICO igual tiene que decir la verdad sobre la boleta. Aqui se
 * desambigua por DNI contra `Ticket.attendeeDni`; si no alcanza, se informa que
 * es una compra familiar en vez de mentir con "boleta pendiente".
 */
export function resolveAttendeeMatricula(
    attendeeData: unknown,
    attendeeDni: string | null
): AttendeeMatriculaResolution {
    if (!Array.isArray(attendeeData) || attendeeData.length === 0) {
        return { matricula: null, attendeeCount: 0, isFamilyPurchase: false }
    }
    if (attendeeData.length === 1) {
        return {
            matricula: readMatricula(attendeeData[0]),
            attendeeCount: 1,
            isFamilyPurchase: false,
        }
    }
    const dni = normalizeDoc(attendeeDni)
    // Sin DNI en el carnet, o con dos asistentes que comparten el mismo, no hay
    // forma de decidir cual de las boletas es la de este alumno.
    const matches = dni
        ? attendeeData.filter((entry) => normalizeDoc(asRecord(entry).dni) === dni)
        : []
    return {
        matricula: matches.length === 1 ? readMatricula(matches[0]) : null,
        attendeeCount: attendeeData.length,
        isFamilyPurchase: true,
    }
}

function normalizeSessions(value: unknown): string[] {
    const sessions = parseMembershipScheduleSelection(value)?.sessions ?? []
    return sessions.map((s) => `${s.weekday}:${s.start}-${s.end}`).sort()
}

function sessionKeys(selection: MembershipScheduleSelection | null): string[] {
    return (selection?.sessions ?? []).map((s) => `${s.weekday}:${s.start}-${s.end}`).sort()
}

/**
 * Horario que rige HOY en la puerta: el del mes en curso si el alumno fijo uno
 * (o heredado de un mes anterior), si no el de checkout. Es contra esto que el
 * admin compara, no contra la base: con horarios por mes la base puede ser un
 * horario que ya no aplica hace meses.
 */
function getCurrentSelection(snapshot: MembershipChangeSnapshot): MembershipScheduleSelection | null {
    return getEffectiveMembershipSchedule(
        parseMembershipScheduleSelection(snapshot.ticket.membershipSchedule),
        snapshot.ticket.monthlySchedules.map((row) => ({
            monthIndex: row.monthIndex,
            selection: parseMembershipScheduleSelection(row.selection),
        })),
        snapshot.ticket.currentMonthIndex
    )
}

function formatMonthList(indexes: number[]): string {
    return [...indexes]
        .sort((a, b) => a - b)
        .map((index) => `#${index + 1}`)
        .join(", ")
}

/**
 * Cambio de horario desde el panel en un carnet con horarios por mes: el nuevo
 * horario rige desde el mes en curso en adelante.
 *
 * - Se escribe la base (como siempre) para que cualquier lector de
 *   `membershipSchedule` vea el horario nuevo.
 * - Si algun mes anterior o el actual tiene horario propio, la base sola no
 *   alcanza (el escaner preferiria ese override): se fija el mes en curso.
 * - Los meses siguientes que el alumno ya habia elegido se descartan; si no, el
 *   cambio del admin duraria solo hasta fin de mes. El alumno puede volver a
 *   elegir el del proximo mes desde su carnet.
 * - Los meses pasados quedan intactos: son historia.
 */
function planMonthlyScheduleChange(
    snapshot: MembershipChangeSnapshot,
    selection: MembershipScheduleSelection
): { writes?: MembershipChangeWrites["monthlySchedules"]; note?: string } {
    const rows = snapshot.ticket.monthlySchedules
    if (rows.length === 0) return {}
    const current = snapshot.ticket.currentMonthIndex
    const discarded = rows.map((row) => row.monthIndex).filter((index) => index > current)
    const needsCurrentOverride = rows.some((row) => row.monthIndex <= current)
    const note = [
        `Rige desde el mes en curso (#${current + 1}) en adelante.`,
        discarded.length > 0
            ? `Se descartan los horarios que el alumno eligio para los meses ${formatMonthList(discarded)}; puede volver a elegir el del proximo mes desde su carnet.`
            : null,
    ]
        .filter(Boolean)
        .join(" ")
    return {
        writes: {
            deleteFromIndex: current + 1,
            upsert: needsCurrentOverride ? { monthIndex: current, selection } : undefined,
        },
        note,
    }
}

/**
 * Forma comparable de una seleccion de horario pedida por el admin. Las horas
 * van ordenadas por clave a proposito: la misma eleccion no puede producir dos
 * huellas distintas solo porque el JSON llego con las claves en otro orden.
 */
function normalizeScheduleIntent(input: MembershipScheduleInput | null | undefined) {
    if (!input) return null
    const hours = input.hours ?? {}
    return {
        c: input.category ?? null,
        f: input.frequency ?? null,
        h: Object.keys(hours)
            .sort()
            .map((key) => [key, hours[key]]),
    }
}

/**
 * Huella del estado que el plan da por cierto Y de la intencion que se
 * previsualizo. La ruta compara la huella de la vista previa con la recalculada
 * dentro de la transaccion: si difieren, se aborta en vez de escribir.
 *
 * La intencion (tipo destino + seleccion de horario) entra en la huella porque
 * la ruta compara y despues REPLANIFICA con la `selection` del body actual: sin
 * esto, lo unico que impide aplicar algo distinto de lo previsualizado es que
 * el cliente limpie la vista previa al tocar el formulario. Una pestana vieja o
 * un reintento programatico lo reintroduce.
 */
export function buildMembershipChangeFingerprint(
    snapshot: MembershipChangeSnapshot,
    intent?: MembershipChangeIntent
): string {
    return JSON.stringify({
        t: snapshot.ticket.status,
        e: snapshot.ticket.eventId,
        tt: snapshot.ticket.ticketTypeId,
        s: normalizeSessions(snapshot.ticket.membershipSchedule),
        m: snapshot.ticket.monthlySchedules
            .map((row) => [row.monthIndex, normalizeSessions(row.selection)] as const)
            .sort((a, b) => a[0] - b[0]),
        cm: snapshot.ticket.currentMonthIndex,
        o: snapshot.order.status,
        p: snapshot.order.provider,
        oi: snapshot.orderItem.ticketTypeId,
        sold: snapshot.sourceType.sold,
        i: intent
            ? {
                  k: intent.kind,
                  tt: intent.kind === "TRANSFER" ? intent.targetType.id : null,
                  s: normalizeScheduleIntent(intent.scheduleInput),
                  oc: intent.kind === "TRANSFER" ? intent.allowOverCapacity === true : false,
                  ge: intent.kind === "TRANSFER" ? intent.allowAnySameEventTicket === true : false,
              }
            : null,
    })
}

function commonBlockers(
    snapshot: MembershipChangeSnapshot,
    options: { requireMatricula?: boolean } = {}
): MembershipChangeBlocker[] {
    const blockers: MembershipChangeBlocker[] = []
    if (snapshot.ticket.status !== "ACTIVE") {
        blockers.push({
            code: "TICKET_NOT_ACTIVE",
            message: `El carnet esta ${snapshot.ticket.status}, no ACTIVE.`,
        })
    }
    if (snapshot.order.status !== "PAID") {
        blockers.push({
            code: "ORDER_NOT_PAID",
            message: `La orden esta ${snapshot.order.status}, no PAID.`,
        })
    }
    if (snapshot.orderItem.quantity !== 1) {
        blockers.push({
            code: "ORDER_ITEM_NOT_INDIVIDUAL",
            message:
                "La compra agrupa varias entradas en un mismo item. No se puede cambiar una sola sin separar primero la compra.",
        })
    }
    const attendees = snapshot.orderItem.attendeeData
    const hasSingleAttendee = Array.isArray(attendees) && attendees.length === 1 &&
        attendees[0] !== null && typeof attendees[0] === "object" && !Array.isArray(attendees[0])
    if (!hasSingleAttendee) {
        blockers.push({
            code: "ATTENDEE_DATA_INVALID",
            message: "El item de la orden debe contener exactamente una persona con datos validos.",
        })
    }
    // Las ventas presenciales y cortesias no emiten boleta: no necesitan una
    // matricula para vincular el comprobante. La identidad individual se exige
    // igual, porque el plan reescribe el snapshot del asistente.
    const requiresMatricula = options.requireMatricula !== false &&
        !PROVIDERS_SIN_BOLETA.has(snapshot.order.provider.trim().toUpperCase())
    if (hasSingleAttendee && requiresMatricula && getAttendeeMatricula(attendees) === null) {
        blockers.push({
            code: "ATTENDEE_DATA_INVALID",
            message:
                "El item de la orden no trae exactamente una persona con matricula. Sin matricula no se puede ligar el carnet con su comprobante.",
        })
    }
    return blockers
}

function buildState(
    type: MembershipTicketTypeSnapshot,
    selection: MembershipScheduleSelection | null,
    sessions: string[],
    sourceSold: number,
    targetSold: number | null
): MembershipChangeState {
    return {
        eventId: type.eventId,
        ticketTypeId: type.id,
        ticketTypeName: type.name,
        sucursalCode: type.sucursalCode,
        sessions,
        scheduleSummary: formatScheduleSummary(selection),
        sourceSold,
        targetSold,
    }
}

// ── Planificador ──────────────────────────────────────────────────────────────

export function planMembershipChange(
    snapshot: MembershipChangeSnapshot,
    intent: MembershipChangeIntent
): MembershipChangePlan {
    if (intent.kind === "SCHEDULE") return planScheduleChange(snapshot, intent)
    return planTransfer(snapshot, intent)
}

function planScheduleChange(
    snapshot: MembershipChangeSnapshot,
    intent: Extract<MembershipChangeIntent, { kind: "SCHEDULE" }>
): MembershipChangePlan {
    const scheduleInput = intent.scheduleInput
    const blockers = commonBlockers(snapshot)
    const { sourceType } = snapshot

    const profile = getMembershipScheduleProfile(
        sourceType.sucursalCode,
        sourceType.membershipScheduleKey
    )
    if (!profile) {
        blockers.push({
            code: "NO_SCHEDULE_PROFILE",
            message:
                "Esta sede no tiene catalogo de horarios semanales. Si el horario es el tipo de entrada (VMT), usa el cambio de tipo.",
        })
        return { ok: false, blockers }
    }

    const result = validateMembershipScheduleSelection(
        profile,
        scheduleInput,
        sourceType.sucursalCode ?? ""
    )
    if (!result.ok) {
        blockers.push({ code: "SCHEDULE_INVALID", message: result.error })
        return { ok: false, blockers }
    }
    if (blockers.length > 0) return { ok: false, blockers }

    const beforeSelection = getCurrentSelection(snapshot)
    const attendee = asRecord((snapshot.orderItem.attendeeData as unknown[])[0])
    const monthly = planMonthlyScheduleChange(snapshot, result.selection)

    return {
        ok: true,
        kind: "SCHEDULE",
        label: "Cambio de horario semanal",
        before: buildState(
            sourceType,
            beforeSelection,
            sessionKeys(beforeSelection),
            sourceType.sold,
            null
        ),
        after: {
            ...buildState(
                sourceType,
                result.selection,
                sessionKeys(result.selection),
                sourceType.sold,
                null
            ),
            ...(monthly.note ? { monthlyNote: monthly.note } : {}),
        },
        writes: {
            ticket: { membershipSchedule: result.selection },
            // Las dos escrituras van juntas: Ticket.membershipSchedule es lo que
            // valida el escaner, OrderItem.attendeeData es el snapshot del
            // checkout. Editar solo el segundo no cambia nada en la puerta.
            orderItem: {
                attendeeData: [{ ...attendee, membershipSchedule: result.selection }],
            },
            ...(monthly.writes ? { monthlySchedules: monthly.writes } : {}),
        },
        fingerprint: buildMembershipChangeFingerprint(snapshot, intent),
        overCapacityOverride: false,
    }
}

function getTargetPoolShiftLabel(type: MembershipTicketTypeSnapshot): string {
    const config = asRecord(type.servilexExtraConfig)
    const start =
        typeof config.horaInicio === "string" ? config.horaInicio.trim() : ""
    const end = typeof config.horaFin === "string" ? config.horaFin.trim() : ""
    return start && end ? `${start}-${end}` : type.name.trim()
}

/** Providers que bloquean cualquier correccion. */
const PROVIDERS_BLOQUEADOS = new Set(["MOCK"])

function invoiceBlockers(snapshot: MembershipChangeSnapshot): MembershipChangeBlocker[] {
    const provider = snapshot.order.provider.trim().toUpperCase()

    if (PROVIDERS_BLOQUEADOS.has(provider)) {
        return [
            {
                code: "ORDER_PROVIDER_MOCK",
                message:
                    "La orden es de pagos simulados (MOCK) en produccion. Esa entrada se anula, no se le reasigna sede.",
            },
        ]
    }
    // Venta presencial o cortesia: no se emite boleta. No se consulta nada.
    if (PROVIDERS_SIN_BOLETA.has(provider)) return []

    const matricula = getAttendeeMatricula(snapshot.orderItem.attendeeData)
    if (matricula === null) return [] // ya lo reporta ATTENDEE_DATA_INVALID

    const issued = snapshot.order.invoices.some(
        (invoice) =>
            invoice.status === "ISSUED" &&
            getAcMatriculaFromGroupKey(invoice.servilexGroupKey) === matricula.toUpperCase()
    )
    if (issued) return []

    return [
        {
            code: "INVOICE_MISSING",
            message: `No se encontro boleta emitida para la matricula ${matricula}. Una orden pagada sin boleta significa que la emision ABIO fallo o la matricula no cuadra: eso se arregla antes de mover la sede.`,
        },
    ]
}

/**
 * Campos en los que el tipo destino debe ser identico para no tocar la boleta.
 *
 * Los codigos ABIO (sucursal, servicio, disciplina, piscina) solo se comparan
 * dentro del MISMO evento: cada sede factura con los suyos, asi que en un
 * cambio de sede nunca coinciden. La boleta ya emitida conserva la sucursal
 * original (igual que scripts/reassign-membership-sites.ts); lo que garantiza
 * que es "el mismo producto" es plan + duracion + clases, que si se exigen
 * siempre.
 *
 * El precio tampoco se exige entre sedes: el equipo comercial gestiona por
 * fuera cualquier diferencia con el cliente (decision 2026-11-30). La orden y
 * la boleta conservan el monto cobrado; la UI avisa la diferencia.
 */
function equivalenceBlockers(
    source: MembershipTicketTypeSnapshot,
    target: MembershipTicketTypeSnapshot
): MembershipChangeBlocker[] {
    const crossSite = source.eventId !== target.eventId
    const diffs: string[] = []
    if (!crossSite && source.price !== target.price) {
        diffs.push(`precio (${source.price} vs ${target.price})`)
    }
    if (source.monthlyClassLimit !== target.monthlyClassLimit) {
        diffs.push(`clases al mes (${source.monthlyClassLimit} vs ${target.monthlyClassLimit})`)
    }
    if (source.membershipDurationMonths !== target.membershipDurationMonths) {
        diffs.push(
            `duracion (${source.membershipDurationMonths} vs ${target.membershipDurationMonths})`
        )
    }
    if (source.isPackage !== target.isPackage) diffs.push("modalidad de paquete")
    if (source.packageDaysCount !== target.packageDaysCount) diffs.push("cantidad de dias")
    if (source.capacityByDate !== target.capacityByDate) diffs.push("modalidad de cupo por fecha")
    if (source.allowMultipleDailyScans !== target.allowMultipleDailyScans) {
        diffs.push("regla de reingreso")
    }
    if (source.membershipScheduleKey !== target.membershipScheduleKey) {
        diffs.push(`plan (${source.membershipScheduleKey} vs ${target.membershipScheduleKey})`)
    }
    if (!crossSite) {
        if (source.servilexSucursalCode !== target.servilexSucursalCode) {
            diffs.push("sucursal del servicio")
        }
        if (source.servilexServiceCode !== target.servilexServiceCode) diffs.push("servicio")
        if (source.servilexDisciplineCode !== target.servilexDisciplineCode) {
            diffs.push("disciplina")
        }
        if (source.servilexPoolCode !== target.servilexPoolCode) diffs.push("piscina")
    }
    if (diffs.length === 0) return []
    return [
        {
            code: "TARGET_NOT_EQUIVALENT",
            message: `El tipo destino no es equivalente al origen en: ${diffs.join(", ")}. La orden y la boleta no se tocan, asi que el destino tiene que valer exactamente lo mismo.`,
        },
    ]
}

function planTransfer(
    snapshot: MembershipChangeSnapshot,
    intent: Extract<MembershipChangeIntent, { kind: "TRANSFER" }>
): MembershipChangePlan {
    const targetType = intent.targetType
    const genericSameEvent = intent.allowAnySameEventTicket === true
    const scheduleInput = intent.scheduleInput ?? null
    const { sourceType } = snapshot
    const targetUsesDateCapacity = usesTicketDateCapacity({
        eventCategory: targetType.eventCategory,
        capacityByDate: targetType.capacityByDate,
    })
    const blockers = [
        ...commonBlockers(snapshot, { requireMatricula: !genericSameEvent }),
        ...invoiceBlockers(snapshot),
    ]
    let overCapacityOverride =
        intent.allowOverCapacity === true &&
        !targetUsesDateCapacity &&
        targetType.capacity !== 0 &&
        targetType.sold + 1 > targetType.capacity

    // Deriva previa entre las dos fuentes de "en que evento esta el carnet":
    // lo que se escribe es `Ticket.eventId`, pero el tipo de entrada trae el
    // suyo. Si ya no coinciden, mover el `ticketTypeId` y decidir el `eventId`
    // contra cualquiera de las dos deja medio movimiento en silencio.
    // scripts/change-academia-schedule.ts afirmaba esta igualdad antes de tocar
    // nada; aqui es un bloqueo.
    if (snapshot.ticket.eventId !== sourceType.eventId) {
        blockers.push({
            code: "TICKET_EVENT_DRIFT",
            message: `El carnet apunta al evento ${snapshot.ticket.eventId} pero su tipo de entrada pertenece al evento ${sourceType.eventId}. Con esa inconsistencia el cambio no procede: requiere revision manual antes de mover nada.`,
        })
    }

    if (targetType.id === sourceType.id) {
        blockers.push({
            code: "TARGET_SAME_AS_SOURCE",
            message: "El tipo destino es el mismo que el actual.",
        })
        return { ok: false, blockers }
    }

    if (genericSameEvent && targetType.eventId !== snapshot.ticket.eventId) {
        blockers.push({
            code: "TARGET_OTHER_EVENT",
            message: "Desde este panel solo se puede cambiar a otra alternativa del mismo evento.",
        })
    }

    blockers.push(...equivalenceBlockers(sourceType, targetType))

    // Ningun cambio emite boleta. La sincronizacion de comprobantes
    // (syncServilexInvoices) vuelve a correr si una orden ya pagada se
    // re-procesa (IPN tardio, reconcile) y arma las boletas con el tipo ACTUAL
    // del item: si el origen no facturaba y el destino si, apareceria una
    // boleta nueva. Las boletas ya emitidas por matricula no se duplican
    // (isCoveredByIssuedAcMatricula), y presencial/cortesia nunca sincronizan.
    if (
        sourceType.servilexEnabled === false &&
        targetType.servilexEnabled === true &&
        !PROVIDERS_SIN_BOLETA.has(snapshot.order.provider.trim().toUpperCase())
    ) {
        blockers.push({
            code: "TARGET_WOULD_INVOICE",
            message:
                "El tipo actual no emite boleta y el destino si: si la orden se re-procesa se generaria una boleta nueva. Un cambio de sede u horario no debe emitir boleta; elige un destino sin boleta o corrigelo por script.",
        })
    }

    if (!targetType.isActive) {
        blockers.push({ code: "TARGET_INACTIVE", message: "El tipo destino esta desactivado." })
    }
    if (
        !targetUsesDateCapacity &&
        targetType.capacity !== 0 &&
        targetType.sold + 1 > targetType.capacity &&
        !intent.allowOverCapacity
    ) {
        blockers.push({
            code: "TARGET_FULL",
            message: `El tipo destino no tiene cupo: ${targetType.sold} vendidos de ${targetType.capacity}.`,
        })
    }

    if (targetUsesDateCapacity) {
        try {
            const attendees = Array.isArray(snapshot.orderItem.attendeeData)
                ? snapshot.orderItem.attendeeData
                : []
            const reservations = buildTicketDateReservationCounts({
                attendees,
                quantity: snapshot.orderItem.quantity,
                validDays: targetType.validDays,
                eventStartDate: targetType.eventStartDate,
                eventEndDate: targetType.eventEndDate,
                ticketLabel: targetType.name,
                requiredSelections: getRequiredTicketDateSelections(targetType),
            })
            for (const [dateKey, quantity] of reservations) {
                const inventory = targetType.dateInventories.find(
                    (row) => row.date.toISOString().slice(0, 10) === dateKey
                )
                if (!inventory || !inventory.isEnabled) {
                    blockers.push({
                        code: "TARGET_FULL",
                        message: `El destino no tiene inventario habilitado para el ${dateKey}.`,
                    })
                    continue
                }
                if (
                    inventory.capacity > 0 &&
                    inventory.sold + quantity > inventory.capacity
                ) {
                    if (intent.allowOverCapacity) {
                        overCapacityOverride = true
                    } else {
                        blockers.push({
                            code: "TARGET_FULL",
                            message: `El destino no tiene cupo el ${dateKey}: ${inventory.sold} ocupados de ${inventory.capacity}.`,
                        })
                    }
                }
            }
        } catch (error) {
            blockers.push({
                code: "TARGET_NOT_EQUIVALENT",
                message: error instanceof Error ? error.message : "Las fechas compradas no aplican al destino.",
            })
        }
    }
    if (sourceType.sold < 1) {
        blockers.push({
            code: "SOURCE_SOLD_EMPTY",
            message: "El contador de vendidos del tipo origen ya esta en cero; descontar lo dejaria negativo.",
        })
    }

    // Horario: solo aplica si la sede destino tiene catalogo. En VMT la franja
    // ES el tipo, asi que no hay nada que reescribir.
    const targetProfile = getMembershipScheduleProfile(
        targetType.sucursalCode,
        targetType.membershipScheduleKey
    )
    // El horario que rige hoy (con horarios por mes, no necesariamente la base)
    // es el que se intenta conservar en el destino.
    const beforeSelection = getCurrentSelection(snapshot)
    let afterSelection: MembershipScheduleSelection | null = null

    if (targetProfile) {
        const input =
            scheduleInput ??
            (beforeSelection
                ? {
                      category: beforeSelection.category,
                      frequency: beforeSelection.frequency,
                      hours: Object.fromEntries(
                          beforeSelection.groups.map((g) => [g.id, `${g.start}-${g.end}`])
                      ),
                  }
                : null)
        const result = validateMembershipScheduleSelection(
            targetProfile,
            input,
            targetType.sucursalCode ?? ""
        )
        if (!result.ok) {
            blockers.push({
                code: scheduleInput ? "SCHEDULE_INVALID" : "SCHEDULE_REQUIRED",
                message: scheduleInput
                    ? result.error
                    : `El horario actual no existe en el catalogo de la sede destino (${result.error}). Elige uno nuevo para completar el cambio.`,
            })
        } else {
            afterSelection = result.selection
        }
    }

    if (blockers.length > 0) return { ok: false, blockers }

    // Contra `ticket.eventId`, que es LO QUE SE ESCRIBE, no contra
    // `sourceType.eventId`. Llegados aqui el bloqueo de deriva ya garantizo que
    // son el mismo valor, pero la decision tiene que colgar de la fuente real.
    const sameEvent = snapshot.ticket.eventId === targetType.eventId
    const writes: MembershipChangeWrites = {
        ticket: { ticketTypeId: targetType.id },
        orderItem: { ticketTypeId: targetType.id },
        soldDecrementTypeId: sourceType.id,
        soldIncrementTypeId: targetType.id,
        soldIncrementUsesDateCapacity: targetUsesDateCapacity,
    }
    if (!sameEvent) writes.ticket.eventId = targetType.eventId
    // Los horarios por mes se eligieron contra el catalogo del tipo origen: al
    // moverse se descartan todos y el horario resultante pasa a ser la base.
    // Sin catalogo en el destino se consolida en la base el que rige hoy, para
    // que borrar los meses no reviva un horario de checkout viejo.
    const monthlyIndexes = snapshot.ticket.monthlySchedules.map((row) => row.monthIndex)
    const newBase = afterSelection ?? (monthlyIndexes.length > 0 ? beforeSelection : null)
    if (newBase) {
        writes.ticket.membershipSchedule = newBase
        const attendee = asRecord((snapshot.orderItem.attendeeData as unknown[])[0])
        writes.orderItem.attendeeData = [{ ...attendee, membershipSchedule: newBase }]
    }
    if (monthlyIndexes.length > 0) writes.monthlySchedules = { deleteFromIndex: 0 }
    if (
        genericSameEvent &&
        targetType.eventCategory === "PISCINA_LIBRE" &&
        Array.isArray(snapshot.orderItem.attendeeData)
    ) {
        const attendee = asRecord(snapshot.orderItem.attendeeData[0])
        const shift = getTargetPoolShiftLabel(targetType)
        writes.orderItem.attendeeData = [{
            ...attendee,
            scheduleSelections: normalizeScheduleSelections(attendee.scheduleSelections).map(
                (selection) => ({ ...selection, shift })
            ),
        }]
    }

    return {
        ok: true,
        kind: "TRANSFER",
        label: sameEvent
            ? genericSameEvent
                ? "Cambio de tipo, horario o turno"
                : "Cambio de horario (la franja es el tipo de entrada)"
            : "Cambio de sede",
        before: buildState(
            sourceType,
            beforeSelection,
            sessionKeys(beforeSelection),
            sourceType.sold,
            targetType.sold
        ),
        after: {
            ...buildState(
                targetType,
                afterSelection ?? beforeSelection,
                sessionKeys(afterSelection ?? beforeSelection),
                sourceType.sold - 1,
                targetType.sold + 1
            ),
            capacityOverride: overCapacityOverride,
            ...(monthlyIndexes.length > 0
                ? {
                      monthlyNote: `Se descartan los horarios por mes del carnet (meses ${formatMonthList(monthlyIndexes)}); el horario resultante rige toda la membresia.`,
                  }
                : {}),
        },
        writes,
        fingerprint: buildMembershipChangeFingerprint(snapshot, intent),
        overCapacityOverride,
    }
}
