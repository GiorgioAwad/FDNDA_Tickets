import { NextRequest, NextResponse } from "next/server"

import { ADMIN_MESSAGES } from "@/lib/admin-messages"
import { getCurrentUser, hasRole } from "@/lib/auth"
import { onEventUpdated } from "@/lib/cached-queries"
import { duplicateEvent, EventDuplicationError, type DuplicateEventInput } from "@/lib/event-duplication"

export const runtime = "nodejs"

export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const user = await getCurrentUser()
        if (!user || !hasRole(user.role, "ADMIN")) {
            return NextResponse.json({ success: false, error: ADMIN_MESSAGES.unauthorized }, { status: 401 })
        }
        const { id } = await params
        const body = (await request.json().catch(() => ({}))) as DuplicateEventInput
        const created = await duplicateEvent(id, body, user.id)
        await onEventUpdated(created.id)
        return NextResponse.json({
            success: true,
            data: { id: created.id, slug: created.slug, title: created.title },
        })
    } catch (error) {
        if (error instanceof EventDuplicationError) {
            return NextResponse.json({ success: false, error: error.message }, { status: error.status })
        }
        console.error("[duplicate-event]", error)
        return NextResponse.json(
            { success: false, error: "No se pudo duplicar el evento y no se creó nada. Intenta de nuevo; si se repite, avisa a soporte técnico." },
            { status: 500 }
        )
    }
}
