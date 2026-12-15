"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { normalizeAccountPhone, ACCOUNT_PHONE_ERROR } from "@/lib/account-phone"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { AlertCircle, CheckCircle } from "lucide-react"

interface ProfileClientProps {
    user: {
        name: string
        email: string
        phone: string | null
    }
}

export default function ProfileClient({ user }: ProfileClientProps) {
    const router = useRouter()
    const [name, setName] = useState(user.name)
    const [email, setEmail] = useState(user.email)
    const [phone, setPhone] = useState(user.phone ?? "")
    const [savedPhone, setSavedPhone] = useState(user.phone ?? "")
    const [phoneError, setPhoneError] = useState("")
    const [profileLoading, setProfileLoading] = useState(false)
    const [profileError, setProfileError] = useState("")
    const [profileSuccess, setProfileSuccess] = useState("")

    const [currentPassword, setCurrentPassword] = useState("")
    const [newPassword, setNewPassword] = useState("")
    const [confirmPassword, setConfirmPassword] = useState("")
    const [passwordLoading, setPasswordLoading] = useState(false)
    const [passwordError, setPasswordError] = useState("")
    const [passwordSuccess, setPasswordSuccess] = useState("")

    const handleProfileSave = async () => {
        setProfileError("")
        setProfileSuccess("")
        // Las cuentas antiguas pueden no tener celular o usar otro formato.
        const nextPhone = phone === savedPhone ? undefined : normalizeAccountPhone(phone)
        if (nextPhone === null) {
            setPhoneError(ACCOUNT_PHONE_ERROR)
            return
        }
        setProfileLoading(true)
        try {
            const response = await fetch("/api/account/profile", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name, email, phone: nextPhone }),
            })
            const data = await response.json()
            if (!response.ok) {
                throw new Error(data.error || "Error al actualizar perfil")
            }
            setPhone(data.data.phone ?? "")
            setSavedPhone(data.data.phone ?? "")
            router.refresh()
            if (data.warning) {
                setProfileSuccess(`Perfil actualizado. ${data.warning}`)
            } else if (data.verificationSent) {
                setProfileSuccess("Perfil actualizado. Revisa tu correo para verificar el nuevo email.")
            } else {
                setProfileSuccess("Perfil actualizado correctamente.")
            }
        } catch (err) {
            setProfileError((err as Error).message)
        } finally {
            setProfileLoading(false)
        }
    }

    const handlePasswordSave = async () => {
        setPasswordLoading(true)
        setPasswordError("")
        setPasswordSuccess("")
        try {
            const response = await fetch("/api/account/password", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    currentPassword,
                    newPassword,
                    confirmPassword,
                }),
            })
            const data = await response.json()
            if (!response.ok) {
                throw new Error(data.error || "Error al actualizar contraseña")
            }
            setPasswordSuccess("Contraseña actualizada correctamente.")
            setCurrentPassword("")
            setNewPassword("")
            setConfirmPassword("")
        } catch (err) {
            setPasswordError((err as Error).message)
        } finally {
            setPasswordLoading(false)
        }
    }

    return (
        <>
            <Card>
                <CardHeader>
                    <CardTitle>Datos del perfil</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                    {profileError && (
                        <div className="flex items-center gap-2 p-3 rounded-lg bg-red-50 text-red-600 text-sm">
                            <AlertCircle className="h-4 w-4 flex-shrink-0" />
                            {profileError}
                        </div>
                    )}
                    {profileSuccess && (
                        <div className="flex items-center gap-2 p-3 rounded-lg bg-green-50 text-green-700 text-sm">
                            <CheckCircle className="h-4 w-4 flex-shrink-0" />
                            {profileSuccess}
                        </div>
                    )}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div className="space-y-2">
                            <label htmlFor="profile-name" className="text-sm font-medium">Nombre</label>
                            <Input id="profile-name" autoComplete="name" value={name} disabled={profileLoading} onChange={(e) => setName(e.target.value)} />
                        </div>
                        <div className="space-y-2">
                            <label htmlFor="profile-email" className="text-sm font-medium">Email</label>
                            <Input id="profile-email" type="email" autoComplete="email" value={email} disabled={profileLoading} onChange={(e) => setEmail(e.target.value)} />
                        </div>
                        <div className="space-y-2">
                            <label htmlFor="profile-phone" className="text-sm font-medium">Número de celular</label>
                            <Input
                                id="profile-phone"
                                name="phone"
                                type="tel"
                                inputMode="numeric"
                                autoComplete="tel-national"
                                placeholder="987654321"
                                value={phone}
                                disabled={profileLoading}
                                aria-invalid={Boolean(phoneError)}
                                aria-describedby="profile-phone-help"
                                onChange={(event) => {
                                    setPhone(event.target.value)
                                    setPhoneError("")
                                    setProfileSuccess("")
                                    setProfileError("")
                                }}
                            />
                            <p id="profile-phone-help" aria-live="polite" className={phoneError ? "text-sm text-red-600" : "text-xs text-gray-500"}>
                                {phoneError || "Usaremos este número de 9 dígitos en tus próximas compras."}
                            </p>
                        </div>
                    </div>
                    <div>
                        <Button onClick={handleProfileSave} loading={profileLoading} className="w-full sm:w-auto">
                            Guardar cambios
                        </Button>
                    </div>
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Cambiar contraseña</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                    {passwordError && (
                        <div className="flex items-center gap-2 p-3 rounded-lg bg-red-50 text-red-600 text-sm">
                            <AlertCircle className="h-4 w-4 flex-shrink-0" />
                            {passwordError}
                        </div>
                    )}
                    {passwordSuccess && (
                        <div className="flex items-center gap-2 p-3 rounded-lg bg-green-50 text-green-700 text-sm">
                            <CheckCircle className="h-4 w-4 flex-shrink-0" />
                            {passwordSuccess}
                        </div>
                    )}
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div className="space-y-2">
                            <label className="text-sm font-medium">Contraseña actual</label>
                            <Input
                                type="password"
                                value={currentPassword}
                                onChange={(e) => setCurrentPassword(e.target.value)}
                            />
                        </div>
                        <div className="space-y-2">
                            <label className="text-sm font-medium">Nueva contraseña</label>
                            <Input
                                type="password"
                                value={newPassword}
                                onChange={(e) => setNewPassword(e.target.value)}
                            />
                        </div>
                        <div className="space-y-2">
                            <label className="text-sm font-medium">Confirmar contraseña</label>
                            <Input
                                type="password"
                                value={confirmPassword}
                                onChange={(e) => setConfirmPassword(e.target.value)}
                            />
                        </div>
                    </div>
                    <div>
                        <Button onClick={handlePasswordSave} loading={passwordLoading} className="w-full sm:w-auto">
                            Actualizar contraseña
                        </Button>
                    </div>
                </CardContent>
            </Card>
        </>
    )
}



