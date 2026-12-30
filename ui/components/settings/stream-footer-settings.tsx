import React, { useEffect, useRef, useState } from "react"
import { AlertCircle, RotateCcw } from "lucide-react"
import { cn } from "@/lib/utils"
import {
  DEFAULT_STREAM_FOOTER,
  formatError,
  isDefaultStreamFooter,
  mergeStreamFooter,
  STREAM_FOOTER_MAX_LENGTH,
  type StreamFooterSettings,
} from "@/lib/types"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"

type StatusState = { text: string; kind: "ok" | "error" | "saving" }

const TEMPLATE_VARIABLES: { token: string; description: string; sample: string }[] = [
  { token: "{provider}", description: "Provider / endpoint name", sample: "Codex" },
  { token: "{model}", description: "Upstream model", sample: "gpt-5.4" },
  { token: "{ttft}", description: "Time to first token", sample: "420ms" },
  { token: "{ttfb}", description: "Time to first byte", sample: "180ms" },
  { token: "{tps}", description: "Tokens per second", sample: "84.2 tok/s" },
  { token: "{latency}", description: "Total duration", sample: "4.22s" },
  { token: "{tokens}", description: "Input / output tokens", sample: "1.4k in / 320 out" },
  { token: "{cost}", description: "Estimated cost", sample: "$0.0041" },
  { token: "{quota}", description: "Remaining quota summary", sample: "5h 88% · 7d 92%" },
  { token: "{quota_5h}", description: "5-hour quota %", sample: "88%" },
  { token: "{quota_week}", description: "Weekly quota %", sample: "92%" },
  { token: "{account}", description: "Account label", sample: "Account 1" },
  { token: "{strategy}", description: "Scheduler strategy", sample: "fastest" },
]

function renderFooterPreview(template: string): string {
  let out = template
  for (const variable of TEMPLATE_VARIABLES) {
    out = out.replaceAll(variable.token, variable.sample)
  }
  return out
}

