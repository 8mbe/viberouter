import React, { useEffect, useRef, useState } from "react"
import { AlertCircle } from "lucide-react"
import { formatError, type ModelTestSettings } from "@/lib/types"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

const PRESETS = [3, 5, 6, 8, 10] as const

export function ModelTestSettingsPanel({
  settings,
  save,
}: {
  settings: ModelTestSettings
  save: (next: ModelTestSettings) => Promise<void>
}) {
  const [pendingKey, setPendingKey] = useState<string>()
  const [status, setStatus] = useState<{ text: string; kind: "ok" | "error" | "saving" }>()
  const [draftConcurrency, setDraftConcurrency] = useState(String(settings.concurrency))
  const [concurrencyError, setConcurrencyError] = useState("")
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => {
    setDraftConcurrency(String(settings.concurrency))
    setConcurrencyError("")
  }, [settings.concurrency])

  useEffect(
    () => () => {
      window.clearTimeout(timer.current)
    },
    [],
  )

  async function apply(key: string, next: ModelTestSettings, okText = "Saved") {
    if (pendingKey) return
    setPendingKey(key)
    setStatus({ text: "Saving…", kind: "saving" })
    window.clearTimeout(timer.current)
    try {
      await save(next)
      setStatus({ text: okText, kind: "ok" })
      timer.current = window.setTimeout(() => {
        setStatus(prev => (prev?.kind === "ok" ? undefined : prev))
      }, 2500)
    } catch (e) {
      setStatus({ text: formatError(e, "save model testing settings"), kind: "error" })
    } finally {
      setPendingKey(undefined)
    }
  }

  function handleApplyConcurrency(e: React.FormEvent) {
    e.preventDefault()
    if (pendingKey) return
    const trimmed = draftConcurrency.trim()
    if (!/^\d+$/.test(trimmed)) {
      setConcurrencyError("Enter a whole number between 1 and 16.")
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 16) {
      setConcurrencyError("Enter a whole number between 1 and 16.")
      return
    }
    setConcurrencyError("")
    if (parsed === settings.concurrency) return
    void apply("concurrency-custom", { ...settings, concurrency: parsed })
  }

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-tight">Model testing</h2>
          <p className="text-sm text-muted-foreground">
            Choose how Test and Test all probe models on OpenAI- and Anthropic-compatible APIs.
          </p>
        </div>
      </div>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle>Probe behavior</CardTitle>
            {status?.kind === "ok" && (
              <Badge variant="success" role="status">
                {status.text}
              </Badge>
            )}
            {status?.kind === "saving" && (
              <Badge variant="secondary" role="status">
                <Spinner data-icon="inline-start" />
                {status.text}
              </Badge>
            )}
          </div>
        </CardHeader>

      <CardContent className="flex flex-col gap-5">
        {status?.kind === "error" && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription>{status.text}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
          <div className="flex max-w-xl flex-col gap-1">
            <span className="text-sm font-medium text-foreground">Test backend</span>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Real CLI mode spawns an ephemeral, no-plugin{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
                codex exec
              </code>{" "}
              with a custom endpoint config for OpenAI-compatible APIs, and{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
                claude -p
              </code>{" "}
              for Anthropic-compatible APIs. Use this for providers that reject direct HTTP probes.
            </p>
          </div>

          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            spacing={0}
            aria-label="Model test backend"
            value={settings.useCli ? "cli" : "direct"}
            onValueChange={v => {
              if (v === "direct" && settings.useCli) {
                void apply("mode-direct", { ...settings, useCli: false })
              } else if (v === "cli" && !settings.useCli) {
                void apply("mode-cli", { ...settings, useCli: true })
              }
            }}
          >
            <ToggleGroupItem value="direct" disabled={pendingKey !== undefined} className="px-3">
              Direct HTTP
            </ToggleGroupItem>
            <ToggleGroupItem value="cli" disabled={pendingKey !== undefined} className="px-3">
              Real CLI
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        <Separator />

        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
          <div className="flex max-w-xl flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">Parallel tests</span>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Maximum models tested simultaneously when clicking Test all. Ephemeral CLI probes
              share per-endpoint config directories and disable retries, plugins, tools, and disk
              persistence to run 5–10 models in parallel cleanly.
            </p>
            {concurrencyError && (
              <FieldError id="model-test-concurrency-error">{concurrencyError}</FieldError>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={0}
              aria-label="Parallel test presets"
              value={PRESETS.includes(settings.concurrency as (typeof PRESETS)[number]) ? String(settings.concurrency) : ""}
              onValueChange={v => {
                if (!v) return
                const count = Number(v)
                if (settings.concurrency === count) return
                setConcurrencyError("")
                void apply(`concurrency-${count}`, { ...settings, concurrency: count })
              }}
            >
              {PRESETS.map(count => (
                <ToggleGroupItem
                  key={count}
                  value={String(count)}
                  disabled={pendingKey !== undefined}
                  className="px-2.5 tabular-nums"
                >
                  {count}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>

            <form className="flex items-center gap-1.5" noValidate onSubmit={handleApplyConcurrency}>
              <Input
                type="number"
                min={1}
                max={16}
                step={1}
                aria-label="Custom parallel test count"
                className="h-7 w-20 tabular-nums"
                disabled={pendingKey !== undefined}
                value={draftConcurrency}
                aria-invalid={!!concurrencyError || undefined}
                aria-describedby={concurrencyError ? "model-test-concurrency-error" : undefined}
                onChange={e => {
                  setDraftConcurrency(e.target.value)
                  setConcurrencyError("")
                }}
              />
              <Button
                type="submit"
                variant="outline"
                size="sm"
                disabled={
                  pendingKey !== undefined ||
                  draftConcurrency.trim() === String(settings.concurrency)
                }
              >
                Apply
              </Button>
            </form>
          </div>
        </div>
      </CardContent>
    </Card>
    </section>
  )
}
