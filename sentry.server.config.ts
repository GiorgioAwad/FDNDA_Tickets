import * as Sentry from "@sentry/nextjs"

Sentry.init({
    dsn: process.env.SENTRY_DSN,
    enabled: process.env.NODE_ENV === "production",

    // Performance: captura 20% de transacciones del servidor
    tracesSampleRate: 0.2,

    ignoreErrors: [
        // Bug interno de Node (undici/web streams) cuando el visitante cierra la
        // pestaña mientras Next todavía transmite la respuesta. Inofensivo.
        "transformAlgorithm is not a function",
    ],
})
