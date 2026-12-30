import React, { useRef, useState } from "react"
import { AlertCircle, ChevronRight, Plus, Trash2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { remaining } from "@/billing"
import { hour } from "@/quota"
import {
  formatUsd,
  names,
  official,
  parseAcpEnv,
  parseDurationInput,
  parsePercentInput,
  providers,
  proxyMode,
  validateBaseUrl,
  validateCommand,
  validateOptionalUrl,
  type Connection,
  type DialogState,
  type ModalPayload,
  type Page,
  type Provider,
  type SavedProxy,
} from "@/lib/types"
import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

type KeyRow = {
  rowId: number
  id: string
  label: string
  hasKey: boolean
  apiKey: string
  remove: boolean
  balance: string
  balanceEdited: boolean
  spent: number
}

function initialKeyRows(current?: Connection): KeyRow[] {
  if (current?.apiKeyEntries?.length) {
    return current.apiKeyEntries.map((entry, idx) => {
      const rem = entry.balance != null ? entry.balance - entry.spent : undefined
      return {
        rowId: idx + 1,
        id: entry.id,
        label: entry.label,
        hasKey: entry.hasKey,
        apiKey: "",
        remove: false,
        balance: rem == null ? "" : String(Number(rem.toFixed(8))),
        balanceEdited: false,
        spent: entry.spent,
      }
    })
  }
  const rem = current && remaining(current.billing)
  return [
    {
      rowId: 1,
      id: current?.hasKey ? "legacy" : "",
      label: "",
      hasKey: !!current?.hasKey,
      apiKey: "",
      remove: false,
      balance: rem == null ? "" : String(Number(rem.toFixed(8))),
      balanceEdited: false,
      spent: 0,
    },
  ]
}

export function DialogModal({
  dialog,
  current,
  proxies,
  currentProxy,
  page,
  detail,
  hasRules,
  error,
  pendingLabel,
  onChangeProvider,
  onClose,
  onSubmit,
}: {
  dialog: DialogState
  current?: Connection
  proxies: SavedProxy[]
  currentProxy?: string
  page: Page
  detail?: Provider
  hasRules: boolean
  error: string
  pendingLabel?: string
  onChangeProvider: (provider: Provider) => void
  onClose: () => void
  onSubmit: (body: ModalPayload) => void
}) {
  const isOfficial = official(dialog.provider)
  const isAcp = dialog.provider === "acp"
  const isBusy = !!pendingLabel
  const latestReading = current?.readings.at(-1)
  const now = Date.now()
  const prefillHours =
    latestReading && latestReading.short_reset > now
      ? String(Math.min(5, Math.max(0.01, Math.round(((latestReading.short_reset - now) / hour) * 100) / 100)))
      : ""
  const prefillDays =
    latestReading && latestReading.week_reset > now
      ? String(Math.min(7, Math.max(0.001, Math.round(((latestReading.week_reset - now) / (24 * hour)) * 100) / 100)))
      : ""

  const [label, setLabel] = useState(current?.label ?? "")
  const [url, setUrl] = useState(current?.url ?? "")
  const [argsStr, setArgsStr] = useState((current?.acp_args ?? []).join("\n"))
  const [envStr, setEnvStr] = useState((current?.acpEnvNames ?? []).join("\n"))
  const acpArgs = argsStr.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const commandChanged = !!current && (
    url.trim() !== current.url || JSON.stringify(acpArgs) !== JSON.stringify(current.acp_args ?? [])
  )
  const [keyRows, setKeyRows] = useState<KeyRow[]>(() => initialKeyRows(current))
  const nextRowId = useRef(keyRows.length + 1)
  const [favicon, setFavicon] = useState(current?.favicon ?? "")
  const [proxy, setProxy] = useState(proxyMode(currentProxy, true))
  const [apiKey, setApiKey] = useState("")
  const [removeKey, setRemoveKey] = useState(false)
  const [shortStr, setShortStr] = useState(latestReading ? String(latestReading.short) : "")
  const [hoursStr, setHoursStr] = useState(prefillHours)
  const [weekStr, setWeekStr] = useState(latestReading ? String(latestReading.week) : "")
  const [daysStr, setDaysStr] = useState(prefillDays)
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [advancedOpen, setAdvancedOpen] = useState(!!current?.favicon)

  const markTouched = (k: string) => setTouched((prev) => (prev[k] ? prev : { ...prev, [k]: true }))

  // Validation
  const nameError = !label.trim()
    ? "Name is required."
    : label.length > 80
      ? "Keep the name to 80 characters or fewer."
      : ""
  const commandError =
    isAcp && (dialog.action === "add" || dialog.action === "update") ? validateCommand(url) : ""
  const envCheck =
    isAcp && (dialog.action === "add" || dialog.action === "update")
      ? parseAcpEnv(envStr, current?.acpEnvNames, commandChanged)
      : { env: {}, error: "" }
  const urlCheck =
    !isOfficial && !isAcp && (dialog.action === "add" || dialog.action === "update")
      ? validateBaseUrl(url)
      : { normalized: "", error: "", preview: undefined }
  const faviconError =
    !isOfficial && (dialog.action === "add" || dialog.action === "update")
      ? validateOptionalUrl(favicon)
      : ""
  const activeKeyRows = keyRows.filter((r) => !r.remove)
  const balanceError =
    !isOfficial &&
    !isAcp &&
    (dialog.action === "add" || dialog.action === "update") &&
    activeKeyRows.some(
      (r) => r.balanceEdited && r.balance !== "" && !(Number(r.balance) >= 0 && Number(r.balance) <= 1e12),
    )
      ? "Enter a nonnegative balance up to one trillion."
      : ""
  const keyLabelError =
    !isOfficial &&
    !isAcp &&
    (dialog.action === "add" || dialog.action === "update") &&
    activeKeyRows.some((r) => r.label.trim().length > 80)
      ? "Keep each API key label to 80 characters or fewer."
      : ""

  const shortCheck = dialog.action === "reading" ? parsePercentInput(shortStr) : { value: 0, error: "" }
  const hoursCheck =
    dialog.action === "reading" ? parseDurationInput(hoursStr, "hours", 5) : { value: 0, error: "" }
  const weekCheck = dialog.action === "reading" ? parsePercentInput(weekStr) : { value: 0, error: "" }
  const daysCheck =
    dialog.action === "reading" ? parseDurationInput(daysStr, "days", 7) : { value: 0, error: "" }

  let formMissingHint = ""
  if (dialog.action === "reading") {
    if (shortCheck.error || hoursCheck.error || weekCheck.error || daysCheck.error) {
      formMissingHint = "Enter valid quota percentages and reset times."
    }
  } else if (dialog.action !== "delete") {
    if (nameError) formMissingHint = "Enter a name to continue."
    else if (balanceError) formMissingHint = balanceError
    else if (keyLabelError) formMissingHint = keyLabelError
    else if (isAcp && commandError) formMissingHint = "Enter a valid command to continue."
    else if (isAcp && envCheck.error) formMissingHint = envCheck.error
    else if (!isAcp && urlCheck.error) formMissingHint = "Enter a valid base URL to continue."
    else if (faviconError) formMissingHint = "Fix the favicon URL under Advanced."
  }

  const canSubmit = !isBusy && !formMissingHint
  const hasCustomProxy = proxyMode(currentProxy, true) === "custom"
  const isAdvancedExpanded = advancedOpen || !!faviconError

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (isBusy) return
    if (dialog.action === "delete") {
      onSubmit({ ...dialog })
      return
    }
    if (dialog.action === "reading") {
      setTouched({ short: true, hours: true, week: true, days: true })
      if (formMissingHint) return
      onSubmit({
        ...dialog,
        short: shortCheck.value,
        hours: hoursCheck.value,
        week: weekCheck.value,
        days: daysCheck.value,
      })
      return
    }
    setTouched({ label: true, url: true, env: true, favicon: true })
    if (formMissingHint) return
    onSubmit({
      ...dialog,
      label: label.trim(),
      ...(isAcp
        ? {
            url: url.trim(),
            acp_args: acpArgs,
            acp_env: envCheck.env,
            favicon: favicon.trim(),
            proxy: proxy === "custom" ? undefined : proxy,
          }
        : !isOfficial
          ? (() => {
              const useMultiKeys =
                !!current?.apiKeyEntries?.length ||
                keyRows.length > 1 ||
                keyRows.some((r) => r.label.trim() !== "" || r.remove)
              if (useMultiKeys) {
                return {
                  url: urlCheck.normalized,
                  favicon: favicon.trim(),
                  keys: keyRows.map((r) => ({
                    id: r.id || undefined,
                    label: r.label.trim(),
                    api_key: r.remove ? "" : r.apiKey,
                    remove: r.remove,
                    ...(r.balanceEdited
                      ? {
                          balance: r.balance === "" ? null : Number(r.balance),
                          reset_balance: true,
                        }
                      : {}),
                  })),
                  proxy: proxy === "custom" ? undefined : proxy,
                }
              }
              const only = keyRows[0]
              return {
                ...(only?.balanceEdited
                  ? {
                      balance: only.balance === "" ? null : Number(only.balance),
                      reset_balance: true,
                    }
                  : {}),
                url: urlCheck.normalized,
                favicon: favicon.trim(),
                api_key: removeKey ? "" : (only?.apiKey ?? apiKey),
                remove_key: removeKey,
                proxy: proxy === "custom" ? undefined : proxy,
              }
            })()
          : {}),
    })
  }

  if (dialog.action === "delete") {
    return (
      <AlertDialog
        open
        onOpenChange={(open) => {
          if (!open && !isBusy) onClose()
        }}
      >
        <AlertDialogContent
          onEscapeKeyDown={(e) => {
            if (isBusy) e.preventDefault()
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Remove connection?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove <strong className="font-medium text-foreground">{current?.label}</strong>?{" "}
              {hasRules && "This also removes its model rules. "}
              {isOfficial && "This removes its quota history. CLI files stay on disk."}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {error && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={isBusy}
              title={isBusy ? "Please wait for the current action to finish" : undefined}
            >
              Cancel
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={isBusy}
              aria-busy={isBusy || undefined}
              title={isBusy ? pendingLabel : undefined}
              onClick={() => onSubmit({ ...dialog })}
            >
              {isBusy ? (
                <>
                  <Spinner data-icon="inline-start" />
                  {pendingLabel}
                </>
              ) : (
                "Remove"
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    )
  }

  const title =
    dialog.action === "reading"
      ? "Record limits"
      : dialog.action === "rename"
        ? "Rename profile"
        : dialog.action === "update"
          ? isAcp
            ? "Edit ACP agent"
            : "Edit endpoint"
          : page === "APIs"
            ? isAcp
              ? "Add ACP agent"
              : "Add endpoint"
            : "Add profile"

  const description =
    dialog.action === "reading"
      ? "Log the current 5-hour and weekly quota percentages and time until reset."
      : dialog.action === "rename"
        ? "Update the display name for this profile."
        : dialog.action === "update"
          ? isAcp
            ? "Update the command, arguments, environment, or proxy for this ACP agent."
            : "Update the base URL, balance, proxy, or API key for this endpoint."
          : page === "APIs"
            ? isAcp
              ? "Configure a local ACP agent executable."
              : "Connect an OpenAI- or Anthropic-compatible API endpoint."
            : "Add a CLI profile to track and route quota."

  const shortInvalid = touched.short && !!shortCheck.error
  const hoursInvalid = touched.hours && !!hoursCheck.error
  const weekInvalid = touched.week && !!weekCheck.error
  const daysInvalid = touched.days && !!daysCheck.error
  const labelInvalid = touched.label && !!nameError
  const urlInvalid = touched.url && (isAcp ? !!commandError : !!urlCheck.error)
  const envInvalid = touched.env && !!envCheck.error
  const faviconInvalid = !!faviconError
  const balanceInvalid = !!balanceError

  const proxySelect = (
    <Field>
      <FieldLabel htmlFor="dialog-proxy">Proxy</FieldLabel>
      <Select value={proxy} disabled={isBusy} onValueChange={setProxy}>
        <SelectTrigger id="dialog-proxy" className="w-full">
          <SelectValue placeholder="Select proxy" />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectItem value="inherit">Use global</SelectItem>
            <SelectItem value="direct">Direct</SelectItem>
            {proxies.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.label}
              </SelectItem>
            ))}
            {hasCustomProxy && <SelectItem value="custom">Custom proxy</SelectItem>}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  )

  const advancedSection = (
    <Collapsible open={isAdvancedExpanded} onOpenChange={setAdvancedOpen} className="flex flex-col gap-3">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="-ml-2 w-fit text-muted-foreground">
          <ChevronRight
            data-icon="inline-start"
            className={cn("transition-transform", isAdvancedExpanded && "rotate-90")}
          />
          Advanced
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Field data-invalid={faviconInvalid || undefined} className="rounded-2xl border bg-muted/30 p-3.5">
          <FieldLabel htmlFor="dialog-favicon">Favicon URL (optional)</FieldLabel>
          <Input
            id="dialog-favicon"
            type="text"
            name="favicon"
            value={favicon}
            placeholder="https://example.com/favicon.ico"
            aria-invalid={faviconInvalid || undefined}
            aria-describedby={faviconInvalid ? "dialog-favicon-err" : undefined}
            onChange={(e) => setFavicon(e.target.value)}
            onBlur={() => markTouched("favicon")}
          />
          {faviconInvalid && <FieldError id="dialog-favicon-err">{faviconError}</FieldError>}
        </Field>
      </CollapsibleContent>
    </Collapsible>
  )

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isBusy) onClose()
      }}
    >
      <DialogContent
        className="sm:max-w-lg max-h-[90vh] overflow-y-auto"
        showCloseButton={!isBusy}
        onEscapeKeyDown={(e) => {
          if (isBusy) e.preventDefault()
        }}
        onInteractOutside={(e) => {
          if (isBusy) e.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-5">
          {error && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {dialog.action === "reading" ? (
            <FieldGroup className="gap-4">
              <Field data-invalid={shortInvalid || undefined}>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel htmlFor="reading-short">5-hour remaining (%)</FieldLabel>
                  <span className="text-xs text-muted-foreground tabular-nums">0–100%</span>
                </div>
                <Input
                  id="reading-short"
                  type="text"
                  inputMode="decimal"
                  autoFocus
                  placeholder="e.g. 65"
                  value={shortStr}
                  aria-invalid={shortInvalid || undefined}
                  aria-describedby={shortInvalid ? "reading-short-err" : undefined}
                  onChange={(e) => setShortStr(e.target.value)}
                  onBlur={() => markTouched("short")}
                />
                {shortInvalid && <FieldError id="reading-short-err">{shortCheck.error}</FieldError>}
              </Field>

              <Field data-invalid={hoursInvalid || undefined}>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel htmlFor="reading-hours">Time until 5-hour reset</FieldLabel>
                  <span className="text-xs text-muted-foreground tabular-nums">0–5 hours</span>
                </div>
                <Input
                  id="reading-hours"
                  type="text"
                  placeholder="e.g. 2h 30m, 1.5, or 0"
                  value={hoursStr}
                  aria-invalid={hoursInvalid || undefined}
                  aria-describedby={hoursInvalid ? "reading-hours-err" : "reading-hours-hint"}
                  onChange={(e) => setHoursStr(e.target.value)}
                  onBlur={() => markTouched("hours")}
                />
                {hoursInvalid ? (
                  <FieldError id="reading-hours-err">{hoursCheck.error}</FieldError>
                ) : (
                  <FieldDescription id="reading-hours-hint">
                    {hoursCheck.hint || "Accepts hours or durations like 2h 30m. Enter 0 for imminent reset."}
                  </FieldDescription>
                )}
              </Field>

              <Field data-invalid={weekInvalid || undefined}>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel htmlFor="reading-week">Weekly remaining (%)</FieldLabel>
                  <span className="text-xs text-muted-foreground tabular-nums">0–100%</span>
                </div>
                <Input
                  id="reading-week"
                  type="text"
                  inputMode="decimal"
                  placeholder="e.g. 42"
                  value={weekStr}
                  aria-invalid={weekInvalid || undefined}
                  aria-describedby={weekInvalid ? "reading-week-err" : undefined}
                  onChange={(e) => setWeekStr(e.target.value)}
                  onBlur={() => markTouched("week")}
                />
                {weekInvalid && <FieldError id="reading-week-err">{weekCheck.error}</FieldError>}
              </Field>

              <Field data-invalid={daysInvalid || undefined}>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel htmlFor="reading-days">Time until weekly reset</FieldLabel>
                  <span className="text-xs text-muted-foreground tabular-nums">0–7 days</span>
                </div>
                <Input
                  id="reading-days"
                  type="text"
                  placeholder="e.g. 3d 12h, 2.5, or 0"
                  value={daysStr}
                  aria-invalid={daysInvalid || undefined}
                  aria-describedby={daysInvalid ? "reading-days-err" : "reading-days-hint"}
                  onChange={(e) => setDaysStr(e.target.value)}
                  onBlur={() => markTouched("days")}
                />
                {daysInvalid ? (
                  <FieldError id="reading-days-err">{daysCheck.error}</FieldError>
                ) : (
                  <FieldDescription id="reading-days-hint">
                    {daysCheck.hint || "Accepts days or durations like 3d 12h. Enter 0 for imminent reset."}
                  </FieldDescription>
                )}
              </Field>
            </FieldGroup>
          ) : (
            <FieldGroup className="gap-4">
              {dialog.action === "add" && !detail && (
                <Field>
                  <FieldLabel htmlFor="dialog-provider">Provider</FieldLabel>
                  <Select value={dialog.provider} onValueChange={(v) => onChangeProvider(v as Provider)}>
                    <SelectTrigger id="dialog-provider" aria-label="Provider" className="w-full">
                      <SelectValue placeholder="Select a provider" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {providers
                          .filter((p) => official(p) === (page !== "APIs"))
                          .map((p) => (
                            <SelectItem key={p} value={p}>
                              {names[p]} {official(p) ? "CLI" : p === "acp" ? "agent (local command)" : "compatible API"}
                            </SelectItem>
                          ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              )}

              <Field data-invalid={labelInvalid || undefined}>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel htmlFor="dialog-name">Name</FieldLabel>
                  <span
                    className={cn(
                      "text-xs tabular-nums",
                      label.length >= 75 ? "font-medium text-warning-foreground" : "text-muted-foreground",
                    )}
                  >
                    {label.length}/80
                  </span>
                </div>
                <Input
                  id="dialog-name"
                  name="label"
                  autoFocus
                  value={label}
                  maxLength={80}
                  placeholder={isOfficial ? "Work" : isAcp ? "Mirasim" : "My endpoint"}
                  aria-invalid={labelInvalid || undefined}
                  aria-describedby={labelInvalid ? "dialog-name-err" : undefined}
                  onChange={(e) => setLabel(e.target.value)}
                  onBlur={() => markTouched("label")}
                />
                {labelInvalid && <FieldError id="dialog-name-err">{nameError}</FieldError>}
              </Field>

              {isOfficial ? (
                dialog.action === "add" && (
                  <p className="text-sm text-muted-foreground">
                    Saving makes this profile preferred. Sign in on the {names[dialog.provider]} accounts page.
                  </p>
                )
              ) : isAcp ? (
                <>
                  <Field data-invalid={urlInvalid || undefined}>
                    <FieldLabel htmlFor="dialog-url">Command</FieldLabel>
                    <Input
                      id="dialog-url"
                      type="text"
                      name="url"
                      value={url}
                      placeholder="/usr/local/bin/my-acp-agent"
                      aria-invalid={urlInvalid || undefined}
                      aria-describedby={urlInvalid ? "dialog-url-err" : "dialog-url-hint"}
                      onChange={(e) => setUrl(e.target.value)}
                      onBlur={() => markTouched("url")}
                    />
                    {urlInvalid ? (
                      <FieldError id="dialog-url-err">{commandError}</FieldError>
                    ) : (
                      <FieldDescription id="dialog-url-hint">
                        Absolute path or command on PATH to the ACP executable.
                      </FieldDescription>
                    )}
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="dialog-acp-args">Arguments (optional)</FieldLabel>
                    <Textarea
                      id="dialog-acp-args"
                      rows={2}
                      value={argsStr}
                      placeholder="One argument per line"
                      onChange={(e) => setArgsStr(e.target.value)}
                    />
                    <FieldDescription>Use one argument per line. Put secrets in environment variables.</FieldDescription>
                  </Field>

                  <Field data-invalid={envInvalid || undefined}>
                    <FieldLabel htmlFor="dialog-acp-env">Environment variables (optional)</FieldLabel>
                    <Textarea
                      id="dialog-acp-env"
                      rows={2}
                      value={envStr}
                      placeholder="KEY=VALUE"
                      autoComplete="off"
                      spellCheck={false}
                      autoCapitalize="none"
                      aria-invalid={envInvalid || undefined}
                      aria-describedby={envInvalid ? "dialog-acp-env-err" : "dialog-acp-env-hint"}
                      onChange={(e) => setEnvStr(e.target.value)}
                      onBlur={() => markTouched("env")}
                    />
                    {envInvalid ? (
                      <FieldError id="dialog-acp-env-err">{envCheck.error}</FieldError>
                    ) : (
                      <FieldDescription id="dialog-acp-env-hint">
                        {current?.acpEnvNames?.length
                          ? "Keep a name to reuse its saved value, enter KEY=VALUE to replace it, or delete the line to remove it."
                          : "Enter KEY=VALUE, one per line. VibeRouter encrypts the values and shows only the names after saving."}
                      </FieldDescription>
                    )}
                  </Field>

                  {proxySelect}
                  {advancedSection}
                </>
              ) : (
                <>
                  <Field data-invalid={urlInvalid || undefined}>
                    <FieldLabel htmlFor="dialog-url">Base URL</FieldLabel>
                    <Input
                      id="dialog-url"
                      type="text"
                      name="url"
                      value={url}
                      placeholder="https://api.example.com/v1"
                      aria-invalid={urlInvalid || undefined}
                      aria-describedby={urlInvalid ? "dialog-url-err" : urlCheck.preview ? "dialog-url-hint" : undefined}
                      onChange={(e) => setUrl(e.target.value)}
                      onBlur={() => markTouched("url")}
                    />
                    {urlInvalid ? (
                      <FieldError id="dialog-url-err">{urlCheck.error}</FieldError>
                    ) : (
                      urlCheck.preview && <FieldDescription id="dialog-url-hint">{urlCheck.preview}</FieldDescription>
                    )}
                  </Field>

                  {proxySelect}

                  <div className="flex flex-col gap-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <FieldLabel>
                        {activeKeyRows.length > 1 ? `API keys (${activeKeyRows.length})` : "API key & balance (optional)"}
                      </FieldLabel>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => {
                          const rowId = nextRowId.current++
                          setKeyRows((prev) => [
                            ...prev,
                            {
                              rowId,
                              id: "",
                              label: "",
                              hasKey: false,
                              apiKey: "",
                              remove: false,
                              balance: "",
                              balanceEdited: false,
                              spent: 0,
                            },
                          ])
                        }}
                      >
                        <Plus data-icon="inline-start" />
                        Add key
                      </Button>
                    </div>

                    <div className="flex flex-col gap-2.5">
                      {activeKeyRows.map((row, idx) => {
                        const rowBalInvalid =
                          row.balanceEdited &&
                          row.balance !== "" &&
                          !(Number(row.balance) >= 0 && Number(row.balance) <= 1e12)
                        const showLabelInput = activeKeyRows.length > 1 || row.label !== ""
                        return (
                          <div
                            key={row.rowId}
                            className="flex flex-col gap-2.5 rounded-xl border bg-muted/25 p-3"
                          >
                            {showLabelInput && (
                              <div className="flex items-center gap-2">
                                <Input
                                  id={`dialog-key-label-${row.rowId}`}
                                  type="text"
                                  maxLength={80}
                                  value={row.label}
                                  placeholder={`Key ${idx + 1} label (optional)`}
                                  aria-label={`Key ${idx + 1} label`}
                                  disabled={isBusy}
                                  onChange={(e) => {
                                    const val = e.target.value
                                    setKeyRows((prev) =>
                                      prev.map((r) => (r.rowId === row.rowId ? { ...r, label: val } : r)),
                                    )
                                  }}
                                />
                                {activeKeyRows.length > 1 && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    disabled={isBusy}
                                    aria-label={`Remove key ${row.label || idx + 1}`}
                                    title="Remove API key"
                                    onClick={() => {
                                      setKeyRows((prev) =>
                                        row.hasKey
                                          ? prev.map((r) =>
                                              r.rowId === row.rowId ? { ...r, remove: true, apiKey: "" } : r,
                                            )
                                          : prev.filter((r) => r.rowId !== row.rowId),
                                      )
                                    }}
                                  >
                                    <Trash2 />
                                  </Button>
                                )}
                              </div>
                            )}

                            <div className="grid gap-2.5 sm:grid-cols-2">
                              <Field className="gap-1">
                                <FieldLabel htmlFor={`dialog-api-key-${row.rowId}`} className="text-xs">
                                  API key
                                </FieldLabel>
                                <Input
                                  id={`dialog-api-key-${row.rowId}`}
                                  type="password"
                                  autoComplete="new-password"
                                  maxLength={8192}
                                  disabled={isBusy || (activeKeyRows.length === 1 && removeKey)}
                                  value={row.apiKey}
                                  placeholder={
                                    activeKeyRows.length === 1 && removeKey
                                      ? "Saved key will be removed on save"
                                      : row.hasKey
                                        ? "Leave blank to keep saved key"
                                        : "Enter an API key"
                                  }
                                  onChange={(e) => {
                                    const val = e.target.value
                                    setKeyRows((prev) =>
                                      prev.map((r) => (r.rowId === row.rowId ? { ...r, apiKey: val } : r)),
                                    )
                                    if (activeKeyRows.length === 1) {
                                      setApiKey(val)
                                      if (val && removeKey) setRemoveKey(false)
                                    }
                                  }}
                                />
                              </Field>

                              <Field className="gap-1" data-invalid={rowBalInvalid || undefined}>
                                <FieldLabel htmlFor={`dialog-balance-${row.rowId}`} className="text-xs">
                                  Balance USD
                                </FieldLabel>
                                <Input
                                  id={`dialog-balance-${row.rowId}`}
                                  type="number"
                                  step="any"
                                  min="0"
                                  disabled={isBusy}
                                  placeholder="No balance"
                                  value={row.balance}
                                  aria-invalid={rowBalInvalid || undefined}
                                  onChange={(e) => {
                                    const val = e.target.value
                                    setKeyRows((prev) =>
                                      prev.map((r) =>
                                        r.rowId === row.rowId
                                          ? { ...r, balance: val, balanceEdited: true }
                                          : r,
                                      ),
                                    )
                                  }}
                                />
                              </Field>
                            </div>

                            {row.spent > 0 && (
                              <p className="text-[11px] text-muted-foreground tabular-nums">
                                {formatUsd(row.spent)} spent in current balance period
                              </p>
                            )}
                          </div>
                        )
                      })}
                    </div>

                    {balanceInvalid && <FieldError>{balanceError}</FieldError>}
                    {keyLabelError && <FieldError>{keyLabelError}</FieldError>}

                    {activeKeyRows.length === 1 && activeKeyRows[0]?.hasKey && !current?.apiKeyEntries?.length && (
                      <Field orientation="horizontal">
                        <Checkbox
                          id="dialog-remove-key"
                          checked={removeKey}
                          onCheckedChange={(checked) => {
                            const next = checked === true
                            setRemoveKey(next)
                            if (next) {
                              setApiKey("")
                              setKeyRows((prev) => prev.map((r, i) => (i === 0 ? { ...r, apiKey: "" } : r)))
                            }
                          }}
                        />
                        <FieldLabel htmlFor="dialog-remove-key" className="font-normal">
                          Remove saved key
                        </FieldLabel>
                      </Field>
                    )}

                    <p className="text-xs text-muted-foreground">
                      {activeKeyRows.length > 1
                        ? "Each key tracks its own balance. Requests skip exhausted keys and fail over automatically."
                        : "Enter a balance to start counting costs from now. Clear it to hide the balance in T3 Code."}
                      {current?.hasKey && " Changing the base URL clears saved keys unless you enter replacements."}
                    </p>
                  </div>

                  {advancedSection}
                </>
              )}
            </FieldGroup>
          )}

          <DialogFooter className="items-center">
            {!isBusy && formMissingHint && (
              <span className="mr-auto text-xs text-muted-foreground">{formMissingHint}</span>
            )}
            <Button
              type="button"
              variant="outline"
              disabled={isBusy}
              title={isBusy ? "Please wait for the current action to finish" : undefined}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={!canSubmit}
              aria-busy={isBusy || undefined}
              title={isBusy ? pendingLabel : formMissingHint || undefined}
            >
              {isBusy ? (
                <>
                  <Spinner data-icon="inline-start" />
                  {pendingLabel}
                </>
              ) : (
                "Save"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
