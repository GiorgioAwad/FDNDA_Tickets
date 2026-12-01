"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { AlertCircle, AlertTriangle, CheckCircle2, Copy, Pencil, Plus, RotateCcw, Power } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { MembershipScheduleEditor } from "@/components/admin/MembershipScheduleEditor"
import type { MembershipScheduleProfile } from "@/lib/membership-schedule"

interface PlanRow {
    key: string
    label: string
    source: "CODIGO" | "PANEL" | "PANEL_SOBRE_CODIGO"
    isActive: boolean
    hasCodeProfile: boolean
    profile: MembershipScheduleProfile | null
    updatedAt: string | null
    updatedBy: string | null
    ticketTypes: number
    sold: number
    events: string[]
}

interface SucursalRow {
    sucursalCode: string
    sucursalName: string
    plans: PlanRow[]
}

interface HistoryRow {
    id: string
    sucursalCode: string
    key: string
    action: string
    actorEmail: string
    reason: string
    createdAt: string
}

interface Payload {
    sucursales: SucursalRow[]
    knownSucursales: Array<{ code: string; name: string }>
    history: HistoryRow[]
}

const SOURCE_LABEL: Record<PlanRow["source"], string> = {
    CODIGO: "Del sistema",
    PANEL: "Creado en el panel",
    PANEL_SOBRE_CODIGO: "Editado en el panel",
}

const ACTION_LABEL: Record<string, string> = {
    SAVE: "Guardó",
    RESTORE: "Restauró al del sistema",
    DISABLE: "Desactivó",
    ENABLE: "Activó",
}

type EditorState = {
    mode: "edit" | "new"
    sucursalCode: string
    profile: MembershipScheduleProfile
    lockKey: boolean
}

function emptyProfile(): MembershipScheduleProfile {
    return {
        key: "",
        label: "",
        planMode: "CHOOSE_FREQUENCY",
        categories: [
            {
                id: "ADULTOS",
                label: "Adultos (18 años a más)",
                frequencies: [
                    {
                        id: "LMV",
                        label: "Lunes, Miércoles y Viernes",
                        dayGroups: [{ id: "main", label: "Lunes, Miércoles y Viernes", weekdays: [1, 3, 5], hours: [] }],
                    },
                ],
            },
        ],
    }
}

