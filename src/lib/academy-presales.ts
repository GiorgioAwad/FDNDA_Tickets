import type { Prisma } from "@prisma/client"
import { getEventActiveThreshold } from "@/lib/utils"

const PRESALE_SLUG_PREFIX = "preventa-"

export function isAcademyPresale(event: { category: string; slug: string }): boolean {
    return event.category === "ACADEMIA" && event.slug.startsWith(PRESALE_SLUG_PREFIX)
}

export function getCurrentAcademyPresaleFilter(): Prisma.EventWhereInput {
    return {
        category: "ACADEMIA",
        slug: { startsWith: PRESALE_SLUG_PREFIX },
        endDate: { gte: getEventActiveThreshold() },
    }
}
