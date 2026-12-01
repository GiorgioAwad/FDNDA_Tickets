/**
 * Cupos de piscina libre: lectura de la matriz (horario × fecha) y escritura de
 * un plan de pool-month-plan.ts. La escritura replanifica dentro de la
 * transacción con los horarios bloqueados, así nunca baja un cupo por debajo de
 * lo vendido aunque se venda algo mientras el admin miraba la vista previa.
 */
import { Prisma } from "@prisma/client"

import { prisma } from "@/lib/prisma"
import type { PlannedCell, PoolMatrix, PoolPlan } from "@/lib/pool-month-plan"
import { parseDateOnly } from "@/lib/utils"

type Db = Prisma.TransactionClient | typeof prisma

const dateKey = (date: Date) => date.toISOString().slice(0, 10)

export async function readPoolMatrix(eventId: string, db: Db = prisma): Promise<PoolMatrix & { title: string; sucursalCode: string; isPublished: boolean }> {
    const event = await db.event.findUnique({
        where: { id: eventId },
        select: {
            title: true,
            category: true,
            startDate: true,
            endDate: true,
            isPublished: true,
            servilexSucursalCode: true,
            ticketTypes: {
                where: { isActive: true },
                orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
                select: {
                    id: true,
                    name: true,
                    servilexScheduleCode: true,
                    dateInventories: { select: { date: true, capacity: true, sold: true, isEnabled: true } },
                },
            },
        },
    })
    if (!event) throw new Error("No se encontró el evento.")
    if (event.category !== "PISCINA_LIBRE") throw new Error("Esta herramienta es solo para eventos de piscina libre.")
    return {
        title: event.title,
        sucursalCode: event.servilexSucursalCode,
        isPublished: event.isPublished,
        startDate: dateKey(event.startDate),
        endDate: dateKey(event.endDate),
        slots: event.ticketTypes.map((t) => ({ id: t.id, name: t.name, scheduleCode: t.servilexScheduleCode })),
        cells: event.ticketTypes.flatMap((t) =>
            t.dateInventories.map((inv) => ({
                ticketTypeId: t.id,
                date: dateKey(inv.date),
                capacity: inv.capacity,
                sold: inv.sold,
                isEnabled: inv.isEnabled,
            }))
        ),
    }
}

export async function listPoolEvents() {
    const events = await prisma.event.findMany({
        where: { category: "PISCINA_LIBRE" },
        orderBy: { startDate: "desc" },
        take: 40,
        select: { id: true, title: true, slug: true, startDate: true, endDate: true, isPublished: true, servilexSucursalCode: true },
    })
    return events.map((e) => ({ ...e, startDate: dateKey(e.startDate), endDate: dateKey(e.endDate) }))
}

/**
 * Aplica un plan. `replan` se vuelve a correr con la matriz releída dentro de la
 * transacción (horarios bloqueados) y es ESE resultado el que se escribe.
 */
export async function applyPoolPlan(eventId: string, replan: (fresh: PoolMatrix) => PoolPlan): Promise<{ written: number; plan: PoolPlan }> {
    return prisma.$transaction(
        async (tx) => {
            await tx.$queryRaw(Prisma.sql`SELECT id FROM ticket_types WHERE "eventId" = ${eventId} FOR UPDATE`)
            const fresh = await readPoolMatrix(eventId, tx)
            const plan = replan(fresh)
            if (plan.errors.length > 0) throw new Error(plan.errors.join(" "))
            const writes: PlannedCell[] = plan.cells.filter((c) => c.action !== "NOOP")
            for (const cell of writes) {
                await tx.ticketTypeDateInventory.upsert({
                    where: { ticketTypeId_date: { ticketTypeId: cell.ticketTypeId, date: parseDateOnly(cell.date) } },
                    update: { capacity: cell.capacity, isEnabled: cell.isEnabled },
                    create: { ticketTypeId: cell.ticketTypeId, date: parseDateOnly(cell.date), capacity: cell.capacity, sold: 0, isEnabled: cell.isEnabled },
                })
            }
            return { written: writes.length, plan }
        },
        { timeout: 60_000, maxWait: 10_000 }
    )
}
