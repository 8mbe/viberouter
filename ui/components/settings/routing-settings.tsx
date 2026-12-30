import React, { useEffect, useRef, useState } from "react"
import { ChevronDown, ChevronRight, RotateCcw, Star } from "lucide-react"
import {
  buildAccountAliases,
  DEFAULT_SCHEDULER_SETTINGS,
  formatError,
  formatLatency,
  hasAnyMetrics,
  mergeSchedulerSettings,
  modelKey,
  names,
  SCHEDULER_STRATEGIES,
  type ApiMetric,
  type Connection,
  type EmailDisplay,
  type Priorities,
  type Rule,
  type SchedulerSettings,
  type SchedulerStrategy,
} from "@/lib/types"
import { AccountName, ProviderIcon } from "@/components/brand-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

type StatusState = { text: string; kind: "ok" | "error" | "saving" }

export function RoutingSettings({
  endpoints,
  cliConnections = [],
  saved,
  rules,
  disabledModels,
  autoRank,
  apiMetrics,
  schedulerSettings,
  emailDisplay = "no",
  onAutoRank,
  onResetMetrics,
  onSaveSchedulerSettings,
  save,
  openAPIs,
}: {
  endpoints: Connection[]
  cliConnections?: Connection[]
  saved: Priorities
  rules: Rule[]
  disabledModels: Record<string, string[]>
  autoRank: boolean
  apiMetrics?: Record<string, ApiMetric>
  schedulerSettings?: SchedulerSettings
  emailDisplay?: EmailDisplay
  onAutoRank: (enabled: boolean) => Promise<void>
  onResetMetrics: () => Promise<void>
  onSaveSchedulerSettings?: (settings: SchedulerSettings) => Promise<void>
  save: (priorities: Priorities) => Promise<void>
  openAPIs: () => void
}) {
  const [pendingClient, setPendingClient] = useState<keyof Priorities>()
  const [pendingPriorities, setPendingPriorities] = useState<Priorities>()
  const [pendingRank, setPendingRank] = useState<"mode" | "reset">()
  const [pendingRankValue, setPendingRankValue] = useState<boolean>()
  const [rankStatus, setRankStatus] = useState<StatusState>()
  const [statusByClient, setStatusByClient] = useState<Partial<Record<keyof Priorities, StatusState>>>({})
  const [draftScheduler, setDraftScheduler] = useState<SchedulerSettings>(() =>
    mergeSchedulerSettings(schedulerSettings),
  )
  const [schedulerSaving, setSchedulerSaving] = useState(false)
  const [schedulerStatus, setSchedulerStatus] = useState<StatusState>()
  const [showPolicies, setShowPolicies] = useState(false)
  const timers = useRef<Partial<Record<keyof Priorities | "ranking" | "scheduler" | "schedulerDebounce", number>>>({})
  const latestSchedulerRef = useRef<SchedulerSettings>(draftScheduler)
  const schedulerInFlight = useRef(false)
  const schedulerPending = useRef<SchedulerSettings | null>(null)
  const schedulerOkText = useRef("Saved")

  useEffect(() => {
    if (!schedulerInFlight.current && !schedulerPending.current && !timers.current.schedulerDebounce) {
      const merged = mergeSchedulerSettings(schedulerSettings)
      latestSchedulerRef.current = merged
      setDraftScheduler(merged)
    }
  }, [schedulerSettings])

  const clients = ["codex", "claude"] as const
  const endpointReady = (c: Connection) =>
    c.provider === "acp" || ((c.provider === "openai" || c.provider === "anthropic") && c.hasKey)
  const eligibleEndpoints = endpoints.filter(endpointReady)
  const catalogs = rules.filter(r => r.catalog && eligibleEndpoints.some(c => c.id === r.endpoint))
  const indexedModels = new Set(
    catalogs.flatMap(rule =>
      (rule.catalog ?? [])
        .map(modelKey)
        .filter(id => !disabledModels?.[rule.endpoint]?.includes(id)),
    ),
  )
  const metricsRecorded = hasAnyMetrics(endpoints, apiMetrics)

  useEffect(() => () => {
    Object.values(timers.current).forEach(t => window.clearTimeout(t))
  }, [])

  async function chooseRanking(enabled: boolean) {
    if (pendingRank || autoRank === enabled) return
    setPendingRank("mode")
    setPendingRankValue(enabled)
    setRankStatus({ text: "Saving…", kind: "saving" })
    try {
      await onAutoRank(enabled)
      setRankStatus({ text: "Saved", kind: "ok" })
      window.clearTimeout(timers.current.ranking)
      timers.current.ranking = window.setTimeout(() => {
        setRankStatus(prev => (prev?.kind === "ok" ? undefined : prev))
      }, 2500)
    } catch (e) {
      setRankStatus({ text: formatError(e, "update API ranking mode"), kind: "error" })
    } finally {
      setPendingRank(undefined)
      setPendingRankValue(undefined)
    }
  }

  async function handleResetStats() {
    if (pendingRank) return
    setPendingRank("reset")
    setRankStatus({ text: "Resetting…", kind: "saving" })
    try {
      await onResetMetrics()
      setRankStatus({ text: "Stats reset", kind: "ok" })
      window.clearTimeout(timers.current.ranking)
      timers.current.ranking = window.setTimeout(() => {
        setRankStatus(prev => (prev?.kind === "ok" ? undefined : prev))
      }, 2500)
    } catch (e) {
      setRankStatus({ text: formatError(e, "reset API speed stats"), kind: "error" })
    } finally {
      setPendingRank(undefined)
    }
  }

  async function choose(client: keyof Priorities, first: boolean) {
    if (pendingClient || saved[client] === first) return
    const next = { ...saved, [client]: first }
    setPendingClient(client)
    setPendingPriorities(next)
    setStatusByClient(prev => ({ ...prev, [client]: { text: "Saving…", kind: "saving" } }))
    try {
      await save(next)
      setStatusByClient(prev => ({ ...prev, [client]: { text: "Saved", kind: "ok" } }))
      window.clearTimeout(timers.current[client])
      timers.current[client] = window.setTimeout(() => {
        setStatusByClient(prev => {
          if (prev[client]?.kind !== "ok") return prev
          const copy = { ...prev }
          delete copy[client]
          return copy
        })
      }, 2500)
    } catch (e) {
      setStatusByClient(prev => ({
        ...prev,
        [client]: { text: formatError(e, "save your preference"), kind: "error" },
      }))
    } finally {
      setPendingClient(undefined)
      setPendingPriorities(undefined)
    }
  }

  const effectiveAutoRank =
    pendingRank === "mode" && pendingRankValue !== undefined ? pendingRankValue : autoRank

  async function persistScheduler(next: SchedulerSettings, okText = "Saved") {
    if (!onSaveSchedulerSettings) return
    schedulerOkText.current = okText
    if (schedulerInFlight.current) {
      schedulerPending.current = next
      return
    }
    schedulerInFlight.current = true
    setSchedulerSaving(true)
    setSchedulerStatus({ text: "Saving…", kind: "saving" })
    try {
      let current: SchedulerSettings | null = next
      while (current) {
        await onSaveSchedulerSettings(current)
        current = schedulerPending.current
        schedulerPending.current = null
      }
      setSchedulerStatus({ text: schedulerOkText.current, kind: "ok" })
      window.clearTimeout(timers.current.scheduler)
      timers.current.scheduler = window.setTimeout(() => {
        setSchedulerStatus(prev => (prev?.kind === "ok" ? undefined : prev))
      }, 2500)
    } catch (e) {
      schedulerPending.current = null
      setSchedulerStatus({ text: formatError(e, "save scheduler settings"), kind: "error" })
    } finally {
      schedulerInFlight.current = false
      setSchedulerSaving(false)
    }
  }

  function commitScheduler(
    updater: (prev: SchedulerSettings) => SchedulerSettings,
    options?: { immediate?: boolean; okText?: string },
  ) {
    const next = updater(latestSchedulerRef.current)
    latestSchedulerRef.current = next
    setDraftScheduler(next)
    window.clearTimeout(timers.current.schedulerDebounce)
    timers.current.schedulerDebounce = undefined
    if (options?.immediate !== false) {
      void persistScheduler(next, options?.okText ?? "Saved")
    } else {
      timers.current.schedulerDebounce = window.setTimeout(() => {
        timers.current.schedulerDebounce = undefined
        void persistScheduler(latestSchedulerRef.current, options?.okText ?? "Saved")
      }, 450)
    }
  }

  function flushDebouncedScheduler() {
    if (timers.current.schedulerDebounce) {
      window.clearTimeout(timers.current.schedulerDebounce)
      timers.current.schedulerDebounce = undefined
      void persistScheduler(latestSchedulerRef.current)
    }
  }

  function updatePolicy(id: string, field: "tier" | "weight", raw: string) {
    const parsed = Number(raw)
    const val = Number.isFinite(parsed)
      ? field === "tier"
        ? Math.max(0, Math.min(99, Math.round(parsed)))
        : Math.max(1, Math.min(1000, Math.round(parsed)))
      : field === "tier"
        ? 0
        : 1
    commitScheduler(
      prev => {
        const existing = prev.policies[id] ?? { tier: 0, weight: 1 }
        return {
          ...prev,
          policies: {
            ...prev.policies,
            [id]: { ...existing, [field]: val },
          },
        }
      },
      { immediate: false },
    )
  }

  const allTargets = [...cliConnections, ...eligibleEndpoints]
  const cliAliases = buildAccountAliases(cliConnections)
  const currentStrategyMeta =
    SCHEDULER_STRATEGIES.find(s => s.value === draftScheduler.strategy) ?? SCHEDULER_STRATEGIES[0]
  const isDefaultScheduler =
    JSON.stringify(draftScheduler) === JSON.stringify(DEFAULT_SCHEDULER_SETTINGS)
  const ttlPresets = [
    { label: "15m", secs: 900 },
    { label: "1h", secs: 3600 },
    { label: "6h", secs: 21600 },
    { label: "24h", secs: 86400 },
  ] as const
  const activeTtlPreset = ttlPresets.some(p => p.secs === draftScheduler.affinity.ttlSecs)
    ? String(draftScheduler.affinity.ttlSecs)
    : ""
  const policiesVisible =
    showPolicies ||
    draftScheduler.strategy === "priority_tiers" ||
    draftScheduler.strategy === "weighted"

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-tight">Request routing</h2>
          <p className="text-sm text-muted-foreground">
            Choose the source VibeRouter uses for each request.
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={openAPIs}>
          Manage APIs
        </Button>
      </div>

      <div className="flex flex-col gap-4">
        <Card>
          <CardHeader>
            <CardTitle>Source priority</CardTitle>
            <CardDescription>
              Try each client’s signed-in subscription first, or route requests straight to matching saved API endpoints.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {clients.map((client, idx) => {
              const selected = (pendingPriorities ?? saved)[client] ?? false
              const state = statusByClient[client]
              const savingSubscription =
                pendingClient === client && pendingPriorities?.[client] === false
              const savingApi = pendingClient === client && pendingPriorities?.[client] === true

              return (
                <React.Fragment key={client}>
                  {idx > 0 && <Separator />}
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <ProviderIcon p={client} />
                          <span className="font-medium text-foreground">{names[client]}</span>
                          {state?.kind === "ok" && (
                            <Badge variant="success" role="status">
                              {state.text}
                            </Badge>
                          )}
                          {state?.kind === "saving" && (
                            <Badge variant="secondary" role="status">
                              <Spinner data-icon="inline-start" />
                              {state.text}
                            </Badge>
                          )}
                        </div>
                        <p className="text-sm text-muted-foreground">
                          {selected
                            ? "Try saved API endpoints that offer the requested model."
                            : "Try the signed-in subscription first, then saved API endpoints that offer the model."}
                        </p>
                      </div>
                      <ToggleGroup
                        type="single"
                        variant="outline"
                        spacing={0}
                        size="sm"
                        value={selected ? "api" : "subscription"}
                        aria-label={`${names[client]} source priority`}
                        onValueChange={v => {
                          if (!v) return
                          void choose(client, v === "api")
                        }}
                      >
                        <ToggleGroupItem
                          value="subscription"
                          disabled={!!pendingClient}
                          aria-busy={savingSubscription || undefined}
                          title={pendingClient ? "Saving preference" : undefined}
                        >
                          {savingSubscription && <Spinner data-icon="inline-start" />}
                          Subscription first
                        </ToggleGroupItem>
                        <ToggleGroupItem
                          value="api"
                          disabled={!!pendingClient}
                          aria-busy={savingApi || undefined}
                          title={pendingClient ? "Saving preference" : undefined}
                        >
                          {savingApi && <Spinner data-icon="inline-start" />}
                          API only
                        </ToggleGroupItem>
                      </ToggleGroup>
                    </div>
                    {state?.kind === "error" && (
                      <Alert variant="destructive">
                        <AlertDescription>{state.text}</AlertDescription>
                      </Alert>
                    )}
                  </div>
                </React.Fragment>
              )
            })}
          </CardContent>
          <CardFooter className="border-t">
            <p className="text-xs text-muted-foreground">
              {eligibleEndpoints.length
                ? `${eligibleEndpoints.length} compatible ${eligibleEndpoints.length === 1 ? "endpoint" : "endpoints"} ready · ${indexedModels.size} model IDs indexed`
                : "Save a key for an OpenAI- or Anthropic-compatible endpoint, or add an ACP agent, in APIs."}
            </p>
          </CardFooter>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center gap-2.5">
              <CardTitle>API endpoint ranking</CardTitle>
              {rankStatus?.kind === "ok" && (
                <Badge variant="success" role="status">
                  {rankStatus.text}
                </Badge>
              )}
              {rankStatus?.kind === "saving" && (
                <Badge variant="secondary" role="status">
                  <Spinner data-icon="inline-start" />
                  {rankStatus.text}
                </Badge>
              )}
            </div>
            <CardDescription>
              Favorite endpoints are always tried first.{" "}
              {autoRank
                ? "Remaining endpoints are ranked automatically by smoothed response speed and reliability, with failing endpoints temporarily demoted."
                : "Remaining endpoints are tried in your manual order from the APIs page."}
            </CardDescription>
            <CardAction>
              <div className="flex flex-wrap items-center gap-2">
                <ToggleGroup
                  type="single"
                  variant="outline"
                  spacing={0}
                  size="sm"
                  value={effectiveAutoRank ? "auto" : "manual"}
                  aria-label="API endpoint ranking mode"
                  onValueChange={v => {
                    if (!v) return
                    void chooseRanking(v === "auto")
                  }}
                >
                  <ToggleGroupItem
                    value="auto"
                    disabled={!!pendingRank}
                    aria-busy={(pendingRank === "mode" && pendingRankValue === true) || undefined}
                  >
                    {pendingRank === "mode" && pendingRankValue === true && (
                      <Spinner data-icon="inline-start" />
                    )}
                    Fastest first
                  </ToggleGroupItem>
                  <ToggleGroupItem
                    value="manual"
                    disabled={!!pendingRank}
                    aria-busy={(pendingRank === "mode" && pendingRankValue === false) || undefined}
                  >
                    {pendingRank === "mode" && pendingRankValue === false && (
                      <Spinner data-icon="inline-start" />
                    )}
                    Manual order
                  </ToggleGroupItem>
                </ToggleGroup>
                {metricsRecorded && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!!pendingRank}
                    aria-busy={pendingRank === "reset" || undefined}
                    onClick={() => void handleResetStats()}
                  >
                    {pendingRank === "reset" ? (
                      <Spinner data-icon="inline-start" />
                    ) : (
                      <RotateCcw data-icon="inline-start" />
                    )}
                    Reset stats
                  </Button>
                )}
              </div>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {eligibleEndpoints.length > 0 ? (
              <div
                className="flex flex-wrap items-center gap-2"
                aria-label="Current effective endpoint order"
              >
                {eligibleEndpoints.map((c, idx) => {
                  const metric = apiMetrics?.[c.id]
                  const rank = metric?.rank ?? idx + 1
                  return (
                    <React.Fragment key={c.id}>
                      {idx > 0 && (
                        <span className="text-xs text-muted-foreground" aria-hidden="true">
                          ·
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1.5 text-sm">
                        <span className="font-mono text-xs text-muted-foreground">#{rank}</span>
                        {c.favorite && (
                          <Star
                            className="size-3.5 fill-warning text-warning"
                            aria-label="Favorite"
                          />
                        )}
                        <span className="truncate font-medium">{c.label}</span>
                        {metric?.degraded ? (
                          <Badge variant="warning">Degraded</Badge>
                        ) : metric?.ewmaMs != null ? (
                          <Badge variant="secondary">{formatLatency(metric.ewmaMs)}</Badge>
                        ) : null}
                      </span>
                    </React.Fragment>
                  )
                })}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                Save a key for an OpenAI- or Anthropic-compatible endpoint, or add an ACP agent, in APIs.
              </p>
            )}
            {rankStatus?.kind === "error" && (
              <Alert variant="destructive">
                <AlertDescription>{rankStatus.text}</AlertDescription>
              </Alert>
            )}
          </CardContent>
        </Card>

        {onSaveSchedulerSettings && (
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center gap-2.5">
                <CardTitle>Account scheduler</CardTitle>
                {schedulerStatus?.kind === "ok" && (
                  <Badge variant="success" role="status">
                    {schedulerStatus.text}
                  </Badge>
                )}
                {schedulerStatus?.kind === "saving" && (
                  <Badge variant="secondary" role="status">
                    <Spinner data-icon="inline-start" />
                    {schedulerStatus.text}
                  </Badge>
                )}
              </div>
              <CardDescription>
                Choose how requests pick between signed-in accounts and API endpoints.
              </CardDescription>
              {!isDefaultScheduler && (
                <CardAction>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={schedulerSaving}
                    onClick={() =>
                      commitScheduler(
                        () => mergeSchedulerSettings(DEFAULT_SCHEDULER_SETTINGS),
                        { immediate: true, okText: "Defaults restored" },
                      )
                    }
                  >
                    <RotateCcw data-icon="inline-start" />
                    Reset defaults
                  </Button>
                </CardAction>
              )}
            </CardHeader>

            <CardContent className="flex flex-col gap-4">
              {schedulerStatus?.kind === "error" && (
                <Alert variant="destructive">
                  <AlertDescription>{schedulerStatus.text}</AlertDescription>
                </Alert>
              )}

              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <Label htmlFor="scheduler-strategy" className="text-sm font-medium">
                    Selection strategy
                  </Label>
                  <span className="text-xs text-muted-foreground">
                    {currentStrategyMeta.description}
                  </span>
                </div>
                <Select
                  value={draftScheduler.strategy}
                  onValueChange={v =>
                    commitScheduler(prev => ({ ...prev, strategy: v as SchedulerStrategy }))
                  }
                >
                  <SelectTrigger id="scheduler-strategy" size="sm" className="w-52">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" align="end">
                    <SelectGroup>
                      {SCHEDULER_STRATEGIES.map(opt => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <Separator />

              <div className="flex flex-col gap-3.5">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <Label htmlFor="scheduler-affinity-enabled" className="text-sm font-medium">
                      Session affinity
                    </Label>
                    <span className="text-xs text-muted-foreground">
                      Keep active conversations and subagents pinned to the same account for prompt caching.
                    </span>
                  </div>
                  <Switch
                    id="scheduler-affinity-enabled"
                    checked={draftScheduler.affinity.enabled}
                    onCheckedChange={checked =>
                      commitScheduler(prev => ({
                        ...prev,
                        affinity: { ...prev.affinity, enabled: checked },
                      }))
                    }
                  />
                </div>

                {draftScheduler.affinity.enabled && (
                  <div className="flex flex-col gap-3 border-l-2 border-border/70 pl-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <Label htmlFor="scheduler-affinity-ttl" className="text-xs font-medium text-foreground/90">
                          Session TTL
                        </Label>
                        <span className="text-xs text-muted-foreground">
                          How long an idle conversation stays pinned.
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <ToggleGroup
                          type="single"
                          variant="outline"
                          size="sm"
                          spacing={0}
                          value={activeTtlPreset}
                          aria-label="Session TTL presets"
                          onValueChange={v => {
                            if (!v) return
                            commitScheduler(prev => ({
                              ...prev,
                              affinity: { ...prev.affinity, ttlSecs: Number(v) },
                            }))
                          }}
                        >
                          {ttlPresets.map(p => (
                            <ToggleGroupItem key={p.secs} value={String(p.secs)} className="h-7 px-2.5 text-xs tabular-nums">
                              {p.label}
                            </ToggleGroupItem>
                          ))}
                        </ToggleGroup>
                        <div className="flex items-center gap-1">
                          <Input
                            id="scheduler-affinity-ttl"
                            type="number"
                            min={0}
                            max={86400}
                            value={draftScheduler.affinity.ttlSecs}
                            onBlur={flushDebouncedScheduler}
                            onChange={e => {
                              const n = Number(e.target.value)
                              commitScheduler(
                                prev => ({
                                  ...prev,
                                  affinity: {
                                    ...prev.affinity,
                                    ttlSecs: Number.isFinite(n)
                                      ? Math.max(0, Math.min(86400, Math.round(n)))
                                      : DEFAULT_SCHEDULER_SETTINGS.affinity.ttlSecs,
                                  },
                                }),
                                { immediate: false },
                              )
                            }}
                            className="h-7 w-20 text-xs tabular-nums"
                          />
                          <span className="text-xs text-muted-foreground">s</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-4">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <Label htmlFor="scheduler-affinity-break" className="text-xs font-medium text-foreground/90">
                          Fail over on cooldown
                        </Label>
                        <span className="text-xs text-muted-foreground">
                          Move a pinned session to another eligible account if its account hits a rate limit.
                        </span>
                      </div>
                      <Switch
                        id="scheduler-affinity-break"
                        checked={draftScheduler.affinity.breakOnCooldown}
                        onCheckedChange={checked =>
                          commitScheduler(prev => ({
                            ...prev,
                            affinity: { ...prev.affinity, breakOnCooldown: checked },
                          }))
                        }
                      />
                    </div>
                  </div>
                )}
              </div>

              <Separator />

              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-sm font-medium">Cooldown durations</span>
                  <span className="text-xs text-muted-foreground">
                    Default pause after failures when the provider omits a Retry-After header.
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span>429</span>
                    <Input
                      id="cooldown-429"
                      type="number"
                      min={0}
                      max={86400}
                      aria-label="Rate limit 429 cooldown seconds"
                      value={draftScheduler.cooldown.rateLimitSecs}
                      onBlur={flushDebouncedScheduler}
                      onChange={e => {
                        const n = Number(e.target.value)
                        commitScheduler(
                          prev => ({
                            ...prev,
                            cooldown: {
                              ...prev.cooldown,
                              rateLimitSecs: Number.isFinite(n) ? Math.max(0, Math.min(86400, Math.round(n))) : 0,
                            },
                          }),
                          { immediate: false },
                        )
                      }}
                      className="h-7 w-18 text-xs tabular-nums"
                    />
                    <span>s</span>
                  </label>
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span>Auth</span>
                    <Input
                      id="cooldown-auth"
                      type="number"
                      min={0}
                      max={86400}
                      aria-label="Auth 401/403 cooldown seconds"
                      value={draftScheduler.cooldown.authSecs}
                      onBlur={flushDebouncedScheduler}
                      onChange={e => {
                        const n = Number(e.target.value)
                        commitScheduler(
                          prev => ({
                            ...prev,
                            cooldown: {
                              ...prev.cooldown,
                              authSecs: Number.isFinite(n) ? Math.max(0, Math.min(86400, Math.round(n))) : 0,
                            },
                          }),
                          { immediate: false },
                        )
                      }}
                      className="h-7 w-18 text-xs tabular-nums"
                    />
                    <span>s</span>
                  </label>
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span>5xx</span>
                    <Input
                      id="cooldown-5xx"
                      type="number"
                      min={0}
                      max={86400}
                      aria-label="Transient 5xx cooldown seconds"
                      value={draftScheduler.cooldown.transientSecs}
                      onBlur={flushDebouncedScheduler}
                      onChange={e => {
                        const n = Number(e.target.value)
                        commitScheduler(
                          prev => ({
                            ...prev,
                            cooldown: {
                              ...prev.cooldown,
                              transientSecs: Number.isFinite(n) ? Math.max(0, Math.min(86400, Math.round(n))) : 0,
                            },
                          }),
                          { immediate: false },
                        )
                      }}
                      className="h-7 w-18 text-xs tabular-nums"
                    />
                    <span>s</span>
                  </label>
                </div>
              </div>

              <Separator />

              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <Label htmlFor="scheduler-shadow-enabled" className="text-sm font-medium">
                    Shadow mode
                  </Label>
                  <span className="text-xs text-muted-foreground">
                    Log what a second strategy would pick in request details without changing traffic.
                  </span>
                </div>
                <div className="flex items-center gap-3">
                  {draftScheduler.shadow.enabled && (
                    <Select
                      value={draftScheduler.shadow.strategy}
                      onValueChange={v =>
                        commitScheduler(prev => ({
                          ...prev,
                          shadow: { ...prev.shadow, strategy: v as SchedulerStrategy },
                        }))
                      }
                    >
                      <SelectTrigger aria-label="Shadow comparison strategy" size="sm" className="w-44">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper" align="end">
                        <SelectGroup>
                          {SCHEDULER_STRATEGIES.map(opt => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  )}
                  <Switch
                    id="scheduler-shadow-enabled"
                    checked={draftScheduler.shadow.enabled}
                    onCheckedChange={checked =>
                      commitScheduler(prev => ({
                        ...prev,
                        shadow: { ...prev.shadow, enabled: checked },
                      }))
                    }
                  />
                </div>
              </div>

              {allTargets.length > 0 && (
                <>
                  <Separator />
                  <div className="flex flex-col gap-2.5">
                    <button
                      type="button"
                      onClick={() => setShowPolicies(prev => !prev)}
                      aria-expanded={policiesVisible}
                      className="flex w-fit items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                    >
                      {policiesVisible ? (
                        <ChevronDown className="size-3.5" />
                      ) : (
                        <ChevronRight className="size-3.5" />
                      )}
                      <span>Per-account priority tiers &amp; weights ({allTargets.length})</span>
                    </button>

                    {policiesVisible && (
                      <div className="overflow-hidden rounded-xl border">
                        <Table>
                          <TableHeader>
                            <TableRow className="hover:bg-transparent">
                              <TableHead className="pl-3.5 text-xs">Account / Endpoint</TableHead>
                              <TableHead className="text-xs">Provider</TableHead>
                              <TableHead className="w-24 text-xs">Tier</TableHead>
                              <TableHead className="w-24 pr-3.5 text-xs">Weight</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {allTargets.map(target => {
                              const policy = draftScheduler.policies[target.id] ?? {
                                tier: 0,
                                weight: 1,
                              }
                              return (
                                <TableRow key={target.id}>
                                  <TableCell className="pl-3.5 text-sm font-medium text-foreground">
                                    {cliAliases[target.id] ? (
                                      <AccountName
                                        label={target.label}
                                        alias={cliAliases[target.id]}
                                        display={emailDisplay}
                                      />
                                    ) : (
                                      target.label
                                    )}
                                  </TableCell>
                                  <TableCell className="text-xs text-muted-foreground">
                                    <span className="inline-flex items-center gap-1.5">
                                      <ProviderIcon p={target.provider} className="size-3.5" />
                                      {names[target.provider]}
                                    </span>
                                  </TableCell>
                                  <TableCell>
                                    <Input
                                      type="number"
                                      min={0}
                                      max={99}
                                      aria-label={`${target.label} priority tier`}
                                      value={policy.tier}
                                      onBlur={flushDebouncedScheduler}
                                      onChange={e => updatePolicy(target.id, "tier", e.target.value)}
                                      className="h-7 w-16 text-xs tabular-nums"
                                    />
                                  </TableCell>
                                  <TableCell className="pr-3.5">
                                    <Input
                                      type="number"
                                      min={1}
                                      max={1000}
                                      aria-label={`${target.label} weight`}
                                      value={policy.weight}
                                      onBlur={flushDebouncedScheduler}
                                      onChange={e =>
                                        updatePolicy(target.id, "weight", e.target.value)
                                      }
                                      className="h-7 w-16 text-xs tabular-nums"
                                    />
                                  </TableCell>
                                </TableRow>
                              )
                            })}
                          </TableBody>
                        </Table>
                      </div>
                    )}
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        API requests use the endpoint’s billing. VibeRouter tries other matching endpoints if a provider fails before a response starts.
      </p>
    </section>
  )
}
