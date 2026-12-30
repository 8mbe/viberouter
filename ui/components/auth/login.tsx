import React, { useState } from "react"
import { Check, Circle, Eye, EyeOff, KeyRound, LogOut } from "lucide-react"
import { cn } from "@/lib/utils"
import { formatError, parseJson, readErrorBody, type Snapshot } from "@/lib/types"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"

export async function auth(action: string, fields: object = {}): Promise<any> {
  const response = await fetch("/api/auth", {
    method: "POST",
    headers: { "X-VibeRouter": "dashboard", "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...fields }),
  })
  if (!response.ok) throw Error(await readErrorBody(response, action))
  return (await parseJson(response)) ?? {}
}

export function Login({
  data,
  passkey,
  onUpdated,
}: {
  data?: Snapshot
  passkey: boolean
  onUpdated?: () => void
}) {
  const [message, setMessage] = useState("")
  const [success, setSuccess] = useState("")
  const [pendingAction, setPendingAction] = useState<string>()
  const [password, setPassword] = useState("")
  const [next, setNext] = useState("")
  const [confirmPassword, setConfirm] = useState("")
  const [showCurrent, setShowCurrent] = useState(false)
  const [showNew, setShowNew] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [confirmingDisable, setConfirmingDisable] = useState(false)
  const [touchedConfirm, setTouchedConfirm] = useState(false)
  const local = location.hostname === "localhost"
  const enabled = data?.password
  const busy = !!pendingAction

  const passwordLongEnough = next.length >= 12
  const passwordsMatch = next.length > 0 && confirmPassword.length > 0 && next === confirmPassword
  const confirmMismatch = !!confirmPassword && next !== confirmPassword

  const submitDisabledReason = busy
    ? "Request in progress"
    : !data
      ? !password
        ? "Enter your password"
        : undefined
      : enabled && !password
        ? "Enter your current password"
        : !passwordLongEnough
          ? "New password must be at least 12 characters"
          : confirmPassword !== next
            ? "New passwords do not match"
            : undefined

  const passkeyDisabledReason = busy
    ? "Request in progress"
    : data && !password
      ? "Enter your current password first"
      : undefined

  async function run(action: string) {
    setPendingAction(action)
    setMessage("")
    setSuccess("")
    try {
      if (action === "register" || action === "challenge") {
        if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON) {
          throw Error("Use a browser with WebAuthn JSON support.")
        }
        const result = await auth(action, { password })
        if (action === "register") {
          const credential = await navigator.credentials.create({
            publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(result.publicKey),
          })
          await auth("enroll", { credential })
        } else {
          const credential = await navigator.credentials.get({
            publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(result.options.publicKey),
          })
          await auth("authenticate", { credential, challenge: result.challenge })
        }
      } else {
        if (action === "password" && next !== confirmPassword) {
          setTouchedConfirm(true)
          return
        }
        await auth(action, { password, new_password: next })
      }

      if (!data || action === "logout") {
        location.reload()
        return
      }
      setConfirmingDisable(false)
      setNext("")
      setConfirm("")
      setTouchedConfirm(false)
      if (action === "password") setSuccess(enabled ? "Password updated." : "Dashboard login enabled.")
      else if (action === "disable") setSuccess("Dashboard login disabled.")
      else if (action === "register") setSuccess("Passkey added.")
      else if (action === "remove") setSuccess("Passkey removed.")
      onUpdated?.()
    } catch (e) {
      setMessage(formatError(e, action === "challenge" || action === "register" ? "use passkey" : action))
    } finally {
      setPendingAction(undefined)
    }
  }

  if (!data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6">
        <Card className="w-full max-w-sm">
          <CardHeader className="items-center text-center">
            <div
              className="mx-auto mb-1 flex size-10 items-center justify-center rounded-2xl bg-primary text-base font-semibold text-primary-foreground"
              aria-hidden="true"
            >
              V
            </div>
            <CardTitle className="text-lg">Sign in to VibeRouter</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            <form
              noValidate
              onSubmit={e => {
                e.preventDefault()
                if (submitDisabledReason) return
                void run("login")
              }}
            >
              <input hidden readOnly autoComplete="username" value="admin" />
              <FieldGroup className="gap-4">
                <Field>
                  <FieldLabel htmlFor="login-current">Password</FieldLabel>
                  <InputGroup>
                    <InputGroupInput
                      id="login-current"
                      type={showCurrent ? "text" : "password"}
                      autoComplete="current-password"
                      autoFocus
                      required
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        aria-label={showCurrent ? "Hide password" : "Show password"}
                        onClick={() => setShowCurrent(v => !v)}
                      >
                        {showCurrent ? <EyeOff /> : <Eye />}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                </Field>
                <Button
                  type="submit"
                  className="w-full"
                  disabled={!!submitDisabledReason}
                  aria-busy={pendingAction === "login" || undefined}
                  title={submitDisabledReason}
                >
                  {pendingAction === "login" ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      Signing in…
                    </>
                  ) : (
                    "Sign in"
                  )}
                </Button>
              </FieldGroup>
            </form>

            {passkey && (
              <>
                <Separator />
                {!local ? (
                  <p className="text-center text-xs text-muted-foreground">
                    <a
                      className="underline underline-offset-4 hover:text-foreground"
                      href={`http://localhost:${location.port}/`}
                    >
                      Open VibeRouter on localhost
                    </a>{" "}
                    to use a passkey.
                  </p>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    className="w-full"
                    disabled={!!passkeyDisabledReason}
                    aria-busy={pendingAction === "challenge" || undefined}
                    title={passkeyDisabledReason}
                    onClick={() => void run("challenge")}
                  >
                    {pendingAction === "challenge" ? (
                      <>
                        <Spinner data-icon="inline-start" />
                        Waiting for passkey…
                      </>
                    ) : (
                      <>
                        <KeyRound data-icon="inline-start" />
                        Sign in with passkey
                      </>
                    )}
                  </Button>
                )}
              </>
            )}

            {message && (
              <Alert variant="destructive">
                <AlertDescription>{message}</AlertDescription>
              </Alert>
            )}
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-tight">Dashboard login</h2>
          <p className="text-sm text-muted-foreground">
            {enabled
              ? "Login is on. Enter your current password to change login settings."
              : "Login is off. Set a password to protect the dashboard. CLI and API access stay separate."}
          </p>
        </div>
        {enabled && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            aria-busy={pendingAction === "logout" || undefined}
            title={busy ? "Request in progress" : undefined}
            onClick={() => void run("logout")}
          >
            {pendingAction === "logout" ? (
              <>
                <Spinner data-icon="inline-start" />
                Signing out…
              </>
            ) : (
              <>
                <LogOut data-icon="inline-start" />
                Sign out
              </>
            )}
          </Button>
        )}
      </div>

      <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle>Password</CardTitle>
            {success && (
              <Badge variant="success" role="status">
                {success}
              </Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <form
            noValidate
            onSubmit={e => {
              e.preventDefault()
              if (submitDisabledReason) return
              void run("password")
            }}
          >
            <input hidden readOnly autoComplete="username" value="admin" />
            <FieldGroup className="gap-4">
              {enabled && (
                <Field>
                  <FieldLabel htmlFor="login-current">Current password</FieldLabel>
                  <InputGroup>
                    <InputGroupInput
                      id="login-current"
                      type={showCurrent ? "text" : "password"}
                      autoComplete="current-password"
                      required
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        aria-label={showCurrent ? "Hide password" : "Show password"}
                        onClick={() => setShowCurrent(v => !v)}
                      >
                        {showCurrent ? <EyeOff /> : <Eye />}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                </Field>
              )}

              <Field>
                <FieldLabel htmlFor="login-new">New password</FieldLabel>
                <InputGroup>
                  <InputGroupInput
                    id="login-new"
                    autoComplete="new-password"
                    type={showNew ? "text" : "password"}
                    minLength={12}
                    required
                    placeholder="At least 12 characters"
                    value={next}
                    onChange={e => setNext(e.target.value)}
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      aria-label={showNew ? "Hide new password" : "Show new password"}
                      onClick={() => setShowNew(v => !v)}
                    >
                      {showNew ? <EyeOff /> : <Eye />}
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
                <div
                  className={cn(
                    "flex items-center gap-1.5 text-xs",
                    passwordLongEnough ? "text-success-foreground" : "text-muted-foreground",
                  )}
                  aria-live="polite"
                >
                  {passwordLongEnough ? (
                    <Check className="size-3.5 text-success" />
                  ) : (
                    <Circle className="size-3" />
                  )}
                  <span>12+ characters ({next.length}/12)</span>
                </div>
              </Field>

              <Field
                data-invalid={
                  (confirmMismatch || (touchedConfirm && confirmPassword !== next)) || undefined
                }
              >
                <FieldLabel htmlFor="login-confirm">Confirm password</FieldLabel>
                <InputGroup>
                  <InputGroupInput
                    id="login-confirm"
                    autoComplete="new-password"
                    type={showConfirm ? "text" : "password"}
                    required
                    value={confirmPassword}
                    aria-invalid={
                      (confirmMismatch || (touchedConfirm && confirmPassword !== next)) || undefined
                    }
                    aria-describedby={confirmMismatch ? "login-confirm-err" : undefined}
                    onChange={e => setConfirm(e.target.value)}
                    onBlur={() => setTouchedConfirm(true)}
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      aria-label={showConfirm ? "Hide confirm password" : "Show confirm password"}
                      onClick={() => setShowConfirm(v => !v)}
                    >
                      {showConfirm ? <EyeOff /> : <Eye />}
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
                {confirmMismatch ? (
                  <FieldError id="login-confirm-err">The new passwords do not match.</FieldError>
                ) : passwordsMatch ? (
                  <div className="flex items-center gap-1.5 text-xs text-success-foreground">
                    <Check className="size-3.5 text-success" />
                    <span>Passwords match</span>
                  </div>
                ) : null}
              </Field>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  disabled={!!submitDisabledReason}
                  aria-busy={pendingAction === "password" || undefined}
                  title={submitDisabledReason}
                >
                  {pendingAction === "password" ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      Saving…
                    </>
                  ) : enabled ? (
                    "Change password"
                  ) : (
                    "Enable login"
                  )}
                </Button>

                {enabled &&
                  (confirmingDisable ? (
                    <div
                      className="flex flex-wrap items-center gap-2"
                      role="group"
                      aria-label="Confirm disabling login"
                    >
                      <span className="text-sm text-muted-foreground">
                        Disable login &amp; remove passkey?
                      </span>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={busy || !password}
                        aria-busy={pendingAction === "disable" || undefined}
                        title={
                          busy
                            ? "Request in progress"
                            : !password
                              ? "Enter your current password first"
                              : undefined
                        }
                        onClick={() => void run("disable")}
                      >
                        {pendingAction === "disable" ? (
                          <>
                            <Spinner data-icon="inline-start" />
                            Disabling…
                          </>
                        ) : (
                          "Confirm disable"
                        )}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        title={busy ? "Request in progress" : undefined}
                        onClick={() => setConfirmingDisable(false)}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy || !password}
                      title={
                        busy
                          ? "Request in progress"
                          : !password
                            ? "Enter your current password first"
                            : undefined
                      }
                      onClick={() => setConfirmingDisable(true)}
                    >
                      Disable login
                    </Button>
                  ))}
              </div>
            </FieldGroup>
          </form>

          {message && (
            <Alert variant="destructive">
              <AlertDescription>{message}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Passkey</CardTitle>
          <CardDescription>
            {!enabled
              ? "Enable password login first so you have a backup."
              : passkey
                ? "A passkey is enrolled for quick passwordless sign-in on localhost."
                : "Add a passkey on localhost for faster sign-in."}
          </CardDescription>
        </CardHeader>
        {enabled && (
          <CardContent>
            {!local ? (
              <p className="text-sm text-muted-foreground">
                <a
                  className="underline underline-offset-4 hover:text-foreground"
                  href={`http://localhost:${location.port}/`}
                >
                  Open VibeRouter on localhost
                </a>{" "}
                to use a passkey.
              </p>
            ) : (
              <Button
                type="button"
                variant="outline"
                disabled={!!passkeyDisabledReason}
                aria-busy={
                  pendingAction === "register" || pendingAction === "remove" || undefined
                }
                title={passkeyDisabledReason}
                onClick={() => void run(passkey ? "remove" : "register")}
              >
                {pendingAction === "register" ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    Waiting for passkey…
                  </>
                ) : pendingAction === "remove" ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    Removing…
                  </>
                ) : (
                  <>
                    <KeyRound data-icon="inline-start" />
                    {passkey ? "Remove passkey" : "Add passkey"}
                  </>
                )}
              </Button>
            )}
          </CardContent>
        )}
      </Card>
      </div>
    </section>
  )
}
