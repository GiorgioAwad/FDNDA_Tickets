"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { AlertTriangle, CheckCircle2, Copy, Grid3X3 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"

interface Slot { id: string; name: string; scheduleCode: string | null }
interface Cell { ticketTypeId: string; date: string; capacity: number; sold: number; isEnabled: boolean }
interface Matrix { id: string; title: string; startDate: string; endDate: string; slots: Slot[]; cells: Cell[]; isPublished: boolean; sucursalCode: string }
interface PoolEvent { id: string; title: string; startDate: string; endDate: string; isPublished: boolean; servilexSucursalCode: string }
interface PlannedCell extends Cell { slotName: string; rule: string; action: "INSERT" | "UPDATE" | "NOOP" }
interface Plan { cells: PlannedCell[]; errors: string[]; warnings: string[] }
interface Summary { cells: number; insert: number; update: number; unchanged: number; openSeats: number }
interface HistoryRow { id: string; actorEmail: string; action: string; reason: string | null; createdAt: string }

const DOW_ORDER = [1, 2, 3, 4, 5, 6, 0]
const DOW_LABEL = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"]
const DOW_SHORT = ["Do", "Lu", "Ma", "Mi", "Ju", "Vi", "Sá"]
const weekdayOf = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDay()
function listDates(start: string, end: string) {
    const out: string[] = []
    const c = new Date(`${start}T12:00:00Z`)
    const last = new Date(`${end}T12:00:00Z`)
    while (c <= last) {
        out.push(c.toISOString().slice(0, 10))
        c.setUTCDate(c.getUTCDate() + 1)
    }
    return out
}

function MatrixView({ matrix, plan, holidays }: { matrix: Matrix; plan?: Plan | null; holidays: Set<string> }) {
    const current = useMemo(() => new Map(matrix.cells.map((c) => [`${c.ticketTypeId}|${c.date}`, c])), [matrix])
    const planned = useMemo(() => new Map((plan?.cells ?? []).map((c) => [`${c.ticketTypeId}|${c.date}`, c])), [plan])
    const dates = listDates(matrix.startDate, matrix.endDate)
    return (
        <div className="overflow-x-auto">
            <table className="text-xs">
                <thead>
                    <tr>
                        <th className="sticky left-0 bg-white p-1 text-left">Fecha</th>
                        {matrix.slots.map((s) => (
                            <th key={s.id} className="p-1 font-mono font-normal text-slate-500">{s.name.slice(0, 5)}</th>
                        ))}
                        <th className="p-1 text-slate-500">Total</th>
                    </tr>
                </thead>
                <tbody>
                    {dates.map((date) => {
                        let total = 0
                        const dow = weekdayOf(date)
                        return (
                            <tr key={date} className={holidays.has(date) ? "bg-amber-50" : dow === 0 || dow === 6 ? "bg-slate-50" : ""}>
                                <td className="sticky left-0 whitespace-nowrap bg-inherit p-1 font-mono">
                                    {date.slice(5)} {DOW_SHORT[dow]} {holidays.has(date) ? "★" : ""}
                                </td>
                                {matrix.slots.map((slot) => {
                                    const key = `${slot.id}|${date}`
                                    const p = planned.get(key)
                                    const c = current.get(key)
                                    const value = p ?? c
                                    if (value?.isEnabled) total += value.capacity
                                    const changed = p && p.action !== "NOOP"
                                    return (
                                        <td
                                            key={slot.id}
                                            title={c ? `Vendidos: ${c.sold}` : "Sin configurar"}
                                            className={`p-1 text-center font-mono ${changed ? "bg-sky-100 font-semibold text-sky-900" : ""} ${value && !value.isEnabled ? "text-slate-400" : ""}`}
                                        >
                                            {!value ? "·" : value.isEnabled ? (value.capacity === 0 ? "∞" : value.capacity) : "—"}
                                            {c?.sold ? <span className="text-[10px] text-rose-700">/{c.sold}</span> : null}
                                        </td>
                                    )
                                })}
                                <td className="p-1 text-center font-mono text-slate-600">{total}</td>
                            </tr>
                        )
                    })}
                </tbody>
            </table>
            <p className="mt-1 text-xs text-slate-500">
                Número = cupo abierto · — = cerrado · ∞ = sin límite · /n = ya vendidos · ★ = feriado · en azul = lo que cambiaría.
            </p>
        </div>
    )
}

