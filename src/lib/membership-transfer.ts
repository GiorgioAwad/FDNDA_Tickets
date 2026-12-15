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
import { isSummerMembership } from "@/lib/membership-config"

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

/** Otro item de la misma orden: se usa para juntar al alumno que se separa de
 *  una compra familiar con el item que ya tenga el tipo destino. */
export interface MembershipOrderItemSnapshot {
    id: string
    ticketTypeId: string | null
    quantity: number
    unitPrice: number
    attendeeData: unknown
}

export interface MembershipChangeSnapshot {
    ticket: {
        id: string
        status: string
        eventId: string
        ticketTypeId: string
        /** Identidad del carnet: ubica a SU asistente dentro de un item que
         *  agrupa a varios (compra familiar). Opcionales por compatibilidad. */
        attendeeName?: string | null
        attendeeDni?: string | null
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
        /** Todos los items de la orden (incluido el del carnet). */
        items?: MembershipOrderItemSnapshot[]
    }
    orderItem: {
        id: string
        ticketTypeId: string
        quantity: number
        /** Precio unitario cobrado. Hace falta para separar una compra familiar
         *  sin descuadrar el total de la orden. */
        unitPrice?: number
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
          preview?: boolean
          settlement?: unknown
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
    | "SETTLEMENT_REQUIRED"

export interface FrequencyChange {
    fromWeekly: number | null
    toWeekly: number | null
    fromClasses: number
    toClasses: number
    fromPrice: number
    toPrice: number
    operation: "PAYMENT" | "REFUND" | "NONE"
    amountCents: number
    reference?: string
}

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
    /** Compra familiar: que pasa con los hermanos del mismo item. */
    familyNote?: string
    frequencyChange?: FrequencyChange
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
    /**
     * Compra familiar (un item con varios alumnos) que cambia de tipo: el
     * alumno del carnet sale de su item y pasa a uno propio, o se junta con el
     * item de la misma orden que ya tenga el tipo destino. Nunca quedan dos
     * items del mismo tipo en una orden (findMembershipOrderItem los exige
     * unicos). Si viene, `orderItem` no se usa.
     */
    orderItemSplit?: {
        source: { quantity: number; subtotal: number; attendeeData: unknown[] }
        target:
            | { mode: "MERGE"; itemId: string; quantity: number; subtotal: number; attendeeData: unknown[] }
            | { mode: "CREATE"; ticketTypeId: string; unitPrice: number; attendeeData: unknown[] }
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

function roundMoney(value: number): number {
    return Math.round(value * 100) / 100
}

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
    attendeeDni: string | null,
    attendeeName?: string | null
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
    // Sin DNI ni nombre que desambiguen (o con dos asistentes que comparten
    // ambos), no hay forma de decidir cual de las boletas es la de este alumno.
    const { index } = locateTicketAttendee(attendeeData, { attendeeDni, attendeeName })
    return {
        matricula: index === null ? null : readMatricula(attendeeData[index]),
        attendeeCount: attendeeData.length,
        isFamilyPurchase: true,
    }
}

function normalizePersonName(value: unknown): string {
    if (typeof value !== "string") return ""
    return value
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toUpperCase()
}

export interface TicketAttendeeLocation {
    /** Posicion del asistente del carnet dentro de attendeeData, o null. */
    index: number | null
    /** Cuantos asistentes trae el item. */
    count: number
}

/**
 * Ubica, dentro del attendeeData de un item, la entrada del alumno de UN carnet.
 * Con un solo asistente es esa. En una compra familiar (dos hermanos en el mismo
 * plan = un item con quantity 2) se busca por DNI y, si el DNI no alcanza (el
 * padre inscribio a los dos con su propio DNI, o el carnet no lo trae), por
 * nombre. Solo se acepta una coincidencia UNICA: nunca se adivina.
 */
export function locateTicketAttendee(
    attendeeData: unknown,
    ticket: { attendeeName?: string | null; attendeeDni?: string | null }
): TicketAttendeeLocation {
    if (!Array.isArray(attendeeData) || attendeeData.length === 0) return { index: null, count: 0 }
    if (attendeeData.length === 1) return { index: 0, count: 1 }
    const entries = attendeeData.map((raw, index) => ({ index, entry: asRecord(raw) }))
    const dni = normalizeDoc(ticket.attendeeDni)
    const name = normalizePersonName(ticket.attendeeName)
    const byDni = dni ? entries.filter(({ entry }) => normalizeDoc(entry.dni) === dni) : []
    if (byDni.length === 1) return { index: byDni[0].index, count: attendeeData.length }
    // Si varios comparten el DNI, el nombre decide entre ESOS; si nadie lo
    // tiene, entre todos.
    const pool = byDni.length > 1 ? byDni : entries
    const byName = name ? pool.filter(({ entry }) => normalizePersonName(entry.name) === name) : []
    if (byName.length === 1) return { index: byName[0].index, count: attendeeData.length }
    return { index: null, count: attendeeData.length }
}

function describeAttendees(attendees: unknown[]): string {
    return attendees
        .map((raw) => {
            const entry = asRecord(raw)
            const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : "(sin nombre)"
            const dni = normalizeDoc(entry.dni)
            return dni ? `${name} – DNI ${dni}` : name
        })
        .join("; ")
}

/** Alumno de este carnet dentro del item (para compras familiares, el ubicado). */
function getTicketAttendee(snapshot: MembershipChangeSnapshot): { index: number; entry: Record<string, unknown> } | null {
    const attendees = snapshot.orderItem.attendeeData
    if (!Array.isArray(attendees)) return null
    const { index } = locateTicketAttendee(attendees, snapshot.ticket)
    if (index === null) return null
    const raw = attendees[index]
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    return { index, entry: raw as Record<string, unknown> }
}

/** Reemplaza la entrada del alumno del carnet y deja intactas las de sus hermanos. */
function replaceTicketAttendee(
    snapshot: MembershipChangeSnapshot,
    next: Record<string, unknown>
): unknown[] {
    const attendees = snapshot.orderItem.attendeeData as unknown[]
    const located = getTicketAttendee(snapshot)
    return attendees.map((raw, index) => (index === located?.index ? next : raw))
}

/**
 * Asistentes y cantidad que el cambio realmente mueve: en una compra familiar
 * solo el alumno de este carnet, no todo el item. La ruta los usa para liberar y
 * reservar inventario por fecha.
 */
export function getChangeAttendees(snapshot: MembershipChangeSnapshot): { attendees: unknown[]; quantity: number } {
    const attendees = Array.isArray(snapshot.orderItem.attendeeData) ? snapshot.orderItem.attendeeData : []
    if (snapshot.orderItem.quantity <= 1) return { attendees, quantity: snapshot.orderItem.quantity }
    const located = getTicketAttendee(snapshot)
    return located ? { attendees: [located.entry], quantity: 1 } : { attendees, quantity: snapshot.orderItem.quantity }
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
        ticketId: snapshot.ticket.id,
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
        // Cantidad del item y posicion del alumno: si un hermano se separo
        // entre la vista previa y el "Aplicar", el plan ya no es el mismo.
        q: snapshot.orderItem.quantity,
        ai: locateTicketAttendee(snapshot.orderItem.attendeeData, snapshot.ticket).index,
        sold: snapshot.sourceType.sold,
        i: intent
            ? {
                  k: intent.kind,
                  tt: intent.kind === "TRANSFER" ? intent.targetType.id : null,
                  tariffs: intent.kind === "TRANSFER"
                      ? [snapshot.sourceType, intent.targetType].map(type => [
                            type.price, type.monthlyClassLimit, type.membershipDurationMonths,
                            type.membershipScheduleKey, type.servilexServiceCode,
                        ])
                      : undefined,
                  s: normalizeScheduleIntent(intent.scheduleInput),
                  oc: intent.kind === "TRANSFER" ? intent.allowOverCapacity === true : false,
                  ge: intent.kind === "TRANSFER" ? intent.allowAnySameEventTicket === true : false,
              }
            : null,
    })
}

