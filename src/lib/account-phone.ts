export const ACCOUNT_PHONE_ERROR = "Ingresa un número de celular de 9 dígitos."

/** Guarda el mismo formato del registro, incluso al pegar un número con +51. */
export function normalizeAccountPhone(value: unknown): string | null {
    if (typeof value !== "string") return null
    const digits = value.trim().replace(/^\+51/, "").replace(/[ -]/g, "")
    return /^\d{9}$/.test(digits) ? digits : null
}
