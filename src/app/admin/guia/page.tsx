import Link from "next/link"

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"

interface Task {
    title: string
    where: { label: string; href: string }
    steps: string[]
    notes?: string[]
}

interface Section {
    title: string
    tasks: Task[]
}

const SECTIONS: Section[] = [
    {
        title: "Alumnos con membresía",
        tasks: [
            {
                title: "Cambiar el horario de un alumno",
                where: { label: "Membresías", href: "/admin/membresias" },
                steps: [
                    "Busca al alumno por nombre, DNI o carnet y abre su ficha.",
                    "En “Horario semanal” elige categoría, días y hora para el plan actual.",
                    "Pulsa “Previsualizar”, escribe el motivo y “Aplicar cambio”.",
                ],
                notes: [
                    "Funciona también en compras familiares (dos hermanos en una misma compra): solo cambia el alumno de esa ficha.",
                    "Si dice que la franja está llena, sube el cupo en Membresías → Cupos por horario o elige otra hora.",
                    "Cuando cada horario es un tipo de entrada, usa “Cambiar horario o frecuencia”.",
                ],
            },
            {
                title: "Cambiar la cantidad de clases por semana",
                where: { label: "Membresías", href: "/admin/membresias" },
                steps: [
                    "Abre la ficha del alumno y pulsa “Cambiar frecuencia o sede”. En Cupos por horario, usa “Cambiar frecuencia”.",
                    "Elige otro plan del mismo evento y duración. Selecciona el nuevo horario y pulsa “Previsualizar”.",
                    "Si hay una diferencia de tarifa, verifica el pago o el reembolso ya realizado, escribe la referencia y marca la confirmación.",
                    "Escribe el motivo y pulsa “Aplicar cambio”. El carnet conserva su código y el historial registra la operación.",
                ],
                notes: ["El panel calcula la diferencia entre las tarifas de ambos planes. El equipo gestiona el dinero por separado y conserva la orden y la boleta originales."],
            },
            {
                title: "Cambiar de sede (ej. compró VIDENA y asiste a Campo de Marte)",
                where: { label: "Membresías", href: "/admin/membresias" },
                steps: [
                    "Abre la ficha del alumno → “Cambiar frecuencia o sede”.",
                    "Elige la sede destino; si su horario no existe allá, elige uno nuevo.",
                    "Previsualiza, escribe el motivo y aplica.",
                ],
                notes: [
                    "Nunca emite boleta. Si el precio de la otra sede es distinto, la diferencia se coordina con el cliente por fuera.",
                    "El reporte de membresías se actualiza solo; ya no hay que corregir la hoja a mano.",
                ],
            },
            {
                title: "Horario especial (ej. lunes, jueves y viernes)",
                where: { label: "Membresías", href: "/admin/membresias" },
                steps: [
                    "Abre la ficha → “Horario especial (fuera del catálogo)”.",
                    "Elige la hora de cada día que asistirá (solo aparecen horas que la sede atiende).",
                    "Previsualiza y aplica con el motivo y quién lo autorizó.",
                ],
                notes: ["No se puede en planes de verano (cupo por horario).", "Si el alumno cambia luego su horario del mes desde su carnet, la excepción se pierde."],
            },
            {
                title: "Corregir nombre o documento del alumno",
                where: { label: "Membresías", href: "/admin/membresias" },
                steps: ["Abre la ficha → “Cambiar nombre del asistente” o “Cambiar documento del asistente”.", "Escribe el dato correcto y el motivo, y confirma."],
                notes: ["La boleta emitida no cambia (está a nombre de quien pagó)."],
            },
            {
                title: "Congelar uno o varios meses",
                where: { label: "Membresías", href: "/admin/membresias" },
                steps: ["Abre la ficha → “Congelar membresía”.", "Elige los meses, escribe el motivo y confirma. La vigencia se extiende sola."],
            },
            {
                title: "Emitir un carnet a alguien que pagó en persona",
                where: { label: "Emitir carnet", href: "/admin/carnets" },
                steps: ["El alumno debe tener cuenta en la web.", "Elige evento, tipo de entrada, horario y fecha de inicio; revisa la vista previa y emite."],
                notes: ["Las ventas presenciales se registran en S/ 0 (se cobraron fuera de la web) y no emiten boleta."],
            },
        ],
    },
    {
        title: "Eventos, preventas y temporadas",
        tasks: [
            {
                title: "Crear una preventa, temporada o el evento del mes",
                where: { label: "Nueva temporada", href: "/admin/temporadas" },
                steps: [
                    "1. Elige un evento que ya funcione como base (ej. la preventa anterior de esa sede).",
                    "2. Pon nombre, fechas de venta, inicio de clases y precios. Se crea como borrador (no visible).",
                    "3. Escribe el código de servicio ABIO de cada plan (lo crea ABIO, ej. K53) → “Revisar códigos” → “Enlazar ABIO”.",
                    "4. Revisa el chequeo en verde y pulsa “Publicar”.",
                ],
                notes: ["Si la sede o el plan no tienen horarios todavía, créalos primero en Horarios de membresía."],
            },
            {
                title: "Cambiar precios de una preventa ya creada",
                where: { label: "Nueva temporada", href: "/admin/temporadas" },
                steps: ["Elige “Continuar uno ya creado” → el evento → paso 4 → “Cambiar precios”.", "Se actualizan también los textos “Pago único de S/ …” y la descripción."],
            },
            {
                title: "Quitar la última semana de clases de una preventa de verano",
                where: { label: "Nueva temporada", href: "/admin/temporadas" },
                steps: [
                    "Elige “Continuar uno ya creado”, selecciona la preventa de la sede y pulsa “Ir a Revisar y publicar”.",
                    "En “Cierre de clases de verano”, elige el último día de vigencia. Para retirar del 22 al 28 de febrero de 2027, selecciona el 21 de febrero.",
                    "Escribe el motivo y pulsa “Guardar cierre de verano”. Repite el ajuste en cada preventa que comparta ese calendario.",
                ],
                notes: [
                    "El carnet y el escáner aplican el nuevo calendario a las compras ya hechas y a las próximas. Si configuras una fecha, el checkout omite la frase de vigencia a fin de mes.",
                    "Para volver al calendario habitual, borra la fecha y guarda con el motivo.",
                ],
            },
            {
                title: "Publicar u ocultar un evento",
                where: { label: "Nueva temporada", href: "/admin/temporadas" },
                steps: ["“Continuar uno ya creado” → el evento → paso 4 → “Publicar” u “Ocultar de la web”. El cambio se ve al instante en la web."],
            },
            {
                title: "Crear o cambiar horarios de un plan (o de una sede nueva)",
                where: { label: "Horarios de membresía", href: "/admin/horarios" },
                steps: [
                    "Para cambiar: busca la sede y el plan → “Editar”. Para uno nuevo: “Nuevo plan” o “Duplicar” uno parecido.",
                    "Ajusta categorías, frecuencias, días y horas (puedes usar el generador).",
                    "“Revisar impacto”: si algún alumno quedaría con un horario que ya no existe, el sistema te dice a quién mover primero.",
                    "Escribe el motivo y guarda. Rige al instante en la web, el checkout y el escáner.",
                ],
                notes: ["Los códigos de los planes de verano empiezan con VERANO_. Puedes acortar su vigencia en el cierre de la preventa."],
            },
            {
                title: "Cupos por franja de los planes de verano",
                where: { label: "Membresías → Cupos por horario", href: "/admin/membresias/cupos" },
                steps: ["Elige el evento y edita el cupo de cada franja. El mínimo es la cantidad ya reservada."],
                notes: ["“Inscripciones disponibles” cuenta alumnos que pueden reservar todos los grupos de su frecuencia. Si el sábado está lleno, los espacios de martes y jueves siguen visibles como libres por franja."],
            },
        ],
    },
    {
        title: "Piscina libre",
        tasks: [
            {
                title: "Armar los cupos del mes siguiente",
                where: { label: "Piscina: cupos del mes", href: "/admin/piscina" },
                steps: [
                    "Crea el evento del mes copiando el anterior en Nueva temporada (o con “Duplicar evento”).",
                    "En Piscina: cupos del mes elige el nuevo mes; el mes de origen se propone solo.",
                    "Revisa la fecha de referencia de cada día (el sistema propone una semana normal, sin feriados ni cierres).",
                    "Marca los feriados (vienen precargados) y su horario. Pulsa “Vista previa”, escribe el motivo y “Aplicar cambios”.",
                    "Publica el evento cuando esté listo.",
                ],
            },
            {
                title: "Cerrar o abrir horarios en bloque (ej. cerrar 6 pm todo el mes, fines de semana)",
                where: { label: "Piscina: cupos del mes", href: "/admin/piscina" },
                steps: ["Pestaña “Editar en bloque”: elige fechas, días de la semana, horarios y la acción.", "Vista previa → motivo → Aplicar."],
                notes: ["Cupo 0 significa SIN LÍMITE: para no vender un horario usa “Cerrar”.", "Nunca baja el cupo por debajo de lo ya vendido."],
            },
        ],
    },
    {
        title: "Reportes",
        tasks: [
            {
                title: "Lista de alumnos con membresía (reemplaza la hoja de inscripciones)",
                where: { label: "Reporte de membresías", href: "/admin/reportes/membresias" },
                steps: ["Filtra por sede, evento o estado y pulsa “Descargar Excel”."],
                notes: ["Incluye el horario en el formato de la hoja (ej. LUN-MIE-VIE 5 A 6PM), estado, vencimiento y boleta."],
            },
        ],
    },
]

