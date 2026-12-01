/**
 * Cambio del documento (DNI / CE / pasaporte) del asistente de un carnet desde
 * el panel. Reemplaza a los scripts change-<persona>.ts / correct-*-dni.ts.
 *
 * El documento vive en DOS lugares que se actualizan juntos: Ticket.attendeeDni
 * (lo que buscan el escáner y la asistencia manual) y la entrada del alumno en
 * OrderItem.attendeeData (dni). La boleta emitida NO cambia (el comprador
 * fiscal es quien pagó). Módulo PURO.
 */
import { locateTicketAttendee } from "@/lib/membership-transfer"

export class AttendeeDocumentError extends Error {}

export type AttendeeDocumentType = "DNI" | "CE" | "PASAPORTE"

export function normalizeAttendeeDocument(type: unknown, number: unknown): { type: AttendeeDocumentType; number: string } {
    const docType: AttendeeDocumentType = type === "CE" || type === "PASAPORTE" ? type : "DNI"
    const value = typeof number === "string" || typeof number === "number" ? String(number).replace(/[\s.-]/g, "").toUpperCase() : ""
    if (docType === "DNI" && !/^\d{8}$/.test(value)) {
        throw new AttendeeDocumentError("El DNI debe tener exactamente 8 números.")
    }
    if (docType === "CE" && !/^[A-Z0-9]{8,12}$/.test(value)) {
        throw new AttendeeDocumentError("El carnet de extranjería debe tener entre 8 y 12 letras o números.")
    }
    if (docType === "PASAPORTE" && !/^[A-Z0-9]{6,12}$/.test(value)) {
        throw new AttendeeDocumentError("El pasaporte debe tener entre 6 y 12 letras o números.")
    }
    return { type: docType, number: value }
}

export interface AttendeeDocumentPlan {
    index: number
    attendeeData: unknown[]
    beforeDocument: string
    afterDocument: string
}

export function planAttendeeDocumentChange(input: {
    ticket: { status: string; attendeeName: string | null; attendeeDni: string | null }
    orderStatus: string
    attendeeData: unknown
    document: { type: AttendeeDocumentType; number: string }
    /** Otros carnets ACTIVOS del mismo evento que ya usan el documento nuevo. */
    duplicates: Array<{ ticketCode: string; attendeeName: string | null }>
}): AttendeeDocumentPlan {
    const { ticket, attendeeData, document } = input
    if (ticket.status !== "ACTIVE" || input.orderStatus !== "PAID") {
        throw new AttendeeDocumentError("Solo se puede cambiar el documento de carnets activos de compras pagadas.")
    }
    const before = (ticket.attendeeDni ?? "").trim().toUpperCase()
    if (before === document.number) throw new AttendeeDocumentError("El documento nuevo es igual al actual.")
    if (input.duplicates.length > 0) {
        const who = input.duplicates.map((d) => `${d.attendeeName ?? "(sin nombre)"} (carnet ${d.ticketCode})`).join(", ")
        throw new AttendeeDocumentError(
            `Ese documento ya lo usa otro carnet activo del mismo evento: ${who}. Si es la misma persona, anula el carnet duplicado primero; si no, revisa el número.`
        )
    }
    const attendees = Array.isArray(attendeeData) ? attendeeData : []
    if (attendees.length === 0) throw new AttendeeDocumentError("La compra no guardó los datos del alumno. Escribe a soporte técnico con el código del carnet.")
    const { index } = locateTicketAttendee(attendees, ticket)
    if (index === null) {
        throw new AttendeeDocumentError(
            `Esta compra incluye ${attendees.length} alumnos y no se pudo saber cuál es el de este carnet. Corrige primero el nombre del asistente para que sea igual al de la compra.`
        )
    }
    const current = attendees[index]
    if (!current || typeof current !== "object" || Array.isArray(current)) {
        throw new AttendeeDocumentError("Los datos del alumno en la compra no tienen un formato válido. Escribe a soporte técnico.")
    }
    const record = current as Record<string, unknown>
    const updated: Record<string, unknown> = { ...record, dni: document.number }
    if ("documentType" in record) updated.documentType = document.type
    if ("docType" in record) updated.docType = document.type
    return {
        index,
        attendeeData: attendees.map((raw, i) => (i === index ? updated : raw)),
        beforeDocument: before || "(sin documento)",
        afterDocument: document.number,
    }
}

/** Marca en before/after del historial (MembershipAdminChange). */
export const ATTENDEE_DOCUMENT_CHANGE_FIELD = "ATTENDEE_DNI"
