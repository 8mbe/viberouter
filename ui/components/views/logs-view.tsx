import React, { useMemo, useState } from "react"
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Logs as LogsIcon,
  Pin,
  Settings,
  Trash2,
} from "lucide-react"
import {
  buildAccountAliases,
  formatBytes,
  formatCompactTokens,
  formatDurationMs,
  formatError,
  formatTps,
  formatUsd,
  hasActiveLogFilters,
  names,
  SCHEDULER_STRATEGIES,
  when,
  type Category,
  type Connection,
  type EmailDisplay,
  type LogEntry,
  type LogSettings,
  type Page,
} from "@/lib/types"
import { AccountName } from "@/components/brand-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Spinner } from "@/components/ui/spinner"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"

function statusVariant(status: number): "success" | "warning" | "destructive" | "outline" {
  if (status >= 200 && status < 300) return "success"
  if (status >= 300 && status < 400) return "outline"
  if (status >= 400 && status < 500) return "warning"
  return "destructive"
}

export interface LogsViewProps {
  logs: LogEntry[]
  logSettings: LogSettings
  connections?: Connection[]
  emailDisplay?: EmailDisplay
  pending: Record<string, string>
  rowErrors: Record<string, string>
  onSaveLogSettings?: (next: LogSettings) => Promise<void>
  onOpenLogSettings: () => void
  onClearLogs: () => void
  onGo: (next: Page, nextCategory?: Category) => void
}

function shortKey(key: string): string {
  if (key.length <= 18) return key
  return `${key.slice(0, 8)}…${key.slice(-6)}`
}

function logRowKey(log: LogEntry, index: number): string {
  return log.id != null ? String(log.id) : `${log.time}-${log.path}-${index}`
}

function formatLogCost(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0.00"
  if (value < 0.001) return `$${value.toFixed(6)}`
  return formatUsd(value)
}

function formatItlMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—"
  if (ms < 1) return "<1 ms/tok"
  if (ms < 10) return `${ms.toFixed(1)} ms/tok`
  return `${Math.round(ms)} ms/tok`
}

function isNotableFinishReason(reason?: string): boolean {
  if (!reason) return false
  const normalized = reason.trim().toLowerCase()
  return normalized !== "" && normalized !== "stop" && normalized !== "end_turn"
}

function isErrorLog(log: LogEntry): boolean {
  return log.status >= 400 || log.status === 0 || !!log.error
}

function hasTokenData(log: LogEntry): boolean {
  return (
    log.inputTokens != null ||
    log.outputTokens != null ||
    log.cachedTokens != null ||
    log.cacheWriteTokens != null ||
    log.reasoningTokens != null ||
    log.totalTokens != null
  )
}

function promptTokenTotal(log: LogEntry): number {
  return (log.inputTokens ?? 0) + (log.cachedTokens ?? 0) + (log.cacheWriteTokens ?? 0)
}

function formatTokenTooltip(log: LogEntry): string {
  const parts: string[] = []
  if (log.inputTokens != null) parts.push(`Input (uncached): ${log.inputTokens.toLocaleString()}`)
  if (log.cachedTokens != null && log.cachedTokens > 0) {
    const prompt = promptTokenTotal(log)
    const pct = prompt > 0 ? ` (${Math.round((log.cachedTokens / prompt) * 100)}%)` : ""
    parts.push(`Cached read: ${log.cachedTokens.toLocaleString()}${pct}`)
  }
  if (log.cacheWriteTokens != null && log.cacheWriteTokens > 0) {
    parts.push(`Cache write: ${log.cacheWriteTokens.toLocaleString()}`)
  }
  if (log.outputTokens != null) parts.push(`Output: ${log.outputTokens.toLocaleString()}`)
  if (log.reasoningTokens != null && log.reasoningTokens > 0) {
    parts.push(`Reasoning: ${log.reasoningTokens.toLocaleString()}`)
  }
  const total = log.totalTokens ?? promptTokenTotal(log) + (log.outputTokens ?? 0)
  if (total > 0) parts.push(`Total: ${total.toLocaleString()}`)
  return parts.join(" · ")
}

function requestModeLabel(log: LogEntry): string | null {
  if (log.kind === "websocket" || log.protocol === "websocket") return "WebSocket"
  if (log.stream === true) return "Streaming"
  if (log.stream === false) return "Non-streaming"
  return null
}

