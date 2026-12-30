import React, { useMemo, useState } from "react"
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronRight,
  ChevronsUpDown,
  Eye,
  EyeOff,
  Plus,
  X,
} from "lucide-react"
import {
  modelCache,
  names,
  type ApiKey,
  type ApiKeySpendWindow,
  type Connection,
  type Rule,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { CodeBlock, CopyButton } from "@/components/brand-icons"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

export type ApiKeyFormPayload = {
  name: string
  note: string
  enabled: boolean
  expiresAt: number | null
  spendLimitUsd: number | null
  spendWindow: ApiKeySpendWindow
  allowedModels: string[]
  allowedEndpoints: string[]
  rpmLimit: number | null
  tpmLimit: number | null
  maxTokensPerRequest: number | null
}

type ExpiryPreset = "never" | "24h" | "7d" | "30d" | "90d" | "custom"

const SPEND_PRESETS = [
  { label: "$5", value: "5" },
  { label: "$25", value: "25" },
  { label: "$100", value: "100" },
  { label: "Unlimited", value: "" },
] as const

const EXPIRY_PRESETS: { value: ExpiryPreset; label: string; ms?: number }[] = [
  { value: "never", label: "Never" },
  { value: "24h", label: "24h", ms: 24 * 3_600_000 },
  { value: "7d", label: "7d", ms: 7 * 86_400_000 },
  { value: "30d", label: "30d", ms: 30 * 86_400_000 },
  { value: "90d", label: "90d", ms: 90 * 86_400_000 },
  { value: "custom", label: "Custom" },
]

function toDatetimeLocal(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function parseOptionalNonNegFloat(raw: string, label: string, max: number): { value: number | null; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { value: null, error: "" }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num <= 0) {
    return { value: null, error: `${label} must be greater than 0.` }
  }
  if (num > max) {
    return { value: null, error: `${label} must be ${max.toLocaleString()} or less.` }
  }
  return { value: num, error: "" }
}

function parseOptionalPosInt(raw: string, label: string, max: number): { value: number | null; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { value: null, error: "" }
  const num = Number(trimmed)
  if (!Number.isInteger(num) || num <= 0) {
    return { value: null, error: `${label} must be a whole number greater than 0.` }
  }
  if (num > max) {
    return { value: null, error: `${label} must be ${max.toLocaleString()} or less.` }
  }
  return { value: num, error: "" }
}

export interface ApiKeyDialogProps {
  apiKey?: ApiKey
  endpoints: Connection[]
  rules: Rule[]
  busy: boolean
  error: string
  onClose: () => void
  onSubmit: (payload: ApiKeyFormPayload) => Promise<void>
}

export function ApiKeyDialog({
  apiKey,
  endpoints,
  rules,
  busy,
  error,
  onClose,
  onSubmit,
}: ApiKeyDialogProps) {
  const isEdit = !!apiKey
  const hasInitialAdvanced = !!(
    apiKey &&
    (apiKey.allowedEndpoints.length > 0 ||
      apiKey.rpmLimit != null ||
      apiKey.tpmLimit != null ||
      apiKey.maxTokensPerRequest != null)
  )

  const [name, setName] = useState(apiKey?.name ?? "")
  const [note, setNote] = useState(apiKey?.note ?? "")
  const [spendLimit, setSpendLimit] = useState(
    apiKey?.spendLimitUsd != null ? String(apiKey.spendLimitUsd) : "",
  )
  const [spendWindow, setSpendWindow] = useState<ApiKeySpendWindow>(apiKey?.spendWindow ?? "total")
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>(
    apiKey?.expiresAt != null ? "custom" : "never",
  )
  const [customExpiry, setCustomExpiry] = useState(
    apiKey?.expiresAt != null ? toDatetimeLocal(apiKey.expiresAt) : "",
  )
  const [allowedModels, setAllowedModels] = useState<string[]>(apiKey?.allowedModels ?? [])
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [modelQuery, setModelQuery] = useState("")
  const [allowedEndpoints, setAllowedEndpoints] = useState<string[]>(apiKey?.allowedEndpoints ?? [])
  const [rpmLimit, setRpmLimit] = useState(apiKey?.rpmLimit != null ? String(apiKey.rpmLimit) : "")
  const [tpmLimit, setTpmLimit] = useState(apiKey?.tpmLimit != null ? String(apiKey.tpmLimit) : "")
  const [maxTokensPerRequest, setMaxTokensPerRequest] = useState(
    apiKey?.maxTokensPerRequest != null ? String(apiKey.maxTokensPerRequest) : "",
  )
  const [advancedOpen, setAdvancedOpen] = useState(hasInitialAdvanced)
  const [touched, setTouched] = useState<Record<string, boolean>>({})

  const markTouched = (k: string) => setTouched(prev => (prev[k] ? prev : { ...prev, [k]: true }))

  const knownModels = useMemo(() => {
    const set = new Set<string>()
    for (const rule of rules) {
      for (const id of rule.catalog ?? []) {
        const trimmed = id.trim()
        if (trimmed) set.add(trimmed)
      }
    }
    for (const cached of modelCache.values()) {
      for (const m of cached.models) {
        const trimmed = m.id.trim()
        if (trimmed) set.add(trimmed)
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [rules])

  const trimmedModelQuery = modelQuery.trim()
  const modelNeedle = trimmedModelQuery.toLowerCase()
  const filteredModels = useMemo(() => {
    if (!modelNeedle) return knownModels
    return knownModels.filter(m => m.toLowerCase().includes(modelNeedle))
  }, [knownModels, modelNeedle])
  const canAddCustomModel =
    trimmedModelQuery.length > 0 &&
    !allowedModels.some(m => m.toLowerCase() === modelNeedle) &&
    !knownModels.some(m => m.toLowerCase() === modelNeedle)

  const toggleModel = (model: string) => {
    const trimmed = model.trim()
    if (!trimmed) return
    setAllowedModels(prev =>
      prev.includes(trimmed) ? prev.filter(m => m !== trimmed) : [...prev, trimmed],
    )
  }

  const addCustomModel = (model: string) => {
    const trimmed = model.trim()
    if (!trimmed) return
    if (!allowedModels.includes(trimmed)) {
      setAllowedModels(prev => [...prev, trimmed])
    }
    setModelQuery("")
  }

  const toggleEndpoint = (id: string) => {
    setAllowedEndpoints(prev =>
      prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id],
    )
  }

  // Validation
  const nameError = !name.trim()
    ? "Name is required."
    : name.trim().length > 80
      ? "Keep the name to 80 characters or fewer."
      : ""
  const noteError = note.trim().length > 240 ? "Keep the note to 240 characters or fewer." : ""
  const spendCheck = parseOptionalNonNegFloat(spendLimit, "Spend limit", 1_000_000)
  const rpmCheck = parseOptionalPosInt(rpmLimit, "RPM limit", 1_000_000)
  const tpmCheck = parseOptionalPosInt(tpmLimit, "TPM limit", 1_000_000_000)
  const maxTokCheck = parseOptionalPosInt(maxTokensPerRequest, "Max tokens per request", 10_000_000)

  let expiryError = ""
  let resolvedExpiresAt: number | null = null
  if (expiryPreset === "custom") {
    if (!customExpiry.trim()) {
      expiryError = "Pick an expiration date and time, or choose Never."
    } else {
      const parsed = new Date(customExpiry).getTime()
      if (!Number.isFinite(parsed)) {
        expiryError = "Enter a valid expiration date and time."
      } else if (!isEdit && parsed <= Date.now()) {
        expiryError = "Expiration date must be in the future."
      } else {
        resolvedExpiresAt = parsed
      }
    }
  } else if (expiryPreset !== "never") {
    const preset = EXPIRY_PRESETS.find(p => p.value === expiryPreset)
    if (preset?.ms) {
      resolvedExpiresAt = Date.now() + preset.ms
    }
  }

  const customExpiryInPast =
    isEdit &&
    expiryPreset === "custom" &&
    resolvedExpiresAt != null &&
    resolvedExpiresAt <= Date.now()

  const advancedHasError = !!(rpmCheck.error || tpmCheck.error || maxTokCheck.error)
  const isAdvancedExpanded = advancedOpen || advancedHasError

  let formHint = ""
  if (nameError) formHint = "Enter a key name to continue."
  else if (noteError) formHint = noteError
  else if (spendCheck.error) formHint = spendCheck.error
  else if (expiryError) formHint = expiryError
  else if (rpmCheck.error) formHint = rpmCheck.error
  else if (tpmCheck.error) formHint = tpmCheck.error
  else if (maxTokCheck.error) formHint = maxTokCheck.error

  const canSubmit = !busy && !formHint

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    setTouched({
      name: true,
      note: true,
      spendLimit: true,
      expiry: true,
      rpm: true,
      tpm: true,
      maxTok: true,
    })
    if (formHint) return
    await onSubmit({
      name: name.trim(),
      note: note.trim(),
      enabled: apiKey?.enabled ?? true,
      expiresAt: resolvedExpiresAt,
      spendLimitUsd: spendCheck.value,
      spendWindow,
      allowedModels,
      allowedEndpoints,
      rpmLimit: rpmCheck.value,
      tpmLimit: tpmCheck.value,
      maxTokensPerRequest: maxTokCheck.value,
    })
  }

  const nameInvalid = touched.name && !!nameError
  const noteInvalid = touched.note && !!noteError
  const spendInvalid = touched.spendLimit && !!spendCheck.error
  const expiryInvalid = touched.expiry && !!expiryError
  const rpmInvalid = touched.rpm && !!rpmCheck.error
  const tpmInvalid = touched.tpm && !!tpmCheck.error
  const maxTokInvalid = touched.maxTok && !!maxTokCheck.error

  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
        showCloseButton={!busy}
        onEscapeKeyDown={e => {
          if (busy) e.preventDefault()
        }}
        onInteractOutside={e => {
          if (busy) e.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit API key" : "Create API key"}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? `Update limits and access rules for ${apiKey.name} (${apiKey.prefix}…). Clear a field to remove its limit.`
              : "Generate a managed relay key with optional budget, expiration, model, and rate limits."}
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={e => void handleSubmit(e)} className="flex flex-col gap-5">
          {error && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <FieldGroup className="gap-4">
            <Field data-invalid={nameInvalid || undefined}>
              <div className="flex items-center justify-between gap-2">
                <FieldLabel htmlFor="api-key-name">Name</FieldLabel>
                <span
                  className={cn(
                    "text-xs tabular-nums",
                    name.length >= 75 ? "font-medium text-warning-foreground" : "text-muted-foreground",
                  )}
                >
                  {name.length}/80
                </span>
              </div>
              <Input
                id="api-key-name"
                autoFocus
                maxLength={80}
                value={name}
                disabled={busy}
                placeholder="e.g. Cursor laptop, CI bot, Shared team key"
                aria-invalid={nameInvalid || undefined}
                aria-describedby={nameInvalid ? "api-key-name-err" : undefined}
                onChange={e => setName(e.target.value)}
                onBlur={() => markTouched("name")}
              />
              {nameInvalid && <FieldError id="api-key-name-err">{nameError}</FieldError>}
            </Field>

            <Field data-invalid={noteInvalid || undefined}>
              <div className="flex items-center justify-between gap-2">
                <FieldLabel htmlFor="api-key-note">Note (optional)</FieldLabel>
                <span
                  className={cn(
                    "text-xs tabular-nums",
                    note.length >= 220 ? "font-medium text-warning-foreground" : "text-muted-foreground",
                  )}
                >
                  {note.length}/240
                </span>
              </div>
              <Input
                id="api-key-note"
                maxLength={240}
                value={note}
                disabled={busy}
                placeholder="Who or what uses this key"
                aria-invalid={noteInvalid || undefined}
                aria-describedby={noteInvalid ? "api-key-note-err" : undefined}
                onChange={e => setNote(e.target.value)}
                onBlur={() => markTouched("note")}
              />
              {noteInvalid && <FieldError id="api-key-note-err">{noteError}</FieldError>}
            </Field>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_auto]">
              <Field data-invalid={spendInvalid || undefined}>
                <FieldLabel htmlFor="api-key-spend">Spend limit (USD)</FieldLabel>
                <Input
                  id="api-key-spend"
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  disabled={busy}
                  value={spendLimit}
                  placeholder="Unlimited"
                  className="tabular-nums"
                  aria-invalid={spendInvalid || undefined}
                  aria-describedby={spendInvalid ? "api-key-spend-err" : undefined}
                  onChange={e => setSpendLimit(e.target.value)}
                  onBlur={() => markTouched("spendLimit")}
                />
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {SPEND_PRESETS.map(preset => {
                    const active = spendLimit.trim() === preset.value
                    return (
                      <Button
                        key={preset.label}
                        type="button"
                        variant={active ? "secondary" : "outline"}
                        size="xs"
                        disabled={busy}
                        onClick={() => {
                          setSpendLimit(preset.value)
                          markTouched("spendLimit")
                        }}
                      >
                        {preset.label}
                      </Button>
                    )
                  })}
                </div>
                {spendInvalid && <FieldError id="api-key-spend-err">{spendCheck.error}</FieldError>}
              </Field>

              <Field>
                <FieldLabel>Spend window</FieldLabel>
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  spacing={0}
                  aria-label="Spend window"
                  value={spendWindow}
                  onValueChange={v => {
                    if (v === "total" || v === "daily" || v === "monthly") setSpendWindow(v)
                  }}
                >
                  <ToggleGroupItem value="total" disabled={busy} className="px-2.5">
                    Total
                  </ToggleGroupItem>
                  <ToggleGroupItem value="daily" disabled={busy} className="px-2.5">
                    Daily
                  </ToggleGroupItem>
                  <ToggleGroupItem value="monthly" disabled={busy} className="px-2.5">
                    Monthly
                  </ToggleGroupItem>
                </ToggleGroup>
                <FieldDescription className="text-xs">
                  {spendWindow === "daily"
                    ? "Resets daily (UTC)"
                    : spendWindow === "monthly"
                      ? "Resets monthly (UTC)"
                      : "Lifetime cap"}
                </FieldDescription>
              </Field>
            </div>

            <Field data-invalid={expiryInvalid || undefined}>
              <FieldLabel>Expiration</FieldLabel>
              <div className="flex flex-wrap items-center gap-2">
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  spacing={0}
                  aria-label="Expiration preset"
                  value={expiryPreset}
                  onValueChange={v => {
                    if (!v) return
                    const next = v as ExpiryPreset
                    setExpiryPreset(next)
                    if (next === "custom" && !customExpiry) {
                      setCustomExpiry(toDatetimeLocal(Date.now() + 30 * 86_400_000))
                    }
                    markTouched("expiry")
                  }}
                >
                  {EXPIRY_PRESETS.map(p => (
                    <ToggleGroupItem key={p.value} value={p.value} disabled={busy} className="px-2.5">
                      {p.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </div>
              {expiryPreset === "custom" && (
                <div className="pt-1.5">
                  <Input
                    id="api-key-expires"
                    type="datetime-local"
                    disabled={busy}
                    value={customExpiry}
                    aria-invalid={expiryInvalid || undefined}
                    aria-describedby={expiryInvalid ? "api-key-expiry-err" : undefined}
                    onChange={e => setCustomExpiry(e.target.value)}
                    onBlur={() => markTouched("expiry")}
                  />
                </div>
              )}
              {expiryInvalid ? (
                <FieldError id="api-key-expiry-err">{expiryError}</FieldError>
              ) : customExpiryInPast ? (
                <FieldDescription className="text-xs text-warning-foreground">
                  This expiration time is in the past. The key stays marked expired until updated.
                </FieldDescription>
              ) : expiryPreset !== "never" && expiryPreset !== "custom" && resolvedExpiresAt ? (
                <FieldDescription className="text-xs tabular-nums">
                  Expires {new Date(resolvedExpiresAt).toLocaleString()}
                </FieldDescription>
              ) : null}
            </Field>

            <Field>
              <div className="flex items-center justify-between gap-2">
                <FieldLabel htmlFor="api-key-models-trigger">Allowed models</FieldLabel>
                {allowedModels.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    onClick={() => setAllowedModels([])}
                  >
                    Clear all
                  </Button>
                )}
              </div>

              <Popover open={modelPickerOpen} onOpenChange={setModelPickerOpen}>
                <PopoverTrigger asChild>
                  <Button
                    id="api-key-models-trigger"
                    type="button"
                    variant="outline"
                    role="combobox"
                    aria-expanded={modelPickerOpen}
                    disabled={busy}
                    className="w-full justify-between font-normal"
                  >
                    <span className="truncate text-left text-muted-foreground">
                      {allowedModels.length === 0
                        ? "All models allowed (click to restrict)…"
                        : `${allowedModels.length} ${allowedModels.length === 1 ? "pattern" : "patterns"} selected…`}
                    </span>
                    <ChevronsUpDown data-icon="inline-end" className="text-muted-foreground" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  align="start"
                  className="w-(--radix-popover-trigger-width) min-w-72 p-0"
                >
                  <Command shouldFilter={false}>
                    <CommandInput
                      placeholder="Search models or type wildcard (e.g. gpt-5*)…"
                      value={modelQuery}
                      onValueChange={setModelQuery}
                      onKeyDown={e => {
                        if (e.key === "Enter" && canAddCustomModel) {
                          e.preventDefault()
                          addCustomModel(trimmedModelQuery)
                        }
                      }}
                    />
                    <CommandList className="max-h-56 overflow-y-auto">
                      {filteredModels.length === 0 && !canAddCustomModel ? (
                        <CommandEmpty className="py-5 text-xs text-muted-foreground">
                          Type a model ID or wildcard pattern (e.g. claude-sonnet-*)
                        </CommandEmpty>
                      ) : (
                        <>
                          {canAddCustomModel && (
                            <CommandGroup heading="Add pattern">
                              <CommandItem
                                value={"__add__" + trimmedModelQuery}
                                onSelect={() => addCustomModel(trimmedModelQuery)}
                              >
                                <Plus className="size-3.5 shrink-0" />
                                <span className="min-w-0 flex-1 truncate font-mono text-xs">
                                  Add &ldquo;{trimmedModelQuery}&rdquo;
                                </span>
                              </CommandItem>
                            </CommandGroup>
                          )}
                          {filteredModels.length > 0 && (
                            <CommandGroup heading="Known models">
                              {filteredModels.map(opt => {
                                const selected = allowedModels.includes(opt)
                                return (
                                  <CommandItem
                                    key={opt}
                                    value={opt}
                                    data-checked={selected}
                                    onSelect={() => toggleModel(opt)}
                                  >
                                    <Check
                                      className={cn(
                                        "size-3.5 shrink-0",
                                        selected ? "opacity-100" : "opacity-0",
                                      )}
                                    />
                                    <span className="min-w-0 flex-1 truncate font-mono text-xs">
                                      {opt}
                                    </span>
                                  </CommandItem>
                                )
                              })}
                            </CommandGroup>
                          )}
                        </>
                      )}
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>

              {allowedModels.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-1.5">
                  {allowedModels.map(pattern => (
                    <Badge
                      key={pattern}
                      variant="secondary"
                      className="gap-1.5 pr-1 font-mono text-xs"
                    >
                      <span>{pattern}</span>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Remove ${pattern}`}
                        onClick={() => toggleModel(pattern)}
                        className="inline-flex size-4 items-center justify-center rounded-full hover:bg-foreground/15"
                      >
                        <X className="size-3" />
                      </button>
                    </Badge>
                  ))}
                </div>
              ) : (
                <FieldDescription className="text-xs">
                  Empty allows every model. Supports exact IDs or wildcards like{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                    claude-sonnet-*
                  </code>
                  .
                </FieldDescription>
              )}
            </Field>

            <Collapsible
              open={isAdvancedExpanded}
              onOpenChange={setAdvancedOpen}
              className="flex flex-col gap-3"
            >
              <CollapsibleTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-ml-2 w-fit text-muted-foreground"
                >
                  <ChevronRight
                    data-icon="inline-start"
                    className={cn("transition-transform", isAdvancedExpanded && "rotate-90")}
                  />
                  Advanced limits
                  {(allowedEndpoints.length > 0 || rpmLimit || tpmLimit || maxTokensPerRequest) && (
                    <Badge variant="secondary" className="ml-1 tabular-nums">
                      Configured
                    </Badge>
                  )}
                </Button>
              </CollapsibleTrigger>

              <CollapsibleContent className="flex flex-col gap-4 rounded-2xl border bg-muted/30 p-3.5">
                <Field>
                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel>Allowed API endpoints</FieldLabel>
                    {allowedEndpoints.length > 0 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() => setAllowedEndpoints([])}
                      >
                        Allow all
                      </Button>
                    )}
                  </div>
                  {endpoints.length === 0 ? (
                    <FieldDescription className="text-xs">
                      No custom API endpoints configured yet. When empty, all endpoints are allowed.
                    </FieldDescription>
                  ) : (
                    <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                      {endpoints.map(ep => {
                        const checked = allowedEndpoints.includes(ep.id)
                        const inputId = `api-key-ep-${ep.id}`
                        return (
                          <label
                            key={ep.id}
                            htmlFor={inputId}
                            className="flex cursor-pointer items-center gap-2 rounded-lg border bg-background px-2.5 py-2 text-sm transition-colors hover:bg-muted/60"
                          >
                            <Checkbox
                              id={inputId}
                              checked={checked}
                              disabled={busy}
                              onCheckedChange={() => toggleEndpoint(ep.id)}
                            />
                            <span className="min-w-0 flex-1 truncate font-medium">{ep.label}</span>
                            <span className="shrink-0 text-[11px] text-muted-foreground">
                              {names[ep.provider]}
                            </span>
                          </label>
                        )
                      })}
                    </div>
                  )}
                  {endpoints.length > 0 && (
                    <FieldDescription className="text-xs">
                      Leave all unchecked to allow routing to any endpoint and subscription.
                    </FieldDescription>
                  )}
                </Field>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field data-invalid={rpmInvalid || undefined}>
                    <FieldLabel htmlFor="api-key-rpm">Requests / min</FieldLabel>
                    <Input
                      id="api-key-rpm"
                      type="number"
                      min="1"
                      step="1"
                      inputMode="numeric"
                      disabled={busy}
                      value={rpmLimit}
                      placeholder="Unlimited"
                      className="tabular-nums"
                      aria-invalid={rpmInvalid || undefined}
                      onChange={e => setRpmLimit(e.target.value)}
                      onBlur={() => markTouched("rpm")}
                    />
                    {rpmInvalid && <FieldError>{rpmCheck.error}</FieldError>}
                  </Field>

                  <Field data-invalid={tpmInvalid || undefined}>
                    <FieldLabel htmlFor="api-key-tpm">Tokens / min</FieldLabel>
                    <Input
                      id="api-key-tpm"
                      type="number"
                      min="1"
                      step="1"
                      inputMode="numeric"
                      disabled={busy}
                      value={tpmLimit}
                      placeholder="Unlimited"
                      className="tabular-nums"
                      aria-invalid={tpmInvalid || undefined}
                      onChange={e => setTpmLimit(e.target.value)}
                      onBlur={() => markTouched("tpm")}
                    />
                    {tpmInvalid && <FieldError>{tpmCheck.error}</FieldError>}
                  </Field>

                  <Field data-invalid={maxTokInvalid || undefined}>
                    <FieldLabel htmlFor="api-key-max-tok">Max tokens / req</FieldLabel>
                    <Input
                      id="api-key-max-tok"
                      type="number"
                      min="1"
                      step="1"
                      inputMode="numeric"
                      disabled={busy}
                      value={maxTokensPerRequest}
                      placeholder="Unlimited"
                      className="tabular-nums"
                      aria-invalid={maxTokInvalid || undefined}
                      onChange={e => setMaxTokensPerRequest(e.target.value)}
                      onBlur={() => markTouched("maxTok")}
                    />
                    {maxTokInvalid && <FieldError>{maxTokCheck.error}</FieldError>}
                  </Field>
                </div>
              </CollapsibleContent>
            </Collapsible>
          </FieldGroup>

          <DialogFooter className="items-center">
            {!busy && formHint && (
              <span className="mr-auto text-xs text-muted-foreground">{formHint}</span>
            )}
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit} aria-busy={busy || undefined}>
              {busy ? (
                <>
                  <Spinner data-icon="inline-start" />
                  {isEdit ? "Saving…" : "Creating…"}
                </>
              ) : isEdit ? (
                "Save changes"
              ) : (
                "Create key"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export interface ApiKeySecretDialogProps {
  keyName: string
  secret: string
  rotated?: boolean
  port: number
  onClose: () => void
}

export function ApiKeySecretDialog({
  keyName,
  secret,
  rotated = false,
  port,
  onClose,
}: ApiKeySecretDialogProps) {
  const [revealed, setRevealed] = useState(true)
  const baseUrl = `http://127.0.0.1:${port}`
  const masked =
    secret.length > 14 ? `${secret.slice(0, 10)}${"•".repeat(Math.min(28, secret.length - 14))}${secret.slice(-4)}` : "•".repeat(secret.length)

  const openaiSnippet = `export OPENAI_API_KEY="${secret}"
export OPENAI_BASE_URL="${baseUrl}/v1"

curl ${baseUrl}/v1/chat/completions \\
  -H "Authorization: Bearer ${secret}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-5","messages":[{"role":"user","content":"Hello"}]}'`

  const anthropicSnippet = `export ANTHROPIC_API_KEY="${secret}"
export ANTHROPIC_BASE_URL="${baseUrl}"

curl ${baseUrl}/v1/messages \\
  -H "x-api-key: ${secret}" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"claude-sonnet-4-5","max_tokens":128,"messages":[{"role":"user","content":"Hello"}]}'`

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent
        className="max-h-[90vh] overflow-x-hidden overflow-y-auto sm:max-w-xl"
        onEscapeKeyDown={e => e.preventDefault()}
        onInteractOutside={e => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{rotated ? "Key rotated" : "API key created"}</DialogTitle>
          <DialogDescription>
            Copy the secret for <strong className="font-medium text-foreground">{keyName}</strong>{" "}
            now before closing this dialog.
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-4">
          <Alert className="border-warning/40 bg-warning/10 text-warning-foreground *:data-[slot=alert-description]:text-warning-foreground/90">
            <AlertTriangle />
            <AlertTitle>Save this key now</AlertTitle>
            <AlertDescription>
              Copy this secret to configure your client. It is stored encrypted and can be copied
              again anytime from the Keys table.
            </AlertDescription>
          </Alert>

          <div className="flex min-w-0 items-center gap-2 rounded-2xl border bg-muted/50 p-3">
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-foreground select-all">
              {revealed ? secret : masked}
            </code>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0"
              aria-label={revealed ? "Mask API key" : "Reveal API key"}
              title={revealed ? "Mask API key" : "Reveal API key"}
              onClick={() => setRevealed(v => !v)}
            >
              {revealed ? <EyeOff /> : <Eye />}
            </Button>
            <CopyButton text={secret} label="Copy key" variant="secondary" size="xs" className="shrink-0" />
          </div>

          <div className="flex min-w-0 flex-col gap-2">
            <h4 className="text-sm font-medium text-foreground">Quick setup</h4>
            <Tabs defaultValue="openai" className="min-w-0 gap-3">
              <TabsList>
                <TabsTrigger value="openai" className="px-3">
                  OpenAI / Codex
                </TabsTrigger>
                <TabsTrigger value="anthropic" className="px-3">
                  Anthropic / Claude
                </TabsTrigger>
              </TabsList>
              <TabsContent value="openai" className="min-w-0">
                <CodeBlock code={openaiSnippet} />
              </TabsContent>
              <TabsContent value="anthropic" className="min-w-0">
                <CodeBlock code={anthropicSnippet} />
              </TabsContent>
            </Tabs>
          </div>
        </div>

        <DialogFooter>
          <Button type="button" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
