"use client"

import { useMemo, useState } from "react"
import { AlertTriangle, ArrowLeft, CheckCircle2, Plus, Trash2, Wand2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import {
    DEFAULT_CATEGORY_LABELS,
    DEFAULT_FREQUENCY_DAY_GROUPS,
    DEFAULT_FREQUENCY_LABELS,
    type HourSlot,
    type MembershipScheduleProfile,
    type ScheduleCategoryId,
    type ScheduleFrequencyId,
    type Weekday,
} from "@/lib/membership-schedule"

const WEEKDAYS: Array<{ value: Weekday; short: string }> = [
    { value: 1, short: "Lun" },
    { value: 2, short: "Mar" },
    { value: 3, short: "Mié" },
    { value: 4, short: "Jue" },
    { value: 5, short: "Vie" },
    { value: 6, short: "Sáb" },
    { value: 0, short: "Dom" },
]
const CATEGORY_IDS: ScheduleCategoryId[] = ["ADULTOS", "NINOS", "GENERAL"]
const FREQUENCY_IDS: ScheduleFrequencyId[] = ["LMV", "MJS", "LV", "MJ"]

interface Impact {
    ticketTypes: Array<{ id: string; name: string; eventTitle: string }>
    paidStudents: number
    pendingStudents: number
    problems: Array<{ kind: string; message: string }>
}

/** "06:00-07:00 12" por línea ⇄ HourSlot[] */
export function hoursToText(hours: HourSlot[]): string {
    return hours.map((h) => `${h.start}-${h.end}${typeof h.capacity === "number" ? ` ${h.capacity}` : ""}`).join("\n")
}

export function textToHours(text: string): { hours: HourSlot[]; errors: string[] } {
    const hours: HourSlot[] = []
    const errors: string[] = []
    text.split(/\r?\n/).forEach((raw, index) => {
        const line = raw.trim()
        if (!line) return
        const match = line.match(/^(\d{1,2}):(\d{2})\s*(?:-|a|–)\s*(\d{1,2}):(\d{2})(?:\s+(\d+))?$/i)
        if (!match) {
            errors.push(`Línea ${index + 1} ("${line}"): escribe como 06:00-07:00 o 06:00-07:00 12 (con cupo).`)
            return
        }
        const pad = (v: string) => v.padStart(2, "0")
        const slot: HourSlot = { start: `${pad(match[1])}:${match[2]}`, end: `${pad(match[3])}:${match[4]}` }
        if (match[5] !== undefined) slot.capacity = Number(match[5])
        hours.push(slot)
    })
    return { hours, errors }
}

function generateHours(from: string, to: string, stepMinutes: number, capacity: number | null): HourSlot[] {
    const toMin = (v: string) => {
        const [h, m] = v.split(":").map(Number)
        return h * 60 + m
    }
    const fmt = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`
    const result: HourSlot[] = []
    for (let start = toMin(from); start + stepMinutes <= toMin(to); start += stepMinutes) {
        const slot: HourSlot = { start: fmt(start), end: fmt(start + stepMinutes) }
        if (capacity !== null) slot.capacity = capacity
        result.push(slot)
    }
    return result
}

export function MembershipScheduleEditor({
    mode,
    initialSucursalCode,
    initialProfile,
    lockKey,
    knownSucursales,
    onCancel,
    onSaved,
}: {
    mode: "edit" | "new"
    initialSucursalCode: string
    initialProfile: MembershipScheduleProfile
    lockKey: boolean
    knownSucursales: Array<{ code: string; name: string }>
    onCancel: () => void
    onSaved: () => void
}) {
    const [sucursalCode, setSucursalCode] = useState(initialSucursalCode)
    const [profile, setProfile] = useState<MembershipScheduleProfile>(() => structuredClone(initialProfile))
    // Texto de horas por grupo: "cat|freq|group" → texto editable.
    const [hoursText, setHoursText] = useState<Record<string, string>>(() => {
        const map: Record<string, string> = {}
        for (const c of initialProfile.categories)
            for (const f of c.frequencies) for (const g of f.dayGroups) map[`${c.id}|${f.id}|${g.id}`] = hoursToText(g.hours)
        return map
    })
    const [reason, setReason] = useState("")
    const [busy, setBusy] = useState(false)
    const [impact, setImpact] = useState<Impact | null>(null)
    const [errors, setErrors] = useState<string[]>([])
    const [message, setMessage] = useState<string | null>(null)
    const [generator, setGenerator] = useState({ from: "06:00", to: "21:00", step: "60", capacity: "" })

    function update(mutator: (draft: MembershipScheduleProfile) => void) {
        setProfile((current) => {
            const draft = structuredClone(current)
            mutator(draft)
            return draft
        })
        setImpact(null)
    }

    /** Profile con las horas tomadas del texto; null + errores si hay líneas mal escritas. */
    const compiled = useMemo(() => {
        const draft = structuredClone(profile)
        const lineErrors: string[] = []
        for (const c of draft.categories)
            for (const f of c.frequencies)
                for (const g of f.dayGroups) {
                    const parsed = textToHours(hoursText[`${c.id}|${f.id}|${g.id}`] ?? "")
                    g.hours = parsed.hours
                    lineErrors.push(...parsed.errors.map((e) => `${c.label} · ${f.label} · ${g.label}: ${e}`))
                }
        return { profile: draft, lineErrors }
    }, [profile, hoursText])

    async function send(preview: boolean) {
        setBusy(true)
        setErrors([])
        setMessage(null)
        if (compiled.lineErrors.length > 0) {
            setErrors(compiled.lineErrors)
            setBusy(false)
            return
        }
        try {
            const response = await fetch("/api/admin/membership-schedules", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "SAVE", sucursalCode, profile: compiled.profile, reason, preview }),
            })
            const payload = await response.json().catch(() => null)
            if (!payload?.success) {
                setErrors(payload?.errors ?? [])
                setMessage(payload?.error ?? "No se pudo guardar. No se modificó nada.")
                setImpact(null)
                return
            }
            if (preview) {
                setImpact(payload.data.impact)
                return
            }
            onSaved()
        } catch {
            setMessage("No hay conexión con el servidor. Revisa tu internet e intenta de nuevo; no se guardó nada.")
        } finally {
            setBusy(false)
        }
    }

    const canSave = impact !== null && impact.problems.length === 0 && reason.trim().length >= 5 && !busy

    return (
        <div className="space-y-4">
            <Button variant="ghost" onClick={onCancel}>
                <ArrowLeft className="mr-2 h-4 w-4" /> Volver al listado
            </Button>
            <Card>
                <CardHeader>
                    <CardTitle>{mode === "edit" ? `Editar ${profile.label}` : "Nuevo plan de horarios"}</CardTitle>
                    <p className="text-sm text-slate-600">
                        Pasos: 1) define sede, código y nombre; 2) agrega categorías, frecuencias y horarios; 3) pulsa
                        &quot;Revisar impacto&quot;; 4) escribe el motivo y guarda. Para usar el plan en un evento, elígelo en el
                        tipo de entrada (campo &quot;Plan de horario&quot;).
                    </p>
                </CardHeader>
                <CardContent className="space-y-4">
                    <div className="grid gap-3 md:grid-cols-4">
                        <label className="text-sm">
                            <span className="font-medium text-slate-700">Sede (ABIO)</span>
                            <select
                                className="mt-1 w-full rounded-md border border-slate-300 bg-white p-2"
                                value={sucursalCode}
                                disabled={mode === "edit"}
                                onChange={(e) => {
                                    setSucursalCode(e.target.value)
                                    setImpact(null)
                                }}
                            >
                                {knownSucursales.map((s) => (
                                    <option key={s.code} value={s.code}>
                                        {s.code} · {s.name}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label className="text-sm">
                            <span className="font-medium text-slate-700">Código del plan</span>
                            <Input
                                className="mt-1 font-mono"
                                value={profile.key}
                                disabled={lockKey}
                                placeholder="VERANO_2028_3X"
                                onChange={(e) => update((d) => void (d.key = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "")))}
                            />
                            <span className="mt-1 block text-xs text-slate-500">
                                Empieza con VERANO_ si es de verano (vence fin de febrero).
                            </span>
                        </label>
                        <label className="text-sm md:col-span-2">
                            <span className="font-medium text-slate-700">Nombre visible</span>
                            <Input
                                className="mt-1"
                                value={profile.label}
                                placeholder="Verano 3 veces por semana"
                                onChange={(e) => update((d) => void (d.label = e.target.value))}
                            />
                        </label>
                        <label className="text-sm md:col-span-2">
                            <span className="font-medium text-slate-700">¿El alumno elige la frecuencia?</span>
                            <select
                                className="mt-1 w-full rounded-md border border-slate-300 bg-white p-2"
                                value={profile.planMode}
                                onChange={(e) =>
                                    update((d) => void (d.planMode = e.target.value as MembershipScheduleProfile["planMode"]))
                                }
                            >
                                <option value="CHOOSE_FREQUENCY">Sí: elige entre varias (ej. L-M-V o M-J-S)</option>
                                <option value="FIXED_FREQUENCY">No: una sola frecuencia fija (ej. Lun a Vie)</option>
                            </select>
                        </label>
                    </div>

                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
                        <p className="flex items-center gap-2 font-medium text-slate-800">
                            <Wand2 className="h-4 w-4" /> Generador de horarios
                        </p>
                        <p className="text-xs text-slate-500">
                            Llena un cuadro de horarios con franjas seguidas. Luego borra las que no apliquen.
                        </p>
                        <div className="mt-2 flex flex-wrap items-end gap-2">
                            <Input className="w-24" value={generator.from} onChange={(e) => setGenerator({ ...generator, from: e.target.value })} aria-label="Desde" />
                            <span className="pb-2">a</span>
                            <Input className="w-24" value={generator.to} onChange={(e) => setGenerator({ ...generator, to: e.target.value })} aria-label="Hasta" />
                            <span className="pb-2">cada</span>
                            <Input className="w-20" value={generator.step} onChange={(e) => setGenerator({ ...generator, step: e.target.value })} aria-label="Minutos" />
                            <span className="pb-2">min · cupo</span>
                            <Input className="w-20" value={generator.capacity} placeholder="—" onChange={(e) => setGenerator({ ...generator, capacity: e.target.value })} aria-label="Cupo" />
                        </div>
                    </div>

                    {profile.categories.map((category, ci) => (
                        <div key={`${category.id}-${ci}`} className="space-y-3 rounded-lg border border-slate-200 p-3">
                            <div className="flex flex-wrap items-end gap-2">
                                <label className="text-sm">
                                    <span className="font-medium text-slate-700">Categoría</span>
                                    <select
                                        className="mt-1 block rounded-md border border-slate-300 bg-white p-2"
                                        value={category.id}
                                        onChange={(e) => {
                                            const id = e.target.value as ScheduleCategoryId
                                            // Conserva las horas ya escritas al cambiar la categoría.
                                            setHoursText((m) => {
                                                const next: Record<string, string> = {}
                                                for (const [k, v] of Object.entries(m)) {
                                                    next[k.startsWith(`${category.id}|`) ? `${id}|${k.slice(category.id.length + 1)}` : k] = v
                                                }
                                                return next
                                            })
                                            update((d) => {
                                                d.categories[ci].id = id
                                                d.categories[ci].label = DEFAULT_CATEGORY_LABELS[id]
                                            })
                                        }}
                                    >
                                        {CATEGORY_IDS.map((id) => (
                                            <option key={id} value={id}>
                                                {DEFAULT_CATEGORY_LABELS[id]}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label className="min-w-64 flex-1 text-sm">
                                    <span className="font-medium text-slate-700">Texto que ve el comprador</span>
                                    <Input
                                        className="mt-1"
                                        value={category.label}
                                        onChange={(e) => update((d) => void (d.categories[ci].label = e.target.value))}
                                    />
                                </label>
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => update((d) => void d.categories.splice(ci, 1))}
                                >
                                    <Trash2 className="mr-1 h-3.5 w-3.5" /> Quitar categoría
                                </Button>
                            </div>

                            {category.frequencies.map((frequency, fi) => (
                                <div key={`${frequency.id}-${fi}`} className="space-y-2 rounded-md bg-slate-50 p-3">
                                    <div className="flex flex-wrap items-end gap-2">
                                        <label className="text-sm">
                                            <span className="font-medium text-slate-700">Frecuencia</span>
                                            <select
                                                className="mt-1 block rounded-md border border-slate-300 bg-white p-2"
                                                value={frequency.id}
                                                onChange={(e) =>
                                                    update((d) => {
                                                        const id = e.target.value as ScheduleFrequencyId
                                                        const f = d.categories[ci].frequencies[fi]
                                                        f.id = id
                                                        f.label = DEFAULT_FREQUENCY_LABELS[id]
                                                        f.dayGroups = DEFAULT_FREQUENCY_DAY_GROUPS[id].map((g) => ({ ...g, weekdays: [...g.weekdays], hours: [] }))
                                                    })
                                                }
                                            >
                                                {FREQUENCY_IDS.map((id) => (
                                                    <option key={id} value={id}>
                                                        {DEFAULT_FREQUENCY_LABELS[id]}
                                                    </option>
                                                ))}
                                            </select>
                                        </label>
                                        <Button
                                            variant="outline"
                                            size="sm"
                                            onClick={() =>
                                                update((d) => {
                                                    const f = d.categories[ci].frequencies[fi]
                                                    if (f.dayGroups.length === 1 && f.dayGroups[0].weekdays.length > 1) {
                                                        // Separar el último día en un grupo propio (ej. sábado con otras horas).
                                                        const last = f.dayGroups[0].weekdays.at(-1)!
                                                        f.dayGroups[0].weekdays = f.dayGroups[0].weekdays.slice(0, -1)
                                                        f.dayGroups.push({ id: `g${Date.now() % 10000}`, label: WEEKDAYS.find((w) => w.value === last)!.short, weekdays: [last], hours: [] })
                                                    } else {
                                                        f.dayGroups.push({ id: `g${Date.now() % 10000}`, label: "Nuevo grupo", weekdays: [], hours: [] })
                                                    }
                                                })
                                            }
                                        >
                                            <Plus className="mr-1 h-3.5 w-3.5" /> Grupo de días con otras horas
                                        </Button>
                                        <Button
                                            variant="outline"
                                            size="sm"
                                            onClick={() => update((d) => void d.categories[ci].frequencies.splice(fi, 1))}
                                        >
                                            <Trash2 className="mr-1 h-3.5 w-3.5" /> Quitar frecuencia
                                        </Button>
                                    </div>
                                    {frequency.dayGroups.map((group, gi) => {
                                        const textKey = `${category.id}|${frequency.id}|${group.id}`
                                        const parsed = textToHours(hoursText[textKey] ?? "")
                                        return (
                                            <div key={`${group.id}-${gi}`} className="grid gap-2 rounded-md border border-slate-200 bg-white p-2 md:grid-cols-[1fr_1fr]">
                                                <div className="space-y-2">
                                                    <Input
                                                        value={group.label}
                                                        aria-label="Nombre del grupo de días"
                                                        onChange={(e) =>
                                                            update((d) => void (d.categories[ci].frequencies[fi].dayGroups[gi].label = e.target.value))
                                                        }
                                                    />
                                                    <div className="flex flex-wrap gap-1">
                                                        {WEEKDAYS.map((w) => {
                                                            const on = group.weekdays.includes(w.value)
                                                            return (
                                                                <button
                                                                    type="button"
                                                                    key={w.value}
                                                                    className={`rounded-md border px-2 py-1 text-xs ${on ? "border-sky-600 bg-sky-600 text-white" : "border-slate-300 bg-white text-slate-700"}`}
                                                                    onClick={() =>
                                                                        update((d) => {
                                                                            const g = d.categories[ci].frequencies[fi].dayGroups[gi]
                                                                            g.weekdays = on
                                                                                ? g.weekdays.filter((x) => x !== w.value)
                                                                                : ([...g.weekdays, w.value].sort() as Weekday[])
                                                                        })
                                                                    }
                                                                >
                                                                    {w.short}
                                                                </button>
                                                            )
                                                        })}
                                                    </div>
                                                    <div className="flex flex-wrap gap-2">
                                                        <Button
                                                            size="sm"
                                                            variant="outline"
                                                            onClick={() => {
                                                                const cap = generator.capacity.trim() === "" ? null : Number(generator.capacity)
                                                                const slots = generateHours(generator.from, generator.to, Number(generator.step) || 60, Number.isFinite(cap) ? cap : null)
                                                                setHoursText((m) => ({ ...m, [textKey]: hoursToText(slots) }))
                                                                setImpact(null)
                                                            }}
                                                        >
                                                            <Wand2 className="mr-1 h-3.5 w-3.5" /> Usar generador
                                                        </Button>
                                                        {frequency.dayGroups.length > 1 ? (
                                                            <Button
                                                                size="sm"
                                                                variant="outline"
                                                                onClick={() => update((d) => void d.categories[ci].frequencies[fi].dayGroups.splice(gi, 1))}
                                                            >
                                                                <Trash2 className="mr-1 h-3.5 w-3.5" /> Quitar grupo
                                                            </Button>
                                                        ) : null}
                                                    </div>
                                                </div>
                                                <label className="text-xs text-slate-600">
                                                    Horarios (uno por línea; cupo opcional al final)
                                                    <textarea
                                                        className="mt-1 h-36 w-full rounded-md border border-slate-300 p-2 font-mono text-sm"
                                                        value={hoursText[textKey] ?? ""}
                                                        placeholder={"06:00-07:00 12\n07:00-08:00 12"}
                                                        onChange={(e) => {
                                                            setHoursText((m) => ({ ...m, [textKey]: e.target.value }))
                                                            setImpact(null)
                                                        }}
                                                    />
                                                    {parsed.errors.length ? (
                                                        <span className="block text-red-700">{parsed.errors[0]}</span>
                                                    ) : (
                                                        <span className="block text-slate-500">{parsed.hours.length} franja(s)</span>
                                                    )}
                                                </label>
                                            </div>
                                        )
                                    })}
                                </div>
                            ))}
                            <Button
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                    update((d) => {
                                        const used = new Set(d.categories[ci].frequencies.map((f) => f.id))
                                        const id = FREQUENCY_IDS.find((f) => !used.has(f)) ?? "LMV"
                                        d.categories[ci].frequencies.push({
                                            id,
                                            label: DEFAULT_FREQUENCY_LABELS[id],
                                            dayGroups: DEFAULT_FREQUENCY_DAY_GROUPS[id].map((g) => ({ ...g, weekdays: [...g.weekdays], hours: [] })),
                                        })
                                    })
                                }
                            >
                                <Plus className="mr-1 h-3.5 w-3.5" /> Agregar frecuencia
                            </Button>
                        </div>
                    ))}
                    <Button
                        variant="outline"
                        onClick={() =>
                            update((d) => {
                                const used = new Set(d.categories.map((c) => c.id))
                                const id = CATEGORY_IDS.find((c) => !used.has(c)) ?? "GENERAL"
                                d.categories.push({
                                    id,
                                    label: DEFAULT_CATEGORY_LABELS[id],
                                    frequencies: [
                                        {
                                            id: "LMV",
                                            label: DEFAULT_FREQUENCY_LABELS.LMV,
                                            dayGroups: DEFAULT_FREQUENCY_DAY_GROUPS.LMV.map((g) => ({ ...g, weekdays: [...g.weekdays], hours: [] })),
                                        },
                                    ],
                                })
                            })
                        }
                    >
                        <Plus className="mr-1 h-4 w-4" /> Agregar categoría
                    </Button>

                    <label className="block text-sm">
                        <span className="font-medium text-slate-700">Motivo del cambio</span>
                        <Input
                            className="mt-1"
                            value={reason}
                            onChange={(e) => setReason(e.target.value)}
                            placeholder="Ej. 6-7 pm pasa a adultos en Campo de Marte (pedido de coordinación)"
                        />
                    </label>

                    {message || errors.length ? (
                        <div role="alert" className="space-y-1 rounded-lg bg-red-50 p-3 text-sm text-red-800">
                            <p className="flex items-center gap-2 font-medium">
                                <AlertTriangle className="h-4 w-4" />
                                {message ?? "Hay datos por corregir:"}
                            </p>
                            <ul className="list-outside list-disc space-y-1 pl-5">
                                {errors.map((e, i) => (
                                    <li key={i}>{e}</li>
                                ))}
                            </ul>
                        </div>
                    ) : null}

                    {impact ? (
                        <div
                            className={`space-y-1 rounded-lg p-3 text-sm ${impact.problems.length ? "bg-red-50 text-red-800" : "bg-emerald-50 text-emerald-900"}`}
                        >
                            <p className="flex items-center gap-2 font-medium">
                                {impact.problems.length ? <AlertTriangle className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
                                {impact.problems.length
                                    ? "No se puede guardar todavía. Resuelve esto primero:"
                                    : "Listo para guardar: ningún alumno queda afectado."}
                            </p>
                            <p>
                                Usado por {impact.ticketTypes.length} tipo(s) de entrada
                                {impact.ticketTypes.length ? ` (${impact.ticketTypes.map((t) => `${t.eventTitle} – ${t.name}`).join("; ")})` : ""}.
                                Alumnos con carnet: {impact.paidStudents}. Compras en curso: {impact.pendingStudents}.
                            </p>
                            {impact.problems.length ? (
                                <ul className="list-outside list-disc space-y-1 pl-5">
                                    {impact.problems.map((p, i) => (
                                        <li key={i}>{p.message}</li>
                                    ))}
                                </ul>
                            ) : null}
                        </div>
                    ) : null}

                    <div className="flex flex-wrap gap-2">
                        <Button variant="outline" disabled={busy} onClick={() => void send(true)}>
                            Revisar impacto
                        </Button>
                        <Button disabled={!canSave} onClick={() => void send(false)}>
                            <CheckCircle2 className="mr-2 h-4 w-4" /> Guardar plan
                        </Button>
                        <Button variant="ghost" onClick={onCancel}>
                            Cancelar
                        </Button>
                    </div>
                    {!canSave && impact === null ? (
                        <p className="text-xs text-slate-500">Primero pulsa &quot;Revisar impacto&quot;; luego escribe el motivo para poder guardar.</p>
                    ) : null}
                </CardContent>
            </Card>
        </div>
    )
}
