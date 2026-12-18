/**
 * Una orden (un solo pago) puede llevar entradas de varios eventos: el carrito
 * permite mezclarlos (p. ej. un plan de academia CDM y otro de VIDENA para dos
 * hijos). El evento de cada ítem es el de su TicketType; Order no guarda evento.
 */

/** Ids de evento únicos y ordenados (orden estable para tomar locks sin deadlocks). */
export function getUniqueSortedEventIds(eventIds: Array<string | null | undefined>): string[] {
    return Array.from(
        new Set(eventIds.filter((id): id is string => typeof id === "string" && id.length > 0))
    ).sort()
}

/**
 * Título para mostrar de una orden: los títulos de sus eventos, sin repetir y en
 * el orden de los ítems. Con un solo evento devuelve ese título tal cual.
 */
export function formatOrderEventTitles(
    titles: Array<string | null | undefined>,
    separator = " + "
): string | null {
    const unique: string[] = []
    for (const title of titles) {
        const trimmed = typeof title === "string" ? title.trim() : ""
        if (trimmed && !unique.includes(trimmed)) unique.push(trimmed)
    }
    return unique.length > 0 ? unique.join(separator) : null
}
