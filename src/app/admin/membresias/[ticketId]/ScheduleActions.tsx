"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { AlertCircle, AlertTriangle, CheckCircle2, Clock, Repeat, ShieldAlert } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import type { FrequencyChange, MembershipChangeBlocker, MembershipChangePlan } from "@/lib/membership-transfer"
import type { DetailCandidateType, MembershipDetail } from "./types"

// El plan exitoso (`ok: true`) de membership-transfer.ts: se reutiliza el tipo
// real en vez de duplicar su forma a mano, para no desincronizarse si el
// planificador cambia campos. Se exporta: page.tsx lo necesita para guardar
// el ultimo cambio aplicado (Tarea 10, hallazgo 2).
export type Plan = Extract<MembershipChangePlan, { ok: true }>

type Mode = "schedule" | "transfer"

function usesDailyCapacity(type: DetailCandidateType) {
    return (
        type.eventCategory === "PISCINA_LIBRE" ||
        (type.eventCategory === "EVENTO" && type.capacityByDate)
    )
}

function formatSoles(value: number) {
    const sign = value < 0 ? "-" : ""
    return `${sign}S/ ${Math.abs(value).toFixed(2)}`
}

function shortDateLabel(value: string) {
    return new Intl.DateTimeFormat("es-PE", {
        day: "2-digit",
        month: "short",
        timeZone: "UTC",
    }).format(new Date(`${value}T12:00:00Z`))
}

