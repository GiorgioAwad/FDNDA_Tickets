"use client"

import { useMembershipScheduleCatalog } from "@/lib/use-membership-schedule-catalog"
import { useEffect, useMemo, useState } from "react"
import { isSummerMembership } from "@/lib/membership-config"
import { hasMembershipAbioScheduleMapping } from "@/lib/abio-membership-schedule"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Plus, Trash2, Edit, Save, Power, FileJson } from "lucide-react"
import { formatDate, formatPrice } from "@/lib/utils"
import {
    buildTicketValidDaysPayload,
    getShiftOptionsForDate,
    parseTicketScheduleConfig,
} from "@/lib/ticket-schedule"
import {
    getMembershipScheduleKeysForSucursal,
    getMembershipScheduleProfile,
} from "@/lib/membership-schedule"
import ServilexServiceCombobox from "@/components/admin/ServilexServiceCombobox"
import { AbioCatalogControls } from "@/components/admin/AbioCatalogControls"
import { AbioBindingSelector } from "@/components/admin/AbioBindingSelector"
import {
    DEFAULT_ABIO_EVENT_SUCURSAL_CODE,
    getAbioEventSucursalByCode,
} from "@/lib/abio-sucursales"

interface TicketType {
    id?: string
    name: string
    description?: string | null
    price: number
    capacity: number
    capacityByDate?: boolean
    sold?: number
    isActive?: boolean
    isPackage?: boolean
    packageDaysCount?: number
    monthlyClassLimit?: number | null
    membershipDurationMonths?: number | null
    allowMultipleDailyScans?: boolean
    membershipScheduleKey?: string | null
    validDays?: unknown
    sortOrder?: number
    originalPrice?: number | null
    benefits?: Array<{ text: string; footnote?: boolean }> | null
    isFeatured?: boolean
    highlightLabel?: string | null
    accentColor?: string | null
    servilexEnabled?: boolean
    servilexIndicator?: string | null
    servilexSucursalCode?: string | null
    servilexServiceCode?: string | null
    servilexDisciplineCode?: string | null
    servilexScheduleCode?: string | null
    servilexPoolCode?: string | null
    servilexExtraConfig?: unknown
    servilexServiceId?: string | null
    servilexBindingId?: string | null
    dateInventories?: Array<{
        id?: string
        date: string | Date
        capacity: number
        sold: number
        isEnabled: boolean
    }>
}

interface TicketTypeManagerProps {
    eventId: string
    initialTicketTypes: TicketType[]
    eventCategory?: "EVENTO" | "PISCINA_LIBRE" | "ACADEMIA"
    eventStartDate?: string | Date
    eventEndDate?: string | Date
    eventSucursalCode?: string | null
    eventAcademiaWeeklyFrequency?: number | null
}

interface ShiftEntry {
    name: string
    startTime: string
    endTime: string
}

type ServilexExtraConfig = {
    cantidad?: number | string
    descuento?: number | string
    horaInicio?: string
    horaFin?: string
    duracion?: number | string
}

const buildEmptyFormData = (sucursalCode = DEFAULT_ABIO_EVENT_SUCURSAL_CODE): Partial<TicketType> => ({
    name: "",
    description: "",
    price: 0,
    capacity: 100,
    capacityByDate: false,
    isPackage: false,
    packageDaysCount: 0,
    monthlyClassLimit: null,
    membershipDurationMonths: null,
    allowMultipleDailyScans: false,
    membershipScheduleKey: null,
    sortOrder: 0,
    originalPrice: null,
    benefits: null,
    isFeatured: false,
    highlightLabel: "",
    accentColor: "",
    servilexEnabled: false,
    servilexIndicator: "AC",
    servilexSucursalCode: sucursalCode,
    servilexServiceCode: "",
    servilexDisciplineCode: "",
    servilexScheduleCode: "",
    servilexPoolCode: "",
    servilexExtraConfig: {},
    servilexServiceId: null,
    servilexBindingId: null,
})

const serializeShifts = (entries: ShiftEntry[]): string[] => {
    return entries
        .filter((e) => e.name.trim())
        .map((e) => {
            const name = e.name.trim()
            if (e.startTime && e.endTime) {
                return `${name} (${e.startTime}-${e.endTime})`
            }
            return name
        })
}

const parseShiftString = (shift: string): ShiftEntry => {
    const match = shift.match(/^(.+?)\s*\((\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})\)$/)
    if (match) {
        return { name: match[1].trim(), startTime: match[2], endTime: match[3] }
    }
    return { name: shift.trim(), startTime: "", endTime: "" }
}

const EVENT_SHIFT_PRESETS: Array<{ label: string; shifts: ShiftEntry[] }> = [
    {
        label: "Manana / Tarde",
        shifts: [
            { name: "Manana", startTime: "09:00", endTime: "12:00" },
            { name: "Tarde", startTime: "14:00", endTime: "18:00" },
        ],
    },
    {
        label: "Manana / Tarde / Noche",
        shifts: [
            { name: "Manana", startTime: "09:00", endTime: "12:00" },
            { name: "Tarde", startTime: "14:00", endTime: "18:00" },
            { name: "Noche", startTime: "19:00", endTime: "22:00" },
        ],
    },
    {
        label: "Unico turno",
        shifts: [{ name: "General", startTime: "", endTime: "" }],
    },
]

const toUTCDateOnly = (value: string | Date): Date | null => {
    const parsed = value instanceof Date ? new Date(value) : new Date(value)
    if (Number.isNaN(parsed.getTime())) return null
    return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()))
}

const toDateKeyUTC = (value: string | Date): string | null => {
    const parsed = toUTCDateOnly(value)
    if (!parsed) return null
    const year = parsed.getUTCFullYear()
    const month = String(parsed.getUTCMonth() + 1).padStart(2, "0")
    const day = String(parsed.getUTCDate()).padStart(2, "0")
    return `${year}-${month}-${day}`
}

const getServilexExtraConfig = (value: unknown): ServilexExtraConfig => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    return value as ServilexExtraConfig
}

type PoolGeneratedSlot = {
    name: string
    startTime: string
    endTime: string
    duration: number
}

type PoolCatalogSchedule = {
    id: string
    horarioCodigo: string
    scheduleDescription?: string | null
    horaInicio?: string | null
    horaFin?: string | null
    duracionHoras?: number | null
}

const buildPoolGeneratedSlots = (startHour: number, endHour: number): PoolGeneratedSlot[] => {
    const slots: PoolGeneratedSlot[] = []
    for (let h = startHour; h < endHour; h++) {
        const startTime = `${String(h).padStart(2, "0")}:00`
        const endTime = `${String(h + 1).padStart(2, "0")}:00`
        slots.push({
            name: `${startTime} - ${endTime}`,
            startTime,
            endTime,
            duration: h + 1 - h,
        })
    }
    return slots
}

const buildPoolSlotNameFromSchedule = (schedule: PoolCatalogSchedule): string => {
    const horaInicio = typeof schedule.horaInicio === "string" ? schedule.horaInicio.trim() : ""
    const horaFin = typeof schedule.horaFin === "string" ? schedule.horaFin.trim() : ""
    if (horaInicio && horaFin) {
        return `${horaInicio} - ${horaFin}`
    }

    if (schedule.scheduleDescription && schedule.scheduleDescription.trim()) {
        return schedule.scheduleDescription.trim()
    }

    return `Horario ${schedule.horarioCodigo}`
}

const normalizeTicketTypeForForm = (ticket: TicketType): Partial<TicketType> => ({
    ...ticket,
    servilexIndicator: ticket.servilexIndicator || "AC",
    servilexSucursalCode: ticket.servilexSucursalCode || "01",
    servilexServiceCode: ticket.servilexServiceCode || "",
    servilexDisciplineCode: ticket.servilexDisciplineCode || "",
    servilexScheduleCode: ticket.servilexScheduleCode || "",
    servilexPoolCode: ticket.servilexPoolCode || "",
    servilexExtraConfig: getServilexExtraConfig(ticket.servilexExtraConfig),
    servilexServiceId: ticket.servilexServiceId || null,
    servilexBindingId: ticket.servilexBindingId || null,
})