const TICKET_STATUS_LABELS: Record<string, string> = {
    ACTIVE: "activo",
    USED: "usado",
    CANCELLED: "anulado",
    EXPIRED: "vencido",
    REFUNDED: "reembolsado",
}
const ORDER_STATUS_LABELS: Record<string, string> = {
    PAID: "pagada",
    PENDING: "pendiente de pago",
    CANCELLED: "anulada",
    FAILED: "fallida",
    REFUNDED: "reembolsada",
    EXPIRED: "vencida",
}
function describeTicketStatus(status: string): string {
    return TICKET_STATUS_LABELS[status] ?? `en estado ${status}`
}
function describeOrderStatus(status: string): string {
    return ORDER_STATUS_LABELS[status] ?? `en estado ${status}`
}

function commonBlockers(
    snapshot: MembershipChangeSnapshot,
    options: { requireMatricula?: boolean } = {}
): MembershipChangeBlocker[] {
    const blockers: MembershipChangeBlocker[] = []
    if (snapshot.ticket.status !== "ACTIVE") {
        blockers.push({
            code: "TICKET_NOT_ACTIVE",
            message: `Este carnet está ${describeTicketStatus(snapshot.ticket.status)}. Solo se pueden corregir carnets activos.`,
        })
    }
    if (snapshot.order.status !== "PAID") {
        blockers.push({
            code: "ORDER_NOT_PAID",
            message: `La compra de este carnet está ${describeOrderStatus(snapshot.order.status)}. Solo se corrigen carnets de compras pagadas.`,
        })
    }
    const attendees = snapshot.orderItem.attendeeData
    const list = Array.isArray(attendees) ? attendees : []
    const allObjects = list.every(
        (entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry)
    )
    if (list.length === 0 || !allObjects) {
        blockers.push({
            code: "ATTENDEE_DATA_INVALID",
            message:
                "La compra no guardó los datos del alumno (nombre, DNI, matrícula), así que el sistema no sabe a quién corresponde este carnet. Escribe a soporte técnico con el código del carnet para que lo reparen.",
        })
        return blockers
    }
    if (list.length !== snapshot.orderItem.quantity) {
        blockers.push({
            code: "ATTENDEE_DATA_INVALID",
            message: `La compra dice ${snapshot.orderItem.quantity} entrada(s) pero tiene ${list.length} alumno(s) registrados. Los datos no cuadran; escribe a soporte técnico con el código del carnet.`,
        })
        return blockers
    }
    const located = getTicketAttendee(snapshot)
    if (!located) {
        const ticketDni = normalizeDoc(snapshot.ticket.attendeeDni)
        const ticketName = snapshot.ticket.attendeeName?.trim() || "(sin nombre)"
        blockers.push({
            code: "ORDER_ITEM_NOT_INDIVIDUAL",
            message: `Esta compra incluye ${list.length} alumnos (${describeAttendees(list)}) y no se pudo saber cuál es el de este carnet (${ticketName}${ticketDni ? ` – DNI ${ticketDni}` : ""}): ni el DNI ni el nombre coinciden con uno solo. Corrige primero el nombre del asistente del carnet para que sea igual al de la compra y vuelve a intentar.`,
        })
        return blockers
    }
    // Las ventas presenciales y cortesias no emiten boleta: no necesitan una
    // matricula para vincular el comprobante. La identidad individual se exige
    // igual, porque el plan reescribe el snapshot del asistente.
    const requiresMatricula = options.requireMatricula !== false &&
        !PROVIDERS_SIN_BOLETA.has(snapshot.order.provider.trim().toUpperCase())
    if (requiresMatricula && readMatricula(located.entry) === null) {
        blockers.push({
            code: "ATTENDEE_DATA_INVALID",
            message:
                "El alumno de este carnet no tiene matrícula ABIO en la compra, y sin matrícula no se puede ligar el carnet con su boleta. Revisa en Diagnóstico ABIO que la boleta se haya emitido; si no, escribe a soporte técnico.",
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
                "En esta sede el horario no se elige aparte: cada horario es un tipo de entrada distinto (como en VMT). Usa la opción \"Cambiar de horario (tipo de entrada)\".",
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
    const attendee = getTicketAttendee(snapshot)!.entry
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
            // En una compra familiar solo cambia la entrada de ESTE alumno; la
            // del hermano queda igual.
            orderItem: {
                attendeeData: replaceTicketAttendee(snapshot, {
                    ...attendee,
                    membershipSchedule: result.selection,
                }),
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
                    "Esta compra se hizo con pagos de prueba (no se cobró de verdad). Ese carnet se anula; no se le cambia sede ni horario.",
            },
        ]
    }
    // Venta presencial o cortesia: no se emite boleta. No se consulta nada.
    if (PROVIDERS_SIN_BOLETA.has(provider)) return []

    const located = getTicketAttendee(snapshot)
    const matricula = located ? readMatricula(located.entry) : null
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
            message: `No hay boleta emitida para la matrícula ${matricula} de este alumno. Antes de moverlo hay que emitir o corregir su boleta: revísalo en Diagnóstico ABIO o escribe a soporte técnico.`,
        },
    ]
}

