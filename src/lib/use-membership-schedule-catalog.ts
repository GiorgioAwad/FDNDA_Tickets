"use client"

import { useEffect, useState } from "react"

import { setMembershipScheduleCatalog, type MembershipScheduleCatalogEntry } from "@/lib/membership-schedule"

let loading: Promise<void> | null = null
let loaded = false

function loadCatalog(): Promise<void> {
    if (!loading) {
        loading = fetch("/api/membership-schedules", { cache: "no-store" })
            .then((response) => response.json())
            .then((payload: { success?: boolean; data?: MembershipScheduleCatalogEntry[] }) => {
                if (payload?.success && Array.isArray(payload.data)) setMembershipScheduleCatalog(payload.data)
                loaded = true
            })
            .catch(() => {
                // Sin red: queda el catálogo del código. El servidor valida igual
                // cada compra contra el catálogo vigente.
                loading = null
            })
    }
    return loading
}

/**
 * Carga en el navegador los horarios editados en /admin/horarios para que
 * getMembershipScheduleProfile los vea. Devuelve `ready` (false mientras carga):
 * los componentes que lo usan deben esperar antes de validar horarios.
 */
export function useMembershipScheduleCatalog(): { ready: boolean } {
    const [ready, setReady] = useState(loaded)
    useEffect(() => {
        if (loaded) return
        let cancelled = false
        void loadCatalog().finally(() => {
            if (!cancelled) setReady(true)
        })
        return () => {
            cancelled = true
        }
    }, [])
    return { ready }
}