export function TicketTypeManager({
    eventId,
    initialTicketTypes,
    eventCategory,
    eventStartDate,
    eventEndDate,
    eventSucursalCode,
    eventAcademiaWeeklyFrequency,
}: TicketTypeManagerProps) {
    const isAcademia = eventCategory === "ACADEMIA"
    // Planes de horario creados en /admin/horarios (además de los del código).
    useMembershipScheduleCatalog()
    const suggestedAcademiaClasses =
        isAcademia && eventAcademiaWeeklyFrequency && eventAcademiaWeeklyFrequency > 0
            ? eventAcademiaWeeklyFrequency * 4 // default a 4 semanas
            : null
    const eventSucursal =
        getAbioEventSucursalByCode(eventSucursalCode) ||
        getAbioEventSucursalByCode(DEFAULT_ABIO_EVENT_SUCURSAL_CODE)!
    const eventSucursalLabel = `${eventSucursal.code} - ${eventSucursal.name}`
    const [ticketTypes, setTicketTypes] = useState<TicketType[]>(initialTicketTypes)
    const [isAdding, setIsAdding] = useState(false)
    const [editingId, setEditingId] = useState<string | null>(null)
    const [entryMode, setEntryMode] = useState<"standard" | "shift">("standard")
    const [loading, setLoading] = useState(false)

    const [selectedValidDays, setSelectedValidDays] = useState<string[]>([])
    const [shiftEntries, setShiftEntries] = useState<ShiftEntry[]>([])
    const [dateShiftSelections, setDateShiftSelections] = useState<Record<string, string[]>>({})
    const [requireShiftSelection, setRequireShiftSelection] = useState(true)
    const [fullDayPackageDays, setFullDayPackageDays] = useState(4)

    const [formData, setFormData] = useState<Partial<TicketType>>(() =>
        buildEmptyFormData(eventSucursal.code)
    )
    const [capacityInput, setCapacityInput] = useState("100")
    const [dateCapacityInputs, setDateCapacityInputs] = useState<Record<string, string>>({})
    const [bulkDateCapacity, setBulkDateCapacity] = useState("100")
    const usesDailyCapacity = eventCategory === "PISCINA_LIBRE"
    const usesEventDateCapacity =
        eventCategory === "EVENTO" && entryMode === "shift" && formData.capacityByDate === true

    const [showPoolGenerator, setShowPoolGenerator] = useState(false)
    const [poolStartHour, setPoolStartHour] = useState(6)
    const [poolEndHour, setPoolEndHour] = useState(20)
    const [poolPrice, setPoolPrice] = useState("")
    const [poolCapacity, setPoolCapacity] = useState("30")
    const [poolGenerating, setPoolGenerating] = useState(false)
    const [poolProgress, setPoolProgress] = useState({ current: 0, total: 0 })
    const [poolCatalogSchedules, setPoolCatalogSchedules] = useState<PoolCatalogSchedule[]>([])
    const [poolCatalogSchedulesLoading, setPoolCatalogSchedulesLoading] = useState(false)
    const [poolServices, setPoolServices] = useState<
        { id: string; servicioCodigo: string; servicioDescripcion: string }[]
    >([])
    const [poolServicesLoading, setPoolServicesLoading] = useState(false)
    const [dateToggleLoading, setDateToggleLoading] = useState<Record<string, boolean>>({})
    const [catalogRefreshKey, setCatalogRefreshKey] = useState(0)
    const [showInactive, setShowInactive] = useState(false)

    // Servicios ABIO (activos) de la sucursal del evento, para el dropdown del
    // generador de horarios de piscina libre.
    useEffect(() => {
        if (!showPoolGenerator || !eventSucursal.code) {
            setPoolServices([])
            return
        }
        let ignore = false
        setPoolServicesLoading(true)
        void fetch(
            `/api/admin/abio-catalog/services?sucursal=${encodeURIComponent(eventSucursal.code)}`,
            { cache: "no-store" }
        )
            .then((res) => res.json())
            .then((payload) => {
                if (!ignore) setPoolServices(Array.isArray(payload.data) ? payload.data : [])
            })
            .catch((error) => console.error("Error loading ABIO services (pool)", error))
            .finally(() => {
                if (!ignore) setPoolServicesLoading(false)
            })
        return () => {
            ignore = true
        }
    }, [showPoolGenerator, eventSucursal.code, catalogRefreshKey])

    const inactiveCount = ticketTypes.filter((t) => t.isActive === false).length
    const currentShiftOptions = useMemo(() => serializeShifts(shiftEntries), [shiftEntries])
    const configuredShiftCount = currentShiftOptions.length
    const scheduleMode = requireShiftSelection ? "per_shift" : "full_day"

    useEffect(() => {
        setFormData((prev) => {
            if (prev.servilexSucursalCode === eventSucursal.code) return prev
            return {
                ...prev,
                servilexSucursalCode: eventSucursal.code,
                servilexBindingId: null,
            }
        })
    }, [eventSucursal.code])

    useEffect(() => {
        if (entryMode !== "shift" || !requireShiftSelection) {
            return
        }

        setDateShiftSelections((prev) => {
            const next: Record<string, string[]> = {}
            for (const date of selectedValidDays) {
                const hasExisting = Object.prototype.hasOwnProperty.call(prev, date)
                const selectedForDate = hasExisting ? prev[date] : currentShiftOptions
                next[date] = selectedForDate.filter((shift) => currentShiftOptions.includes(shift))
            }
            return next
        })
    }, [currentShiftOptions, entryMode, requireShiftSelection, selectedValidDays])

    useEffect(() => {
        if (!usesEventDateCapacity) return
        setDateCapacityInputs((prev) => {
            const next: Record<string, string> = {}
            for (const date of selectedValidDays) {
                next[date] = prev[date] ?? bulkDateCapacity
            }
            return next
        })
    }, [bulkDateCapacity, selectedValidDays, usesEventDateCapacity])

    const isShiftTicketType = (ticket: TicketType) => {
        const schedule = parseTicketScheduleConfig(ticket.validDays)
        return schedule.dates.length > 0 || schedule.shifts.length > 0
    }

    const getScheduleModeForTicket = (ticket: TicketType) => {
        const schedule = parseTicketScheduleConfig(ticket.validDays)
        if (schedule.dates.length === 0 && schedule.shifts.length === 0) return "standard" as const
        if (schedule.shifts.length === 0) return "full_day" as const
        if (schedule.requireShiftSelection) return "per_shift" as const
        return "full_day" as const
    }

    const visibleTicketTypes = useMemo(
        () => showInactive ? ticketTypes : ticketTypes.filter((t) => t.isActive !== false),
        [ticketTypes, showInactive]
    )
    const standardTicketTypes = useMemo(
        () => visibleTicketTypes.filter((ticket) => getScheduleModeForTicket(ticket) === "standard"),
        [visibleTicketTypes]
    )
    const perShiftTicketTypes = useMemo(
        () => visibleTicketTypes.filter((ticket) => getScheduleModeForTicket(ticket) === "per_shift"),
        [visibleTicketTypes]
    )
    const fullDayTicketTypes = useMemo(
        () => visibleTicketTypes.filter((ticket) => getScheduleModeForTicket(ticket) === "full_day"),
        [visibleTicketTypes]
    )

    const dateOptions = useMemo(() => {
        if (!eventStartDate || !eventEndDate) return []
        const start = toUTCDateOnly(eventStartDate)
        const end = toUTCDateOnly(eventEndDate)
        if (!start || !end) return []

        const options: string[] = []
        const current = new Date(start)
        while (current <= end) {
            const year = current.getUTCFullYear()
            const month = String(current.getUTCMonth() + 1).padStart(2, "0")
            const day = String(current.getUTCDate()).padStart(2, "0")
            options.push(`${year}-${month}-${day}`)
            current.setUTCDate(current.getUTCDate() + 1)
        }
        return options
    }, [eventStartDate, eventEndDate])

    useEffect(() => {
        const currentPoolIndicator = (formData.servilexIndicator || "PN").toUpperCase()
        const shouldLoadSchedules =
            showPoolGenerator &&
            usesDailyCapacity &&
            Boolean(formData.servilexEnabled) &&
            (currentPoolIndicator === "PN" || currentPoolIndicator === "PA") &&
            Boolean(String(formData.servilexDisciplineCode || "").trim())

        if (!shouldLoadSchedules) {
            setPoolCatalogSchedules([])
            setPoolCatalogSchedulesLoading(false)
            return
        }

        const query = new URLSearchParams({
            disciplina: String(formData.servilexDisciplineCode || "").trim(),
        })

        let ignore = false
        setPoolCatalogSchedulesLoading(true)
        void fetch(`/api/admin/abio-catalog/schedules?${query.toString()}`, {
            cache: "no-store",
        })
            .then(async (response) => {
                const payload = await response.json().catch(() => ({}))
                if (!response.ok) {
                    throw new Error(payload.error || "No se pudieron cargar los horarios ABIO")
                }
                if (ignore) return
                const allSchedules: PoolCatalogSchedule[] = Array.isArray(payload.data)
                    ? payload.data.map((schedule: Record<string, unknown>) => ({
                          id: String(schedule.id || schedule.horarioCodigo || ""),
                          horarioCodigo: String(schedule.horarioCodigo || ""),
                          scheduleDescription:
                              typeof schedule.diaDescripcion === "string"
                                  ? schedule.diaDescripcion
                                  : null,
                          horaInicio:
                              typeof schedule.horaInicio === "string" ? schedule.horaInicio : null,
                          horaFin: typeof schedule.horaFin === "string" ? schedule.horaFin : null,
                          duracionHoras:
                              schedule.duracionHoras !== null &&
                              schedule.duracionHoras !== undefined &&
                              Number.isFinite(Number(schedule.duracionHoras))
                                  ? Number(schedule.duracionHoras)
                                  : null,
                      }))
                    : []
                // Deduplicate by time slot for piscina libre (keep first code per time window)
                const seen = new Set<string>()
                const deduped = allSchedules.filter((s) => {
                    const key = `${s.horaInicio || ""}-${s.horaFin || ""}`
                    if (!key || key === "-" || seen.has(key)) return false
                    seen.add(key)
                    return true
                })
                setPoolCatalogSchedules(deduped)
            })
            .catch((error) => {
                console.error("Error loading pool ABIO schedules", error)
                if (!ignore) {
                    setPoolCatalogSchedules([])
                }
            })
            .finally(() => {
                if (!ignore) {
                    setPoolCatalogSchedulesLoading(false)
                }
            })

        return () => {
            ignore = true
        }
        }, [
        showPoolGenerator,
        usesDailyCapacity,
        formData.servilexEnabled,
        formData.servilexIndicator,
        formData.servilexDisciplineCode,
        catalogRefreshKey,
    ])

    const currentPoolIndicatorForGenerator = (formData.servilexIndicator || "PN").toUpperCase()
    const poolCatalogMode =
        usesDailyCapacity &&
        Boolean(formData.servilexEnabled) &&
        (currentPoolIndicatorForGenerator === "PN" || currentPoolIndicatorForGenerator === "PA")
    const existingTicketNames = useMemo(
        () => new Set(ticketTypes.map((ticket) => ticket.name.trim())),
        [ticketTypes]
    )
    const existingScheduleCodes = useMemo(
        () => new Set(ticketTypes.map((ticket) => ticket.servilexScheduleCode).filter(Boolean)),
        [ticketTypes]
    )
    const poolSchedulesToCreate = useMemo(
        () =>
            poolCatalogSchedules.filter((schedule) => {
                const scheduleName = buildPoolSlotNameFromSchedule(schedule)
                return (
                    !existingScheduleCodes.has(schedule.horarioCodigo) &&
                    !existingTicketNames.has(scheduleName)
                )
            }),
        [poolCatalogSchedules, existingScheduleCodes, existingTicketNames]
    )

    const poolSlotsPreview = useMemo(() => {
        if (poolCatalogMode) {
            return {
                mode: "catalog" as const,
                rows: poolCatalogSchedules.map((schedule) => ({
                    id: schedule.id,
                    label: `${buildPoolSlotNameFromSchedule(schedule)} · Codigo ${schedule.horarioCodigo}`,
                })),
                newCount: poolSchedulesToCreate.length,
                skipCount: poolCatalogSchedules.length - poolSchedulesToCreate.length,
            }
        }

        if (poolStartHour >= poolEndHour) return null
        const slots: string[] = []
        for (let h = poolStartHour; h < poolEndHour; h++) {
            slots.push(`${String(h).padStart(2, "0")}:00 - ${String(h + 1).padStart(2, "0")}:00`)
        }
        const newSlots = slots.filter((slot) => !existingTicketNames.has(slot))
        return {
            mode: "manual" as const,
            slots,
            newCount: newSlots.length,
            skipCount: slots.length - newSlots.length,
        }
    }, [
        poolCatalogMode,
        poolCatalogSchedules,
        poolSchedulesToCreate,
        poolStartHour,
        poolEndHour,
        existingTicketNames,
    ])

    const updateShiftEntry = (index: number, field: keyof ShiftEntry, value: string) => {
        setShiftEntries((prev) =>
            prev.map((entry, i) => (i === index ? { ...entry, [field]: value } : entry))
        )
    }

    const removeShiftEntry = (index: number) => {
        setShiftEntries((prev) => prev.filter((_, i) => i !== index))
    }

    const setAllShiftsForDate = (date: string, shifts: string[]) => {
        setDateShiftSelections((prev) => ({
            ...prev,
            [date]: shifts,
        }))
    }

    const toggleShiftForDate = (date: string, shift: string) => {
        setDateShiftSelections((prev) => {
            const current = prev[date] ?? currentShiftOptions
            const selected = current.includes(shift)
            return {
                ...prev,
                [date]: selected
                    ? current.filter((item) => item !== shift)
                    : [...current, shift],
            }
        })
    }

    const applyShiftPreset = (shifts: ShiftEntry[]) => {
        const nextShiftEntries = shifts.map((shift) => ({ ...shift }))
        const nextShiftOptions = serializeShifts(nextShiftEntries)
        setRequireShiftSelection(true)
        setShiftEntries(nextShiftEntries)
        setDateShiftSelections(
            Object.fromEntries(
                selectedValidDays.map((date) => [date, nextShiftOptions])
            )
        )
    }

    const resetForm = () => {
        setFormData(buildEmptyFormData(eventSucursal.code))
        setCapacityInput("100")
        setDateCapacityInputs({})
        setBulkDateCapacity("100")
        setSelectedValidDays([])
        setShiftEntries([])
        setDateShiftSelections({})
        setRequireShiftSelection(true)
        setFullDayPackageDays(4)
        setEntryMode("standard")
        setIsAdding(false)
        setEditingId(null)
    }

    const startStandardTicket = () => {
        setEntryMode("standard")
        const empty = buildEmptyFormData(eventSucursal.code)
        // Para ACADEMIA, una "entrada simple" siempre es un paquete de N clases.
        // Pre-poblamos con la sugerencia (frecuencia * 4 semanas) si esta seteada.
        const academiaDefaults =
            isAcademia
                ? {
                    isPackage: true,
                    packageDaysCount: suggestedAcademiaClasses ?? 0,
                }
                : {}
        setFormData({ ...empty, ...academiaDefaults })
        setCapacityInput("100")
        setDateCapacityInputs({})
        setBulkDateCapacity("100")
        setSelectedValidDays([])
        setShiftEntries([])
        setDateShiftSelections({})
        setRequireShiftSelection(true)
        setFullDayPackageDays(4)
        setIsAdding(true)
    }

    const startPerShiftTicket = () => {
        setEntryMode("shift")
        setFormData({
            ...buildEmptyFormData(eventSucursal.code),
            capacityByDate: eventCategory === "EVENTO",
            isPackage: false,
            packageDaysCount: 0,
        })
        setCapacityInput("100")
        setDateCapacityInputs({})
        setBulkDateCapacity("100")
        setSelectedValidDays([])
        setShiftEntries([])
        setDateShiftSelections({})
        setRequireShiftSelection(true)
        setFullDayPackageDays(4)
        setIsAdding(true)
    }

    const startFullDayTicket = () => {
        setEntryMode("shift")
        setFormData({
            ...buildEmptyFormData(eventSucursal.code),
            capacityByDate: eventCategory === "EVENTO",
            isPackage: false,
            packageDaysCount: 1,
        })
        setCapacityInput("100")
        setDateCapacityInputs(Object.fromEntries(dateOptions.map((date) => [date, "100"])))
        setBulkDateCapacity("100")
        setSelectedValidDays([...dateOptions])
        setShiftEntries([])
        setDateShiftSelections({})
        setRequireShiftSelection(false)
        setFullDayPackageDays(4)
        setIsAdding(true)
    }

    // Bolsa de piscina libre ("10 visitas"): paquete que se compra una vez y cuyas
    // visitas se reservan luego desde "Mi cuenta". Modo "standard" ⇒ validDays queda
    // vacío (no tiene cupo por-fecha propio); consume el cupo de los horarios sueltos.
    // Boleta ABIO PN por el total (cantidad = N visitas), horas nominales.
    const startPoolBagTicket = () => {
        setEntryMode("standard")
        setFormData({
            ...buildEmptyFormData(eventSucursal.code),
            name: "Bolsa 10 visitas",
            price: 150,
            capacity: 0,
            isPackage: true,
            packageDaysCount: 10,
            servilexEnabled: true,
            servilexIndicator: "PN",
            servilexSucursalCode: eventSucursal.code,
            servilexExtraConfig: { cantidad: 10 },
        })
        setCapacityInput("0")
        setDateCapacityInputs({})
        setSelectedValidDays([])
        setShiftEntries([])
        setDateShiftSelections({})
        setRequireShiftSelection(false)
        setFullDayPackageDays(10)
        setIsAdding(true)
    }

    const handleSave = async () => {
        if (!formData.name || formData.price === undefined) return

        const capacityValue = capacityInput.trim()
        const capacityNumber = capacityValue === "" ? 0 : Number(capacityValue)
        if (Number.isNaN(capacityNumber) || capacityNumber < 0) {
            alert("Capacidad invalida")
            return
        }

        const shifts = currentShiftOptions
        const selectedDays = Array.from(new Set(selectedValidDays)).sort((a, b) => a.localeCompare(b))
        const shouldUseSpecificDays = entryMode === "shift"

        if (shouldUseSpecificDays && selectedDays.length === 0) {
            alert("Selecciona al menos un dia valido")
            return
        }

        if (shouldUseSpecificDays && requireShiftSelection && shifts.length === 0) {
            alert("Agrega al menos un turno para esta entrada")
            return
        }

        if (isAcademia && entryMode === "standard") {
            const classes = Number(formData.packageDaysCount || 0)
            if (!classes || classes < 1) {
                alert("Debes indicar la cantidad de clases del paquete")
                return
            }
        }

        if (
            formData.isPackage &&
            formData.packageDaysCount &&
            shouldUseSpecificDays &&
            selectedDays.length > 0 &&
            formData.packageDaysCount > selectedDays.length
        ) {
            alert("El paquete no puede tener mas dias que los dias validos seleccionados")
            return
        }

        const servilexIndicator = (formData.servilexIndicator || "AC").toUpperCase()
        const extraConfig = getServilexExtraConfig(formData.servilexExtraConfig)

        if (formData.servilexEnabled) {
            if (!eventSucursal.code) {
                alert("Completa la sede del evento")
                return
            }
            if (!formData.servilexServiceId && !formData.servilexServiceCode) {
                alert("Selecciona o escribe un codigo de servicio Servilex")
                return
            }

            if (servilexIndicator === "AC") {
                const requiredServilexFields = [
                    formData.servilexDisciplineCode,
                    hasMembershipAbioScheduleMapping(extraConfig) ? "POR_HORARIO" : formData.servilexScheduleCode,
                    formData.servilexPoolCode,
                ]
                if (requiredServilexFields.some((value) => !String(value || "").trim())) {
                    alert("Completa los codigos de disciplina, horario y piscina para AC")
                    return
                }
            }

            if (servilexIndicator === "PN" || servilexIndicator === "PA") {
                if (!formData.servilexPoolCode || !String(formData.servilexPoolCode).trim()) {
                    alert("Completa el codigo de piscina para PN/PA")
                    return
                }
                if (!extraConfig.horaInicio || !extraConfig.horaFin || !Number(extraConfig.duracion)) {
                    alert("Completa hora inicio, hora fin y duracion para PN/PA")
                    return
                }
            }

            if (servilexIndicator === "OS") {
                const descuentoValue = extraConfig.descuento === undefined ? 0 : Number(extraConfig.descuento)
                if (!Number.isFinite(descuentoValue) || descuentoValue < 0) {
                    alert("El descuento Servilex debe ser un numero mayor o igual a 0")
                    return
                }
            }

            if (
                extraConfig.cantidad !== undefined &&
                (!Number.isFinite(Number(extraConfig.cantidad)) || Number(extraConfig.cantidad) <= 0)
            ) {
                alert("La cantidad Servilex debe ser mayor a 0")
                return
            }
        }

        const shiftSlots =
            shouldUseSpecificDays && requireShiftSelection && shifts.length > 0
                ? selectedDays.map((date) => ({
                    date,
                    shifts: shifts.filter((shift) =>
                        (dateShiftSelections[date] ?? shifts).includes(shift)
                    ),
                }))
                : undefined

        if (shiftSlots?.some((slot) => slot.shifts.length === 0)) {
            alert("Cada dia seleccionado debe tener al menos un turno habilitado")
            return
        }

        const validDaysPayload = shouldUseSpecificDays
            ? buildTicketValidDaysPayload({
                dates: selectedDays,
                shifts,
                slots: shiftSlots,
                requireShiftSelection: requireShiftSelection && shifts.length > 0,
            })
            : []

        const dateCapacities = usesEventDateCapacity
            ? selectedDays.map((date) => {
                  const raw = (dateCapacityInputs[date] ?? "").trim()
                  const value = raw === "" ? NaN : Number(raw)
                  return { date, capacity: value, isEnabled: true }
              })
            : undefined

        if (
            dateCapacities?.some(
                (row) => !Number.isInteger(row.capacity) || row.capacity < 0
            )
        ) {
            alert("Completa un cupo entero mayor o igual a 0 para cada día")
            return
        }

        setLoading(true)
        try {
            const url = "/api/ticket-types"
            const method = editingId ? "PUT" : "POST"
            const servilexFormData = {
                ...formData,
                servilexSucursalCode: eventSucursal.code,
                capacityByDate: usesEventDateCapacity,
                dateCapacities,
            }
            const storedCapacity = usesEventDateCapacity ? 0 : capacityNumber
            const body = editingId
                ? { ...servilexFormData, id: editingId, capacity: storedCapacity, validDays: validDaysPayload }
                : { ...servilexFormData, eventId, capacity: storedCapacity, validDays: validDaysPayload }

            const response = await fetch(url, {
                method,
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            })

            const payload = await response.json().catch(() => ({}))
            if (!response.ok || payload.success === false) {
                throw new Error(payload.error || "Error al guardar")
            }

            const { data } = payload

            if (editingId) {
                setTicketTypes(ticketTypes.map(t => t.id === editingId ? data : t))
            } else {
                setTicketTypes([...ticketTypes, data])
            }

            resetForm()
        } catch (error) {
            console.error(error)
            alert((error as Error).message || "Error al guardar tipo de entrada")
        } finally {
            setLoading(false)
        }
    }

    const handleDelete = async (id: string) => {
        const ticket = ticketTypes.find((t) => t.id === id)
        const hasSales = ticket && (ticket.sold ?? 0) > 0
        const message = hasSales
            ? `"${ticket.name}" tiene ${ticket.sold} ventas. Se desactivara (no se puede eliminar con ventas). Continuar?`
            : `Eliminar "${ticket?.name || "entrada"}" permanentemente?`
        if (!confirm(message)) return

        try {
            const response = await fetch(`/api/ticket-types?id=${id}`, {
                method: "DELETE",
            })

            if (!response.ok) throw new Error("Error al eliminar")

            const data = await response.json()
            if (data.message?.includes("desactivado")) {
                setTicketTypes(ticketTypes.map(t => t.id === id ? { ...t, isActive: false } : t))
            } else {
                setTicketTypes(ticketTypes.filter(t => t.id !== id))
            }
        } catch (error) {
            console.error(error)
            alert("Error al eliminar")
        }
    }

    const handleToggleActive = async (id: string, currentStatus: boolean) => {
        try {
            const response = await fetch("/api/ticket-types", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id, isActive: !currentStatus }),
            })

            if (!response.ok) throw new Error("Error al actualizar")

            setTicketTypes(ticketTypes.map(t =>
                t.id === id ? { ...t, isActive: !currentStatus } : t
            ))
        } catch (error) {
            console.error(error)
            alert("Error al cambiar estado")
        }
    }

    const handleToggleDateAvailability = async (
        ticketId: string,
        date: string,
        nextEnabled: boolean
    ) => {
        const loadingKey = `${ticketId}:${date}`
        setDateToggleLoading((prev) => ({ ...prev, [loadingKey]: true }))

        try {
            const response = await fetch("/api/ticket-types", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: ticketId,
                    dateInventoryDate: date,
                    dateInventoryEnabled: nextEnabled,
                }),
            })

            if (!response.ok) throw new Error("Error al actualizar disponibilidad")

            const { data } = await response.json()
            const normalizedDateKey = toDateKeyUTC(data?.date || date) || date

            setTicketTypes((prev) =>
                prev.map((ticket) => {
                    if (ticket.id !== ticketId) return ticket

                    const currentInventories = ticket.dateInventories ?? []
                    const existingIndex = currentInventories.findIndex(
                        (inventory) => toDateKeyUTC(inventory.date) === normalizedDateKey
                    )

                    const nextInventory = {
                        id: data?.id,
                        date: data?.date || date,
                        capacity: Number(data?.capacity ?? ticket.capacity),
                        sold: Number(data?.sold ?? 0),
                        isEnabled: Boolean(data?.isEnabled),
                    }

                    if (existingIndex === -1) {
                        return {
                            ...ticket,
                            dateInventories: [...currentInventories, nextInventory],
                        }
                    }

                    return {
                        ...ticket,
                        dateInventories: currentInventories.map((inventory, index) =>
                            index === existingIndex ? nextInventory : inventory
                        ),
                    }
                })
            )
        } catch (error) {
            console.error(error)
            alert("No se pudo actualizar la fecha para este horario")
        } finally {
            setDateToggleLoading((prev) => {
                const next = { ...prev }
                delete next[loadingKey]
                return next
            })
        }
    }

    const handlePoolGenerate = async () => {
        const priceNumber = Number(poolPrice)
        if (!Number.isFinite(priceNumber) || priceNumber < 0) {
            alert("Precio invalido")
            return
        }

        const currentPoolExtraConfig = getServilexExtraConfig(formData.servilexExtraConfig)
        const currentPoolIndicator = (formData.servilexIndicator || "PN").toUpperCase()
        const useCatalogGeneration =
            Boolean(formData.servilexEnabled) &&
            usesDailyCapacity &&
            (currentPoolIndicator === "PN" || currentPoolIndicator === "PA")

        if (formData.servilexEnabled) {
            if (currentPoolIndicator !== "PN" && currentPoolIndicator !== "PA") {
                alert("Para el generador de piscina libre, el indicador ABIO debe ser PN o PA")
                return
            }
            if (!eventSucursal.code) {
                alert("Completa la sede del evento para generar horarios integrados")
                return
            }
            if (!formData.servilexServiceCode || !String(formData.servilexServiceCode).trim()) {
                alert("Completa el codigo de servicio ABIO para generar horarios integrados")
                return
            }
            if (!formData.servilexPoolCode || !String(formData.servilexPoolCode).trim()) {
                alert("Completa el codigo de piscina para generar horarios integrados")
                return
            }
            if (
                currentPoolExtraConfig.cantidad !== undefined &&
                (!Number.isFinite(Number(currentPoolExtraConfig.cantidad)) || Number(currentPoolExtraConfig.cantidad) <= 0)
            ) {
                alert("La cantidad Servilex debe ser mayor a 0")
                return
            }
        }

        if (useCatalogGeneration) {
            if (!String(formData.servilexDisciplineCode || "").trim()) {
                alert("Selecciona la disciplina ABIO para generar horarios de piscina libre")
                return
            }
            if (poolCatalogSchedules.length === 0) {
                alert("No hay horarios ABIO activos para esta disciplina. Sincroniza catalogo o ajusta la disciplina.")
                return
            }
        } else {
            if (poolStartHour >= poolEndHour) {
                alert("La hora de inicio debe ser menor a la hora de fin")
                return
            }
            const capNumber = Number(poolCapacity)
            if (!Number.isFinite(capNumber) || capNumber < 0) {
                alert("Capacidad invalida")
                return
            }
        }

        const slots = useCatalogGeneration ? [] : buildPoolGeneratedSlots(poolStartHour, poolEndHour)
        const slotsToCreate = useCatalogGeneration
            ? poolSchedulesToCreate
            : slots.filter((slot) => !existingTicketNames.has(slot.name))

        if (slotsToCreate.length === 0) {
            alert(useCatalogGeneration ? "Todos los horarios ABIO de piscina libre ya existen como entradas" : "Todos los horarios ya existen")
            return
        }

        const skipped = useCatalogGeneration
            ? poolCatalogSchedules.length - poolSchedulesToCreate.length
            : slots.length - slotsToCreate.length
        const msg = skipped > 0
            ? useCatalogGeneration
                ? `Se crearan ${slotsToCreate.length} horarios desde el catalogo ABIO (${skipped} ya existen y se omitiran). Continuar?`
                : `Se crearan ${slotsToCreate.length} horarios (${skipped} ya existen y se omitiran). Continuar?`
            : useCatalogGeneration
                ? `Se crearan ${slotsToCreate.length} horarios desde el catalogo ABIO. Continuar?`
                : `Se crearan ${slotsToCreate.length} horarios de 1 hora. Continuar?`
        if (!confirm(msg)) return

        const maxSort = ticketTypes.reduce((max, t) => Math.max(max, t.sortOrder ?? 0), 0)

        setPoolGenerating(true)
        setPoolProgress({ current: 0, total: slotsToCreate.length })
        const created: TicketType[] = []
        const errors: string[] = []

        for (let i = 0; i < slotsToCreate.length; i++) {
            const slot = slotsToCreate[i]
            setPoolProgress({ current: i + 1, total: slotsToCreate.length })

            try {
                const extraConfig = getServilexExtraConfig(formData.servilexExtraConfig)
                const catalogSchedule = useCatalogGeneration ? (slot as PoolCatalogSchedule) : null
                const manualSlot = useCatalogGeneration ? null : (slot as PoolGeneratedSlot)
                const ticketName = catalogSchedule
                    ? buildPoolSlotNameFromSchedule(catalogSchedule)
                    : manualSlot?.name || ""
                const response = await fetch("/api/ticket-types", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        eventId,
                        name: ticketName,
                        price: priceNumber,
                        capacity: Number(poolCapacity),
                        sortOrder: maxSort + i + 1,
                        isActive: true,
                        validDays: [],
                        servilexEnabled: Boolean(formData.servilexEnabled),
                        servilexIndicator: currentPoolIndicator,
                        servilexBindingId: null,
                        servilexSucursalCode: eventSucursal.code,
                        servilexServiceCode: formData.servilexServiceCode,
                        servilexDisciplineCode: formData.servilexDisciplineCode,
                        servilexScheduleCode: catalogSchedule?.horarioCodigo || formData.servilexScheduleCode,
                        servilexPoolCode: formData.servilexPoolCode,
                        servilexExtraConfig: formData.servilexEnabled
                            ? {
                                ...extraConfig,
                                cantidad: Number(extraConfig.cantidad) > 0 ? Number(extraConfig.cantidad) : 1,
                                horaInicio: catalogSchedule?.horaInicio || manualSlot?.startTime || "",
                                horaFin: catalogSchedule?.horaFin || manualSlot?.endTime || "",
                                duracion:
                                    catalogSchedule?.duracionHoras && Number.isFinite(catalogSchedule.duracionHoras)
                                        ? catalogSchedule.duracionHoras
                                        : manualSlot?.duration || 1,
                            }
                            : {},
                    }),
                })
                if (!response.ok) throw new Error(`HTTP ${response.status}`)
                const { data } = await response.json()
                created.push(data)
            } catch (err) {
                const label = useCatalogGeneration
                    ? buildPoolSlotNameFromSchedule(slot as PoolCatalogSchedule)
                    : (slot as PoolGeneratedSlot).name
                errors.push(`${label}: ${err instanceof Error ? err.message : "Error"}`)
            }
        }

        if (created.length > 0) {
            setTicketTypes(prev => [...prev, ...created])
        }

        setPoolGenerating(false)

        if (errors.length === 0) {
            alert(`${created.length} horarios creados exitosamente`)
            setShowPoolGenerator(false)
        } else {
            alert(`Se crearon ${created.length} horarios. ${errors.length} fallaron:\n${errors.join("\n")}`)
        }
    }

    const currentServilexIndicator = (formData.servilexIndicator || "AC").toUpperCase()
    const currentServilexExtraConfig = getServilexExtraConfig(formData.servilexExtraConfig)

    const updateServilexExtraConfig = (
        field: keyof ServilexExtraConfig,
        value: string
    ) => {
        setFormData((prev) => ({
            ...prev,
            servilexExtraConfig: {
                ...getServilexExtraConfig(prev.servilexExtraConfig),
                [field]: value,
            },
        }))
    }

    const applyServilexPatch = (
        patch: Partial<{
            servilexSucursalCode: string
            servilexServiceCode: string
            servilexDisciplineCode: string
            servilexScheduleCode: string
            servilexPoolCode: string
            servilexBindingId: string | null
            capacity: number
            servilexExtraConfig: Record<string, unknown>
        }>
    ) => {
        setFormData((prev) => ({
            ...prev,
            ...patch,
            servilexSucursalCode: eventSucursal.code,
            servilexServiceId: null,
        }))
        if (patch.capacity !== undefined) {
            setCapacityInput(String(patch.capacity))
        }
    }

    return (
        <Card>
            <CardHeader className="space-y-3">
                <div className="flex items-center justify-between">
                    <CardTitle>Entradas</CardTitle>
                    {inactiveCount > 0 && (
                        <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="text-xs text-gray-500"
                            onClick={() => setShowInactive(!showInactive)}
                        >
                            {showInactive
                                ? "Ocultar inactivos"
                                : `Mostrar ${inactiveCount} inactivo${inactiveCount > 1 ? "s" : ""}`}
                        </Button>
                    )}
                </div>
                {!isAdding && !editingId && !showPoolGenerator && (
                    <div className="flex flex-wrap gap-2">
                        <Button
                            type="button"
                            size="sm"
                            onClick={startStandardTicket}
                        >
                            <Plus className="h-4 w-4 mr-2" />
                            Entrada simple
                        </Button>
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={startPerShiftTicket}
                        >
                            <Plus className="h-4 w-4 mr-2" />
                            Entrada individual por turno
                        </Button>
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={startFullDayTicket}
                        >
                            <Plus className="h-4 w-4 mr-2" />
                            Full day / paquete de dias
                        </Button>
                        {usesDailyCapacity && (
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                                setFormData((prev) => ({
                                    ...buildEmptyFormData(eventSucursal.code),
                                    servilexEnabled: true,
                                    servilexIndicator:
                                        prev.servilexIndicator === "PA" || prev.servilexIndicator === "PN"
                                            ? prev.servilexIndicator
                                            : "PN",
                                    servilexSucursalCode: eventSucursal.code,
                                    servilexServiceCode: prev.servilexServiceCode || "",
                                    servilexPoolCode: prev.servilexPoolCode || "",
                                    servilexExtraConfig: {
                                        cantidad: getServilexExtraConfig(prev.servilexExtraConfig).cantidad || 1,
                                    },
                                }))
                                setShowPoolGenerator(true)
                            }}
                        >
                            <Plus className="h-4 w-4 mr-2" />
                            Generar Horarios
                        </Button>
                        )}
                        {usesDailyCapacity && (
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={startPoolBagTicket}
                        >
                            <Plus className="h-4 w-4 mr-2" />
                            Bolsa de visitas
                        </Button>
                        )}
                    </div>
                )}
            </CardHeader>
            <CardContent className="space-y-4">
                {showPoolGenerator && (
                    <div className="bg-blue-50 p-4 rounded-lg space-y-4 border border-blue-200">
                        <h4 className="font-medium text-sm">Generar Horarios de Piscina Libre</h4>
                        <p className="text-xs text-gray-600">
                            {poolCatalogMode
                                ? "Genera un horario por cada horario ABIO sincronizado de la disciplina elegida. La capacidad sigue siendo local; aqui defines el precio y la capacidad comercial."
                                : "Define el rango de horas y se creara una entrada por cada hora. Luego puedes ajustar la capacidad de cada horario individualmente."}
                        </p>
                        {poolCatalogMode && (
                            <AbioCatalogControls
                                onCatalogChanged={() => setCatalogRefreshKey((prev) => prev + 1)}
                            />
                        )}
                        {poolCatalogMode ? (
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <div>
                                    <label className="text-xs font-medium text-gray-700">Precio (S/)</label>
                                    <Input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={poolPrice}
                                        onChange={e => setPoolPrice(e.target.value)}
                                        disabled={poolGenerating}
                                        placeholder="0.00"
                                        className="mt-1"
                                    />
                                </div>
                                <div className="rounded-md border border-dashed bg-white p-3 text-xs text-gray-600">
                                    {poolCatalogSchedulesLoading
                                        ? "Cargando horarios ABIO de piscina libre..."
                                        : poolCatalogSchedules.length > 0
                                            ? `Se detectaron ${poolCatalogSchedules.length} horarios ABIO activos para la disciplina seleccionada.`
                                            : "No hay horarios ABIO activos para la disciplina seleccionada. Debes sincronizar el catalogo antes de generar."}
                                </div>
                            </div>
                        ) : (
                            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                                <div>
                                    <label className="text-xs font-medium text-gray-700">Hora inicio</label>
                                    <select
                                        className="mt-1 w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm"
                                        value={poolStartHour}
                                        onChange={e => setPoolStartHour(Number(e.target.value))}
                                        disabled={poolGenerating}
                                    >
                                        {Array.from({ length: 24 }, (_, i) => (
                                            <option key={i} value={i}>
                                                {String(i).padStart(2, "0")}:00
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                <div>
                                    <label className="text-xs font-medium text-gray-700">Hora fin</label>
                                    <select
                                        className="mt-1 w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm"
                                        value={poolEndHour}
                                        onChange={e => setPoolEndHour(Number(e.target.value))}
                                        disabled={poolGenerating}
                                    >
                                        {Array.from({ length: 24 }, (_, i) => i + 1).filter(h => h > poolStartHour).map(h => (
                                            <option key={h} value={h}>
                                                {String(h).padStart(2, "0")}:00
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                <div>
                                    <label className="text-xs font-medium text-gray-700">Precio (S/)</label>
                                    <Input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={poolPrice}
                                        onChange={e => setPoolPrice(e.target.value)}
                                        disabled={poolGenerating}
                                        placeholder="0.00"
                                        className="mt-1"
                                    />
                                </div>
                                <div>
                                    <label className="text-xs font-medium text-gray-700">Capacidad por dia</label>
                                    <Input
                                        type="number"
                                        min="0"
                                        value={poolCapacity}
                                        onChange={e => setPoolCapacity(e.target.value)}
                                        disabled={poolGenerating}
                                        placeholder="30"
                                        className="mt-1"
                                    />
                                </div>
                            </div>
                        )}

                        <div className="space-y-4 rounded-md border bg-white p-4">
                            <div className="flex items-center gap-2">
                                <input
                                    id="poolServilexEnabled"
                                    type="checkbox"
                                    checked={Boolean(formData.servilexEnabled)}
                                    onChange={(e) =>
                                        setFormData((prev) => ({
                                            ...prev,
                                            servilexEnabled: e.target.checked,
                                            servilexIndicator:
                                                prev.servilexIndicator === "PA" || prev.servilexIndicator === "PN"
                                                    ? prev.servilexIndicator
                                                    : "PN",
                                        }))
                                    }
                                    className="h-4 w-4 rounded border-gray-300"
                                    disabled={poolGenerating}
                                />
                                <label htmlFor="poolServilexEnabled" className="text-sm font-medium">
                                    Integrar automaticamente cada horario con Servilex / ABIO
                                </label>
                            </div>

                            {formData.servilexEnabled && (
                                <>
                                    <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
                                        <div className="space-y-2">
                                            <label className="text-xs font-medium">Indicador ABIO</label>
                                            <select
                                                value={(formData.servilexIndicator || "PN").toUpperCase()}
                                                onChange={(e) =>
                                                    setFormData((prev) => ({
                                                        ...prev,
                                                        servilexIndicator: e.target.value,
                                                    }))
                                                }
                                                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                                                disabled={poolGenerating}
                                            >
                                                <option value="PN">PN · Piscina no afiliado</option>
                                                <option value="PA">PA · Piscina afiliado</option>
                                            </select>
                                        </div>
                                        <div className="space-y-2">
                                            <label className="text-xs font-medium">Sucursal ABIO (del evento)</label>
                                            <div className="flex h-10 items-center rounded-md border border-input bg-gray-50 px-3 py-2 text-sm text-gray-700">
                                                {eventSucursalLabel}
                                            </div>
                                        </div>
                                        <div className="space-y-2">
                                            <label className="text-xs font-medium">Servicio ABIO</label>
                                            <select
                                                value={formData.servilexServiceCode || ""}
                                                onChange={(e) =>
                                                    setFormData((prev) => ({
                                                        ...prev,
                                                        servilexServiceCode: e.target.value,
                                                    }))
                                                }
                                                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                                                disabled={poolGenerating}
                                            >
                                                <option value="">
                                                    {poolServicesLoading
                                                        ? "Cargando servicios..."
                                                        : "Seleccionar servicio"}
                                                </option>
                                                {/* Conserva un codigo ya cargado aunque no este en la lista de activos */}
                                                {formData.servilexServiceCode &&
                                                    !poolServices.some(
                                                        (s) => s.servicioCodigo === formData.servilexServiceCode
                                                    ) && (
                                                        <option value={formData.servilexServiceCode}>
                                                            [{formData.servilexServiceCode}] (actual)
                                                        </option>
                                                    )}
                                                {poolServices.map((s) => (
                                                    <option key={s.id} value={s.servicioCodigo}>
                                                        [{s.servicioCodigo}] {s.servicioDescripcion}
                                                    </option>
                                                ))}
                                            </select>
                                        </div>
                                        <div className="space-y-2">
                                            <label className="text-xs font-medium">Codigo piscina</label>
                                            <Input
                                                value={formData.servilexPoolCode || ""}
                                                onChange={(e) =>
                                                    setFormData((prev) => ({
                                                        ...prev,
                                                        servilexPoolCode: e.target.value,
                                                    }))
                                                }
                                                placeholder="01"
                                                disabled={poolGenerating}
                                            />
                                        </div>
                                    </div>

                                    <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                                        <div className="space-y-2">
                                            <label className="text-xs font-medium">Codigo disciplina ABIO</label>
                                            <Input
                                                value={formData.servilexDisciplineCode || ""}
                                                onChange={(e) =>
                                                    setFormData((prev) => ({
                                                        ...prev,
                                                        servilexDisciplineCode: e.target.value,
                                                    }))
                                                }
                                                placeholder="00"
                                                disabled={poolGenerating}
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <label className="text-xs font-medium">Cantidad</label>
                                            <Input
                                                type="number"
                                                min={1}
                                                value={getServilexExtraConfig(formData.servilexExtraConfig).cantidad ?? 1}
                                                onChange={(e) => updateServilexExtraConfig("cantidad", e.target.value)}
                                                placeholder="1"
                                                disabled={poolGenerating}
                                            />
                                        </div>
                                        <div className="rounded-md border border-dashed bg-gray-50 p-3 text-xs text-gray-600 md:col-span-2">
                                            {poolCatalogMode ? (
                                                <>
                                                    Cada horario generado heredara el <span className="font-medium">servicio, disciplina y horario ABIO</span>.
                                                    La piscina y la capacidad seguiran siendo las que definas localmente.
                                                </>
                                            ) : (
                                                <>
                                                    Cada horario generado heredara esta configuracion ABIO y completara automaticamente
                                                    <span className="font-medium"> hora inicio, hora fin y duracion </span>
                                                    segun la franja creada.
                                                </>
                                            )}
                                        </div>
                                    </div>
                                </>
                            )}
                        </div>

                        {poolSlotsPreview && (
                            <div className="text-xs text-gray-600 space-y-1">
                                <p>
                                    <span className="font-medium">{poolSlotsPreview.newCount}</span> horarios por crear
                                    {poolSlotsPreview.skipCount > 0 && (
                                        <span className="text-amber-600"> ({poolSlotsPreview.skipCount} ya existen)</span>
                                    )}
                                </p>
                                {poolSlotsPreview.mode === "catalog" ? (
                                    <div className="grid gap-1 text-gray-500 sm:grid-cols-2">
                                        {poolSlotsPreview.rows.slice(0, 8).map((row) => (
                                            <div key={row.id}>{row.label}</div>
                                        ))}
                                        {poolSlotsPreview.rows.length > 8 && (
                                            <div className="text-gray-400">
                                                ... y {poolSlotsPreview.rows.length - 8} horario(s) mas
                                            </div>
                                        )}
                                    </div>
                                ) : (
                                    <p className="text-gray-400">
                                        {poolSlotsPreview.slots.join(", ")}
                                    </p>
                                )}
                            </div>
                        )}

                        {poolGenerating && (
                            <div className="text-sm text-blue-700 font-medium">
                                Creando horario {poolProgress.current} de {poolProgress.total}...
                            </div>
                        )}

                        <div className="flex justify-end gap-2">
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setShowPoolGenerator(false)}
                                disabled={poolGenerating}
                            >
                                Cancelar
                            </Button>
                            <Button
                                type="button"
                                size="sm"
                                onClick={handlePoolGenerate}
                                disabled={
                                    poolGenerating ||
                                    poolCatalogSchedulesLoading ||
                                    !poolSlotsPreview ||
                                    poolSlotsPreview.newCount === 0
                                }
                            >
                                {poolGenerating
                                    ? "Generando..."
                                    : poolCatalogMode
                                        ? `Generar ${poolSlotsPreview?.newCount ?? 0} horarios desde ABIO`
                                        : `Generar ${poolSlotsPreview?.newCount ?? 0} horarios`}
                            </Button>
                        </div>
                    </div>
                )}

                {(isAdding || editingId) && (
                    <div className="bg-gray-50 p-4 rounded-lg space-y-4 border">
                        <h4 className="font-medium text-sm">
                            {editingId
                                ? entryMode === "standard"
                                    ? "Editar entrada simple"
                                    : requireShiftSelection
                                        ? "Editar entrada individual por turno"
                                        : "Editar full day / paquete de dias"
                                : entryMode === "standard"
                                    ? "Nueva entrada simple"
                                    : requireShiftSelection
                                        ? "Nueva entrada individual por turno"
                                        : "Nuevo full day / paquete de dias"}
                        </h4>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div className="space-y-2">
                                <label className="text-xs font-medium">Nombre</label>
                                <Input
                                    value={formData.name}
                                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                                    placeholder={entryMode === "shift" ? "Ej: Full day - 3 días" : "Ej: General, VIP"}
                                />
                            </div>
                            <div className="space-y-2">
                                <label className="text-xs font-medium">Descripcion (opcional)</label>
                                <Input
                                    value={formData.description || ""}
                                    onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                                    placeholder="Detalle corto para el comprador"
                                />
                            </div>
                            <div className="space-y-2">
                                <label className="text-xs font-medium">Precio (S/)</label>
                                <Input
                                    type="number"
                                    value={formData.price}
                                    onChange={(e) => setFormData({ ...formData, price: Number(e.target.value) })}
                                />
                            </div>
                            {!usesEventDateCapacity && (
                                <div className="space-y-2">
                                    <label className="text-xs font-medium">
                                        {usesDailyCapacity ? "Capacidad por dia" : "Capacidad (manual)"}
                                    </label>
                                    <Input
                                        type="text"
                                        inputMode="numeric"
                                        pattern="[0-9]*"
                                        value={capacityInput}
                                        onChange={(e) => {
                                            const next = e.target.value.replace(/\D+/g, "")
                                            setCapacityInput(next)
                                            setFormData({ ...formData, capacity: next === "" ? 0 : Number(next) })
                                        }}
                                    />
                                </div>
                            )}
                            {isAcademia && entryMode === "standard" ? (
                                <div className="space-y-2">
                                    <label className="text-xs font-medium">
                                        Cantidad de clases del paquete
                                    </label>
                                    <Input
                                        type="number"
                                        min={1}
                                        placeholder={suggestedAcademiaClasses ? String(suggestedAcademiaClasses) : "Ej: 12"}
                                        value={formData.packageDaysCount || ""}
                                        onChange={(e) => {
                                            const n = Number(e.target.value)
                                            setFormData({
                                                ...formData,
                                                isPackage: n > 0,
                                                packageDaysCount: n > 0 ? n : 0,
                                            })
                                        }}
                                    />
                                    <p className="text-[11px] text-gray-500">
                                        {suggestedAcademiaClasses
                                            ? `Sugerido: ${suggestedAcademiaClasses} clases (${eventAcademiaWeeklyFrequency}/sem x 4 semanas)`
                                            : "Definir cuantas clases entrega esta entrada (ej: 12 para 3/sem x 4 semanas)"}
                                    </p>
                                </div>
                            ) : (
                                <div className="space-y-2 flex items-center gap-2 pt-6">
                                    <input
                                        type="checkbox"
                                        id="isPackage"
                                        checked={formData.isPackage}
                                        onChange={(e) => setFormData({ ...formData, isPackage: e.target.checked })}
                                        className="h-4 w-4 rounded border-gray-300"
                                    />
                                    <label htmlFor="isPackage" className="text-sm">
                                        {scheduleMode === "full_day" ? "Paquete de varios dias" : "Paquete de selecciones dia + turno"}
                                    </label>

                                    {formData.isPackage && (
                                        <Input
                                            type="number"
                                            placeholder="N° días"
                                            className="w-20 h-8"
                                            value={formData.packageDaysCount || ""}
                                            min={1}
                                            onChange={(e) => setFormData({ ...formData, packageDaysCount: Number(e.target.value) })}
                                        />
                                    )}
                                </div>
                            )}
                        </div>
                        {eventCategory === "EVENTO" && entryMode === "shift" && (
                            <label className="flex items-start gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900">
                                <input
                                    type="checkbox"
                                    className="mt-0.5 h-4 w-4"
                                    checked={Boolean(formData.capacityByDate)}
                                    onChange={(e) =>
                                        setFormData((prev) => ({
                                            ...prev,
                                            capacityByDate: e.target.checked,
                                        }))
                                    }
                                />
                                <span>
                                    <span className="block font-medium">Usar cupos por día</span>
                                    <span className="block text-xs text-blue-700">
                                        Todos los turnos de esta entrada comparten el cupo configurado para cada fecha.
                                    </span>
                                </span>
                            </label>
                        )}
                        {formData.isPackage && (
                            <div className="text-xs text-gray-600">
                                {isAcademia && entryMode === "standard"
                                    ? `Este ticket otorga ${formData.packageDaysCount || 0} clase(s) en total.`
                                    : scheduleMode === "full_day"
                                        ? `Este ticket permitira registrar hasta ${formData.packageDaysCount || 0} dia(s) distintos del calendario que definas.`
                                        : `Este ticket permitira registrar hasta ${formData.packageDaysCount || 0} seleccion(es) de dia + turno.`}
                            </div>
                        )}

                        {usesDailyCapacity && (
                            <div className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-700">
                                Para piscina libre, cada tipo de entrada representa un horario. La capacidad se aplica por cada dia del rango del evento y el comprador elegira la fecha en checkout.
                            </div>
                        )}

                        {/* Presentación tipo "plan" (BRONCE/PLATA/ORO) + cupo mensual de membresía */}
                        <details className="rounded-lg border bg-white p-3">
                            <summary className="cursor-pointer text-sm font-semibold text-gray-700">
                                Plan / Membresía (opcional)
                            </summary>
                            <p className="mt-1 text-[11px] text-gray-500">
                                Estos campos se usan cuando el evento tiene el layout de &quot;Planes&quot;. El cupo mensual
                                activa el reinicio de clases cada mes (use-it-or-lose-it).
                            </p>
                            <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div className="space-y-2">
                                    <label className="text-xs font-medium">Cupo de clases por mes (membresía)</label>
                                    <Input
                                        type="number"
                                        min={1}
                                        placeholder="Ej: 20 (vacío = sin cupo mensual)"
                                        value={formData.monthlyClassLimit ?? ""}
                                        onChange={(e) => {
                                            const n = Number(e.target.value)
                                            setFormData({ ...formData, monthlyClassLimit: n > 0 ? n : null })
                                        }}
                                    />
                                    <p className="text-[11px] text-gray-500">
                                        Si se define, la asistencia se reinicia cada mes y no se acumula.
                                    </p>
                                </div>
                                <div className="space-y-2">
                                    <label className="text-xs font-medium">Duración de membresía</label>
                                    <select
                                        className="w-full h-10 rounded-md border border-input bg-background px-3 text-sm"
                                        value={formData.membershipDurationMonths ?? ""}
                                        onChange={(e) => {
                                            const n = Number(e.target.value)
                                            setFormData({
                                                ...formData,
                                                membershipDurationMonths: n > 0 ? n : null,
                                            })
                                        }}
                                    >
                                        <option value="">Sin duración fija (ligada al evento)</option>
                                        <option value="2">Verano (2 meses)</option>
                                        <option value="6">Semestral (6 meses)</option>
                                        <option value="12">Anual (12 meses)</option>
                                    </select>
                                    <p className="text-[11px] text-gray-500">
                                        {isSummerMembership(formData.membershipScheduleKey)
                                            ? "Verano: enero y febrero son meses válidos. Configura el inicio fijo del evento al 1 de enero y la duración en 2 meses."
                                            : "Con duración fija, el comprador elige su fecha de inicio en el checkout y la vigencia se desacopla del rango del evento (blackout enero/febrero)."}
                                    </p>
                                </div>
                                <div className="md:col-span-2 space-y-2">
                                    <label className="flex items-start gap-2 text-xs font-medium">
                                        <input
                                            type="checkbox"
                                            className="mt-0.5"
                                            checked={Boolean(formData.allowMultipleDailyScans)}
                                            onChange={(e) =>
                                                setFormData({ ...formData, allowMultipleDailyScans: e.target.checked })
                                            }
                                        />
                                        <span>
                                            Permitir varios ingresos por día (doble asistencia)
                                            <span className="block text-[11px] font-normal text-gray-500">
                                                No se bloquea el reingreso del mismo día y cada ingreso cuenta como
                                                1 clase del cupo mensual. Solo aplica a membresías (con cupo mensual).
                                                En planes con horario semanal (BRONCE/PLATA) el tope es 2 ingresos/día;
                                                sin horario (ORO) no hay tope en el escáner QR.
                                            </span>
                                        </span>
                                    </label>
                                </div>
                                {getMembershipScheduleKeysForSucursal(eventSucursal.code).length > 0 && (
                                    <div className="md:col-span-2 space-y-2">
                                        <label className="text-xs font-medium">Horario semanal de membresía (natación)</label>
                                        <select
                                            className="w-full h-10 rounded-md border border-input bg-background px-3 text-sm"
                                            value={formData.membershipScheduleKey ?? ""}
                                            onChange={(e) =>
                                                setFormData({
                                                    ...formData,
                                                    membershipScheduleKey: e.target.value || null,
                                                })
                                            }
                                        >
                                            <option value="">Sin horario semanal</option>
                                            {getMembershipScheduleKeysForSucursal(eventSucursal.code).map((key) => (
                                                <option key={key} value={key}>
                                                    {getMembershipScheduleProfile(eventSucursal.code, key)?.label ?? key}
                                                </option>
                                            ))}
                                        </select>
                                        <p className="text-[11px] text-gray-500">
                                            Elige el plan. En el checkout el comprador elige su categoría (adulto o niño),
                                            la frecuencia y la hora según la sede ({eventSucursal.code}); el escáner valida
                                            día + hora. BRONCE elige frecuencia; PLATA es de lunes a viernes y solo elige hora;
                                            BRONCE (Mar y Jue) es 2 veces por semana (martes y jueves) y solo elige hora.
                                        </p>
                                    </div>
                                )}
                                <div className="space-y-2">
                                    <label className="text-xs font-medium">Precio regular (tachado)</label>
                                    <Input
                                        type="number"
                                        min={0}
                                        placeholder="Ej: 2400 (vacío = sin precio tachado)"
                                        value={formData.originalPrice ?? ""}
                                        onChange={(e) => {
                                            const n = Number(e.target.value)
                                            setFormData({ ...formData, originalPrice: n > 0 ? n : null })
                                        }}
                                    />
                                </div>
                                <div className="space-y-2">
                                    <label className="text-xs font-medium">Etiqueta destacada</label>
                                    <Input
                                        value={formData.highlightLabel || ""}
                                        onChange={(e) => setFormData({ ...formData, highlightLabel: e.target.value })}
                                        placeholder="Ej: MÁS POPULAR"
                                    />
                                </div>
                                <div className="space-y-2">
                                    <label className="text-xs font-medium">Color del plan</label>
                                    <select
                                        className="w-full rounded-md border px-3 py-2 text-sm"
                                        value={formData.accentColor || ""}
                                        onChange={(e) => setFormData({ ...formData, accentColor: e.target.value })}
                                    >
                                        <option value="">Por defecto (azul FDNDA)</option>
                                        <option value="bronze">Bronce</option>
                                        <option value="silver">Plata</option>
                                        <option value="gold">Oro</option>
                                    </select>
                                </div>
                                <div className="flex items-center gap-2 pt-1">
                                    <input
                                        type="checkbox"
                                        id="isFeatured"
                                        checked={Boolean(formData.isFeatured)}
                                        onChange={(e) => setFormData({ ...formData, isFeatured: e.target.checked })}
                                        className="h-4 w-4 rounded border-gray-300"
                                    />
                                    <label htmlFor="isFeatured" className="text-sm">
                                        Destacar este plan (resaltado + etiqueta)
                                    </label>
                                </div>
                            </div>

                            <div className="mt-4 space-y-2">
                                <div className="flex items-center justify-between">
                                    <label className="text-xs font-medium">Beneficios (lista con ✓)</label>
                                    <button
                                        type="button"
                                        className="text-xs font-semibold text-fdnda-secondary hover:underline"
                                        onClick={() =>
                                            setFormData({
                                                ...formData,
                                                benefits: [...(formData.benefits ?? []), { text: "" }],
                                            })
                                        }
                                    >
                                        + Agregar beneficio
                                    </button>
                                </div>
                                {(formData.benefits ?? []).map((benefit, index) => (
                                    <div key={index} className="flex items-center gap-2">
                                        <Input
                                            value={benefit.text}
                                            placeholder="Ej: Hasta 20 clases mensuales"
                                            onChange={(e) => {
                                                const next = [...(formData.benefits ?? [])]
                                                next[index] = { ...next[index], text: e.target.value }
                                                setFormData({ ...formData, benefits: next })
                                            }}
                                        />
                                        <label className="flex items-center gap-1 whitespace-nowrap text-[11px] text-gray-600">
                                            <input
                                                type="checkbox"
                                                checked={benefit.footnote === true}
                                                onChange={(e) => {
                                                    const next = [...(formData.benefits ?? [])]
                                                    next[index] = { ...next[index], footnote: e.target.checked }
                                                    setFormData({ ...formData, benefits: next })
                                                }}
                                                className="h-3.5 w-3.5"
                                            />
                                            (*)
                                        </label>
                                        <button
                                            type="button"
                                            className="text-xs text-red-500 hover:underline"
                                            onClick={() => {
                                                const next = (formData.benefits ?? []).filter((_, i) => i !== index)
                                                setFormData({ ...formData, benefits: next.length > 0 ? next : null })
                                            }}
                                        >
                                            Quitar
                                        </button>
                                    </div>
                                ))}
                            </div>
                        </details>

                        <div className="rounded-lg border bg-white p-3 space-y-3">
                            <div className="flex items-center gap-2">
                                <input
                                    type="checkbox"
                                    id="servilexEnabled"
                                    checked={Boolean(formData.servilexEnabled)}
                                    onChange={(e) => setFormData({
                                        ...formData,
                                        servilexEnabled: e.target.checked,
                                        servilexIndicator: e.target.checked
                                            ? (formData.servilexIndicator || "AC")
                                            : "",
                                    })}
                                    className="h-4 w-4 rounded border-gray-300"
                                />
                                <label htmlFor="servilexEnabled" className="text-sm font-medium">
                                    Requiere integracion Servilex / ABIO
                                </label>
                            </div>
                            {formData.servilexEnabled && (
                                <div className="space-y-4">
                                    <AbioCatalogControls
                                        onCatalogChanged={() => setCatalogRefreshKey((prev) => prev + 1)}
                                    />

                                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                        <div className="space-y-2">
                                            <label className="text-xs font-medium">Indicador ABIO</label>
                                            <select
                                                value={currentServilexIndicator}
                                                onChange={(e) =>
                                                    setFormData((prev) => ({
                                                        ...prev,
                                                        servilexIndicator: e.target.value,
                                                        servilexServiceId: null,
                                                        servilexBindingId: null,
                                                    }))
                                                }
                                                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                                            >
                                                <option value="AC">AC · Academia</option>
                                                <option value="OS">OS · Otros servicios</option>
                                                <option value="PN">PN · Piscina no afiliado</option>
                                                <option value="PA">PA · Piscina afiliado</option>
                                            </select>
                                        </div>
                                        <div className="space-y-2">
                                            <label className="text-xs font-medium">Sucursal ABIO (del evento)</label>
                                            <div className="flex h-10 items-center rounded-md border border-input bg-gray-50 px-3 py-2 text-sm text-gray-700">
                                                {eventSucursalLabel}
                                            </div>
                                        </div>
                                        <div className="space-y-2">
                                            <label className="text-xs font-medium">Codigo servicio ABIO</label>
                                            <Input
                                                value={formData.servilexServiceCode || ""}
                                                onChange={(e) =>
                                                    setFormData((prev) => ({
                                                        ...prev,
                                                        servilexServiceCode: e.target.value,
                                                        servilexServiceId: null,
                                                        servilexBindingId: null,
                                                    }))
                                                }
                                                placeholder="082"
                                            />
                                        </div>
                                    </div>

                                    <AbioBindingSelector
                                        key={catalogRefreshKey}
                                        indicator={currentServilexIndicator}
                                        sucursalCode={eventSucursal.code}
                                        serviceCode={formData.servilexServiceCode || ""}
                                        disciplineCode={formData.servilexDisciplineCode || ""}
                                        scheduleCode={formData.servilexScheduleCode || ""}
                                        poolCode={formData.servilexPoolCode || ""}
                                        bindingId={formData.servilexBindingId || null}
                                        onPatch={applyServilexPatch}
                                    />

                                    <details className="rounded-md border border-dashed bg-gray-50 p-3 text-xs text-gray-600">
                                        <summary className="cursor-pointer font-medium text-gray-700">
                                            Fallback legado: catálogo local/manual
                                        </summary>
                                        <div className="mt-3 space-y-3">
                                            <ServilexServiceCombobox
                                                value={formData.servilexServiceId || null}
                                                onChange={(service) => {
                                                    if (service) {
                                                        setFormData({
                                                            ...formData,
                                                            servilexServiceId: service.id,
                                                            servilexIndicator: service.indicador,
                                                            servilexServiceCode: service.codigo,
                                                            servilexBindingId: null,
                                                        })
                                                    } else {
                                                        setFormData({
                                                            ...formData,
                                                            servilexServiceId: null,
                                                        })
                                                    }
                                                }}
                                                legacyIndicator={formData.servilexIndicator}
                                                legacyServiceCode={formData.servilexServiceCode}
                                            />
                                            <p>
                                                Usa este bloque solo si todavía no sincronizaste catálogo ABIO o necesitas rescatar una entrada antigua.
                                            </p>
                                        </div>
                                    </details>

                                    {currentServilexIndicator === "AC" && (
                                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Codigo disciplina</label>
                                                <Input
                                                    value={formData.servilexDisciplineCode || ""}
                                                    onChange={(e) =>
                                                        setFormData({
                                                            ...formData,
                                                            servilexDisciplineCode: e.target.value,
                                                            servilexBindingId: null,
                                                        })
                                                    }
                                                    placeholder="00"
                                                />
                                            </div>
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Codigo horario</label>
                                                <Input
                                                    disabled={hasMembershipAbioScheduleMapping(currentServilexExtraConfig)}
                                                    value={formData.servilexScheduleCode || ""}
                                                    onChange={(e) =>
                                                        setFormData({
                                                            ...formData,
                                                            servilexScheduleCode: e.target.value,
                                                            servilexBindingId: null,
                                                        })
                                                    }
                                                    placeholder={hasMembershipAbioScheduleMapping(currentServilexExtraConfig) ? "Automático según el horario elegido" : "000001"}
                                                />
                                                {hasMembershipAbioScheduleMapping(currentServilexExtraConfig) && (
                                                    <p className="text-[11px] text-gray-500">Cada alumno se factura con el código ABIO de su propio horario.</p>
                                                )}
                                            </div>
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Codigo piscina</label>
                                                <Input
                                                    value={formData.servilexPoolCode || ""}
                                                    onChange={(e) =>
                                                        setFormData({
                                                            ...formData,
                                                            servilexPoolCode: e.target.value,
                                                            servilexBindingId: null,
                                                        })
                                                    }
                                                    placeholder="01"
                                                />
                                            </div>
                                        </div>
                                    )}

                                    {currentServilexIndicator === "OS" && (
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Cantidad</label>
                                                <Input
                                                    type="number"
                                                    min={1}
                                                    value={currentServilexExtraConfig.cantidad ?? ""}
                                                    onChange={(e) => updateServilexExtraConfig("cantidad", e.target.value)}
                                                    placeholder="1"
                                                />
                                            </div>
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Descuento</label>
                                                <Input
                                                    type="number"
                                                    min={0}
                                                    step="0.01"
                                                    value={currentServilexExtraConfig.descuento ?? ""}
                                                    onChange={(e) => updateServilexExtraConfig("descuento", e.target.value)}
                                                    placeholder="0"
                                                />
                                            </div>
                                        </div>
                                    )}

                                    {(currentServilexIndicator === "PN" || currentServilexIndicator === "PA") && (
                                        <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Codigo piscina</label>
                                                <Input
                                                    value={formData.servilexPoolCode || ""}
                                                    onChange={(e) =>
                                                        setFormData({
                                                            ...formData,
                                                            servilexPoolCode: e.target.value,
                                                            servilexBindingId: null,
                                                        })
                                                    }
                                                    placeholder="01"
                                                />
                                            </div>
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Cantidad</label>
                                                <Input
                                                    type="number"
                                                    min={1}
                                                    value={currentServilexExtraConfig.cantidad ?? ""}
                                                    onChange={(e) => updateServilexExtraConfig("cantidad", e.target.value)}
                                                    placeholder="1"
                                                />
                                            </div>
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Hora inicio</label>
                                                <Input
                                                    type="time"
                                                    value={currentServilexExtraConfig.horaInicio || ""}
                                                    onChange={(e) => updateServilexExtraConfig("horaInicio", e.target.value)}
                                                />
                                            </div>
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Hora fin</label>
                                                <Input
                                                    type="time"
                                                    value={currentServilexExtraConfig.horaFin || ""}
                                                    onChange={(e) => updateServilexExtraConfig("horaFin", e.target.value)}
                                                />
                                            </div>
                                            <div className="space-y-2">
                                                <label className="text-xs font-medium">Duracion</label>
                                                <Input
                                                    type="number"
                                                    min={1}
                                                    step="0.01"
                                                    value={currentServilexExtraConfig.duracion ?? ""}
                                                    onChange={(e) => updateServilexExtraConfig("duracion", e.target.value)}
                                                    placeholder="1"
                                                />
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        {entryMode === "shift" && (
                        <>
                            {/* Plantilla rapida */}
                            {!requireShiftSelection && (
                            <div className="rounded-lg border border-blue-200 bg-blue-50 p-4">
                                <div className="text-sm font-semibold text-blue-800 mb-2">
                                    Plantilla rapida
                                </div>
                                <div className="flex flex-wrap items-end gap-3">
                                    <div className="space-y-1">
                                        <label className="text-xs text-blue-700">Full Day por</label>
                                        <Input
                                            type="number"
                                            min={1}
                                            value={fullDayPackageDays}
                                            onChange={(e) => setFullDayPackageDays(Math.max(1, Number(e.target.value) || 1))}
                                            className="h-9 w-20 bg-white"
                                        />
                                    </div>
                                    <span className="text-sm text-blue-700 pb-2">días</span>
                                    <Button
                                        type="button"
                                        size="sm"
                                        onClick={() => {
                                            setFormData((prev) => ({
                                                ...prev,
                                                name: `Full day - ${fullDayPackageDays} días`,
                                                isPackage: true,
                                                packageDaysCount: fullDayPackageDays,
                                            }))
                                            setSelectedValidDays([...dateOptions])
                                            setRequireShiftSelection(false)
                                            if (shiftEntries.length === 0) {
                                                setShiftEntries([
                                                    { name: "Mañana", startTime: "09:00", endTime: "12:00" },
                                                    { name: "Tarde", startTime: "14:00", endTime: "18:00" },
                                                ])
                                            }
                                        }}
                                    >
                                        Aplicar plantilla
                                    </Button>
                                </div>
                            </div>
                            )}

                            {/* Dias validos */}
                            <div className="rounded-lg border bg-white p-3 space-y-3">
                                <div className="flex items-center justify-between">
                                    <div className="text-xs font-semibold text-gray-700">Días válidos</div>
                                    {dateOptions.length > 0 && (
                                        <div className="flex gap-2">
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="sm"
                                                className="h-7 text-xs"
                                                onClick={() => setSelectedValidDays([...dateOptions])}
                                            >
                                                Seleccionar todos
                                            </Button>
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="sm"
                                                className="h-7 text-xs"
                                                onClick={() => setSelectedValidDays([])}
                                            >
                                                Ninguno
                                            </Button>
                                        </div>
                                    )}
                                </div>
                                {dateOptions.length > 0 ? (
                                    <>
                                        <div className="flex flex-wrap gap-2 max-h-48 overflow-y-auto">
                                            {dateOptions.map((date) => {
                                                const selected = selectedValidDays.includes(date)
                                                return (
                                                    <Button
                                                        key={date}
                                                        type="button"
                                                        size="sm"
                                                        variant={selected ? "default" : "outline"}
                                                        onClick={() =>
                                                            setSelectedValidDays((prev) =>
                                                                selected
                                                                    ? prev.filter((item) => item !== date)
                                                                    : [...prev, date]
                                                            )
                                                        }
                                                    >
                                                        {formatDate(date, { dateStyle: "medium" })}
                                                    </Button>
                                                )
                                            })}
                                        </div>
                                        <div className="text-xs text-gray-500">
                                            {selectedValidDays.length} de {dateOptions.length} días seleccionados
                                        </div>
                                        {usesEventDateCapacity && selectedValidDays.length > 0 && (
                                            <div className="space-y-3 rounded-md border border-blue-200 bg-blue-50/60 p-3">
                                                <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
                                                    <div>
                                                        <div className="text-xs font-semibold text-blue-900">Cupos por día</div>
                                                        <div className="text-[11px] text-blue-700">
                                                            0 significa ilimitado. El cupo es compartido por todos los turnos.
                                                        </div>
                                                    </div>
                                                    <div className="flex items-end gap-2">
                                                        <div>
                                                            <label className="text-[11px] text-blue-700">Aplicar a todos</label>
                                                            <Input
                                                                type="text"
                                                                inputMode="numeric"
                                                                pattern="[0-9]*"
                                                                className="h-8 w-24 bg-white"
                                                                value={bulkDateCapacity}
                                                                onChange={(e) => setBulkDateCapacity(e.target.value.replace(/\D+/g, ""))}
                                                            />
                                                        </div>
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            variant="outline"
                                                            className="h-8 bg-white"
                                                            onClick={() =>
                                                                setDateCapacityInputs(
                                                                    Object.fromEntries(selectedValidDays.map((date) => [date, bulkDateCapacity]))
                                                                )
                                                            }
                                                        >
                                                            Aplicar
                                                        </Button>
                                                    </div>
                                                </div>
                                                <div className="max-h-64 space-y-2 overflow-y-auto">
                                                    {Array.from(new Set(selectedValidDays))
                                                        .sort((a, b) => a.localeCompare(b))
                                                        .map((date) => (
                                                            <div key={`capacity-${date}`} className="flex items-center justify-between gap-3 rounded-md border bg-white px-3 py-2">
                                                                <span className="text-xs font-medium text-gray-700">
                                                                    {formatDate(date, { dateStyle: "medium" })}
                                                                </span>
                                                                <Input
                                                                    type="text"
                                                                    inputMode="numeric"
                                                                    pattern="[0-9]*"
                                                                    className="h-8 w-24"
                                                                    value={dateCapacityInputs[date] ?? ""}
                                                                    onChange={(e) => {
                                                                        const value = e.target.value.replace(/\D+/g, "")
                                                                        setDateCapacityInputs((prev) => ({ ...prev, [date]: value }))
                                                                    }}
                                                                    aria-label={`Cupo para ${date}`}
                                                                />
                                                            </div>
                                                        ))}
                                                </div>
                                            </div>
                                        )}
                                    </>
                                ) : (
                                    <div className="text-xs text-gray-500">
                                        Define fecha inicio/fin del evento para habilitar esta seleccion.
                                    </div>
                                )}
                            </div>

                            {/* Turnos */}
                            <div className="rounded-lg border bg-white p-3 space-y-3">
                                <div className="text-xs font-semibold text-gray-700">Turnos</div>

                                <div className="space-y-2">
                                    <div className="text-xs font-semibold text-gray-700">Modalidad de venta</div>
                                    <div className="grid gap-2 md:grid-cols-2">
                                        <button
                                            type="button"
                                            className={`rounded-lg border px-3 py-2 text-left text-sm transition ${
                                                scheduleMode === "per_shift"
                                                    ? "border-blue-500 bg-blue-50 text-blue-900"
                                                    : "border-gray-200 bg-gray-50 text-gray-700"
                                            }`}
                                            onClick={() => setRequireShiftSelection(true)}
                                        >
                                            <div className="font-medium">Entrada individual por turno</div>
                                            <div className="text-xs text-gray-500">
                                                El comprador elige un dia y un turno especifico por cada entrada.
                                            </div>
                                        </button>
                                        <button
                                            type="button"
                                            className={`rounded-lg border px-3 py-2 text-left text-sm transition ${
                                                scheduleMode === "full_day"
                                                    ? "border-emerald-500 bg-emerald-50 text-emerald-900"
                                                    : "border-gray-200 bg-gray-50 text-gray-700"
                                            }`}
                                            onClick={() => setRequireShiftSelection(false)}
                                        >
                                            <div className="font-medium">Dia completo / paquete de dias</div>
                                            <div className="text-xs text-gray-500">
                                                El comprador elige dias. Cada dia incluye todos los turnos configurados.
                                            </div>
                                        </button>
                                    </div>
                                </div>

                                {scheduleMode === "per_shift" && (
                                    <div className="rounded-md border border-blue-100 bg-blue-50 px-3 py-3">
                                        <div className="mb-2 text-xs font-semibold text-blue-900">
                                            Atajo para eventos por turno
                                        </div>
                                        <div className="mb-3 text-[11px] text-blue-700">
                                            Define los turnos una vez y luego marca abajo en que dias aplica cada uno.
                                        </div>
                                        <div className="flex flex-wrap gap-2">
                                            {EVENT_SHIFT_PRESETS.map((preset) => (
                                                <Button
                                                    key={preset.label}
                                                    type="button"
                                                    variant="outline"
                                                    size="sm"
                                                    className="h-8 bg-white text-xs"
                                                    onClick={() => applyShiftPreset(preset.shifts)}
                                                >
                                                    {preset.label}
                                                </Button>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                <div className="space-y-2">
                                    {shiftEntries.map((entry, index) => (
                                        <div key={index} className="flex items-center gap-2">
                                            <Input
                                                value={entry.name}
                                                onChange={(e) => updateShiftEntry(index, "name", e.target.value)}
                                                placeholder="Nombre del turno"
                                                className="h-9 flex-1"
                                            />
                                            <Input
                                                type="time"
                                                value={entry.startTime}
                                                onChange={(e) => updateShiftEntry(index, "startTime", e.target.value)}
                                                className="h-9 w-28"
                                            />
                                            <span className="text-xs text-gray-400">-</span>
                                            <Input
                                                type="time"
                                                value={entry.endTime}
                                                onChange={(e) => updateShiftEntry(index, "endTime", e.target.value)}
                                                className="h-9 w-28"
                                            />
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="icon"
                                                className="h-9 w-9 shrink-0"
                                                onClick={() => removeShiftEntry(index)}
                                            >
                                                <Trash2 className="h-4 w-4 text-red-400" />
                                            </Button>
                                        </div>
                                    ))}
                                </div>

                                <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => setShiftEntries((prev) => [...prev, { name: "", startTime: "", endTime: "" }])}
                                >
                                    <Plus className="h-4 w-4 mr-1" />
                                    Agregar turno
                                </Button>

                                {scheduleMode === "per_shift" && selectedValidDays.length > 0 && (
                                    <div className="rounded-md border border-dashed border-gray-300 bg-gray-50 p-3 space-y-3">
                                        <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                                            <div>
                                                <div className="text-xs font-semibold text-gray-700">3. Turnos por dia</div>
                                                <div className="text-[11px] text-gray-500">
                                                    Marca en que turnos se puede vender esta misma entrada para cada dia.
                                                </div>
                                            </div>
                                            <div className="text-[11px] text-gray-500">
                                                {selectedValidDays.length} dia(s), {currentShiftOptions.length} turno(s)
                                            </div>
                                        </div>
                                        {currentShiftOptions.length === 0 ? (
                                            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                                                Escribe el nombre del turno o usa un atajo para habilitar la seleccion por dia.
                                            </div>
                                        ) : (
                                            <div className="space-y-2 max-h-64 overflow-y-auto">
                                                {Array.from(new Set(selectedValidDays))
                                                .sort((a, b) => a.localeCompare(b))
                                                .map((date) => {
                                                    const selectedForDate = dateShiftSelections[date] ?? currentShiftOptions
                                                    return (
                                                        <div key={date} className="rounded-md border bg-white p-2">
                                                            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                                                                <div className="text-xs font-medium text-gray-700">
                                                                    {formatDate(date, { dateStyle: "medium" })}
                                                                </div>
                                                                <div className="flex gap-1">
                                                                    <Button
                                                                        type="button"
                                                                        variant="ghost"
                                                                        size="sm"
                                                                        className="h-7 px-2 text-[11px]"
                                                                        onClick={() => setAllShiftsForDate(date, currentShiftOptions)}
                                                                    >
                                                                        Todos
                                                                    </Button>
                                                                    <Button
                                                                        type="button"
                                                                        variant="ghost"
                                                                        size="sm"
                                                                        className="h-7 px-2 text-[11px]"
                                                                        onClick={() => setAllShiftsForDate(date, [])}
                                                                    >
                                                                        Ninguno
                                                                    </Button>
                                                                </div>
                                                            </div>
                                                            <div className="mt-2 flex flex-wrap gap-2">
                                                                {currentShiftOptions.map((shift) => {
                                                                    const selected = selectedForDate.includes(shift)
                                                                    return (
                                                                        <Button
                                                                            key={`${date}-${shift}`}
                                                                            type="button"
                                                                            size="sm"
                                                                            variant={selected ? "default" : "outline"}
                                                                            className="h-8 text-xs"
                                                                            onClick={() => toggleShiftForDate(date, shift)}
                                                                        >
                                                                            {shift}
                                                                        </Button>
                                                                    )
                                                                })}
                                                            </div>
                                                        </div>
                                                    )
                                                })}
                                            </div>
                                        )}
                                    </div>
                                )}

                                {shiftEntries.length > 0 && (
                                    <div className={`text-xs ${scheduleMode === "full_day" ? "text-blue-700" : "text-gray-600"}`}>
                                        {scheduleMode === "full_day"
                                            ? `Modo dia completo: con un solo QR del dia, el ticket sera valido para los ${configuredShiftCount} turno(s) configurados.`
                                            : "Modo por turno: cada entrada requerira seleccionar un turno especifico en checkout."}
                                    </div>
                                )}
                                {selectedValidDays.length > 0 && shiftEntries.length > 0 && formData.isPackage && (
                                    <div className="text-xs text-gray-600">
                                        {scheduleMode === "full_day"
                                            ? `Cobertura esperada: ${formData.packageDaysCount || 0} dia(s) x ${configuredShiftCount} turno(s) configurados por dia.`
                                            : `Cobertura esperada: ${formData.packageDaysCount || 0} seleccion(es) de dia + turno.`}
                                    </div>
                                )}
                            </div>
                        </>
                        )}

                        <div className="flex justify-end gap-2">
                            <Button type="button" variant="ghost" size="sm" onClick={resetForm}>
                                Cancelar
                            </Button>
                            <Button type="button" size="sm" onClick={handleSave} loading={loading}>
                                <Save className="h-4 w-4 mr-2" />
                                Guardar
                            </Button>
                        </div>
                    </div>
                )}

                {[
                    {
                        title: "Entradas simples",
                        description: "Entradas sin calendario ni turnos en checkout.",
                        items: standardTicketTypes,
                        empty: "No hay entradas simples registradas",
                    },
                    {
                        title: "Entradas individuales por turno",
                        description: "El comprador elige un dia especifico y un turno concreto por cada entrada.",
                        items: perShiftTicketTypes,
                        empty: "No hay entradas por turno registradas",
                    },
                    {
                        title: "Full day y paquetes de dias",
                        description: "El comprador elige dias del calendario. Cada dia incluye todos los turnos configurados.",
                        items: fullDayTicketTypes,
                        empty: "No hay full day o paquetes de dias registrados",
                    },
                ].map((section) => (
                    <div key={section.title} className="space-y-2">
                        <div className="space-y-1">
                            <h4 className="text-sm font-semibold text-gray-700">{section.title}</h4>
                            <p className="text-xs text-gray-500">{section.description}</p>
                        </div>
                        {section.items.map((ticket) => {
                            const schedule = parseTicketScheduleConfig(ticket.validDays)
                            const inventoryByDate = new Map(
                                (ticket.dateInventories ?? [])
                                    .map((inventory) => {
                                        const dateKey = toDateKeyUTC(inventory.date)
                                        return dateKey ? [dateKey, inventory] : null
                                    })
                                    .filter(Boolean) as Array<[string, NonNullable<TicketType["dateInventories"]>[number]]>
                            )

                            return (
                                <div
                                    key={ticket.id}
                                    className={`rounded-lg border p-3 ${ticket.isActive === false ? "bg-gray-100 opacity-70" : "bg-white"}`}
                                >
                                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                                        <div className="min-w-0 flex-1">
                                            <div className="font-medium flex flex-wrap items-center gap-2">
                                                <span className="break-words">{ticket.name}</span>
                                                {ticket.isPackage && (
                                                    <Badge variant="secondary" className="text-xs">
                                                        Paquete {ticket.packageDaysCount} dias
                                                    </Badge>
                                                )}
                                                {schedule.dates.length > 0 && (
                                                    <Badge variant="secondary" className="text-xs">
                                                        {schedule.dates.length} dias habilitados
                                                    </Badge>
                                                )}
                                                {schedule.shifts.length > 0 && (
                                                    <Badge variant="secondary" className="text-xs">
                                                        {schedule.shifts.length} turnos por dia
                                                    </Badge>
                                                )}
                                                {schedule.shifts.length > 0 && schedule.requireShiftSelection && (
                                                    <Badge variant="secondary" className="text-xs">
                                                        Seleccion individual
                                                    </Badge>
                                                )}
                                                {schedule.shifts.length > 0 && !schedule.requireShiftSelection && (
                                                    <Badge variant="secondary" className="text-xs">
                                                        Full day
                                                    </Badge>
                                                )}
                                                {ticket.servilexEnabled && (
                                                    <Badge variant="secondary" className="text-xs">
                                                        ABIO {(ticket.servilexIndicator || "AC").toUpperCase()}
                                                        {` · ${eventSucursal.code}`}
                                                    </Badge>
                                                )}
                                                {ticket.isActive === false && (
                                                    <Badge variant="destructive" className="text-xs">Inactivo</Badge>
                                                )}
                                            </div>
                                            <div className="text-sm text-gray-500 break-words">
                                                {formatPrice(ticket.price)} • {ticket.sold || 0} vendidos
                                                {ticket.capacityByDate
                                                    ? " totales · cupos configurados por día"
                                                    : usesDailyCapacity
                                                    ? ` totales · capacidad diaria ${ticket.capacity}`
                                                    : ` / ${ticket.capacity} vendidos`}
                                            </div>
                                            {schedule.dates.length > 0 && (
                                                <div className="mt-1 text-xs text-gray-500">
                                                    {schedule.requireShiftSelection
                                                        ? "Configurado para vender una entrada por turno en los dias habilitados."
                                                        : "Configurado para full day: cada dia seleccionado incluye todos los turnos activos."}
                                                </div>
                                            )}
                                        </div>
                                        <div className="flex items-center gap-1 self-end shrink-0 sm:self-auto">
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="icon"
                                                className="h-9 w-9"
                                                onClick={() => handleToggleActive(ticket.id!, ticket.isActive !== false)}
                                                title={ticket.isActive !== false ? "Desactivar" : "Activar"}
                                            >
                                                <Power className={`h-4 w-4 ${ticket.isActive !== false ? "text-green-500" : "text-gray-400"}`} />
                                            </Button>
                                            {ticket.servilexEnabled && (
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="icon"
                                                    className="h-9 w-9"
                                                    title="Preview JSON Servilex"
                                                    onClick={() => window.open(`/api/admin/servilex-preview?ticketTypeId=${ticket.id}`, "_blank")}
                                                >
                                                    <FileJson className="h-4 w-4 text-blue-500" />
                                                </Button>
                                            )}
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="icon"
                                                className="h-9 w-9"
                                                onClick={() => {
                                                    const mode = isShiftTicketType(ticket) ? "shift" : "standard"
                                                    setEntryMode(mode)
                                                    setEditingId(ticket.id!)
                                                    setFormData({
                                                        ...normalizeTicketTypeForForm(ticket),
                                                        servilexSucursalCode: eventSucursal.code,
                                                        servilexBindingId:
                                                            ticket.servilexSucursalCode === eventSucursal.code
                                                                ? ticket.servilexBindingId || null
                                                                : null,
                                                    })
                                                    setIsAdding(false)
                                                    setCapacityInput(String(ticket.capacity ?? 0))
                                                    const initialDateCapacities = Object.fromEntries(
                                                        schedule.dates.map((date) => [
                                                            date,
                                                            String(inventoryByDate.get(date)?.capacity ?? ticket.capacity ?? 0),
                                                        ])
                                                    )
                                                    setDateCapacityInputs(initialDateCapacities)
                                                    setBulkDateCapacity(
                                                        String(
                                                            schedule.dates.length > 0
                                                                ? inventoryByDate.get(schedule.dates[0])?.capacity ?? ticket.capacity ?? 0
                                                                : ticket.capacity ?? 0
                                                        )
                                                    )
                                                    setSelectedValidDays(schedule.dates)
                                                    setShiftEntries(schedule.shifts.map(parseShiftString))
                                                    setDateShiftSelections(
                                                        Object.fromEntries(
                                                            schedule.dates.map((date) => [
                                                                date,
                                                                getShiftOptionsForDate(schedule, date),
                                                            ])
                                                        )
                                                    )
                                                    setRequireShiftSelection(schedule.requireShiftSelection)
                                                    setFullDayPackageDays(ticket.packageDaysCount ?? 4)
                                                }}
                                            >
                                                <Edit className="h-4 w-4 text-gray-500" />
                                            </Button>
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="icon"
                                                className="h-9 w-9"
                                                onClick={() => handleDelete(ticket.id!)}
                                            >
                                                <Trash2 className="h-4 w-4 text-red-500" />
                                            </Button>
                                        </div>
                                    </div>

                                    {usesDailyCapacity && dateOptions.length > 0 && (
                                        <div className="mt-4 space-y-2 rounded-md border border-dashed bg-gray-50 p-3">
                                            <div className="flex items-center justify-between gap-3">
                                                <div className="text-xs font-semibold text-gray-700">
                                                    Disponibilidad por fecha
                                                </div>
                                                <div className="text-[11px] text-gray-500">
                                                    Haz clic para habilitar o deshabilitar este horario por día
                                                </div>
                                            </div>
                                            <div className="flex max-h-40 flex-wrap gap-2 overflow-y-auto">
                                                {dateOptions.map((date) => {
                                                    const inventory = inventoryByDate.get(date)
                                                    const isEnabled = inventory?.isEnabled ?? true
                                                    const loadingKey = `${ticket.id}:${date}`

                                                    return (
                                                        <Button
                                                            key={`${ticket.id}-${date}`}
                                                            type="button"
                                                            size="sm"
                                                            variant={isEnabled ? "default" : "outline"}
                                                            className={isEnabled ? "bg-emerald-600 hover:bg-emerald-700" : ""}
                                                            disabled={Boolean(dateToggleLoading[loadingKey])}
                                                            onClick={() =>
                                                                handleToggleDateAvailability(ticket.id!, date, !isEnabled)
                                                            }
                                                        >
                                                            {formatDate(date, { dateStyle: "medium" })}
                                                            <span className="ml-2 text-[10px] uppercase">
                                                                {dateToggleLoading[loadingKey]
                                                                    ? "..."
                                                                    : isEnabled
                                                                      ? "On"
                                                                      : "Off"}
                                                            </span>
                                                        </Button>
                                                    )
                                                })}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )
                        })}
                        {section.items.length === 0 && !isAdding && (
                            <div className="text-center py-4 text-gray-500 text-sm border rounded-lg bg-gray-50">
                                {section.empty}
                            </div>
                        )}
                    </div>
                ))}
            </CardContent>
        </Card>
    )
}
