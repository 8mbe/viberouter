import React, { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircle,
  Check,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react"
import {
  DEFAULT_API_KEY_SETTINGS,
  formatUsd,
  when,
  type ApiKey,
  type ApiKeyEnforcement,
  type ApiKeyStatus,
  type Connection,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { copyToClipboard } from "@/components/brand-icons"
import { toast } from "sonner"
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
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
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
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

type StatusFilter = "all" | "active" | "issues"

type ConfirmAction =
  | { kind: "delete"; key: ApiKey }
  | { kind: "rotate"; key: ApiKey }
  | { kind: "reset-usage"; key: ApiKey }

function formatCompactTokens(total: number): string {
  if (total >= 1_000_000_000) return `${(total / 1_000_000_000).toFixed(1)}B`
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M`
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k`
  return total.toLocaleString()
}

function formatCompactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1000 === 0 ? 0 : 1)}k`
  return n.toLocaleString()
}

function formatExpiryHint(expiresAt: number, expired: boolean): string {
  const diff = expiresAt - Date.now()
  if (expired || diff <= 0) return "Expired"
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `in ${Math.max(1, mins)}m`
  const hours = Math.floor(diff / 3_600_000)
  if (hours < 24) return `in ${hours}h`
  const days = Math.ceil(diff / 86_400_000)
  return `in ${days}d`
}

function statusMeta(status: ApiKeyStatus): {
  label: string
  variant: "success" | "secondary" | "destructive" | "warning"
} {
  switch (status) {
    case "active":
      return { label: "Active", variant: "success" }
    case "disabled":
      return { label: "Disabled", variant: "secondary" }
    case "expired":
      return { label: "Expired", variant: "destructive" }
    case "limit_reached":
      return { label: "Limit reached", variant: "warning" }
  }
}

function enforcementDescription(enforcement: ApiKeyEnforcement, relayTokenRequired: boolean): string {
  const tokenNote = relayTokenRequired ? " VIBEROUTER_TOKEN is also accepted." : ""
  switch (enforcement) {
    case "auto":
      return `Requires a managed API key once at least one key exists; otherwise accepts any non-empty key.${tokenNote}`
    case "required":
      return `Always requires a valid, active managed API key on relay endpoints.${tokenNote}`
    case "optional":
      return `Accepts any non-empty key; managed keys are still tracked and enforced when supplied.${tokenNote}`
  }
}

export interface KeysViewProps {
  apiKeys: ApiKey[]
  enforcement?: ApiKeyEnforcement
  endpoints: Connection[]
  relayTokenRequired: boolean
  pending: Record<string, string>
  rowErrors: Record<string, string>
  onCreate: () => void
  onEdit: (key: ApiKey) => void
  onCopy: (key: ApiKey) => Promise<string>
  onToggle: (key: ApiKey, enabled: boolean) => Promise<void>
  onRotate: (key: ApiKey, resetUsage: boolean) => Promise<void>
  onResetUsage: (key: ApiKey) => Promise<void>
  onDelete: (key: ApiKey) => Promise<void>
  onChangeEnforcement: (enforcement: ApiKeyEnforcement) => Promise<void>
}

export function KeysView({
  apiKeys,
  enforcement = DEFAULT_API_KEY_SETTINGS.enforcement,
  endpoints,
  relayTokenRequired,
  pending,
  rowErrors,
  onCreate,
  onEdit,
  onCopy,
  onToggle,
  onRotate,
  onResetUsage,
  onDelete,
  onChangeEnforcement,
}: KeysViewProps) {
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null)
  const [rotateResetUsage, setRotateResetUsage] = useState(false)
  const [confirmError, setConfirmError] = useState("")
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(copyTimer.current), [])

  async function handleCopyKey(k: ApiKey) {
    try {
      const secret = await onCopy(k)
      await copyToClipboard(secret)
      setCopiedId(k.id)
      window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopiedId(null), 2000)
      toast.success(`API key "${k.name}" copied`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not copy API key.")
    }
  }

  const endpointLabels = useMemo(
    () => new Map(endpoints.map(ep => [ep.id, ep.label])),
    [endpoints],
  )

  const totals = useMemo(() => {
    let active = 0
    let spend = 0
    let requests = 0
    let tokens = 0
    for (const k of apiKeys) {
      if (k.status === "active") active++
      spend += k.spentUsd
      requests += k.requests
      tokens += k.inputTokens + k.outputTokens + k.cachedTokens + k.writeTokens
    }
    return { active, spend, requests, tokens }
  }, [apiKeys])

  const filteredKeys = useMemo(() => {
    const q = search.trim().toLowerCase()
    return apiKeys.filter(k => {
      if (statusFilter === "active" && k.status !== "active") return false
      if (statusFilter === "issues" && k.status === "active") return false
      if (!q) return true
      return (
        k.name.toLowerCase().includes(q) ||
        k.note.toLowerCase().includes(q) ||
        k.prefix.toLowerCase().includes(q) ||
        k.allowedModels.some(m => m.toLowerCase().includes(q))
      )
    })
  }, [apiKeys, search, statusFilter])

  const issueCount = apiKeys.length - totals.active
  const enforcementSaving = !!pending["key-settings"]

  function openConfirm(next: ConfirmAction) {
    setConfirmError("")
    setRotateResetUsage(false)
    setConfirm(next)
  }

  async function runConfirm() {
    if (!confirm || confirmBusy) return
    setConfirmError("")
    setConfirmBusy(true)
    try {
      if (confirm.kind === "delete") {
        await onDelete(confirm.key)
      } else if (confirm.kind === "rotate") {
        await onRotate(confirm.key, rotateResetUsage)
      } else {
        await onResetUsage(confirm.key)
      }
      setConfirm(null)
    } catch (e) {
      setConfirmError(e instanceof Error ? e.message : "Action failed. Please try again.")
    } finally {
      setConfirmBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {rowErrors["page:Keys"] && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{rowErrors["page:Keys"]}</AlertDescription>
        </Alert>
      )}

      {/* KPI summary */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border bg-muted/35 p-3">
          <div className="text-xs text-muted-foreground">Active keys</div>
          <div className="mt-1 text-xl font-semibold tabular-nums">
            {totals.active}
            {apiKeys.length > 0 && (
              <span className="ml-1 text-xs font-normal text-muted-foreground">
                / {apiKeys.length}
              </span>
            )}
          </div>
        </div>
        <div className="rounded-xl border bg-muted/35 p-3">
          <div className="text-xs text-muted-foreground">Total spend</div>
          <div className="mt-1 text-xl font-semibold tabular-nums">{formatUsd(totals.spend)}</div>
        </div>
        <div className="rounded-xl border bg-muted/35 p-3">
          <div className="text-xs text-muted-foreground">Requests</div>
          <div className="mt-1 text-xl font-semibold tabular-nums">
            {totals.requests.toLocaleString()}
          </div>
        </div>
        <div className="rounded-xl border bg-muted/35 p-3">
          <div className="text-xs text-muted-foreground">Tokens</div>
          <div className="mt-1 text-xl font-semibold tabular-nums">
            {formatCompactTokens(totals.tokens)}
          </div>
        </div>
      </div>

      {/* Relay enforcement policy bar */}
      <Card size="sm">
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-col gap-0.5">
            <CardTitle className="flex items-center gap-2 text-sm">
              Relay key enforcement
              {enforcementSaving && <Spinner className="size-3.5" />}
            </CardTitle>
            <CardDescription className="text-xs">
              {enforcementDescription(enforcement, relayTokenRequired)}
            </CardDescription>
          </div>
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            spacing={0}
            aria-label="Relay API key enforcement"
            value={enforcement}
            onValueChange={v => {
              if ((v === "auto" || v === "required" || v === "optional") && v !== enforcement) {
                void onChangeEnforcement(v)
              }
            }}
            className="shrink-0"
          >
            <ToggleGroupItem value="auto" disabled={enforcementSaving} className="px-3">
              Auto
            </ToggleGroupItem>
            <ToggleGroupItem value="required" disabled={enforcementSaving} className="px-3">
              Required
            </ToggleGroupItem>
            <ToggleGroupItem value="optional" disabled={enforcementSaving} className="px-3">
              Optional
            </ToggleGroupItem>
          </ToggleGroup>
        </CardHeader>
      </Card>

      {/* Keys table card */}
      <Card>
        {!apiKeys.length ? (
          <Empty className="border-0">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <KeyRound />
              </EmptyMedia>
              <EmptyTitle>No API keys yet</EmptyTitle>
              <EmptyDescription>
                Create managed keys with budgets, expiration dates, allowed models, and rate limits.
                Clients send them via{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                  Authorization: Bearer vr_...
                </code>{" "}
                or{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                  x-api-key: vr_...
                </code>
                .
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={onCreate}>
                <Plus data-icon="inline-start" />
                Create key
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <>
            <CardHeader className="flex flex-col gap-3 border-b pb-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="relative w-full sm:max-w-xs">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  type="search"
                  placeholder="Search keys or models…"
                  aria-label="Search API keys"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  className="pl-8"
                />
              </div>

              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                spacing={0}
                aria-label="Filter API keys by status"
                value={statusFilter}
                onValueChange={v => {
                  if (v === "all" || v === "active" || v === "issues") setStatusFilter(v)
                }}
              >
                <ToggleGroupItem value="all" className="px-3">
                  All ({apiKeys.length})
                </ToggleGroupItem>
                <ToggleGroupItem value="active" className="px-3">
                  Active ({totals.active})
                </ToggleGroupItem>
                <ToggleGroupItem value="issues" className="px-3">
                  Issues ({issueCount})
                </ToggleGroupItem>
              </ToggleGroup>
            </CardHeader>

            {filteredKeys.length === 0 ? (
              <Empty className="border-0">
                <EmptyHeader>
                  <EmptyTitle>No matching API keys</EmptyTitle>
                  <EmptyDescription>
                    Try a different search term or clear the active status filter.
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSearch("")
                      setStatusFilter("all")
                    }}
                  >
                    Clear filters
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              <CardContent className="px-0">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="pl-5">Key</TableHead>
                      <TableHead>Spend</TableHead>
                      <TableHead>Limits</TableHead>
                      <TableHead>Expires</TableHead>
                      <TableHead className="text-right">Usage</TableHead>
                      <TableHead className="pr-5 text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredKeys.map(k => {
                      const meta = statusMeta(k.status)
                      const totalTok =
                        k.inputTokens + k.outputTokens + k.cachedTokens + k.writeTokens
                      const isLimited = k.spendLimitUsd != null && k.spendLimitUsd > 0
                      const spendPct = isLimited
                        ? Math.min(100, (k.effectivePeriodSpentUsd / k.spendLimitUsd!) * 100)
                        : 0
                      const isCopying = !!pending["key-copy:" + k.id]
                      const isToggling = !!pending["key-toggle:" + k.id]
                      const isRotating = !!pending["key-rotate:" + k.id]
                      const isResetting = !!pending["key-reset:" + k.id]
                      const isDeleting = !!pending["key-delete:" + k.id]
                      const rowBusy = isToggling || isRotating || isResetting || isDeleting
                      const canCopy = k.hasSecret !== false
                      const isCopied = copiedId === k.id

                      const windowLabel =
                        k.spendWindow === "daily"
                          ? "Daily"
                          : k.spendWindow === "monthly"
                            ? "Monthly"
                            : "Total"

                      return (
                        <TableRow key={k.id}>
                          <TableCell className="min-w-48 pl-5 align-top">
                            <div className="flex flex-col gap-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-foreground">{k.name}</span>
                                <Badge variant={meta.variant}>{meta.label}</Badge>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                <code className="font-mono text-[11px]">{k.prefix}…</code>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-xs"
                                      disabled={!canCopy || isCopying || isRotating || isDeleting}
                                      aria-label={
                                        !canCopy
                                          ? `Secret unavailable for ${k.name}`
                                          : isCopied
                                            ? `Copied ${k.name}`
                                            : `Copy ${k.name}`
                                      }
                                      onClick={() => void handleCopyKey(k)}
                                      className="size-5 text-muted-foreground hover:text-foreground"
                                    >
                                      {isCopying ? (
                                        <Spinner className="size-3" />
                                      ) : isCopied ? (
                                        <Check className="size-3 text-success" />
                                      ) : (
                                        <Copy className="size-3" />
                                      )}
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    {!canCopy
                                      ? "Secret unavailable — rotate key to enable copying"
                                      : isCopied
                                        ? "Copied"
                                        : "Copy key"}
                                  </TooltipContent>
                                </Tooltip>
                                {k.note && (
                                  <span className="max-w-52 truncate" title={k.note}>
                                    · {k.note}
                                  </span>
                                )}
                              </div>
                            </div>
                          </TableCell>

                          <TableCell className="min-w-40 align-top">
                            {isLimited ? (
                              <div className="flex flex-col gap-1.5">
                                <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
                                  <span className="font-medium text-foreground">
                                    {formatUsd(k.effectivePeriodSpentUsd)}{" "}
                                    <span className="font-normal text-muted-foreground">
                                      / {formatUsd(k.spendLimitUsd!)}
                                    </span>
                                  </span>
                                  <span className="text-[11px] text-muted-foreground">
                                    {windowLabel}
                                  </span>
                                </div>
                                <Progress
                                  value={spendPct}
                                  className={cn(
                                    "h-1.5",
                                    spendPct >= 100
                                      ? "*:data-[slot=progress-indicator]:bg-destructive"
                                      : spendPct >= 80
                                        ? "*:data-[slot=progress-indicator]:bg-warning"
                                        : undefined,
                                  )}
                                />
                              </div>
                            ) : (
                              <div className="flex flex-col gap-0.5 text-xs tabular-nums">
                                <span className="font-medium text-foreground">
                                  {formatUsd(k.spentUsd)}
                                </span>
                                <span className="text-[11px] text-muted-foreground">Unlimited</span>
                              </div>
                            )}
                          </TableCell>

                          <TableCell className="align-top">
                            <div className="flex max-w-56 flex-wrap items-center gap-1">
                              {k.allowedModels.length === 0 ? (
                                <Badge variant="outline">All models</Badge>
                              ) : (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Badge variant="secondary" className="cursor-default">
                                      {k.allowedModels.length}{" "}
                                      {k.allowedModels.length === 1 ? "model" : "models"}
                                    </Badge>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    <div className="flex flex-col gap-0.5 font-mono text-[11px]">
                                      {k.allowedModels.map(m => (
                                        <span key={m}>{m}</span>
                                      ))}
                                    </div>
                                  </TooltipContent>
                                </Tooltip>
                              )}

                              {k.allowedEndpoints.length > 0 && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Badge variant="outline" className="cursor-default">
                                      {k.allowedEndpoints.length}{" "}
                                      {k.allowedEndpoints.length === 1 ? "endpoint" : "endpoints"}
                                    </Badge>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    <div className="flex flex-col gap-0.5 text-[11px]">
                                      {k.allowedEndpoints.map(id => (
                                        <span key={id}>{endpointLabels.get(id) ?? id}</span>
                                      ))}
                                    </div>
                                  </TooltipContent>
                                </Tooltip>
                              )}

                              {k.rpmLimit != null && (
                                <Badge variant="outline" className="tabular-nums">
                                  {formatCompactNumber(k.rpmLimit)} rpm
                                </Badge>
                              )}
                              {k.tpmLimit != null && (
                                <Badge variant="outline" className="tabular-nums">
                                  {formatCompactNumber(k.tpmLimit)} tpm
                                </Badge>
                              )}
                              {k.maxTokensPerRequest != null && (
                                <Badge variant="outline" className="tabular-nums">
                                  ≤{formatCompactTokens(k.maxTokensPerRequest)} tok
                                </Badge>
                              )}
                            </div>
                          </TableCell>

                          <TableCell className="align-top text-xs whitespace-nowrap">
                            {k.expiresAt != null ? (
                              <div className="flex flex-col gap-0.5">
                                <span className="tabular-nums text-foreground">
                                  {when(k.expiresAt)}
                                </span>
                                <span
                                  className={cn(
                                    "text-[11px] tabular-nums",
                                    k.expired
                                      ? "font-medium text-destructive"
                                      : "text-muted-foreground",
                                  )}
                                >
                                  {formatExpiryHint(k.expiresAt, k.expired)}
                                </span>
                              </div>
                            ) : (
                              <span className="text-muted-foreground">Never</span>
                            )}
                          </TableCell>

                          <TableCell className="text-right align-top text-xs whitespace-nowrap">
                            <div className="flex flex-col items-end gap-0.5 tabular-nums">
                              <span className="font-medium text-foreground">
                                {k.requests.toLocaleString()} req
                              </span>
                              <span className="text-muted-foreground">
                                {formatCompactTokens(totalTok)} tok
                              </span>
                              {k.lastUsedAt != null && (
                                <span className="text-[11px] text-muted-foreground">
                                  {when(k.lastUsedAt)}
                                </span>
                              )}
                            </div>
                          </TableCell>

                          <TableCell className="pr-5 text-right align-top">
                            <div className="flex items-center justify-end gap-1">
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <div className="mr-1 flex items-center">
                                    <Switch
                                      size="sm"
                                      checked={k.enabled}
                                      disabled={rowBusy}
                                      aria-label={
                                        k.enabled ? `Disable ${k.name}` : `Enable ${k.name}`
                                      }
                                      onCheckedChange={checked => void onToggle(k, checked)}
                                    />
                                  </div>
                                </TooltipTrigger>
                                <TooltipContent>
                                  {k.enabled ? "Disable key" : "Enable key"}
                                </TooltipContent>
                              </Tooltip>

                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    disabled={rowBusy}
                                    aria-label={`Edit ${k.name}`}
                                    onClick={() => onEdit(k)}
                                  >
                                    <Pencil />
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent>Edit</TooltipContent>
                              </Tooltip>

                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    disabled={rowBusy}
                                    aria-label={`Rotate ${k.name}`}
                                    onClick={() => openConfirm({ kind: "rotate", key: k })}
                                  >
                                    {isRotating ? <Spinner className="size-3.5" /> : <RefreshCw />}
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent>Rotate secret</TooltipContent>
                              </Tooltip>

                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    disabled={rowBusy}
                                    aria-label={`Reset usage for ${k.name}`}
                                    onClick={() => openConfirm({ kind: "reset-usage", key: k })}
                                  >
                                    {isResetting ? <Spinner className="size-3.5" /> : <RotateCcw />}
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent>Reset usage</TooltipContent>
                              </Tooltip>

                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    disabled={rowBusy}
                                    aria-label={`Delete ${k.name}`}
                                    onClick={() => openConfirm({ kind: "delete", key: k })}
                                  >
                                    {isDeleting ? <Spinner className="size-3.5" /> : <Trash2 />}
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent>Delete</TooltipContent>
                              </Tooltip>
                            </div>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            )}
          </>
        )}
      </Card>

      {/* Confirmation AlertDialogs for Delete, Rotate, Reset usage */}
      <AlertDialog
        open={!!confirm}
        onOpenChange={open => {
          if (!open && !confirmBusy) setConfirm(null)
        }}
      >
        <AlertDialogContent
          onEscapeKeyDown={e => {
            if (confirmBusy) e.preventDefault()
          }}
        >
          {confirm?.kind === "delete" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete API key?</AlertDialogTitle>
                <AlertDialogDescription>
                  Delete <strong className="font-medium text-foreground">{confirm.key.name}</strong>{" "}
                  (<code className="font-mono text-xs">{confirm.key.prefix}…</code>)? Any client
                  using this key will stop working immediately.
                </AlertDialogDescription>
              </AlertDialogHeader>
              {confirmError && (
                <Alert variant="destructive">
                  <AlertCircle />
                  <AlertDescription>{confirmError}</AlertDescription>
                </Alert>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={confirmBusy}>Cancel</AlertDialogCancel>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={confirmBusy}
                  aria-busy={confirmBusy || undefined}
                  onClick={() => void runConfirm()}
                >
                  {confirmBusy ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      Deleting…
                    </>
                  ) : (
                    "Delete"
                  )}
                </Button>
              </AlertDialogFooter>
            </>
          )}

          {confirm?.kind === "rotate" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Rotate API key?</AlertDialogTitle>
                <AlertDialogDescription>
                  This immediately invalidates the current secret for{" "}
                  <strong className="font-medium text-foreground">{confirm.key.name}</strong> and
                  generates a new one.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <label
                htmlFor="rotate-reset-usage"
                className="flex cursor-pointer items-center gap-2.5 rounded-xl border bg-muted/35 px-3 py-2.5 text-sm"
              >
                <Checkbox
                  id="rotate-reset-usage"
                  checked={rotateResetUsage}
                  disabled={confirmBusy}
                  onCheckedChange={checked => setRotateResetUsage(checked === true)}
                />
                <span>Also reset recorded spend, requests, and tokens</span>
              </label>
              {confirmError && (
                <Alert variant="destructive">
                  <AlertCircle />
                  <AlertDescription>{confirmError}</AlertDescription>
                </Alert>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={confirmBusy}>Cancel</AlertDialogCancel>
                <Button
                  type="button"
                  disabled={confirmBusy}
                  aria-busy={confirmBusy || undefined}
                  onClick={() => void runConfirm()}
                >
                  {confirmBusy ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      Rotating…
                    </>
                  ) : (
                    "Rotate secret"
                  )}
                </Button>
              </AlertDialogFooter>
            </>
          )}

          {confirm?.kind === "reset-usage" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Reset key usage?</AlertDialogTitle>
                <AlertDialogDescription>
                  Clear spend, request count, and token totals for{" "}
                  <strong className="font-medium text-foreground">{confirm.key.name}</strong>? The
                  key secret and limits stay unchanged.
                </AlertDialogDescription>
              </AlertDialogHeader>
              {confirmError && (
                <Alert variant="destructive">
                  <AlertCircle />
                  <AlertDescription>{confirmError}</AlertDescription>
                </Alert>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={confirmBusy}>Cancel</AlertDialogCancel>
                <Button
                  type="button"
                  disabled={confirmBusy}
                  aria-busy={confirmBusy || undefined}
                  onClick={() => void runConfirm()}
                >
                  {confirmBusy ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      Resetting…
                    </>
                  ) : (
                    "Reset usage"
                  )}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
