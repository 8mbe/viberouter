import React, { useEffect, useRef, useState } from "react"
import { Plus, RotateCcw, Trash2, X } from "lucide-react"
import { cn } from "@/lib/utils"
import {
  DEFAULT_LOG_SETTINGS,
  formatError,
  isDefaultLogSettings,
  mergeLogSettings,
  names,
  validateIgnoredPath,
  type Connection,
  type LogSettings,
  type LogStatusFilter,
} from "@/lib/types"
import { EndpointIcon, ProviderIcon } from "@/components/brand-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

type SectionKey = "general" | "types" | "providers" | "apis" | "paths"
type StatusState = { text: string; kind: "ok" | "error" | "saving" }

export function LogSettingsPanel({
  settings,
  endpoints,
  logCount,
  save,
  clearLogs,
  openAPIs,
}: {
  settings: LogSettings
  endpoints: Connection[]
  logCount: number
  save: (next: LogSettings) => Promise<void>
  clearLogs: () => Promise<void>
  openAPIs: () => void
}) {
  const [pendingKey, setPendingKey] = useState<string>()
  const [statusBySection, setStatusBySection] = useState<Partial<Record<SectionKey, StatusState>>>({})
  const [draftMax, setDraftMax] = useState(String(settings.maxEntries))
  const [maxError, setMaxError] = useState("")
  const [pathInput, setPathInput] = useState("")
  const [pathError, setPathError] = useState("")
  const timers = useRef<Partial<Record<SectionKey, number>>>({})

  useEffect(() => {
    setDraftMax(String(settings.maxEntries))
    setMaxError("")
  }, [settings.maxEntries])

  useEffect(() => () => {
    Object.values(timers.current).forEach(t => window.clearTimeout(t))
  }, [])

  function setSectionStatus(section: SectionKey, text: string, kind: "ok" | "error" | "saving") {
    setStatusBySection(prev => ({ ...prev, [section]: { text, kind } }))
    window.clearTimeout(timers.current[section])
    if (kind === "ok") {
      timers.current[section] = window.setTimeout(() => {
        setStatusBySection(prev => {
          if (prev[section]?.kind !== "ok") return prev
          const copy = { ...prev }
          delete copy[section]
          return copy
        })
      }, 2500)
    }
  }

  async function apply(key: string, section: SectionKey, next: LogSettings, okText = "Saved") {
    if (pendingKey) return
    setPendingKey(key)
    setSectionStatus(section, "Saving…", "saving")
    try {
      await save(next)
      setSectionStatus(section, okText, "ok")
    } catch (e) {
      setSectionStatus(section, formatError(e, "save log settings"), "error")
    } finally {
      setPendingKey(undefined)
    }
  }

  async function handleClearLogs() {
    if (pendingKey || logCount === 0) return
    setPendingKey("clear-logs")
    setSectionStatus("general", "Clearing…", "saving")
    try {
      await clearLogs()
      setSectionStatus("general", "Logs cleared", "ok")
    } catch (e) {
      setSectionStatus("general", formatError(e, "clear request logs"), "error")
    } finally {
      setPendingKey(undefined)
    }
  }

  function handleResetDefaults() {
    if (pendingKey || isDefaultLogSettings(settings)) return
    void apply("reset", "general", mergeLogSettings(DEFAULT_LOG_SETTINGS), "Defaults restored")
  }

  function handleApplyCustomMax(e: React.FormEvent) {
    e.preventDefault()
    if (pendingKey) return
    const trimmed = draftMax.trim()
    if (!/^\d+$/.test(trimmed)) {
      setMaxError("Enter a whole number between 10 and 2000.")
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed < 10 || parsed > 2000) {
      setMaxError("History limit must be between 10 and 2000.")
      return
    }
    setMaxError("")
    if (parsed === settings.maxEntries) return
    void apply("max-custom", "general", { ...settings, maxEntries: parsed })
  }

  function toggleProvider(provider: string, ignore: boolean) {
    const has = settings.ignoredProviders.includes(provider)
    if (has === ignore) return
    const ignoredProviders = ignore
      ? [...settings.ignoredProviders, provider]
      : settings.ignoredProviders.filter(p => p !== provider)
    void apply(`provider:${provider}:${ignore}`, "providers", { ...settings, ignoredProviders })
  }

  function toggleApi(id: string, ignore: boolean) {
    const has = settings.ignoredApis.includes(id)
    if (has === ignore) return
    const ignoredApis = ignore
      ? [...settings.ignoredApis, id]
      : settings.ignoredApis.filter(item => item !== id)
    void apply(`api:${id}:${ignore}`, "apis", { ...settings, ignoredApis })
  }

  function handleAddPath(e: React.FormEvent) {
    e.preventDefault()
    if (pendingKey) return
    const err = validateIgnoredPath(pathInput, settings.ignoredPaths)
    if (err) {
      setPathError(err)
      return
    }
    const cleaned = pathInput.trim()
    setPathError("")
    setPathInput("")
    void apply("path-add", "paths", { ...settings, ignoredPaths: [...settings.ignoredPaths, cleaned] })
  }

  function handleRemovePath(path: string) {
    if (pendingKey) return
    setPathError("")
    void apply("path-rm:" + path, "paths", {
      ...settings,
      ignoredPaths: settings.ignoredPaths.filter(item => item !== path),
    })
  }

  function renderSectionStatus(section: SectionKey) {
    const status = statusBySection[section]
    if (!status) return null
    if (status.kind === "ok") {
      return (
        <Badge variant="success" role="status">
          {status.text}
        </Badge>
      )
    }
    if (status.kind === "saving") {
      return (
        <Badge variant="secondary" role="status">
          <Spinner data-icon="inline-start" />
          {status.text}
        </Badge>
      )
    }
    return null
  }

  function renderSectionError(section: SectionKey) {
    const status = statusBySection[section]
    if (status?.kind !== "error") return null
    return (
      <Alert variant="destructive">
        <AlertDescription>{status.text}</AlertDescription>
      </Alert>
    )
  }

  const maxPresets = [50, 200, 500, 1000] as const
  const statusOptions: { value: LogStatusFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "errors", label: "Errors only" },
    { value: "success", label: "Success only" },
  ]
  const requestTypes: {
    key: "logRequests" | "logCountTokens" | "logModels" | "logSubscriptions"
    title: string
    desc: string
  }[] = [
    {
      key: "logRequests",
      title: "Model requests",
      desc: "Relayed /v1/chat/completions, /v1/responses, and /v1/messages calls.",
    },
    {
      key: "logCountTokens",
      title: "Token counts",
      desc: "/v1/messages/count_tokens requests.",
    },
    {
      key: "logModels",
      title: "Model catalog",
      desc: "/v1/models listings and background model refreshes.",
    },
    {
      key: "logSubscriptions",
      title: "Subscriptions",
      desc: "Direct Claude Code and ChatGPT subscription traffic.",
    },
  ]
  const providerRows: {
    id: "claude" | "codex" | "openai" | "anthropic" | "acp"
    title: string
    desc: string
  }[] = [
    { id: "claude", title: "Claude Code", desc: "Direct Claude subscription requests" },
    { id: "codex", title: "Codex", desc: "Direct ChatGPT subscription requests" },
    { id: "openai", title: "OpenAI APIs", desc: "All OpenAI-compatible API endpoints and catalog" },
    { id: "anthropic", title: "Anthropic APIs", desc: "All Anthropic-compatible API endpoints and catalog" },
    { id: "acp", title: "ACP agents", desc: "Local ACP agent endpoints and catalog" },
  ]

  const presetValue = maxPresets.includes(settings.maxEntries as (typeof maxPresets)[number])
    ? String(settings.maxEntries)
    : ""

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-tight">Request logs</h2>
          <p className="text-sm text-muted-foreground">
            Control which incoming requests are kept in memory for the Logs view.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={logCount === 0 || !!pendingKey}
            aria-busy={pendingKey === "clear-logs" || undefined}
            onClick={() => void handleClearLogs()}
          >
            {pendingKey === "clear-logs" ? (
              <>
                <Spinner data-icon="inline-start" />
                Clearing…
              </>
            ) : (
              <>
                <Trash2 data-icon="inline-start" />
                Clear logs
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isDefaultLogSettings(settings) || !!pendingKey}
            aria-busy={pendingKey === "reset" || undefined}
            onClick={handleResetDefaults}
          >
            {pendingKey === "reset" ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <RotateCcw data-icon="inline-start" />
            )}
            Reset defaults
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle>Capture &amp; retention</CardTitle>
            {renderSectionStatus("general")}
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {renderSectionError("general")}

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium">Logging detail</span>
              <span className="text-xs text-muted-foreground">
                {!settings.enabled
                  ? "Paused — no new requests are recorded."
                  : settings.detailLevel === "minimal"
                    ? "Minimal info — time, provider, model, path, status, and latency only."
                    : "All info — includes TTFT, TPS, token usage, cost, and latency breakdown."}
              </span>
            </div>
            <ToggleGroup
              type="single"
              variant="outline"
              spacing={0}
              size="sm"
              aria-label="Logging detail"
              value={!settings.enabled ? "off" : settings.detailLevel}
              onValueChange={v => {
                if (v === "off") {
                  if (!settings.enabled) return
                  void apply("mode:off", "general", { ...settings, enabled: false })
                } else if (v === "minimal" || v === "detailed") {
                  if (settings.enabled && settings.detailLevel === v) return
                  void apply("mode:" + v, "general", {
                    ...settings,
                    enabled: true,
                    detailLevel: v,
                  })
                }
              }}
            >
              <ToggleGroupItem
                value="off"
                disabled={!!pendingKey}
                aria-busy={pendingKey === "mode:off" || undefined}
              >
                {pendingKey === "mode:off" && <Spinner data-icon="inline-start" />}
                No logs
              </ToggleGroupItem>
              <ToggleGroupItem
                value="minimal"
                disabled={!!pendingKey}
                aria-busy={pendingKey === "mode:minimal" || undefined}
              >
                {pendingKey === "mode:minimal" && <Spinner data-icon="inline-start" />}
                Minimal info
              </ToggleGroupItem>
              <ToggleGroupItem
                value="detailed"
                disabled={!!pendingKey}
                aria-busy={pendingKey === "mode:detailed" || undefined}
              >
                {pendingKey === "mode:detailed" && <Spinner data-icon="inline-start" />}
                All info
              </ToggleGroupItem>
            </ToggleGroup>
          </div>

          <Separator />

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium">Status codes</span>
              <span className="text-xs text-muted-foreground">
                {settings.statusFilter === "errors"
                  ? "Only record error responses (HTTP 400 and above)."
                  : settings.statusFilter === "success"
                    ? "Only record successful responses (HTTP below 400)."
                    : "Record all HTTP status codes."}
              </span>
            </div>
            <ToggleGroup
              type="single"
              variant="outline"
              spacing={0}
              size="sm"
              value={settings.statusFilter}
              aria-label="Logged status codes"
              onValueChange={v => {
                if (!v || v === settings.statusFilter) return
                void apply("status:" + v, "general", {
                  ...settings,
                  statusFilter: v as LogStatusFilter,
                })
              }}
            >
              {statusOptions.map(opt => (
                <ToggleGroupItem
                  key={opt.value}
                  value={opt.value}
                  disabled={!!pendingKey}
                  aria-busy={pendingKey === "status:" + opt.value || undefined}
                >
                  {pendingKey === "status:" + opt.value && <Spinner data-icon="inline-start" />}
                  {opt.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <Separator />

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium">History limit</span>
                <span className="text-xs text-muted-foreground">
                  Keep 10 to 2,000 most recent entries in memory.
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <ToggleGroup
                  type="single"
                  variant="outline"
                  spacing={0}
                  size="sm"
                  value={presetValue}
                  aria-label="History limit presets"
                  onValueChange={v => {
                    if (!v) return
                    const preset = Number(v)
                    setMaxError("")
                    if (settings.maxEntries === preset) return
                    void apply("max:" + preset, "general", { ...settings, maxEntries: preset })
                  }}
                >
                  {maxPresets.map(preset => (
                    <ToggleGroupItem
                      key={preset}
                      value={String(preset)}
                      disabled={!!pendingKey}
                      aria-busy={pendingKey === "max:" + preset || undefined}
                    >
                      {pendingKey === "max:" + preset && <Spinner data-icon="inline-start" />}
                      {preset}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                <form className="flex items-center gap-2" noValidate onSubmit={handleApplyCustomMax}>
                  <Input
                    type="number"
                    min={10}
                    max={2000}
                    step={1}
                    aria-label="Custom history limit"
                    className="h-7 w-24 tabular-nums"
                    disabled={!!pendingKey}
                    value={draftMax}
                    aria-invalid={!!maxError || undefined}
                    aria-describedby={maxError ? "log-history-limit-error" : undefined}
                    onChange={e => {
                      setDraftMax(e.target.value)
                      if (maxError) setMaxError("")
                    }}
                  />
                  <Button
                    type="submit"
                    variant="outline"
                    size="sm"
                    disabled={!!pendingKey || draftMax.trim() === String(settings.maxEntries)}
                    aria-busy={pendingKey === "max-custom" || undefined}
                  >
                    {pendingKey === "max-custom" ? (
                      <>
                        <Spinner data-icon="inline-start" />
                        Saving…
                      </>
                    ) : (
                      "Apply"
                    )}
                  </Button>
                </form>
              </div>
            </div>
            {maxError && <FieldError id="log-history-limit-error">{maxError}</FieldError>}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle>What to log</CardTitle>
            {renderSectionStatus("types")}
          </div>
          {!settings.enabled && (
            <CardAction>
              <Badge variant="secondary">Applied when logging resumes</Badge>
            </CardAction>
          )}
        </CardHeader>
        <CardContent className={cn("flex flex-col gap-4", !settings.enabled && "opacity-60")}>
          {renderSectionError("types")}
          {requestTypes.map((item, idx) => (
            <React.Fragment key={item.key}>
              {idx > 0 && <Separator />}
              <div className="flex items-center justify-between gap-4">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-medium">{item.title}</span>
                  <span className="text-xs text-muted-foreground">{item.desc}</span>
                </div>
                <Switch
                  checked={settings[item.key]}
                  disabled={!!pendingKey}
                  aria-label={item.title}
                  onCheckedChange={checked => {
                    if (settings[item.key] === checked) return
                    void apply(`type:${item.key}:${checked}`, "types", {
                      ...settings,
                      [item.key]: checked,
                    })
                  }}
                />
              </div>
            </React.Fragment>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle>Providers to ignore</CardTitle>
            {renderSectionStatus("providers")}
          </div>
          <CardDescription>Exclude all requests from specific provider sources.</CardDescription>
        </CardHeader>
        <CardContent className={cn("flex flex-col gap-4", !settings.enabled && "opacity-60")}>
          {renderSectionError("providers")}
          {providerRows.map((row, idx) => {
            const ignored = settings.ignoredProviders.includes(row.id)
            return (
              <React.Fragment key={row.id}>
                {idx > 0 && <Separator />}
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <ProviderIcon p={row.id} />
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate text-sm font-medium">{row.title}</span>
                      <span className="truncate text-xs text-muted-foreground">{row.desc}</span>
                    </div>
                  </div>
                  <ToggleGroup
                    type="single"
                    variant="outline"
                    spacing={0}
                    size="sm"
                    value={ignored ? "ignore" : "log"}
                    aria-label={`${row.title} logging`}
                    onValueChange={v => {
                      if (!v) return
                      toggleProvider(row.id, v === "ignore")
                    }}
                  >
                    <ToggleGroupItem
                      value="log"
                      disabled={!!pendingKey}
                      aria-busy={pendingKey === `provider:${row.id}:false` || undefined}
                    >
                      {pendingKey === `provider:${row.id}:false` && <Spinner data-icon="inline-start" />}
                      Log
                    </ToggleGroupItem>
                    <ToggleGroupItem
                      value="ignore"
                      disabled={!!pendingKey}
                      aria-busy={pendingKey === `provider:${row.id}:true` || undefined}
                    >
                      {pendingKey === `provider:${row.id}:true` && <Spinner data-icon="inline-start" />}
                      Ignore
                    </ToggleGroupItem>
                  </ToggleGroup>
                </div>
              </React.Fragment>
            )
          })}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle>API endpoints to ignore</CardTitle>
            {renderSectionStatus("apis")}
          </div>
          <CardDescription>Exclude requests sent to individual API endpoints.</CardDescription>
          {endpoints.length > 0 && (
            <CardAction>
              <Button type="button" variant="outline" size="sm" onClick={openAPIs}>
                Manage APIs
              </Button>
            </CardAction>
          )}
        </CardHeader>
        <CardContent className={cn("flex flex-col gap-4", !settings.enabled && "opacity-60")}>
          {renderSectionError("apis")}
          {endpoints.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-sm text-muted-foreground">No API endpoints configured yet.</span>
              <Button type="button" variant="outline" size="sm" onClick={openAPIs}>
                Open APIs
              </Button>
            </div>
          ) : (
            endpoints.map((endpoint, idx) => {
              const ignored = settings.ignoredApis.includes(endpoint.id)
              const ignoredByProvider = settings.ignoredProviders.includes(endpoint.provider)
              return (
                <React.Fragment key={endpoint.id}>
                  {idx > 0 && <Separator />}
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex min-w-0 items-center gap-3">
                      <EndpointIcon endpoint={endpoint} />
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium">{endpoint.label}</span>
                          {ignoredByProvider && (
                            <Badge variant="warning">Ignored by provider rule</Badge>
                          )}
                        </div>
                        <span className="truncate text-xs text-muted-foreground">
                          {endpoint.url || `${names[endpoint.provider]} compatible API`}
                        </span>
                      </div>
                    </div>
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      spacing={0}
                      size="sm"
                      value={ignored ? "ignore" : "log"}
                      aria-label={`${endpoint.label} logging`}
                      onValueChange={v => {
                        if (!v) return
                        toggleApi(endpoint.id, v === "ignore")
                      }}
                    >
                      <ToggleGroupItem
                        value="log"
                        disabled={!!pendingKey}
                        aria-busy={pendingKey === `api:${endpoint.id}:false` || undefined}
                      >
                        {pendingKey === `api:${endpoint.id}:false` && <Spinner data-icon="inline-start" />}
                        Log
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="ignore"
                        disabled={!!pendingKey}
                        aria-busy={pendingKey === `api:${endpoint.id}:true` || undefined}
                      >
                        {pendingKey === `api:${endpoint.id}:true` && <Spinner data-icon="inline-start" />}
                        Ignore
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                </React.Fragment>
              )
            })
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle>Ignored paths</CardTitle>
            {renderSectionStatus("paths")}
          </div>
          <CardDescription>
            Skip requests matching exact paths or prefix wildcards ending with{" "}
            <code className="font-mono text-xs">*</code>.
          </CardDescription>
          <CardAction>
            <Badge variant="outline">{settings.ignoredPaths.length} / 50</Badge>
          </CardAction>
        </CardHeader>
        <CardContent className={cn("flex flex-col gap-3", !settings.enabled && "opacity-60")}>
          {renderSectionError("paths")}
          <form className="flex flex-wrap items-center gap-2" noValidate onSubmit={handleAddPath}>
            <Input
              type="text"
              className="min-w-0 flex-1"
              placeholder="/v1/messages/count_tokens or /v1/chat/*"
              aria-label="Path to ignore"
              maxLength={200}
              disabled={!!pendingKey}
              value={pathInput}
              aria-invalid={!!pathError || undefined}
              aria-describedby={pathError ? "ignored-path-error" : undefined}
              onChange={e => {
                setPathInput(e.target.value)
                if (pathError) setPathError("")
              }}
            />
            <Button
              type="submit"
              disabled={!!pendingKey || !pathInput.trim()}
              aria-busy={pendingKey === "path-add" || undefined}
            >
              {pendingKey === "path-add" ? (
                <>
                  <Spinner data-icon="inline-start" />
                  Adding…
                </>
              ) : (
                <>
                  <Plus data-icon="inline-start" />
                  Add
                </>
              )}
            </Button>
          </form>
          {pathError && <FieldError id="ignored-path-error">{pathError}</FieldError>}
          {settings.ignoredPaths.length > 0 ? (
            <div className="flex flex-wrap gap-2" aria-label="Currently ignored paths">
              {settings.ignoredPaths.map(path => (
                <Badge key={path} variant="secondary" className="gap-1.5 pr-1 font-mono">
                  <span>{path}</span>
                  <button
                    type="button"
                    className="inline-flex size-4 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                    disabled={!!pendingKey}
                    aria-label={`Remove ignored path ${path}`}
                    onClick={() => handleRemovePath(path)}
                  >
                    <X className="size-3" />
                  </button>
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No ignored paths configured.</p>
          )}
        </CardContent>
      </Card>
      </div>
    </section>
  )
}
