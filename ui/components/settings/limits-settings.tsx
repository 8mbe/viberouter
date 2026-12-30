import React, { useEffect, useRef, useState } from "react"
import { Gauge } from "lucide-react"
import {
  buildAccountAliases,
  formatError,
  formatLastPing,
  names,
  when,
  type Connection,
  type EmailDisplay,
  type Snapshot,
} from "@/lib/types"
import { AccountName, ProviderIcon } from "@/components/brand-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"

type StatusState = { text: string; kind: "ok" | "error" | "saving" }

export function LimitsSettings({
  data,
  accounts,
  emailDisplay = "no",
  updated,
  save,
}: {
  data: Snapshot
  accounts: Connection[]
  emailDisplay?: EmailDisplay
  updated: number
  save: (autoStartLimits: Record<string, boolean>) => Promise<void>
}) {
  const aliases = buildAccountAliases(accounts)
  const saved = data.autoStartLimits ?? {}
  const runtimeMap = data.autoStartStatus ?? {}
  const [pendingId, setPendingId] = useState<string>()
  const [pendingLimits, setPendingLimits] = useState<Record<string, boolean>>()
  const [statusById, setStatusById] = useState<Record<string, StatusState>>({})
  const timers = useRef<Record<string, number>>({})
  const now = updated || Date.now()
  const allEnabled = accounts.length > 0 && accounts.every(account => saved[account.id] === true)

  useEffect(() => () => {
    Object.values(timers.current).forEach(t => window.clearTimeout(t))
  }, [])

  function markSaved(ids: string[]) {
    setStatusById(prev => {
      const next = { ...prev }
      for (const id of ids) next[id] = { text: "Saved", kind: "ok" }
      return next
    })
    for (const id of ids) {
      window.clearTimeout(timers.current[id])
      timers.current[id] = window.setTimeout(() => {
        setStatusById(prev => {
          if (prev[id]?.kind !== "ok") return prev
          const copy = { ...prev }
          delete copy[id]
          return copy
        })
      }, 2500)
    }
  }

  async function apply(key: string, next: Record<string, boolean>, changedIds: string[]) {
    setPendingId(key)
    setPendingLimits(next)
    setStatusById(prev => {
      const copy = { ...prev }
      for (const id of changedIds) copy[id] = { text: "Saving…", kind: "saving" }
      return copy
    })
    try {
      await save(next)
      markSaved(changedIds)
    } catch (e) {
      const msg = formatError(e, "save auto-start limits")
      setStatusById(prev => {
        const copy = { ...prev }
        for (const id of changedIds) copy[id] = { text: msg, kind: "error" }
        return copy
      })
    } finally {
      setPendingId(undefined)
      setPendingLimits(undefined)
    }
  }

  function choose(accountId: string, enabled: boolean) {
    if (pendingId || (saved[accountId] === true) === enabled) return
    void apply(accountId, { ...saved, [accountId]: enabled }, [accountId])
  }

  function toggleAll() {
    if (pendingId || accounts.length === 0) return
    const enable = !allEnabled
    const next = { ...saved }
    const changedIds: string[] = []
    for (const account of accounts) {
      if ((saved[account.id] === true) !== enable) changedIds.push(account.id)
      next[account.id] = enable
    }
    if (changedIds.length === 0) return
    void apply("all", next, changedIds)
  }

  function accountNote(account: Connection): string {
    const runtime = runtimeMap[account.id]
    const status = data.codex[account.id]
    let base: string

    if (!data.installed.includes(account.provider)) {
      base = "CLI not installed"
    } else if (status === "Signed out" || status === "Sign-in failed") {
      base = `${status} — sign in before auto-start can ping`
    } else if (status === "API key · no plan limits") {
      base = status
    } else if (account.provider === "agy") {
      const buckets = (data.accountGroups?.[account.id] ?? []).flatMap(group =>
        group.buckets.filter(bucket => {
          if (bucket.disabled) return false
          const w = bucket.window.toLowerCase()
          return w === "5h" || w.includes("hour") || w.includes("session")
        }),
      )
      const resets = buckets
        .map(bucket => (bucket.reset_time ? Date.parse(bucket.reset_time) : NaN))
        .filter(Number.isFinite)
      const nextReset = resets.filter(t => t > now).sort((a, b) => a - b)[0]
      if (nextReset != null) {
        base = "5-hour window resets " + when(nextReset)
      } else if (buckets.length > 0) {
        base = "5-hour window reset — waiting to start"
      } else {
        base = "No 5-hour window reported yet"
      }
    } else {
      const last = account.readings.at(-1)
      if (last && last.week <= 0 && last.week_reset > now) {
        base = "Weekly limit reached — paused until weekly reset"
      } else if (last && last.short_reset > now) {
        base = "5-hour window resets " + when(last.short_reset)
      } else if (last) {
        base = "5-hour window reset — waiting to start"
      } else {
        base = "No 5-hour reading recorded yet"
      }
    }

    if (runtime?.lastPing) {
      return `${base} · Last pinged ${formatLastPing(runtime.lastPing, now)}`
    }
    return base
  }

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-tight">Auto-start 5-hour limits</h2>
          <p className="text-sm text-muted-foreground">
            Automatically send a small “ping” message when a 5-hour limit resets to start the next window.
          </p>
        </div>
        {accounts.length >= 2 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!!pendingId}
            aria-busy={pendingId === "all" || undefined}
            title={pendingId ? "Saving auto-start limits" : undefined}
            onClick={toggleAll}
          >
            {pendingId === "all" && <Spinner data-icon="inline-start" />}
            {allEnabled ? "Disable all" : "Enable all"}
          </Button>
        )}
      </div>

      {accounts.length === 0 ? (
        <Card>
          <CardContent className="p-0">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Gauge />
                </EmptyMedia>
                <EmptyTitle>No subscription CLI accounts connected yet</EmptyTitle>
                <EmptyDescription>
                  Connect a Claude Code, Codex, or Antigravity account to enable automatic 5-hour window pings.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="flex flex-col gap-4">
            {accounts.map((account, idx) => {
              const selected = (pendingLimits ?? saved)[account.id] === true
              const state = statusById[account.id]
              const runtime = runtimeMap[account.id]
              const isPinging = selected && runtime?.state === "pinging"
              const errorMessage =
                state?.kind === "error"
                  ? state.text
                  : selected && runtime?.state === "error" && runtime.error
                    ? runtime.error
                    : ""

              return (
                <React.Fragment key={account.id}>
                  {idx > 0 && <Separator />}
                  <div className="flex flex-col gap-2">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex min-w-0 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <ProviderIcon p={account.provider} />
                          <span className="truncate font-medium">
                            {names[account.provider]} ·{" "}
                            <AccountName
                              label={account.label}
                              alias={aliases[account.id] ?? account.label}
                              display={emailDisplay}
                            />
                          </span>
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
                          {state?.kind !== "saving" && state?.kind !== "ok" && isPinging && (
                            <Badge variant="secondary" role="status">
                              <Spinner data-icon="inline-start" />
                              Pinging…
                            </Badge>
                          )}
                        </div>
                        <p className="text-sm text-muted-foreground">
                          {selected
                            ? "Sends “ping” through the CLI when the 5-hour limit resets."
                            : "Off — the 5-hour window starts on your next message."}
                        </p>
                        <p className="text-xs text-muted-foreground">{accountNote(account)}</p>
                      </div>
                      <Switch
                        checked={selected}
                        disabled={!!pendingId}
                        aria-label={`${names[account.provider]} ${account.label} auto-start limits`}
                        onCheckedChange={checked => choose(account.id, checked)}
                      />
                    </div>
                    {errorMessage && (
                      <Alert variant="destructive">
                        <AlertDescription>{errorMessage}</AlertDescription>
                      </Alert>
                    )}
                  </div>
                </React.Fragment>
              )
            })}
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-muted-foreground">
        Pings use each account’s subscription directly (bypassing API routing) and skip signed-out or weekly-limited accounts.
      </p>
    </section>
  )
}
