import test from "node:test"
import assert from "node:assert/strict"

import {
    getCodeMembershipScheduleProfile,
    getMembershipScheduleKeysForSucursal,
    getMembershipScheduleProfile,
    getMembershipScheduleSucursales,
    setMembershipScheduleCatalog,
    validateMembershipScheduleProfileDefinition,
    validateMembershipScheduleSelection,
} from "@/lib/membership-schedule"
import { isSummerMembership } from "@/lib/membership-config"

const TARAPOTO_PLAN = {
    key: "VERANO_2028_3X",
    label: "Verano 2028 (3 veces por semana)",
    planMode: "CHOOSE_FREQUENCY",
    categories: [
        {
            id: "GENERAL",
            label: "Niños y adultos (6 a 64 años)",
            frequencies: [
                {
                    id: "LMV",
                    label: "Lunes, Miércoles y Viernes",
                    dayGroups: [
                        { id: "main", label: "Lun, Mié y Vie", weekdays: [1, 3, 5], hours: [{ start: "07:00", end: "08:00", capacity: 10 }] },
                    ],
                },
            ],
        },
    ],
}

test.afterEach(() => setMembershipScheduleCatalog([]))

test("un plan creado en el panel existe para su sede y aparece en los listados", () => {
    setMembershipScheduleCatalog([{ sucursalCode: "09", key: "VERANO_2028_3X", isActive: true, profile: TARAPOTO_PLAN }])
    const profile = getMembershipScheduleProfile("09", "VERANO_2028_3X")
    assert.equal(profile?.label, "Verano 2028 (3 veces por semana)")
    assert.ok(getMembershipScheduleKeysForSucursal("09").includes("VERANO_2028_3X"))
    assert.ok(getMembershipScheduleSucursales().includes("09"))
    const ok = validateMembershipScheduleSelection(profile!, { category: "GENERAL", frequency: "LMV", hours: { main: "07:00-08:00" } }, "09")
    assert.equal(ok.ok, true)
})

test("lo editado en el panel reemplaza al plan del código; sin fila vuelve el del código", () => {
    const code = getCodeMembershipScheduleProfile("01", "BRONCE")!
    const edited = structuredClone(code)
    edited.label = "BRONCE editado"
    setMembershipScheduleCatalog([{ sucursalCode: "01", key: "BRONCE", isActive: true, profile: edited }])
    assert.equal(getMembershipScheduleProfile("01", "BRONCE")?.label, "BRONCE editado")
    setMembershipScheduleCatalog([])
    assert.equal(getMembershipScheduleProfile("01", "BRONCE")?.label, code.label)
})

test("un plan desactivado en el panel deja de existir, aunque esté en el código", () => {
    setMembershipScheduleCatalog([{ sucursalCode: "01", key: "PLATA", isActive: false, profile: {} }])
    assert.equal(getMembershipScheduleProfile("01", "PLATA"), null)
    assert.ok(!getMembershipScheduleKeysForSucursal("01").includes("PLATA"))
})

test("una fila corrupta no tumba el plan del código", () => {
    setMembershipScheduleCatalog([{ sucursalCode: "01", key: "BRONCE", isActive: true, profile: { categories: "x" } }])
    assert.equal(getMembershipScheduleProfile("01", "BRONCE")?.key, "BRONCE")
})

test("el validador junta todos los errores en palabras del equipo", () => {
    const result = validateMembershipScheduleProfileDefinition({
        key: "mal código",
        label: "",
        planMode: "FIXED_FREQUENCY",
        categories: [
            {
                id: "ADULTOS",
                frequencies: [
                    { id: "LMV", dayGroups: [{ id: "main", weekdays: [1, 3, 5], hours: [{ start: "08:00", end: "07:00" }] }] },
                    { id: "MJ", dayGroups: [{ id: "main", weekdays: [2, 4], hours: [{ start: "07:00", end: "08:00", capacity: -1 }] }] },
                ],
            },
        ],
    })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.ok(result.errors.some((e) => e.includes("código del plan")))
    assert.ok(result.errors.some((e) => e.includes("nombre del plan")))
    assert.ok(result.errors.some((e) => e.includes("frecuencia fija")))
    assert.ok(result.errors.some((e) => e.includes("no es válido")))
    assert.ok(result.errors.some((e) => e.includes("cupo debe ser")))
})

test("el validador rechaza días repetidos entre grupos", () => {
    const plan = structuredClone(TARAPOTO_PLAN)
    plan.categories[0].frequencies[0].dayGroups.push({
        id: "sat",
        label: "Viernes otra vez",
        weekdays: [5],
        hours: [{ start: "09:00", end: "10:00", capacity: 5 }],
    })
    const result = validateMembershipScheduleProfileDefinition(plan)
    assert.equal(result.ok, false)
})

test("cualquier plan VERANO_* se trata como verano", () => {
    assert.equal(isSummerMembership("VERANO_2028_3X"), true)
    assert.equal(isSummerMembership("VERANO_2027_2X"), true)
    assert.equal(isSummerMembership("BRONCE"), false)
})
