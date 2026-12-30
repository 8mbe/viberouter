import React, { useEffect, useRef, useState } from "react"
import { Check, Copy, AlertTriangle, RotateCcw } from "lucide-react"
import claude from "@lobehub/icons-static-svg/icons/claude-color.svg"
import codex from "@lobehub/icons-static-svg/icons/codex-color.svg"
import agy from "@lobehub/icons-static-svg/icons/antigravity-color.svg"
import openai from "@lobehub/icons-static-svg/icons/openai.svg"
import anthropic from "@lobehub/icons-static-svg/icons/anthropic.svg"
import { cn } from "@/lib/utils"
import { formatError, official, type Connection, type EmailDisplay, type Provider } from "@/lib/types"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"

const acp = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10l2.5 2L8 14"/><path d="M13 14h3"/></svg>`

const brands: Record<Provider, string> = { claude, codex, agy, openai, anthropic, acp }

export function ProviderIcon({ p, className }: { p: Provider; className?: string }) {
  return (
    <img
      width={20}
      height={20}
      className={cn("size-5 shrink-0 object-contain", !official(p) && "mono-brand", className)}
      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(brands[p])}`}
      alt=""
    />
  )
}

export function EndpointIcon({ endpoint, className }: { endpoint: Connection; className?: string }) {
  const [failed, setFailed] = useState(false)
  let src = endpoint.favicon
  if (!src && endpoint.provider === "acp") {
    return <ProviderIcon p="acp" className={className} />
  }
  if (!src) {
    try {
      src = new URL("/favicon.ico", endpoint.url).href
    } catch {
      return <ProviderIcon p={endpoint.provider} className={className} />
    }
  }
  if (failed) {
    return <ProviderIcon p={endpoint.provider} className={className} />
  }
  return (
    <img
      className={cn("size-5 shrink-0 rounded-sm object-contain", className)}
      width={20}
      height={20}
      src={src}
      alt=""
      referrerPolicy="no-referrer"
      loading="lazy"
      onError={() => setFailed(true)}
    />
  )
}

export async function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const el = document.createElement("textarea")
  el.value = text
  el.style.position = "fixed"
  el.style.opacity = "0"
  document.body.appendChild(el)
  el.select()
  document.execCommand("copy")
  document.body.removeChild(el)
}

export function CopyButton({
  text,
  label = "Copy",
  variant = "outline",
  size = "xs",
  className,
}: {
  text: string
  label?: string
  variant?: "outline" | "ghost" | "secondary"
  size?: "xs" | "sm"
  className?: string
}) {
  const [copied, setCopied] = useState<"idle" | "ok" | "fail">("idle")
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(timer.current), [])

  async function onCopy() {
    try {
      await copyToClipboard(text)
      setCopied("ok")
    } catch {
      setCopied("fail")
    }
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied("idle"), 2000)
  }

  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      className={className}
      onClick={onCopy}
      aria-label={copied === "ok" ? "Copied to clipboard" : label}
    >
      {copied === "ok" ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
      {copied === "ok" ? "Copied" : copied === "fail" ? "Failed" : label}
    </Button>
  )
}

export function AccountName({
  label,
  alias,
  display,
  className,
}: {
  label: string
  alias: string
  display: EmailDisplay
  className?: string
}) {
  if (display === "no") return <span className={className}>{alias}</span>
  return (
    <span className={cn(display === "blurred" && "blur-[4px] select-none", className)}>
      {label}
    </span>
  )
}

export function CodeBlock({ code, className }: { code: string; className?: string }) {
  return (
    <div className={cn("relative min-w-0 max-w-full rounded-2xl border bg-muted/50 p-3.5 pr-20", className)}>
      <div className="absolute top-2.5 right-2.5">
        <CopyButton text={code} variant="secondary" size="xs" />
      </div>
      <pre className="max-w-full overflow-x-auto font-mono text-xs leading-relaxed text-foreground">{code}</pre>
    </div>
  )
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error?: Error }> {
  state: { error?: Error } = {}

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-background p-6">
          <Card className="w-full max-w-md">
            <CardHeader>
              <div className="flex items-center gap-2 text-destructive">
                <AlertTriangle className="size-5 shrink-0" />
                <CardTitle>Dashboard encountered an unexpected error</CardTitle>
              </div>
              <CardDescription>{formatError(this.state.error, "render the dashboard")}</CardDescription>
            </CardHeader>
            <CardFooter>
              <Button onClick={() => location.reload()}>
                <RotateCcw data-icon="inline-start" />
                Reload dashboard
              </Button>
            </CardFooter>
          </Card>
        </div>
      )
    }
    return this.props.children
  }
}