function formatRoutingTooltip(log: LogEntry): string {
  const strat = SCHEDULER_STRATEGIES.find(s => s.value === log.strategy)
  const stratLabel = strat?.label ?? (log.strategy ? log.strategy.replace(/_/g, " ") : "Scheduler")
  const parts: string[] = [`Chosen by ${stratLabel}`]
  if (log.reason && log.reason !== log.strategy) {
    parts.push(log.reason.replace(/_/g, " "))
  } else if (strat?.description) {
    parts.push(strat.description)
  }
  if (log.sessionKey) {
    parts.push("Pinned for this session")
  }
  if (log.fallbackFrom) {
    parts.push(`Fallback from ${log.fallbackFrom}`)
  }
  return parts.join(" · ")
}

function DetailRow({
  label,
  value,
  mono,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd
        className={`min-w-0 text-right font-medium text-foreground ${
          mono ? "break-all font-mono text-[11px]" : "tabular-nums"
        }`}
      >
        {value}
      </dd>
    </div>
  )
}

function LatencyBreakdownBar({ log }: { log: LogEntry }) {
  if (!(log.ms > 0) || (log.ttfbMs == null && log.ttftMs == null)) return null

  const ttfb = log.ttfbMs != null ? Math.max(0, Math.min(log.ttfbMs, log.ms)) : 0
  const ttft = log.ttftMs != null ? Math.max(0, Math.min(log.ttftMs, log.ms)) : null
  const wait = ttft != null ? Math.max(0, ttft - ttfb) : 0
  const anchor = ttft ?? ttfb
  const gen =
    log.genMs != null
      ? Math.max(0, Math.min(log.genMs, Math.max(0, log.ms - anchor)))
      : Math.max(0, log.ms - anchor)
  const total = Math.max(log.ms, ttfb + wait + gen)
  if (!(total > 0)) return null

  const ttfbPct = (ttfb / total) * 100
  const waitPct = (wait / total) * 100
  const genPct = (gen / total) * 100

  return (
    <div className="mt-3 border-t pt-2.5">
      <div
        className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={`Latency breakdown: TTFB ${formatDurationMs(ttfb)}${wait > 0 ? `, first token wait ${formatDurationMs(wait)}` : ""}${gen > 0 ? `, generation ${formatDurationMs(gen)}` : ""}`}
      >
        {ttfbPct > 0 && (
          <div
            className="h-full bg-muted-foreground/55"
            style={{ width: `${ttfbPct}%` }}
            title={`TTFB: ${formatDurationMs(ttfb)}`}
          />
        )}
        {waitPct > 0 && (
          <div
            className="h-full bg-warning/80"
            style={{ width: `${waitPct}%` }}
            title={`Wait for first token: ${formatDurationMs(wait)}`}
          />
        )}
        {genPct > 0 && (
          <div
            className="h-full bg-success/80"
            style={{ width: `${genPct}%` }}
            title={`Generation: ${formatDurationMs(gen)}`}
          />
        )}
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] tabular-nums text-muted-foreground">
        {ttfb > 0 && (
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-muted-foreground/55" aria-hidden="true" />
            TTFB {formatDurationMs(ttfb)}
          </span>
        )}
        {wait > 0 && (
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-warning/80" aria-hidden="true" />
            1st tok {formatDurationMs(wait)}
          </span>
        )}
        {gen > 0 && (
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-success/80" aria-hidden="true" />
            Gen {formatDurationMs(gen)}
          </span>
        )}
      </div>
    </div>
  )
}

