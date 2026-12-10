// Qué hacer cuando llega un pago APROBADO de Izipay para una orden.
//
// Izipay deja reintentar dentro del mismo formulario con el mismo nº de pedido.
// Si el primer intento se rechaza, la notificación de rechazo cancela la orden
// (y libera el cupo); si el reintento se aprueba, esa notificación aprobada
// llega sobre una orden CANCELLED. Antes se descartaba con "Order not payable":
// el comprador quedaba cobrado y sin entrada (caso #5UL1AIVZ, 2026-12-10).
//
// Regla: un pago aprobado con firma de Izipay VERIFICADA es dinero real, así que
// reactiva la orden (vuelve a reservar el cupo). Sin firma verificada no se
// reactiva nada: una orden cancelada no puede revivir por un payload sin firmar.
// Merch no se reactiva solo (el stock se maneja aparte): queda para revisión.

export type IzipayOrderStatus = "PENDING" | "PAID" | "CANCELLED" | "REFUNDED"

export interface IzipayPaidHandling {
    /** Pasar a fulfillPaidOrder: reactiva la orden cancelada y reserva cupo. */
    allowCancelledRecovery: boolean
    /** Si no se pudo emitir (p. ej. sin cupo), marcar la orden para revisión manual. */
    flagForReviewOnFailure: boolean
}

export function decideIzipayPaidHandling(input: {
    orderStatus: IzipayOrderStatus | null | undefined
    orderType: string | null | undefined
    signatureVerified: boolean
}): IzipayPaidHandling {
    const signedOnCancelled =
        input.orderStatus === "CANCELLED" && input.signatureVerified

    return {
        allowCancelledRecovery: signedOnCancelled && input.orderType !== "MERCH",
        flagForReviewOnFailure: signedOnCancelled,
    }
}
