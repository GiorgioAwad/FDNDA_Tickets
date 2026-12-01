// localStorage que nunca lanza. Algunos navegadores bloquean el acceso: el
// navegador interno de Instagram/Facebook con cookies desactivadas, Safari con
// privacidad estricta o un iframe de terceros. Ahí el solo hecho de leer
// `window.localStorage` lanza SecurityError y tumba el componente que lo usa
// (Sentry: "SecurityError: Failed to read the 'localStorage' property").
// En esos casos se guarda en memoria: el carrito dura mientras la pestaña esté
// abierta, que es suficiente para completar la compra.

const memory = new Map<string, string>()

function storage(): Storage | null {
    if (typeof window === "undefined") return null
    try {
        return window.localStorage
    } catch {
        return null
    }
}

export const safeLocalStorage = {
    getItem(key: string): string | null {
        try {
            const value = storage()?.getItem(key)
            if (value != null) return value
        } catch {
            // cae a memoria
        }
        return memory.get(key) ?? null
    },

    setItem(key: string, value: string): void {
        // En el servidor no hay nada que guardar (y un Map compartido mezclaría usuarios).
        if (typeof window === "undefined") return
        try {
            const s = storage()
            if (s) {
                s.setItem(key, value)
                memory.delete(key)
                return
            }
        } catch {
            // cuota llena o bloqueado: cae a memoria
        }
        memory.set(key, value)
    },

    removeItem(key: string): void {
        memory.delete(key)
        try {
            storage()?.removeItem(key)
        } catch {
            // nada que limpiar
        }
    },
}
