import { Prisma } from "@prisma/client"

import { prisma } from "@/lib/prisma"

/**
 * Deja rastro de una acción operativa del panel. Nunca hace fallar la acción:
 * si la bitácora no se puede escribir, se registra en el log del servidor.
 */
export async function logAdminAction(entry: {
    actorEmail: string
    area: "PISCINA" | "TEMPORADA" | "HORARIOS" | "MEMBRESIA"
    action: string
    targetId?: string | null
    reason?: string | null
    summary?: unknown
}): Promise<void> {
    try {
        await prisma.adminActionLog.create({
            data: {
                actorEmail: entry.actorEmail,
                area: entry.area,
                action: entry.action,
                targetId: entry.targetId ?? null,
                reason: entry.reason ?? null,
                summary: entry.summary === undefined ? Prisma.JsonNull : (entry.summary as Prisma.InputJsonValue),
            },
        })
    } catch (error) {
        console.error("[admin-action-log] no se pudo registrar", entry.area, entry.action, error)
    }
}

export async function listAdminActions(area: string, targetId?: string, take = 20) {
    return prisma.adminActionLog.findMany({
        where: { area, ...(targetId ? { targetId } : {}) },
        orderBy: { createdAt: "desc" },
        take,
    })
}
