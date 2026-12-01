"use client"

import { useMemo, useState } from "react"
import { AlertCircle, AlertTriangle, CalendarCog, CheckCircle2, Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import type { MembershipDetail } from "./types"

const DAYS = [
    { value: 1, label: "Lunes" },
    { value: 2, label: "Martes" },
    { value: 3, label: "Miércoles" },
    { value: 4, label: "Jueves" },
    { value: 5, label: "Viernes" },
    { value: 6, label: "Sábado" },
    { value: 0, label: "Domingo" },
]

type PlanPreview = { label: string; before: { scheduleSummary: string }; after: { scheduleSummary: string; monthlyNote?: string }; fingerprint: string }

/**
 * Horario especial: combinación de días que el catálogo no ofrece (ej. Lun-Jue-Vie),
 * usando solo franjas que la sede atiende. Excepción autorizada: pide motivo detallado.
 */
export function ExceptionalScheduleActions({ detail, onApplied }: { detail: MembershipDetail; onApplied: () => void }) {
    const profile = detail.scheduleProfile
    const [category, setCategory] = useState<string>(detail.currentScheduleInput.category ?? profile?.categories[0]?.id ?? "")
    const [chosen, setChosen] = useState<Record<number, string>>({})
    const [reason, setReason] = useState("")
    const [plan, setPlan] = useState<PlanPreview | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [success, setSuccess] = useState<string | null>(null)

    const hasSlotCapacity = useMemo(
        () =>
            Boolean(
                profile?.categories.some((c) =>
                    c.frequencies.some((f) => f.dayGroups.some((g) => g.hours.some((h) => typeof (h as { capacity?: unknown }).capacity === "number")))
                )
            ),
        [profile]
    )

    const hoursByDay = useMemo(() => {
        const map: Record<number, string[]> = {}
        const cat = profile?.categories.find((c) => c.id === category)
        for (const f of cat?.frequencies ?? [])
            for (const g of f.dayGroups)
                for (const w of g.weekdays)
                    for (const h of g.hours) {
                        const value = `${h.start}-${h.end}`
                        map[w] = [...new Set([...(map[w] ?? []), value])].sort()
                    }
        return map
    }, [profile, category])

    if (!profile) return null

    const sessions = Object.entries(chosen)
        .filter(([, v]) => v)
        .map(([weekday, value]) => {
            const [start, end] = value.split("-")
            return { weekday: Number(weekday), start, end }
        })

    async function send(preview: boolean) {
        setBusy(true)
        setError(null)
        setSuccess(null)
        try {
            const response = await fetch(`/api/admin/memberships/${detail.ticket.id}/exceptional-schedule`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ category, sessions, reason: reason.trim(), preview, fingerprint: plan?.fingerprint }),
            })
            const payload = (await response.json().catch(() => null)) as { success?: boolean; error?: string; data?: { plan: PlanPreview } } | null
            if (!response.ok || !payload?.success) throw new Error(payload?.error ?? "No se pudo completar. No se guardó nada.")
            if (preview) {
                setPlan(payload.data!.plan)
            } else {
                setSuccess(`Horario especial aplicado: ${payload.data!.plan.after.scheduleSummary}.`)
                setPlan(null)
                setReason("")
                onApplied()
            }
        } catch (err) {
            setError(err instanceof Error && err.message !== "Failed to fetch" ? err.message : "No hay conexión con el servidor. Intenta de nuevo; no se guardó nada.")
            setPlan(null)
        } finally {
            setBusy(false)
        }
    }

    return (
        <Card id="horario-especial" className="scroll-mt-6">
            <CardHeader>
                <CardTitle className="flex items-center gap-2">
                    <CalendarCog className="h-5 w-5 text-slate-700" />
                    Horario especial (fuera del catálogo)
                </CardTitle>
                <p className="max-w-3xl text-sm leading-6 text-slate-600">
                    Para excepciones autorizadas: una combinación de días que el plan no ofrece (ej. lunes, jueves y viernes).
                    Solo se pueden usar horas que la sede ya atiende ese día. Si el alumno luego cambia su horario del próximo mes
                    desde su carnet, la excepción se pierde desde ese mes.
                </p>
            </CardHeader>
            <CardContent className="space-y-4">
                {hasSlotCapacity ? (
                    <p className="flex items-center gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
                        <AlertTriangle className="h-4 w-4" />
                        Este plan tiene cupo por horario (como verano): no admite horarios especiales porque bloquearía las ventas
                        del plan. Usa “Cambiar horario” con una franja del catálogo.
                    </p>
                ) : (
                    <>
                        <label className="text-sm">
                            <span className="block font-medium text-slate-700">Categoría</span>
                            <select className="mt-1 rounded-md border border-slate-300 bg-white p-2" value={category} disabled={busy} onChange={(e) => { setCategory(e.target.value); setChosen({}); setPlan(null) }}>
                                {profile.categories.map((c) => (
                                    <option key={c.id} value={c.id}>{c.label}</option>
                                ))}
                            </select>
                        </label>
                        <div className="grid max-w-3xl gap-2 sm:grid-cols-2">
                            {DAYS.map((day) => {
                                const options = hoursByDay[day.value] ?? []
                                return (
                                    <label key={day.value} className="flex items-center gap-2 text-sm">
                                        <span className="w-24 text-slate-700">{day.label}</span>
                                        <select
                                            className="flex-1 rounded-md border border-slate-300 bg-white p-1.5"
                                            value={chosen[day.value] ?? ""}
                                            disabled={busy || options.length === 0}
                                            onChange={(e) => { setChosen({ ...chosen, [day.value]: e.target.value }); setPlan(null) }}
                                        >
                                            <option value="">{options.length ? "No asiste" : "La sede no atiende"}</option>
                                            {options.map((o) => (
                                                <option key={o} value={o}>{o.replace("-", " a ")}</option>
                                            ))}
                                        </select>
                                    </label>
                                )
                            })}
                        </div>
                        <div className="max-w-3xl space-y-1.5">
                            <label htmlFor="exceptional-reason" className="block text-sm font-medium text-slate-700">Motivo y quién lo autorizó</label>
                            <Input id="exceptional-reason" value={reason} maxLength={1000} disabled={busy} placeholder="Ej. Autorizado por coordinación: trabaja martes, solo puede L-J-V 8pm" onChange={(e) => setReason(e.target.value)} />
                            <p className="text-xs text-slate-500">Mínimo 10 caracteres.</p>
                        </div>
                        {plan ? (
                            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm">
                                <p className="font-medium text-emerald-900">{plan.label}</p>
                                <p>Antes: {plan.before.scheduleSummary}</p>
                                <p>Después: {plan.after.scheduleSummary}</p>
                                {plan.after.monthlyNote ? <p className="text-amber-800">{plan.after.monthlyNote}</p> : null}
                            </div>
                        ) : null}
                        <div className="flex gap-2">
                            <Button variant="outline" disabled={busy || sessions.length === 0} onClick={() => void send(true)}>
                                Previsualizar
                            </Button>
                            <Button disabled={busy || !plan || reason.trim().length < 10} onClick={() => void send(false)}>
                                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                                Aplicar horario especial
                            </Button>
                        </div>
                    </>
                )}
                {success ? (
                    <p role="status" className="flex items-center gap-2 text-sm font-medium text-emerald-700">
                        <CheckCircle2 className="h-4 w-4" />
                        {success}
                    </p>
                ) : null}
                {error ? (
                    <p role="alert" className="flex items-center gap-2 text-sm font-medium text-red-700">
                        <AlertCircle className="h-4 w-4" />
                        {error}
                    </p>
                ) : null}
            </CardContent>
        </Card>
    )
}
