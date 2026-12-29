import React, { useState } from "react"
import { AlertCircle, AlertTriangle, CheckCircle2 } from "lucide-react"
import { names, type Snapshot } from "@/lib/types"
import { CodeBlock } from "@/components/brand-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldLabel } from "@/components/ui/field"
import { Spinner } from "@/components/ui/spinner"

export function ClientSetup({
  client,
  data,
  busy,
  status,
  onApply,
  onClose,
}: {
  client: "codex" | "claude"
  data: Snapshot
  busy: boolean
  status?: { text: string; ok: boolean }
  onApply: (apiOnly: boolean) => void
  onClose: () => void
}) {
  const isCodex = client === "codex"
  const [apiOnly, setApiOnly] = useState(false)
  const port = data.port
  const baseUrl = location.origin
  const targetUrl = isCodex ? `${baseUrl}/v1` : `${baseUrl}/claude`
  const ready = data.connections.some(
    (c) => c.provider === "acp" || (c.hasKey && (c.provider === "openai" || c.provider === "anthropic")),
  )
  const sshSnippet = `ssh -N -L 127.0.0.1:${port}:127.0.0.1:${port} user@server`
  const codexSnippet = [
    'model_provider = "viberouter"',
    "",
    "[model_providers.viberouter]",
    'name = "VibeRouter"',
    `base_url = "${baseUrl}/v1"`,
    'wire_api = "responses"',
    apiOnly ? 'env_key = "OPENAI_API_KEY"' : "requires_openai_auth = true",
    "supports_websockets = true",
    ...(data.relayTokenRequired
      ? ['env_http_headers = { "X-VibeRouter-Token" = "VIBEROUTER_TOKEN" }']
      : []),
  ].join("\n")
  const claudeSnippet = JSON.stringify(
    {
      env: {
        ANTHROPIC_BASE_URL: `${baseUrl}/claude`,
        CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        ...(apiOnly ? { ANTHROPIC_AUTH_TOKEN: "viberouter-local" } : {}),
        ...(data.relayTokenRequired
          ? { ANTHROPIC_CUSTOM_HEADERS: "X-VibeRouter-Token: YOUR_VIBEROUTER_TOKEN" }
          : {}),
      },
    },
    null,
    2,
  )

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent
        className="sm:max-w-xl max-h-[90vh] overflow-y-auto"
        showCloseButton={!busy}
        onEscapeKeyDown={(e) => {
          if (busy) e.preventDefault()
        }}
        onInteractOutside={(e) => {
          if (busy) e.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>Set up {names[client]}</DialogTitle>
          <DialogDescription>
            Connect {names[client]} to VibeRouter using the target URL below.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4 text-sm">
          {isCodex && !ready && (
            <Alert className="border-warning/30 bg-warning/10 text-warning-foreground">
              <AlertTriangle />
              <AlertDescription className="text-warning-foreground">
                Save an API endpoint and key if you plan to use API routing.
              </AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-center gap-2 rounded-2xl border bg-muted/40 px-3.5 py-2.5">
            <span className="text-muted-foreground">Target URL:</span>
            <code className="font-mono text-xs text-foreground break-all">{targetUrl}</code>
          </div>

          <Field orientation="horizontal">
            <Checkbox
              id="client-setup-api-only"
              checked={apiOnly}
              disabled={busy}
              onCheckedChange={(checked) => setApiOnly(checked === true)}
            />
            <FieldLabel htmlFor="client-setup-api-only" className="font-normal">
              Use an API key without a {isCodex ? "ChatGPT" : "Claude"} account
            </FieldLabel>
          </Field>

          {apiOnly ? (
            <p className="text-muted-foreground">
              Save a key for an endpoint in APIs and select API in Settings.
              {isCodex && (
                <>
                  {" "}
                  Set <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">OPENAI_API_KEY</code>{" "}
                  to <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">viberouter-local</code>{" "}
                  for the Codex client.
                </>
              )}
            </p>
          ) : (
            <p className="text-muted-foreground">
              Sign in to {names[client]} for Subscription routing, or choose API in Settings to use saved endpoints.
            </p>
          )}

          {isCodex && data.relayTokenRequired && (
            <p className="text-muted-foreground">
              Set <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">VIBEROUTER_TOKEN</code>{" "}
              to your server&apos;s relay token.
            </p>
          )}

          {data.localSetup ? (
            <p className="text-muted-foreground">
              Apply updates the existing user config and saves a backup. Reopen{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">{client}</code> to use the proxy.
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              <p className="text-muted-foreground">
                If VibeRouter runs on a server, open an SSH tunnel from your computer and leave it running.
              </p>
              <CodeBlock code={sshSnippet} />
              {isCodex ? (
                <p className="text-muted-foreground">
                  In{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">~/.codex/config.toml</code>
                  , set{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">model_provider</code>{" "}
                  before the first table and add or update the provider table below.
                </p>
              ) : (
                <p className="text-muted-foreground">
                  In{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">~/.claude/settings.json</code>
                  , merge these settings into the existing{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">env</code> object.
                </p>
              )}
              <CodeBlock code={isCodex ? codexSnippet : claudeSnippet} />
              {!isCodex && data.relayTokenRequired && (
                <p className="text-muted-foreground">
                  Replace{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">YOUR_VIBEROUTER_TOKEN</code>{" "}
                  with your server&apos;s relay token.
                </p>
              )}
              <p className="text-muted-foreground">
                Then run{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">{client}</code> as usual.
                On your own computer, start VibeRouter with{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">VIBEROUTER_LOCAL_SETUP=1</code>{" "}
                to enable Apply.
              </p>
            </div>
          )}

          {isCodex && (
            <p className="text-xs text-muted-foreground">Proxy requests use the API endpoint&apos;s billing.</p>
          )}

          {status &&
            (status.ok ? (
              <Alert className="border-success/30 bg-success/10 text-success-foreground">
                <CheckCircle2 />
                <AlertDescription className="text-success-foreground">{status.text}</AlertDescription>
              </Alert>
            ) : (
              <Alert variant="destructive">
                <AlertCircle />
                <AlertDescription>{status.text}</AlertDescription>
              </Alert>
            ))}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            title={busy ? "Applying configuration" : undefined}
            onClick={onClose}
          >
            Close
          </Button>
          {data.localSetup && (
            <Button
              type="button"
              disabled={busy}
              aria-busy={busy || undefined}
              title={busy ? "Applying configuration" : undefined}
              onClick={() => onApply(apiOnly)}
            >
              {busy ? (
                <>
                  <Spinner data-icon="inline-start" />
                  Applying…
                </>
              ) : (
                `Apply to ${names[client]}`
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
