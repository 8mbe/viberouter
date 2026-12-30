import React, { useEffect, useMemo, useState } from "react"
import {
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Clock3,
  Gauge,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react"
import { agyModels, agyPlanBadge } from "@/quota"
import {
  buildAccountAliases,
  formatCountdown,
  names,
  providerColorVar,
  time,
  when,
  type AccountGroup,
  type Bucket,
  type Category,
  type Connection,
  type CooldownView,
  type DialogState,
  type EmailDisplay,
  type Page,
  type Provider,
  type Snapshot,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { AccountName, ProviderIcon } from "@/components/brand-icons"
import {
  BucketGraph,
  pickLimitingBucket,
  QuotaChart,
  QuotaMeter,
} from "@/components/quota-charts"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

export interface QuotasViewProps {
  data: Snapshot
  page: Page
  detail?: Provider
  cliConnections: Connection[]
  quotaProfiles: Connection[]
  quotaProviders: Provider[]
  quotaFilter: string
  profileCount: number
  updated: number
  pollError: string
  pending: Record<string, string>
  rowErrors: Record<string, string>
  rowNotices: Record<string, string>
  viewed: Record<string, string>
  signingIn: boolean
  cooldowns?: CooldownView[]
  emailDisplay?: EmailDisplay
  providerNotice?: string
  providerError?: string
  detailLoginPending?: string
  detailLoginDisabledReason?: string
  groupsFor: (id: string) => AccountGroup[]
  profilesFor: (p: Provider) => Connection[]
  connections: (p: Provider) => Connection[]
  installed: (p: Provider) => boolean
  hasCachedReadings: (c: Connection) => boolean
  onFilterChange: (next: string) => void
  onViewChange: (provider: Provider, id: string) => void
  onRefresh: (manual?: boolean) => void
  onGo: (next: Page, nextCategory?: Category) => void
  onAdd: (p: Provider) => void
  onOpenDialog: (next: DialogState) => void
  onSelectConnection: (id: string, feedbackKey: string) => void
  onStartLogin: (provider: Provider, id?: string) => void
}

const COMBINED_ID = "__combined__"

function CombinedMeter({
  period,
  totalLeft,
  totalCapacity,
  nextReset,
  provider,
}: {
  period: string
  totalLeft: number
  totalCapacity: number
  nextReset?: number
  provider?: Provider
}) {
  const label = period === "5h" ? "5-hour" : period === "weekly" ? "Weekly" : period
  const pct = totalCapacity > 0 ? Math.min(100, Math.max(0, (totalLeft / totalCapacity) * 100)) : 0
  const barColor = providerColorVar(provider)

  return (
    <div className="flex flex-col gap-2 rounded-2xl border bg-muted/35 p-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-foreground/75">{label}</span>
          <span className="text-sm font-semibold tabular-nums text-foreground">
            {Math.round(totalLeft)}%{" "}
            <span className="font-normal text-foreground/70">of {totalCapacity}%</span>
          </span>
        </div>
        {nextReset != null && Number.isFinite(nextReset) && (
          <span className="text-xs tabular-nums text-foreground/80">Next reset {when(nextReset)}</span>
        )}
      </div>
      <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-secondary" aria-hidden="true">
        <div
          className="h-full rounded-full transition-[width] duration-300"
          style={{ width: `${pct}%`, backgroundColor: barColor }}
        />
      </div>
    </div>
  )
}

function buildCombinedBucket(buckets: Bucket[]): Bucket | undefined {
  const active = buckets.filter(b => !b.disabled)
  if (!active.length) return undefined
  const timeSet = new Set<number>()
  for (const b of active) {
    for (const [t] of b.history) timeSet.add(t)
  }
  const times = [...timeSet].sort((a, b) => a - b)
  const history: [number, number][] = times.map(t => {
    let sum = 0
    let count = 0
    for (const b of active) {
      let val: number | undefined
      for (let i = b.history.length - 1; i >= 0; i--) {
        if (b.history[i][0] <= t) {
          val = b.history[i][1]
          break
        }
      }
      if (val === undefined && b.remaining_fraction != null) val = b.remaining_fraction
      if (val !== undefined) {
        sum += val
        count++
      }
    }
    return [t, count > 0 ? sum / count : 0]
  })
  const fracs = active.map(b => b.remaining_fraction).filter((v): v is number => v != null)
  const avgFrac = fracs.length ? fracs.reduce((a, b) => a + b, 0) / fracs.length : undefined
  const resets = active
    .map(b => (b.reset_time ? Date.parse(b.reset_time) : NaN))
    .filter(t => Number.isFinite(t))
    .sort((a, b) => a - b)
  return {
    window: active[0].window,
    remaining_fraction: avgFrac,
    reset_time: resets.length ? new Date(resets[0]).toISOString() : undefined,
    disabled: false,
    history,
  }
}

function buildCombinedConnection(provider: Provider, accounts: Connection[]): Connection | undefined {
  const withReadings = accounts.filter(a => a.readings.length > 0)
  if (!withReadings.length) return undefined
  const timeSet = new Set<number>()
  for (const a of withReadings) {
    for (const r of a.readings) timeSet.add(r.time)
  }
  const times = [...timeSet].sort((a, b) => a - b)
  const readings = times.map(t => {
    let shortSum = 0
    let weekSum = 0
    let count = 0
    let nextShortReset = Infinity
    let nextWeekReset = Infinity
    for (const a of withReadings) {
      let r = a.readings[0]
      for (let i = a.readings.length - 1; i >= 0; i--) {
        if (a.readings[i].time <= t) {
          r = a.readings[i]
          break
        }
      }
      shortSum += r.short
      weekSum += r.week
      count++
      if (r.short_reset > t && r.short_reset < nextShortReset) nextShortReset = r.short_reset
      if (r.week_reset > t && r.week_reset < nextWeekReset) nextWeekReset = r.week_reset
    }
    const last0 = withReadings[0].readings.at(-1)!
    return {
      time: t,
      short: Math.round(shortSum / Math.max(1, count)),
      week: Math.round(weekSum / Math.max(1, count)),
      short_reset: Number.isFinite(nextShortReset) ? nextShortReset : last0.short_reset,
      week_reset: Number.isFinite(nextWeekReset) ? nextWeekReset : last0.week_reset,
    }
  })
  return {
    ...withReadings[0],
    id: `${provider}-combined`,
    label: `Combined (${accounts.length})`,
    readings,
  }
}

export function QuotasView({
  data,
  page,
  detail,
  cliConnections,
  quotaProfiles,
  quotaProviders,
  quotaFilter,
  profileCount,
  updated,
  pollError,
  pending,
  rowErrors,
  rowNotices,
  viewed,
  signingIn,
  cooldowns = [],
  emailDisplay = "no",
  providerNotice,
  providerError,
  detailLoginPending,
  detailLoginDisabledReason,
  groupsFor,
  profilesFor,
  connections,
  installed,
  hasCachedReadings,
  onFilterChange,
  onViewChange,
  onRefresh,
  onGo,
  onAdd,
  onOpenDialog,
  onSelectConnection,
  onStartLogin,
}: QuotasViewProps) {
  const [tickNow, setTickNow] = useState(() => Date.now())

  useEffect(() => {
    if (!cooldowns.length) return
    const id = window.setInterval(() => setTickNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [cooldowns.length])

  const activeCooldownMap = useMemo(() => {
    const map = new Map<string, CooldownView>()
    for (const cd of cooldowns) {
      if (cd.cooldownUntil > tickNow) map.set(cd.targetId, cd)
    }
    return map
  }, [cooldowns, tickNow])

  if (page === "Quotas" && !quotaProfiles.length) {
    return (
      <Card>
        <Empty className="border-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Gauge />
            </EmptyMedia>
            <EmptyTitle>
              {cliConnections.length ? "No quota readings yet" : "No provider accounts connected"}
            </EmptyTitle>
            <EmptyDescription>
              {cliConnections.length
                ? "Quotas tracks 5-hour and weekly usage limits across your CLI accounts. Sign in, launch a session through VibeRouter, or record limits manually."
                : "Quotas tracks 5-hour and weekly usage limits, pace markers, and depletion forecasts for Claude Code, Codex, and Antigravity."}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {cliConnections.length ? (
                <>
                  <Button onClick={() => onGo("Providers")}>Manage providers</Button>
                  {cliConnections.some(c => c.provider !== "codex") && (
                    <Button
                      variant="outline"
                      onClick={() => {
                        const target = cliConnections.find(c => c.provider !== "codex")!
                        onOpenDialog({ action: "reading", provider: target.provider, id: target.id })
                      }}
                    >
                      Record limits
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <Button onClick={() => onAdd("claude")}>
                    <Plus data-icon="inline-start" />
                    Add profile
                  </Button>
                  <Button variant="outline" onClick={() => onGo("Providers")}>
                    Manage providers
                  </Button>
                </>
              )}
            </div>
          </EmptyContent>
        </Empty>
      </Card>
    )
  }

  const overviewProviders = detail
    ? []
    : quotaProviders.filter(p => quotaFilter === "all" || quotaFilter === p)

  const detailAccounts = detail ? connections(detail) : []
  const aliases = useMemo(() => buildAccountAliases(data.connections), [data.connections])
  const aliasFor = (acc: Connection) => aliases[acc.id] ?? acc.label

  return (
    <div className="flex flex-col gap-5">
      {detail ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" size="sm" onClick={() => onGo("Providers")}>
            <ChevronLeft data-icon="inline-start" />
            All providers
          </Button>
          <Button variant="outline" size="sm" onClick={() => onAdd(detail)}>
            <Plus data-icon="inline-start" />
            Add profile
          </Button>
        </div>
      ) : (
        <div className="overflow-x-auto pb-1">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            spacing={0}
            aria-label="Filter quotas by provider"
            value={quotaFilter}
            onValueChange={v => {
              if (v) onFilterChange(v)
            }}
          >
            <ToggleGroupItem value="all" className="gap-1.5 px-3">
              <span>All</span>
              <span className="text-xs tabular-nums opacity-75">{profileCount}</span>
            </ToggleGroupItem>
            {quotaProviders.map(p => (
              <ToggleGroupItem key={p} value={p} className="gap-1.5 px-3">
                <ProviderIcon p={p} className="size-4" />
                <span>{names[p]}</span>
                <span className="text-xs tabular-nums opacity-75">
                  {profilesFor(p).length}
                </span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      )}

      {providerNotice && (
        <div className="flex">
          <Badge variant="success" role="status">
            <CheckCircle2 data-icon="inline-start" />
            {providerNotice}
          </Badge>
        </div>
      )}

      {providerError && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{providerError}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-4 text-xs text-foreground/80">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-4 rounded-full bg-foreground" aria-hidden="true" />
            Used
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className="h-0 w-4 border-t-2 border-dashed border-foreground/80"
              aria-hidden="true"
            />
            Projected
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className="h-0 w-4 border-t-2 border-dotted border-pace-line"
              aria-hidden="true"
            />
            Even pace
          </span>
        </div>

        <div className="flex items-center gap-2.5 text-xs text-foreground/80">
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <Clock3 className="size-3.5 shrink-0" />
            <span>
              Checked {updated ? time(updated) : "—"}
              {pollError && <span className="ml-1 text-warning-foreground">(stale)</span>}
            </span>
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={!!pending["manual-refresh"]}
            aria-busy={!!pending["manual-refresh"] || undefined}
            title={pending["manual-refresh"] ? "Refreshing quotas" : "Refresh quotas now"}
            onClick={() => onRefresh(true)}
          >
            {pending["manual-refresh"] ? (
              <>
                <Spinner data-icon="inline-start" />
                Refreshing…
              </>
            ) : (
              <>
                <RefreshCw data-icon="inline-start" />
                Refresh
              </>
            )}
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-4">
        {detail && !detailAccounts.length && (
          <Card>
            <Empty className="border-0">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ProviderIcon p={detail} className="size-5" />
                </EmptyMedia>
                <EmptyTitle>No {names[detail]} profiles yet</EmptyTitle>
                <EmptyDescription>
                  {installed(detail)
                    ? `Sign in with ${names[detail]} or add a named profile to track usage quotas and switch accounts.`
                    : `Install the ${names[detail]} CLI on this machine to sign in, or add a profile to prepare its configuration.`}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {installed(detail) && (
                    <Button
                      disabled={!!detailLoginDisabledReason}
                      aria-busy={!!detailLoginPending || undefined}
                      title={detailLoginDisabledReason}
                      onClick={() => onStartLogin(detail)}
                    >
                      {detailLoginPending ? (
                        <>
                          <Spinner data-icon="inline-start" />
                          {detailLoginPending}
                        </>
                      ) : (
                        "Sign in"
                      )}
                    </Button>
                  )}
                  <Button
                    variant={installed(detail) ? "outline" : "default"}
                    onClick={() => onAdd(detail)}
                  >
                    Add profile
                  </Button>
                </div>
              </EmptyContent>
            </Empty>
          </Card>
        )}

        {!detail &&
          overviewProviders.map(p => {
            const group = profilesFor(p)
            const selectedView = viewed[p]
            const isCombined = group.length > 1 && selectedView === COMBINED_ID
            const c = group.find(a => a.id === selectedView) || group.find(a => a.active) || group[0]
            if (!c) return null

            const quotaGroups = groupsFor(c.id)
            const agyPlan = p === "agy" && !isCombined ? agyPlanBadge(quotaGroups) : undefined
            const agyAllModels =
              p === "agy" && !isCombined ? quotaGroups.flatMap(g => agyModels(g.description)) : []
            const status = data.codex[c.id]
            const cachedFallback = !isCombined && hasCachedReadings(c)
            const available = isCombined
              ? group.some(a => quotaProfiles.includes(a))
              : quotaProfiles.includes(c)
            const cd = !isCombined ? activeCooldownMap.get(c.id) : undefined
            const coolingInGroup = group.filter(a => activeCooldownMap.has(a.id)).length
            const cardError = rowErrors["select:" + c.id] || rowErrors["card:" + c.id]
            const cardNotice = rowNotices["select:" + c.id] || rowNotices["card:" + c.id]

            // Combined data (only computed when user selects "Combined (N)" on multi-account providers)
            const combinedByGroup =
              isCombined && (p === "agy" || p === "acp")
                ? (() => {
                    const map = new Map<
                      string,
                      { name: string; description?: string | null; bucketsByWindow: Map<string, Bucket[]> }
                    >()
                    for (const acc of group) {
                      for (const g of groupsFor(acc.id)) {
                        const existing = map.get(g.name)
                        const entry = existing ?? {
                          name: g.name,
                          description: g.description,
                          bucketsByWindow: new Map<string, Bucket[]>(),
                        }
                        if (!existing) map.set(g.name, entry)
                        for (const b of g.buckets) {
                          const list = entry.bucketsByWindow.get(b.window) ?? []
                          list.push(b)
                          entry.bucketsByWindow.set(b.window, list)
                        }
                      }
                    }
                    return [...map.values()]
                  })()
                : []

            const combinedConn =
              isCombined && p !== "agy" && p !== "acp"
                ? buildCombinedConnection(p, group)
                : undefined

            const combinedShort =
              isCombined && p !== "agy" && p !== "acp"
                ? group.reduce((sum, a) => sum + (a.readings.at(-1)?.short ?? 0), 0)
                : 0
            const combinedWeek =
              isCombined && p !== "agy" && p !== "acp"
                ? group.reduce((sum, a) => sum + (a.readings.at(-1)?.week ?? 0), 0)
                : 0
            const combinedNextShort =
              isCombined && p !== "agy" && p !== "acp"
                ? Math.min(
                    ...group
                      .map(a => a.readings.at(-1)?.short_reset ?? Infinity)
                      .filter(t => Number.isFinite(t)),
                  )
                : undefined
            const combinedNextWeek =
              isCombined && p !== "agy" && p !== "acp"
                ? Math.min(
                    ...group
                      .map(a => a.readings.at(-1)?.week_reset ?? Infinity)
                      .filter(t => Number.isFinite(t)),
                  )
                : undefined

            return (
              <Card key={p}>
                <CardHeader>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <ProviderIcon p={p} className="size-5" />
                    <CardTitle className="truncate">{names[p]}</CardTitle>
                    {isCombined && (
                      <Badge variant="secondary" className="tabular-nums">
                        {group.length} accounts combined
                      </Badge>
                    )}
                    {agyPlan && (
                      <Badge
                        variant={agyPlan === "Paid plan" ? "success" : "secondary"}
                        title={
                          agyAllModels.length
                            ? `Included models: ${agyAllModels.join(", ")}`
                            : undefined
                        }
                      >
                        {agyPlan}
                      </Badge>
                    )}
                    {!isCombined && emailDisplay !== "no" && c.email && (
                      <span
                        className={cn(
                          "truncate text-xs text-muted-foreground",
                          emailDisplay === "blurred" && "blur-[4px] select-none",
                        )}
                      >
                        {c.email}
                      </span>
                    )}
                    {cd && (
                      <Badge
                        variant="warning"
                        className="tabular-nums"
                        title={cd.reason || undefined}
                      >
                        <Clock className="mr-1 size-3" />
                        Cooling {formatCountdown(cd.cooldownUntil - tickNow)}
                      </Badge>
                    )}
                    {isCombined && coolingInGroup > 0 && (
                      <Badge variant="warning" className="tabular-nums">
                        {coolingInGroup} cooling
                      </Badge>
                    )}
                    {cachedFallback && (
                      <Badge variant="warning">Limits unavailable — showing last reading</Badge>
                    )}
                    {cardNotice && (
                      <Badge variant="success" role="status">
                        {cardNotice}
                      </Badge>
                    )}
                  </div>

                  <CardAction>
                    {group.length > 1 ? (
                      <Select
                        value={isCombined ? COMBINED_ID : c.id}
                        onValueChange={v => onViewChange(p, v)}
                      >
                        <SelectTrigger size="sm" aria-label="Viewing profile" className="min-w-40">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent position="popper" align="end">
                          <SelectGroup>
                            <SelectItem value={COMBINED_ID}>
                              Combined ({group.length} accounts)
                            </SelectItem>
                            {group.map(a => {
                              const plan = p === "agy" ? agyPlanBadge(groupsFor(a.id)) : undefined
                              return (
                                <SelectItem key={a.id} value={a.id}>
                                  <span className="inline-flex items-center gap-1">
                                    <AccountName
                                      label={a.label}
                                      alias={aliasFor(a)}
                                      display={emailDisplay}
                                    />
                                    {plan && <span>({plan})</span>}
                                  </span>
                                </SelectItem>
                              )
                            })}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    ) : (
                      <AccountName
                        label={c.label}
                        alias={aliasFor(c)}
                        display={emailDisplay}
                        className="text-xs text-muted-foreground"
                      />
                    )}
                  </CardAction>
                </CardHeader>

                <CardContent className="flex flex-col gap-4">
                  {cardError && (
                    <Alert variant="destructive">
                      <AlertCircle />
                      <AlertDescription>{cardError}</AlertDescription>
                    </Alert>
                  )}

                  {p === "codex" && group.length > 1 && (
                    <div className="flex flex-wrap gap-2" role="group" aria-label="Codex profiles">
                      <Button
                        variant={isCombined ? "secondary" : "outline"}
                        size="xs"
                        aria-pressed={isCombined}
                        onClick={() => onViewChange("codex", COMBINED_ID)}
                        className={cn("tabular-nums", isCombined && "ring-1 ring-border")}
                      >
                        Combined ({group.length})
                      </Button>
                      {group.map(a => {
                        const r = a.readings.at(-1)
                        const selected = !isCombined && a.id === c.id
                        return (
                          <Button
                            key={a.id}
                            variant={selected ? "secondary" : "outline"}
                            size="xs"
                            aria-pressed={selected}
                            onClick={() => onViewChange("codex", a.id)}
                            className={cn("tabular-nums", selected && "ring-1 ring-border")}
                          >
                            <AccountName
                              label={a.label}
                              alias={aliasFor(a)}
                              display={emailDisplay}
                            />
                            {a.active ? " (default)" : ""} ·{" "}
                            {r ? `5h ${r.short}% · Week ${r.week}%` : data.codex[a.id] || "Checking"}
                          </Button>
                        )
                      })}
                    </div>
                  )}

                  {!available ? (
                    <p className="text-sm text-muted-foreground">
                      {status === "Signing in"
                        ? "Complete sign-in in your browser."
                        : p === "claude"
                          ? "Launch Claude Code through VibeRouter or record limits to see quota history."
                          : p === "codex"
                            ? "Sign in with Codex or wait for the next check to read your usage limits."
                            : "Sign in and open Antigravity to populate usage buckets."}
                    </p>
                  ) : isCombined && (p === "agy" || p === "acp") && combinedByGroup.length > 0 ? (
                    <div className="flex flex-col gap-5">
                      {combinedByGroup.map(g => {
                        const models = agyModels(g.description)
                        const combinedBuckets = [...g.bucketsByWindow.entries()]
                          .map(([win, list]) => ({
                            window: win,
                            list,
                            combined: buildCombinedBucket(list),
                          }))
                          .filter(item => item.combined !== undefined)
                        const limiting = pickLimitingBucket(
                          combinedBuckets
                            .map(b => b.combined!)
                            .filter(Boolean),
                        )
                        return (
                          <section key={g.name} className="flex flex-col gap-4">
                            <div className="flex flex-col gap-0.5">
                              <h3 className="text-sm font-medium text-foreground">{g.name}</h3>
                              {models.length > 0 && (
                                <p className="text-xs text-muted-foreground">
                                  {models.join(" · ")}
                                </p>
                              )}
                            </div>
                            <div
                              className={cn(
                                "grid grid-cols-1 gap-3",
                                combinedBuckets.length > 1 && "sm:grid-cols-2",
                              )}
                            >
                              {combinedBuckets.map(({ window: win, list }) => {
                                const active = list.filter(
                                  b => !b.disabled && b.remaining_fraction != null,
                                )
                                const totalLeft = active.reduce(
                                  (sum, b) => sum + Math.round((b.remaining_fraction ?? 0) * 100),
                                  0,
                                )
                                const resets = active
                                  .map(b => (b.reset_time ? Date.parse(b.reset_time) : NaN))
                                  .filter(t => Number.isFinite(t))
                                const nextReset = resets.length ? Math.min(...resets) : undefined
                                return (
                                  <CombinedMeter
                                    key={win}
                                    period={win}
                                    provider={p}
                                    totalLeft={totalLeft}
                                    totalCapacity={active.length * 100}
                                    nextReset={nextReset}
                                  />
                                )
                              })}
                            </div>
                            {limiting && (
                              <BucketGraph
                                key={`${g.name}-${limiting.window}`}
                                bucket={limiting}
                                provider={p}
                              />
                            )}
                          </section>
                        )
                      })}
                    </div>
                  ) : isCombined && combinedConn ? (
                    <div className="flex flex-col gap-4">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <CombinedMeter
                          period="5h"
                          provider={p}
                          totalLeft={combinedShort}
                          totalCapacity={group.length * 100}
                          nextReset={Number.isFinite(combinedNextShort) ? combinedNextShort : undefined}
                        />
                        <CombinedMeter
                          period="weekly"
                          provider={p}
                          totalLeft={combinedWeek}
                          totalCapacity={group.length * 100}
                          nextReset={Number.isFinite(combinedNextWeek) ? combinedNextWeek : undefined}
                        />
                      </div>
                      <QuotaChart key={combinedConn.id} account={combinedConn} hideMeters />
                    </div>
                  ) : (p === "agy" || p === "acp") && quotaGroups.length > 0 ? (
                    <div className="flex flex-col gap-5">
                      {quotaGroups.map(g => {
                        const models = agyModels(g.description)
                        const limitingBucket = pickLimitingBucket(g.buckets)
                        return (
                          <section key={g.name} className="flex flex-col gap-4">
                            <div className="flex flex-col gap-0.5">
                              <h3 className="text-sm font-medium text-foreground">{g.name}</h3>
                              {models.length > 0 && (
                                <p className="text-xs text-muted-foreground">
                                  {models.join(" · ")}
                                </p>
                              )}
                            </div>
                            <div
                              className={cn(
                                "grid grid-cols-1 gap-3",
                                g.buckets.length > 1 && "sm:grid-cols-2",
                              )}
                            >
                              {g.buckets.map(bucket => (
                                <QuotaMeter
                                  key={bucket.window}
                                  period={bucket.window}
                                  provider={p}
                                  left={
                                    bucket.disabled || bucket.remaining_fraction == null
                                      ? undefined
                                      : Math.round(bucket.remaining_fraction * 100)
                                  }
                                  reset={
                                    bucket.reset_time ? Date.parse(bucket.reset_time) : undefined
                                  }
                                />
                              ))}
                            </div>
                            {limitingBucket && (
                              <BucketGraph
                                key={limitingBucket.window}
                                bucket={limitingBucket}
                                provider={p}
                              />
                            )}
                          </section>
                        )
                      })}
                    </div>
                  ) : (
                    <QuotaChart key={c.id} account={c} />
                  )}
                </CardContent>

                <CardFooter className="flex-wrap justify-between gap-3 border-t">
                  <span className="text-xs font-medium text-foreground/80">
                    {isCombined
                      ? `${group.length} ${names[p]} accounts`
                      : status ||
                        (p === "acp"
                          ? "ACP agent"
                          : installed(p)
                            ? "CLI installed"
                            : "CLI missing")}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {!isCombined && p !== "codex" && p !== "acp" && !quotaGroups.length && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onOpenDialog({ action: "reading", provider: p, id: c.id })}
                      >
                        Record limits
                      </Button>
                    )}
                    {p === "acp" ? (
                      <Button variant="ghost" size="sm" onClick={() => onGo("APIs")}>
                        Manage in APIs
                        <ChevronRight data-icon="inline-end" />
                      </Button>
                    ) : (
                      <Button variant="ghost" size="sm" onClick={() => onGo(p)}>
                        Manage accounts
                        <ChevronRight data-icon="inline-end" />
                      </Button>
                    )}
                  </div>
                </CardFooter>
              </Card>
            )
          })}

        {detail &&
          detailAccounts.map(c => {
            const p = c.provider
            const quotaGroups = groupsFor(c.id)
            const agyPlan = p === "agy" ? agyPlanBadge(quotaGroups) : undefined
            const agyAllModels = p === "agy" ? quotaGroups.flatMap(g => agyModels(g.description)) : []
            const status = data.codex[c.id]
            const cachedFallback = hasCachedReadings(c)
            const available = quotaProfiles.includes(c)
            const cd = activeCooldownMap.get(c.id)
            const selectKey = "select:" + c.id
            const loginKey = "login:" + c.id
            const removeDisabledReason = pending["delete:" + c.id]
              ? "Removing profile"
              : status === "Signing in"
                ? "Finish signing in before removing this profile"
                : undefined
            const loginDisabledReason = pending[loginKey]
              ? "Starting browser sign-in"
              : signingIn
                ? "Finish the sign-in currently open in your browser"
                : !installed(p)
                  ? `${names[p]} CLI is not installed on this machine`
                  : undefined
            const cardError = rowErrors[selectKey] || rowErrors["card:" + c.id]
            const cardNotice = rowNotices[selectKey] || rowNotices["card:" + c.id]

            return (
              <Card key={c.id}>
                <CardHeader>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <ProviderIcon p={p} className="size-5" />
                    <CardTitle className="truncate">
                      <AccountName
                        label={c.label}
                        alias={aliasFor(c)}
                        display={emailDisplay}
                      />
                    </CardTitle>
                    {c.active && <Badge variant="secondary">Preferred</Badge>}
                    {emailDisplay !== "no" && c.email && (
                      <span
                        className={cn(
                          "truncate text-xs text-muted-foreground",
                          emailDisplay === "blurred" && "blur-[4px] select-none",
                        )}
                      >
                        {c.email}
                      </span>
                    )}
                    {agyPlan && (
                      <Badge
                        variant={agyPlan === "Paid plan" ? "success" : "secondary"}
                        title={
                          agyAllModels.length
                            ? `Included models: ${agyAllModels.join(", ")}`
                            : undefined
                        }
                      >
                        {agyPlan}
                      </Badge>
                    )}
                    {cd && (
                      <Badge
                        variant="warning"
                        className="tabular-nums"
                        title={cd.reason || undefined}
                      >
                        <Clock className="mr-1 size-3" />
                        Cooling {formatCountdown(cd.cooldownUntil - tickNow)}
                      </Badge>
                    )}
                    {cachedFallback && (
                      <Badge variant="warning">Limits unavailable — showing last reading</Badge>
                    )}
                    {cardNotice && (
                      <Badge variant="success" role="status">
                        {cardNotice}
                      </Badge>
                    )}
                  </div>

                  <CardAction>
                    <div className="flex items-center gap-1.5">
                      {!c.active && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!!pending[selectKey]}
                          aria-busy={!!pending[selectKey] || undefined}
                          title={pending[selectKey] ? "Updating preferred profile" : undefined}
                          onClick={() => onSelectConnection(c.id, selectKey)}
                        >
                          {pending[selectKey] ? (
                            <>
                              <Spinner data-icon="inline-start" />
                              Saving…
                            </>
                          ) : (
                            "Make preferred"
                          )}
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onOpenDialog({ action: "rename", provider: p, id: c.id })}
                      >
                        Rename
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        disabled={!!removeDisabledReason}
                        aria-label={`Remove ${c.label}`}
                        title={removeDisabledReason || "Remove profile"}
                        onClick={() => onOpenDialog({ action: "delete", provider: p, id: c.id })}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  </CardAction>
                </CardHeader>

                <CardContent className="flex flex-col gap-4">
                  {cardError && (
                    <Alert variant="destructive">
                      <AlertCircle />
                      <AlertDescription>{cardError}</AlertDescription>
                    </Alert>
                  )}

                  {!available ? (
                    <p className="text-sm text-muted-foreground">
                      {status === "Signing in"
                        ? "Complete sign-in in your browser."
                        : p === "claude"
                          ? "Launch Claude Code through VibeRouter or record limits to see quota history."
                          : p === "codex"
                            ? "Sign in with Codex or wait for the next check to read your usage limits."
                            : "Sign in and open Antigravity to populate usage buckets."}
                    </p>
                  ) : (p === "agy" || p === "acp") && quotaGroups.length > 0 ? (
                    <div className="flex flex-col gap-5">
                      {quotaGroups.map(g => {
                        const models = agyModels(g.description)
                        const limitingBucket = pickLimitingBucket(g.buckets)
                        return (
                          <section key={g.name} className="flex flex-col gap-4">
                            <div className="flex flex-col gap-0.5">
                              <h3 className="text-sm font-medium text-foreground">{g.name}</h3>
                              {models.length > 0 && (
                                <p className="text-xs text-muted-foreground">
                                  {models.join(" · ")}
                                </p>
                              )}
                            </div>
                            <div
                              className={cn(
                                "grid grid-cols-1 gap-3",
                                g.buckets.length > 1 && "sm:grid-cols-2",
                              )}
                            >
                              {g.buckets.map(bucket => (
                                <QuotaMeter
                                  key={bucket.window}
                                  period={bucket.window}
                                  provider={p}
                                  left={
                                    bucket.disabled || bucket.remaining_fraction == null
                                      ? undefined
                                      : Math.round(bucket.remaining_fraction * 100)
                                  }
                                  reset={
                                    bucket.reset_time ? Date.parse(bucket.reset_time) : undefined
                                  }
                                />
                              ))}
                            </div>
                            {limitingBucket && (
                              <BucketGraph
                                key={limitingBucket.window}
                                bucket={limitingBucket}
                                provider={p}
                              />
                            )}
                          </section>
                        )
                      })}
                    </div>
                  ) : (
                    <QuotaChart key={c.id} account={c} />
                  )}
                </CardContent>

                <CardFooter className="flex-wrap justify-between gap-3 border-t">
                  <span className="text-xs font-medium text-foreground/80">
                    {status ||
                      (p === "acp"
                        ? "ACP agent"
                        : installed(p)
                          ? "CLI installed"
                          : "CLI missing")}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {!available && p !== "acp" && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!!loginDisabledReason}
                        aria-busy={!!pending[loginKey] || undefined}
                        title={loginDisabledReason}
                        onClick={() => onStartLogin(p, c.id)}
                      >
                        {pending[loginKey] ? (
                          <>
                            <Spinner data-icon="inline-start" />
                            Opening browser…
                          </>
                        ) : (
                          "Sign in"
                        )}
                      </Button>
                    )}
                    {p !== "codex" && p !== "acp" && !quotaGroups.length && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onOpenDialog({ action: "reading", provider: p, id: c.id })}
                      >
                        Record limits
                      </Button>
                    )}
                  </div>
                </CardFooter>
              </Card>
            )
          })}
      </div>
    </div>
  )
}
