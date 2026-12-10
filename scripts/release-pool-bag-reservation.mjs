/**
 * Libera una reserva de bolsa de piscina (PoolVisitReservation) que NO se usó:
 * la pasa a CANCELLED (el titular recupera el crédito) y devuelve el cupo del
 * horario (ticket_type_date_inventories.sold - 1 y ticket_types.sold - 1),
 * igual que cancelPoolVisit() en src/lib/pool-bag-service.ts pero sin el corte
 * "solo antes del día de la visita" (corrección administrativa).
 *
 * Solo toca reservas en estado RESERVED: una USED (escaneada) aborta.
 *
 * Usa el driver HTTP de Neon (443) porque desde la oficina el 5432 sale bloqueado.
 *
 * Uso (dry-run por defecto):
 *   node --env-file=.env.production scripts/release-pool-bag-reservation.mjs <reservationId> [...]
 *   APPLY=1 node --env-file=.env.production scripts/release-pool-bag-reservation.mjs <reservationId> [...]
 */
import { neon } from "@neondatabase/serverless"

const sql = neon(process.env.DATABASE_URL)
const apply = process.env.APPLY === "1"
const ids = process.argv.slice(2).map((t) => t.trim()).filter(Boolean)

if (ids.length === 0) {
    console.error("Indica al menos un id de reserva.")
    process.exit(1)
}

for (const id of ids) {
    const rows = await sql`
      SELECT r.id, to_char(r.date, 'YYYY-MM-DD') AS date, r.shift, r.status,
             r."sourceTicketTypeId", tt.name AS slot_name,
             t."ticketCode", t."attendeeName",
             inv.sold AS inv_sold, inv.capacity AS inv_capacity
      FROM pool_visit_reservations r
      JOIN tickets t ON t.id = r."ticketId"
      JOIN ticket_types tt ON tt.id = r."sourceTicketTypeId"
      LEFT JOIN ticket_type_date_inventories inv
        ON inv."ticketTypeId" = r."sourceTicketTypeId" AND inv.date = r.date
      WHERE r.id = ${id}`
    const r = rows[0]
    if (!r) {
        console.error(`[${id}] no existe`)
        continue
    }
    console.log(
        `[${id}] ${r.ticketCode} ${r.attendeeName} · ${r.date} ${r.shift} (${r.slot_name}) · ${r.status} · cupo ${r.inv_sold}/${r.inv_capacity}`
    )
    if (r.status !== "RESERVED") {
        console.error(`  -> se omite: estado ${r.status} (solo se liberan RESERVED)`)
        continue
    }
    if (!apply) {
        console.log("  -> DRY-RUN: se pasaría a CANCELLED y se liberaría 1 cupo. Usa APPLY=1 para aplicar.")
        continue
    }
    const [flipped] = await sql.transaction([
        sql`UPDATE pool_visit_reservations
            SET status = 'CANCELLED', "usedAt" = NULL, "updatedAt" = CURRENT_TIMESTAMP
            WHERE id = ${id} AND status = 'RESERVED'
            RETURNING id`,
        sql`UPDATE ticket_type_date_inventories
            SET sold = GREATEST(sold - 1, 0), "updatedAt" = CURRENT_TIMESTAMP
            WHERE "ticketTypeId" = ${r.sourceTicketTypeId} AND date = ${r.date}::date
              AND EXISTS (SELECT 1 FROM pool_visit_reservations WHERE id = ${id} AND status = 'CANCELLED')`,
        sql`UPDATE ticket_types
            SET sold = GREATEST(sold - 1, 0), "updatedAt" = CURRENT_TIMESTAMP
            WHERE id = ${r.sourceTicketTypeId}
              AND EXISTS (SELECT 1 FROM pool_visit_reservations WHERE id = ${id} AND status = 'CANCELLED')`,
    ])
    console.log(flipped.length === 1 ? "  -> APLICADO: CANCELLED + cupo liberado" : "  -> nada que hacer (cambió de estado)")
}