const STILL_SUPPORT = [
    "Cortesías de piscina libre con fecha (no usar Cortesías: crearía un pase mensual gratis).",
    "Anular boletas ABIO/SUNAT o reprocesar comprobantes.",
    "Recuperar compras cobradas que no generaron entrada.",
    "Cargas masivas por Excel/CSV (carnets presenciales en lote).",
]

export default function GuiaPage() {
    return (
        <div className="space-y-6">
            <div>
                <h1 className="text-2xl font-bold text-slate-900">Guía de tareas</h1>
                <p className="mt-1 max-w-3xl text-sm text-slate-600">
                    Dónde y cómo resolver los pedidos más comunes. Todas las acciones piden un motivo y quedan en el historial.
                    Si un cambio no procede, el sistema muestra en rojo qué pasó y qué hacer; no se guarda nada a medias.
                </p>
            </div>
            {SECTIONS.map((section) => (
                <Card key={section.title}>
                    <CardHeader>
                        <CardTitle className="text-lg">{section.title}</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-5">
                        {section.tasks.map((task) => (
                            <div key={task.title} className="border-l-4 border-sky-200 pl-3">
                                <p className="font-semibold text-slate-900">{task.title}</p>
                                <p className="text-sm text-slate-600">
                                    Dónde:{" "}
                                    <Link className="text-sky-700 underline" href={task.where.href}>
                                        {task.where.label}
                                    </Link>
                                </p>
                                <ol className="mt-1 list-outside list-decimal space-y-0.5 pl-5 text-sm text-slate-700">
                                    {task.steps.map((step) => (
                                        <li key={step}>{step.replace(/^\d\.\s*/, "")}</li>
                                    ))}
                                </ol>
                                {task.notes?.length ? (
                                    <ul className="mt-1 list-outside list-disc space-y-0.5 pl-5 text-xs text-slate-500">
                                        {task.notes.map((note) => (
                                            <li key={note}>{note}</li>
                                        ))}
                                    </ul>
                                ) : null}
                            </div>
                        ))}
                    </CardContent>
                </Card>
            ))}
            <Card>
                <CardHeader>
                    <CardTitle className="text-lg">Todavía con soporte técnico</CardTitle>
                </CardHeader>
                <CardContent>
                    <ul className="list-outside list-disc space-y-1 pl-5 text-sm text-slate-700">
                        {STILL_SUPPORT.map((item) => (
                            <li key={item}>{item}</li>
                        ))}
                    </ul>
                </CardContent>
            </Card>
        </div>
    )
}
