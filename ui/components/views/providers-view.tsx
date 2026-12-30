import React, { useEffect, useState } from "react"
import { AlertCircle, ChevronRight, Clock, RotateCcw, Terminal } from "lucide-react"
import {
  buildAccountAliases,
  cliProviders,
  formatCountdown,
  formatError,
  names,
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
import { AccountName, CopyButton, ProviderIcon } from "@/components/brand-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"

const launchCommands = [
  {
    label: "Launch with the most available quota",
    cmd: "viberouter launch codex",
  },
  {
    label: "Pin an account for one session",
    cmd: 'viberouter launch codex --account "Work"',
  },
  {
    label: "Monitor Claude Code during a session",
    cmd: "viberouter launch claude",
  },
  {
    label: "Use the native Antigravity account",
    cmd: "viberouter launch agy",
  },
] as const

export interface ProvidersViewProps {
  data: Snapshot
  quotaProfiles: Connection[]
  pending: Record<string, string>
  rowErrors: Record<string, string>
  rowNotices: Record<string, string>
  signingIn: boolean
  cooldowns?: CooldownView[]
  emailDisplay?: EmailDisplay
  connections: (p: Provider) => Connection[]
  installed: (p: Provider) => boolean
  onGo: (next: Page, nextCategory?: Category) => void
  onAdd: (p: Provider) => void
  onOpenDialog: (next: DialogState) => void
  onSelectConnection: (id: string, feedbackKey: string) => void
  onStartLogin: (provider: Provider, id?: string) => void
  onOpenSetup: (client: "codex" | "claude") => void
  onClearCooldown?: (id: string) => Promise<void>
}

export function ProvidersView({
  data,
  quotaProfiles,
  pending,
  rowErrors,
  rowNotices,
  signingIn,
  cooldowns = [],
  emailDisplay = "no",
  connections,
  installed,
  onGo,
  onAdd,
  onOpenDialog,
  onSelectConnection,
  onStartLogin,
  onOpenSetup,
  onClearCooldown,
}: ProvidersViewProps) {
  const [tickNow, setTickNow] = useState(() => Date.now())
  const [clearingId, setClearingId] = useState<string>()
  const [clearError, setClearError] = useState<string>()

  const hasActiveCooldown = cooldowns.some(cd => cd.cooldownUntil > tickNow)

  useEffect(() => {
    if (!cooldowns.length) return
    const id = window.setInterval(() => setTickNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [cooldowns.length, hasActiveCooldown])

  const activeCooldownMap = new Map<string, CooldownView>()
  for (const cd of cooldowns) {
    if (cd.cooldownUntil > tickNow) {
      activeCooldownMap.set(cd.targetId, cd)
    }
  }
  const aliases = buildAccountAliases(data.connections)
  const aliasFor = (acc: Connection) => aliases[acc.id] ?? acc.label

  async function handleClearCooldown(targetId: string) {
    if (!onClearCooldown || clearingId) return
    setClearingId(targetId)
    setClearError(undefined)
    try {
      await onClearCooldown(targetId)
    } catch (e) {
      setClearError(formatError(e, "clear cooldown"))
    } finally {
      setClearingId(undefined)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {clearError && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{clearError}</AlertDescription>
        </Alert>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Official CLIs</CardTitle>
          <CardDescription>
            Manage installed coding CLIs, select preferred accounts, and configure proxy routing.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-5">Provider</TableHead>
                <TableHead>Preferred account</TableHead>
                <TableHead>Account setup</TableHead>
                <TableHead className="w-12 pr-5" aria-label="Details" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {cliProviders.map(p => {
                const group = connections(p)
                const c = group.find(item => item.active)
                const selectKey = "select-provider:" + p
                const loginKey = "login:" + p
                const loginDisabledReason = pending[loginKey]
                  ? "Starting browser sign-in"
                  : !installed(p)
                    ? `${names[p]} CLI is not installed on this machine`
                    : signingIn
                      ? "Finish the sign-in currently open in your browser"
                      : undefined
                const isSigningIn = group.some(a => data.codex[a.id] === "Signing in")
                const isInstalled = installed(p)

                return (
                  <TableRow key={p}>
                    <TableCell className="pl-5 align-top">
                      <div className="flex items-start gap-3 py-1">
                        <ProviderIcon p={p} className="mt-0.5 size-5" />
                        <div className="flex min-w-0 flex-col gap-1">
                          <button
                            type="button"
                            onClick={() => onGo(p)}
                            className="w-fit text-left text-sm font-medium text-foreground underline-offset-4 hover:underline"
                          >
                            {names[p]}
                          </button>
                          <Badge variant={isInstalled ? "success" : "outline"}>
                            {isInstalled ? "Installed" : "CLI missing"}
                          </Badge>
                        </div>
                      </div>
                    </TableCell>

                    <TableCell className="align-top">
                      <div className="flex min-w-44 flex-col gap-1.5 py-1">
                        <Select
                          disabled={!!pending[selectKey]}
                          value={c?.id}
                          onValueChange={v => {
                            if (v === "__add__") onAdd(p)
                            else onSelectConnection(v, selectKey)
                          }}
                        >
                          <SelectTrigger
                            size="sm"
                            aria-label={`${names[p]} preferred account`}
                            className="w-full max-w-52"
                          >
                            <SelectValue placeholder="Select connection" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {group.map(a => (
                                <SelectItem key={a.id} value={a.id}>
                                  <AccountName
                                    label={a.label}
                                    alias={aliasFor(a)}
                                    display={emailDisplay}
                                  />
                                </SelectItem>
                              ))}
                            </SelectGroup>
                            {group.length > 0 && <SelectSeparator />}
                            <SelectGroup>
                              <SelectItem value="__add__">+ Add profile</SelectItem>
                            </SelectGroup>
                          </SelectContent>
                        </Select>

                        {c && data.codex[c.id] && (
                          <span className="text-xs text-muted-foreground">{data.codex[c.id]}</span>
                        )}

                        {emailDisplay !== "no" && c?.email && (
                          <span
                            className={cn(
                              "max-w-52 truncate text-xs text-muted-foreground",
                              emailDisplay === "blurred" && "blur-[4px] select-none",
                            )}
                          >
                            {c.email}
                          </span>
                        )}

                        {group
                          .map(a => ({ account: a, cd: activeCooldownMap.get(a.id) }))
                          .filter((item): item is { account: Connection; cd: CooldownView } => !!item.cd)
                          .map(({ account, cd }) => (
                            <div key={account.id} className="flex flex-wrap items-center gap-1.5">
                              <Badge
                                variant="warning"
                                className="tabular-nums"
                                title={cd.reason || undefined}
                              >
                                <Clock data-icon="inline-start" />
                                {group.length > 1 && (
                                  <>
                                    <AccountName
                                      label={account.label}
                                      alias={aliasFor(account)}
                                      display={emailDisplay}
                                    />
                                    :{" "}
                                  </>
                                )}
                                Cooling · {formatCountdown(cd.cooldownUntil - tickNow)}
                              </Badge>
                              {onClearCooldown && (
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  disabled={clearingId === account.id}
                                  onClick={() => void handleClearCooldown(account.id)}
                                  className="h-5 px-1.5 text-[11px]"
                                >
                                  {clearingId === account.id ? (
                                    <Spinner className="size-3" />
                                  ) : (
                                    <>
                                      <RotateCcw className="size-3 mr-1" />
                                      Clear
                                    </>
                                  )}
                                </Button>
                              )}
                            </div>
                          ))}

                        {rowNotices[selectKey] && (
                          <Badge variant="success" role="status">
                            {rowNotices[selectKey]}
                          </Badge>
                        )}

                        {rowErrors[selectKey] && (
                          <Alert variant="destructive" className="py-2">
                            <AlertCircle />
                            <AlertDescription className="text-xs">
                              {rowErrors[selectKey]}
                            </AlertDescription>
                          </Alert>
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="align-top">
                      <div className="flex flex-wrap items-center gap-2 py-1">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!!loginDisabledReason}
                          aria-busy={!!pending[loginKey] || undefined}
                          title={loginDisabledReason}
                          onClick={() => {
                            onGo(p)
                            onStartLogin(p, c?.id)
                          }}
                        >
                          {pending[loginKey] ? (
                            <>
                              <Spinner data-icon="inline-start" />
                              Opening browser…
                            </>
                          ) : isSigningIn ? (
                            "Check browser"
                          ) : (
                            `Sign in with ${names[p]}`
                          )}
                        </Button>

                        {c && p !== "codex" && !quotaProfiles.includes(c) && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              onOpenDialog({ action: "reading", provider: p, id: c.id })
                            }
                          >
                            Record limits
                          </Button>
                        )}

                        {(p === "codex" || p === "claude") && (
                          <Button variant="outline" size="sm" onClick={() => onOpenSetup(p)}>
                            {data.localSetup ? "Set up proxy" : "Setup instructions"}
                          </Button>
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="pr-5 text-right align-top">
                      <div className="py-1">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Manage ${names[p]} accounts`}
                          title="Manage accounts"
                          onClick={() => onGo(p)}
                        >
                          <ChevronRight />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Terminal className="size-4 text-muted-foreground" />
            <CardTitle>Launch via CLI</CardTitle>
          </div>
          <CardDescription>
            Run coding sessions through VibeRouter to track live usage and automatically pick
            accounts with quota left.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col divide-y rounded-2xl border">
            {launchCommands.map(item => (
              <div
                key={item.cmd}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <span className="text-xs text-muted-foreground">{item.label}</span>
                <div className="flex items-center gap-2">
                  <code className="rounded-lg bg-muted px-2 py-1 font-mono text-xs text-foreground">
                    {item.cmd}
                  </code>
                  <CopyButton text={item.cmd} variant="outline" size="xs" />
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
