import { getCurrentUser, hasRole } from "@/lib/auth"
import { prisma } from "@/lib/prisma"

export async function getScannerAccess() {
    const sessionUser = await getCurrentUser()
    if (!sessionUser || !hasRole(sessionUser.role, "STAFF")) return null

    const user = await prisma.user.findUnique({
        where: { id: sessionUser.id },
        select: { role: true, staffReportSucursalCode: true },
    })
    if (!user || !hasRole(user.role, "STAFF")) return null

    const role = hasRole(sessionUser.role, user.role) ? user.role : sessionUser.role
    const sucursalCode = user.role === "STAFF" ? user.staffReportSucursalCode : null
    return {
        id: sessionUser.id,
        role,
        sucursalCode,
        eventFilter: sucursalCode ? { servilexSucursalCode: sucursalCode } : {},
    }
}

type ScannerAccess = NonNullable<Awaited<ReturnType<typeof getScannerAccess>>>

export async function canScanEvent(access: ScannerAccess, eventId: string) {
    if (!access.sucursalCode) return true
    const event = await prisma.event.findUnique({
        where: { ...access.eventFilter, id: eventId },
        select: { id: true },
    })
    return event !== null
}
