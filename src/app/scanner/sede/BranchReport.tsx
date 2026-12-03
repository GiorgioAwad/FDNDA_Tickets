"use client"

import { useState } from "react"
import { ChevronDown, Download, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AcademyPlanInventoryReport, AcademySaleCounts } from "@/lib/membership-slot-inventory"

export interface BranchEventReport {
    id: string
    title: string
    isPublished: boolean
    plans: AcademyPlanInventoryReport[]
}

const saleColumns = [
    { key: "web", label: "Ventas web" },
    { key: "inPerson", label: "Presencial registrado" },
    { key: "courtesy", label: "Cortesías" },
    { key: "pending", label: "Pendientes" },
] as const

const numberFormatter = new Intl.NumberFormat("es-PE")
const formatNumber = (value: number | null) => value === null ? "Sin tope" : numberFormatter.format(value)

function CountCells({ counts }: { counts: AcademySaleCounts }) {
    return saleColumns.map(({ key }) => (
        <td key={key} className="px-3 py-2.5 text-right tabular-nums">{formatNumber(counts[key])}</td>
    ))
}

export function BranchReport({ branchName, reports }: { branchName: string; reports: BranchEventReport[] }) {
    const [exporting, setExporting] = useState(false)
    const [exportError, setExportError] = useState(false)
    const plans = reports.flatMap((report) => report.plans)

    async function exportReport() {
        setExporting(true)
        setExportError(false)
        try {
            const XLSX = await import("xlsx")
            const columns = saleColumns.map(({ label }) => label)
            const planRows: (string | number | null)[][] = [
                ["Sede", "Preventa o servicio", "Plan", "Estado", ...columns, "Sin horario válido", "Cupo del plan",
                    "Libres en el plan", "Presencial sin registrar", "Saldo tras el cruce"],
            ]
            const slotRows: (string | number | null)[][] = [
                ["Sede", "Preventa o servicio", "Plan", "Categoría", "Frecuencia", "Días", "Desde", "Hasta",
                    ...columns, "Cupo", "Libres en sistema", "Presencial sin registrar", "Saldo tras el cruce"],
            ]
            const plansWithoutSlots: number[] = []
            for (const report of reports) {
                for (const plan of report.plans) {
                    const context = [branchName, report.title, plan.name]
                    if (plan.slots.length === 0 && plan.available !== null) plansWithoutSlots.push(planRows.length + 1)
                    planRows.push([
                        ...context,
                        report.isPublished && plan.isActive ? "Publicado" : "No disponible para venta web",
                        ...saleColumns.map(({ key }) => plan.counts[key]),
                        plan.unassigned, plan.capacity, plan.available,
                    ])
                    for (const slot of plan.slots) {
                        slotRows.push([
                            ...context, slot.categoryLabel, slot.frequencyLabel, slot.groupLabel, slot.start, slot.end,
                            ...saleColumns.map(({ key }) => slot.counts[key]),
                            slot.capacity, slot.available,
                        ])
                    }
                }
            }
            const summary = XLSX.utils.aoa_to_sheet(planRows)
            const schedules = XLSX.utils.aoa_to_sheet(slotRows)
            summary["!cols"] = planRows[0].map((label, index) => ({ wch: index < 3 ? 38 : String(label).length + 2 }))
            schedules["!cols"] = slotRows[0].map((label, index) => ({ wch: index < 3 ? 38 : String(label).length + 2 }))
            for (const row of plansWithoutSlots) {
                summary[`M${row}`] = { t: "n", f: `IF(ISNUMBER(L${row}),K${row}-L${row},"")` }
            }
            slotRows.slice(1).forEach((row, index) => {
                if (row[13] === null) return
                const cellRow = index + 2
                schedules[`P${cellRow}`] = { t: "n", f: `IF(ISNUMBER(O${cellRow}),N${cellRow}-O${cellRow},"")` }
            })
            summary["!ref"] = `A1:M${planRows.length}`
            schedules["!ref"] = `A1:P${slotRows.length}`
            const workbook = XLSX.utils.book_new()
            XLSX.utils.book_append_sheet(workbook, summary, "Ventas por plan")
            XLSX.utils.book_append_sheet(workbook, schedules, "Cupos por horario")
            const fileBranch = branchName.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-")
            XLSX.writeFile(workbook, `ventas-y-cupos-${fileBranch}.xlsx`)
        } catch {
            setExportError(true)
        } finally {
            setExporting(false)
        }
    }

    return (
        <div className="space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <p className="max-w-2xl text-sm leading-relaxed text-gray-600">
                    Los cupos corresponden a cada plan y preventa. Para cuadrar la atención en sede, añade al Excel
                    las ventas presenciales que aún no figuran en el sistema. Las compras pendientes retienen cupos.
                </p>
                <Button variant="outline" className="gap-2" onClick={exportReport} disabled={exporting || plans.length === 0}>
                    {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                    {exporting ? "Preparando Excel…" : "Descargar Excel"}
                </Button>
            </div>
            {exportError && <p role="alert" className="text-sm text-red-700">No se pudo descargar el Excel. Vuelve a intentarlo.</p>}

            {reports.map((report) => (
                <section key={report.id} aria-labelledby={`branch-event-${report.id}`} className="rounded-xl border bg-white">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-4 sm:px-5">
                        <h2 id={`branch-event-${report.id}`} className="font-semibold text-gray-900">{report.title}</h2>
                        {!report.isPublished && <span className="text-sm text-gray-600">Sin publicación web</span>}
                    </div>
                    {report.plans.length === 0 ? (
                        <p className="px-4 py-4 text-sm text-gray-600">Este servicio aún no tiene planes.</p>
                    ) : (
                        <div className="divide-y">
                            <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={`Ventas por plan de ${report.title}`}>
                                <table className="w-full min-w-[43rem] text-sm">
                                    <thead className="bg-gray-50 text-gray-700">
                                        <tr>
                                            <th scope="col" className="px-4 py-3 text-left sm:px-5">Plan</th>
                                            <th scope="col" className="px-3 py-3 text-right">Libres en el plan</th>
                                            <th scope="col" className="px-3 py-3 text-right">Cupo del plan</th>
                                            {saleColumns.map(({ key, label }) => (
                                                <th key={key} scope="col" className="px-3 py-3 text-right">{label}</th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y">
                                        {report.plans.map((plan) => (
                                            <tr key={plan.ticketTypeId}>
                                                <th scope="row" className="px-4 py-2.5 text-left font-medium sm:px-5">
                                                    {plan.name}
                                                    {!plan.isActive && <span className="block text-xs font-normal text-gray-600">Plan inactivo</span>}
                                                </th>
                                                <td className="px-3 py-2.5 text-right font-semibold tabular-nums">{formatNumber(plan.available)}</td>
                                                <td className="px-3 py-2.5 text-right tabular-nums">{formatNumber(plan.capacity)}</td>
                                                <CountCells counts={plan.counts} />
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            {report.plans.filter((plan) => plan.slots.length > 0).map((plan) => (
                                <details key={plan.ticketTypeId} className="group" open={reports.length === 1 || undefined}>
                                    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium text-blue-800 hover:bg-blue-50 sm:px-5 [&::-webkit-details-marker]:hidden">
                                        <span>Horarios · {plan.name}</span>
                                        <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 group-open:rotate-180" />
                                    </summary>
                                    {plan.unassigned > 0 && (
                                        <p className="bg-amber-50 px-4 py-2 text-sm text-amber-900 sm:px-5">
                                            Matrículas o reservas sin horario válido para el desglose: {formatNumber(plan.unassigned)}.
                                        </p>
                                    )}
                                    <div className="overflow-x-auto border-t" tabIndex={0} role="region" aria-label={`Cupos por horario de ${plan.name}`}>
                                        <table className="w-full min-w-[49rem] text-sm">
                                            <thead className="bg-gray-50 text-gray-700">
                                                <tr>
                                                    <th scope="col" className="px-4 py-3 text-left sm:px-5">Horario</th>
                                                    <th scope="col" className="px-3 py-3 text-right">Libres</th>
                                                    <th scope="col" className="px-3 py-3 text-right">Cupo</th>
                                                    <th scope="col" className="px-3 py-3 text-left">Categoría y frecuencia</th>
                                                    {saleColumns.map(({ key, label }) => (
                                                        <th key={key} scope="col" className="px-3 py-3 text-right">{label}</th>
                                                    ))}
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y">
                                                {plan.slots.map((slot) => (
                                                    <tr key={slot.key}>
                                                        <th scope="row" className="whitespace-nowrap px-4 py-2.5 text-left font-medium tabular-nums sm:px-5">
                                                            {slot.start}–{slot.end}
                                                            <span className="block text-xs font-normal text-gray-600">{slot.groupLabel}</span>
                                                        </th>
                                                        <td className={`px-3 py-2.5 text-right font-semibold tabular-nums ${slot.available === 0 ? "text-red-700" : ""}`}>
                                                            {formatNumber(slot.available)}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-right tabular-nums">{formatNumber(slot.capacity)}</td>
                                                        <td className="px-3 py-2.5">{slot.categoryLabel} · {slot.frequencyLabel}</td>
                                                        <CountCells counts={slot.counts} />
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </details>
                            ))}
                        </div>
                    )}
                </section>
            ))}
        </div>
    )
}
