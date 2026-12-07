export const TICKET_SITE_REVIEW_MESSAGE = "No pudimos confirmar la sede de esta entrada. Comunícate con soporte con el código de tu entrada."

export function eventSiteNeedsReview(event: { servilexSucursalCode?: string; venue?: string; location?: string }): boolean {
    const siteText = `${event.venue ?? ""} ${event.location ?? ""}`.toLowerCase().replace(/\s+/g, " ")
    // El código 01 se usó como default en datos antiguos. Ante una contradicción
    // entre Campo de Marte y Videna, no se puede asumir cuál de los dos es correcto.
    return (event.servilexSucursalCode === "01" && /\bvidena\b/.test(siteText))
        || (event.servilexSucursalCode === "03" && /\bcampo de marte\b/.test(siteText))
}
