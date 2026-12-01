export async function register() {
    if (process.env.NEXT_RUNTIME === "nodejs") {
        await import("../sentry.server.config")
        // Horarios de membresía editados en /admin/horarios: se cargan al
        // arrancar y se refrescan cada minuto (ver membership-schedule-catalog).
        if (process.env.NEXT_PHASE !== "phase-production-build") {
            const { startMembershipScheduleCatalogRefresh } = await import("@/lib/membership-schedule-catalog")
            startMembershipScheduleCatalogRefresh()
        }
    }

    if (process.env.NEXT_RUNTIME === "edge") {
        await import("../sentry.edge.config")
    }
}

export const onRequestError = async (
    ...args: unknown[]
) => {
    const { captureRequestError } = await import("@sentry/nextjs")
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(captureRequestError as any)(...args)
}
