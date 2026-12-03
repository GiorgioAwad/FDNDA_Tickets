import { getCurrentUser } from "@/lib/auth"
import { prisma } from "@/lib/prisma"

export async function getAcademyReportAccess() {
    const sessionUser = await getCurrentUser()
    if (!sessionUser || (sessionUser.role !== "STAFF" && sessionUser.role !== "ADMIN")) return null

    const user = await prisma.user.findUnique({
        where: { id: sessionUser.id },
        select: { role: true, staffReportSucursalCode: true },
    })
    if (user?.role === "ADMIN" && sessionUser.role === "ADMIN") return { role: "ADMIN" as const }
    if (user?.role === "STAFF") {
        return { role: "STAFF" as const, sucursalCode: user.staffReportSucursalCode }
    }
    return null
}
