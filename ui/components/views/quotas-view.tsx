import React from "react"
import {
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Gauge,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react"
import { agyModels, agyPlanBadge } from "@/quota"
import {
  names,
  time,
  type AccountGroup,
  type Category,
  type Connection,
  type DialogState,
  type Page,
  type Provider,
  type Snapshot,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { ProviderIcon } from "@/components/brand-icons"
import { BucketGraph, pickLimitingBucket, QuotaChart, QuotaMeter } from "@/components/quota-charts"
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

  const displayedAccounts = detail
    ? connections(detail)
    : quotaProviders
        .filter(p => quotaFilter === "all" || quotaFilter === p)
        .map(p => {
          const group = profilesFor(p)
          return group.find(c => c.id === viewed[p]) || group.find(c => c.active) || group[0]
        })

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
        {detail && !connections(detail).length && (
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

        {displayedAccounts.map(c => {
          const p = c.provider
          const group = profilesFor(p)
          const quotaGroups = groupsFor(c.id)
          const agyPlan = p === "agy" ? agyPlanBadge(quotaGroups) : undefined
          const agyAllModels = p === "agy" ? quotaGroups.flatMap(g => agyModels(g.description)) : []
          const status = data.codex[c.id]
          const cachedFallback = hasCachedReadings(c)
          const available = quotaProfiles.includes(c)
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
                  <CardTitle className="truncate">{detail ? c.label : names[p]}</CardTitle>
                  {detail && c.active && <Badge variant="secondary">Preferred</Badge>}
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
                  {detail ? (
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
                  ) : group.length > 1 ? (
                    <Select value={c.id} onValueChange={v => onViewChange(p, v)}>
                      <SelectTrigger size="sm" aria-label="Viewing profile" className="min-w-36">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent align="end">
                        <SelectGroup>
                          {group.map(a => {
                            const plan = p === "agy" ? agyPlanBadge(groupsFor(a.id)) : undefined
                            return (
                              <SelectItem key={a.id} value={a.id}>
                                {plan ? `${a.label} (${plan})` : a.label}
                              </SelectItem>
                            )
                          })}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  ) : (
                    <span className="text-xs text-muted-foreground">{c.label}</span>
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

                {!detail && p === "codex" && group.length > 1 && (
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Codex profiles">
                    {group.map(a => {
                      const r = a.readings.at(-1)
                      const selected = a.id === c.id
                      return (
                        <Button
                          key={a.id}
                          variant={selected ? "secondary" : "outline"}
                          size="xs"
                          aria-pressed={selected}
                          onClick={() => onViewChange("codex", a.id)}
                          className={cn("tabular-nums", selected && "ring-1 ring-border")}
                        >
                          {a.label}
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
                              <p className="text-xs text-muted-foreground">{models.join(" · ")}</p>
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
                                reset={bucket.reset_time ? Date.parse(bucket.reset_time) : undefined}
                              />
                            ))}
                          </div>
                          {limitingBucket && (
                            <BucketGraph key={limitingBucket.window} bucket={limitingBucket} provider={p} />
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
                  {status || (p === "acp" ? "ACP agent" : installed(p) ? "CLI installed" : "CLI missing")}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {detail && !available && p !== "acp" && (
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
                  {!detail &&
                    (p === "acp" ? (
                      <Button variant="ghost" size="sm" onClick={() => onGo("APIs")}>
                        Manage in APIs
                        <ChevronRight data-icon="inline-end" />
                      </Button>
                    ) : (
                      <Button variant="ghost" size="sm" onClick={() => onGo(p)}>
                        Manage accounts
                        <ChevronRight data-icon="inline-end" />
                      </Button>
                    ))}
                </div>
              </CardFooter>
            </Card>
          )
        })}
      </div>
    </div>
  )
}
