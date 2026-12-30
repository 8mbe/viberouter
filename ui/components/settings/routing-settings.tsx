import React, { useEffect, useRef, useState } from "react"
import { RotateCcw, Star } from "lucide-react"
import {
  formatError,
  formatLatency,
  hasAnyMetrics,
  modelKey,
  names,
  type ApiMetric,
  type Connection,
  type Priorities,
  type Rule,
} from "@/lib/types"
import { ProviderIcon } from "@/components/brand-icons"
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
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

type StatusState = { text: string; kind: "ok" | "error" | "saving" }

export function RoutingSettings({
  endpoints,
  saved,
  rules,
  disabledModels,
  autoRank,
  apiMetrics,
  onAutoRank,
  onResetMetrics,
  save,
  openAPIs,
}: {
  endpoints: Connection[]
  saved: Priorities
  rules: Rule[]
  disabledModels: Record<string, string[]>
  autoRank: boolean
  apiMetrics?: Record<string, ApiMetric>
  onAutoRank: (enabled: boolean) => Promise<void>
  onResetMetrics: () => Promise<void>
  save: (priorities: Priorities) => Promise<void>
  openAPIs: () => void
}) {
  const [pendingClient, setPendingClient] = useState<keyof Priorities>()
  const [pendingPriorities, setPendingPriorities] = useState<Priorities>()
  const [pendingRank, setPendingRank] = useState<"mode" | "reset">()
  const [pendingRankValue, setPendingRankValue] = useState<boolean>()
  const [rankStatus, setRankStatus] = useState<StatusState>()
  const [statusByClient, setStatusByClient] = useState<Partial<Record<keyof Priorities, StatusState>>>({})
  const timers = useRef<Partial<Record<keyof Priorities | "ranking", number>>>({})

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
      </div>

      <p className="text-xs text-muted-foreground">
        API requests use the endpoint’s billing. VibeRouter tries other matching endpoints if a provider fails before a response starts.
      </p>
    </section>
  )
}
