/**
 * Mensajes de error del panel admin, escritos para el equipo (no para
 * desarrolladores): qué pasó, si se modificó algo y qué hacer ahora.
 *
 * Regla para mensajes nuevos: nada de códigos internos (PAID, ACTIVE, item,
 * ticketType, script). Si el equipo no puede resolverlo solo, decirlo y pedir que
 * avisen a soporte técnico con el dato que permita ubicar el caso.
 */
export const ADMIN_MESSAGES = {
    unauthorized: "Tu sesión no tiene permiso para esta acción. Inicia sesión con una cuenta de administración.",
    adminOnly: "Solo una cuenta de administración puede hacer este cambio.",
    ticketNotFound: "No se encontró el carnet. Puede que lo hayan anulado; recarga la página.",
    reasonRequired: "Escribe el motivo del cambio (mínimo 5 caracteres). Queda en el historial del carnet.",
    staleTicket:
        "Este carnet cambió desde que abriste la pantalla (otra persona lo modificó). Recarga la página y revisa la vista previa antes de aplicar.",
    orderItemAmbiguous:
        "No se encontró la compra de este carnet de forma única (la orden tiene dos grupos con el mismo plan). Escribe a soporte técnico con el código del carnet.",
    unexpected:
        "Ocurrió un error inesperado y NO se guardó ningún cambio. Intenta de nuevo; si se repite, avisa a soporte técnico con el código del carnet o el nombre del evento.",
} as const
