"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { AlertTriangle, ArrowLeft, CheckCircle2, CircleDashed, ExternalLink, Search } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { getSummerCheckoutValidityText, isSummerMembership, SUMMER_CHECKOUT_VALIDITY_MAX_LENGTH } from "@/lib/membership-config"

interface TypeRow {
    id: string
    name: string
    price: number
    sold: number
    isActive: boolean
    membershipScheduleKey: string | null
    servilexEnabled: boolean
    servilexServiceCode: string | null
    servilexPoolCode?: string | null
}

interface EventRow {
    id: string
    slug: string
    title: string
    category: string
    isPublished: boolean
    startDate: string
    endDate: string
    membershipStartFixed: string | null
    summerMembershipLastDay?: string | null
    summerCheckoutValidityText?: string | null
    servilexSucursalCode: string
    sucursalName?: string
    ticketTypes: TypeRow[]
}

interface ReadinessItem {
    ok: boolean
    warning?: boolean
    label: string
    detail?: string
}

interface AbioPlan {
    pool: string | null
    serviceStartDate: string
    types: Array<{
        ticketTypeId: string
        name: string
        serviceCode: string
        serviceDescription: string | null
        rows: Array<{ key: string; category: string; days: string; start: string; end: string; code: string | null }>
    }>
    errors: string[]
}

type Step = "base" | "datos" | "abio" | "publicar"

const dateOnly = (value: string | null | undefined) => (value ? value.slice(0, 10) : "")

function Feedback({ state }: { state: { ok: boolean; text: string; details?: string[] } | null }) {
    if (!state) return null
    return (
        <div role="status" className={`rounded-lg p-3 text-sm ${state.ok ? "bg-emerald-50 text-emerald-900" : "bg-red-50 text-red-800"}`}>
            <p className="flex items-center gap-2 font-medium">
                {state.ok ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                {state.text}
            </p>
            {state.details?.length ? (
                <ul className="mt-2 list-outside list-disc space-y-1 pl-5">
                    {state.details.map((d, i) => (
                        <li key={i}>{d}</li>
                    ))}
                </ul>
            ) : null}
        </div>
    )
}

async function postJson(url: string, body: unknown) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    const payload = await response.json().catch(() => null)
    return payload ?? { success: false, error: "El servidor respondió algo inesperado y no se guardó nada. Intenta de nuevo." }
}

