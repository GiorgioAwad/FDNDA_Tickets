"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import * as XLSX from "xlsx"
import { AlertCircle, Download, Loader2, Search } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"

interface Row {
    carnet: string
    alumno: string
    documento: string
    matricula: string
    sede: string
    sedeCodigo: string
    evento: string
    tipoEntrada: string
    plan: string
    categoria: string
    horario: string
    horarioHoja: string
    inicio: string
    vence: string
    estado: string
    congelado: string
    precio: number
    medioPago: string
    boleta: string
    comprador: string
    email: string
    telefono: string
    fechaCompra: string
    ticketId: string
}

const COLUMNS: Array<{ key: keyof Row; label: string }> = [
    { key: "alumno", label: "Alumno" },
    { key: "documento", label: "Documento" },
    { key: "matricula", label: "Matrícula" },
    { key: "sede", label: "Sede" },
    { key: "evento", label: "Evento" },
    { key: "plan", label: "Plan" },
    { key: "tipoEntrada", label: "Tipo de entrada" },
    { key: "categoria", label: "Categoría" },
    { key: "horarioHoja", label: "Horario (formato hoja)" },
    { key: "horario", label: "Horario (detalle)" },
    { key: "inicio", label: "Inicio" },
    { key: "vence", label: "Vence" },
    { key: "estado", label: "Estado" },
    { key: "congelado", label: "Mes congelado" },
    { key: "precio", label: "Precio" },
    { key: "medioPago", label: "Medio de pago" },
    { key: "boleta", label: "Boleta" },
    { key: "comprador", label: "Comprador" },
    { key: "email", label: "Email" },
    { key: "telefono", label: "Teléfono" },
    { key: "fechaCompra", label: "Fecha de compra" },
    { key: "carnet", label: "Carnet" },
]

