import { NextResponse } from "next/server"

import { readMembershipScheduleCatalogEntries } from "@/lib/membership-schedule-catalog"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * Horarios de membresía editados en /admin/horarios, para el navegador (checkout
 * y editor de eventos). Solo trae lo que el panel cambió: el resto del catálogo
 * ya viene en el código. Son datos públicos (los mismos que ve el comprador).
 */
export async function GET() {
    try {
        const entries = await readMembershipScheduleCatalogEntries()
        return NextResponse.json(
            { success: true, data: entries },
            { headers: { "Cache-Control": "public, max-age=30, stale-while-revalidate=60" } }
        )
    } catch (error) {
        console.error("Error al leer el catálogo de horarios:", error)
        return NextResponse.json({ success: false, data: [] }, { status: 500 })
    }
}