export function LogsView({
  logs,
  logSettings,
  connections = [],
  emailDisplay = "no",
  pending,
  rowErrors,
  onSaveLogSettings,
  onOpenLogSettings,
  onClearLogs,
  onGo,
}: LogsViewProps) {
  const filtersActive = hasActiveLogFilters(logSettings)
  const cliAliases = buildAccountAliases(connections)
  const [expandedLogs, setExpandedLogs] = useState<Set<string>>(() => new Set())
  const [savingMode, setSavingMode] = useState<string>()
  const [modeError, setModeError] = useState<string>()

  const modeValue: "off" | "minimal" | "detailed" = !logSettings.enabled
    ? "off"
    : logSettings.detailLevel === "minimal"
      ? "minimal"
      : "detailed"
  const isDetailed = logSettings.detailLevel !== "minimal"

  const summary = useMemo(() => {
    let ttftSum = 0
    let ttftCount = 0
    let tpsSum = 0
    let tpsCount = 0
    let totalTokens = 0
    let hasTokens = false
    let costUsd = 0
    let errors = 0

    for (const log of logs) {
      if (log.ttftMs != null && Number.isFinite(log.ttftMs)) {
        ttftSum += log.ttftMs
        ttftCount += 1
      }
      if (log.tps != null && Number.isFinite(log.tps)) {
        tpsSum += log.tps
        tpsCount += 1
      }
      if (log.totalTokens != null && Number.isFinite(log.totalTokens)) {
        totalTokens += log.totalTokens
        hasTokens = true
      }
      if (log.costUsd != null && Number.isFinite(log.costUsd) && log.costUsd > 0) {
        costUsd += log.costUsd
      }
      if (isErrorLog(log)) {
        errors += 1
      }
    }

    return {
      avgTtftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
      avgTps: tpsCount > 0 ? tpsSum / tpsCount : null,
      totalTokens,
      hasTokens,
      costUsd,
      errors,
    }
  }, [logs])

  const hasSummaryStats =
    isDetailed &&
    (summary.avgTtftMs != null ||
      summary.avgTps != null ||
      summary.hasTokens ||
      summary.costUsd > 0 ||
      summary.errors > 0)

  function toggleLog(key: string) {
    setExpandedLogs(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  async function changeCaptureMode(nextMode: "off" | "minimal" | "detailed") {
    if (!onSaveLogSettings || savingMode || nextMode === modeValue) return
    setSavingMode(nextMode)
    setModeError(undefined)
    try {
      const next: LogSettings =
        nextMode === "off"
          ? { ...logSettings, enabled: false }
          : { ...logSettings, enabled: true, detailLevel: nextMode }
      await onSaveLogSettings(next)
    } catch (e) {
      setModeError(formatError(e, "update log detail mode"))
    } finally {
      setSavingMode(undefined)
    }
  }

  return (
    <TooltipProvider delayDuration={150}>
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            {onSaveLogSettings && (
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                spacing={0}
                aria-label="Log detail mode"
                value={modeValue}
                onValueChange={v => {
                  if (v === "off" || v === "minimal" || v === "detailed") {
                    void changeCaptureMode(v)
                  }
                }}
              >
                <ToggleGroupItem
                  value="off"
                  disabled={!!savingMode}
                  aria-busy={savingMode === "off" || undefined}
                  className="px-3"
                >
                  {savingMode === "off" && <Spinner data-icon="inline-start" />}
                  No logs
                </ToggleGroupItem>
                <ToggleGroupItem
                  value="minimal"
                  disabled={!!savingMode}
                  aria-busy={savingMode === "minimal" || undefined}
                  className="px-3"
                >
                  {savingMode === "minimal" && <Spinner data-icon="inline-start" />}
                  Minimal info
                </ToggleGroupItem>
                <ToggleGroupItem
                  value="detailed"
                  disabled={!!savingMode}
                  aria-busy={savingMode === "detailed" || undefined}
                  className="px-3"
                >
                  {savingMode === "detailed" && <Spinner data-icon="inline-start" />}
                  All info
                </ToggleGroupItem>
              </ToggleGroup>
            )}

            {!logSettings.enabled ? (
              <Badge variant="warning">Logging paused</Badge>
            ) : filtersActive ? (
              <Badge variant="warning">Filters active</Badge>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={onOpenLogSettings}>
              <Settings data-icon="inline-start" />
              Log settings
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={logs.length === 0 || !!pending["clear-logs"]}
              aria-busy={!!pending["clear-logs"] || undefined}
              onClick={onClearLogs}
            >
              {pending["clear-logs"] ? (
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
          </div>
        </div>

        {(rowErrors["page:Logs"] || modeError) && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription>{modeError || rowErrors["page:Logs"]}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
            <span>
              {logs.length} / {logSettings.maxEntries} {logs.length === 1 ? "entry" : "entries"}
            </span>
            {logs.length > 0 && hasSummaryStats && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                {summary.avgTtftMs != null && (
                  <span>
                    Avg TTFT{" "}
                    <span className="font-medium text-foreground">
                      {formatDurationMs(summary.avgTtftMs)}
                    </span>
                  </span>
                )}
                {summary.avgTps != null && (
                  <span>
                    Avg TPS{" "}
                    <span className="font-medium text-foreground">
                      {formatTps(summary.avgTps)}
                    </span>
                  </span>
                )}
                {summary.hasTokens && (
                  <span>
                    Tokens{" "}
                    <span className="font-medium text-foreground">
                      {formatCompactTokens(summary.totalTokens)}
                    </span>
                  </span>
                )}
                {summary.costUsd > 0 && (
                  <span>
                    Est. cost{" "}
                    <span className="font-medium text-foreground">
                      {summary.costUsd < 0.0001
                        ? formatLogCost(summary.costUsd)
                        : formatUsd(summary.costUsd)}
                    </span>
                  </span>
                )}
                {summary.errors > 0 && (
                  <span className="font-medium text-destructive">
                    {summary.errors} {summary.errors === 1 ? "error" : "errors"}
                  </span>
                )}
              </div>
            )}
          </div>

          <Card>
            {!logs.length ? (
              <Empty className="border-0">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <LogsIcon />
                  </EmptyMedia>
                  {!logSettings.enabled ? (
                    <>
                      <EmptyTitle>Request logging is off</EmptyTitle>
                      <EmptyDescription>
                        Switch to Minimal info or All info above to start recording incoming
                        requests.
                      </EmptyDescription>
                    </>
                  ) : filtersActive ? (
                    <>
                      <EmptyTitle>No matching requests logged</EmptyTitle>
                      <EmptyDescription>
                        {logSettings.statusFilter === "errors"
                          ? "Status filter is set to Errors only (HTTP 400+) — successful requests are hidden. Change it to All in Log settings to see every request."
                          : logSettings.statusFilter === "success"
                            ? "Status filter is set to Success only — error responses are hidden."
                            : "Requests relayed through VibeRouter appear here unless excluded by your active log filters."}
                      </EmptyDescription>
                    </>
                  ) : (
                    <>
                      <EmptyTitle>No API requests yet</EmptyTitle>
                      <EmptyDescription>
                        {isDetailed
                          ? "Requests relayed through VibeRouter appear here with status codes, TTFT, TPS, and token usage once a client sends traffic."
                          : "Requests relayed through VibeRouter appear here with status codes and latency once a client sends traffic."}
                      </EmptyDescription>
                    </>
                  )}
                </EmptyHeader>
                <EmptyContent>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {!logSettings.enabled || filtersActive ? (
                      <>
                        <Button onClick={onOpenLogSettings}>Open log settings</Button>
                        <Button variant="outline" onClick={() => onGo("APIs")}>
                          Manage APIs
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button onClick={() => onGo("Providers")}>Set up a provider</Button>
                        <Button variant="outline" onClick={() => onGo("APIs")}>
                          Manage APIs
                        </Button>
                      </>
                    )}
                  </div>
                </EmptyContent>
              </Empty>
            ) : !isDetailed ? (
              <CardContent className="px-0">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="w-8 pl-4" aria-label="Expand error" />
                      <TableHead>Time</TableHead>
                      <TableHead>Provider</TableHead>
                      <TableHead>Model</TableHead>
                      <TableHead>Path</TableHead>
                      <TableHead className="text-right">Status</TableHead>
                      <TableHead className="pr-5 text-right">Latency</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {logs.map((log, i) => {
                      const rowKey = logRowKey(log, i)
                      const errRow = isErrorLog(log)
                      const expanded = errRow && expandedLogs.has(rowKey)
                      const providerDisplay = log.label || names[log.provider] || log.provider
                      const displayModel = log.model || log.requestedModel || "—"
                      const showPin = log.affinityHit === false && (log.strategy || log.reason)

                      return (
                        <React.Fragment key={rowKey}>
                          <TableRow
                            className={errRow ? "cursor-pointer" : undefined}
                            onClick={() => errRow && toggleLog(rowKey)}
                          >
                            <TableCell className="w-8 pl-4">
                              {errRow && (
                                <button
                                  type="button"
                                  className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                                  aria-expanded={expanded}
                                  aria-label={expanded ? "Collapse error details" : "Expand error details"}
                                  onClick={e => {
                                    e.stopPropagation()
                                    toggleLog(rowKey)
                                  }}
                                >
                                  {expanded ? (
                                    <ChevronDown className="size-4" aria-hidden="true" />
                                  ) : (
                                    <ChevronRight className="size-4" aria-hidden="true" />
                                  )}
                                </button>
                              )}
                            </TableCell>
                            <TableCell className="whitespace-nowrap tabular-nums text-muted-foreground">
                              {when(log.time)}
                            </TableCell>
                            <TableCell className="font-medium text-foreground">
                              <div className="flex items-center gap-1.5">
                                <span>
                                  {log.accountId && cliAliases[log.accountId] ? (
                                    <AccountName
                                      label={providerDisplay}
                                      alias={cliAliases[log.accountId]}
                                      display={emailDisplay}
                                    />
                                  ) : (
                                    providerDisplay
                                  )}
                                </span>
                                {showPin && (
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <span
                                        className="inline-flex shrink-0 cursor-help items-center text-muted-foreground hover:text-foreground"
                                        onClick={e => e.stopPropagation()}
                                        aria-label={formatRoutingTooltip(log)}
                                      >
                                        <Pin className="size-3.5" />
                                      </span>
                                    </TooltipTrigger>
                                    <TooltipContent side="top" sideOffset={6}>
                                      {formatRoutingTooltip(log)}
                                    </TooltipContent>
                                  </Tooltip>
                                )}
                              </div>
                            </TableCell>
                            <TableCell className="max-w-44 truncate font-mono text-xs text-muted-foreground">
                              {displayModel}
                            </TableCell>
                            <TableCell className="max-w-44 truncate font-mono text-xs text-muted-foreground">
                              {log.path}
                            </TableCell>
                            <TableCell className="text-right">
                              <Badge variant={statusVariant(log.status)} className="tabular-nums">
                                {log.status}
                              </Badge>
                            </TableCell>
                            <TableCell className="pr-5 text-right tabular-nums whitespace-nowrap text-foreground">
                              {formatDurationMs(log.ms)}
                            </TableCell>
                          </TableRow>
                          {expanded && (
                            <TableRow className="bg-muted/30 hover:bg-muted/30">
                              <TableCell colSpan={7} className="px-5 py-3">
                                <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap text-destructive">
                                  {log.error || `HTTP ${log.status} error (no error message returned by upstream)`}
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                        </React.Fragment>
                      )
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            ) : (
              <CardContent className="px-0">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="w-8 pl-4" aria-label="Expand" />
                      <TableHead>Time</TableHead>
                      <TableHead>Provider / Account</TableHead>
                      <TableHead>Model</TableHead>
                      <TableHead className="text-right">Tokens</TableHead>
                      <TableHead className="text-right">TTFT / TPS</TableHead>
                      <TableHead className="text-right">Status</TableHead>
                      <TableHead className="pr-5 text-right">Total</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {logs.map((log, i) => {
                      const rowKey = logRowKey(log, i)
                      const expanded = expandedLogs.has(rowKey)
                      const isWs = log.kind === "websocket" || log.protocol === "websocket"
                      const displayModel = log.model || log.requestedModel || "—"
                      const modelTitle =
                        log.requestedModel && log.model && log.requestedModel !== log.model
                          ? `${log.requestedModel} → ${log.model}`
                          : displayModel !== "—"
                            ? displayModel
                            : undefined
                      const tokensPresent = hasTokenData(log)
                      const promptTokens = promptTokenTotal(log)
                      const outputTokens = log.outputTokens ?? 0
                      const cachePct =
                        log.cachedTokens != null && log.cachedTokens > 0 && promptTokens > 0
                          ? Math.round((log.cachedTokens / promptTokens) * 100)
                          : null
                      const totalTokens =
                        log.totalTokens ?? (tokensPresent ? promptTokens + outputTokens : null)
                      const modeLabel = requestModeLabel(log)
                      const sourceLabel = log.sourceProvider
                        ? names[log.sourceProvider as keyof typeof names] ?? log.sourceProvider
                        : null
                      const providerDisplay = log.label || names[log.provider] || log.provider
                      const showPin = log.affinityHit === false && (log.strategy || log.reason)
                      const errRow = isErrorLog(log)

                      return (
                        <React.Fragment key={rowKey}>
                          <TableRow className="cursor-pointer" onClick={() => toggleLog(rowKey)}>
                            <TableCell className="w-8 pl-4">
                              <button
                                type="button"
                                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                                aria-expanded={expanded}
                                aria-label={
                                  expanded ? "Collapse request details" : "Expand request details"
                                }
                                onClick={e => {
                                  e.stopPropagation()
                                  toggleLog(rowKey)
                                }}
                              >
                                {expanded ? (
                                  <ChevronDown className="size-4" aria-hidden="true" />
                                ) : (
                                  <ChevronRight className="size-4" aria-hidden="true" />
                                )}
                              </button>
                            </TableCell>
                            <TableCell className="whitespace-nowrap tabular-nums text-muted-foreground">
                              <div className="flex flex-col gap-0.5">
                                <span>{when(log.time)}</span>
                                {log.streaming && (
                                  <Badge
                                    variant="success"
                                    className="h-4 px-1.5 text-[10px] font-medium"
                                  >
                                    <span
                                      className="size-1.5 rounded-full bg-success"
                                      aria-hidden="true"
                                    />
                                    Live
                                  </Badge>
                                )}
                              </div>
                            </TableCell>
                            <TableCell className="font-medium text-foreground">
                              <div className="flex flex-col gap-0.5">
                                <div className="flex items-center gap-1.5">
                                  <span>
                                    {log.accountId && cliAliases[log.accountId] ? (
                                      <AccountName
                                        label={providerDisplay}
                                        alias={cliAliases[log.accountId]}
                                        display={emailDisplay}
                                      />
                                    ) : (
                                      providerDisplay
                                    )}
                                  </span>
                                  {showPin && (
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <span
                                          className="inline-flex shrink-0 cursor-help items-center text-muted-foreground hover:text-foreground"
                                          onClick={e => e.stopPropagation()}
                                          aria-label={formatRoutingTooltip(log)}
                                        >
                                          <Pin className="size-3.5" />
                                        </span>
                                      </TooltipTrigger>
                                      <TooltipContent side="top" sideOffset={6}>
                                        {formatRoutingTooltip(log)}
                                      </TooltipContent>
                                    </Tooltip>
                                  )}
                                </div>
                                {log.accountId &&
                                  log.accountId !== log.label &&
                                  !cliAliases[log.accountId] && (
                                    <span className="font-mono text-[11px] font-normal text-muted-foreground">
                                      {shortKey(log.accountId)}
                                    </span>
                                  )}
                                {(isWs ||
                                  log.stream ||
                                  log.bridged ||
                                  (log.attempt != null && log.attempt > 1) ||
                                  log.fallbackFrom) && (
                                  <div className="mt-0.5 flex flex-wrap items-center gap-1">
                                    {isWs ? (
                                      <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                                        WS
                                      </Badge>
                                    ) : log.stream ? (
                                      <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                                        Stream
                                      </Badge>
                                    ) : null}
                                    {log.bridged && (
                                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                                        Bridged
                                      </Badge>
                                    )}
                                    {log.attempt != null && log.attempt > 1 && (
                                      <Badge variant="warning" className="h-4 px-1.5 text-[10px]">
                                        Retry #{log.attempt}
                                      </Badge>
                                    )}
                                    {log.fallbackFrom && (
                                      <Badge
                                        variant="warning"
                                        className="h-4 px-1.5 text-[10px]"
                                        title={`Fallback from ${log.fallbackFrom}`}
                                      >
                                        Fallback
                                      </Badge>
                                    )}
                                  </div>
                                )}
                              </div>
                            </TableCell>
                            <TableCell
                              className="max-w-44 truncate font-mono text-xs text-muted-foreground"
                              title={modelTitle}
                            >
                              {displayModel}
                            </TableCell>
                            <TableCell
                              className="text-right tabular-nums text-xs"
                              title={tokensPresent ? formatTokenTooltip(log) : undefined}
                            >
                              {tokensPresent ? (
                                <div className="flex flex-col items-end gap-0.5">
                                  <span className="whitespace-nowrap text-foreground">
                                    {log.inputTokens != null ||
                                    log.outputTokens != null ||
                                    (log.cachedTokens != null && log.cachedTokens > 0)
                                      ? `${formatCompactTokens(promptTokens)} / ${formatCompactTokens(outputTokens)}`
                                      : log.totalTokens != null
                                        ? formatCompactTokens(log.totalTokens)
                                        : "—"}
                                  </span>
                                  {cachePct != null && (
                                    <span className="text-[11px] text-muted-foreground">
                                      {cachePct}% cached
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell className="text-right tabular-nums text-xs whitespace-nowrap">
                              {log.ttftMs != null || log.ttfbMs != null || log.tps != null ? (
                                <div className="flex flex-col items-end gap-0.5">
                                  {log.ttftMs != null ? (
                                    <span className="text-foreground">
                                      {formatDurationMs(log.ttftMs)}
                                    </span>
                                  ) : log.ttfbMs != null ? (
                                    <span className="text-muted-foreground">
                                      {formatDurationMs(log.ttfbMs)}{" "}
                                      <span className="text-[10px] opacity-80">TTFB</span>
                                    </span>
                                  ) : null}
                                  {log.tps != null && (
                                    <span className="text-[11px] text-muted-foreground">
                                      {formatTps(log.tps)}
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell className="text-right">
                              <div className="flex flex-col items-end gap-0.5">
                                <Badge variant={statusVariant(log.status)} className="tabular-nums">
                                  {log.streaming && log.status === 0 ? "…" : log.status}
                                </Badge>
                                {isNotableFinishReason(log.finishReason) && (
                                  <span
                                    className="max-w-28 truncate font-mono text-[10px] text-muted-foreground"
                                    title={`Finish reason: ${log.finishReason}`}
                                  >
                                    {log.finishReason}
                                  </span>
                                )}
                              </div>
                            </TableCell>
                            <TableCell className="pr-5 text-right tabular-nums whitespace-nowrap">
                              <div className="flex flex-col items-end gap-0.5">
                                <span className="text-foreground">
                                  {formatDurationMs(log.ms)}
                                </span>
                                {log.costUsd != null && log.costUsd > 0 && (
                                  <span className="text-[11px] text-muted-foreground">
                                    {formatLogCost(log.costUsd)}
                                  </span>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                          {expanded && (
                            <TableRow className="bg-muted/30 hover:bg-muted/30">
                              <TableCell colSpan={8} className="p-0">
                                <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-3">
                                  {errRow && (
                                    <div className="md:col-span-3 flex flex-col gap-1 rounded-md border border-destructive/35 bg-destructive/10 px-3.5 py-2.5 text-destructive">
                                      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide">
                                        <AlertCircle className="size-3.5 shrink-0" />
                                        <span>Error message{log.status ? ` (HTTP ${log.status})` : ""}</span>
                                      </div>
                                      <pre className="font-mono text-xs break-words whitespace-pre-wrap">
                                        {log.error || `Request failed with HTTP ${log.status} (no error body returned by upstream).`}
                                      </pre>
                                    </div>
                                  )}

                                  <div className="rounded-md border bg-background p-3">
                                    <h4 className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                                      Timing &amp; Throughput
                                    </h4>
                                    <dl className="flex flex-col gap-1.5 text-xs">
                                      <DetailRow label="Total" value={formatDurationMs(log.ms)} />
                                      <DetailRow
                                        label="TTFB"
                                        value={
                                          log.ttfbMs != null ? formatDurationMs(log.ttfbMs) : "—"
                                        }
                                      />
                                      <DetailRow
                                        label="TTFT"
                                        value={
                                          log.ttftMs != null ? formatDurationMs(log.ttftMs) : "—"
                                        }
                                      />
                                      <DetailRow
                                        label="Generation"
                                        value={
                                          log.genMs != null ? formatDurationMs(log.genMs) : "—"
                                        }
                                      />
                                      <DetailRow
                                        label="Speed"
                                        value={log.tps != null ? formatTps(log.tps) : "—"}
                                      />
                                      <DetailRow
                                        label="Inter-token"
                                        value={log.itlMs != null ? formatItlMs(log.itlMs) : "—"}
                                      />
                                      <DetailRow
                                        label="Chunks"
                                        value={
                                          log.chunks != null ? log.chunks.toLocaleString() : "—"
                                        }
                                      />
                                      <DetailRow
                                        label="Response size"
                                        value={
                                          log.responseBytes != null
                                            ? formatBytes(log.responseBytes)
                                            : "—"
                                        }
                                      />
                                    </dl>
                                    <LatencyBreakdownBar log={log} />
                                  </div>

                                  <div className="rounded-md border bg-background p-3">
                                    <h4 className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                                      Tokens &amp; Cost
                                    </h4>
                                    {!tokensPresent && log.costUsd == null ? (
                                      <p className="text-xs text-muted-foreground">
                                        No token usage recorded for this request.
                                      </p>
                                    ) : (
                                      <dl className="flex flex-col gap-1.5 text-xs">
                                        <DetailRow
                                          label="Input (uncached)"
                                          value={
                                            log.inputTokens != null
                                              ? log.inputTokens.toLocaleString()
                                              : "—"
                                          }
                                        />
                                        {log.cachedTokens != null && (
                                          <DetailRow
                                            label="Cached read"
                                            value={
                                              cachePct != null
                                                ? `${log.cachedTokens.toLocaleString()} (${cachePct}%)`
                                                : log.cachedTokens.toLocaleString()
                                            }
                                          />
                                        )}
                                        {log.cacheWriteTokens != null &&
                                          log.cacheWriteTokens > 0 && (
                                            <DetailRow
                                              label="Cache write"
                                              value={log.cacheWriteTokens.toLocaleString()}
                                            />
                                          )}
                                        <DetailRow
                                          label="Output"
                                          value={
                                            log.outputTokens != null
                                              ? log.outputTokens.toLocaleString()
                                              : "—"
                                          }
                                        />
                                        {log.reasoningTokens != null &&
                                          log.reasoningTokens > 0 && (
                                            <DetailRow
                                              label="Reasoning"
                                              value={log.reasoningTokens.toLocaleString()}
                                            />
                                          )}
                                        <DetailRow
                                          label="Total tokens"
                                          value={
                                            totalTokens != null
                                              ? totalTokens.toLocaleString()
                                              : "—"
                                          }
                                        />
                                        <DetailRow
                                          label="Estimated cost"
                                          value={
                                            log.costUsd != null
                                              ? formatLogCost(log.costUsd)
                                              : "—"
                                          }
                                        />
                                      </dl>
                                    )}
                                  </div>

                                  <div className="rounded-md border bg-background p-3">
                                    <h4 className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                                      Request &amp; Routing
                                    </h4>
                                    <dl className="flex flex-col gap-1.5 text-xs">
                                      <DetailRow label="Path" value={log.path} mono />
                                      {log.kind && <DetailRow label="Kind" value={log.kind} mono />}
                                      {log.protocol && (
                                        <DetailRow label="Protocol" value={log.protocol} />
                                      )}
                                      {modeLabel && <DetailRow label="Mode" value={modeLabel} />}
                                      {log.requestedModel && (
                                        <DetailRow
                                          label="Requested model"
                                          value={log.requestedModel}
                                          mono
                                        />
                                      )}
                                      {log.model && log.model !== log.requestedModel && (
                                        <DetailRow label="Upstream model" value={log.model} mono />
                                      )}
                                      {(sourceLabel || log.subscription != null) && (
                                        <DetailRow
                                          label="Source"
                                          value={[
                                            sourceLabel,
                                            log.subscription != null
                                              ? log.subscription
                                                ? "Subscription"
                                                : "API"
                                              : null,
                                          ]
                                            .filter(Boolean)
                                            .join(" · ")}
                                        />
                                      )}
                                      {log.bridged && <DetailRow label="Bridged" value="Yes" />}
                                      {log.attempt != null && (
                                        <DetailRow label="Attempt" value={`#${log.attempt}`} />
                                      )}
                                      {log.finishReason && (
                                        <DetailRow
                                          label="Finish reason"
                                          value={log.finishReason}
                                          mono
                                        />
                                      )}
                                      {log.requestId && (
                                        <DetailRow label="Request ID" value={log.requestId} mono />
                                      )}
                                      {log.accountId && (
                                        <DetailRow
                                          label="Account ID"
                                          value={
                                            cliAliases[log.accountId] ? (
                                              <AccountName
                                                label={log.accountId}
                                                alias={cliAliases[log.accountId]}
                                                display={emailDisplay}
                                              />
                                            ) : (
                                              log.accountId
                                            )
                                          }
                                          mono={!cliAliases[log.accountId]}
                                        />
                                      )}
                                      {log.apiKeyId && (
                                        <DetailRow label="API Key ID" value={log.apiKeyId} mono />
                                      )}
                                      {log.clientKeyId && (
                                        <DetailRow
                                          label="Client Key ID"
                                          value={log.clientKeyId}
                                          mono
                                        />
                                      )}
                                      {log.strategy && (
                                        <DetailRow
                                          label="Strategy"
                                          value={log.strategy.replace(/_/g, " ")}
                                        />
                                      )}
                                      {log.reason && <DetailRow label="Reason" value={log.reason} />}
                                      {log.fallbackFrom && (
                                        <DetailRow
                                          label="Fallback from"
                                          value={log.fallbackFrom}
                                          mono
                                        />
                                      )}
                                      {log.shadowSelectedId && (
                                        <DetailRow
                                          label="Shadow pick"
                                          value={`${log.shadowSelectedId}${log.shadowReason ? ` (${log.shadowReason})` : ""}`}
                                          mono
                                        />
                                      )}
                                    </dl>
                                  </div>
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                        </React.Fragment>
                      )
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            )}
          </Card>
        </div>
      </div>
    </TooltipProvider>
  )
}