// Los planes de una misma academia pueden tener un servicio ABIO diferente
// para cada frecuencia. Los traslados de sede conservan su regla de plan igual.
function getFrequencyChange(
    source: MembershipTicketTypeSnapshot,
    target: MembershipTicketTypeSnapshot
): FrequencyChange | null {
    if (
        source.eventId !== target.eventId ||
        source.eventCategory !== "ACADEMIA" || target.eventCategory !== "ACADEMIA" ||
        !isMembershipTicketType(source) || !isMembershipTicketType(target) ||
        !source.monthlyClassLimit || !target.monthlyClassLimit ||
        isSummerMembership(source.membershipScheduleKey) !== isSummerMembership(target.membershipScheduleKey)
    ) return null

    // Con catálogo se cuentan los días reales (enero puede tener 6 y 9 clases).
    // En carnets sin catálogo la franja es el tipo y rige su límite mensual.
    const weeklyCount = (type: MembershipTicketTypeSnapshot) => {
        const profile = getMembershipScheduleProfile(type.sucursalCode, type.membershipScheduleKey)
        const counts = new Set(profile?.categories.flatMap(category =>
            category.frequencies.map(f => f.dayGroups.reduce((sum, group) => sum + group.weekdays.length, 0))
        ))
        return counts.size === 1 ? Array.from(counts)[0] : null
    }
    const fromWeekly = weeklyCount(source)
    const toWeekly = weeklyCount(target)
    let delta = target.monthlyClassLimit - source.monthlyClassLimit
    if (source.membershipScheduleKey || target.membershipScheduleKey) {
        if (!fromWeekly || !toWeekly || (toWeekly - fromWeekly) * delta < 0) return null
        delta = toWeekly - fromWeekly
    }
    // Comparar las tarifas de los dos planes, incluso en cambios sucesivos.
    // El precio del ítem sigue siendo el de la compra original.
    const cents = Math.round(target.price * 100) - Math.round(source.price * 100)
    if (!delta || !Number.isSafeInteger(cents) || cents * delta < 0) return null
    return {
        fromWeekly,
        toWeekly,
        fromClasses: source.monthlyClassLimit,
        toClasses: target.monthlyClassLimit,
        fromPrice: source.price,
        toPrice: target.price,
        operation: cents > 0 ? "PAYMENT" : cents < 0 ? "REFUND" : "NONE",
        amountCents: Math.abs(cents),
    }
}