export function ScheduleActions({
    detail,
    appliedChange,
    onApplied,
    sameEventOnly = false,
}: {
    detail: MembershipDetail
    // Ultimo cambio aplicado con exito para ESTE carnet, dueno de page.tsx.
    // Vive en el padre para sobrevivir a la recarga de la ficha (Tarea 10,
    // hallazgo 2): si viviera aca, el reset por `detail.ticketType.id` de mas
    // abajo lo borraria justo despues de aplicar un cambio de sede.
    appliedChange: Plan | null
    onApplied: (plan: Plan) => void
    /** En el panel de cupos solo corrige horarios dentro del evento elegido. */
    sameEventOnly?: boolean
}) {
    const hasProfile = detail.scheduleProfile !== null
    const [mode, setMode] = useState<Mode>(hasProfile ? "schedule" : "transfer")
    const [category, setCategory] = useState(detail.currentScheduleInput.category ?? "")
    const [frequency, setFrequency] = useState(detail.currentScheduleInput.frequency ?? "")
    const [hours, setHours] = useState<Record<string, string>>(detail.currentScheduleInput.hours)
    const [targetTypeId, setTargetTypeId] = useState("")
    const [reason, setReason] = useState("")
    // El plan PREVISUALIZADO, nunca el aplicado: en cuanto `send(false)` tiene
    // exito se limpia (ver mas abajo). Que este en null es, a la vez, la
    // proteccion contra doble aplicacion sin una vista previa nueva de por
    // medio -no hace falta un booleano `applied` aparte.
    const [plan, setPlan] = useState<Plan | null>(null)
    const [reference, setReference] = useState("")
    const [confirmed, setConfirmed] = useState(false)
    const adjustment = plan?.after.frequencyChange
    const needsSettlement = Boolean(adjustment?.amountCents)
    const [blockers, setBlockers] = useState<MembershipChangeBlocker[]>([])
    const [error, setError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [occupancy, setOccupancy] = useState<Record<string, number>>({})
    const [occupancyStatus, setOccupancyStatus] = useState<"idle" | "loading" | "ready" | "error">("idle")
    // Planes con cupo por franja (verano): reservados (pagados + pendientes) y cupo
    // por "tipo|categoria|frecuencia|grupo|inicio-fin". La ocupacion de arriba solo
    // cuenta membresias vigentes HOY, que en verano (inicia en enero) siempre es 0.
    const [slotCapacity, setSlotCapacity] = useState<Record<string, { reserved: number; capacity: number }>>({})
    const [allowOverCapacity, setAllowOverCapacity] = useState(false)

    // Token de secuencia: solo la respuesta de la peticion MAS RECIENTE puede
    // tocar el estado. Sin esto, si el admin cambia la seleccion mientras una
    // vista previa esta en vuelo, la respuesta tardia puede repoblar `plan`
    // con el resultado de una seleccion vieja que ya nadie ve en pantalla
    // (Tarea 10, hallazgo 1). Se complementa -no reemplaza- con deshabilitar
    // el formulario completo mientras `busy`.
    const requestSeqRef = useRef(0)

    // Si el carnet cambio de tipo (se aplico un cambio de sede/horario-tipo),
    // los valores locales quedan referidos al tipo VIEJO: categoria, hora,
    // lista de candidatos, y hasta si corresponde mostrar el selector en
    // cascada. Se reinicia todo desde el `detail` fresco que trae el reload.
    // La confirmacion de "aplicado" no se toca aca: la dueña es page.tsx.
    useEffect(() => {
        setMode(detail.scheduleProfile !== null ? "schedule" : "transfer")
        setCategory(detail.currentScheduleInput.category ?? "")
        setFrequency(detail.currentScheduleInput.frequency ?? "")
        setHours(detail.currentScheduleInput.hours)
        setTargetTypeId("")
        setPlan(null)
        setReference("")
        setConfirmed(false)
        setBlockers([])
        setError(null)
        setAllowOverCapacity(false)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [detail.ticket.id, detail.ticketType.id])

    const candidateTypes = useMemo(
        () =>
            sameEventOnly
                ? detail.candidateTypes.filter((candidate) => candidate.sameEvent)
                : detail.candidateTypes,
        [detail.candidateTypes, sameEventOnly]
    )
    const selectedTargetType = useMemo(
        () => candidateTypes.find((candidate) => candidate.id === targetTypeId) ?? null,
        [candidateTypes, targetTypeId]
    )
    const targetUsesDailyCapacity = Boolean(
        selectedTargetType && usesDailyCapacity(selectedTargetType)
    )
    const targetDailyRows = useMemo(() => {
        if (!selectedTargetType || !targetUsesDailyCapacity) return []

        return detail.dateChange.currentSelections.map((selection) => {
            const inventory = selectedTargetType.dateInventories.find(
                (row) => row.date.slice(0, 10) === selection.date
            )
            const capacity = inventory?.capacity ?? selectedTargetType.capacity
            const sold = inventory?.sold ?? 0

            return {
                date: selection.date,
                shift: selection.shift,
                capacity,
                sold,
                isEnabled: inventory?.isEnabled ?? false,
                available: capacity === 0 ? null : Math.max(capacity - sold, 0),
                isFull: Boolean(inventory?.isEnabled && capacity > 0 && sold >= capacity),
            }
        })
    }, [detail.dateChange.currentSelections, selectedTargetType, targetUsesDailyCapacity])
    const targetFullDates = targetDailyRows.filter((row) => row.isFull)
    const targetIsFull = Boolean(
        selectedTargetType &&
            (targetUsesDailyCapacity
                ? targetFullDates.length > 0
                : selectedTargetType.capacity > 0 &&
                  selectedTargetType.sold >= selectedTargetType.capacity)
    )

    // Ocupacion de la sede que se esta mirando, para no mandar a nadie a una
    // franja llena. Clave: "weekday|start-end".
    const occupancyEventId = useMemo(() => {
        if (mode === "schedule") return detail.event.id
        return selectedTargetType?.eventId ?? ""
    }, [mode, selectedTargetType, detail.event.id])

    useEffect(() => {
        // Se limpia de entrada: si no, mientras llega la respuesta del evento
        // NUEVO se siguen viendo los numeros del evento anterior (Tarea 10,
        // hallazgo menor).
        setOccupancy({})
        setSlotCapacity({})
        setOccupancyStatus(occupancyEventId ? "loading" : "idle")
        if (!occupancyEventId) return
        let cancelled = false
        void (async () => {
            try {
                const response = await fetch(
                    `/api/admin/membership-slot-capacities?eventId=${occupancyEventId}`,
                    { cache: "no-store" }
                )
                const payload = await response.json()
                if (cancelled || !response.ok || !payload.success) return
                const map: Record<string, { reserved: number; capacity: number }> = {}
                for (const report of payload.data.plans as Array<{
                    ticketTypeId: string
                    slots: Array<{ category: string; frequency: string; groupId: string; start: string; end: string; paid: number; pending: number; capacity: number }>
                }>) {
                    for (const slot of report.slots) {
                        map[`${report.ticketTypeId}|${slot.category}|${slot.frequency}|${slot.groupId}|${slot.start}-${slot.end}`] = {
                            reserved: slot.paid + slot.pending,
                            capacity: slot.capacity,
                        }
                    }
                }
                setSlotCapacity(map)
            } catch {
                // Sin cupos por franja se muestra la ocupacion normal.
            }
        })()
        void (async () => {
            try {
                const response = await fetch(
                    `/api/admin/membership-occupancy?eventId=${occupancyEventId}`,
                    { cache: "no-store" }
                )
                if (!response.ok) throw new Error("No se pudo cargar cuántos alumnos hay por horario. Recarga la página.")
                const payload = await response.json()
                if (cancelled) return
                if (!payload.success || !payload.data.occupancy) {
                    throw new Error("No se pudo cargar cuántos alumnos hay por horario. Recarga la página.")
                }
                const map: Record<string, number> = {}
                for (const cell of payload.data.occupancy.dayLoad) {
                    map[`${cell.weekday}|${cell.start}-${cell.end}`] = cell.total
                }
                setOccupancy(map)
                setOccupancyStatus("ready")
            } catch {
                if (!cancelled) setOccupancyStatus("error")
            }
        })()
        return () => {
            cancelled = true
        }
    }, [occupancyEventId])

    // La cascada de horas y la ocupacion tienen que mirar el catalogo del
    // tipo que de verdad va a regir despues del cambio: en "schedule" es el
    // tipo ACTUAL (se edita en el sitio); en "transfer" es el tipo DESTINO
    // elegido -sus horas pueden no tener nada que ver con las del origen
    // (Tarea 10, hallazgo 3). Sin destino elegido no hay cascada que mostrar,
    // igual que cuando el destino no tiene catalogo (la franja ES el tipo).
    const activeProfile =
        mode === "transfer" ? (selectedTargetType?.scheduleProfile ?? null) : detail.scheduleProfile
    const activeCategory = activeProfile?.categories.find((c) => c.id === category) ?? null
    const activeFrequency = activeCategory?.frequencies.find((f) => f.id === frequency) ?? null

    // Cualquier cambio en el formulario invalida la vista previa: el plan (y
    // la huella que trae adentro) dejan de corresponder a lo que se va a
    // mandar. No se reinicia el motivo: no cambia lo que se escribiria.
    const reset = () => {
        setPlan(null)
        setReference("")
        setConfirmed(false)
        setBlockers([])
        setError(null)
    }

    const endpoint =
        mode === "schedule"
            ? `/api/admin/memberships/${detail.ticket.id}/schedule`
            : `/api/admin/memberships/${detail.ticket.id}/transfer`

    const body = (preview: boolean) => {
        const common = { preview, reason }
        // La huella de la vista previa solo se reenvia al aplicar: es lo que
        // deja al servidor abortar si el carnet cambio entre que se
        // previsualizo y este click. En la vista previa todavia no hay nada
        // que proteger.
        const fingerprintField = !preview && plan ? { fingerprint: plan.fingerprint } : {}
        if (mode === "schedule") {
            return { ...common, ...fingerprintField, selection: { category, frequency, hours } }
        }
        return {
            ...common,
            ...fingerprintField,
            targetTicketTypeId: targetTypeId,
            selection: category && frequency ? { category, frequency, hours } : undefined,
            allowOverCapacity,
            eventTicketsScope: sameEventOnly,
            settlement: !preview && needsSettlement && adjustment
                ? { operation: adjustment.operation, amountCents: adjustment.amountCents, confirmed, reference: reference.trim() }
                : undefined,
        }
    }

    const send = async (preview: boolean) => {
        const seq = ++requestSeqRef.current
        setBusy(true)
        setBlockers([])
        setError(null)
        try {
            const response = await fetch(endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body(preview)),
            })
            let payload: {
                success: boolean
                data?: { plan: Plan }
                blockers?: MembershipChangeBlocker[]
                error?: string
            }
            try {
                payload = await response.json()
            } catch {
                // Respuesta no-JSON (por ejemplo una pagina de error HTML):
                // sin esto, response.json() revienta con un SyntaxError del
                // navegador en ingles (Tarea 10, hallazgo menor).
                if (seq !== requestSeqRef.current) return
                setError("El servidor respondió algo inesperado y no se guardó nada. Recarga la página e intenta de nuevo; si se repite, avisa a soporte técnico.")
                setPlan(null)
                return
            }
            // Ignora respuestas obsoletas: una peticion mas nueva ya esta en
            // vuelo o ya resolvio (Tarea 10, hallazgo 1).
            if (seq !== requestSeqRef.current) return
            if (!payload.success) {
                // Bloqueo de reglas de negocio: 409 con `blockers`, SIN
                // `error`. Cada mensaje ya viene en espanol y redactado para
                // el admin, se muestra tal cual. Un fallo de verdad (500, u
                // otro rechazo previo a la planificacion) trae `error` en su
                // lugar y no `blockers`. Un `blockers` vacio (no deberia
                // pasar, pero si pasa) no debe dejar la pantalla muda: cae al
                // mensaje generico.
                if (Array.isArray(payload.blockers) && payload.blockers.length > 0) {
                    setBlockers(payload.blockers)
                } else {
                    setError(payload.error ?? "No se pudo completar el cambio y no se guardó nada. Intenta de nuevo.")
                }
                setPlan(null)
                return
            }
            const resultPlan = (payload.data as { plan: Plan }).plan
            setReference("")
            setConfirmed(false)
            if (preview) {
                setPlan(resultPlan)
            } else {
                // Se limpia el plan: ya se aplico, y sin un plan en pantalla
                // "Aplicar cambio" queda deshabilitado hasta la proxima vista
                // previa. La confirmacion (con el plan REPLANIFICADO que de
                // verdad se escribio dentro de la transaccion) la guarda el
                // padre, que sobrevive a la recarga de la ficha.
                setPlan(null)
                onApplied(resultPlan)
            }
        } catch (err) {
            if (seq !== requestSeqRef.current) return
            setError(err instanceof Error && err.message !== "Failed to fetch" ? err.message : "No hay conexión con el servidor. Revisa tu internet e intenta de nuevo; no se guardó nada.")
            setPlan(null)
        } finally {
            if (seq === requestSeqRef.current) setBusy(false)
        }
    }

    return (
        <Card>
            <CardHeader>
                <CardTitle className="flex items-center gap-2">
                    <Repeat className="h-5 w-5" />
                    {sameEventOnly ? "Cambiar horario, días o frecuencia" : "Cambiar horario, frecuencia o sede"}
                </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4 text-sm" aria-busy={busy}>
                <div className="flex flex-wrap gap-2">
                    {hasProfile ? (
                        <Button
                            variant={mode === "schedule" ? "default" : "outline"}
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                                setMode("schedule")
                                setCategory(detail.currentScheduleInput.category ?? "")
                                setFrequency(detail.currentScheduleInput.frequency ?? "")
                                setHours(detail.currentScheduleInput.hours)
                                reset()
                            }}
                        >
                            Horario semanal
                        </Button>
                    ) : null}
                    {!sameEventOnly || !hasProfile || candidateTypes.length > 0 ? <Button
                        variant={mode === "transfer" ? "default" : "outline"}
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                            setMode("transfer")
                            setTargetTypeId("")
                            setCategory("")
                            setFrequency("")
                            setHours({})
                            setAllowOverCapacity(false)
                            reset()
                        }}
                    >
                        {hasProfile
                            ? sameEventOnly ? "Cambiar frecuencia" : "Cambiar frecuencia o sede"
                            : detail.ticketType.monthlyClassLimit ? "Cambiar horario o frecuencia" : "Cambiar horario o turno"}
                    </Button> : null}
                </div>

                {mode === "transfer" ? (
                    <label className="block">
                        <span className="text-xs uppercase tracking-wide text-slate-500">
                            {detail.ticketType.monthlyClassLimit ? "Nuevo plan del carnet" : "Horario o días de destino"}
                        </span>
                        <select
                            className="mt-1 w-full rounded-md border border-slate-300 p-2"
                            value={targetTypeId}
                            disabled={busy}
                            onChange={(e) => {
                                setTargetTypeId(e.target.value)
                                // El catalogo de horas del nuevo destino no
                                // tiene por que parecerse al del anterior
                                // (Tarea 10, hallazgo 3): se limpia la
                                // cascada en vez de arrastrar una seleccion
                                // que puede no existir alla.
                                setCategory("")
                                setFrequency("")
                                setHours({})
                                setAllowOverCapacity(false)
                                reset()
                            }}
                        >
                            <option value="">Selecciona…</option>
                            {candidateTypes.map((type: DetailCandidateType) => (
                                <option key={type.id} value={type.id}>
                                    {type.sameEvent ? "" : `${type.eventTitle} · `}
                                    {type.name}{" "}
                                    {usesDailyCapacity(type)
                                        ? "(cupo por fecha)"
                                        : `(${type.sold}${type.capacity > 0 ? `/${type.capacity}` : ""} vendidos)`}
                                    {type.price !== detail.ticketType.price
                                        ? ` · precio distinto: ${formatSoles(type.price)}`
                                        : ""}
                                </option>
                            ))}
                        </select>
                        {candidateTypes.length === 0 ? (
                            <p className="mt-1 text-slate-500">
                                No hay otros planes u horarios compatibles disponibles.
                            </p>
                        ) : null}
                    </label>
                ) : null}

                {mode === "transfer" && selectedTargetType ? (
                    targetUsesDailyCapacity ? (
                        <div className="rounded-xl bg-slate-50 p-4">
                            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
                                Cupo en las fechas compradas
                            </p>
                            <div className="mt-3 divide-y divide-slate-200">
                                {targetDailyRows.map((row) => (
                                    <div
                                        key={`${row.date}|${row.shift ?? ""}`}
                                        className="flex items-center justify-between gap-4 py-2 first:pt-0 last:pb-0"
                                    >
                                        <span className="font-medium text-slate-800">
                                            {shortDateLabel(row.date)}
                                            {row.shift ? ` · ${row.shift}` : ""}
                                        </span>
                                        {!row.isEnabled ? (
                                            <span className="text-sm font-semibold text-red-700">
                                                Sin inventario habilitado
                                            </span>
                                        ) : (
                                            <span
                                                className={`text-sm font-semibold tabular-nums ${
                                                    row.isFull ? "text-red-700" : "text-emerald-700"
                                                }`}
                                            >
                                                {row.sold}/{row.capacity === 0 ? "sin tope" : row.capacity} ocupados
                                                {row.available === null ? "" : ` · ${row.available} libres`}
                                            </span>
                                        )}
                                    </div>
                                ))}
                            </div>
                        </div>
                    ) : (
                        <div className="grid gap-3 rounded-xl bg-slate-50 p-4 sm:grid-cols-3">
                            <div>
                                <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Ocupados</p>
                                <p className="mt-1 text-xl font-semibold tabular-nums text-slate-950">
                                    {selectedTargetType.sold}
                                </p>
                            </div>
                            <div>
                                <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Cupo</p>
                                <p className="mt-1 text-xl font-semibold tabular-nums text-slate-950">
                                    {selectedTargetType.capacity === 0 ? "Sin tope" : selectedTargetType.capacity}
                                </p>
                            </div>
                            <div>
                                <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Disponibles</p>
                                <p className={`mt-1 text-xl font-semibold tabular-nums ${targetIsFull ? "text-red-700" : "text-emerald-700"}`}>
                                    {selectedTargetType.capacity === 0
                                        ? "Sin tope"
                                        : Math.max(selectedTargetType.capacity - selectedTargetType.sold, 0)}
                                </p>
                            </div>
                        </div>
                    )
                ) : null}

                {mode === "transfer" &&
                selectedTargetType &&
                selectedTargetType.price !== detail.ticketType.price ? (
                    <p role="status" className="flex gap-2 rounded-xl bg-amber-50 p-4 text-amber-950 ring-1 ring-amber-200">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                        <span>
                            Tarifa actual {formatSoles(detail.ticketType.price)} → nueva tarifa {formatSoles(selectedTargetType.price)}.{" "}
                            {selectedTargetType.price > detail.ticketType.price ? "Pago" : "Reembolso"} de{" "}
                            {formatSoles(Math.abs(selectedTargetType.price - detail.ticketType.price))}.{" "}
                            {selectedTargetType.sameEvent
                                ? "Previsualiza el cambio para verificar el cupo y registrar la operación."
                                : "Coordina la diferencia con el cliente."}{" "}
                            La orden y la boleta originales se mantienen.
                        </span>
                    </p>
                ) : null}

                {mode === "transfer" && targetIsFull ? (
                    <label className="flex cursor-pointer gap-3 rounded-xl bg-amber-50 p-4 text-amber-950 ring-1 ring-amber-200">
                        <input
                            type="checkbox"
                            checked={allowOverCapacity}
                            disabled={busy}
                            onChange={(event) => {
                                setAllowOverCapacity(event.target.checked)
                                reset()
                            }}
                            className="mt-1 h-4 w-4 rounded border-amber-400 text-amber-700 focus:ring-amber-600"
                        />
                        <span>
                            <span className="flex items-center gap-2 font-semibold">
                                <ShieldAlert className="h-4 w-4" />
                                Autorizar sobrecupo de una persona
                            </span>
                            <span className="mt-1 block text-xs leading-5 text-amber-800">
                                {targetUsesDailyCapacity
                                    ? `Las fechas ${targetFullDates
                                          .map((row) => shortDateLabel(row.date))
                                          .join(", ")} estan llenas. La excepcion y el motivo quedaran en el historial.`
                                    : `El destino quedara con ${
                                          selectedTargetType ? selectedTargetType.sold + 1 : "—"
                                      } inscritos para un cupo de ${selectedTargetType?.capacity}. La excepcion y el motivo quedaran en el historial.`}
                            </span>
                        </span>
                    </label>
                ) : null}

                {activeProfile ? (
                    <div className="grid gap-3 sm:grid-cols-2">
                        <label className="block">
                            <span className="text-xs uppercase tracking-wide text-slate-500">Categoria</span>
                            <select
                                className="mt-1 w-full rounded-md border border-slate-300 p-2"
                                value={category}
                                disabled={busy}
                                onChange={(e) => {
                                    setCategory(e.target.value)
                                    setFrequency("")
                                    setHours({})
                                    reset()
                                }}
                            >
                                <option value="">Selecciona…</option>
                                {activeProfile.categories.map((c) => (
                                    <option key={c.id} value={c.id}>
                                        {c.label}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label className="block">
                            <span className="text-xs uppercase tracking-wide text-slate-500">Frecuencia</span>
                            <select
                                className="mt-1 w-full rounded-md border border-slate-300 p-2"
                                value={frequency}
                                disabled={busy || !activeCategory}
                                onChange={(e) => {
                                    setFrequency(e.target.value)
                                    setHours({})
                                    reset()
                                }}
                            >
                                <option value="">Selecciona…</option>
                                {activeCategory?.frequencies.map((f) => (
                                    <option key={f.id} value={f.id}>
                                        {f.label}
                                    </option>
                                ))}
                            </select>
                        </label>
                        {activeFrequency?.dayGroups.map((group) => (
                            <label key={group.id} className="block">
                                <span className="text-xs uppercase tracking-wide text-slate-500">
                                    <Clock className="mr-1 inline h-3 w-3" />
                                    {group.label}
                                </span>
                                <select
                                    className="mt-1 w-full rounded-md border border-slate-300 p-2"
                                    value={hours[group.id] ?? ""}
                                    disabled={busy}
                                    onChange={(e) => {
                                        setHours({ ...hours, [group.id]: e.target.value })
                                        reset()
                                    }}
                                >
                                    <option value="">Selecciona…</option>
                                    {group.hours.map((hour) => {
                                        const value = `${hour.start}-${hour.end}`
                                        const slotTypeId = mode === "transfer" ? selectedTargetType?.id : detail.ticketType.id
                                        const slot = slotCapacity[`${slotTypeId}|${category}|${frequency}|${group.id}|${value}`]
                                        if (slot) {
                                            const isCurrent =
                                                mode === "schedule" &&
                                                detail.currentScheduleInput.category === category &&
                                                detail.currentScheduleInput.frequency === frequency &&
                                                detail.currentScheduleInput.hours[group.id] === value
                                            const full = !isCurrent && slot.reserved >= slot.capacity
                                            return (
                                                <option key={value} value={value}>
                                                    {hour.start} - {hour.end} · {slot.reserved}/{slot.capacity} reservados
                                                    {full ? " · LLENO" : ""}
                                                    {isCurrent ? " · actual" : ""}
                                                </option>
                                            )
                                        }
                                        // Peor caso entre TODOS los dias del
                                        // grupo, no solo el primero: en un
                                        // grupo multi-dia (ej. PLATA L-V) solo
                                        // mirar weekdays[0] subestima el dia
                                        // mas lleno (Tarea 10, hallazgo menor).
                                        const load = group.weekdays.reduce(
                                            (max, weekday) =>
                                                Math.max(max, occupancy[`${weekday}|${value}`] ?? 0),
                                            0
                                        )
                                        return (
                                            <option key={value} value={value}>
                                                {hour.start} - {hour.end}
                                                {occupancyStatus === "loading"
                                                    ? " · cargando cupo…"
                                                    : occupancyStatus === "error"
                                                      ? " · cupo no disponible"
                                                      : occupancyStatus === "ready"
                                                        ? ` · ${load} en la franja`
                                                        : ""}
                                            </option>
                                        )
                                    })}
                                </select>
                            </label>
                        ))}
                    </div>
                ) : null}
                {activeProfile && occupancyStatus === "error" ? (
                    <p role="alert" className="rounded-lg bg-amber-50 p-3 text-amber-900">
                        No se pudo consultar la ocupacion por franja. Recarga antes de confirmar el cambio.
                    </p>
                ) : null}

                <label className="block" htmlFor="membership-change-reason">
                    <span className="text-xs uppercase tracking-wide text-slate-500">
                        Motivo (queda en el historial)
                    </span>
                    <Input
                        id="membership-change-reason"
                        value={reason}
                        disabled={busy}
                        required
                        aria-describedby="membership-change-reason-help"
                        onChange={(e) => setReason(e.target.value)}
                        placeholder="Ej. Solicitud del apoderado por cambio de turno"
                        className="mt-1"
                    />
                    <span id="membership-change-reason-help" className="mt-1 block text-xs text-slate-500">
                        Mínimo 5 caracteres; si autorizas sobrecupo, mínimo 10 (quién lo autorizó y por qué).
                    </span>
                </label>

                {blockers.length > 0 ? (
                    <div role="alert" className="space-y-2 rounded-lg bg-red-50 p-3 text-red-800">
                        <p className="flex items-center gap-2 font-medium">
                            <AlertTriangle className="h-4 w-4" />
                            No se puede hacer este cambio todavía
                        </p>
                        <p className="text-sm">No se modificó nada. Revisa lo siguiente:</p>
                        <ul className="list-outside list-disc space-y-1 pl-5">
                            {blockers.map((blocker, index) => (
                                <li key={`${blocker.code}-${index}`}>{blocker.message}</li>
                            ))}
                        </ul>
                    </div>
                ) : null}

                {error ? (
                    <p role="alert" className="flex items-center gap-2 rounded-lg bg-red-50 p-3 text-red-800">
                        <AlertCircle className="h-4 w-4" />
                        {error}
                    </p>
                ) : null}

                {appliedChange ? (
                    <div aria-live="polite" className="space-y-2 rounded-lg border border-sky-200 bg-sky-50 p-3">
                        <p className="font-medium text-sky-900">Aplicado · {appliedChange.label}</p>
                        <div className="grid gap-2 sm:grid-cols-2">
                            <PlanColumn title="Antes" state={appliedChange.before} tone="sky" />
                            <PlanColumn title="Despues" state={appliedChange.after} tone="sky" />
                        </div>
                    </div>
                ) : null}

                {plan ? (
                    <div aria-live="polite" className="space-y-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3">
                        <p className="flex flex-wrap items-center gap-2 font-medium text-emerald-900">
                            {plan.label}
                            {plan.overCapacityOverride ? (
                                <span className="rounded-full bg-amber-200 px-2 py-0.5 text-xs font-semibold text-amber-950">
                                    Sobrecupo +1
                                </span>
                            ) : null}
                        </p>
                        <div className="grid gap-2 sm:grid-cols-2">
                            <PlanColumn title="Antes" state={plan.before} tone="emerald" />
                            <PlanColumn title="Despues" state={plan.after} tone="emerald" />
                        </div>
                    </div>
                ) : null}

                {needsSettlement && adjustment ? (
                    <fieldset disabled={busy} className="space-y-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950">
                        <legend className="px-1 font-semibold">Verificación de la diferencia</legend>
                        <p>Este panel solo registra operaciones ya realizadas. Verifica el comprobante antes de continuar.</p>
                        <label className="block">
                            Referencia de la operación o comprobante
                            <Input
                                className="mt-1 bg-white"
                                value={reference}
                                required
                                maxLength={120}
                                onChange={event => {
                                    setReference(event.target.value)
                                    setConfirmed(false)
                                }}
                            />
                        </label>
                        <label className="flex items-start gap-2 font-medium">
                            <input
                                type="checkbox"
                                className="mt-1"
                                disabled={!reference.trim()}
                                checked={confirmed}
                                onChange={event => setConfirmed(event.target.checked)}
                            />
                            <span>
                                {adjustment.operation === "PAYMENT"
                                    ? "Confirmo que el alumno pagó"
                                    : "Confirmo que el alumno recibió el reembolso de"}{" "}
                                {formatSoles(adjustment.amountCents / 100)}.
                            </span>
                        </label>
                    </fieldset>
                ) : null}

                <div className="flex gap-2">
                    <Button
                        variant="outline"
                        disabled={
                            busy ||
                            (activeProfile !== null && occupancyStatus !== "ready") ||
                            (mode === "transfer" && (!targetTypeId || (targetIsFull && !allowOverCapacity)))
                        }
                        onClick={() => void send(true)}
                    >
                        Previsualizar
                    </Button>
                    <Button
                        disabled={
                            busy ||
                            plan === null ||
                            (needsSettlement && (!confirmed || !reference.trim())) ||
                            (activeProfile !== null && occupancyStatus !== "ready") ||
                            reason.trim().length < (plan?.overCapacityOverride ? 10 : 5)
                        }
                        onClick={() => void send(false)}
                    >
                        <CheckCircle2 className="mr-2 h-4 w-4" />
                        Aplicar cambio
                    </Button>
                </div>
            </CardContent>
        </Card>
    )
}

function PlanColumn({
    title,
    state,
    tone,
}: {
    title: string
    state: Plan["before"]
    tone: "emerald" | "sky"
}) {
    return (
        <div>
            <p
                className={`text-xs uppercase tracking-wide ${
                    tone === "sky" ? "text-sky-700" : "text-emerald-700"
                }`}
            >
                {title}
            </p>
            <p className="text-slate-900">{state.ticketTypeName}</p>
            <p className="text-slate-600">Sede {state.sucursalCode ?? "—"}</p>
            <p className="text-slate-600">{state.scheduleSummary}</p>
            {state.frequencyChange ? <FrequencyChangeSummary change={state.frequencyChange} /> : null}
            {state.monthlyNote ? <p className="text-amber-800">{state.monthlyNote}</p> : null}
            {state.familyNote ? <p className="text-sky-800">{state.familyNote}</p> : null}
            <p className="text-slate-500">
                Vendidos origen {state.sourceSold}
                {state.targetSold !== null ? ` · destino ${state.targetSold}` : ""}
            </p>
        </div>
    )
}

export function FrequencyChangeSummary({ change }: { change: FrequencyChange }) {
    return (
        <p className="mt-1 break-words font-medium text-slate-800">
            {change.fromWeekly && change.toWeekly
                ? `${change.fromWeekly} → ${change.toWeekly} clases por semana`
                : `${change.fromClasses} → ${change.toClasses} clases al mes`} ·{" "}
            {change.operation === "NONE"
                ? "Sin diferencia de precio"
                : `${change.operation === "PAYMENT" ? "Pago" : "Reembolso"} de ${formatSoles(change.amountCents / 100)}`}
            {change.reference ? ` · Referencia ${change.reference}` : ""}
        </p>
    )
}