export default function MembershipReportPage() {
    const [rows, setRows] = useState<Row[]>([])
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)
    const [generatedAt, setGeneratedAt] = useState<string | null>(null)
    const [sede, setSede] = useState("")
    const [estado, setEstado] = useState("")
    const [evento, setEvento] = useState("")
    const [search, setSearch] = useState("")

    const load = useCallback(async () => {
        setLoading(true)
        setError(null)
        try {
            const response = await fetch("/api/admin/reports/memberships", { cache: "no-store" })
            const payload = await response.json().catch(() => null)
            if (!payload?.success) throw new Error(payload?.error ?? "No se pudo generar el reporte.")
            setRows(payload.data.rows)
            setGeneratedAt(payload.data.generatedAt)
        } catch (err) {
            setError(err instanceof Error ? err.message : "No se pudo generar el reporte. Recarga la página.")
        } finally {
            setLoading(false)
        }
    }, [])

    useEffect(() => {
        void load()
    }, [load])

    const sedes = useMemo(() => [...new Set(rows.map((r) => r.sede))].sort(), [rows])
    const estados = useMemo(() => [...new Set(rows.map((r) => r.estado))].sort(), [rows])
    const eventos = useMemo(() => [...new Set(rows.filter((r) => !sede || r.sede === sede).map((r) => r.evento))].sort(), [rows, sede])

    const filtered = useMemo(() => {
        const term = search.trim().toLowerCase()
        return rows.filter(
            (r) =>
                (!sede || r.sede === sede) &&
                (!estado || r.estado === estado) &&
                (!evento || r.evento === evento) &&
                (!term || [r.alumno, r.documento, r.matricula, r.carnet, r.email, r.comprador].some((v) => v.toLowerCase().includes(term)))
        )
    }, [rows, sede, estado, evento, search])

    function download() {
        const sheet = XLSX.utils.json_to_sheet(filtered.map((r) => Object.fromEntries(COLUMNS.map((c) => [c.label, r[c.key]]))))
        const book = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(book, sheet, "Membresías")
        const stamp = new Date().toISOString().slice(0, 10)
        XLSX.writeFile(book, `membresias-${sede ? sede.toLowerCase().replace(/\s+/g, "-") + "-" : ""}${stamp}.xlsx`)
    }

    const bySede = useMemo(() => {
        const map = new Map<string, number>()
        for (const r of filtered) map.set(r.sede, (map.get(r.sede) ?? 0) + 1)
        return [...map.entries()].sort((a, b) => b[1] - a[1])
    }, [filtered])

    return (
        <div className="space-y-6">
            <div>
                <h1 className="text-2xl font-bold text-slate-900">Reporte de membresías</h1>
                <p className="mt-1 max-w-3xl text-sm text-slate-600">
                    Sale directo de la base de datos: refleja al instante los cambios de sede, horario, nombre, documento y
                    congelamientos hechos en el panel. Reemplaza a la hoja de inscripciones que se corregía a mano.
                    {generatedAt ? ` Generado: ${new Date(generatedAt).toLocaleString("es-PE")}.` : ""}
                </p>
            </div>

            <Card>
                <CardContent className="flex flex-wrap items-end gap-3 pt-6 text-sm">
                    <label>
                        <span className="block text-slate-700">Sede</span>
                        <select className="mt-1 rounded-md border border-slate-300 bg-white p-2" value={sede} onChange={(e) => { setSede(e.target.value); setEvento("") }}>
                            <option value="">Todas</option>
                            {sedes.map((s) => <option key={s} value={s}>{s}</option>)}
                        </select>
                    </label>
                    <label>
                        <span className="block text-slate-700">Evento</span>
                        <select className="mt-1 max-w-xs rounded-md border border-slate-300 bg-white p-2" value={evento} onChange={(e) => setEvento(e.target.value)}>
                            <option value="">Todos</option>
                            {eventos.map((s) => <option key={s} value={s}>{s}</option>)}
                        </select>
                    </label>
                    <label>
                        <span className="block text-slate-700">Estado</span>
                        <select className="mt-1 rounded-md border border-slate-300 bg-white p-2" value={estado} onChange={(e) => setEstado(e.target.value)}>
                            <option value="">Todos</option>
                            {estados.map((s) => <option key={s} value={s}>{s}</option>)}
                        </select>
                    </label>
                    <div className="relative">
                        <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                        <Input className="w-64 pl-9" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Nombre, DNI, matrícula, carnet…" />
                    </div>
                    <Button onClick={download} disabled={filtered.length === 0}>
                        <Download className="mr-2 h-4 w-4" /> Descargar Excel ({filtered.length})
                    </Button>
                    <Button variant="outline" onClick={() => void load()} disabled={loading}>
                        Actualizar
                    </Button>
                </CardContent>
            </Card>

            {error ? (
                <p role="alert" className="flex items-center gap-2 rounded-lg bg-red-50 p-3 text-red-800">
                    <AlertCircle className="h-4 w-4" /> {error}
                </p>
            ) : null}

            {loading ? (
                <p className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Generando reporte…</p>
            ) : (
                <>
                    <p className="text-sm text-slate-600">
                        {filtered.length} carnets · {bySede.map(([s, n]) => `${s}: ${n}`).join(" · ")}
                    </p>
                    <Card>
                        <CardHeader><CardTitle className="text-lg">Vista previa (primeros 200)</CardTitle></CardHeader>
                        <CardContent className="overflow-x-auto">
                            <table className="w-full text-xs">
                                <thead>
                                    <tr className="text-left text-slate-500">
                                        {["Alumno", "Documento", "Sede", "Plan", "Horario", "Inicio", "Vence", "Estado", "Boleta"].map((h) => <th key={h} className="p-1">{h}</th>)}
                                    </tr>
                                </thead>
                                <tbody>
                                    {filtered.slice(0, 200).map((r) => (
                                        <tr key={r.ticketId} className="border-t border-slate-100">
                                            <td className="p-1">
                                                <Link className="text-sky-700 underline" href={`/admin/membresias/${r.ticketId}`}>{r.alumno || "(sin nombre)"}</Link>
                                            </td>
                                            <td className="p-1 font-mono">{r.documento}</td>
                                            <td className="p-1">{r.sede}</td>
                                            <td className="p-1">{r.plan}</td>
                                            <td className="p-1">{r.horarioHoja || r.horario}</td>
                                            <td className="p-1 font-mono">{r.inicio}</td>
                                            <td className="p-1 font-mono">{r.vence}</td>
                                            <td className="p-1">{r.estado}</td>
                                            <td className="p-1">{r.boleta}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </CardContent>
                    </Card>
                </>
            )}
        </div>
    )
}
