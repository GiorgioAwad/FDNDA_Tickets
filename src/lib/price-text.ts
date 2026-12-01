/** Precios escritos en textos ("Pago único de S/ 640", "(S/ 640)"). Módulo puro. */

/** "S/ 640" y "S/ 640.00" → mismo precio; formatea como los textos existentes. */
export function formatPriceText(value: number): string {
    return Number.isInteger(value) ? `S/ ${value}` : `S/ ${value.toFixed(2)}`
}

/** Reemplaza un precio por otro en un texto (S/ 640, S/640, S/ 640.00). */
export function replacePriceInText(text: string, oldPrice: number, newPrice: number): string {
    if (oldPrice === newPrice) return text
    const old = Number.isInteger(oldPrice) ? `${oldPrice}(?:\\.00)?` : oldPrice.toFixed(2).replace(".", "\\.")
    const pattern = new RegExp(`S/\\s?${old}(?![\\d.])`, "g")
    return text.replace(pattern, formatPriceText(newPrice))
}

export function replacePriceInBenefits(benefits: unknown, oldPrice: number, newPrice: number): unknown {
    if (!Array.isArray(benefits)) return benefits
    return benefits.map((benefit) => {
        if (typeof benefit === "string") return replacePriceInText(benefit, oldPrice, newPrice)
        if (benefit && typeof benefit === "object" && typeof (benefit as { text?: unknown }).text === "string") {
            const record = benefit as { text: string }
            return { ...record, text: replacePriceInText(record.text, oldPrice, newPrice) }
        }
        return benefit
    })
}

