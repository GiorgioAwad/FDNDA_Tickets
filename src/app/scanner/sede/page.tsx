import Link from "next/link"
import { redirect } from "next/navigation"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ABIO_EVENT_SUCURSALES, resolveAbioSucursalName } from "@/lib/abio-sucursales"
import { isAcademyPresale } from "@/lib/academy-presales"
import { getScannerAccess } from "@/lib/scanner-access"
import { getAcademyPlanInventoryReport } from "@/lib/membership-slot-inventory"
import { prisma } from "@/lib/prisma"
import { getEventActiveThreshold } from "@/lib/utils"
import { BranchReport, type BranchEventReport } from "./BranchReport"

export const dynamic = "force-dynamic"

const ALL_PRESALES = "preventas"
const selectClass = "h-10 w-full rounded-md border border-input bg-white px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

export default async function BranchReportPage({
    searchParams,
}: {
    searchParams: Promise<{ sede?: string; evento?: string }>
}) {
    const access = await getScannerAccess()
    if (!access || (access.role !== "ADMIN" && access.role !== "STAFF")) redirect("/scanner")

    const query = await searchParams
    const isAdmin = access.role === "ADMIN"
    const sucursalCode = isAdmin
        ? ABIO_EVENT_SUCURSALES.find((sede) => sede.code === query.sede)?.code ?? ABIO_EVENT_SUCURSALES[0].code
        : access.sucursalCode
    const branchName = resolveAbioSucursalName(sucursalCode)
    const events = sucursalCode ? await prisma.event.findMany({
        where: { servilexSucursalCode: sucursalCode, category: "ACADEMIA" },
        select: {
            id: true,
            slug: true,
            title: true,
            category: true,
            endDate: true,
            isPublished: true,
            ticketTypes: { select: { id: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] },
        },
        orderBy: [{ startDate: "desc" }, { title: "asc" }],
    }) : []

    const cutoff = getEventActiveThreshold()
    const presales = events.filter((event) => isAcademyPresale(event) && event.endDate >= cutoff)
    const eventId = events.find((event) => event.id === query.evento)?.id
        ?? (presales.length > 0 ? ALL_PRESALES : events.find((event) => event.isPublished)?.id ?? events[0]?.id)
    const selectedEvents = eventId === ALL_PRESALES ? presales : events.filter((event) => event.id === eventId)
    const reports: BranchEventReport[] = await Promise.all(selectedEvents.map(async (event) => ({
        id: event.id,
        title: event.title,
        isPublished: event.isPublished,
        plans: await Promise.all(event.ticketTypes.map(({ id }) => getAcademyPlanInventoryReport(prisma, id))),
    })))

    return (
        <main className="min-h-screen bg-gray-50 px-4 py-6 sm:py-8">
            <div className="mx-auto max-w-6xl space-y-6">
                <header>
                    <Link href="/scanner" className="mb-4 inline-flex items-center gap-2 text-sm font-medium text-gray-600 hover:text-gray-900">
                        <ArrowLeft className="h-4 w-4" />
                        Volver al escáner
                    </Link>
                    <h1 className="text-2xl font-bold text-gray-900 sm:text-3xl">Ventas y cupos de academia</h1>
                    {sucursalCode && <p className="mt-1 text-sm font-medium text-gray-600">{branchName}</p>}
                </header>

                {sucursalCode ? (
                    <>
                        {(isAdmin || events.length > 0) && (
                            <form action="/scanner/sede" className="flex flex-wrap items-end gap-3 rounded-xl border bg-white p-4">
                                {isAdmin && (
                                    <div className="w-full sm:w-56">
                                        <label htmlFor="report-branch" className="mb-1.5 block text-sm font-medium">Sede</label>
                                        <select id="report-branch" name="sede" defaultValue={sucursalCode} className={selectClass}>
                                            {ABIO_EVENT_SUCURSALES.map((sede) => (
                                                <option key={sede.code} value={sede.code}>{sede.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                )}
                                {events.length > 0 && (
                                    <div className="min-w-0 flex-1 basis-full sm:basis-60">
                                        <label htmlFor="report-event" className="mb-1.5 block text-sm font-medium">Preventa o servicio</label>
                                        <select key={sucursalCode + eventId} id="report-event" name="evento" defaultValue={eventId} className={selectClass}>
                                            {presales.length > 0 && <option value={ALL_PRESALES}>Todas las preventas vigentes</option>}
                                            {events.map((event) => <option key={event.id} value={event.id}>{event.title}</option>)}
                                        </select>
                                    </div>
                                )}
                                <Button type="submit">Ver reporte</Button>
                            </form>
                        )}
                        {reports.length > 0 ? (
                            <BranchReport branchName={branchName} reports={reports} />
                        ) : (
                            <p className="rounded-xl border bg-white p-5 text-sm text-gray-600">Esta sede aún no tiene servicios de academia registrados.</p>
                        )}
                    </>
                ) : (
                    <p className="rounded-xl border bg-white p-5 text-sm text-gray-600">
                        Tu cuenta aún no tiene una sede asignada para reportes. Solicita la asignación a un administrador.
                    </p>
                )}
            </div>
        </main>
    )
}