export function equivalenceBlockers(
    source: MembershipTicketTypeSnapshot,
    target: MembershipTicketTypeSnapshot,
    frequencyChange = getFrequencyChange(source, target)
): MembershipChangeBlocker[] {
    const crossSite = source.eventId !== target.eventId
    const diffs: string[] = []
    if (!frequencyChange && !crossSite && source.price !== target.price) {
        diffs.push(`precio (S/ ${source.price} vs S/ ${target.price})`)
    }
    if (!frequencyChange && source.monthlyClassLimit !== target.monthlyClassLimit) {
        diffs.push(`clases al mes (${source.monthlyClassLimit} vs ${target.monthlyClassLimit})`)
    }
    if (source.membershipDurationMonths !== target.membershipDurationMonths) {
        diffs.push(
            `duración (${source.membershipDurationMonths} vs ${target.membershipDurationMonths} meses)`
        )
    }
    if (source.isPackage !== target.isPackage) diffs.push("modalidad de paquete")
    if (source.packageDaysCount !== target.packageDaysCount) diffs.push("cantidad de dias")
    if (source.capacityByDate !== target.capacityByDate) diffs.push("modalidad de cupo por fecha")
    if (source.allowMultipleDailyScans !== target.allowMultipleDailyScans) {
        diffs.push("regla de reingreso")
    }
    if (!frequencyChange && source.membershipScheduleKey !== target.membershipScheduleKey) {
        diffs.push(`plan (${source.membershipScheduleKey} vs ${target.membershipScheduleKey})`)
    }
    if (!crossSite) {
        if (source.servilexSucursalCode !== target.servilexSucursalCode) {
            diffs.push("sucursal del servicio")
        }
        if (!frequencyChange && source.servilexServiceCode !== target.servilexServiceCode) diffs.push("servicio")
        if (source.servilexDisciplineCode !== target.servilexDisciplineCode) {
            diffs.push("disciplina")
        }
        if (source.servilexPoolCode !== target.servilexPoolCode) diffs.push("piscina")
    }
    if (diffs.length === 0) return []
    return [
        {
            code: "TARGET_NOT_EQUIVALENT",
            message: `El destino es incompatible con el carnet actual. Revisa estos datos del plan de destino: ${diffs.join(", ")}.`,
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
            message: "Los datos de este carnet están inconsistentes (el carnet y su tipo de entrada apuntan a eventos distintos). No se puede mover hasta repararlo: escribe a soporte técnico con el código del carnet.",
        })
    }

    if (targetType.id === sourceType.id) {
        blockers.push({
            code: "TARGET_SAME_AS_SOURCE",
            message: "El destino elegido es el mismo que tiene el carnet ahora. Elige otro horario o sede.",
        })
        return { ok: false, blockers }
    }

    if (genericSameEvent && targetType.eventId !== snapshot.ticket.eventId) {
        blockers.push({
            code: "TARGET_OTHER_EVENT",
            message: "Desde esta opción solo se puede cambiar a otra entrada del mismo evento. Para cambiar de sede usa \"Cambiar de sede\".",
        })
    }

    const frequencyChange = getFrequencyChange(sourceType, targetType)
    blockers.push(...equivalenceBlockers(sourceType, targetType, frequencyChange))
    if (frequencyChange && frequencyChange.amountCents > 0 && !intent.preview) {
        const settlement = asRecord(intent.settlement)
        const reference = typeof settlement.reference === "string" ? settlement.reference.trim() : ""
        if (
            settlement.confirmed !== true || settlement.operation !== frequencyChange.operation ||
            settlement.amountCents !== frequencyChange.amountCents || !reference || reference.length > 120
        ) {
            const operation = frequencyChange.operation === "PAYMENT" ? "pago" : "reembolso"
            blockers.push({
                code: "SETTLEMENT_REQUIRED",
                message: `Confirma el ${operation} de S/ ${(frequencyChange.amountCents / 100).toFixed(2)} y registra la referencia de la operación.`,
            })
        } else {
            frequencyChange.reference = reference
        }
    }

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
                "El destino emite boleta ABIO y el plan actual no. Si la compra se volviera a procesar se emitiría una boleta nueva, y un cambio de sede u horario nunca debe emitir boleta. Elige un destino que tampoco emita boleta, o pide a soporte técnico que lo mueva.",
        })
    }

    if (!targetType.isActive) {
        blockers.push({ code: "TARGET_INACTIVE", message: `El destino \"${targetType.name}\" está desactivado. Actívalo en el evento o elige otro.` })
    }
    if (
        !targetUsesDateCapacity &&
        targetType.capacity !== 0 &&
        targetType.sold + 1 > targetType.capacity &&
        !intent.allowOverCapacity
    ) {
        blockers.push({
            code: "TARGET_FULL",
            message: `El destino \"${targetType.name}\" está lleno (${targetType.sold} de ${targetType.capacity} cupos). Elige otro, amplía el cupo en el evento o marca \"Permitir sobrecupo\" con un motivo.`,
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
                        message: `El destino no tiene cupos abiertos el ${dateKey}. Ábrelos en el evento (cupos por día) o elige otra fecha.`,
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
                            message: `El destino está lleno el ${dateKey} (${inventory.sold} de ${inventory.capacity}). Elige otra fecha o marca \"Permitir sobrecupo\" con un motivo.`,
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
            message: "El contador de vendidos del plan actual ya está en cero, así que no se puede descontar este carnet. Escribe a soporte técnico para que revisen el conteo.",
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
                    : `El horario actual del alumno no existe en la sede destino (${result.error}). Elige un horario nuevo abajo para completar el cambio.`,
            })
        } else {
            afterSelection = result.selection
        }
    }

    // Compra familiar: el alumno sale de su item. Si la orden ya tiene un item
    // del tipo destino (el hermano ya esta ahi) se junta con el; si no, se le
    // crea uno propio. Nunca quedan dos items del mismo tipo en la orden.
    const isFamilyItem = snapshot.orderItem.quantity > 1
    const unitPrice = snapshot.orderItem.unitPrice ?? null
    const mergeItem = (snapshot.order.items ?? []).find(
        (item) => item.id !== snapshot.orderItem.id && item.ticketTypeId === targetType.id
    )
    if (frequencyChange && !isFamilyItem && mergeItem) {
        blockers.push({
            code: "ORDER_ITEM_NOT_INDIVIDUAL",
            message: "Esta compra ya incluye otro alumno en el plan destino. No se puede duplicar el grupo en la misma orden.",
        })
    }
    if (isFamilyItem && unitPrice === null) {
        blockers.push({
            code: "ORDER_ITEM_NOT_INDIVIDUAL",
            message:
                "Esta compra incluye a varios alumnos y no se pudo leer el precio pagado para separarlos. Recarga la página; si sigue igual, escribe a soporte técnico.",
        })
    }
    if (isFamilyItem && mergeItem && unitPrice !== null && mergeItem.unitPrice !== unitPrice) {
        blockers.push({
            code: "TARGET_NOT_EQUIVALENT",
            message: `En esta misma compra ya hay otro alumno en \"${targetType.name}\", pero pagado a otro precio (S/ ${mergeItem.unitPrice} vs S/ ${unitPrice}). No se pueden juntar en el mismo grupo; escribe a soporte técnico.`,
        })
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
    // Entrada del alumno de este carnet tal como queda en el destino.
    let movedAttendee: Record<string, unknown> = { ...getTicketAttendee(snapshot)!.entry }
    let attendeeChanged = false
    if (newBase) {
        writes.ticket.membershipSchedule = newBase
        movedAttendee = { ...movedAttendee, membershipSchedule: newBase }
        attendeeChanged = true
    }
    if (monthlyIndexes.length > 0) writes.monthlySchedules = { deleteFromIndex: 0 }
    if (genericSameEvent && targetType.eventCategory === "PISCINA_LIBRE") {
        const shift = getTargetPoolShiftLabel(targetType)
        movedAttendee = {
            ...movedAttendee,
            scheduleSelections: normalizeScheduleSelections(movedAttendee.scheduleSelections).map(
                (selection) => ({ ...selection, shift })
            ),
        }
        attendeeChanged = true
    }

    let familyNote: string | undefined
    if (isFamilyItem && unitPrice !== null) {
        const attendees = snapshot.orderItem.attendeeData as unknown[]
        const ownIndex = getTicketAttendee(snapshot)!.index
        const remaining = attendees.filter((_, index) => index !== ownIndex)
        const remainingQuantity = snapshot.orderItem.quantity - 1
        writes.orderItem = {}
        writes.orderItemSplit = {
            source: {
                quantity: remainingQuantity,
                subtotal: roundMoney(unitPrice * remainingQuantity),
                attendeeData: remaining,
            },
            target: mergeItem
                ? {
                      mode: "MERGE",
                      itemId: mergeItem.id,
                      quantity: mergeItem.quantity + 1,
                      subtotal: roundMoney(unitPrice * (mergeItem.quantity + 1)),
                      attendeeData: [
                          ...(Array.isArray(mergeItem.attendeeData) ? mergeItem.attendeeData : []),
                          movedAttendee,
                      ],
                  }
                : {
                      mode: "CREATE",
                      ticketTypeId: targetType.id,
                      unitPrice,
                      attendeeData: [movedAttendee],
                  },
        }
        familyNote = `Esta compra incluía a ${attendees.length} alumnos en el mismo grupo. Solo se mueve a este alumno; ${remaining.length === 1 ? "el otro se queda" : `los otros ${remaining.length} se quedan`} como estaba${remaining.length === 1 ? "" : "n"}. El total pagado y la boleta no cambian.`
    } else if (attendeeChanged) {
        writes.orderItem.attendeeData = [movedAttendee]
    }

    return {
        ok: true,
        kind: "TRANSFER",
        label: frequencyChange ? "Cambio de frecuencia y horario" : sameEvent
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
            ...(frequencyChange ? { frequencyChange } : {}),
            ...(familyNote ? { familyNote } : {}),
            ...(monthlyIndexes.length > 0
                ? {
                      monthlyNote: `Se descartan los horarios por mes del carnet (meses ${formatMonthList(monthlyIndexes)}); el horario resultante rige toda la membresía.`,
                  }
                : {}),
        },
        writes,
        fingerprint: buildMembershipChangeFingerprint(snapshot, intent),
        overCapacityOverride,
    }
}