export default function AdminHorariosPage() {
    const [data, setData] = useState<Payload | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [loading, setLoading] = useState(true)
    const [editor, setEditor] = useState<EditorState | null>(null)
    const [filter, setFilter] = useState("")
    const [actionMessage, setActionMessage] = useState<{ ok: boolean; text: string; details?: string[] } | null>(null)

    const load = useCallback(async () => {
        setLoading(true)
        setError(null)
        try {
            const response = await fetch("/api/admin/membership-schedules", { cache: "no-store" })
            const payload = await response.json()
            if (!payload.success) throw new Error(payload.error ?? "No se pudo cargar el catálogo de horarios.")
            setData(payload.data)
        } catch (err) {
            setError(err instanceof Error ? err.message : "No se pudo cargar el catálogo de horarios. Recarga la página.")
        } finally {
            setLoading(false)
        }
    }, [])

    useEffect(() => {
        void load()
    }, [load])

    const visible = useMemo(() => {
        if (!data) return []
        const term = filter.trim().toLowerCase()
        if (!term) return data.sucursales
        return data.sucursales
            .map((s) => ({
                ...s,
                plans: s.plans.filter(
                    (p) =>
                        p.key.toLowerCase().includes(term) ||
                        p.label.toLowerCase().includes(term) ||
                        s.sucursalName.toLowerCase().includes(term) ||
                        p.events.some((e) => e.toLowerCase().includes(term))
                ),
            }))
            .filter((s) => s.plans.length > 0)
    }, [data, filter])

    async function runAction(sucursalCode: string, plan: PlanRow, action: "RESTORE" | "DISABLE" | "ENABLE") {
        const question =
            action === "RESTORE"
                ? `¿Volver "${plan.label}" de ${sucursalCode} al horario original del sistema? Se perderán los cambios hechos en el panel.`
                : action === "DISABLE"
                  ? `¿Desactivar "${plan.label}" de ${sucursalCode}? Las entradas que lo usen dejarán de ofrecer horario.`
                  : `¿Activar de nuevo "${plan.label}" de ${sucursalCode}?`
        if (!window.confirm(question)) return
        const reason = window.prompt("Motivo (queda en el historial):", "")
        if (!reason || reason.trim().length < 5) {
            setActionMessage({ ok: false, text: "No se hizo nada: el motivo debe tener al menos 5 caracteres." })
            return
        }
        const response = await fetch("/api/admin/membership-schedules", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, sucursalCode, key: plan.key, reason }),
        })
        const payload = await response.json().catch(() => null)
        if (!payload?.success) {
            setActionMessage({ ok: false, text: payload?.error ?? "No se pudo completar la acción.", details: payload?.errors })
            return
        }
        setActionMessage({ ok: true, text: "Listo. El cambio ya rige en la web y en el escáner." })
        void load()
    }

    if (editor) {
        return (
            <MembershipScheduleEditor
                mode={editor.mode}
                initialSucursalCode={editor.sucursalCode}
                initialProfile={editor.profile}
                lockKey={editor.lockKey}
                knownSucursales={data?.knownSucursales ?? []}
                onCancel={() => setEditor(null)}
                onSaved={() => {
                    setEditor(null)
                    setActionMessage({ ok: true, text: "Plan guardado. El cambio ya rige en la web, el checkout y el escáner." })
                    void load()
                }}
            />
        )
    }

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h1 className="text-2xl font-bold text-slate-900">Horarios de membresía</h1>
                    <p className="mt-1 max-w-3xl text-sm text-slate-600">
                        Aquí se definen los días, horas y cupos que el alumno puede elegir en cada plan y sede. Los cambios
                        rigen al instante en la web, el checkout, el carnet y el escáner, sin pedir ayuda a sistemas. Antes de
                        guardar, el sistema revisa que ningún alumno ya inscrito quede con un horario que deje de existir.
                    </p>
                </div>
                <Button
                    onClick={() =>
                        setEditor({ mode: "new", sucursalCode: data?.knownSucursales[0]?.code ?? "01", profile: emptyProfile(), lockKey: false })
                    }
                >
                    <Plus className="mr-2 h-4 w-4" />
                    Nuevo plan
                </Button>
            </div>

            {actionMessage ? (
                <div
                    role="status"
                    className={`rounded-lg p-3 text-sm ${actionMessage.ok ? "bg-emerald-50 text-emerald-900" : "bg-red-50 text-red-800"}`}
                >
                    <p className="flex items-center gap-2 font-medium">
                        {actionMessage.ok ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                        {actionMessage.text}
                    </p>
                    {actionMessage.details?.length ? (
                        <ul className="mt-2 list-outside list-disc space-y-1 pl-5">
                            {actionMessage.details.map((d, i) => (
                                <li key={i}>{d}</li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            ) : null}

            <Input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Buscar por sede, plan o evento (ej. VIDENA, VERANO, BRONCE)"
                className="max-w-md"
            />

            {error ? (
                <p role="alert" className="flex items-center gap-2 rounded-lg bg-red-50 p-3 text-red-800">
                    <AlertCircle className="h-4 w-4" />
                    {error}
                </p>
            ) : null}
            {loading && !data ? <p className="text-sm text-slate-500">Cargando horarios…</p> : null}

            {visible.map((sucursal) => (
                <Card key={sucursal.sucursalCode}>
                    <CardHeader>
                        <CardTitle className="text-lg">
                            {sucursal.sucursalCode} · {sucursal.sucursalName}
                        </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-3">
                        {sucursal.plans.map((plan) => (
                            <div
                                key={plan.key}
                                className={`rounded-lg border p-3 ${plan.isActive ? "border-slate-200" : "border-dashed border-slate-300 bg-slate-50"}`}
                            >
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div>
                                        <p className="font-semibold text-slate-900">
                                            {plan.label}{" "}
                                            <span className="font-mono text-xs font-normal text-slate-500">{plan.key}</span>
                                        </p>
                                        <p className="mt-1 flex flex-wrap gap-2 text-xs">
                                            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-700">{SOURCE_LABEL[plan.source]}</span>
                                            {!plan.isActive ? (
                                                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-900">Desactivado</span>
                                            ) : null}
                                            <span className="text-slate-500">
                                                {plan.ticketTypes} tipo(s) de entrada · {plan.sold} vendidos
                                            </span>
                                            {plan.updatedBy ? (
                                                <span className="text-slate-500">
                                                    Último cambio: {plan.updatedBy}
                                                    {plan.updatedAt ? `, ${new Date(plan.updatedAt).toLocaleString("es-PE")}` : ""}
                                                </span>
                                            ) : null}
                                        </p>
                                        {plan.events.length ? (
                                            <p className="mt-1 text-xs text-slate-500">Eventos: {plan.events.join(" · ")}</p>
                                        ) : null}
                                    </div>
                                    <div className="flex flex-wrap gap-2">
                                        {plan.profile ? (
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                onClick={() =>
                                                    setEditor({
                                                        mode: "edit",
                                                        sucursalCode: sucursal.sucursalCode,
                                                        profile: plan.profile!,
                                                        lockKey: true,
                                                    })
                                                }
                                            >
                                                <Pencil className="mr-1 h-3.5 w-3.5" /> Editar
                                            </Button>
                                        ) : null}
                                        {plan.profile ? (
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                onClick={() =>
                                                    setEditor({
                                                        mode: "new",
                                                        sucursalCode: sucursal.sucursalCode,
                                                        profile: { ...plan.profile!, key: "", label: `${plan.profile!.label} (copia)` },
                                                        lockKey: false,
                                                    })
                                                }
                                            >
                                                <Copy className="mr-1 h-3.5 w-3.5" /> Duplicar
                                            </Button>
                                        ) : null}
                                        {plan.source === "PANEL_SOBRE_CODIGO" ? (
                                            <Button size="sm" variant="outline" onClick={() => void runAction(sucursal.sucursalCode, plan, "RESTORE")}>
                                                <RotateCcw className="mr-1 h-3.5 w-3.5" /> Volver al original
                                            </Button>
                                        ) : null}
                                        <Button
                                            size="sm"
                                            variant="outline"
                                            onClick={() => void runAction(sucursal.sucursalCode, plan, plan.isActive ? "DISABLE" : "ENABLE")}
                                        >
                                            <Power className="mr-1 h-3.5 w-3.5" /> {plan.isActive ? "Desactivar" : "Activar"}
                                        </Button>
                                    </div>
                                </div>
                                {plan.profile ? <ProfileSummary profile={plan.profile} /> : null}
                            </div>
                        ))}
                    </CardContent>
                </Card>
            ))}

            {data?.history.length ? (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-lg">Últimos cambios</CardTitle>
                    </CardHeader>
                    <CardContent>
                        <ul className="space-y-1 text-sm text-slate-700">
                            {data.history.map((h) => (
                                <li key={h.id}>
                                    <span className="text-slate-500">{new Date(h.createdAt).toLocaleString("es-PE")}</span> ·{" "}
                                    {h.actorEmail} · {ACTION_LABEL[h.action] ?? h.action} {h.key} ({h.sucursalCode}) — {h.reason}
                                </li>
                            ))}
                        </ul>
                    </CardContent>
                </Card>
            ) : null}
        </div>
    )
}

function ProfileSummary({ profile }: { profile: MembershipScheduleProfile }) {
    return (
        <div className="mt-3 grid gap-2 md:grid-cols-2">
            {profile.categories.map((category) => (
                <div key={category.id} className="rounded-md bg-slate-50 p-2 text-xs">
                    <p className="font-medium text-slate-800">{category.label}</p>
                    {category.frequencies.map((frequency) => (
                        <div key={frequency.id} className="mt-1">
                            <p className="text-slate-700">{frequency.label}</p>
                            {frequency.dayGroups.map((group) => (
                                <p key={group.id} className="text-slate-500">
                                    {group.label}:{" "}
                                    {group.hours
                                        .map((h) => `${h.start}-${h.end}${typeof h.capacity === "number" ? ` (${h.capacity})` : ""}`)
                                        .join(", ") || "sin horarios"}
                                </p>
                            ))}
                        </div>
                    ))}
                </div>
            ))}
        </div>
    )
}
