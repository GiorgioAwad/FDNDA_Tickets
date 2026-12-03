import { redirect } from "next/navigation"
import { prisma } from "@/lib/prisma"
import { getEventActiveThreshold } from "@/lib/utils"
import { getScannerAccess } from "@/lib/scanner-access"
import ScannerEventList from "./ScannerEventList"

export const dynamic = "force-dynamic"

export default async function ScannerSelectionPage() {
    const access = await getScannerAccess()
    if (!access) redirect("/")

    const events = await prisma.event.findMany({
        where: {
            // Mantener el evento en el escáner durante todo su último día (hasta
            // las 11:59pm hora Lima), no cortarlo a las 7am como hacía new Date().
            endDate: { gte: getEventActiveThreshold() },
            ...access.eventFilter,
        },
        orderBy: { startDate: "asc" },
        select: { id: true, title: true, startDate: true, venue: true, discipline: true, isPublished: true },
    })

    return (
        <ScannerEventList
            events={events.map((event) => ({ ...event, startDate: event.startDate.toISOString() }))}
            showBranchReport={access.role === "ADMIN" || Boolean(access.sucursalCode)}
        />
    )
}

