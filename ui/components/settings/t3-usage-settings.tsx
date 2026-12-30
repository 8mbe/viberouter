import React from "react"
import { official, type Connection, type Snapshot } from "@/lib/types"
import { hasQuota } from "@/quota"
import { CodeBlock } from "@/components/brand-icons"
import { Badge } from "@/components/ui/badge"
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"

export function T3UsageSettings({ data, updated }: { data: Snapshot; updated: number }) {
  const baseUrl = location.origin
  const now = updated || Date.now()
  const hasGroupQuota = (c: Connection, provider: "agy" | "acp") =>
    c.provider === provider &&
    (data.accountGroups?.[c.id] ?? []).some(group =>
      group.buckets.some(bucket => !bucket.disabled && bucket.remaining_fraction != null),
    )
  const activeHttp = data.connections.filter(
    c =>
      hasGroupQuota(c, "agy") ||
      hasGroupQuota(c, "acp") ||
      (official(c.provider) && hasQuota(c.provider, c.readings, data.codex[c.id], now)),
  )
  const codexCount = activeHttp.filter(c => c.provider === "codex").length
  const claudeCount = activeHttp.filter(c => c.provider === "claude").length
  const agyCount = activeHttp.filter(c => c.provider === "agy").length
  const acpCount = activeHttp.filter(c => c.provider === "acp").length
  const balanceCount = data.connections.filter(c => !official(c.provider) && c.billing.balance != null).length
  const hubCount = codexCount + claudeCount
  const profileWord = (n: number) => (n === 1 ? "profile" : "profiles")
  const httpBreakdown = activeHttp.length
    ? ` (${[
        codexCount ? `${codexCount} Codex` : "",
        claudeCount ? `${claudeCount} Claude Code` : "",
        agyCount ? `${agyCount} Antigravity` : "",
        acpCount ? `${acpCount} ACP` : "",
      ]
        .filter(Boolean)
        .join(", ")})`
    : ""
  const httpUrl = `${baseUrl}/quota.json`
  const agyFilterUrl = `${httpUrl}?provider=agy,acp,openai,anthropic`
  const sshSnippet = `ssh -N -L 127.0.0.1:${data.port}:127.0.0.1:${data.port} user@server`

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold tracking-tight">T3 Code usage providers</h2>
        <p className="text-sm text-muted-foreground">
          Connect VibeRouter in{" "}
          <strong className="font-medium text-foreground">
            T3 Code → Settings → Providers → Usage providers
          </strong>{" "}
          to monitor account limits alongside your sessions.
        </p>
      </div>

      <div className="flex flex-col gap-4">
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>HTTP quota source</CardTitle>
              <Badge variant="success">Recommended</Badge>
            </div>
            <CardAction>
              <span className="text-xs text-muted-foreground">+ Add HTTP source</span>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              Shows every tracked quota in VibeRouter:{" "}
              <strong className="font-medium text-foreground">Codex</strong> (5-hour &amp; weekly),{" "}
              <strong className="font-medium text-foreground">Claude Code</strong> (5-hour &amp; weekly),{" "}
              <strong className="font-medium text-foreground">Antigravity</strong> (all native quota groups plus manual readings),{" "}
              <strong className="font-medium text-foreground">ACP</strong> agents (usage limits), and custom APIs with a balance.
            </p>
            <CodeBlock code={httpUrl} />
            <p className="text-xs text-muted-foreground">
              {activeHttp.length} {profileWord(activeHttp.length)} with active quota readings{httpBreakdown} ·{" "}
              {balanceCount} API balances
            </p>
            <p className="text-sm text-muted-foreground">
              {data.relayTokenRequired ? (
                <>
                  Enter your server&apos;s <code className="font-mono text-xs text-foreground">VIBEROUTER_TOKEN</code> in the{" "}
                  <strong className="font-medium text-foreground">Bearer token</strong> field.
                </>
              ) : (
                <>
                  Leave <strong className="font-medium text-foreground">Bearer token</strong> blank (
                  <code className="font-mono text-xs text-foreground">VIBEROUTER_TOKEN</code> is not set).
                </>
              )}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Usage hub</CardTitle>
            <CardAction>
              <span className="text-xs text-muted-foreground">+ Add hub</span>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              Implements T3 Code&apos;s CLIProxyAPI hub protocol (
              <code className="font-mono text-xs text-foreground">/v0/management/auth-files</code> and{" "}
              <code className="font-mono text-xs text-foreground">/v0/management/api-call</code>) for pooled{" "}
              <strong className="font-medium text-foreground">Codex</strong> and{" "}
              <strong className="font-medium text-foreground">Claude Code</strong> accounts.
            </p>
            <CodeBlock code={baseUrl} />
            <p className="text-xs text-muted-foreground">
              {hubCount} Codex &amp; Claude Code {profileWord(hubCount)} with active quota readings
            </p>
            <p className="text-sm text-muted-foreground">
              {data.relayTokenRequired ? (
                <>
                  Enter your server&apos;s <code className="font-mono text-xs text-foreground">VIBEROUTER_TOKEN</code> as the{" "}
                  <strong className="font-medium text-foreground">Management key</strong>.
                </>
              ) : (
                <>
                  Enter any non-empty value (e.g.{" "}
                  <code className="font-mono text-xs text-foreground">viberouter</code>) as the{" "}
                  <strong className="font-medium text-foreground">Management key</strong> — T3 Code requires a non-empty key for hubs.
                </>
              )}
            </p>
            <p className="text-sm text-muted-foreground">
              To include Antigravity, ACP agents, and API balances alongside the hub without duplicating Codex and Claude Code, also add{" "}
              <code className="break-all font-mono text-xs text-foreground">{agyFilterUrl}</code> via{" "}
              <strong className="font-medium text-foreground">+ Add HTTP source</strong>
              {agyCount + acpCount ? ` (${agyCount + acpCount} active)` : ""}.
            </p>
          </CardContent>
        </Card>

        {!data.localSetup && (
          <Card>
            <CardHeader>
              <CardTitle>SSH tunnel</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">
                If VibeRouter runs on a server, open an SSH tunnel from your computer and keep it running before adding the URL above in T3 Code.
              </p>
              <CodeBlock code={sshSnippet} />
            </CardContent>
          </Card>
        )}
      </div>
    </section>
  )
}
