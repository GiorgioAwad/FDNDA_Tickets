import type { ReactNode } from "react"
import { notFound, redirect } from "next/navigation"
import { canScanEvent, getScannerAccess } from "@/lib/scanner-access"

export default async function EventScannerLayout({
    children,
    params,
}: {
    children: ReactNode
    params: Promise<{ eventId: string }>
}) {
    const access = await getScannerAccess()
    if (!access) redirect("/")

    const { eventId } = await params
    if (!(await canScanEvent(access, eventId))) notFound()

    return children
}
