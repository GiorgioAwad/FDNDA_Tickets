import assert from "node:assert/strict"
import test from "node:test"
import { safeLocalStorage } from "./safe-storage"

type GlobalWithWindow = { window?: unknown }

function withWindow(win: unknown, fn: () => void) {
    const g = globalThis as unknown as GlobalWithWindow
    const previous = g.window
    g.window = win
    try {
        fn()
    } finally {
        if (previous === undefined) delete g.window
        else g.window = previous
    }
}

function blockedWindow() {
    // Navegador interno de Instagram/Facebook con cookies bloqueadas: el solo
    // acceso a window.localStorage lanza SecurityError.
    return Object.defineProperty({}, "localStorage", {
        get() {
            throw new DOMException("Failed to read the 'localStorage' property from 'Window'", "SecurityError")
        },
    })
}

function workingWindow() {
    const data = new Map<string, string>()
    return {
        localStorage: {
            getItem: (k: string) => data.get(k) ?? null,
            setItem: (k: string, v: string) => void data.set(k, v),
            removeItem: (k: string) => void data.delete(k),
        },
    }
}

test("no lanza y recuerda en memoria cuando localStorage esta bloqueado", () => {
    withWindow(blockedWindow(), () => {
        assert.equal(safeLocalStorage.getItem("blocked-key"), null)
        safeLocalStorage.setItem("blocked-key", "[1]")
        assert.equal(safeLocalStorage.getItem("blocked-key"), "[1]")
        safeLocalStorage.removeItem("blocked-key")
        assert.equal(safeLocalStorage.getItem("blocked-key"), null)
    })
})

test("usa el localStorage real cuando esta disponible", () => {
    const win = workingWindow()
    withWindow(win, () => {
        safeLocalStorage.setItem("real-key", "x")
        assert.equal(win.localStorage.getItem("real-key"), "x")
        assert.equal(safeLocalStorage.getItem("real-key"), "x")
        safeLocalStorage.removeItem("real-key")
        assert.equal(win.localStorage.getItem("real-key"), null)
    })
})

test("si setItem falla (cuota llena) el valor queda en memoria", () => {
    const win = workingWindow()
    win.localStorage.setItem = () => {
        throw new DOMException("quota", "QuotaExceededError")
    }
    withWindow(win, () => {
        safeLocalStorage.setItem("quota-key", "y")
        assert.equal(safeLocalStorage.getItem("quota-key"), "y")
    })
})

test("en el servidor (sin window) devuelve null", () => {
    withWindow(undefined, () => {
        assert.equal(safeLocalStorage.getItem("ssr-key"), null)
        assert.doesNotThrow(() => safeLocalStorage.setItem("ssr-key", "z"))
    })
})