export default function PiscinaPage() {
    const [events, setEvents] = useState<PoolEvent[]>([])
    const [eventId, setEventId] = useState("")
    const [sourceId, setSourceId] = useState("")
    const [target, setTarget] = useState<Matrix | null>(null)
    const [source, setSource] = useState<Matrix | null>(null)
    const [holidayList, setHolidayList] = useState<Array<{ date: string; name: string }>>([])
    const [sourceHolidays, setSourceHolidays] = useState<string[]>([])
    const [history, setHistory] = useState<HistoryRow[]>([])
    const [tab, setTab] = useState<"copiar" | "bloque">("copiar")
    const [refs, setRefs] = useState<Record<number, string>>({})
    const [holidays, setHolidays] = useState<string[]>([])
    const [extraHolidays, setExtraHolidays] = useState("")
    const [holidayOpen, setHolidayOpen] = useState<string[]>([])
    const [holidayCapacity, setHolidayCapacity] = useState("50")
    const [bulk, setBulk] = useState({ dateFrom: "", dateTo: "", weekdays: [] as number[], slotIds: [] as string[], kind: "CLOSE", capacity: "", extraDates: "" })
    const [plan, setPlan] = useState<Plan | null>(null)
    const [summary, setSummary] = useState<Summary | null>(null)
    const [reason, setReason] = useState("")
    const [busy, setBusy] = useState(false)
    const [feedback, setFeedback] = useState<{ ok: boolean; text: string; details?: string[] } | null>(null)

    const load = useCallback(async (id: string, src?: string) => {
        const qs = new URLSearchParams()
        if (id) qs.set("eventId", id)
        if (src) qs.set("sourceEventId", src)
        const response = await fetch(`/api/admin/pool-month?${qs}`, { cache: "no-store" })
        const payload = await response.json().catch(() => null)
        if (!payload?.success) {
            setFeedback({ ok: false, text: payload?.error ?? "No se pudo cargar la información. Recarga la página." })
            return
        }
        setEvents(payload.data.events)
        if (!id) return
        const t: Matrix = payload.data.target
        setTarget(t)
        setSource(payload.data.source)
        setSourceId(payload.data.source?.id ?? "")
        setHolidayList(payload.data.holidays)
        setSourceHolidays(payload.data.sourceHolidays.map((h: { date: string }) => h.date))
        setHolidays(payload.data.holidays.map((h: { date: string }) => h.date))
        setHistory(payload.data.history)
        const suggested = payload.data.suggestedReferences ?? {}
        setRefs(Object.fromEntries(Object.entries(suggested).filter(([, v]) => v).map(([k, v]) => [Number(k), v as string])))
        // Plantilla de feriado por defecto: 09:00 a 15:00 abiertos (patrón usado en 2026).
        setHolidayOpen(t.slots.filter((s) => s.name >= "09:00" && s.name < "15:00").map((s) => s.name))
        setBulk((b) => ({ ...b, dateFrom: t.startDate, dateTo: t.endDate }))
        setPlan(null)
        setSummary(null)
    }, [])

    useEffect(() => {
        void load("")
    }, [load])

    const holidaySet = useMemo(() => new Set(holidays), [holidays])

    function buildBody(preview: boolean) {
        if (tab === "copiar") {
            const extra = extraHolidays.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)
            return {
                mode: "CLONE",
                eventId,
                sourceEventId: sourceId,
                referenceByDow: refs,
                holidays: [...new Set([...holidays, ...extra])],
                holidayTemplate: { openSlotNames: holidayOpen, capacity: Number(holidayCapacity) },
                preview,
                reason,
            }
        }
        const capacity = Number(bulk.capacity)
        const operation =
            bulk.kind === "OPEN" ? { kind: "OPEN" }
            : bulk.kind === "CLOSE" ? { kind: "CLOSE" }
            : bulk.kind === "SET_CAPACITY" ? { kind: "SET_CAPACITY", capacity }
            : bulk.kind === "OPEN_WITH_CAPACITY" ? { kind: "OPEN_WITH_CAPACITY", capacity }
            : { kind: "DAY_TEMPLATE", openSlotIds: bulk.slotIds, capacity }
        return {
            mode: "BULK",
            eventId,
            dateFrom: bulk.dateFrom,
            dateTo: bulk.dateTo,
            weekdays: bulk.weekdays,
            extraDates: bulk.extraDates.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean),
            slotIds: bulk.slotIds,
            operation,
            preview,
            reason,
        }
    }

    async function send(preview: boolean) {
        setBusy(true)
        setFeedback(null)
        const response = await fetch("/api/admin/pool-month", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(buildBody(preview)),
        })
        const payload = await response.json().catch(() => null)
        setBusy(false)
        if (!payload?.success) {
            setFeedback({ ok: false, text: payload?.error ?? "No se pudo completar. No se guardó nada.", details: payload?.errors })
            if (payload?.data?.plan) setPlan(payload.data.plan)
            return
        }
        if (preview) {
            setPlan(payload.data.plan)
            setSummary(payload.data.summary)
            return
        }
        setFeedback({
            ok: true,
            text: `Listo: ${payload.data.written} cupos actualizados. Ya rige en la web.`,
            details: payload.data.warnings,
        })
        setReason("")
        await load(eventId, sourceId)
    }

    const sourceDatesByDow = useMemo(() => {
        const map: Record<number, string[]> = {}
        if (!source) return map
        for (const d of listDates(source.startDate, source.endDate)) (map[weekdayOf(d)] ??= []).push(d)
        return map
    }, [source])

    function dayTotal(matrix: Matrix, date: string) {
        return matrix.cells.filter((c) => c.date === date && c.isEnabled).reduce((s, c) => s + c.capacity, 0)
    }

    return (
        <div className="space-y-6">
            <div>
                <h1 className="text-2xl font-bold text-slate-900">Piscina libre: cupos del mes</h1>
                <p className="mt-1 max-w-3xl text-sm text-slate-600">
                    Arma los cupos de un mes copiando el anterior (con su semana tipo, sin feriados ni cierres puntuales) y
                    ajusta en bloque: cerrar un horario todo el mes, fijar cupos de fin de semana o aplicar el horario de feriado.
                    Primero crea el evento del mes con <strong>Nueva temporada</strong> o “Duplicar evento”.
                </p>
            </div>

            <Card>
                <CardContent className="grid gap-3 pt-6 md:grid-cols-2">
                    <label className="text-sm">
                        <span className="font-medium text-slate-700">Mes a configurar</span>
                        <select className="mt-1 w-full rounded-md border border-slate-300 bg-white p-2" value={eventId} onChange={(e) => { setEventId(e.target.value); void load(e.target.value) }}>
                            <option value="">Elige el evento…</option>
                            {events.map((e) => (
                                <option key={e.id} value={e.id}>
                                    {e.title} ({e.startDate} a {e.endDate}){e.isPublished ? "" : " · borrador"}
                                </option>
                            ))}
                        </select>
                    </label>
                    {target ? (
                        <label className="text-sm">
                            <span className="font-medium text-slate-700">Copiar desde (mes de origen)</span>
                            <select className="mt-1 w-full rounded-md border border-slate-300 bg-white p-2" value={sourceId} onChange={(e) => { setSourceId(e.target.value); void load(eventId, e.target.value) }}>
                                <option value="">Elige el mes de origen…</option>
                                {events.filter((e) => e.id !== eventId).map((e) => (
                                    <option key={e.id} value={e.id}>
                                        {e.title} ({e.startDate} a {e.endDate})
                                    </option>
                                ))}
                            </select>
                        </label>
                    ) : null}
                </CardContent>
            </Card>

            {target ? (
                <>
                    <div className="flex gap-2">
                        <Button variant={tab === "copiar" ? "default" : "outline"} onClick={() => { setTab("copiar"); setPlan(null) }}>
                            <Copy className="mr-2 h-4 w-4" /> Copiar del mes anterior
                        </Button>
                        <Button variant={tab === "bloque" ? "default" : "outline"} onClick={() => { setTab("bloque"); setPlan(null) }}>
                            <Grid3X3 className="mr-2 h-4 w-4" /> Editar en bloque
                        </Button>
                    </div>

                    {tab === "copiar" ? (
                        <Card>
                            <CardHeader>
                                <CardTitle className="text-lg">Copiar cupos de {source?.title ?? "…"}</CardTitle>
                                <p className="text-sm text-slate-600">
                                    Cada día del nuevo mes copia los cupos de UNA fecha de referencia del mismo día de la semana. El
                                    sistema propone la fecha con el diseño más repetido (sin feriados ni cierres puntuales). Cámbiala si
                                    hace falta.
                                </p>
                            </CardHeader>
                            <CardContent className="space-y-4">
                                {!source ? (
                                    <p className="text-sm text-amber-800">Elige el mes de origen arriba.</p>
                                ) : (
                                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                                        {DOW_ORDER.map((dow) => (
                                            <label key={dow} className="text-sm">
                                                <span className="text-slate-700">{DOW_LABEL[dow]}</span>
                                                <select
                                                    className="mt-1 w-full rounded-md border border-slate-300 bg-white p-1.5"
                                                    value={refs[dow] ?? ""}
                                                    onChange={(e) => { setRefs({ ...refs, [dow]: e.target.value }); setPlan(null) }}
                                                >
                                                    <option value="">—</option>
                                                    {(sourceDatesByDow[dow] ?? []).map((d) => (
                                                        <option key={d} value={d}>
                                                            {d} · {dayTotal(source, d)} cupos{sourceHolidays.includes(d) ? " · feriado" : ""}
                                                        </option>
                                                    ))}
                                                </select>
                                            </label>
                                        ))}
                                    </div>
                                )}
                                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
                                    <p className="font-medium text-amber-900">Feriados del nuevo mes</p>
                                    <div className="mt-1 flex flex-wrap gap-3">
                                        {holidayList.map((h) => (
                                            <label key={h.date} className="flex items-center gap-1">
                                                <input type="checkbox" checked={holidays.includes(h.date)} onChange={(e) => { setHolidays(e.target.checked ? [...holidays, h.date] : holidays.filter((x) => x !== h.date)); setPlan(null) }} />
                                                {h.date.slice(5)} {h.name}
                                            </label>
                                        ))}
                                        {holidayList.length === 0 ? <span className="text-amber-800">No hay feriados nacionales en este mes.</span> : null}
                                    </div>
                                    <Input className="mt-2" value={extraHolidays} onChange={(e) => { setExtraHolidays(e.target.value); setPlan(null) }} placeholder="Otros días con horario de feriado (ej. 2026-12-24, 2026-12-31)" />
                                    <p className="mt-2 font-medium text-amber-900">Horario de feriado</p>
                                    <div className="mt-1 flex flex-wrap gap-2">
                                        {target.slots.map((s) => (
                                            <label key={s.id} className="flex items-center gap-1 font-mono text-xs">
                                                <input type="checkbox" checked={holidayOpen.includes(s.name)} onChange={(e) => { setHolidayOpen(e.target.checked ? [...holidayOpen, s.name] : holidayOpen.filter((x) => x !== s.name)); setPlan(null) }} />
                                                {s.name.slice(0, 5)}
                                            </label>
                                        ))}
                                    </div>
                                    <label className="mt-2 flex items-center gap-2">
                                        Cupo en los horarios abiertos:
                                        <Input className="w-24" value={holidayCapacity} onChange={(e) => { setHolidayCapacity(e.target.value); setPlan(null) }} />
                                        <span className="text-xs text-amber-800">El resto queda cerrado.</span>
                                    </label>
                                </div>
                            </CardContent>
                        </Card>
                    ) : (
                        <Card>
                            <CardHeader>
                                <CardTitle className="text-lg">Editar en bloque</CardTitle>
                                <p className="text-sm text-slate-600">Elige fechas, días y horarios, y qué hacer con ellos.</p>
                            </CardHeader>
                            <CardContent className="space-y-3 text-sm">
                                <div className="flex flex-wrap items-end gap-2">
                                    <label>Desde<Input type="date" value={bulk.dateFrom} onChange={(e) => { setBulk({ ...bulk, dateFrom: e.target.value }); setPlan(null) }} /></label>
                                    <label>Hasta<Input type="date" value={bulk.dateTo} onChange={(e) => { setBulk({ ...bulk, dateTo: e.target.value }); setPlan(null) }} /></label>
                                    <div className="flex gap-1">
                                        {DOW_ORDER.map((dow) => {
                                            const on = bulk.weekdays.includes(dow)
                                            return (
                                                <button key={dow} type="button" className={`rounded-md border px-2 py-1 ${on ? "border-sky-600 bg-sky-600 text-white" : "border-slate-300"}`} onClick={() => { setBulk({ ...bulk, weekdays: on ? bulk.weekdays.filter((d) => d !== dow) : [...bulk.weekdays, dow] }); setPlan(null) }}>
                                                    {DOW_SHORT[dow]}
                                                </button>
                                            )
                                        })}
                                    </div>
                                    <span className="text-xs text-slate-500">Sin días marcados = todos los días.</span>
                                </div>
                                <Input value={bulk.extraDates} onChange={(e) => { setBulk({ ...bulk, extraDates: e.target.value }); setPlan(null) }} placeholder="Fechas sueltas además del rango (ej. 2026-12-24, 2026-12-31)" />
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-medium">Horarios:</span>
                                    <button type="button" className="text-xs text-sky-700 underline" onClick={() => setBulk({ ...bulk, slotIds: target.slots.map((s) => s.id) })}>todos</button>
                                    <button type="button" className="text-xs text-sky-700 underline" onClick={() => setBulk({ ...bulk, slotIds: [] })}>ninguno</button>
                                    {target.slots.map((s) => (
                                        <label key={s.id} className="flex items-center gap-1 font-mono text-xs">
                                            <input type="checkbox" checked={bulk.slotIds.includes(s.id)} onChange={(e) => { setBulk({ ...bulk, slotIds: e.target.checked ? [...bulk.slotIds, s.id] : bulk.slotIds.filter((x) => x !== s.id) }); setPlan(null) }} />
                                            {s.name.slice(0, 5)}
                                        </label>
                                    ))}
                                </div>
                                <div className="flex flex-wrap items-end gap-2">
                                    <label>
                                        Acción
                                        <select className="mt-1 block rounded-md border border-slate-300 bg-white p-2" value={bulk.kind} onChange={(e) => { setBulk({ ...bulk, kind: e.target.value }); setPlan(null) }}>
                                            <option value="CLOSE">Cerrar (no se vende)</option>
                                            <option value="OPEN">Abrir (con el cupo que ya tiene)</option>
                                            <option value="OPEN_WITH_CAPACITY">Abrir con este cupo</option>
                                            <option value="SET_CAPACITY">Cambiar cupo (sin abrir ni cerrar)</option>
                                            <option value="DAY_TEMPLATE">Horario de día especial: abrir SOLO los marcados con este cupo, cerrar el resto</option>
                                        </select>
                                    </label>
                                    {bulk.kind !== "CLOSE" && bulk.kind !== "OPEN" ? (
                                        <label>
                                            Cupo
                                            <Input className="w-24" value={bulk.capacity} onChange={(e) => { setBulk({ ...bulk, capacity: e.target.value }); setPlan(null) }} />
                                        </label>
                                    ) : null}
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => {
                                            setBulk({ ...bulk, kind: "DAY_TEMPLATE", capacity: "50", weekdays: [], dateFrom: "", dateTo: "", extraDates: holidayList.map((h) => h.date).join(", "), slotIds: target.slots.filter((s) => s.name >= "09:00" && s.name < "15:00").map((s) => s.id) })
                                            setPlan(null)
                                        }}
                                    >
                                        Usar plantilla de feriado
                                    </Button>
                                </div>
                            </CardContent>
                        </Card>
                    )}

                    {feedback ? (
                        <div role="status" className={`rounded-lg p-3 text-sm ${feedback.ok ? "bg-emerald-50 text-emerald-900" : "bg-red-50 text-red-800"}`}>
                            <p className="flex items-center gap-2 font-medium">
                                {feedback.ok ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                                {feedback.text}
                            </p>
                            {feedback.details?.length ? (
                                <ul className="mt-1 list-outside list-disc space-y-1 pl-5">
                                    {feedback.details.slice(0, 15).map((d, i) => <li key={i}>{d}</li>)}
                                    {feedback.details.length > 15 ? <li>… y {feedback.details.length - 15} más</li> : null}
                                </ul>
                            ) : null}
                        </div>
                    ) : null}

                    {summary && plan ? (
                        <div className="rounded-lg bg-sky-50 p-3 text-sm text-sky-900">
                            Vista previa: {summary.insert + summary.update} cupos cambian ({summary.insert} nuevos, {summary.update} modificados, {summary.unchanged} iguales).
                            Cupos abiertos del periodo: {summary.openSeats}.
                            {plan.warnings.length ? (
                                <ul className="mt-1 list-outside list-disc pl-5 text-amber-900">
                                    {plan.warnings.slice(0, 10).map((w, i) => <li key={i}>{w}</li>)}
                                </ul>
                            ) : null}
                        </div>
                    ) : null}

                    <Card>
                        <CardContent className="space-y-3 pt-6">
                            <MatrixView matrix={target} plan={plan} holidays={holidaySet} />
                            <label className="block text-sm">
                                <span className="font-medium text-slate-700">Motivo</span>
                                <Input className="mt-1" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ej. Cupos de enero copiados de diciembre; 6pm cerrado por pedido de coordinación" />
                            </label>
                            <div className="flex gap-2">
                                <Button variant="outline" disabled={busy || (tab === "copiar" && !source)} onClick={() => void send(true)}>
                                    Vista previa
                                </Button>
                                <Button disabled={busy || !plan || plan.errors.length > 0 || reason.trim().length < 5} onClick={() => void send(false)}>
                                    Aplicar cambios
                                </Button>
                            </div>
                        </CardContent>
                    </Card>

                    {history.length ? (
                        <Card>
                            <CardHeader><CardTitle className="text-lg">Historial de este mes</CardTitle></CardHeader>
                            <CardContent>
                                <ul className="space-y-1 text-sm text-slate-700">
                                    {history.map((h) => (
                                        <li key={h.id}>
                                            <span className="text-slate-500">{new Date(h.createdAt).toLocaleString("es-PE")}</span> · {h.actorEmail} · {h.action} — {h.reason}
                                        </li>
                                    ))}
                                </ul>
                            </CardContent>
                        </Card>
                    ) : null}
                </>
            ) : null}
        </div>
    )
}
