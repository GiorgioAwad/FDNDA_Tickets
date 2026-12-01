"use client"

import { useState } from "react"
import { AlertCircle, CheckCircle2, IdCard, Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import type { MembershipDetail } from "./types"

/**
 * Corrige el documento del asistente (lo que buscan el escáner y la asistencia
 * manual). Nombre, matrícula, horario y boleta emitida no cambian.
 */
export function DocumentActions({ detail, onChanged }: { detail: MembershipDetail; onChanged: () => void }) {
    const current = detail.ticket.attendeeDni
    const [type, setType] = useState<"DNI" | "CE" | "PASAPORTE">("DNI")
    const [number, setNumber] = useState("")
    const [reason, setReason] = useState("")
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [success, setSuccess] = useState<string | null>(null)

    const canSubmit = !busy && detail.ticket.status === "ACTIVE" && number.trim().length >= 6 && reason.trim().length >= 5

    async function submit() {
        if (!canSubmit) return
        if (!window.confirm(`Se cambiará el documento del asistente:\n\n${current ?? "(sin documento)"} → ${type} ${number.trim()}\n\nEl nombre, la matrícula, el horario y la boleta no cambian. ¿Continuar?`)) return
        setBusy(true)
        setError(null)
        setSuccess(null)
        try {
            const response = await fetch(`/api/admin/memberships/${detail.ticket.id}/document`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ documentType: type, documentNumber: number, expectedCurrentDocument: current, reason: reason.trim() }),
            })
            const payload = (await response.json().catch(() => null)) as { success?: boolean; error?: string; data?: { after: string } } | null
            if (!response.ok || !payload?.success) throw new Error(payload?.error ?? "No se pudo cambiar el documento. No se guardó nada.")
            setSuccess(`Documento actualizado a ${payload.data?.after ?? number}.`)
            setNumber("")
            setReason("")
            onChanged()
        } catch (err) {
            setError(err instanceof Error && err.message !== "Failed to fetch" ? err.message : "No hay conexión con el servidor. Intenta de nuevo; no se guardó nada.")
        } finally {
            setBusy(false)
        }
    }

    return (
        <Card id="documento" className="scroll-mt-6">
            <CardHeader>
                <CardTitle className="flex items-center gap-2">
                    <IdCard className="h-5 w-5 text-slate-700" />
                    Cambiar documento del asistente
                </CardTitle>
                <p className="max-w-3xl text-sm leading-6 text-slate-600">
                    Documento actual: <strong>{current ?? "(sin documento)"}</strong>. Úsalo cuando el apoderado registró su propio
                    DNI en lugar del alumno. El escáner y la asistencia manual buscan por este documento.
                </p>
            </CardHeader>
            <CardContent className="space-y-4">
                <div className="flex max-w-3xl flex-wrap items-end gap-3">
                    <label className="text-sm">
                        <span className="block font-medium text-slate-700">Tipo</span>
                        <select className="mt-1 rounded-md border border-slate-300 bg-white p-2" value={type} disabled={busy} onChange={(e) => setType(e.target.value as typeof type)}>
                            <option value="DNI">DNI</option>
                            <option value="CE">Carnet de extranjería</option>
                            <option value="PASAPORTE">Pasaporte</option>
                        </select>
                    </label>
                    <label className="text-sm">
                        <span className="block font-medium text-slate-700">Número nuevo</span>
                        <Input className="mt-1 w-48 font-mono" value={number} maxLength={12} disabled={busy} onChange={(e) => { setNumber(e.target.value); setError(null); setSuccess(null) }} />
                    </label>
                </div>
                <div className="max-w-3xl space-y-1.5">
                    <label htmlFor="document-reason" className="block text-sm font-medium text-slate-700">Motivo (queda en el historial)</label>
                    <Input id="document-reason" value={reason} maxLength={1000} disabled={busy} placeholder="Ej. La mamá registró su DNI; se corrige al del alumno" onChange={(e) => setReason(e.target.value)} />
                </div>
                <Button type="button" onClick={() => void submit()} disabled={!canSubmit}>
                    {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <IdCard className="h-4 w-4" />}
                    {busy ? "Guardando…" : "Cambiar documento"}
                </Button>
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
