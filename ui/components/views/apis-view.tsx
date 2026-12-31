import React from "react"
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Cable,
  ChevronRight,
  Plus,
  RotateCcw,
  Star,
  Trash2,
} from "lucide-react"
import { ApiUsage, type Price } from "@/billing"
import {
  formatLatency,
  formatSuccessRate,
  formatUsd,
  modelCache,
  names,
  type AccountGroup,
  type Category,
  type Connection,
  type DialogState,
  type ModelTestSettings,
  type Page,
  type Provider,
  type Snapshot,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { EndpointIcon } from "@/components/brand-icons"
import { EndpointModels } from "@/components/endpoint-models"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

export interface ApisViewProps {
  data: Snapshot
  orderedEndpoints: Connection[]
  autoRankEnabled: boolean
  metricsRecorded: boolean
  modelTestSettings: ModelTestSettings
  catalog?: string
  dialog?: DialogState
  pending: Record<string, string>
  rowErrors: Record<string, string>
  rowNotices: Record<string, string>
  groupsFor: (id: string) => AccountGroup[]
  onAdd: (p: Provider) => void
  onOpenDialog: (next: DialogState) => void
  onSetCatalog: (id?: string) => void
  onSetAutoRank: (enabled: boolean) => void
  onReorder: (id: string, delta: -1 | 1) => void
  onToggleFavorite: (c: Connection) => void
  onResetMetrics: (id?: string) => void
  onJumpToAcpQuotas: (id: string) => void
  onGo: (next: Page, nextCategory?: Category) => void
  onSavePrice: (id: string, model: string, price: Price | null) => Promise<void>
  onAutoResolvePrice: (id: string) => Promise<void>
  onSaveModelAvailability: (id: string, model: string, disabled: boolean) => Promise<void>
}

export function ApisView({
  data,
  orderedEndpoints,
  autoRankEnabled,
  metricsRecorded,
  modelTestSettings,
  catalog,
  dialog,
  pending,
  rowErrors,
  rowNotices,
  groupsFor,
  onAdd,
  onOpenDialog,
  onSetCatalog,
  onSetAutoRank,
  onReorder,
  onToggleFavorite,
  onResetMetrics,
  onJumpToAcpQuotas,
  onGo,
  onSavePrice,
  onAutoResolvePrice,
  onSaveModelAvailability,
}: ApisViewProps) {
  return (
    <div className="flex flex-col gap-5">
      {rowErrors["page:APIs"] && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{rowErrors["page:APIs"]}</AlertDescription>
        </Alert>
      )}

      {!orderedEndpoints.length ? (
        <Card>
          <Empty className="border-0">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Cable />
              </EmptyMedia>
              <EmptyTitle>No API endpoints yet</EmptyTitle>
              <EmptyDescription>
                Add OpenAI- or Anthropic-compatible API endpoints, or local ACP agents, so
                VibeRouter can forward requests, inspect available models, and fall back when
                subscriptions hit their limits.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={() => onAdd("openai")}>
                <Plus data-icon="inline-start" />
                Add endpoint
              </Button>
            </EmptyContent>
          </Empty>
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={0}
              aria-label="API endpoint priority mode"
              value={autoRankEnabled ? "auto" : "manual"}
              onValueChange={v => {
                if (v === "auto") onSetAutoRank(true)
                else if (v === "manual") onSetAutoRank(false)
              }}
            >
              <ToggleGroupItem
                value="auto"
                disabled={!!pending["auto-rank"]}
                aria-busy={(!!pending["auto-rank"] && autoRankEnabled) || undefined}
                title={
                  pending["auto-rank"]
                    ? "Saving ranking mode"
                    : "Rank non-favorite endpoints by response speed and reliability"
                }
                className="gap-1.5 px-3"
              >
                {!!pending["auto-rank"] && autoRankEnabled && <Spinner className="size-3" />}
                Fastest first
              </ToggleGroupItem>
              <ToggleGroupItem
                value="manual"
                disabled={!!pending["auto-rank"]}
                aria-busy={(!!pending["auto-rank"] && !autoRankEnabled) || undefined}
                title={
                  pending["auto-rank"]
                    ? "Saving ranking mode"
                    : "Try non-favorite endpoints in your manual order"
                }
                className="gap-1.5 px-3"
              >
                {!!pending["auto-rank"] && !autoRankEnabled && <Spinner className="size-3" />}
                Manual order
              </ToggleGroupItem>
            </ToggleGroup>

            {metricsRecorded && (
              <Button
                variant="outline"
                size="sm"
                disabled={!!pending["reset-metrics"]}
                aria-busy={!!pending["reset-metrics"] || undefined}
                title="Clear recorded latency and failure statistics for all endpoints"
                onClick={() => onResetMetrics()}
              >
                {pending["reset-metrics"] ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    Resetting…
                  </>
                ) : (
                  <>
                    <RotateCcw data-icon="inline-start" />
                    Reset stats
                  </>
                )}
              </Button>
            )}
          </div>

          <div className="flex flex-col gap-3">
            {orderedEndpoints.map((c, idx) => {
              const isAcp = c.provider === "acp"
              const cmdPreview = isAcp ? [c.url, ...(c.acp_args ?? [])].join(" ") : c.url
              const acpBuckets = isAcp
                ? groupsFor(c.id).reduce((n, g) => n + g.buckets.length, 0)
                : 0
              const isDeleting =
                !!pending["delete:" + c.id] ||
                (!!pending.modal && dialog?.action === "delete" && dialog.id === c.id)
              const isFav = !!c.favorite
              const isFavPending = !!pending["fav:" + c.id]
              const isReordering = !!pending["reorder"]
              const cardNotice = rowNotices["card:" + c.id]
              const cardError = rowErrors["card:" + c.id]
              const metric = data.apiMetrics?.[c.id]
              const rank = metric?.rank ?? idx + 1
              const successRate = metric ? formatSuccessRate(metric) : null
              const canMoveUp = idx > 0 && !!orderedEndpoints[idx - 1].favorite === isFav
              const canMoveDown =
                idx < orderedEndpoints.length - 1 && !!orderedEndpoints[idx + 1].favorite === isFav
              const keyEntries = c.apiKeyEntries ?? []
              const savedKeyCount = c.apiKeyCount ?? (c.hasKey ? 1 : 0)
              const hasMultiKeySummary = keyEntries.length > 1
              const showUsage = c.provider !== "acp" || c.billing.balance != null
              const showModels = catalog === c.id
              const showBody = !!cardError || hasMultiKeySummary || showUsage || showModels

              return (
                <Card key={c.id} size="sm">
                  <CardHeader>
                    <div className="flex min-w-0 items-start gap-3">
                      <Badge
                        variant={rank === 1 ? "default" : "secondary"}
                        className="mt-0.5 tabular-nums"
                        title={
                          isFav
                            ? `Favorite endpoint · priority #${rank}`
                            : `Priority rank #${rank}`
                        }
                      >
                        #{rank}
                      </Badge>
                      <EndpointIcon
                        key={c.favicon || c.url}
                        endpoint={c}
                        className="mt-0.5 size-5"
                      />
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <CardTitle className="truncate text-sm">{c.label}</CardTitle>
                          {isFav && <Badge variant="warning">Favorite</Badge>}
                          {cardNotice && (
                            <Badge variant="success" role="status">
                              {cardNotice}
                            </Badge>
                          )}
                        </div>
                        <p
                          className="truncate font-mono text-xs text-muted-foreground"
                          title={cmdPreview}
                        >
                          {cmdPreview}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 pt-0.5 text-xs text-muted-foreground">
                          <span>
                            {isAcp
                              ? `ACP agent${data.codex[c.id] ? ` · ${data.codex[c.id]}` : ""}`
                              : `${names[c.provider]} compatible · ${
                                  savedKeyCount > 1
                                    ? `${savedKeyCount} keys saved`
                                    : savedKeyCount === 1
                                      ? "Key saved"
                                      : "No saved key"
                                }`}
                          </span>

                          {isAcp && acpBuckets > 0 && (
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => onJumpToAcpQuotas(c.id)}
                            >
                              {acpBuckets} quota {acpBuckets === 1 ? "bucket" : "buckets"} · Quotas
                              <ChevronRight data-icon="inline-end" />
                            </Button>
                          )}

                          {metric?.degraded ? (
                            <>
                              <Badge
                                variant="warning"
                                title="Temporarily demoted after repeated failures; retries automatically after 60s"
                              >
                                Degraded
                              </Badge>
                              {metric.ewmaMs != null && (
                                <Badge variant="outline" className="tabular-nums">
                                  {formatLatency(metric.ewmaMs)}
                                </Badge>
                              )}
                            </>
                          ) : metric?.ewmaMs != null ? (
                            <>
                              <Badge
                                variant="outline"
                                className="tabular-nums"
                                title="Smoothed response latency (EWMA)"
                              >
                                {formatLatency(metric.ewmaMs)}
                              </Badge>
                              {metric.failures > 0 && successRate != null ? (
                                <span className="tabular-nums">{successRate}% ok</span>
                              ) : metric.successes > 0 ? (
                                <span className="tabular-nums">{metric.successes} req</span>
                              ) : null}
                            </>
                          ) : metric && metric.failures > 0 ? (
                            <span className="tabular-nums text-destructive">
                              {metric.failures} failed
                            </span>
                          ) : (
                            <span>Unmeasured</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <CardAction>
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button
                          variant={isFav ? "secondary" : "ghost"}
                          size="icon-sm"
                          aria-pressed={isFav}
                          aria-label={
                            isFav
                              ? `Remove ${c.label} from favorites`
                              : `Mark ${c.label} as favorite`
                          }
                          title="Favorite endpoints are tried first"
                          disabled={isDeleting || isFavPending}
                          aria-busy={isFavPending || undefined}
                          onClick={() => onToggleFavorite(c)}
                          className={cn(isFav && "text-warning-foreground")}
                        >
                          <Star className={cn(isFav && "fill-current")} />
                        </Button>

                        {!autoRankEnabled && orderedEndpoints.length > 1 && (
                          <div
                            className="flex items-center gap-0.5"
                            role="group"
                            aria-label={`Reorder ${c.label}`}
                          >
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Move ${c.label} up`}
                              title={
                                !canMoveUp
                                  ? idx === 0
                                    ? "Already first"
                                    : "Favorites stay above non-favorites"
                                  : "Move up"
                              }
                              disabled={!canMoveUp || isDeleting || isReordering}
                              onClick={() => onReorder(c.id, -1)}
                            >
                              <ArrowUp />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Move ${c.label} down`}
                              title={
                                !canMoveDown
                                  ? idx === orderedEndpoints.length - 1
                                    ? "Already last"
                                    : "Favorites stay above non-favorites"
                                  : "Move down"
                              }
                              disabled={!canMoveDown || isDeleting || isReordering}
                              onClick={() => onReorder(c.id, 1)}
                            >
                              <ArrowDown />
                            </Button>
                          </div>
                        )}

                        <Button
                          variant="outline"
                          size="sm"
                          aria-expanded={showModels}
                          disabled={isDeleting}
                          title={isDeleting ? "Removal in progress" : undefined}
                          onClick={() => onSetCatalog(showModels ? undefined : c.id)}
                        >
                          {showModels ? "Hide models" : "View models"}
                        </Button>

                        <Button
                          variant="outline"
                          size="sm"
                          disabled={isDeleting}
                          title={isDeleting ? "Removal in progress" : undefined}
                          onClick={() =>
                            onOpenDialog({ action: "update", provider: c.provider, id: c.id })
                          }
                        >
                          Edit
                        </Button>

                        <Button
                          variant="ghost"
                          size="icon-sm"
                          disabled={isDeleting}
                          aria-label={`Remove ${c.label}`}
                          title={isDeleting ? "Removing endpoint" : "Remove endpoint"}
                          onClick={() =>
                            onOpenDialog({ action: "delete", provider: c.provider, id: c.id })
                          }
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    </CardAction>
                  </CardHeader>

                  {showBody && (
                    <CardContent className="flex flex-col gap-3 border-t pt-4">
                      {cardError && (
                        <Alert variant="destructive">
                          <AlertCircle />
                          <AlertDescription>{cardError}</AlertDescription>
                        </Alert>
                      )}

                      {hasMultiKeySummary && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {keyEntries.map((k, kIdx) => {
                            const keyLabel = k.label.trim() || `Key ${kIdx + 1}`
                            const rem = k.balance != null ? k.balance - k.spent : null
                            const exhausted = k.status === "exhausted" || (rem != null && rem <= 0)
                            const status =
                              k.status ??
                              (!k.hasKey ? "missing" : exhausted ? "exhausted" : "idle")
                            const variant =
                              status === "cooldown"
                                ? "destructive"
                                : status === "degraded" || status === "exhausted"
                                  ? "warning"
                                  : status === "ok"
                                    ? "success"
                                    : status === "missing"
                                      ? "outline"
                                      : "secondary"
                            const statusText =
                              status === "cooldown"
                                ? "Cooldown"
                                : status === "degraded"
                                  ? "Degraded"
                                  : status === "exhausted"
                                    ? "Exhausted"
                                    : status === "missing"
                                      ? "No key"
                                      : status === "ok"
                                        ? "OK"
                                        : null
                            const parts: string[] = [keyLabel]
                            if (statusText) parts.push(statusText)
                            if (rem != null) {
                              parts.push(
                                `${formatUsd(Math.max(0, rem))} left${k.missingPrices ? " *" : ""}`,
                              )
                            }
                            if (k.ewmaMs != null) {
                              parts.push(formatLatency(k.ewmaMs))
                            }
                            if ((k.failures ?? 0) > 0) {
                              parts.push(`${k.successes ?? 0} ok / ${k.failures} fail`)
                            } else if ((k.successes ?? 0) > 0) {
                              parts.push(`${k.successes} ok`)
                            }
                            const tooltipParts: string[] = [
                              `${keyLabel}${statusText ? ` · ${statusText}` : ""}`,
                            ]
                            if (rem != null) {
                              tooltipParts.push(
                                `${formatUsd(k.spent)} spent of ${formatUsd(k.balance!)}`,
                              )
                            }
                            if (k.ewmaMs != null) {
                              tooltipParts.push(`Latency: ${formatLatency(k.ewmaMs)}`)
                            }
                            if ((k.successes ?? 0) > 0 || (k.failures ?? 0) > 0) {
                              tooltipParts.push(
                                `${k.successes ?? 0} succeeded, ${k.failures ?? 0} failed`,
                              )
                            }
                            if (k.lastError) {
                              tooltipParts.push(`Last error: ${k.lastError}`)
                            }
                            return (
                              <Badge
                                key={k.id}
                                variant={variant}
                                className="tabular-nums"
                                title={tooltipParts.join("\n")}
                              >
                                {parts.join(" · ")}
                              </Badge>
                            )
                          })}
                        </div>
                      )}

                      {showUsage && (
                        <ApiUsage
                          billing={c.billing}
                          id={c.id}
                          provider={c.provider}
                          catalog={
                            data.rules.find(rule => rule.endpoint === c.id)?.catalog ??
                            modelCache.get(c.id)?.models.map(m => m.id) ??
                            []
                          }
                          save={(model, price) => onSavePrice(c.id, model, price)}
                          autoResolve={() => onAutoResolvePrice(c.id)}
                        />
                      )}

                      {showModels && (
                        <EndpointModels
                          key={c.id}
                          id={c.id}
                          label={c.label}
                          disabledModels={data.disabledModels?.[c.id] ?? []}
                          modelTestSettings={modelTestSettings}
                          saveAvailability={(model, disabled) =>
                            onSaveModelAvailability(c.id, model, disabled)
                          }
                        />
                      )}
                    </CardContent>
                  )}
                </Card>
              )
            })}
          </div>
        </>
      )}

      <div className="flex flex-col gap-1.5 px-1 text-xs text-muted-foreground">
        {orderedEndpoints.length > 0 && (
          <p>
            {autoRankEnabled
              ? "Favorite endpoints are tried first. Remaining endpoints are ranked by response speed and reliability."
              : "Favorite endpoints are tried first, followed by remaining endpoints in manual order."}
          </p>
        )}
        <p>
          {(() => {
            const apiKeys = data.apiKeys ?? []
            const enforcement = data.apiKeySettings?.enforcement ?? "auto"
            const managedActive =
              enforcement === "required" || (enforcement === "auto" && apiKeys.length > 0)
            if (managedActive) {
              return (
                <>
                  Relay access is restricted to managed API keys
                  {data.relayTokenRequired ? " or the relay token" : ""}.{" "}
                  <button
                    type="button"
                    onClick={() => onGo("Keys")}
                    className="font-medium text-foreground underline underline-offset-3 hover:text-primary"
                  >
                    Manage API keys
                  </button>
                </>
              )
            }
            if (data.relayTokenRequired) {
              return (
                <>
                  API forwarding requires the relay token.{" "}
                  <button
                    type="button"
                    onClick={() => onGo("Keys")}
                    className="font-medium text-foreground underline underline-offset-3 hover:text-primary"
                  >
                    Manage API keys
                  </button>
                </>
              )
            }
            return (
              <>
                The relay accepts any nonempty API key. Anyone who can reach it can use saved
                endpoint keys.{" "}
                <button
                  type="button"
                  onClick={() => onGo("Keys")}
                  className="font-medium text-foreground underline underline-offset-3 hover:text-primary"
                >
                  Create an API key
                </button>{" "}
                or set{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
                  VIBEROUTER_TOKEN
                </code>{" "}
                to restrict access.
              </>
            )
          })()}
        </p>
      </div>
    </div>
  )
}