export function StreamFooterSettingsPanel({
  settings,
  save,
}: {
  settings: StreamFooterSettings
  save: (next: StreamFooterSettings) => Promise<void>
}) {
  const [draft, setDraft] = useState<StreamFooterSettings>(() => mergeStreamFooter(settings))
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<StatusState>()

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const latestRef = useRef<StreamFooterSettings>(draft)
  const inFlightRef = useRef(false)
  const pendingRef = useRef<StreamFooterSettings | null>(null)
  const debounceTimerRef = useRef<number | undefined>(undefined)
  const savedTimerRef = useRef<number | undefined>(undefined)
  const okTextRef = useRef("Saved")
  const mountedRef = useRef(true)

  useEffect(() => {
    if (!inFlightRef.current && !pendingRef.current && !debounceTimerRef.current) {
      const merged = mergeStreamFooter(settings)
      latestRef.current = merged
      setDraft(merged)
    }
  }, [settings])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      window.clearTimeout(debounceTimerRef.current)
      window.clearTimeout(savedTimerRef.current)
    }
  }, [])

  async function persist(next: StreamFooterSettings, okText = "Saved") {
    okTextRef.current = okText
    if (inFlightRef.current) {
      pendingRef.current = next
      return
    }
    inFlightRef.current = true
    if (mountedRef.current) {
      setSaving(true)
      setStatus({ text: "Saving…", kind: "saving" })
    }
    try {
      let current: StreamFooterSettings | null = next
      while (current) {
        await save(current)
        current = pendingRef.current
        pendingRef.current = null
      }
      if (mountedRef.current) {
        setStatus({ text: okTextRef.current, kind: "ok" })
        window.clearTimeout(savedTimerRef.current)
        savedTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) {
            setStatus(prev => (prev?.kind === "ok" ? undefined : prev))
          }
        }, 2500)
      }
    } catch (e) {
      pendingRef.current = null
      if (mountedRef.current) {
        setStatus({ text: formatError(e, "save stream footer settings"), kind: "error" })
      }
    } finally {
      inFlightRef.current = false
      if (mountedRef.current) {
        setSaving(false)
      }
    }
  }

  function commit(
    updater: (prev: StreamFooterSettings) => StreamFooterSettings,
    options?: { immediate?: boolean; okText?: string },
  ) {
    const next = updater(latestRef.current)
    const clamped: StreamFooterSettings = {
      enabled: next.enabled,
      template: next.template.slice(0, STREAM_FOOTER_MAX_LENGTH),
    }
    latestRef.current = clamped
    setDraft(clamped)
    window.clearTimeout(debounceTimerRef.current)
    debounceTimerRef.current = undefined
    if (options?.immediate !== false) {
      void persist(clamped, options?.okText ?? "Saved")
    } else {
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = undefined
        void persist(latestRef.current, options?.okText ?? "Saved")
      }, 450)
    }
  }

  function flushDebounced() {
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = undefined
      void persist(latestRef.current)
    }
  }

  function insertVariable(token: string) {
    const el = textareaRef.current
    const current = latestRef.current.template
    let start = current.length
    let end = current.length

    if (el && typeof el.selectionStart === "number" && typeof el.selectionEnd === "number") {
      start = el.selectionStart
      end = el.selectionEnd
    }

    const before = current.slice(0, start)
    const after = current.slice(end)
    const nextTemplate = `${before}${token}${after}`
    if (nextTemplate.length > STREAM_FOOTER_MAX_LENGTH) return

    const cursor = start + token.length
    commit(prev => ({ ...prev, template: nextTemplate }), { immediate: true })

    window.requestAnimationFrame(() => {
      const target = textareaRef.current
      if (!target) return
      target.focus()
      target.setSelectionRange(cursor, cursor)
    })
  }

  const isDefault = isDefaultStreamFooter(draft)
  const previewText = renderFooterPreview(draft.template)
  const charCount = draft.template.length

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold tracking-tight">Stream footer</h2>
        <p className="text-sm text-muted-foreground">
          Append a custom status line with latency, speed, token usage, or remaining quota to the
          end of streamed replies.
        </p>
      </div>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle>End-of-stream message</CardTitle>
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
          <CardDescription>
            Changes save automatically. Tool-call turns and JSON-mode requests are skipped
            automatically so structured outputs stay safe.
          </CardDescription>
          {!isDefault && (
            <CardAction>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() =>
                  commit(() => mergeStreamFooter(DEFAULT_STREAM_FOOTER), {
                    immediate: true,
                    okText: "Defaults restored",
                  })
                }
              >
                <RotateCcw data-icon="inline-start" />
                Reset defaults
              </Button>
            </CardAction>
          )}
        </CardHeader>

        <CardContent className="flex flex-col gap-5">
          {status?.kind === "error" && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{status.text}</AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <Label htmlFor="stream-footer-enabled" className="text-sm font-medium">
                Enable stream footer
              </Label>
              <span className="text-xs text-muted-foreground">
                {draft.enabled
                  ? "Appended to the end of eligible streamed text responses."
                  : "Disabled — streamed responses are returned unmodified."}
              </span>
            </div>
            <Switch
              id="stream-footer-enabled"
              checked={draft.enabled}
              aria-label="Enable stream footer"
              onCheckedChange={checked =>
                commit(prev => ({ ...prev, enabled: checked }), { immediate: true })
              }
            />
          </div>

          <Separator />

          <div className={cn("flex flex-col gap-4 transition-opacity", !draft.enabled && "opacity-65")}>
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="stream-footer-template" className="text-sm font-medium">
                  Template
                </Label>
                <span
                  className={cn(
                    "text-xs tabular-nums",
                    charCount >= STREAM_FOOTER_MAX_LENGTH
                      ? "font-medium text-destructive"
                      : "text-muted-foreground",
                  )}
                >
                  {charCount} / {STREAM_FOOTER_MAX_LENGTH}
                </span>
              </div>
              <Textarea
                ref={textareaRef}
                id="stream-footer-template"
                rows={4}
                maxLength={STREAM_FOOTER_MAX_LENGTH}
                value={draft.template}
                placeholder={DEFAULT_STREAM_FOOTER.template}
                className="min-h-24 resize-y font-mono text-xs leading-relaxed md:text-xs"
                onChange={e => {
                  const value = e.target.value
                  commit(prev => ({ ...prev, template: value }), { immediate: false })
                }}
                onBlur={flushDebounced}
              />
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                Insert variable
              </span>
              <div className="flex flex-wrap gap-1.5" aria-label="Template variables">
                {TEMPLATE_VARIABLES.map(variable => {
                  const wouldExceed =
                    draft.template.length + variable.token.length > STREAM_FOOTER_MAX_LENGTH
                  return (
                    <button
                      key={variable.token}
                      type="button"
                      disabled={wouldExceed}
                      title={`${variable.description} (e.g. ${variable.sample})`}
                      onClick={() => insertVariable(variable.token)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 bg-background px-2 py-1 text-left text-xs transition-colors hover:border-ring/60 hover:bg-accent hover:text-accent-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                    >
                      <code className="font-mono text-[11px] font-medium text-foreground">
                        {variable.token}
                      </code>
                      <span className="hidden text-[11px] text-muted-foreground sm:inline">
                        {variable.description}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">Live preview</span>
                <span className="text-[11px] text-muted-foreground">Sample values</span>
              </div>
              <div
                aria-label="Stream footer live preview"
                className="rounded-lg border border-border/70 bg-muted/40 px-3.5 py-3 font-mono text-xs leading-relaxed"
              >
                {previewText ? (
                  <>
                    <span className="text-muted-foreground/60 select-none">…assistant reply</span>
                    <span className="break-words whitespace-pre-wrap text-foreground">
                      {previewText}
                    </span>
                  </>
                ) : (
                  <span className="text-muted-foreground italic">
                    Empty template — nothing will be appended.
                  </span>
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
    </section>
  )
}