export default function TemporadasPage() {
    const [step, setStep] = useState<Step>("base")
    const [mode, setMode] = useState<"copiar" | "continuar">("copiar")
    const [events, setEvents] = useState<EventRow[]>([])
    const [query, setQuery] = useState("")
    const [base, setBase] = useState<EventRow | null>(null)
    const [target, setTarget] = useState<EventRow | null>(null)
    const [readiness, setReadiness] = useState<{ items: ReadinessItem[]; ready: boolean } | null>(null)
    const [feedback, setFeedback] = useState<{ ok: boolean; text: string; details?: string[] } | null>(null)
    const [busy, setBusy] = useState(false)

    // Paso "datos"
    const [form, setForm] = useState({ title: "", startDate: "", endDate: "", membershipStartFixed: "", updatePriceTexts: true })
    const [typeEdits, setTypeEdits] = useState<Record<string, { name: string; price: string; isActive: boolean }>>({})

    // Paso "abio"
    const [services, setServices] = useState<Record<string, string>>({})
    const [pool, setPool] = useState("")
    const [serviceStartDate, setServiceStartDate] = useState("")
    const [abioPlan, setAbioPlan] = useState<AbioPlan | null>(null)

    // Precios de un evento ya creado
    const [newPrices, setNewPrices] = useState<Record<string, string>>({})
    const [summerLastDay, setSummerLastDay] = useState("")
    const [summerLastDayReason, setSummerLastDayReason] = useState("")
    const [checkoutValidityDraft, setCheckoutValidityDraft] = useState<string | null>(null)
    const [checkoutValidityFeedback, setCheckoutValidityFeedback] = useState<{ ok: boolean; text: string } | null>(null)
    const [withoutAbioReason, setWithoutAbioReason] = useState("")

    const loadEvents = useCallback(async (q: string) => {
        const response = await fetch(`/api/admin/seasons?q=${encodeURIComponent(q)}`, { cache: "no-store" })
        const payload = await response.json().catch(() => null)
        if (payload?.success) setEvents(payload.data)
        else setFeedback({ ok: false, text: payload?.error ?? "No se pudo cargar la lista de eventos. Recarga la página." })
    }, [])

    useEffect(() => {
        const timer = setTimeout(() => void loadEvents(query), 250)
        return () => clearTimeout(timer)
    }, [query, loadEvents])

    const loadTarget = useCallback(async (eventId: string) => {
        const response = await fetch(`/api/admin/seasons/${eventId}`, { cache: "no-store" })
        const payload = await response.json().catch(() => null)
        if (!payload?.success) {
            setFeedback({ ok: false, text: payload?.error ?? "No se pudo cargar el evento." })
            return
        }
        const event: EventRow = payload.data.event
        setTarget(event)
        setReadiness(payload.data.readiness)
        setServices(Object.fromEntries(event.ticketTypes.filter((t) => t.membershipScheduleKey).map((t) => [t.id, t.servilexServiceCode ?? ""])))
        setPool(event.ticketTypes.find((t) => t.servilexPoolCode)?.servilexPoolCode ?? "")
        setNewPrices(Object.fromEntries(event.ticketTypes.map((t) => [t.id, String(t.price)])))
        setSummerLastDay(dateOnly(event.summerMembershipLastDay))
        setSummerLastDayReason("")
        setCheckoutValidityDraft(null)
        setCheckoutValidityFeedback(null)
    }, [])

    function chooseBase(event: EventRow) {
        setFeedback(null)
        if (mode === "continuar") {
            void loadTarget(event.id).then(() => setStep("abio"))
            return
        }
        setBase(event)
        setForm({
            title: "",
            startDate: "",
            endDate: "",
            membershipStartFixed: dateOnly(event.membershipStartFixed),
            updatePriceTexts: true,
        })
        setTypeEdits(Object.fromEntries(event.ticketTypes.map((t) => [t.id, { name: t.name, price: String(t.price), isActive: t.isActive }])))
        setStep("datos")
    }

    async function createSeason() {
        if (!base) return
        setBusy(true)
        setFeedback(null)
        const ticketTypes = Object.fromEntries(
            Object.entries(typeEdits).map(([id, edit]) => [id, { name: edit.name, price: Number(edit.price), isActive: edit.isActive }])
        )
        const payload = await postJson("/api/admin/seasons", {
            sourceEventId: base.id,
            title: form.title,
            startDate: form.startDate,
            endDate: form.endDate,
            membershipStartFixed: form.membershipStartFixed || null,
            ticketTypes,
            updatePriceTexts: form.updatePriceTexts,
        })
        setBusy(false)
        if (!payload.success) {
            setFeedback({ ok: false, text: payload.error ?? "No se pudo crear el evento." })
            return
        }
        setFeedback({ ok: true, text: `Borrador creado: ${payload.data.title}. Sigue con ABIO.` })
        await loadTarget(payload.data.id)
        setStep("abio")
    }

    async function runAbio(preview: boolean) {
        if (!target) return
        setBusy(true)
        setFeedback(null)
        const payload = await postJson(`/api/admin/seasons/${target.id}`, {
            action: "ABIO",
            services,
            pool: pool || null,
            serviceStartDate: serviceStartDate || null,
            preview,
        })
        setBusy(false)
        if (payload.data?.plan) setAbioPlan(payload.data.plan)
        if (!payload.success) {
            setFeedback({ ok: false, text: payload.error ?? "No se pudo enlazar ABIO.", details: payload.errors })
            return
        }
        if (!preview) {
            setFeedback({ ok: true, text: "ABIO enlazado. Las ventas de este evento emitirán boleta con el horario correcto." })
            await loadTarget(target.id)
            setStep("publicar")
        }
    }

    async function savePrices() {
        if (!target) return
        const prices = Object.fromEntries(
            Object.entries(newPrices)
                .filter(([id, value]) => Number(value) !== target.ticketTypes.find((t) => t.id === id)?.price)
                .map(([id, value]) => [id, Number(value)])
        )
        if (Object.keys(prices).length === 0) {
            setFeedback({ ok: false, text: "No cambiaste ningún precio." })
            return
        }
        const sold = target.ticketTypes.filter((t) => prices[t.id] !== undefined && t.sold > 0)
        if (sold.length && !window.confirm(`${sold.map((t) => t.name).join(", ")} ya tiene ventas. El nuevo precio solo aplica a compras futuras. ¿Continuar?`)) return
        setBusy(true)
        const payload = await postJson(`/api/admin/seasons/${target.id}`, { action: "PRICES", prices, updateTexts: true })
        setBusy(false)
        if (!payload.success) {
            setFeedback({ ok: false, text: payload.error ?? "No se pudieron cambiar los precios." })
            return
        }
        setFeedback({ ok: true, text: "Precios actualizados (también en los textos de beneficios y descripción)." })
        await loadTarget(target.id)
    }

    async function saveSummerLastDay() {
        if (!target) return
        setBusy(true)
        setFeedback(null)
        try {
            const lastDay = summerLastDay || null
            const payload = await postJson(`/api/admin/seasons/${target.id}`, {
                action: "SUMMER_LAST_DAY",
                lastDay,
                previousLastDay: dateOnly(target.summerMembershipLastDay) || null,
                reason: summerLastDayReason,
            })
            if (!payload.success) {
                setFeedback({ ok: false, text: payload.error ?? "No se pudo guardar el último día de clases." })
                return
            }
            setTarget({ ...target, summerMembershipLastDay: lastDay })
            setSummerLastDayReason("")
            setFeedback({ ok: true, text: "Cierre actualizado. Los carnets de verano muestran las clases del calendario ajustado." })
        } catch {
            setFeedback({ ok: false, text: "Se perdió la conexión. Revisa la fecha guardada antes de volver a intentarlo." })
        } finally {
            setBusy(false)
        }
    }

    async function saveCheckoutValidity() {
        if (!target || checkoutValidityDraft === null) return
        setBusy(true)
        setCheckoutValidityFeedback(null)
        try {
            const payload = await postJson(`/api/admin/seasons/${target.id}`, {
                action: "SUMMER_CHECKOUT_VALIDITY",
                text: checkoutValidityDraft,
                previousText: target.summerCheckoutValidityText ?? null,
            })
            if (!payload.success) {
                setCheckoutValidityFeedback({ ok: false, text: payload.error ?? "No se pudo guardar el aviso." })
                return
            }
            const text: string = payload.data.summerCheckoutValidityText
            setTarget((current) => current?.id === target.id ? { ...current, summerCheckoutValidityText: text } : current)
            setCheckoutValidityDraft(null)
            setCheckoutValidityFeedback({ ok: true, text: text ? "Texto del checkout actualizado." : "Aviso de vigencia oculto en el checkout." })
        } catch {
            setCheckoutValidityFeedback({ ok: false, text: "No se pudo guardar el aviso. Intenta de nuevo." })
        } finally {
            setBusy(false)
        }
    }

    async function publish(next: boolean) {
        if (!target) return
        setBusy(true)
        setFeedback(null)
        const payload = await postJson(`/api/admin/seasons/${target.id}`, { action: "PUBLISH", publish: next, withoutAbioReason })
        setBusy(false)
        if (!payload.success) {
            setFeedback({ ok: false, text: payload.error ?? "No se pudo cambiar la publicación.", details: payload.errors })
            return
        }
        setFeedback({ ok: true, text: next ? "Publicado: ya se ve en la web." : "Ocultado: ya no se ve en la web." })
        await loadTarget(target.id)
    }

    const membershipTypes = useMemo(() => target?.ticketTypes.filter((t) => t.membershipScheduleKey) ?? [], [target])
    const hasFixedSummerPlan = target?.category === "ACADEMIA" && Boolean(target.membershipStartFixed) &&
        membershipTypes.some((type) => isSummerMembership(type.membershipScheduleKey))

    return (
        <div className="space-y-6">
            <div>
                <h1 className="text-2xl font-bold text-slate-900">Nueva temporada o preventa</h1>
                <p className="mt-1 max-w-3xl text-sm text-slate-600">
                    Crea una preventa, una temporada o el evento del mes copiando uno que ya funcione: mismos planes, horarios,
                    cupos y textos. Cambias nombre, fechas y precios, enlazas ABIO y publicas cuando el chequeo esté en verde. Nada
                    se publica sin tu confirmación.
                </p>
            </div>

            <ol className="flex flex-wrap gap-2 text-sm">
                {(["base", "datos", "abio", "publicar"] as Step[]).map((s, i) => (
                    <li
                        key={s}
                        className={`rounded-full px-3 py-1 ${step === s ? "bg-sky-600 text-white" : "bg-slate-100 text-slate-600"}`}
                    >
                        {i + 1}. {{ base: "Evento base", datos: "Nombre, fechas y precios", abio: "ABIO", publicar: "Revisar y publicar" }[s]}
                    </li>
                ))}
            </ol>

            <Feedback state={feedback} />

            {step === "base" ? (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-lg">1. ¿De qué evento partimos?</CardTitle>
                        <div className="flex flex-wrap gap-2 pt-2">
                            <Button variant={mode === "copiar" ? "default" : "outline"} size="sm" onClick={() => setMode("copiar")}>
                                Crear uno nuevo copiando otro
                            </Button>
                            <Button variant={mode === "continuar" ? "default" : "outline"} size="sm" onClick={() => setMode("continuar")}>
                                Continuar uno ya creado
                            </Button>
                        </div>
                    </CardHeader>
                    <CardContent className="space-y-3">
                        <div className="relative max-w-md">
                            <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                            <Input className="pl-9" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar (ej. preventa verano VIDENA)" />
                        </div>
                        <div className="grid gap-2 md:grid-cols-2">
                            {events.map((event) => (
                                <button
                                    key={event.id}
                                    type="button"
                                    onClick={() => chooseBase(event)}
                                    className="rounded-lg border border-slate-200 p-3 text-left hover:border-sky-500 hover:bg-sky-50"
                                >
                                    <p className="font-medium text-slate-900">{event.title}</p>
                                    <p className="text-xs text-slate-500">
                                        {event.servilexSucursalCode} · {event.sucursalName} · {event.category} ·{" "}
                                        {event.isPublished ? "Publicado" : "Borrador"} · {dateOnly(event.startDate)} a {dateOnly(event.endDate)}
                                    </p>
                                    <p className="mt-1 text-xs text-slate-600">
                                        {event.ticketTypes.map((t) => `${t.name} S/ ${t.price}`).join(" · ")}
                                    </p>
                                </button>
                            ))}
                        </div>
                    </CardContent>
                </Card>
            ) : null}

            {step === "datos" && base ? (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-lg">2. Copia de “{base.title}”</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <div className="grid gap-3 md:grid-cols-2">
                            <label className="text-sm md:col-span-2">
                                <span className="font-medium text-slate-700">Nombre del nuevo evento</span>
                                <Input className="mt-1" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="PREVENTA 2 VERANO 2028 - VIDENA" />
                            </label>
                            <label className="text-sm">
                                <span className="font-medium text-slate-700">Se vende desde</span>
                                <Input className="mt-1" type="date" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} />
                            </label>
                            <label className="text-sm">
                                <span className="font-medium text-slate-700">Se vende hasta</span>
                                <Input className="mt-1" type="date" value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} />
                            </label>
                            <label className="text-sm">
                                <span className="font-medium text-slate-700">Inicio de clases (membresías)</span>
                                <Input className="mt-1" type="date" value={form.membershipStartFixed} onChange={(e) => setForm({ ...form, membershipStartFixed: e.target.value })} />
                                <span className="mt-1 block text-xs text-slate-500">Vacío = el alumno elige su fecha (o no aplica).</span>
                            </label>
                        </div>
                        <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                                <thead>
                                    <tr className="text-left text-xs uppercase text-slate-500">
                                        <th className="p-2">Vender</th>
                                        <th className="p-2">Nombre</th>
                                        <th className="p-2">Precio (S/)</th>
                                        <th className="p-2">Plan de horario</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {base.ticketTypes.map((t) => {
                                        const edit = typeEdits[t.id]
                                        return (
                                            <tr key={t.id} className="border-t border-slate-100">
                                                <td className="p-2">
                                                    <input type="checkbox" checked={edit?.isActive ?? true} onChange={(e) => setTypeEdits({ ...typeEdits, [t.id]: { ...edit, isActive: e.target.checked } })} />
                                                </td>
                                                <td className="p-2">
                                                    <Input value={edit?.name ?? ""} onChange={(e) => setTypeEdits({ ...typeEdits, [t.id]: { ...edit, name: e.target.value } })} />
                                                </td>
                                                <td className="w-32 p-2">
                                                    <Input inputMode="decimal" value={edit?.price ?? ""} onChange={(e) => setTypeEdits({ ...typeEdits, [t.id]: { ...edit, price: e.target.value } })} />
                                                </td>
                                                <td className="p-2 font-mono text-xs text-slate-500">{t.membershipScheduleKey ?? "—"}</td>
                                            </tr>
                                        )
                                    })}
                                </tbody>
                            </table>
                        </div>
                        <label className="flex items-center gap-2 text-sm">
                            <input type="checkbox" checked={form.updatePriceTexts} onChange={(e) => setForm({ ...form, updatePriceTexts: e.target.checked })} />
                            Cambiar también el precio donde aparece escrito (beneficios “Pago único de S/ …” y descripción)
                        </label>
                        <p className="text-xs text-slate-500">
                            Se copian horarios, cupos por franja, banner, descripción, códigos ABIO y textos. El evento queda en
                            borrador (no visible) hasta que lo publiques en el paso 4.
                        </p>
                        <div className="flex gap-2">
                            <Button variant="ghost" onClick={() => setStep("base")}>
                                <ArrowLeft className="mr-2 h-4 w-4" /> Elegir otro
                            </Button>
                            <Button disabled={busy || form.title.trim().length < 5 || !form.startDate || !form.endDate} onClick={() => void createSeason()}>
                                Crear borrador
                            </Button>
                        </div>
                    </CardContent>
                </Card>
            ) : null}

            {step === "abio" && target ? (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-lg">3. Boleta ABIO de “{target.title}”</CardTitle>
                        <p className="text-sm text-slate-600">
                            Escribe el código de servicio que ABIO creó para cada plan (ej. K53). El sistema busca solo el código de
                            cada horario en el catálogo de ABIO. Revisa la tabla antes de enlazar.
                        </p>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        {membershipTypes.length === 0 ? (
                            <p className="text-sm text-slate-600">Este evento no tiene planes con horario: no hace falta este paso.</p>
                        ) : (
                            <div className="grid gap-3 md:grid-cols-2">
                                {membershipTypes.map((t) => (
                                    <label key={t.id} className="text-sm">
                                        <span className="font-medium text-slate-700">Servicio ABIO de “{t.name}”</span>
                                        <Input
                                            className="mt-1 font-mono"
                                            value={services[t.id] ?? ""}
                                            placeholder="K53"
                                            onChange={(e) => {
                                                setServices({ ...services, [t.id]: e.target.value.toUpperCase() })
                                                setAbioPlan(null)
                                            }}
                                        />
                                    </label>
                                ))}
                                <label className="text-sm">
                                    <span className="font-medium text-slate-700">Piscina ABIO</span>
                                    <Input className="mt-1 font-mono" value={pool} placeholder="Automática si la sede ya tiene una" onChange={(e) => { setPool(e.target.value); setAbioPlan(null) }} />
                                </label>
                                <label className="text-sm">
                                    <span className="font-medium text-slate-700">Inicio del servicio en ABIO</span>
                                    <Input className="mt-1" type="date" value={serviceStartDate} onChange={(e) => { setServiceStartDate(e.target.value); setAbioPlan(null) }} />
                                    <span className="mt-1 block text-xs text-slate-500">Vacío = primer día del mes de inicio de clases.</span>
                                </label>
                            </div>
                        )}

                        {abioPlan ? (
                            <div className="space-y-2">
                                <p className="text-sm text-slate-700">
                                    Piscina {abioPlan.pool ?? "—"} · inicio de servicio {abioPlan.serviceStartDate}
                                </p>
                                {abioPlan.types.map((type) => (
                                    <div key={type.ticketTypeId} className="rounded-md border border-slate-200 p-2">
                                        <p className="text-sm font-medium">
                                            {type.name} → {type.serviceCode} {type.serviceDescription ? `“${type.serviceDescription}”` : ""}
                                        </p>
                                        <div className="mt-1 grid gap-x-4 text-xs sm:grid-cols-2 lg:grid-cols-3">
                                            {type.rows.map((row) => (
                                                <span key={row.key} className={row.code ? "text-slate-600" : "font-semibold text-red-700"}>
                                                    {row.category} · {row.days} {row.start}-{row.end}: {row.code ?? "SIN CÓDIGO"}
                                                </span>
                                            ))}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : null}

                        <div className="flex flex-wrap gap-2">
                            {membershipTypes.length > 0 ? (
                                <>
                                    <Button variant="outline" disabled={busy} onClick={() => void runAbio(true)}>
                                        Revisar códigos
                                    </Button>
                                    <Button disabled={busy || !abioPlan || abioPlan.errors.length > 0} onClick={() => void runAbio(false)}>
                                        Enlazar ABIO
                                    </Button>
                                </>
                            ) : null}
                            <Button variant="ghost" onClick={() => setStep("publicar")}>
                                Ir a Revisar y publicar
                            </Button>
                        </div>
                    </CardContent>
                </Card>
            ) : null}

            {step === "publicar" && target ? (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-lg">4. Revisar y publicar “{target.title}”</CardTitle>
                        <p className="text-sm text-slate-600">
                            Estado: <strong>{target.isPublished ? "Publicado" : "Borrador (no visible)"}</strong> ·{" "}
                            <Link className="text-sky-700 underline" href={`/admin/eventos/${target.id}`}>
                                Abrir editor del evento <ExternalLink className="inline h-3 w-3" />
                            </Link>{" "}
                            ·{" "}
                            <Link className="text-sky-700 underline" href={`/eventos/${target.slug}`} target="_blank">
                                Ver en la web <ExternalLink className="inline h-3 w-3" />
                            </Link>
                        </p>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <ul className="space-y-1 text-sm">
                            {readiness?.items.map((item, i) => (
                                <li key={i} className="flex items-start gap-2">
                                    {item.ok ? (
                                        <CheckCircle2 className="mt-0.5 h-4 w-4 text-emerald-600" />
                                    ) : item.warning ? (
                                        <CircleDashed className="mt-0.5 h-4 w-4 text-amber-600" />
                                    ) : (
                                        <AlertTriangle className="mt-0.5 h-4 w-4 text-red-600" />
                                    )}
                                    <span>
                                        <strong>{item.label}.</strong> {item.detail}
                                    </span>
                                </li>
                            ))}
                        </ul>

                        <div className="rounded-lg border border-slate-200 p-3">
                            <p className="text-sm font-medium text-slate-800">Cambiar precios</p>
                            <div className="mt-2 grid gap-2 md:grid-cols-2">
                                {target.ticketTypes.map((t) => (
                                    <label key={t.id} className="text-sm">
                                        <span className="text-slate-600">
                                            {t.name} {t.sold ? `(${t.sold} vendidos)` : ""}
                                        </span>
                                        <Input inputMode="decimal" value={newPrices[t.id] ?? ""} onChange={(e) => setNewPrices({ ...newPrices, [t.id]: e.target.value })} />
                                    </label>
                                ))}
                            </div>
                            <Button className="mt-2" size="sm" variant="outline" disabled={busy} onClick={() => void savePrices()}>
                                Guardar precios
                            </Button>
                        </div>

                        {hasFixedSummerPlan ? (
                            <section className="space-y-3 rounded-lg border border-slate-200 p-3" aria-labelledby="summer-close-title">
                                <h3 id="summer-close-title" className="text-sm font-medium text-slate-800">Cierre de clases de verano</h3>
                                <p id="summer-close-help" className="text-sm text-slate-600">
                                    La fecha se incluye en la vigencia. El cambio ajusta las clases de los carnets comprados y las próximas compras de este evento. Deja la fecha vacía para volver al calendario habitual.
                                </p>
                                <div className="grid gap-3 md:grid-cols-2">
                                    <label className="block text-sm text-slate-700">
                                        Último día de vigencia
                                        <Input
                                            className="mt-1"
                                            type="date"
                                            min={dateOnly(target.membershipStartFixed)}
                                            value={summerLastDay}
                                            onChange={(e) => setSummerLastDay(e.target.value)}
                                            aria-describedby="summer-close-help"
                                            disabled={busy}
                                        />
                                    </label>
                                    <label className="block text-sm text-slate-700">
                                        Motivo del cambio (mínimo 10 caracteres)
                                        <Input
                                            className="mt-1"
                                            value={summerLastDayReason}
                                            onChange={(e) => setSummerLastDayReason(e.target.value)}
                                            minLength={10}
                                            maxLength={500}
                                            disabled={busy}
                                        />
                                    </label>
                                </div>
                                <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={busy || summerLastDay === dateOnly(target.summerMembershipLastDay) || summerLastDayReason.trim().length < 10}
                                    onClick={() => void saveSummerLastDay()}
                                >
                                    Guardar cierre de verano
                                </Button>
                            </section>
                        ) : null}

                        {hasFixedSummerPlan ? (
                            <div className="space-y-2 rounded-lg border border-slate-200 p-3">
                                <label htmlFor="summer-checkout-validity" className="block text-sm font-medium text-slate-800">
                                    Texto de vigencia en el checkout
                                </label>
                                <p id="summer-checkout-validity-help" className="text-sm text-slate-600">
                                    Se muestra junto al aviso de pago único. Déjalo vacío para ocultarlo.
                                </p>
                                <Input
                                    id="summer-checkout-validity"
                                    aria-describedby="summer-checkout-validity-help"
                                    value={checkoutValidityDraft ?? getSummerCheckoutValidityText(target)}
                                    onChange={(e) => {
                                        setCheckoutValidityDraft(e.target.value)
                                        setCheckoutValidityFeedback(null)
                                    }}
                                    maxLength={SUMMER_CHECKOUT_VALIDITY_MAX_LENGTH}
                                    disabled={busy}
                                />
                                <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={busy || checkoutValidityDraft === null || checkoutValidityDraft.trim() === target.summerCheckoutValidityText}
                                    onClick={() => void saveCheckoutValidity()}
                                >
                                    Guardar texto del checkout
                                </Button>
                                <Feedback state={checkoutValidityFeedback} />
                            </div>
                        ) : null}

                        {!target.isPublished && readiness && !readiness.ready ? (
                            <label className="block text-sm">
                                <span className="text-slate-700">
                                    Si falta solo ABIO y de verdad se debe vender sin boleta, escribe el motivo:
                                </span>
                                <Input className="mt-1" value={withoutAbioReason} onChange={(e) => setWithoutAbioReason(e.target.value)} placeholder="Ej. ABIO aún no crea el servicio; autorizado por gerencia" />
                            </label>
                        ) : null}

                        <div className="flex flex-wrap gap-2">
                            <Button variant="ghost" onClick={() => setStep("abio")}>
                                <ArrowLeft className="mr-2 h-4 w-4" /> Volver a ABIO
                            </Button>
                            {target.isPublished ? (
                                <Button variant="outline" disabled={busy} onClick={() => void publish(false)}>
                                    Ocultar de la web
                                </Button>
                            ) : (
                                <Button disabled={busy} onClick={() => void publish(true)}>
                                    Publicar
                                </Button>
                            )}
                            <Button variant="ghost" onClick={() => { setStep("base"); setTarget(null); setBase(null); setAbioPlan(null) }}>
                                Empezar otro
                            </Button>
                        </div>
                    </CardContent>
                </Card>
            ) : null}
        </div>
    )
}
