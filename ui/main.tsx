import { ApiUsage, remaining, type Billing } from "./billing"
import React, { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import {
  Gauge,
  Server,
  Logs,
  Sun,
  Moon,
  Plus,
  ChevronLeft,
  ChevronRight,
  Menu,
  X,
  Trash2,
  Clock3,
  Cable,
  Settings,
  RefreshCw,
  Copy,
  Check,
  Eye,
  EyeOff,
  Star,
  ArrowUp,
  ArrowDown,
  RotateCcw,
} from "lucide-react"
import claude from "@lobehub/icons-static-svg/icons/claude-color.svg"
import codex from "@lobehub/icons-static-svg/icons/codex-color.svg"
import agy from "@lobehub/icons-static-svg/icons/antigravity-color.svg"
import openai from "@lobehub/icons-static-svg/icons/openai.svg"
import anthropic from "@lobehub/icons-static-svg/icons/anthropic.svg"
import { agyModels, agyPlanBadge, bucketForecast, combinedTimeline, evenPaceLeft, hasQuota, hour, nearestQuotaLine, paceTimeline, quotaAt, type Reading } from "./quota"
import "./main.css"

const acp = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10l2.5 2L8 14"/><path d="M13 14h3"/></svg>`
const brands = { claude, codex, agy, openai, anthropic, acp }
const names = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  openai: "OpenAI",
  anthropic: "Anthropic",
  acp: "ACP",
}
type Provider = keyof typeof names
const providers = Object.keys(names) as Provider[]
const official = (p: Provider) => providers.indexOf(p) < 3
const cliProviders = providers.filter(official)

type Connection = {
  billing: Billing
  id: string
  label: string
  provider: Provider
  url: string
  acp_args?: string[]
  acp_env?: Record<string, string>
  favicon: string
  hasKey: boolean
  active: boolean
  favorite?: boolean
  readings: Reading[]
}
type ApiMetric = {
  rank: number
  ewmaMs?: number | null
  lastMs?: number | null
  successes: number
  failures: number
  consecutiveFailures: number
  successRate?: number | null
  degraded: boolean
}
type Rule = {
  catalog?: string[]
  client: "codex" | "claude"
  endpoint: string
  subscription: string
  api: string
  apiFirst: boolean
  defaultModel: boolean
}
type Priorities = Partial<Record<"codex" | "claude", boolean>>
type AutoStartStatus = {
  state: "idle" | "pinging" | "pinged" | "error"
  lastPing?: number
  error?: string
}
type Bucket = { id?: string; kind?: string; window: string; remaining_fraction?: number; reset_time?: string; disabled: boolean; history: [number, number][] }
type SavedProxy = { id: string; label: string; address: string }
type LogStatusFilter = "all" | "errors" | "success"
type LogSettings = {
  enabled: boolean
  maxEntries: number
  logRequests: boolean
  logCountTokens: boolean
  logModels: boolean
  logSubscriptions: boolean
  statusFilter: LogStatusFilter
  ignoredProviders: string[]
  ignoredApis: string[]
  ignoredPaths: string[]
}
const DEFAULT_LOG_SETTINGS: LogSettings = {
  enabled: true,
  maxEntries: 200,
  logRequests: true,
  logCountTokens: true,
  logModels: true,
  logSubscriptions: true,
  statusFilter: "all",
  ignoredProviders: [],
  ignoredApis: [],
  ignoredPaths: [],
}
function mergeLogSettings(raw?: Partial<LogSettings>): LogSettings {
  return {
    enabled: raw?.enabled ?? DEFAULT_LOG_SETTINGS.enabled,
    maxEntries: raw?.maxEntries ?? DEFAULT_LOG_SETTINGS.maxEntries,
    logRequests: raw?.logRequests ?? DEFAULT_LOG_SETTINGS.logRequests,
    logCountTokens: raw?.logCountTokens ?? DEFAULT_LOG_SETTINGS.logCountTokens,
    logModels: raw?.logModels ?? DEFAULT_LOG_SETTINGS.logModels,
    logSubscriptions: raw?.logSubscriptions ?? DEFAULT_LOG_SETTINGS.logSubscriptions,
    statusFilter: raw?.statusFilter ?? DEFAULT_LOG_SETTINGS.statusFilter,
    ignoredProviders: raw?.ignoredProviders ? [...raw.ignoredProviders] : [],
    ignoredApis: raw?.ignoredApis ? [...raw.ignoredApis] : [],
    ignoredPaths: raw?.ignoredPaths ? [...raw.ignoredPaths] : [],
  }
}
function isDefaultLogSettings(s: LogSettings): boolean {
  return (
    s.enabled === DEFAULT_LOG_SETTINGS.enabled &&
    s.maxEntries === DEFAULT_LOG_SETTINGS.maxEntries &&
    s.logRequests === DEFAULT_LOG_SETTINGS.logRequests &&
    s.logCountTokens === DEFAULT_LOG_SETTINGS.logCountTokens &&
    s.logModels === DEFAULT_LOG_SETTINGS.logModels &&
    s.logSubscriptions === DEFAULT_LOG_SETTINGS.logSubscriptions &&
    s.statusFilter === DEFAULT_LOG_SETTINGS.statusFilter &&
    s.ignoredProviders.length === 0 &&
    s.ignoredApis.length === 0 &&
    s.ignoredPaths.length === 0
  )
}
function hasActiveLogFilters(s: LogSettings): boolean {
  return (
    !s.logRequests ||
    !s.logCountTokens ||
    !s.logModels ||
    !s.logSubscriptions ||
    s.statusFilter !== "all" ||
    s.ignoredProviders.length > 0 ||
    s.ignoredApis.length > 0 ||
    s.ignoredPaths.length > 0
  )
}
function validateIgnoredPath(raw: string, existing: string[]): string {
  const path = raw.trim()
  if (!path) return "Enter a path starting with /."
  if (!path.startsWith("/")) return "Path must start with /."
  if (/\s/.test(path)) return "Path cannot contain whitespace."
  if (path.length > 200) return "Path must be 200 characters or fewer."
  if (existing.length >= 50) return "You can ignore up to 50 paths."
  if (existing.includes(path)) return "This path is already ignored."
  return ""
}
type ModelTestSettings = {
  useCli: boolean
  concurrency: number
}
const DEFAULT_MODEL_TEST_SETTINGS: ModelTestSettings = {
  useCli: false,
  concurrency: 6,
}
function mergeModelTestSettings(raw?: Partial<ModelTestSettings>): ModelTestSettings {
  const concurrency = typeof raw?.concurrency === "number" && Number.isInteger(raw.concurrency)
    ? Math.max(1, Math.min(16, raw.concurrency))
    : DEFAULT_MODEL_TEST_SETTINGS.concurrency
  return {
    useCli: raw?.useCli === true,
    concurrency,
  }
}
type Snapshot = {
  savedProxies: SavedProxy[]
  proxies: Record<string, string>
  password: boolean
  passkey: boolean
  priorities: Priorities
  autoStartLimits?: Record<string, boolean>
  autoStartStatus?: Record<string, AutoStartStatus>
  rules: Rule[]
  disabledModels: Record<string, string[]>
  codex: Record<string, string>
  accountGroups: Record<string, { name: string; description?: string | null; buckets: Bucket[] }[]>
  installed: string[]
  connections: Connection[]
  autoRank?: boolean
  apiOrder?: string[]
  apiMetrics?: Record<string, ApiMetric>
  logSettings?: LogSettings
  modelTestSettings?: ModelTestSettings
  relayTokenRequired: boolean
  localSetup: boolean
  port: number
  logs: { time: number; provider: Provider; label?: string; status: number; path: string; ms: number }[]
}

function readStorage(kind: "local" | "session", key: string): string | null {
  try {
    return (kind === "local" ? localStorage : sessionStorage).getItem(key)
  } catch {
    return null
  }
}

function writeStorage(kind: "local" | "session", key: string, value: string) {
  try {
    ;(kind === "local" ? localStorage : sessionStorage).setItem(key, value)
  } catch {
    // Ignore storage access errors in restricted browsing contexts.
  }
}

function formatError(err: unknown, action?: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "")
  const withoutStack = raw.split("\n    at ")[0] ?? raw
  const cleaned = withoutStack.replace(/^Error:\s*/i, "").trim()
  if (/^(failed to fetch|networkerror|load failed|fetch failed)/i.test(cleaned)) {
    return `Could not reach VibeRouter${action ? ` to ${action}` : ""}. Check that the server is running and try again.`
  }
  if (/sign in required/i.test(cleaned)) {
    return "Your session expired. Sign in to continue."
  }
  if (/unexpected (token|end of json)/i.test(cleaned)) {
    return `VibeRouter returned an unreadable response${action ? ` while trying to ${action}` : ""}. Check server logs and try again.`
  }
  if (!cleaned) {
    return `${action ? `Could not ${action}` : "Request failed"}. Please try again.`
  }
  return cleaned
}

async function parseJson(response: Response): Promise<any> {
  return response.json().catch(() => null)
}

async function readErrorBody(response: Response, action?: string): Promise<string> {
  const text = await response.text().catch(() => "")
  const trimmed = text.trim()
  if (trimmed.startsWith("{")) {
    try {
      const json = JSON.parse(trimmed)
      if (typeof json?.error === "string" && json.error.trim()) return json.error.trim()
      if (typeof json?.message === "string" && json.message.trim()) return json.message.trim()
    } catch {
      // Fall through to plain text handling.
    }
  }
  if (trimmed) return trimmed
  if (response.status === 401) return "Authentication required. Sign in to continue."
  if (response.status === 403) return "Access denied. Check your permissions or relay token."
  if (response.status === 404) return "The requested item was not found. Refresh the page and try again."
  if (response.status >= 500) {
    return `VibeRouter hit a server error (HTTP ${response.status})${action ? ` while trying to ${action}` : ""}. Check server logs and retry.`
  }
  return `Request failed (HTTP ${response.status})${action ? ` while trying to ${action}` : ""}.`
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  const host = trimmed.split(/[/:?#]/)[0]?.toLowerCase() ?? ""
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "[::1]"
  return (isLocal ? "http://" : "https://") + trimmed
}

function validateBaseUrl(raw: string): { normalized: string; error: string; preview?: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { normalized: "", error: "Enter a base URL (e.g. https://api.example.com/v1)." }
  const normalized = normalizeBaseUrl(trimmed)
  try {
    const parsed = new URL(normalized)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { normalized, error: "Use http:// or https:// for the base URL." }
    }
    if (!parsed.hostname) {
      return { normalized, error: "Include a valid hostname in the base URL." }
    }
    const autoPrefixed = normalized !== trimmed
    return { normalized, error: "", preview: autoPrefixed ? `Will save as ${normalized}` : undefined }
  } catch {
    return { normalized, error: "Enter a valid URL (e.g. https://api.example.com/v1)." }
  }
}

function validateOptionalUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "Favicon URL must start with http:// or https://."
    }
    return ""
  } catch {
    return "Enter a valid URL starting with https:// or leave blank."
  }
}

function validateCommand(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return "Enter a command or executable path."
  if (trimmed.length > 1024) return "Keep the command to 1024 characters or fewer."
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "Command must not contain control characters."
  return ""
}

function parseAcpEnv(raw: string): { env: Record<string, string>; error: string } {
  const env: Record<string, string> = {}
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    const eq = line.indexOf("=")
    if (eq < 1) {
      return { env: {}, error: `Line ${i + 1}: use KEY=VALUE format.` }
    }
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return { env: {}, error: `Line ${i + 1}: invalid variable name "${key}".` }
    }
    env[key] = line.slice(eq + 1)
  }
  return { env, error: "" }
}

function validateProxyUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return "Enter a proxy URL."
  try {
    const parsed = new URL(trimmed.replaceAll("{sessionId}", "viberouter-session-placeholder"))
    if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
      return "Use http://, https://, socks5://, or socks5h://."
    }
    if (!parsed.hostname) return "Include a hostname or IP address."
    if (parsed.protocol.startsWith("socks") && !parsed.port) return "Include a proxy port number."
    if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
      return "Remove any path, query, or fragment from the proxy URL."
    }
    return ""
  } catch {
    return "Enter a valid proxy URL like http://user:pass@host:8080."
  }
}

function parseDurationInput(
  raw: string,
  unit: "hours" | "days",
  max: number,
): { value: number; error: string; hint?: string } {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return { value: NaN, error: `Enter remaining ${unit} (0–${max}).` }

  // Allow plain number first (including 0 for imminent reset).
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed)
    if (!Number.isFinite(num) || num < 0) return { value: NaN, error: `Enter a number between 0 and ${max}.` }
    if (num > max) return { value: NaN, error: `Must be ${max} ${unit} or less.` }
    if (num === 0) {
      const imminent = unit === "hours" ? 0.01 : 0.001
      return { value: imminent, error: "", hint: `Imminent reset (recorded as ${imminent}${unit === "hours" ? "h" : "d"})` }
    }
    return { value: num, error: "" }
  }

  // Allow forgiving duration tokens like "2h 30m", "1d 6h", "45m".
  const regex = /(\d+(?:\.\d+)?)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs)/g
  let matchedChars = 0
  let totalHours = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(trimmed)) !== null) {
    matchedChars += match[0].length
    const n = Number(match[1])
    const u = match[2]
    if (u.startsWith("d")) totalHours += n * 24
    else if (u.startsWith("h")) totalHours += n
    else if (u.startsWith("m")) totalHours += n / 60
    else if (u.startsWith("s")) totalHours += n / 3600
  }
  const leftover = trimmed.replace(regex, "").replace(/\s+/g, "")
  if (matchedChars === 0 || leftover.length > 0) {
    return {
      value: NaN,
      error: unit === "hours" ? "Enter hours (0–5) or a duration like 2h 30m." : "Enter days (0–7) or a duration like 3d 12h.",
    }
  }
  const rawValue = unit === "hours" ? totalHours : totalHours / 24
  if (rawValue > max) return { value: NaN, error: `Must be ${max} ${unit} or less.` }
  if (rawValue === 0) {
    const imminent = unit === "hours" ? 0.01 : 0.001
    return { value: imminent, error: "", hint: `Imminent reset (recorded as ${imminent}${unit === "hours" ? "h" : "d"})` }
  }
  const rounded = Math.round(rawValue * 1000) / 1000
  return { value: rounded, error: "", hint: `≈ ${rounded} ${unit}` }
}

function parsePercentInput(raw: string): { value: number; error: string } {
  const trimmed = raw.trim().replace(/%$/, "").trim()
  if (!trimmed) return { value: NaN, error: "Enter a percentage (0–100)." }
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return { value: NaN, error: "Enter a valid number between 0 and 100." }
  if (num < 0 || num > 100) return { value: NaN, error: "Must be between 0% and 100%." }
  return { value: num, error: "" }
}

function Spinner({ lg }: { lg?: boolean }) {
  return <span className={lg ? "btn-spinner lg" : "btn-spinner"} aria-hidden="true" />
}

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState<"idle" | "ok" | "fail">("idle")
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  async function onCopy() {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const el = document.createElement("textarea")
        el.value = text
        el.style.position = "fixed"
        el.style.opacity = "0"
        document.body.appendChild(el)
        el.select()
        document.execCommand("copy")
        document.body.removeChild(el)
      }
      setCopied("ok")
    } catch {
      setCopied("fail")
    }
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied("idle"), 2000)
  }

  return (
    <button
      type="button"
      className={"copy-btn " + (copied === "ok" ? "copied" : "")}
      onClick={onCopy}
      aria-label={copied === "ok" ? "Copied to clipboard" : label}
    >
      {copied === "ok" ? <Check size={12} /> : <Copy size={12} />}
      <span>{copied === "ok" ? "Copied" : copied === "fail" ? "Failed" : label}</span>
    </button>
  )
}

function CodeBlock({ code }: { code: string }) {
  return (
    <div className="code-snippet">
      <CopyButton text={code} />
      <pre>{code}</pre>
    </div>
  )
}

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error?: Error }> {
  state: { error?: Error } = {}

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="error-boundary-wrap">
          <div className="error-panel" role="alert">
            <h2>Dashboard encountered an unexpected error</h2>
            <p>{formatError(this.state.error, "render the dashboard")}</p>
            <button type="button" className="btn btn-primary" onClick={() => location.reload()}>
              Reload dashboard
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

function Icon({ p }: { p: Provider }) {
  return <img width="22" height="22" className={official(p) ? "" : "mono"} src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(brands[p])}`} alt="" />
}

function EndpointIcon({ endpoint }: { endpoint: Connection }) {
  const [failed, setFailed] = useState(false)
  let src = endpoint.favicon
  if (!src && endpoint.provider === "acp") {
    return <Icon p="acp" />
  }
  if (!src) {
    try {
      src = new URL("/favicon.ico", endpoint.url).href
    } catch {
      return <Icon p={endpoint.provider} />
    }
  }
  return failed ? <Icon p={endpoint.provider} /> : (
    <img className="endpoint-icon" width={22} height={22} src={src} alt=""
      referrerPolicy="no-referrer" loading="lazy" onError={() => setFailed(true)} />
  )
}

const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
const when = (t: number) =>
  new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })

function QuotaMeter({ period, left, reset }: { period: string; left?: number; reset?: number }) {
  const label = period === "5h" ? "5-hour" : period === "weekly" ? "Weekly" : period
  const target = left == null || reset == null ? undefined : evenPaceLeft(period, reset, Date.now())
  return (
    <div className="quota-meter">
      <div className="quota-label">
        <b>{label}</b>
        <strong>{left == null ? "Unavailable" : left + "% left"}</strong>
        {reset != null && Number.isFinite(reset) && <span>Resets {when(reset)}</span>}
      </div>
      {left != null && <div className="quota-bar"
        title={target == null ? undefined : `At an even pace, ${Math.round(target)}% would be left now.`}>
        <div className="meter-track" aria-hidden="true">
          <div className="meter-fill" style={{ width: Math.min(100, Math.max(0, left)) + "%" }} />
          {target != null && <div className="pace-marker" style={{ left: target + "%" }} />}
        </div>
        {target != null && <span>Even pace · {Math.round(target)}% left</span>}
      </div>}
    </div>
  )
}

function QuotaChart({ account }: { account: Connection }) {
  const [zoom, setZoom] = useState(6)
  const [hover, setHover] = useState<{ x: number; y: number; width: number; height: number }>()
  const last = account.readings.at(-1)
  if (!last) return null

  const now = Date.now()
  const { observed, forecast, sparseWeekly, weeklyScale, cachePercent } = combinedTimeline(account.readings, now)
  const pace = paceTimeline(last, now, weeklyScale)
  const latest = observed.at(-1)
  if (!latest) return null

  const fullStart = Math.min(observed[0].time, last.time - 60000)
  const fullEnd = forecast.at(-1)?.time ?? (pace.length ? Math.min(last.short_reset, last.week_reset) : last.time)
  const start = zoom === 0 ? fullStart : Math.max(fullStart, last.time - zoom * hour / 4)
  const end = zoom === 0 ? fullEnd : Math.min(fullEnd, start + zoom * hour)
  const span = Math.max(1, end - start)
  const x = (t: number) => 100 * (t - start) / span
  const empty = forecast.find(point => point.left === 0)
  const stale = now >= Math.min(last.short_reset, last.week_reset)
  const path = (points: typeof observed) =>
    points.map(({ time, left }, i) => (i ? "L" : "M") + x(time) + " " + (100 - left)).join(" ")
  const hit = hover && hover.width > 0 && nearestQuotaLine([
    { label: "Used", points: observed },
    { label: "Projected", points: forecast },
    { label: "Even pace", points: pace },
  ], start, start + span, hover.width, hover.height, hover.x, hover.y)
  const hoverTime = hover === undefined || hover.width <= 0 ? undefined : start + span * hover.x / hover.width
  const points = hoverTime !== undefined && hoverTime > latest.time ? forecast : observed
  const balance = hoverTime === undefined ? undefined : quotaAt(points, hoverTime)
  const target = hoverTime === undefined ? undefined : quotaAt(pace, hoverTime)

  return (
    <>
      <div className="quota-windows">
        <QuotaMeter period="5h" left={last.short} reset={last.short_reset} />
        <QuotaMeter period="weekly" left={last.week} reset={last.week_reset} />
      </div>
      <div className="limit-heading"><h3>Available five-hour quota</h3></div>
      <div className="balance">
        <strong>{Math.floor(latest.left)}%</strong> left
        <span className="forecast-note">
          {stale ? "Awaiting new reading"
            : latest.left === 0 ? "Limit reached"
            : !forecast.length ? "Waiting for a change in quota"
            : empty ? "If usage continues, first limit around " + when(empty.time)
            : "If usage continues, quota lasts until weekly reset"}
        </span>
      </div>
      <div className="quota-zoom" role="group" aria-label="Quota chart zoom">
        {[1, 6, 24, 0].map(hours => (
          <button key={hours} type="button" className="pill" aria-pressed={zoom === hours}
            onClick={() => { setZoom(hours); setHover(undefined) }}>
            {hours ? `${hours}h` : "Full"}
          </button>
        ))}
      </div>
      <div
        className="plot"
        onPointerLeave={() => setHover(undefined)}
        onPointerMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          setHover({ x: e.clientX - r.left, y: e.clientY - r.top, width: r.width, height: e.currentTarget.clientHeight })
        }}
      >
        {[100, 50, 0].map((v) => (
          <span className="tick" style={{ top: 100 - v + "%" }} key={v}>
            {v}%
          </span>
        ))}
        <svg className="quota-series" viewBox="0 0 100 100" preserveAspectRatio="none">
          <path className="pace-line" d={path(pace)} strokeDasharray="2 4" />
          <path d={path(observed)} />
          <path d={path(forecast)} strokeDasharray="5 4" />
        </svg>
        <div className="marker" style={{ left: x(last.time) + "%" }}>{forecast.length ? "Latest" : ""}</div>
        <div className="reading-dot" style={{ left: x(last.time) + "%", top: 100 - latest.left + "%" }} />
        {hit ? (
          <div className="chart-tooltip visible" style={{
            left: x(hit.time) + "%", transform: x(hit.time) > 50 ? "translateX(-100%)" : undefined,
            top: hit.left > 50 ? "auto" : 3, bottom: hit.left > 50 ? 3 : "auto",
          }}>
            <strong>{hit.label}</strong> · {hit.left.toFixed(1)}% left
            <div>{when(hit.time)}</div>
          </div>
        ) : hoverTime !== undefined && (balance !== undefined || target !== undefined) && (
          <div className="chart-tooltip visible" style={{ left: Math.min(60, x(hoverTime)) + "%" }}>
            {when(hoverTime)}
            {balance !== undefined && <div>{points === forecast ? "Projected" : "Used"} · {balance.toFixed(1)}% left</div>}
            {target !== undefined && <div>Even pace · {target.toFixed(1)}% left</div>}
          </div>
        )}
      </div>
      <div className="axis quota-axis">
        {[0, 1, 2, 3].map(step => (
          <span key={step}>{(span >= 24 * hour ? when : time)(start + span * step / 3)}</span>
        ))}
      </div>
      {cachePercent !== undefined && <p className="quota-uncertainty">Recent usage · {cachePercent}% of input tokens served from cache</p>}
      {weeklyScale === undefined
        ? <p className="quota-uncertainty">Weekly conversion needs changes in both balances.</p>
        : sparseWeekly && <p className="quota-uncertainty">Weekly conversion is based on only a few quota changes.</p>}
    </>
  )
}

function BucketGraph({ bucket }: { bucket: Bucket }) {
  const samples = bucket.history
  const last = samples.at(-1)
  if (!last) return null
  const reset = Date.parse(bucket.reset_time ?? "")
  const start = Math.min(samples[0][0], last[0] - hour)
  const target = evenPaceLeft(bucket.window, reset, last[0])
  const end = target == null ? last[0] : reset
  const span = Math.max(1, end - start)
  const x = (t: number) => 100 * (t - start) / span
  const line = samples.map(([t, value], i) => (i ? "L" : "M") + x(t) + " " + (100 - value * 100)).join(" ")
  const forecast = bucketForecast(samples, bucket.window, reset)
  const forecastLine = forecast.map(({ time, left }, i) => (i ? "L" : "M") + x(time) + " " + (100 - left)).join(" ")
  const duration = bucket.window === "5h" ? 5 * hour : 168 * hour
  return <>
    <div className="plot bucket-plot" role="img" aria-label={bucket.window + " quota history, " + Math.round(last[1] * 100) + "% left"}>
      {[100, 50, 0].map(v => <span className="tick" key={v} style={{ top: 100 - v + "%" }}>{v}%</span>)}
      <svg className="quota-series" viewBox="0 0 100 100" preserveAspectRatio="none">
        {target != null && <path className="pace-line" d={`M${x(reset - duration)} 0 L100 100`} strokeDasharray="2 4"><title>Even pace</title></path>}
        <path d={line}><title>Used</title></path>
        {forecastLine && <path d={forecastLine} strokeDasharray="5 4"><title>Projected</title></path>}
      </svg>
      <div className="reading-dot" title={when(last[0])} style={{ left: x(last[0]) + "%", top: 100 - last[1] * 100 + "%" }} />
    </div>
    <div className="axis quota-axis"><span>{when(start)}</span><span>{when(start + span)}</span></div>
  </>
}

type Model = { id: string; display_name?: string; owned_by?: string }
function orderEndpoints(endpoints: Connection[], apiOrder?: string[]): Connection[] {
  if (!apiOrder || !apiOrder.length) return endpoints
  const byId = new Map(endpoints.map(c => [c.id, c]))
  const seen = new Set<string>()
  const result: Connection[] = []
  for (const id of apiOrder) {
    const match = byId.get(id)
    if (match && !seen.has(id)) {
      result.push(match)
      seen.add(id)
    }
  }
  for (const c of endpoints) {
    if (!seen.has(c.id)) result.push(c)
  }
  return result
}

function formatLatency(ms: number): string {
  return ms < 1 ? "<1 ms" : `${Math.round(ms)} ms`
}

function formatSuccessRate(metric: ApiMetric): number | null {
  if (metric.successRate != null && Number.isFinite(metric.successRate)) {
    const pct = metric.successRate <= 1 ? metric.successRate * 100 : metric.successRate
    return Math.max(0, Math.min(100, Math.round(pct)))
  }
  const total = metric.successes + metric.failures
  if (total <= 0) return null
  return Math.round((metric.successes / total) * 100)
}

function hasAnyMetrics(endpoints: Connection[], apiMetrics?: Record<string, ApiMetric>): boolean {
  if (!apiMetrics) return false
  return endpoints.some(c => {
    const m = apiMetrics[c.id]
    return !!m && (m.successes > 0 || m.failures > 0)
  })
}

function modelKey(id: string) {
  return id.trim().toLowerCase().replace(/[._]/g, "-")
}

const modelCache = new Map<string, { models: Model[]; truncated: boolean }>()

const pages = { Quotas: Gauge, Providers: Server, APIs: Cable, Logs, Settings }
type Page = keyof typeof pages | Provider
const categories = ["Routing", "Limits", "Logs", "Testing", "T3 Code", "Login", "Proxy"] as const
type Category = (typeof categories)[number]
type Route = { page: Page; category?: Category }

const validPages: Page[] = [...Object.keys(pages) as Page[], ...cliProviders]

function routeHash(page: Page, category?: Category): string {
  if (page === "Settings") {
    return category ? "#/settings/" + encodeURIComponent(category) : "#/settings"
  }
  return "#/" + encodeURIComponent(page.toLowerCase())
}

function parseRoute(hash: string): Route | null {
  if (!hash.startsWith("#/")) return null
  try {
    const raw = hash.slice(2)
    const slash = raw.indexOf("/")
    const pagePart = decodeURIComponent(slash >= 0 ? raw.slice(0, slash) : raw)
    const match = validPages.find(p => p.toLowerCase() === pagePart.toLowerCase())
    if (!match) return null
    if (match === "Settings") {
      const catPart = decodeURIComponent(slash >= 0 ? raw.slice(slash + 1) : "").toLowerCase()
      const category = categories.find(c => c.toLowerCase() === catPart)
      return category ? { page: match, category } : { page: match }
    }
    return { page: match }
  } catch {
    return null
  }
}
type Dialog = { action: "reading" | "add" | "delete" | "update" | "rename"; provider: Provider; id?: string }
type ModalPayload = Dialog & {
  balance?: number | null
  reset_balance?: boolean
  label?: string
  url?: string
  acp_args?: string[]
  acp_env?: Record<string, string>
  favicon?: string
  api_key?: string
  remove_key?: boolean
  proxy?: string
  short?: number
  hours?: number
  week?: number
  days?: number
}

function App() {
  const [page, setPage] = useState<Page>(() => {
    const routed = parseRoute(location.hash)?.page
    const saved = readStorage("session", "viberouter.page")
    return routed ?? validPages.find(p => p === saved) ?? "Quotas"
  })
  const [theme, setTheme] = useState(() => {
    const saved = readStorage("local", "theme")
    if (saved === "dark" || saved === "light") return saved
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light"
  })
  const [collapsed, collapse] = useState(false)
  const [mobile, drawer] = useState(false)
  const [data, setData] = useState<Snapshot>()
  const [initialError, setInitialError] = useState("")
  const [pollError, setPollError] = useState("")
  const [dialogError, setDialogError] = useState("")
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [rowNotices, setRowNotices] = useState<Record<string, string>>({})
  const [loadElapsed, setLoadElapsed] = useState(0)
  const [updated, stamp] = useState(0)
  const [filter, filterBy] = useState("all")
  const [dialog, modal] = useState<Dialog>()
  const [catalog, setCatalog] = useState<string>()
  const [setup, setSetup] = useState<"codex" | "claude">()
  const [setupStatus, setSetupStatus] = useState<{ text: string; ok: boolean }>()
  const [pending, setPending] = useState<Record<string, string>>({})
  const [viewed, view] = useState<Record<string, string>>({})
  const [locked, setLocked] = useState<boolean>()
  const [category, setCategory] = useState<Category>(() => {
    const routed = parseRoute(location.hash)?.category
    const saved = readStorage("session", "viberouter.category")
    return routed ?? categories.find(x => x === saved) ?? "Routing"
  })
  const stateTag = useRef("")
  const noticeTimers = useRef<Record<string, number>>({})
  const hasDataRef = useRef(false)
  hasDataRef.current = !!data

  function setScopedPending(key: string, label?: string) {
    setPending(prev => {
      if (!label) {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      }
      return { ...prev, [key]: label }
    })
  }

  function showRowNotice(key: string, text: string, ms = 3500) {
    setRowNotices(prev => ({ ...prev, [key]: text }))
    window.clearTimeout(noticeTimers.current[key])
    noticeTimers.current[key] = window.setTimeout(() => {
      setRowNotices(prev => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    }, ms)
  }

  function clearRowError(key: string) {
    setRowErrors(prev => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  function closeModal() {
    if (pending.modal) return
    setDialogError("")
    modal(undefined)
  }

  async function request(url: string, body?: object, tag?: string, action?: string) {
    const response = await fetch(url, {
      headers: {
        "X-VibeRouter": "dashboard",
        "Content-Type": "application/json",
        ...(tag ? { "If-None-Match": tag } : {}),
      },
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    })
    if (response.status === 401) {
      const payload = await parseJson(response)
      setLocked(payload?.passkey === true)
      setData(undefined)
      stateTag.current = ""
      throw Error("Sign in required")
    }
    if (!response.ok && response.status !== 304) {
      throw Error(await readErrorBody(response, action))
    }
    return response
  }

  async function refresh(manual = false) {
    if (manual) setScopedPending("manual-refresh", "Refreshing…")
    try {
      const result = await request("/api/state", undefined, stateTag.current, "load dashboard state")
      if (result.status !== 304) {
        const snapshot = await parseJson(result)
        if (!snapshot) throw Error("VibeRouter returned an empty response. Try again.")
        setData(snapshot)
        setLocked(undefined)
        stateTag.current = result.headers.get("etag") ?? ""
      }
      stamp(Date.now())
      setInitialError("")
      setPollError("")
    } catch (e) {
      const msg = formatError(e, "refresh status")
      if (!hasDataRef.current) setInitialError(msg)
      else setPollError(msg)
    } finally {
      if (manual) setScopedPending("manual-refresh")
    }
  }

  async function applySetup(client: "codex" | "claude", apiOnly: boolean) {
    const key = "setup:" + client
    setScopedPending(key, "Applying…")
    setSetupStatus(undefined)
    try {
      const result = await request("/api/client-setup", {
        client, base_url: location.origin, [`${client}_api_only`]: apiOnly,
      }, undefined, `configure ${names[client]}`)
      const payload = await parseJson(result)
      const path = payload?.path ?? "config file"
      const backup = payload?.backup
      setSetupStatus({ text: `Saved ${path}. Restart the client.${backup ? ` Backup saved to ${backup}.` : ""}`, ok: true })
    } catch (e) {
      setSetupStatus({ text: formatError(e, `configure ${names[client]}`), ok: false })
    } finally {
      setScopedPending(key)
    }
  }

  async function selectConnection(id: string, feedbackKey: string) {
    if (!data) return
    const target = data.connections.find(c => c.id === id)
    if (!target || target.active) return
    const prevConnections = data.connections
    clearRowError(feedbackKey)
    setScopedPending(feedbackKey, "Saving…")
    // Optimistically reflect active state.
    setData(cur => cur && {
      ...cur,
      connections: cur.connections.map(c =>
        c.provider === target.provider ? { ...c, active: c.id === id } : c
      ),
    })
    try {
      await request("/api/edit", { action: "select", id }, undefined, "update preferred account")
      showRowNotice(feedbackKey, official(target.provider) ? "Preferred" : "Active")
      await refresh()
    } catch (e) {
      setData(cur => cur && { ...cur, connections: prevConnections })
      setRowErrors(prev => ({ ...prev, [feedbackKey]: formatError(e, "change active selection") }))
    } finally {
      setScopedPending(feedbackKey)
    }
  }

  async function startLogin(provider: Provider, id?: string) {
    const key = id ? "login:" + id : "login:" + provider
    clearRowError(key)
    clearRowError("provider:" + provider)
    setScopedPending(key, "Opening browser…")
    try {
      await request("/api/edit", { action: "login", provider, id }, undefined, `start ${names[provider]} sign-in`)
      showRowNotice("provider:" + provider, "Check your browser to finish signing in", 6000)
      if (id) showRowNotice("card:" + id, "Check your browser to finish signing in", 6000)
      await refresh()
    } catch (e) {
      const msg = formatError(e, `start ${names[provider]} sign-in`)
      setRowErrors(prev => ({ ...prev, ["provider:" + provider]: msg, ...(id ? { ["card:" + id]: msg } : {}) }))
    } finally {
      setScopedPending(key)
    }
  }

  async function toggleFavorite(c: Connection) {
    if (!data) return
    const key = "fav:" + c.id
    if (pending[key]) return
    const nextFav = !c.favorite
    const prevConnections = data.connections
    clearRowError("card:" + c.id)
    clearRowError("page:APIs")
    setScopedPending(key, "Saving…")
    setData(cur => cur && {
      ...cur,
      connections: cur.connections.map(item =>
        item.id === c.id ? { ...item, favorite: nextFav } : item,
      ),
    })
    try {
      await request("/api/edit", { action: "favorite", id: c.id, favorite: nextFav }, undefined, "update favorite")
      showRowNotice("card:" + c.id, nextFav ? "Favorited" : "Unfavorited", 2200)
      await refresh()
    } catch (e) {
      setData(cur => cur && { ...cur, connections: prevConnections })
      const msg = formatError(e, "update favorite")
      setRowErrors(prev => ({ ...prev, ["card:" + c.id]: msg, "page:APIs": msg }))
    } finally {
      setScopedPending(key)
    }
  }

  async function setAutoRank(enabled: boolean, rethrow = false) {
    if (!data) return
    const key = "auto-rank"
    if (pending[key] || (data.autoRank !== false) === enabled) return
    const prevAutoRank = data.autoRank
    clearRowError("page:APIs")
    setScopedPending(key, "Saving…")
    setData(cur => cur && { ...cur, autoRank: enabled })
    try {
      await request("/api/edit", { action: "auto-rank", auto_rank: enabled }, undefined, "update API ranking mode")
      await refresh()
    } catch (e) {
      setData(cur => cur && { ...cur, autoRank: prevAutoRank })
      const msg = formatError(e, "update API ranking mode")
      if (rethrow) throw e
      setRowErrors(prev => ({ ...prev, "page:APIs": msg }))
    } finally {
      setScopedPending(key)
    }
  }

  async function reorderEndpoint(id: string, delta: -1 | 1) {
    if (!data) return
    const key = "reorder"
    if (pending[key]) return
    const currentOrdered = orderEndpoints(
      data.connections.filter(c => !official(c.provider)),
      data.apiOrder,
    )
    const idx = currentOrdered.findIndex(c => c.id === id)
    const targetIdx = idx + delta
    if (idx < 0 || targetIdx < 0 || targetIdx >= currentOrdered.length) return
    if (!!currentOrdered[idx].favorite !== !!currentOrdered[targetIdx].favorite) return
    const nextOrdered = [...currentOrdered]
    ;[nextOrdered[idx], nextOrdered[targetIdx]] = [nextOrdered[targetIdx], nextOrdered[idx]]
    const ids = nextOrdered.map(c => c.id)
    const prevOrder = data.apiOrder
    clearRowError("page:APIs")
    setScopedPending(key, "Saving…")
    setData(cur => cur && { ...cur, apiOrder: ids })
    try {
      await request("/api/edit", { action: "reorder", ids }, undefined, "reorder API endpoints")
      await refresh()
    } catch (e) {
      setData(cur => cur && { ...cur, apiOrder: prevOrder })
      setRowErrors(prev => ({ ...prev, "page:APIs": formatError(e, "reorder API endpoints") }))
    } finally {
      setScopedPending(key)
    }
  }

  async function resetMetrics(id?: string, rethrow = false) {
    if (!data) return
    const key = id ? "reset-metrics:" + id : "reset-metrics"
    if (pending[key]) return
    clearRowError("page:APIs")
    setScopedPending(key, "Resetting…")
    try {
      await request("/api/edit", id ? { action: "reset-metrics", id } : { action: "reset-metrics" }, undefined, "reset API speed stats")
      await refresh()
      if (!rethrow) showRowNotice(id ? "card:" + id : "page:APIs", "Stats reset")
    } catch (e) {
      if (rethrow) throw e
      setRowErrors(prev => ({ ...prev, "page:APIs": formatError(e, "reset API speed stats") }))
    } finally {
      setScopedPending(key)
    }
  }

  async function saveLogSettings(next: LogSettings) {
    if (!data) return
    const prev = data.logSettings
    setData(cur => cur && { ...cur, logSettings: next })
    try {
      await request("/api/edit", { action: "log-settings", log_settings: next }, undefined, "save log settings")
      await refresh()
    } catch (e) {
      setData(cur => cur && { ...cur, logSettings: prev })
      throw e
    }
  }

  async function saveModelTestSettings(next: ModelTestSettings) {
    if (!data) return
    const prev = data.modelTestSettings
    setData(cur => cur && { ...cur, modelTestSettings: next })
    try {
      await request("/api/edit", { action: "model-test-settings", model_test_settings: next }, undefined, "save model testing settings")
      await refresh()
    } catch (e) {
      setData(cur => cur && { ...cur, modelTestSettings: prev })
      throw e
    }
  }

  async function clearLogs(rethrow = false) {
    if (!data) return
    const key = "clear-logs"
    if (pending[key]) return
    const prevLogs = data.logs
    clearRowError("page:Logs")
    setScopedPending(key, "Clearing…")
    setData(cur => cur && { ...cur, logs: [] })
    try {
      await request("/api/edit", { action: "clear-logs" }, undefined, "clear request logs")
      await refresh()
      if (!rethrow) showRowNotice("page:Logs", "Logs cleared", 2500)
    } catch (e) {
      setData(cur => cur && { ...cur, logs: prevLogs })
      if (rethrow) throw e
      setRowErrors(prev => ({ ...prev, "page:Logs": formatError(e, "clear request logs") }))
    } finally {
      setScopedPending(key)
    }
  }

  function openLogSettings() {
    go("Settings", "Logs")
  }

  async function submitModal(body: ModalPayload) {
    const verb = body.action === "delete" ? "Removing…" : "Saving…"
    setDialogError("")
    setScopedPending("modal", verb)
    try {
      await request("/api/edit", body, undefined, body.action === "delete" ? "remove connection" : "save changes")
      if (body.id && (body.action === "update" || body.action === "delete")) {
        modelCache.delete(body.id)
        if (catalog === body.id) setCatalog(undefined)
      }
      const successMsg =
        body.action === "delete" ? "Removed"
        : body.action === "reading" ? "Limits recorded"
        : body.action === "rename" ? "Profile renamed"
        : body.action === "update"
          ? (body.remove_key ? "API key removed" : body.api_key ? "API key updated" : body.provider === "acp" ? "ACP agent updated" : "Endpoint updated")
        : body.provider && official(body.provider) ? "Profile added" : body.provider === "acp" ? "ACP agent added" : "Endpoint added"
      const targetKey = body.action === "delete" || body.action === "add"
        ? "page:" + page
        : body.id ? "card:" + body.id : "page:" + page
      modal(undefined)
      view({})
      await refresh()
      showRowNotice(targetKey, successMsg)
      if (body.id && (body.action === "update" || body.action === "reading" || body.action === "rename")) {
        showRowNotice("page:" + page, successMsg)
      }
    } catch (e) {
      setDialogError(formatError(e, body.action === "delete" ? "remove connection" : "save changes"))
    } finally {
      setScopedPending("modal")
    }
  }

  useEffect(() => {
    const poll = () => {
      if (!document.hidden) refresh()
    }
    refresh()
    const id = setInterval(poll, 15000)
    document.addEventListener("visibilitychange", poll)
    return () => {
      clearInterval(id)
      document.removeEventListener("visibilitychange", poll)
    }
  }, [])

  useEffect(() => {
    if (data || initialError || locked !== undefined) return
    const start = Date.now()
    setLoadElapsed(0)
    const id = window.setInterval(() => setLoadElapsed(Math.floor((Date.now() - start) / 1000)), 1000)
    return () => window.clearInterval(id)
  }, [data, initialError, locked])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    writeStorage("local", "theme", theme)
  }, [theme])

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (dialog && !pending.modal) {
          setDialogError("")
          modal(undefined)
        }
        drawer(false)
        if (setup && !pending["setup:" + setup]) setSetup(undefined)
      }
    }
    window.addEventListener("keydown", esc)
    return () => window.removeEventListener("keydown", esc)
  }, [dialog, setup, pending])

  useEffect(() => () => {
    Object.values(noticeTimers.current).forEach(window.clearTimeout)
  }, [])

  useEffect(() => {
    const sync = () => {
      const route = parseRoute(location.hash)
      if (!route) return
      writeStorage("session", "viberouter.page", route.page)
      setPage(route.page)
      if (route.category) {
        writeStorage("session", "viberouter.category", route.category)
        setCategory(route.category)
      }
      filterBy("all")
      drawer(false)
      setRowErrors({})
      setRowNotices({})
      document.documentElement.scrollTop = 0
    }
    if (!parseRoute(location.hash)) {
      history.replaceState(null, "", routeHash(page, category))
    }
    window.addEventListener("popstate", sync)
    window.addEventListener("hashchange", sync)
    return () => {
      window.removeEventListener("popstate", sync)
      window.removeEventListener("hashchange", sync)
    }
  }, [])

  function go(next: Page, nextCategory?: Category) {
    const routeCategory = next === "Settings" ? (nextCategory ?? category) : undefined
    const hash = routeHash(next, routeCategory)
    if (location.hash !== hash) history.pushState(null, "", hash)
    writeStorage("session", "viberouter.page", next)
    setPage(next)
    if (next === "Settings") {
      if (routeCategory) {
        writeStorage("session", "viberouter.category", routeCategory)
        setCategory(routeCategory)
      }
    }
    filterBy("all")
    drawer(false)
    setRowErrors({})
    setRowNotices({})
    document.documentElement.scrollTop = 0
  }

  function selectCategory(tab: Category) {
    const hash = routeHash("Settings", tab)
    if (location.hash !== hash) history.pushState(null, "", hash)
    setCategory(tab)
    writeStorage("session", "viberouter.category", tab)
  }

  const list = data?.connections || []
  const endpoints = list.filter((c) => !official(c.provider))
  const orderedEndpoints = orderEndpoints(endpoints, data?.apiOrder)
  const autoRankEnabled = data?.autoRank !== false
  const logSettings = mergeLogSettings(data?.logSettings)
  const modelTestSettings = mergeModelTestSettings(data?.modelTestSettings)
  const metricsRecorded = hasAnyMetrics(endpoints, data?.apiMetrics)
  const cliConnections = list.filter((c) => official(c.provider))
  const detail = cliProviders.find(p => p === page)
  const groupsFor = (id: string) => (data?.accountGroups?.[id] ?? []).map(group => ({
    ...group, buckets: group.buckets.filter(bucket => !bucket.disabled && bucket.remaining_fraction != null),
  })).filter(group => group.buckets.length)

  const hasCachedReadings = (c: Connection) => {
    const status = data?.codex[c.id]
    return c.readings.length > 0 && (status === "Limits unavailable" || status === "Codex unavailable")
  }
  const quotaProfiles = list.filter(c => (
    ((c.provider === "agy" || c.provider === "acp") && groupsFor(c.id).length > 0) ||
    (official(c.provider) && (
      hasQuota(c.provider, c.readings, data?.codex[c.id], updated) ||
      hasCachedReadings(c)
    ))
  ))
  const profilesFor = (p: Provider) => quotaProfiles.filter(c => c.provider === p)
  const quotaProviders = [...cliProviders, "acp" as const].filter(p => profilesFor(p).length)
  const sidebarAccounts = cliProviders.map(provider => {
    const count = list.filter(c => {
      if (c.provider !== provider) return false
      const status = data?.codex[c.id]
      return status === "Signed in" || status === "Monitoring" || status === "Checking limits" ||
        status === "API key · no plan limits" || quotaProfiles.includes(c)
    }).length
    return { provider, count }
  }).filter(account => account.count > 0)
  const quotaFilter = quotaProviders.some(p => p === filter) ? filter : "all"
  const signingIn = Object.values(data?.codex ?? {}).includes("Signing in")
  const profileCount = detail ? list.filter(c => c.provider === detail).length : page === "Providers" ? cliConnections.length : quotaProfiles.length
  const current = list.find((c) => c.id === dialog?.id)
  const connections = (p: Provider) => list.filter((c) => c.provider === p)
  const installed = (p: Provider) => data?.installed.includes(p)

  function openDialog(next: Dialog) {
    setDialogError("")
    modal(next)
  }

  function add(p: Provider) {
    openDialog({ action: "add", provider: p })
  }

  const logo = (
    <div className="brand-mark">
      <b className="logo" aria-hidden="true">V</b>
      <span className="brand-name">VibeRouter</span>
    </div>
  )

  if (locked !== undefined) return <Login passkey={locked} />

  const pageNotice = rowNotices["page:" + page]
  const providerNotice = detail ? rowNotices["provider:" + detail] : undefined
  const providerError = detail ? rowErrors["provider:" + detail] : undefined
  const detailLoginPending = detail ? pending["login:" + (connections(detail).find(c => c.active)?.id ?? detail)] || pending["login:" + detail] : undefined
  const detailLoginDisabledReason = detail
    ? (detailLoginPending ? "Sign-in is already starting"
      : signingIn ? "Finish the sign-in currently open in your browser"
      : !installed(detail) ? `${names[detail]} CLI is not installed on this machine`
      : undefined)
    : undefined

  return (
    <>
      <div className="mobile-bar">
        <button
          type="button"
          className="menu-btn"
          aria-label="Open navigation menu"
          onClick={() => {
            collapse(false)
            drawer(true)
          }}
        >
          <Menu size={16} />
        </button>
        {logo}
      </div>
      {mobile && <div className="drawer-backdrop open" onClick={() => drawer(false)} />}
      <div className={"shell " + (collapsed ? "collapsed" : "")}>
        <aside className={"sidebar " + (mobile ? "mobile-open" : "")}>
          <div className="brand-row">
            {logo}
            <button
              type="button"
              className="collapse-btn"
              aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              onClick={() => collapse(!collapsed)}
            >
              {collapsed ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
            </button>
          </div>
          <div className="nav-section-title">Workspace</div>
          <nav className="nav-list" aria-label="Primary navigation">
            {(Object.keys(pages) as (keyof typeof pages)[]).map((k) => {
              const I = pages[k]
              const active = k === page
              return (
                <button
                  key={k}
                  type="button"
                  title={k}
                  aria-current={active ? "page" : undefined}
                  onClick={() => go(k)}
                  className={"nav-item " + (active ? "active" : "")}
                >
                  <I />
                  <span className="nav-label">{k}</span>
                  {k !== "Settings" && <span className="nav-count">
                    {k === "Logs" ? data?.logs.length ?? "—" : k === "Providers" ? cliProviders.length : k === "APIs" ? endpoints.length : quotaProfiles.length}
                  </span>}
                </button>
              )
            })}
          </nav>
          {sidebarAccounts.length > 0 && <>
            <div className="nav-section-title">Accounts</div>
            <nav className="nav-list" aria-label="Provider accounts">
              {sidebarAccounts.map(({ provider, count }) => {
                const active = detail === provider
                return (
                  <button
                    key={provider}
                    type="button"
                    title={names[provider]}
                    aria-current={active ? "page" : undefined}
                    onClick={() => go(provider)}
                    className={"nav-item " + (active ? "active" : "")}
                  >
                    <Icon p={provider} />
                    <span className="nav-label">{names[provider]}</span>
                    <span className="nav-count">{count}</span>
                  </button>
                )
              })}
            </nav>
          </>}
          <div className="sidebar-spacer" />
          <div className="sidebar-footer">
            <button
              type="button"
              className="theme-btn"
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            >
              {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
              <span className="theme-text">{theme === "dark" ? "Light" : "Dark"} theme</span>
            </button>
          </div>
        </aside>
        <main className="main">
          <header className="page-header">
            <div className="page-title-group">
              <h1 className="page-title">
                {detail ? names[detail] : page === "Quotas" ? "Provider quotas" : page === "Logs" ? "Request logs" : page === "APIs" ? "API endpoints" : page}
              </h1>
              <span className="page-meta">
                {page === "Settings" ? category : page === "Logs" ? "Compatible API requests" : page === "APIs" ? endpoints.length + " saved" : profileCount + (profileCount === 1 ? " profile" : " profiles")}
              </span>
              {pageNotice && <span className="status-ok-pill" role="status">{pageNotice}</span>}
            </div>
            {detail ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!!detailLoginDisabledReason}
                aria-busy={!!detailLoginPending || undefined}
                title={detailLoginDisabledReason}
                onClick={() => startLogin(detail, connections(detail).find(c => c.active)?.id)}
              >
                {detailLoginPending ? <><Spinner />{detailLoginPending}</> : (
                  <>
                    <Plus />
                    {connections(detail).some(c => data?.codex[c.id] === "Signing in") ? "Check browser" : "Sign in with " + names[detail]}
                  </>
                )}
              </button>
            ) : page !== "Logs" && page !== "Settings" && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => add(page === "APIs" ? "openai" : (page === "Quotas" && quotaFilter !== "all" && quotaFilter !== "acp" ? (quotaFilter as Provider) : "claude"))}
              >
                <Plus />
                {page === "APIs" ? "Add endpoint" : "Add profile"}
              </button>
            )}
          </header>

          {pollError && data && (
            <div className="alert-banner alert-error" role="alert">
              <span>{pollError}</span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!!pending["manual-refresh"]}
                aria-busy={!!pending["manual-refresh"] || undefined}
                title={pending["manual-refresh"] ? "Refreshing dashboard status" : undefined}
                onClick={() => refresh(true)}
              >
                {pending["manual-refresh"] ? <><Spinner />Refreshing…</> : "Retry now"}
              </button>
            </div>
          )}

          {!data ? (
            initialError ? (
              <div className="error-panel" role="alert">
                <h2>Could not connect to VibeRouter</h2>
                <p>{initialError}</p>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!!pending["manual-refresh"]}
                  aria-busy={!!pending["manual-refresh"] || undefined}
                  title={pending["manual-refresh"] ? "Retrying connection" : undefined}
                  onClick={() => refresh(true)}
                >
                  {pending["manual-refresh"] ? <><Spinner />Connecting…</> : "Retry now"}
                </button>
              </div>
            ) : (
              <>
                <div className="loading-status" role="status">
                  <span className="loading-status-text">
                    <Spinner />
                    {loadElapsed >= 10
                      ? "Connection is taking longer than expected."
                      : loadElapsed >= 5
                        ? "Still connecting to VibeRouter…"
                        : "Connecting to VibeRouter…"}
                  </span>
                  {loadElapsed >= 10 && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!!pending["manual-refresh"]}
                      aria-busy={!!pending["manual-refresh"] || undefined}
                      title={pending["manual-refresh"] ? "Retrying connection" : undefined}
                      onClick={() => refresh(true)}
                    >
                      {pending["manual-refresh"] ? <><Spinner />Retrying…</> : "Retry now"}
                    </button>
                  )}
                </div>
                <div className="skeleton-grid" aria-hidden="true">
                  {[0, 1].map(i => (
                    <div className="skeleton-card" key={i}>
                      <div className="skeleton-row">
                        <div className="skeleton-line lg" />
                        <div className="skeleton-line sm" />
                      </div>
                      <div className="skeleton-bar" />
                      <div className="skeleton-chart" />
                    </div>
                  ))}
                </div>
              </>
            )
          ) : page === "Settings" ? (
            <>
              <div className="filter-strip" role="group" aria-label="Settings sections">
                {categories.map(tab => (
                  <button
                    key={tab}
                    type="button"
                    className={"pill " + (category === tab ? "active" : "")}
                    aria-pressed={category === tab}
                    onClick={() => selectCategory(tab)}
                  >
                    {tab}
                  </button>
                ))}
              </div>
              {category === "Login" ? (
                <Login data={data} passkey={data.passkey} onUpdated={() => refresh()} />
              ) : category === "Limits" ? (
                <LimitsSettings
                  data={data}
                  accounts={cliConnections}
                  updated={updated}
                  save={async autoStartLimits => {
                    await request("/api/edit", { action: "auto-start-limits", auto_start_limits: autoStartLimits }, undefined, "save auto-start limits")
                    setData(cur => cur && { ...cur, autoStartLimits })
                    await refresh()
                  }}
                />
              ) : category === "Logs" ? (
                <LogSettingsPanel
                  settings={logSettings}
                  endpoints={orderedEndpoints}
                  logCount={data.logs.length}
                  save={saveLogSettings}
                  clearLogs={() => clearLogs(true)}
                  openAPIs={() => go("APIs")}
                />
              ) : category === "Testing" ? (
                <ModelTestSettingsPanel
                  settings={modelTestSettings}
                  save={saveModelTestSettings}
                />
              ) : category === "T3 Code" ? (
                <T3UsageSettings data={data} updated={updated} />
              ) : category === "Proxy" ? (
                <ProxySettings
                  data={data}
                  accounts={cliConnections}
                  endpoints={endpoints}
                  save={async body => {
                    await request("/api/edit", body, undefined, "save proxy settings")
                    modelCache.clear()
                    await refresh()
                  }}
                />
              ) : (
                <RoutingSettings
                  endpoints={orderedEndpoints}
                  saved={data.priorities}
                  rules={data.rules}
                  disabledModels={data.disabledModels}
                  autoRank={autoRankEnabled}
                  apiMetrics={data.apiMetrics}
                  onAutoRank={enabled => setAutoRank(enabled, true)}
                  onResetMetrics={() => resetMetrics(undefined, true)}
                  openAPIs={() => go("APIs")}
                  save={async priorities => {
                    await request("/api/edit", { action: "priorities", priorities }, undefined, "save source priority")
                    setData(cur => cur && { ...cur, priorities })
                    await refresh()
                  }}
                />
              )}
            </>
          ) : page === "Quotas" && !quotaProfiles.length ? (
            <div className="empty">
              <div className="empty-copy">
                <strong>{cliConnections.length ? "No quota readings yet" : "No provider accounts connected"}</strong>
                <span>
                  {cliConnections.length
                    ? "Quotas tracks 5-hour and weekly usage limits across your CLI accounts. Sign in, launch a session through VibeRouter, or record limits manually."
                    : "Quotas tracks 5-hour and weekly usage limits, pace markers, and depletion forecasts for Claude Code, Codex, and Antigravity."}
                </span>
              </div>
              <div className="empty-actions">
                {cliConnections.length ? (
                  <>
                    <button type="button" className="btn btn-primary" onClick={() => go("Providers")}>Manage providers</button>
                    {cliConnections.some(c => c.provider !== "codex") && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          const target = cliConnections.find(c => c.provider !== "codex")!
                          openDialog({ action: "reading", provider: target.provider, id: target.id })
                        }}
                      >
                        Record limits
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <button type="button" className="btn btn-primary" onClick={() => add("claude")}>Add profile</button>
                    <button type="button" className="btn" onClick={() => go("Providers")}>Manage providers</button>
                  </>
                )}
              </div>
            </div>
          ) : page === "Quotas" || detail ? (
            <>
              {detail ? (
                <div className="account-toolbar">
                  <button type="button" className="expand-trigger" onClick={() => go("Providers")}>
                    <ChevronLeft size={14} /> All providers
                  </button>
                  <button type="button" className="btn" onClick={() => add(detail)}>
                    <Plus size={14} /> Add profile
                  </button>
                </div>
              ) : (
                <div className="filter-strip" role="group" aria-label="Filter quotas by provider">
                  {["all" as const, ...quotaProviders].map((p: Provider | "all") => (
                    <button
                      key={p}
                      type="button"
                      className={"pill " + (quotaFilter === p ? "active" : "")}
                      aria-pressed={quotaFilter === p}
                      onClick={() => filterBy(p)}
                    >
                      {p === "all" ? "All" : (
                        <>
                          <Icon p={p} />
                          {names[p]}
                        </>
                      )}
                      <span className="pill-count">{p === "all" ? profileCount : profilesFor(p).length}</span>
                    </button>
                  ))}
                </div>
              )}

              {providerNotice && <div className="status-ok-pill inline-feedback" role="status">{providerNotice}</div>}
              {providerError && <div className="alert-error inline-feedback" role="alert">{providerError}</div>}

              <div className="toolbar">
                <div className="legend">
                  <span>Used</span>
                  <span>Projected</span>
                  <span className="pace-key">Even pace</span>
                </div>
                <div className="sync-time">
                  <Clock3 size={14} />
                  <span>
                    Checked {updated ? time(updated) : "—"}
                    {pollError && <span className="stale-label"> (stale)</span>}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!!pending["manual-refresh"]}
                    aria-busy={!!pending["manual-refresh"] || undefined}
                    title={pending["manual-refresh"] ? "Refreshing quotas" : "Refresh quotas now"}
                    onClick={() => refresh(true)}
                  >
                    {pending["manual-refresh"] ? <><Spinner />Refreshing…</> : <><RefreshCw size={12} />Refresh</>}
                  </button>
                </div>
              </div>

              <div className="cards-stack">
                {detail && !connections(detail).length && (
                  <div className="empty">
                    <div className="empty-copy">
                      <strong>No {names[detail]} profiles yet</strong>
                      <span>
                        {installed(detail)
                          ? `Sign in with ${names[detail]} or add a named profile to track usage quotas and switch accounts.`
                          : `Install the ${names[detail]} CLI on this machine to sign in, or add a profile to prepare its configuration.`}
                      </span>
                    </div>
                    <div className="empty-actions">
                      {installed(detail) ? (
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={!!detailLoginDisabledReason}
                          aria-busy={!!detailLoginPending || undefined}
                          title={detailLoginDisabledReason}
                          onClick={() => startLogin(detail)}
                        >
                          {detailLoginPending ? <><Spinner />{detailLoginPending}</> : "Sign in"}
                        </button>
                      ) : null}
                      <button type="button" className={installed(detail) ? "btn" : "btn btn-primary"} onClick={() => add(detail)}>
                        Add profile
                      </button>
                    </div>
                  </div>
                )}

                {(detail ? connections(detail) : quotaProviders
                  .filter(p => quotaFilter === "all" || quotaFilter === p)
                  .map(p => {
                    const group = profilesFor(p)
                    return group.find(c => c.id === viewed[p]) || group.find(c => c.active) || group[0]
                  })).map(c => {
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
                      <article
                        className="provider-card"
                        key={c.id}
                        style={{ "--tone": "var(--c-" + (p === "agy" ? "antigravity" : p) + ")" } as React.CSSProperties}
                      >
                        <div className="card-body">
                          <div className="card-top">
                            <div className="card-id">
                              <Icon p={p} />
                              <span className="provider-name">{detail ? c.label : names[p]}</span>
                              {detail && c.active && <span className="mode-tag cli">Preferred</span>}
                              {agyPlan && (
                                <span
                                  className={`mode-tag ${agyPlan === "Paid plan" ? "cli" : "api"}`}
                                  title={agyAllModels.length ? `Included models: ${agyAllModels.join(", ")}` : undefined}
                                >
                                  {agyPlan}
                                </span>
                              )}
                              {cachedFallback && (
                                <span className="status-warn-pill">Limits unavailable — showing last reading</span>
                              )}
                              {cardNotice && <span className="status-ok-pill" role="status">{cardNotice}</span>}
                            </div>
                            {detail ? (
                              <div className="client-actions">
                                {!c.active && (
                                  <button
                                    type="button"
                                    className="btn"
                                    disabled={!!pending[selectKey]}
                                    aria-busy={!!pending[selectKey] || undefined}
                                    title={pending[selectKey] ? "Updating preferred profile" : undefined}
                                    onClick={() => selectConnection(c.id, selectKey)}
                                  >
                                    {pending[selectKey] ? <><Spinner />Saving…</> : "Make preferred"}
                                  </button>
                                )}
                                <button type="button" className="btn" onClick={() => openDialog({ action: "rename", provider: p, id: c.id })}>
                                  Rename
                                </button>
                                <button
                                  type="button"
                                  className="quota-link"
                                  disabled={!!removeDisabledReason}
                                  aria-label={"Remove " + c.label}
                                  title={removeDisabledReason || "Remove profile"}
                                  onClick={() => openDialog({ action: "delete", provider: p, id: c.id })}
                                >
                                  <Trash2 size={16} />
                                </button>
                              </div>
                            ) : group.length > 1 ? (
                              <select
                                aria-label="Viewing profile"
                                className="select-pill"
                                value={c.id}
                                onChange={(e) => view({ ...viewed, [p]: e.target.value })}
                              >
                                {group.map((a) => {
                                  const plan = p === "agy" ? agyPlanBadge(groupsFor(a.id)) : undefined
                                  return <option key={a.id} value={a.id}>{plan ? `${a.label} (${plan})` : a.label}</option>
                                })}
                              </select>
                            ) : (
                              <span className="page-meta">{c.label}</span>
                            )}
                          </div>

                          {cardError && <div className="alert-error inline-feedback" role="alert">{cardError}</div>}

                          {!detail && p === "codex" && group.length > 1 && (
                            <div className="profile-switcher" role="group" aria-label="Codex profiles">
                              {group.map(a => {
                                const r = a.readings.at(-1)
                                return (
                                  <button
                                    key={a.id}
                                    type="button"
                                    className="btn profile-chip"
                                    aria-pressed={a.id === c.id}
                                    onClick={() => view({ ...viewed, codex: a.id })}
                                  >
                                    {a.label}{a.active ? " (default)" : ""} · {r ? `5h ${r.short}% · Week ${r.week}%` : data.codex[a.id] || "Checking"}
                                  </button>
                                )
                              })}
                            </div>
                          )}

                          {!available ? (
                            <p className="account-status">
                              {status === "Signing in"
                                ? "Complete sign-in in your browser."
                                : p === "claude"
                                  ? "Launch Claude Code through VibeRouter or record limits to see quota history."
                                  : p === "codex"
                                    ? "Sign in with Codex or wait for the next check to read your usage limits."
                                    : "Sign in and open Antigravity to populate usage buckets."}
                            </p>
                          ) : (p === "agy" || p === "acp") && quotaGroups.length ? (
                            <div className="agy-usage">
                              {quotaGroups.map(group => {
                                const models = agyModels(group.description)
                                return (
                                <section key={group.name}>
                                  <h3>{group.name}</h3>
                                  {models.length > 0 && (
                                    <p className="agy-group-models">{models.join(" · ")}</p>
                                  )}
                                  {group.buckets.map(bucket => (
                                    <div key={bucket.window}>
                                      <QuotaMeter
                                        period={bucket.window}
                                        left={bucket.disabled || bucket.remaining_fraction == null ? undefined : Math.round(bucket.remaining_fraction * 100)}
                                        reset={bucket.reset_time ? Date.parse(bucket.reset_time) : undefined}
                                      />
                                      <BucketGraph bucket={bucket} />
                                    </div>
                                  ))}
                                </section>
                                )
                              })}
                            </div>
                          ) : (
                            <QuotaChart key={c.id} account={c} />
                          )}
                        </div>
                        <footer className="card-footer">
                          <div className="card-footer-status">
                            <span>{status || (p === "acp" ? "ACP agent" : installed(p) ? "CLI installed" : "CLI missing")}</span>
                          </div>
                          <div className="client-actions">
                            {detail && !available && p !== "acp" && (
                              <button
                                type="button"
                                className="btn"
                                disabled={!!loginDisabledReason}
                                aria-busy={!!pending[loginKey] || undefined}
                                title={loginDisabledReason}
                                onClick={() => startLogin(p, c.id)}
                              >
                                {pending[loginKey] ? <><Spinner />Opening browser…</> : "Sign in"}
                              </button>
                            )}
                            {p !== "codex" && p !== "acp" && !quotaGroups.length && (
                              <button type="button" className="btn" onClick={() => openDialog({ action: "reading", provider: p, id: c.id })}>
                                Record limits
                              </button>
                            )}
                            {!detail && (
                              p === "acp" ? (
                                <button type="button" className="expand-trigger" onClick={() => go("APIs")}>
                                  Manage in APIs <ChevronRight size={14} />
                                </button>
                              ) : (
                                <button type="button" className="expand-trigger" onClick={() => go(p)}>
                                  Manage accounts <ChevronRight size={14} />
                                </button>
                              )
                            )}
                          </div>
                        </footer>
                      </article>
                    )
                  })}
              </div>
            </>
          ) : page === "Providers" ? (
            <>
              <section className="connections">
                <div className="directory-head connection-grid">
                  <h2>Official CLIs</h2>
                  <span>Preferred account</span>
                  <span>Account setup</span>
                </div>
                <div className="directory-list">
                  {cliProviders.map((p) => {
                    const group = connections(p)
                    const c = group.find((item) => item.active)
                    const selectKey = "select-provider:" + p
                    const loginKey = "login:" + p
                    const loginDisabledReason = pending[loginKey]
                      ? "Starting browser sign-in"
                      : !installed(p)
                        ? `${names[p]} CLI is not installed on this machine`
                        : signingIn
                          ? "Finish the sign-in currently open in your browser"
                          : undefined
                    return (
                      <div key={p} className="connection connection-grid">
                        <div className="connection-id">
                          <Icon p={p} />
                          <div>
                            <button type="button" className="connection-name expand-trigger" onClick={() => go(p)}>
                              {names[p]}
                            </button>
                            <span className="connection-note">{installed(p) ? "Installed" : "CLI missing"}</span>
                          </div>
                        </div>
                        <div>
                          <select
                            className="select-pill"
                            aria-label={names[p] + " preferred account"}
                            disabled={!!pending[selectKey]}
                            value={c?.id || ""}
                            onChange={(e) =>
                              e.target.value === "add"
                                ? add(p)
                                : selectConnection(e.target.value, selectKey)
                            }
                          >
                            {!c && <option disabled value="">Select connection</option>}
                            {group.map((a) => (
                              <option value={a.id} key={a.id}>{a.label}</option>
                            ))}
                            <option value="add">+ Add profile</option>
                          </select>
                          <span className="connection-note">{c && data.codex[c.id]}</span>
                          {rowNotices[selectKey] && <span className="status-ok-pill inline-feedback" role="status">{rowNotices[selectKey]}</span>}
                          {rowErrors[selectKey] && <div className="alert-error inline-feedback" role="alert">{rowErrors[selectKey]}</div>}
                        </div>
                        <div className="client-actions">
                          <button
                            type="button"
                            className="btn"
                            disabled={!!loginDisabledReason}
                            aria-busy={!!pending[loginKey] || undefined}
                            title={loginDisabledReason}
                            onClick={() => {
                              go(p)
                              startLogin(p, c?.id)
                            }}
                          >
                            {pending[loginKey]
                              ? <><Spinner />Opening browser…</>
                              : group.some(a => data.codex[a.id] === "Signing in")
                                ? "Check browser"
                                : "Sign in with " + names[p]}
                          </button>
                          {c && p !== "codex" && !quotaProfiles.includes(c) && (
                            <button type="button" className="btn" onClick={() => openDialog({ action: "reading", provider: p, id: c.id })}>
                              Record limits
                            </button>
                          )}
                          {(p === "codex" || p === "claude") && (
                            <button
                              type="button"
                              className="btn"
                              onClick={() => {
                                setSetupStatus(undefined)
                                setSetup(p)
                              }}
                            >
                              {data.localSetup ? "Set up proxy" : "Setup instructions"}
                            </button>
                          )}
                        </div>
                        <button
                          type="button"
                          className="quota-link"
                          aria-label={"Manage " + names[p] + " accounts"}
                          title="Manage accounts"
                          onClick={() => go(p)}
                        >
                          <ChevronRight size={16} />
                        </button>
                      </div>
                    )
                  })}
                </div>
              </section>
              <div className="provider-help codex-launch-help">
                <span>Launch with the most available quota</span>
                <span className="inline-code-copy"><code>viberouter launch codex</code><CopyButton text="viberouter launch codex" /></span>
                <span>Pin an account for one session</span>
                <span className="inline-code-copy"><code>viberouter launch codex --account "Work"</code><CopyButton text='viberouter launch codex --account "Work"' /></span>
                <span>Monitor Claude Code during a session</span>
                <span className="inline-code-copy"><code>viberouter launch claude</code><CopyButton text="viberouter launch claude" /></span>
                <span>Use the native Antigravity account</span>
                <span className="inline-code-copy"><code>viberouter launch agy</code><CopyButton text="viberouter launch agy" /></span>
              </div>
            </>
          ) : page === "APIs" ? (
            <section className="connections">
              {rowErrors["page:APIs"] && (
                <div className="alert-banner alert-error" role="alert">
                  <span>{rowErrors["page:APIs"]}</span>
                </div>
              )}
              {!orderedEndpoints.length ? (
                <div className="empty">
                  <div className="empty-copy">
                    <strong>No API endpoints yet</strong>
                    <span>
                      Add OpenAI- or Anthropic-compatible API endpoints, or local ACP agents, so VibeRouter can forward requests, inspect available models, and fall back when subscriptions hit their limits.
                    </span>
                  </div>
                  <div className="empty-actions">
                    <button type="button" className="btn btn-primary" onClick={() => add("openai")}>
                      <Plus /> Add endpoint
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="toolbar api-toolbar">
                    <div className="source-options" role="group" aria-label="API endpoint priority mode">
                      <button
                        type="button"
                        disabled={!!pending["auto-rank"]}
                        aria-pressed={autoRankEnabled}
                        aria-busy={(!!pending["auto-rank"] && autoRankEnabled) || undefined}
                        title={pending["auto-rank"] ? "Saving ranking mode" : "Rank non-favorite endpoints by response speed and reliability"}
                        onClick={() => setAutoRank(true)}
                      >
                        {!!pending["auto-rank"] && autoRankEnabled && <Spinner />}
                        Fastest first
                      </button>
                      <button
                        type="button"
                        disabled={!!pending["auto-rank"]}
                        aria-pressed={!autoRankEnabled}
                        aria-busy={(!!pending["auto-rank"] && !autoRankEnabled) || undefined}
                        title={pending["auto-rank"] ? "Saving ranking mode" : "Try non-favorite endpoints in your manual order"}
                        onClick={() => setAutoRank(false)}
                      >
                        {!!pending["auto-rank"] && !autoRankEnabled && <Spinner />}
                        Manual order
                      </button>
                    </div>
                    {metricsRecorded && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!!pending["reset-metrics"]}
                        aria-busy={!!pending["reset-metrics"] || undefined}
                        title="Clear recorded latency and failure statistics for all endpoints"
                        onClick={() => resetMetrics()}
                      >
                        {pending["reset-metrics"] ? <Spinner /> : <RotateCcw size={13} />}
                        {pending["reset-metrics"] ? "Resetting…" : "Reset stats"}
                      </button>
                    )}
                  </div>
                  <div className="directory-list">
                    {orderedEndpoints.map((c, idx) => {
                      const isAcp = c.provider === "acp"
                      const cmdPreview = isAcp ? [c.url, ...(c.acp_args ?? [])].join(" ") : c.url
                      const acpBuckets = isAcp ? groupsFor(c.id).reduce((n, g) => n + g.buckets.length, 0) : 0
                      const isDeleting = !!pending["delete:" + c.id] || (!!pending.modal && dialog?.action === "delete" && dialog.id === c.id)
                      const isFav = !!c.favorite
                      const isFavPending = !!pending["fav:" + c.id]
                      const isReordering = !!pending["reorder"]
                      const cardNotice = rowNotices["card:" + c.id]
                      const cardError = rowErrors["card:" + c.id]
                      const metric = data.apiMetrics?.[c.id]
                      const rank = metric?.rank ?? idx + 1
                      const successRate = metric ? formatSuccessRate(metric) : null
                      const canMoveUp = idx > 0 && !!orderedEndpoints[idx - 1].favorite === isFav
                      const canMoveDown = idx < orderedEndpoints.length - 1 && !!orderedEndpoints[idx + 1].favorite === isFav
                      return (
                        <div className="connection" key={c.id}>
                          <div className="endpoint-row">
                            <div className="connection-id">
                              <span
                                className={"rank-badge" + (rank === 1 ? " top" : "") + (isFav ? " fav" : "")}
                                title={isFav ? `Favorite endpoint · priority #${rank}` : `Priority rank #${rank}`}
                              >
                                #{rank}
                              </span>
                              <EndpointIcon key={c.favicon || c.url} endpoint={c} />
                              <div>
                                <div className="connection-name-row">
                                  <div className="connection-name">{c.label}</div>
                                  {isFav && <span className="fav-tag">Favorite</span>}
                                </div>
                                <span className="connection-note" title={cmdPreview}>{cmdPreview}</span>
                              </div>
                            </div>
                            <div className="endpoint-meta">
                              <span className="connection-note">
                                {isAcp
                                  ? `ACP agent${data.codex[c.id] ? ` · ${data.codex[c.id]}` : ""}`
                                  : `${names[c.provider]} compatible · ${c.hasKey ? "Key saved" : "No saved key"}`}
                              </span>
                              <div className="endpoint-speed">
                                {isAcp && acpBuckets > 0 && (
                                  <button
                                    type="button"
                                    className="expand-trigger acp-quota-link"
                                    onClick={() => {
                                      view({ ...viewed, acp: c.id })
                                      go("Quotas")
                                      filterBy("acp")
                                    }}
                                  >
                                    {acpBuckets} quota {acpBuckets === 1 ? "bucket" : "buckets"} · Quotas <ChevronRight size={13} />
                                  </button>
                                )}
                                {metric?.degraded ? (
                                  <>
                                    <span
                                      className="status-warn-pill"
                                      title="Temporarily demoted after repeated failures; retries automatically after 60s"
                                    >
                                      Degraded
                                    </span>
                                    {metric.ewmaMs != null && <span className="speed-pill">{formatLatency(metric.ewmaMs)}</span>}
                                  </>
                                ) : metric?.ewmaMs != null ? (
                                  <>
                                    <span className="speed-pill" title="Smoothed response latency (EWMA)">{formatLatency(metric.ewmaMs)}</span>
                                    {metric.failures > 0 && successRate != null ? (
                                      <span className="connection-note">· {successRate}% ok</span>
                                    ) : metric.successes > 0 ? (
                                      <span className="connection-note">· {metric.successes} req</span>
                                    ) : null}
                                  </>
                                ) : metric && metric.failures > 0 ? (
                                  <span className="connection-note">{metric.failures} failed</span>
                                ) : (
                                  <span className="connection-note">Unmeasured</span>
                                )}
                              </div>
                            </div>
                            <div className="endpoint-actions">
                              {cardNotice && <span className="status-ok-pill" role="status">{cardNotice}</span>}
                              <button
                                type="button"
                                className={"icon-btn favorite-btn" + (isFav ? " active" : "")}
                                aria-pressed={isFav}
                                aria-label={isFav ? `Remove ${c.label} from favorites` : `Mark ${c.label} as favorite`}
                                title="Favorite endpoints are tried first"
                                disabled={isDeleting || isFavPending}
                                aria-busy={isFavPending || undefined}
                                onClick={() => toggleFavorite(c)}
                              >
                                <Star size={15} fill={isFav ? "currentColor" : "none"} />
                              </button>
                              {!autoRankEnabled && orderedEndpoints.length > 1 && (
                                <div className="reorder-group" role="group" aria-label={`Reorder ${c.label}`}>
                                  <button
                                    type="button"
                                    className="icon-btn reorder-btn"
                                    aria-label={`Move ${c.label} up`}
                                    title={!canMoveUp ? (idx === 0 ? "Already first" : "Favorites stay above non-favorites") : "Move up"}
                                    disabled={!canMoveUp || isDeleting || isReordering}
                                    onClick={() => reorderEndpoint(c.id, -1)}
                                  >
                                    <ArrowUp size={14} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn reorder-btn"
                                    aria-label={`Move ${c.label} down`}
                                    title={!canMoveDown ? (idx === orderedEndpoints.length - 1 ? "Already last" : "Favorites stay above non-favorites") : "Move down"}
                                    disabled={!canMoveDown || isDeleting || isReordering}
                                    onClick={() => reorderEndpoint(c.id, 1)}
                                  >
                                    <ArrowDown size={14} />
                                  </button>
                                </div>
                              )}
                              <button
                                type="button"
                                className="btn"
                                aria-expanded={catalog === c.id}
                                disabled={isDeleting}
                                title={isDeleting ? "Removal in progress" : undefined}
                                onClick={() => setCatalog(catalog === c.id ? undefined : c.id)}
                              >
                                {catalog === c.id ? "Hide models" : "View models"}
                              </button>
                              <button
                                type="button"
                                className="btn"
                                disabled={isDeleting}
                                title={isDeleting ? "Removal in progress" : undefined}
                                onClick={() => openDialog({ action: "update", provider: c.provider, id: c.id })}
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                className="quota-link"
                                disabled={isDeleting}
                                aria-label={"Remove " + c.label}
                                title={isDeleting ? "Removing endpoint" : "Remove endpoint"}
                                onClick={() => openDialog({ action: "delete", provider: c.provider, id: c.id })}
                              >
                                <Trash2 size={16} />
                              </button>
                            </div>
                          </div>
                          {cardError && <div className="alert-error endpoint-card-error" role="alert">{cardError}</div>}
                          {(c.provider !== "acp" || c.billing.balance != null) && (
                            <ApiUsage billing={c.billing} id={c.id} provider={c.provider}
                              catalog={data.rules.find(rule => rule.endpoint === c.id)?.catalog ?? modelCache.get(c.id)?.models.map(m => m.id) ?? []}
                              save={async (model, price) => {
                                await request("/api/edit", { action: "price", id: c.id, model, price })
                                await refresh()
                              }}
                              autoResolve={async () => {
                                await request("/api/edit", { action: "auto-price", id: c.id })
                                await refresh()
                              }} />
                          )}
                          {catalog === c.id && (
                            <EndpointModels
                              key={c.id}
                              id={c.id}
                              label={c.label}
                              disabledModels={data.disabledModels?.[c.id] ?? []}
                              modelTestSettings={modelTestSettings}
                              saveAvailability={async (model, disabled) => {
                                await request("/api/edit", {
                                  action: "model-availability", id: c.id, model, disabled,
                                }, undefined, "save model availability")
                                await refresh()
                              }}
                            />
                          )}
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
              {orderedEndpoints.length > 0 && (
                <p className="provider-help">
                  {autoRankEnabled
                    ? "Favorite endpoints are tried first. Remaining endpoints are ranked by response speed and reliability."
                    : "Favorite endpoints are tried first, followed by remaining endpoints in manual order."}
                </p>
              )}
              <p className="provider-help">
                {data.relayTokenRequired ? "API forwarding requires the relay token." : (
                  <>
                    The relay accepts any nonempty API key. Anyone who can reach it can use saved endpoint keys.
                    Set <code>VIBEROUTER_TOKEN</code> to restrict access.
                  </>
                )}
              </p>
            </section>
          ) : (
            <>
              <div className="log-toolbar">
                <div className="log-toolbar-summary">
                  <span>{data.logs.length} / {logSettings.maxEntries} {data.logs.length === 1 ? "entry" : "entries"}</span>
                  {!logSettings.enabled ? (
                    <span className="status-warn-pill">Logging paused</span>
                  ) : hasActiveLogFilters(logSettings) ? (
                    <span className="status-warn-pill">Filters active</span>
                  ) : null}
                </div>
                <div className="setting-actions">
                  <button type="button" className="btn btn-sm" onClick={openLogSettings}>
                    <Settings size={13} />
                    Log settings
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={data.logs.length === 0 || !!pending["clear-logs"]}
                    aria-busy={!!pending["clear-logs"] || undefined}
                    onClick={() => void clearLogs(false)}
                  >
                    {pending["clear-logs"] ? <><Spinner />Clearing…</> : <><Trash2 size={13} />Clear logs</>}
                  </button>
                </div>
              </div>
              {rowErrors["page:Logs"] && (
                <div className="alert-error log-toolbar-error" role="alert">{rowErrors["page:Logs"]}</div>
              )}
              <div className="table-card table-scroll">
                {!data.logs.length ? (
                  <div className="empty">
                    <div className="empty-copy">
                      {!logSettings.enabled ? (
                        <>
                          <strong>Request logging is paused</strong>
                          <span>Turn request logging back on in Log settings to record incoming traffic with status codes and latency.</span>
                        </>
                      ) : hasActiveLogFilters(logSettings) ? (
                        <>
                          <strong>No matching requests logged</strong>
                          <span>Requests relayed through VibeRouter appear here unless excluded by your active log filters.</span>
                        </>
                      ) : (
                        <>
                          <strong>No API requests yet</strong>
                          <span>Requests relayed through VibeRouter appear here with status codes and header latency once a client sends traffic.</span>
                        </>
                      )}
                    </div>
                    <div className="empty-actions">
                      {!logSettings.enabled || hasActiveLogFilters(logSettings) ? (
                        <>
                          <button type="button" className="btn btn-primary" onClick={openLogSettings}>Open log settings</button>
                          <button type="button" className="btn" onClick={() => go("APIs")}>Manage APIs</button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="btn btn-primary" onClick={() => go("Providers")}>Set up a provider</button>
                          <button type="button" className="btn" onClick={() => go("APIs")}>Manage APIs</button>
                        </>
                      )}
                    </div>
                  </div>
                ) : (
                  <table className="log-table">
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Provider</th>
                        <th>Path</th>
                        <th className="num">Status</th>
                        <th className="num">Latency</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.logs.map((log, i) => (
                        <tr key={i}>
                          <td>{when(log.time)}</td>
                          <td>{log.label || names[log.provider]}</td>
                          <td className="path-cell">{log.path}</td>
                          <td className="num">{log.status}</td>
                          <td className="num">{log.ms.toFixed(1)} ms</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
        </main>
      </div>

      {setup && data && (
        <ClientSetup
          client={setup}
          data={data}
          busy={!!pending["setup:" + setup]}
          status={setupStatus}
          onApply={apiOnly => applySetup(setup, apiOnly)}
          onClose={() => { if (!pending["setup:" + setup]) setSetup(undefined) }}
        />
      )}

      {dialog && (
        <DialogModal
          dialog={dialog}
          current={current}
          proxies={data?.savedProxies ?? []}
          currentProxy={dialog.id ? data?.proxies[dialog.id] : undefined}
          page={page}
          detail={detail}
          hasRules={!!data?.rules.some(rule => rule.endpoint === dialog.id)}
          error={dialogError}
          pendingLabel={pending.modal}
          onChangeProvider={(provider) => modal({ ...dialog, provider })}
          onClose={closeModal}
          onSubmit={submitModal}
        />
      )}
    </>
  )
}

function DialogModal({
  dialog,
  current,
  proxies,
  currentProxy,
  page,
  detail,
  hasRules,
  error,
  pendingLabel,
  onChangeProvider,
  onClose,
  onSubmit,
}: {
  dialog: Dialog
  current?: Connection
  proxies: SavedProxy[]
  currentProxy?: string
  page: Page
  detail?: Provider
  hasRules: boolean
  error: string
  pendingLabel?: string
  onChangeProvider: (provider: Provider) => void
  onClose: () => void
  onSubmit: (body: ModalPayload) => void
}) {
  const isOfficial = official(dialog.provider)
  const isAcp = dialog.provider === "acp"
  const isBusy = !!pendingLabel
  const latestReading = current?.readings.at(-1)
  const now = Date.now()
  const prefillHours = latestReading && latestReading.short_reset > now
    ? String(Math.min(5, Math.max(0.01, Math.round(((latestReading.short_reset - now) / hour) * 100) / 100)))
    : ""
  const prefillDays = latestReading && latestReading.week_reset > now
    ? String(Math.min(7, Math.max(0.001, Math.round(((latestReading.week_reset - now) / (24 * hour)) * 100) / 100)))
    : ""

  const [label, setLabel] = useState(current?.label ?? "")
  const [url, setUrl] = useState(current?.url ?? "")
  const [argsStr, setArgsStr] = useState((current?.acp_args ?? []).join("\n"))
  const [envStr, setEnvStr] = useState(
    Object.entries(current?.acp_env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"),
  )
  const [balance, setBalance] = useState(() => {
    const value = current && remaining(current.billing)
    return value == null ? "" : String(Number(value.toFixed(8)))
  })
  const [balanceEdited, setBalanceEdited] = useState(false)
  const [favicon, setFavicon] = useState(current?.favicon ?? "")
  const [proxy, setProxy] = useState(proxyMode(currentProxy, true))
  const [apiKey, setApiKey] = useState("")
  const [removeKey, setRemoveKey] = useState(false)
  const [shortStr, setShortStr] = useState(latestReading ? String(latestReading.short) : "")
  const [hoursStr, setHoursStr] = useState(prefillHours)
  const [weekStr, setWeekStr] = useState(latestReading ? String(latestReading.week) : "")
  const [daysStr, setDaysStr] = useState(prefillDays)
  const [touched, setTouched] = useState<Record<string, boolean>>({})

  const markTouched = (k: string) => setTouched(prev => (prev[k] ? prev : { ...prev, [k]: true }))

  // Validation
  const nameError = !label.trim() ? "Name is required." : label.length > 80 ? "Keep the name to 80 characters or fewer." : ""
  const commandError = isAcp && (dialog.action === "add" || dialog.action === "update")
    ? validateCommand(url)
    : ""
  const envCheck = isAcp && (dialog.action === "add" || dialog.action === "update")
    ? parseAcpEnv(envStr)
    : { env: {}, error: "" }
  const urlCheck = !isOfficial && !isAcp && (dialog.action === "add" || dialog.action === "update")
    ? validateBaseUrl(url)
    : { normalized: "", error: "", preview: undefined }
  const faviconError = !isOfficial && (dialog.action === "add" || dialog.action === "update")
    ? validateOptionalUrl(favicon)
    : ""

  const shortCheck = dialog.action === "reading" ? parsePercentInput(shortStr) : { value: 0, error: "" }
  const hoursCheck = dialog.action === "reading" ? parseDurationInput(hoursStr, "hours", 5) : { value: 0, error: "" }
  const weekCheck = dialog.action === "reading" ? parsePercentInput(weekStr) : { value: 0, error: "" }
  const daysCheck = dialog.action === "reading" ? parseDurationInput(daysStr, "days", 7) : { value: 0, error: "" }

  let formMissingHint = ""
  if (dialog.action === "reading") {
    if (shortCheck.error || hoursCheck.error || weekCheck.error || daysCheck.error) {
      formMissingHint = "Enter valid quota percentages and reset times."
    }
  } else if (dialog.action !== "delete") {
    if (nameError) formMissingHint = "Enter a name to continue."
    else if (!isAcp && balanceEdited && balance && !(Number(balance) >= 0 && Number(balance) <= 1e12)) formMissingHint = "Enter a nonnegative balance up to one trillion."
    else if (isAcp && commandError) formMissingHint = "Enter a valid command to continue."
    else if (isAcp && envCheck.error) formMissingHint = "Fix the environment variables."
    else if (!isAcp && urlCheck.error) formMissingHint = "Enter a valid base URL to continue."
    else if (faviconError) formMissingHint = "Fix the favicon URL under Advanced."
  }

  const canSubmit = !isBusy && !formMissingHint

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (isBusy) return
    if (dialog.action === "delete") {
      onSubmit({ ...dialog })
      return
    }
    if (dialog.action === "reading") {
      setTouched({ short: true, hours: true, week: true, days: true })
      if (formMissingHint) return
      onSubmit({
        ...dialog,
        short: shortCheck.value,
        hours: hoursCheck.value,
        week: weekCheck.value,
        days: daysCheck.value,
      })
      return
    }
    setTouched({ label: true, url: true, env: true, favicon: true })
    if (formMissingHint) return
    onSubmit({
      ...dialog,
      label: label.trim(),
      ...(isAcp ? {
        url: url.trim(),
        acp_args: argsStr.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        acp_env: envCheck.env,
        favicon: favicon.trim(),
        proxy: proxy === "custom" ? undefined : proxy,
      } : !isOfficial ? {
        ...(balanceEdited ? { balance: balance === "" ? null : Number(balance), reset_balance: true } : {}),
        url: urlCheck.normalized,
        favicon: favicon.trim(),
        api_key: removeKey ? "" : apiKey,
        remove_key: removeKey,
        proxy: proxy === "custom" ? undefined : proxy,
      } : {}),
    })
  }

  const title = dialog.action === "reading"
    ? "Record limits"
    : dialog.action === "delete"
      ? "Remove connection?"
      : dialog.action === "rename"
        ? "Rename profile"
        : dialog.action === "update"
          ? (isAcp ? "Edit ACP agent" : "Edit endpoint")
          : page === "APIs"
            ? (isAcp ? "Add ACP agent" : "Add endpoint")
            : "Add profile"

  return (
    <div className="modal-overlay open" onClick={onClose}>
      <form
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-modal-title"
        noValidate
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-head">
          <h2 className="modal-title" id="dialog-modal-title">{title}</h2>
          <button
            type="button"
            className="icon-sm-btn"
            aria-label="Close dialog"
            disabled={isBusy}
            title={isBusy ? "Please wait for the current action to finish" : "Close dialog"}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {error && <div className="alert-error" role="alert">{error}</div>}

          {dialog.action === "delete" ? (
            <p>
              Remove <strong>{current?.label}</strong>? {hasRules && "This also removes its model rules. "}
              {isOfficial && "This removes its quota history. CLI files stay on disk."}
            </p>
          ) : dialog.action === "reading" ? (
            <>
              <div className="field-group">
                <div className="field-header">
                  <label htmlFor="reading-short">5-hour remaining (%)</label>
                  <span className="char-count">0–100%</span>
                </div>
                <input
                  id="reading-short"
                  className="field-input"
                  type="text"
                  inputMode="decimal"
                  autoFocus
                  placeholder="e.g. 65"
                  value={shortStr}
                  aria-invalid={touched.short && !!shortCheck.error || undefined}
                  aria-describedby={touched.short && shortCheck.error ? "reading-short-err" : undefined}
                  onChange={e => setShortStr(e.target.value)}
                  onBlur={() => markTouched("short")}
                />
                {touched.short && shortCheck.error && <span className="field-error" id="reading-short-err">{shortCheck.error}</span>}
              </div>

              <div className="field-group">
                <div className="field-header">
                  <label htmlFor="reading-hours">Time until 5-hour reset</label>
                  <span className="char-count">0–5 hours</span>
                </div>
                <input
                  id="reading-hours"
                  className="field-input"
                  type="text"
                  placeholder="e.g. 2h 30m, 1.5, or 0"
                  value={hoursStr}
                  aria-invalid={touched.hours && !!hoursCheck.error || undefined}
                  aria-describedby={touched.hours && hoursCheck.error ? "reading-hours-err" : "reading-hours-hint"}
                  onChange={e => setHoursStr(e.target.value)}
                  onBlur={() => markTouched("hours")}
                />
                {touched.hours && hoursCheck.error
                  ? <span className="field-error" id="reading-hours-err">{hoursCheck.error}</span>
                  : <span className="field-hint" id="reading-hours-hint">{hoursCheck.hint || "Accepts hours or durations like 2h 30m. Enter 0 for imminent reset."}</span>}
              </div>

              <div className="field-group">
                <div className="field-header">
                  <label htmlFor="reading-week">Weekly remaining (%)</label>
                  <span className="char-count">0–100%</span>
                </div>
                <input
                  id="reading-week"
                  className="field-input"
                  type="text"
                  inputMode="decimal"
                  placeholder="e.g. 42"
                  value={weekStr}
                  aria-invalid={touched.week && !!weekCheck.error || undefined}
                  aria-describedby={touched.week && weekCheck.error ? "reading-week-err" : undefined}
                  onChange={e => setWeekStr(e.target.value)}
                  onBlur={() => markTouched("week")}
                />
                {touched.week && weekCheck.error && <span className="field-error" id="reading-week-err">{weekCheck.error}</span>}
              </div>

              <div className="field-group">
                <div className="field-header">
                  <label htmlFor="reading-days">Time until weekly reset</label>
                  <span className="char-count">0–7 days</span>
                </div>
                <input
                  id="reading-days"
                  className="field-input"
                  type="text"
                  placeholder="e.g. 3d 12h, 2.5, or 0"
                  value={daysStr}
                  aria-invalid={touched.days && !!daysCheck.error || undefined}
                  aria-describedby={touched.days && daysCheck.error ? "reading-days-err" : "reading-days-hint"}
                  onChange={e => setDaysStr(e.target.value)}
                  onBlur={() => markTouched("days")}
                />
                {touched.days && daysCheck.error
                  ? <span className="field-error" id="reading-days-err">{daysCheck.error}</span>
                  : <span className="field-hint" id="reading-days-hint">{daysCheck.hint || "Accepts days or durations like 3d 12h. Enter 0 for imminent reset."}</span>}
              </div>
            </>
          ) : (
            <>
              {dialog.action === "add" && !detail && (
                <div className="field-group">
                  <label className="field-header" htmlFor="dialog-provider">Provider</label>
                  <select
                    id="dialog-provider"
                    aria-label="Provider"
                    className="field-select"
                    value={dialog.provider}
                    onChange={(e) => onChangeProvider(e.target.value as Provider)}
                  >
                    {providers
                      .filter((p) => official(p) === (page !== "APIs"))
                      .map((p) => (
                        <option key={p} value={p}>
                          {names[p]} {official(p) ? "CLI" : p === "acp" ? "agent (local command)" : "compatible API"}
                        </option>
                      ))}
                  </select>
                </div>
              )}

              <div className="field-group">
                <div className="field-header">
                  <label htmlFor="dialog-name">Name</label>
                  <span className={"char-count " + (label.length >= 75 ? "limit" : "")}>{label.length}/80</span>
                </div>
                <input
                  id="dialog-name"
                  name="label"
                  autoFocus
                  value={label}
                  maxLength={80}
                  placeholder={isOfficial ? "Work" : isAcp ? "Mirasim" : "My endpoint"}
                  className="field-input"
                  aria-invalid={touched.label && !!nameError || undefined}
                  aria-describedby={touched.label && nameError ? "dialog-name-err" : undefined}
                  onChange={e => setLabel(e.target.value)}
                  onBlur={() => markTouched("label")}
                />
                {touched.label && nameError && <span className="field-error" id="dialog-name-err">{nameError}</span>}
              </div>

              {isOfficial ? (
                dialog.action === "add" && (
                  <p>Saving makes this profile preferred. Sign in on the {names[dialog.provider]} accounts page.</p>
                )
              ) : isAcp ? (
                <>
                  <div className="field-group">
                    <label className="field-header" htmlFor="dialog-url">Command</label>
                    <input
                      id="dialog-url"
                      className="field-input"
                      type="text"
                      name="url"
                      value={url}
                      placeholder="/home/admin/.local/bin/mirasim-acp"
                      aria-invalid={touched.url && !!commandError || undefined}
                      aria-describedby={touched.url && commandError ? "dialog-url-err" : "dialog-url-hint"}
                      onChange={e => setUrl(e.target.value)}
                      onBlur={() => markTouched("url")}
                    />
                    {touched.url && commandError
                      ? <span className="field-error" id="dialog-url-err">{commandError}</span>
                      : <span className="field-hint" id="dialog-url-hint">Absolute path or command on PATH to the ACP executable.</span>}
                  </div>

                  <div className="field-group">
                    <label className="field-header" htmlFor="dialog-acp-args">Arguments (optional)</label>
                    <textarea
                      id="dialog-acp-args"
                      className="field-input field-textarea"
                      rows={2}
                      value={argsStr}
                      placeholder="One argument per line"
                      onChange={e => setArgsStr(e.target.value)}
                    />
                    <span className="field-hint">One argument per line.</span>
                  </div>

                  <div className="field-group">
                    <label className="field-header" htmlFor="dialog-acp-env">Environment variables (optional)</label>
                    <textarea
                      id="dialog-acp-env"
                      className="field-input field-textarea"
                      rows={2}
                      value={envStr}
                      placeholder="KEY=VALUE"
                      aria-invalid={touched.env && !!envCheck.error || undefined}
                      aria-describedby={touched.env && envCheck.error ? "dialog-acp-env-err" : "dialog-acp-env-hint"}
                      onChange={e => setEnvStr(e.target.value)}
                      onBlur={() => markTouched("env")}
                    />
                    {touched.env && envCheck.error
                      ? <span className="field-error" id="dialog-acp-env-err">{envCheck.error}</span>
                      : <span className="field-hint" id="dialog-acp-env-hint">KEY=VALUE, one per line.</span>}
                  </div>

                  <div className="field-group">
                    <label className="field-header" htmlFor="dialog-proxy">Proxy</label>
                    <select id="dialog-proxy" className="field-select" value={proxy} disabled={isBusy} onChange={e => setProxy(e.target.value)}>
                      <ProxyOptions proxies={proxies} inherit custom={proxyMode(currentProxy, true) === "custom"} />
                    </select>
                  </div>

                  <details className="advanced-details" open={!!current?.favicon || !!faviconError}>
                    <summary>Advanced</summary>
                    <div className="field-group">
                      <label className="field-header" htmlFor="dialog-favicon">Favicon URL (optional)</label>
                      <input
                        id="dialog-favicon"
                        className="field-input"
                        type="text"
                        name="favicon"
                        value={favicon}
                        placeholder="https://example.com/favicon.ico"
                        aria-invalid={!!faviconError || undefined}
                        aria-describedby={faviconError ? "dialog-favicon-err" : undefined}
                        onChange={e => setFavicon(e.target.value)}
                        onBlur={() => markTouched("favicon")}
                      />
                      {faviconError && <span className="field-error" id="dialog-favicon-err">{faviconError}</span>}
                    </div>
                  </details>
                </>
              ) : (
                <>
                  <div className="field-group">
                    <label className="field-header" htmlFor="dialog-balance">Current balance in USD (optional)</label>
                    <input id="dialog-balance" className="field-input" type="number" step="any" min="0"
                      placeholder="No balance" value={balance} onChange={e => { setBalance(e.target.value); setBalanceEdited(true) }} />
                    <span className="connection-note" style={{whiteSpace:"normal"}}>Enter a new balance to start counting costs from now. Clear it to hide the balance in T3 Code.</span>
                  </div>
                  <div className="field-group">
                    <label className="field-header" htmlFor="dialog-url">Base URL</label>
                    <input
                      id="dialog-url"
                      className="field-input"
                      type="text"
                      name="url"
                      value={url}
                      placeholder="https://api.example.com/v1"
                      aria-invalid={touched.url && !!urlCheck.error || undefined}
                      aria-describedby={touched.url && urlCheck.error ? "dialog-url-err" : "dialog-url-hint"}
                      onChange={e => setUrl(e.target.value)}
                      onBlur={() => markTouched("url")}
                    />
                    {touched.url && urlCheck.error
                      ? <span className="field-error" id="dialog-url-err">{urlCheck.error}</span>
                      : urlCheck.preview && <span className="field-hint" id="dialog-url-hint">{urlCheck.preview}</span>}
                  </div>

                  <div className="field-group">
                    <label className="field-header" htmlFor="dialog-proxy">Proxy</label>
                    <select id="dialog-proxy" className="field-select" value={proxy} disabled={isBusy} onChange={e => setProxy(e.target.value)}>
                      <ProxyOptions proxies={proxies} inherit custom={proxyMode(currentProxy, true) === "custom"} />
                    </select>
                  </div>

                  <div className="field-group">
                    <label className="field-header" htmlFor="dialog-api-key">API key (optional)</label>
                    <input
                      id="dialog-api-key"
                      className="field-input"
                      type="password"
                      autoComplete="new-password"
                      name="api_key"
                      maxLength={8192}
                      disabled={removeKey}
                      value={apiKey}
                      placeholder={removeKey ? "Saved key will be removed on save" : current?.hasKey ? "Leave blank to keep saved key" : "Enter an API key"}
                      onChange={e => {
                        setApiKey(e.target.value)
                        if (e.target.value && removeKey) setRemoveKey(false)
                      }}
                    />
                  </div>

                  {current?.hasKey && (
                    <label className="remove-api-key">
                      <input
                        type="checkbox"
                        checked={removeKey}
                        onChange={e => {
                          setRemoveKey(e.target.checked)
                          if (e.target.checked) setApiKey("")
                        }}
                      />
                      Remove saved key
                    </label>
                  )}

                  {current?.hasKey && (
                    <p>Changing the base URL clears the saved key unless you enter a replacement.</p>
                  )}

                  <details className="advanced-details" open={!!current?.favicon || !!faviconError}>
                    <summary>Advanced</summary>
                    <div className="field-group">
                      <label className="field-header" htmlFor="dialog-favicon">Favicon URL (optional)</label>
                      <input
                        id="dialog-favicon"
                        className="field-input"
                        type="text"
                        name="favicon"
                        value={favicon}
                        placeholder="https://example.com/favicon.ico"
                        aria-invalid={!!faviconError || undefined}
                        aria-describedby={faviconError ? "dialog-favicon-err" : undefined}
                        onChange={e => setFavicon(e.target.value)}
                        onBlur={() => markTouched("favicon")}
                      />
                      {faviconError && <span className="field-error" id="dialog-favicon-err">{faviconError}</span>}
                    </div>
                  </details>
                </>
              )}
            </>
          )}
        </div>

        <div className="modal-foot">
          {!isBusy && formMissingHint && <span className="form-hint">{formMissingHint}</span>}
          <button
            type="button"
            className="btn"
            disabled={isBusy}
            title={isBusy ? "Please wait for the current action to finish" : undefined}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            aria-busy={isBusy || undefined}
            title={isBusy ? pendingLabel : formMissingHint || undefined}
            className={dialog.action === "delete" ? "btn btn-danger" : "btn btn-primary"}
          >
            {isBusy ? <><Spinner />{pendingLabel}</> : dialog.action === "delete" ? "Remove" : "Save"}
          </button>
        </div>
      </form>
    </div>
  )
}

function RoutingSettings({
  endpoints,
  saved,
  rules,
  disabledModels,
  autoRank,
  apiMetrics,
  onAutoRank,
  onResetMetrics,
  save,
  openAPIs,
}: {
  endpoints: Connection[]
  saved: Priorities
  rules: Rule[]
  disabledModels: Record<string, string[]>
  autoRank: boolean
  apiMetrics?: Record<string, ApiMetric>
  onAutoRank: (enabled: boolean) => Promise<void>
  onResetMetrics: () => Promise<void>
  save: (priorities: Priorities) => Promise<void>
  openAPIs: () => void
}) {
  const [pendingClient, setPendingClient] = useState<keyof Priorities>()
  const [pendingPriorities, setPendingPriorities] = useState<Priorities>()
  const [pendingRank, setPendingRank] = useState<"mode" | "reset">()
  const [pendingRankValue, setPendingRankValue] = useState<boolean>()
  const [rankStatus, setRankStatus] = useState<{ text: string; kind: "ok" | "error" | "saving" }>()
  const [statusByClient, setStatusByClient] = useState<Partial<Record<keyof Priorities, { text: string; kind: "ok" | "error" | "saving" }>>>({})
  const timers = useRef<Partial<Record<keyof Priorities | "ranking", number>>>({})
  const clients = ["codex", "claude"] as const
  const endpointReady = (c: Connection) => c.provider === "acp" || ((c.provider === "openai" || c.provider === "anthropic") && c.hasKey)
  const eligibleEndpoints = endpoints.filter(endpointReady)
  const metricsRecorded = hasAnyMetrics(endpoints, apiMetrics)

  useEffect(() => () => {
    Object.values(timers.current).forEach(t => window.clearTimeout(t))
  }, [])

  async function chooseRanking(enabled: boolean) {
    if (pendingRank || autoRank === enabled) return
    setPendingRank("mode")
    setPendingRankValue(enabled)
    setRankStatus({ text: "Saving…", kind: "saving" })
    try {
      await onAutoRank(enabled)
      setRankStatus({ text: "Saved", kind: "ok" })
      window.clearTimeout(timers.current.ranking)
      timers.current.ranking = window.setTimeout(() => {
        setRankStatus(prev => (prev?.kind === "ok" ? undefined : prev))
      }, 2500)
    } catch (e) {
      setRankStatus({ text: formatError(e, "update API ranking mode"), kind: "error" })
    } finally {
      setPendingRank(undefined)
      setPendingRankValue(undefined)
    }
  }

  async function handleResetStats() {
    if (pendingRank) return
    setPendingRank("reset")
    setRankStatus({ text: "Resetting…", kind: "saving" })
    try {
      await onResetMetrics()
      setRankStatus({ text: "Stats reset", kind: "ok" })
      window.clearTimeout(timers.current.ranking)
      timers.current.ranking = window.setTimeout(() => {
        setRankStatus(prev => (prev?.kind === "ok" ? undefined : prev))
      }, 2500)
    } catch (e) {
      setRankStatus({ text: formatError(e, "reset API speed stats"), kind: "error" })
    } finally {
      setPendingRank(undefined)
    }
  }

  async function choose(client: keyof Priorities, first: boolean) {
    if (pendingClient || saved[client] === first) return
    const next = { ...saved, [client]: first }
    setPendingClient(client)
    setPendingPriorities(next)
    setStatusByClient(prev => ({ ...prev, [client]: { text: "Saving…", kind: "saving" } }))
    try {
      await save(next)
      setStatusByClient(prev => ({ ...prev, [client]: { text: "Saved", kind: "ok" } }))
      window.clearTimeout(timers.current[client])
      timers.current[client] = window.setTimeout(() => {
        setStatusByClient(prev => {
          if (prev[client]?.kind !== "ok") return prev
          const copy = { ...prev }
          delete copy[client]
          return copy
        })
      }, 2500)
    } catch (e) {
      setStatusByClient(prev => ({
        ...prev,
        [client]: { text: formatError(e, "save your preference"), kind: "error" },
      }))
    } finally {
      setPendingClient(undefined)
      setPendingPriorities(undefined)
    }
  }

  return (
    <section className="routing">
      <div className="routing-heading">
        <h2>Request routing</h2>
        <button type="button" className="btn" onClick={openAPIs}>Manage APIs</button>
      </div>
      <p>Choose the source VibeRouter uses for each request.</p>
      <div className="directory-list">
        {clients.map(client => {
          const eligible = endpoints.filter(endpointReady)
          const catalogs = rules.filter(r => r.catalog && eligible.some(c => c.id === r.endpoint))
          const models = new Set(catalogs.flatMap(rule =>
            (rule.catalog ?? []).map(modelKey).filter(id => !disabledModels?.[rule.endpoint]?.includes(id)),
          ))
          const selected = (pendingPriorities ?? saved)[client] ?? false
          const state = statusByClient[client]
          return (
            <section className="connection source-priority" key={client}>
              <div className="routing-heading">
                <div className="card-id">
                  <Icon p={client} />
                  <b>{names[client]}</b>
                  {state?.kind === "ok" && <span className="status-ok-pill" role="status">{state.text}</span>}
                  {state?.kind === "saving" && <span className="page-meta" role="status">{state.text}</span>}
                </div>
                <div className="source-options" role="group" aria-label={names[client] + " source priority"}>
                  {[false, true].map(first => {
                    const isSavingThis = pendingClient === client && pendingPriorities?.[client] === first
                    return (
                      <button
                        key={String(first)}
                        type="button"
                        disabled={!!pendingClient}
                        aria-pressed={selected === first}
                        aria-busy={isSavingThis || undefined}
                        title={pendingClient ? "Saving preference" : undefined}
                        onClick={() => choose(client, first)}
                      >
                        {isSavingThis && <Spinner />}
                        {first ? "API only" : "Subscription first"}
                      </button>
                    )
                  })}
                </div>
              </div>
              <p>
                {selected
                  ? "Try saved API endpoints that offer the requested model."
                  : "Try the signed-in subscription first, then saved API endpoints that offer the model."}
              </p>
              <span className="connection-note">
                {eligible.length
                  ? `${eligible.length} compatible ${eligible.length === 1 ? "endpoint" : "endpoints"} ready · ${models.size} model IDs indexed`
                  : "Save a key for an OpenAI- or Anthropic-compatible endpoint, or add an ACP agent, in APIs."}
              </span>
              {state?.kind === "error" && (
                <div className="alert-error inline-feedback" role="alert">{state.text}</div>
              )}
            </section>
          )
        })}
        <section className="connection source-priority">
          <div className="routing-heading">
            <div className="card-id">
              <b>API endpoint ranking</b>
              {rankStatus?.kind === "ok" && <span className="status-ok-pill" role="status">{rankStatus.text}</span>}
              {rankStatus?.kind === "saving" && <span className="page-meta" role="status">{rankStatus.text}</span>}
            </div>
            <div className="setting-actions">
              <div className="source-options" role="group" aria-label="API endpoint ranking mode">
                {[true, false].map(enabled => {
                  const selected = pendingRank === "mode" && pendingRankValue !== undefined ? pendingRankValue : autoRank
                  const isSavingThis = pendingRank === "mode" && pendingRankValue === enabled
                  return (
                    <button
                      key={String(enabled)}
                      type="button"
                      disabled={!!pendingRank}
                      aria-pressed={selected === enabled}
                      aria-busy={isSavingThis || undefined}
                      onClick={() => chooseRanking(enabled)}
                    >
                      {isSavingThis && <Spinner />}
                      {enabled ? "Fastest first" : "Manual order"}
                    </button>
                  )
                })}
              </div>
              {metricsRecorded && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!!pendingRank}
                  aria-busy={pendingRank === "reset" || undefined}
                  onClick={handleResetStats}
                >
                  {pendingRank === "reset" ? <Spinner /> : <RotateCcw size={13} />}
                  Reset stats
                </button>
              )}
            </div>
          </div>
          <p>
            Favorite endpoints are always tried first.{" "}
            {autoRank
              ? "Remaining endpoints are ranked automatically by smoothed response speed and reliability, with failing endpoints temporarily demoted."
              : "Remaining endpoints are tried in your manual order from the APIs page."}
          </p>
          {eligibleEndpoints.length > 0 ? (
            <div className="rank-preview" aria-label="Current effective endpoint order">
              {eligibleEndpoints.map((c, idx) => {
                const metric = apiMetrics?.[c.id]
                const rank = metric?.rank ?? idx + 1
                const detail = metric?.degraded
                  ? "Degraded"
                  : metric?.ewmaMs != null
                    ? formatLatency(metric.ewmaMs)
                    : null
                return (
                  <React.Fragment key={c.id}>
                    {idx > 0 && <span className="rank-preview-sep" aria-hidden="true">·</span>}
                    <span className="rank-preview-item">
                      <span className="rank-preview-num">#{rank}</span>
                      {c.favorite && <Star size={11} fill="currentColor" className="rank-preview-star" aria-label="Favorite" />}
                      <span>{c.label}</span>
                      {detail && <span className={"rank-preview-metric" + (metric?.degraded ? " degraded" : "")}>({detail})</span>}
                    </span>
                  </React.Fragment>
                )
              })}
            </div>
          ) : (
            <span className="connection-note">Save a key for an OpenAI- or Anthropic-compatible endpoint, or add an ACP agent, in APIs.</span>
          )}
          {rankStatus?.kind === "error" && (
            <div className="alert-error inline-feedback" role="alert">{rankStatus.text}</div>
          )}
        </section>
      </div>
      <p>API requests use the endpoint’s billing. VibeRouter tries other matching endpoints if a provider fails before a response starts.</p>
    </section>
  )
}

function formatLastPing(t: number, now: number): string {
  const diff = now - t
  if (diff < 60_000) return "just now"
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return when(t)
}

function LimitsSettings({ data, accounts, updated, save }: {
  data: Snapshot
  accounts: Connection[]
  updated: number
  save: (autoStartLimits: Record<string, boolean>) => Promise<void>
}) {
  const saved = data.autoStartLimits ?? {}
  const runtimeMap = data.autoStartStatus ?? {}
  const [pendingId, setPendingId] = useState<string>()
  const [pendingLimits, setPendingLimits] = useState<Record<string, boolean>>()
  const [statusById, setStatusById] = useState<Record<string, { text: string; kind: "ok" | "error" | "saving" }>>({})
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
    <section className="routing">
      <div className="routing-heading">
        <h2>Auto-start 5-hour limits</h2>
        {accounts.length >= 2 && (
          <button
            type="button"
            className="btn"
            disabled={!!pendingId}
            aria-busy={pendingId === "all" || undefined}
            title={pendingId ? "Saving auto-start limits" : undefined}
            onClick={toggleAll}
          >
            {pendingId === "all" && <Spinner />}
            {allEnabled ? "Disable all" : "Enable all"}
          </button>
        )}
      </div>
      <p>Automatically send a small “ping” message when a 5-hour limit resets to start the next window.</p>
      <div className="directory-list">
        {accounts.length === 0 ? (
          <section className="connection source-priority">
            <span className="connection-note">No subscription CLI accounts connected yet.</span>
          </section>
        ) : accounts.map(account => {
          const selected = (pendingLimits ?? saved)[account.id] === true
          const state = statusById[account.id]
          const runtime = runtimeMap[account.id]
          const isPinging = selected && runtime?.state === "pinging"
          const errorMessage = state?.kind === "error"
            ? state.text
            : selected && runtime?.state === "error" && runtime.error
              ? runtime.error
              : ""
          return (
            <section className="connection source-priority" key={account.id}>
              <div className="routing-heading">
                <div className="card-id">
                  <Icon p={account.provider} />
                  <b>{names[account.provider]} · {account.label}</b>
                  {state?.kind === "ok" && <span className="status-ok-pill" role="status">{state.text}</span>}
                  {state?.kind === "saving" && <span className="page-meta" role="status">{state.text}</span>}
                  {state?.kind !== "saving" && state?.kind !== "ok" && isPinging && (
                    <span className="page-meta loading-status-text" role="status"><Spinner /> Pinging…</span>
                  )}
                </div>
                <div
                  className="source-options"
                  role="group"
                  aria-label={`${names[account.provider]} ${account.label} auto-start limits`}
                >
                  {[false, true].map(value => {
                    const isSavingThis = pendingId === account.id && pendingLimits?.[account.id] === value
                    return (
                      <button
                        key={String(value)}
                        type="button"
                        disabled={!!pendingId}
                        aria-pressed={selected === value}
                        aria-busy={isSavingThis || undefined}
                        title={pendingId ? "Saving auto-start limits" : undefined}
                        onClick={() => choose(account.id, value)}
                      >
                        {isSavingThis && <Spinner />}
                        {value ? "On" : "Off"}
                      </button>
                    )
                  })}
                </div>
              </div>
              <p>
                {selected
                  ? "Sends “ping” through the CLI when the 5-hour limit resets."
                  : "Off — the 5-hour window starts on your next message."}
              </p>
              <span className="connection-note">{accountNote(account)}</span>
              {errorMessage && (
                <div className="alert-error inline-feedback" role="alert">{errorMessage}</div>
              )}
            </section>
          )
        })}
      </div>
      <p>Pings use each account’s subscription directly (bypassing API routing) and skip signed-out or weekly-limited accounts.</p>
    </section>
  )
}

function LogSettingsPanel({
  settings,
  endpoints,
  logCount,
  save,
  clearLogs,
  openAPIs,
}: {
  settings: LogSettings
  endpoints: Connection[]
  logCount: number
  save: (next: LogSettings) => Promise<void>
  clearLogs: () => Promise<void>
  openAPIs: () => void
}) {
  type SectionKey = "general" | "types" | "providers" | "apis" | "paths"
  const [pendingKey, setPendingKey] = useState<string>()
  const [statusBySection, setStatusBySection] = useState<Partial<Record<SectionKey, { text: string; kind: "ok" | "error" | "saving" }>>>({})
  const [draftMax, setDraftMax] = useState(String(settings.maxEntries))
  const [maxError, setMaxError] = useState("")
  const [pathInput, setPathInput] = useState("")
  const [pathError, setPathError] = useState("")
  const timers = useRef<Partial<Record<SectionKey, number>>>({})

  useEffect(() => {
    setDraftMax(String(settings.maxEntries))
    setMaxError("")
  }, [settings.maxEntries])

  useEffect(() => () => {
    Object.values(timers.current).forEach(t => window.clearTimeout(t))
  }, [])

  function setSectionStatus(section: SectionKey, text: string, kind: "ok" | "error" | "saving") {
    setStatusBySection(prev => ({ ...prev, [section]: { text, kind } }))
    window.clearTimeout(timers.current[section])
    if (kind === "ok") {
      timers.current[section] = window.setTimeout(() => {
        setStatusBySection(prev => {
          if (prev[section]?.kind !== "ok") return prev
          const copy = { ...prev }
          delete copy[section]
          return copy
        })
      }, 2500)
    }
  }

  async function apply(key: string, section: SectionKey, next: LogSettings, okText = "Saved") {
    if (pendingKey) return
    setPendingKey(key)
    setSectionStatus(section, "Saving…", "saving")
    try {
      await save(next)
      setSectionStatus(section, okText, "ok")
    } catch (e) {
      setSectionStatus(section, formatError(e, "save log settings"), "error")
    } finally {
      setPendingKey(undefined)
    }
  }

  async function handleClearLogs() {
    if (pendingKey || logCount === 0) return
    setPendingKey("clear-logs")
    setSectionStatus("general", "Clearing…", "saving")
    try {
      await clearLogs()
      setSectionStatus("general", "Logs cleared", "ok")
    } catch (e) {
      setSectionStatus("general", formatError(e, "clear request logs"), "error")
    } finally {
      setPendingKey(undefined)
    }
  }

  function handleResetDefaults() {
    if (pendingKey || isDefaultLogSettings(settings)) return
    void apply("reset", "general", mergeLogSettings(DEFAULT_LOG_SETTINGS), "Defaults restored")
  }

  function handleApplyCustomMax(e: React.FormEvent) {
    e.preventDefault()
    if (pendingKey) return
    const trimmed = draftMax.trim()
    if (!/^\d+$/.test(trimmed)) {
      setMaxError("Enter a whole number between 10 and 2000.")
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed < 10 || parsed > 2000) {
      setMaxError("History limit must be between 10 and 2000.")
      return
    }
    setMaxError("")
    if (parsed === settings.maxEntries) return
    void apply("max-custom", "general", { ...settings, maxEntries: parsed })
  }

  function toggleProvider(provider: string, ignore: boolean) {
    const has = settings.ignoredProviders.includes(provider)
    if (has === ignore) return
    const ignoredProviders = ignore
      ? [...settings.ignoredProviders, provider]
      : settings.ignoredProviders.filter(p => p !== provider)
    void apply(`provider:${provider}:${ignore}`, "providers", { ...settings, ignoredProviders })
  }

  function toggleApi(id: string, ignore: boolean) {
    const has = settings.ignoredApis.includes(id)
    if (has === ignore) return
    const ignoredApis = ignore
      ? [...settings.ignoredApis, id]
      : settings.ignoredApis.filter(item => item !== id)
    void apply(`api:${id}:${ignore}`, "apis", { ...settings, ignoredApis })
  }

  function handleAddPath(e: React.FormEvent) {
    e.preventDefault()
    if (pendingKey) return
    const err = validateIgnoredPath(pathInput, settings.ignoredPaths)
    if (err) {
      setPathError(err)
      return
    }
    const cleaned = pathInput.trim()
    setPathError("")
    setPathInput("")
    void apply("path-add", "paths", { ...settings, ignoredPaths: [...settings.ignoredPaths, cleaned] })
  }

  function handleRemovePath(path: string) {
    if (pendingKey) return
    setPathError("")
    void apply("path-rm:" + path, "paths", {
      ...settings,
      ignoredPaths: settings.ignoredPaths.filter(item => item !== path),
    })
  }

  function renderSectionStatus(section: SectionKey) {
    const status = statusBySection[section]
    if (!status) return null
    if (status.kind === "ok") return <span className="status-ok-pill" role="status">{status.text}</span>
    if (status.kind === "saving") return <span className="page-meta loading-status-text" role="status"><Spinner />{status.text}</span>
    return null
  }

  function renderSectionError(section: SectionKey) {
    const status = statusBySection[section]
    if (status?.kind !== "error") return null
    return <div className="alert-error inline-feedback" role="alert">{status.text}</div>
  }

  const maxPresets = [50, 200, 500, 1000] as const
  const statusOptions: { value: LogStatusFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "errors", label: "Errors only" },
    { value: "success", label: "Success only" },
  ]
  const requestTypes: {
    key: "logRequests" | "logCountTokens" | "logModels" | "logSubscriptions"
    title: string
    desc: string
  }[] = [
    {
      key: "logRequests",
      title: "Model requests",
      desc: "Relayed /v1/chat/completions, /v1/responses, and /v1/messages calls.",
    },
    {
      key: "logCountTokens",
      title: "Token counts",
      desc: "/v1/messages/count_tokens requests.",
    },
    {
      key: "logModels",
      title: "Model catalog",
      desc: "/v1/models listings and background model refreshes.",
    },
    {
      key: "logSubscriptions",
      title: "Subscriptions",
      desc: "Direct Claude Code and ChatGPT subscription traffic.",
    },
  ]
  const providerRows: { id: "claude" | "codex" | "openai" | "anthropic" | "acp"; title: string; desc: string }[] = [
    { id: "claude", title: "Claude Code", desc: "Direct Claude subscription requests" },
    { id: "codex", title: "Codex", desc: "Direct ChatGPT subscription requests" },
    { id: "openai", title: "OpenAI APIs", desc: "All OpenAI-compatible API endpoints and catalog" },
    { id: "anthropic", title: "Anthropic APIs", desc: "All Anthropic-compatible API endpoints and catalog" },
    { id: "acp", title: "ACP agents", desc: "Local ACP agent endpoints and catalog" },
  ]
  const dimClass = !settings.enabled ? " log-settings-dim" : ""

  return (
    <section className="routing log-settings">
      <div className="log-settings-section">
        <div className="routing-heading">
          <div className="card-id">
            <h2>Request logs</h2>
            {renderSectionStatus("general")}
          </div>
          <div className="setting-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={logCount === 0 || !!pendingKey}
              aria-busy={pendingKey === "clear-logs" || undefined}
              onClick={() => void handleClearLogs()}
            >
              {pendingKey === "clear-logs" ? <><Spinner />Clearing…</> : <><Trash2 size={13} />Clear logs</>}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={isDefaultLogSettings(settings) || !!pendingKey}
              aria-busy={pendingKey === "reset" || undefined}
              onClick={handleResetDefaults}
            >
              {pendingKey === "reset" ? <Spinner /> : <RotateCcw size={13} />}
              Reset defaults
            </button>
          </div>
        </div>
        <p>Control which incoming requests are kept in memory for the Logs view.</p>
        {renderSectionError("general")}
        <div className="directory-list">
          <section className="connection source-priority log-option-row">
            <div className="routing-heading">
              <div className="log-row-copy">
                <b>Request logging</b>
                <span className="connection-note">
                  {settings.enabled
                    ? "New requests matching your filters are recorded in memory."
                    : "Paused — existing entries remain visible until cleared."}
                </span>
              </div>
              <div className="source-options" role="group" aria-label="Request logging">
                {[true, false].map(value => {
                  const isSavingThis = pendingKey === "enabled:" + String(value)
                  return (
                    <button
                      key={String(value)}
                      type="button"
                      disabled={!!pendingKey}
                      aria-pressed={settings.enabled === value}
                      aria-busy={isSavingThis || undefined}
                      onClick={() => {
                        if (settings.enabled === value) return
                        void apply("enabled:" + String(value), "general", { ...settings, enabled: value })
                      }}
                    >
                      {isSavingThis && <Spinner />}
                      {value ? "On" : "Off"}
                    </button>
                  )
                })}
              </div>
            </div>
          </section>

          <section className="connection source-priority log-option-row">
            <div className="routing-heading">
              <div className="log-row-copy">
                <b>Status codes</b>
                <span className="connection-note">
                  {settings.statusFilter === "errors"
                    ? "Only record error responses (HTTP 400 and above)."
                    : settings.statusFilter === "success"
                      ? "Only record successful responses (HTTP below 400)."
                      : "Record all HTTP status codes."}
                </span>
              </div>
              <div className="source-options" role="group" aria-label="Logged status codes">
                {statusOptions.map(opt => {
                  const isSavingThis = pendingKey === "status:" + opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={!!pendingKey}
                      aria-pressed={settings.statusFilter === opt.value}
                      aria-busy={isSavingThis || undefined}
                      onClick={() => {
                        if (settings.statusFilter === opt.value) return
                        void apply("status:" + opt.value, "general", { ...settings, statusFilter: opt.value })
                      }}
                    >
                      {isSavingThis && <Spinner />}
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>
          </section>

          <section className="connection source-priority log-option-row">
            <div className="routing-heading">
              <div className="log-row-copy">
                <b>History limit</b>
                <span className="connection-note">Keep 10 to 2,000 most recent entries in memory.</span>
              </div>
              <div className="log-limit-controls">
                <div className="source-options" role="group" aria-label="History limit presets">
                  {maxPresets.map(preset => {
                    const isSavingThis = pendingKey === "max:" + preset
                    return (
                      <button
                        key={preset}
                        type="button"
                        disabled={!!pendingKey}
                        aria-pressed={settings.maxEntries === preset}
                        aria-busy={isSavingThis || undefined}
                        onClick={() => {
                          setMaxError("")
                          if (settings.maxEntries === preset) return
                          void apply("max:" + preset, "general", { ...settings, maxEntries: preset })
                        }}
                      >
                        {isSavingThis && <Spinner />}
                        {preset}
                      </button>
                    )
                  })}
                </div>
                <form className="log-limit-custom" noValidate onSubmit={handleApplyCustomMax}>
                  <input
                    type="number"
                    min={10}
                    max={2000}
                    step={1}
                    aria-label="Custom history limit"
                    className="field-input log-limit-input"
                    disabled={!!pendingKey}
                    value={draftMax}
                    aria-invalid={!!maxError || undefined}
                    onChange={e => {
                      setDraftMax(e.target.value)
                      if (maxError) setMaxError("")
                    }}
                  />
                  <button
                    type="submit"
                    className="btn btn-sm"
                    disabled={!!pendingKey || draftMax.trim() === String(settings.maxEntries)}
                    aria-busy={pendingKey === "max-custom" || undefined}
                  >
                    {pendingKey === "max-custom" ? <Spinner /> : "Apply"}
                  </button>
                </form>
              </div>
            </div>
            {maxError && <span className="field-error">{maxError}</span>}
          </section>
        </div>
      </div>

      <div className="log-settings-section">
        <div className="routing-heading">
          <div className="card-id">
            <h2>What to log</h2>
            {renderSectionStatus("types")}
          </div>
          {!settings.enabled && <span className="page-meta">Applied when logging resumes</span>}
        </div>
        {renderSectionError("types")}
        <div className={"directory-list" + dimClass}>
          {requestTypes.map(item => {
            const enabled = settings[item.key]
            return (
              <section className="connection source-priority log-option-row" key={item.key}>
                <div className="routing-heading">
                  <div className="log-row-copy">
                    <b>{item.title}</b>
                    <span className="connection-note">{item.desc}</span>
                  </div>
                  <div className="source-options" role="group" aria-label={item.title}>
                    {[true, false].map(val => {
                      const key = `type:${item.key}:${val}`
                      const isSavingThis = pendingKey === key
                      return (
                        <button
                          key={String(val)}
                          type="button"
                          disabled={!!pendingKey}
                          aria-pressed={enabled === val}
                          aria-busy={isSavingThis || undefined}
                          onClick={() => {
                            if (enabled === val) return
                            void apply(key, "types", { ...settings, [item.key]: val })
                          }}
                        >
                          {isSavingThis && <Spinner />}
                          {val ? "Log" : "Ignore"}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </section>
            )
          })}
        </div>
      </div>

      <div className="log-settings-section">
        <div className="routing-heading">
          <div className="card-id">
            <h2>Providers to ignore</h2>
            {renderSectionStatus("providers")}
          </div>
        </div>
        <p>Exclude all requests from specific provider sources.</p>
        {renderSectionError("providers")}
        <div className={"directory-list" + dimClass}>
          {providerRows.map(row => {
            const ignored = settings.ignoredProviders.includes(row.id)
            return (
              <section className="connection source-priority log-option-row" key={row.id}>
                <div className="routing-heading">
                  <div className="card-id">
                    <Icon p={row.id} />
                    <div className="log-row-copy">
                      <b>{row.title}</b>
                      <span className="connection-note">{row.desc}</span>
                    </div>
                  </div>
                  <div className="source-options" role="group" aria-label={`${row.title} logging`}>
                    {[false, true].map(ignore => {
                      const key = `provider:${row.id}:${ignore}`
                      const isSavingThis = pendingKey === key
                      return (
                        <button
                          key={key}
                          type="button"
                          disabled={!!pendingKey}
                          aria-pressed={ignored === ignore}
                          aria-busy={isSavingThis || undefined}
                          onClick={() => toggleProvider(row.id, ignore)}
                        >
                          {isSavingThis && <Spinner />}
                          {ignore ? "Ignore" : "Log"}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </section>
            )
          })}
        </div>
      </div>

      <div className="log-settings-section">
        <div className="routing-heading">
          <div className="card-id">
            <h2>API endpoints to ignore</h2>
            {renderSectionStatus("apis")}
          </div>
          {endpoints.length > 0 && (
            <button type="button" className="btn btn-sm" onClick={openAPIs}>Manage APIs</button>
          )}
        </div>
        <p>Exclude requests sent to individual API endpoints.</p>
        {renderSectionError("apis")}
        <div className={"directory-list" + dimClass}>
          {endpoints.length === 0 ? (
            <section className="connection source-priority log-option-row">
              <div className="log-empty-row">
                <span className="connection-note">No API endpoints configured yet.</span>
                <button type="button" className="btn btn-sm" onClick={openAPIs}>Open APIs</button>
              </div>
            </section>
          ) : endpoints.map(endpoint => {
            const ignored = settings.ignoredApis.includes(endpoint.id)
            const ignoredByProvider = settings.ignoredProviders.includes(endpoint.provider)
            return (
              <section className="connection source-priority log-option-row" key={endpoint.id}>
                <div className="routing-heading">
                  <div className="card-id">
                    <EndpointIcon endpoint={endpoint} />
                    <div className="log-row-copy">
                      <div className="log-row-title">
                        <b>{endpoint.label}</b>
                        {ignoredByProvider && (
                          <span className="log-muted-pill">Ignored by provider rule</span>
                        )}
                      </div>
                      <span className="connection-note">{endpoint.url || `${names[endpoint.provider]} compatible API`}</span>
                    </div>
                  </div>
                  <div className="source-options" role="group" aria-label={`${endpoint.label} logging`}>
                    {[false, true].map(ignore => {
                      const key = `api:${endpoint.id}:${ignore}`
                      const isSavingThis = pendingKey === key
                      return (
                        <button
                          key={String(ignore)}
                          type="button"
                          disabled={!!pendingKey}
                          aria-pressed={ignored === ignore}
                          aria-busy={isSavingThis || undefined}
                          onClick={() => toggleApi(endpoint.id, ignore)}
                        >
                          {isSavingThis && <Spinner />}
                          {ignore ? "Ignore" : "Log"}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </section>
            )
          })}
        </div>
      </div>

      <div className="log-settings-section">
        <div className="routing-heading">
          <div className="card-id">
            <h2>Ignored paths</h2>
            {renderSectionStatus("paths")}
          </div>
          <span className="page-meta">{settings.ignoredPaths.length} / 50</span>
        </div>
        <p>Skip requests matching exact paths or prefix wildcards ending with <code>*</code>.</p>
        {renderSectionError("paths")}
        <div className={"directory-list" + dimClass}>
          <section className="connection source-priority log-option-row">
            <form className="log-path-form" noValidate onSubmit={handleAddPath}>
              <input
                type="text"
                className="field-input"
                placeholder="/v1/messages/count_tokens or /v1/chat/*"
                aria-label="Path to ignore"
                maxLength={200}
                disabled={!!pendingKey}
                value={pathInput}
                aria-invalid={!!pathError || undefined}
                aria-describedby={pathError ? "ignored-path-error" : undefined}
                onChange={e => {
                  setPathInput(e.target.value)
                  if (pathError) setPathError("")
                }}
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!!pendingKey || !pathInput.trim()}
                aria-busy={pendingKey === "path-add" || undefined}
              >
                {pendingKey === "path-add" ? <><Spinner />Adding…</> : <><Plus size={15} />Add</>}
              </button>
            </form>
            {pathError && <span className="field-error inline-feedback" id="ignored-path-error">{pathError}</span>}
            {settings.ignoredPaths.length > 0 ? (
              <div className="log-path-chips" aria-label="Currently ignored paths">
                {settings.ignoredPaths.map(path => (
                  <span className="log-path-chip" key={path}>
                    <code>{path}</code>
                    <button
                      type="button"
                      className="log-path-chip-remove"
                      disabled={!!pendingKey}
                      aria-label={`Remove ignored path ${path}`}
                      onClick={() => handleRemovePath(path)}
                    >
                      <X size={13} />
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <span className="connection-note log-path-empty">No ignored paths configured.</span>
            )}
          </section>
        </div>
      </div>
    </section>
  )
}

function T3UsageSettings({ data, updated }: { data: Snapshot; updated: number }) {
  const baseUrl = location.origin
  const now = updated || Date.now()
  const hasGroupQuota = (c: Connection, provider: "agy" | "acp") =>
    c.provider === provider &&
    (data.accountGroups?.[c.id] ?? []).some(group =>
      group.buckets.some(bucket => !bucket.disabled && bucket.remaining_fraction != null),
    )
  const activeHttp = data.connections.filter(c =>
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
      ].filter(Boolean).join(", ")})`
    : ""
  const httpUrl = `${baseUrl}/quota.json`
  const agyFilterUrl = `${httpUrl}?provider=agy,acp,openai,anthropic`
  const sshSnippet = `ssh -N -L 127.0.0.1:${data.port}:127.0.0.1:${data.port} user@server`

  return (
    <section className="routing">
      <div className="routing-heading">
        <h2>T3 Code usage providers</h2>
      </div>
      <p>
        Connect VibeRouter in <strong>T3 Code → Settings → Providers → Usage providers</strong> to monitor account limits alongside your sessions.
      </p>
      <div className="directory-list">
        <section className="connection source-priority">
          <div className="routing-heading">
            <div className="card-id">
              <b>HTTP quota source</b>
              <span className="status-ok-pill">Recommended</span>
            </div>
            <span className="page-meta">+ Add HTTP source</span>
          </div>
          <div style={{ display: "grid", gap: 10 }}>
            <p>
              Shows every tracked quota in VibeRouter: <strong>Codex</strong> (5-hour &amp; weekly), <strong>Claude Code</strong> (5-hour &amp; weekly), <strong>Antigravity</strong> (all native quota groups plus manual readings), <strong>ACP</strong> agents (usage limits), and custom APIs with a balance.
            </p>
            <CodeBlock code={httpUrl} />
            <span className="connection-note" style={{ whiteSpace: "normal" }}>
              {activeHttp.length} {profileWord(activeHttp.length)} with active quota readings{httpBreakdown} · {balanceCount} API balances
            </span>
            <p>
              {data.relayTokenRequired
                ? <>Enter your server&apos;s <code>VIBEROUTER_TOKEN</code> in the <strong>Bearer token</strong> field.</>
                : <>Leave <strong>Bearer token</strong> blank (<code>VIBEROUTER_TOKEN</code> is not set).</>}
            </p>
          </div>
        </section>
        <section className="connection source-priority">
          <div className="routing-heading">
            <div className="card-id">
              <b>Usage hub</b>
            </div>
            <span className="page-meta">+ Add hub</span>
          </div>
          <div style={{ display: "grid", gap: 10 }}>
            <p>
              Implements T3 Code&apos;s CLIProxyAPI hub protocol (<code>/v0/management/auth-files</code> and <code>/v0/management/api-call</code>) for pooled <strong>Codex</strong> and <strong>Claude Code</strong> accounts.
            </p>
            <CodeBlock code={baseUrl} />
            <span className="connection-note" style={{ whiteSpace: "normal" }}>
              {hubCount} Codex &amp; Claude Code {profileWord(hubCount)} with active quota readings
            </span>
            <p>
              {data.relayTokenRequired
                ? <>Enter your server&apos;s <code>VIBEROUTER_TOKEN</code> as the <strong>Management key</strong>.</>
                : <>Enter any non-empty value (e.g. <code>viberouter</code>) as the <strong>Management key</strong> — T3 Code requires a non-empty key for hubs.</>}
            </p>
            <p>
              To include Antigravity, ACP agents, and API balances alongside the hub without duplicating Codex and Claude Code, also add <code>{agyFilterUrl}</code> via <strong>+ Add HTTP source</strong>{agyCount + acpCount ? ` (${agyCount + acpCount} active)` : ""}.
            </p>
          </div>
        </section>
      </div>
      {!data.localSetup && (
        <>
          <p>If VibeRouter runs on a server, open an SSH tunnel from your computer and keep it running before adding the URL above in T3 Code.</p>
          <CodeBlock code={sshSnippet} />
        </>
      )}
    </section>
  )
}

type ProbeFailure = {
  error: string
  status?: number
  url?: string
  ms?: number
  contentType?: string
  detail?: string
  body?: string
  truncated?: boolean
}
type ProbeResult = number | ProbeFailure

function formatProbeBody(body: string): string {
  const trimmed = body.trim()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2)
    } catch {
      return body
    }
  }
  return body
}

function formatProbeDiagnostics(modelId: string, failure: ProbeFailure): string {
  const lines: string[] = [`Model: ${modelId}`, `Error: ${failure.error}`]
  if (failure.detail) lines.push(`Detail: ${failure.detail}`)
  if (failure.status !== undefined) lines.push(`HTTP Status: ${failure.status}`)
  if (failure.ms !== undefined) lines.push(`Duration: ${failure.ms} ms`)
  if (failure.url) lines.push(`URL: POST ${failure.url}`)
  if (failure.contentType) lines.push(`Content-Type: ${failure.contentType}`)
  if (failure.body) {
    lines.push("", "Response body:", formatProbeBody(failure.body))
    if (failure.truncated) lines.push("(truncated)")
  }
  return lines.join("\n")
}

function endpointSlug(label: string, id: string): string {
  const slugify = (raw: string) =>
    raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  return slugify(label) || slugify(id)
}

function ModelTestSettingsPanel({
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

  useEffect(() => () => {
    window.clearTimeout(timer.current)
  }, [])

  async function apply(key: string, next: ModelTestSettings, okText = "Saved") {
    if (pendingKey) return
    setPendingKey(key)
    setStatus({ text: "Saving…", kind: "saving" })
    window.clearTimeout(timer.current)
    try {
      await save(next)
      setStatus({ text: okText, kind: "ok" })
      timer.current = window.setTimeout(() => {
        setStatus(prev => prev?.kind === "ok" ? undefined : prev)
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

  const presets = [3, 5, 6, 8, 10] as const

  return (
    <section className="routing log-settings">
      <div className="log-settings-section">
        <div className="routing-heading">
          <div className="card-id">
            <h2>Model testing</h2>
            <p className="subtitle">
              Choose how Test and Test all probe models on OpenAI- and Anthropic-compatible APIs.
            </p>
          </div>
          <div className="routing-heading-actions">
            {status?.kind === "ok" && <span className="status-ok-pill" role="status">{status.text}</span>}
            {status?.kind === "saving" && <span className="page-meta loading-status-text" role="status"><Spinner />{status.text}</span>}
          </div>
        </div>
        {status?.kind === "error" && <div className="alert-error inline-feedback" role="alert">{status.text}</div>}

        <div className="log-settings-card">
          <div className="log-setting-row">
            <div className="log-setting-copy">
              <strong>Test backend</strong>
              <p>
                Real CLI mode spawns an ephemeral, no-plugin <code>codex exec</code> with a custom
                endpoint config for OpenAI-compatible APIs, and <code>claude -p</code> for
                Anthropic-compatible APIs. Use this for providers that reject direct HTTP probes.
              </p>
            </div>
            <div className="segmented" role="group" aria-label="Model test backend">
              <button
                type="button"
                className={!settings.useCli ? "active" : ""}
                aria-pressed={!settings.useCli}
                disabled={pendingKey !== undefined}
                onClick={() => {
                  if (!settings.useCli) return
                  void apply("mode-direct", { ...settings, useCli: false })
                }}
              >
                Direct HTTP
              </button>
              <button
                type="button"
                className={settings.useCli ? "active" : ""}
                aria-pressed={settings.useCli}
                disabled={pendingKey !== undefined}
                onClick={() => {
                  if (settings.useCli) return
                  void apply("mode-cli", { ...settings, useCli: true })
                }}
              >
                Real CLI
              </button>
            </div>
          </div>

          <div className="log-setting-row">
            <div className="log-setting-copy">
              <strong>Parallel tests</strong>
              <p>
                Maximum models tested simultaneously when clicking Test all. Ephemeral CLI probes
                share per-endpoint config directories and disable retries, plugins, tools, and disk
                persistence to run 5–10 models in parallel cleanly.
              </p>
              {concurrencyError && <div className="alert-error inline-feedback" role="alert">{concurrencyError}</div>}
            </div>
            <div className="log-setting-controls">
              <div className="pill-row" role="group" aria-label="Parallel test presets">
                {presets.map(count => (
                  <button
                    key={count}
                    type="button"
                    className={"pill " + (settings.concurrency === count ? "active" : "")}
                    aria-pressed={settings.concurrency === count}
                    disabled={pendingKey !== undefined}
                    onClick={() => {
                      if (settings.concurrency === count) return
                      setConcurrencyError("")
                      void apply(`concurrency-${count}`, { ...settings, concurrency: count })
                    }}
                  >
                    {count}
                  </button>
                ))}
              </div>
              <form className="inline-number-form" onSubmit={handleApplyConcurrency}>
                <input
                  className="field-input"
                  type="number"
                  min={1}
                  max={16}
                  step={1}
                  aria-label="Custom parallel test count"
                  value={draftConcurrency}
                  onChange={e => { setDraftConcurrency(e.target.value); setConcurrencyError("") }}
                  style={{ width: "4.5rem" }}
                />
                <button
                  type="submit"
                  className="btn btn-sm"
                  disabled={pendingKey !== undefined}
                >
                  Apply
                </button>
              </form>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

function EndpointModels({ id, label, disabledModels, modelTestSettings, saveAvailability }: {
  id: string
  label: string
  disabledModels: string[]
  modelTestSettings: ModelTestSettings
  saveAvailability: (model: string, disabled: boolean) => Promise<void>
}) {
  const slug = endpointSlug(label, id)
  const cached = modelCache.get(id)
  const [result, setResult] = useState<{ models: Model[]; truncated: boolean } | undefined>(cached)
  const [loading, setLoading] = useState(!cached)
  const [elapsed, setElapsed] = useState(0)
  const [failure, setFailure] = useState("")
  const [attempt, retry] = useState(0)
  const [query, setQuery] = useState("")

  const [testingAll, setTestingAll] = useState(false)
  const [testingModels, setTestingModels] = useState<Set<string>>(() => new Set())
  const [stopped, setStopped] = useState(false)
  const [savingModel, setSavingModel] = useState<string>()
  const [availabilityError, setAvailabilityError] = useState("")
  const [checks, setChecks] = useState(new Map<string, ProbeResult>())
  const [expandedErrors, setExpandedErrors] = useState<Set<string>>(() => new Set())
  const allRun = useRef<AbortController | null>(null)
  const modelRuns = useRef(new Map<string, AbortController>())
  useEffect(() => () => {
    allRun.current?.abort()
    allRun.current = null
    for (const controller of modelRuns.current.values()) controller.abort()
    modelRuns.current.clear()
  }, [id])

  async function changeAvailability(model: string, disabled: boolean) {
    setSavingModel(modelKey(model))
    setAvailabilityError("")
    try {
      await saveAvailability(model, disabled)
    } catch (error) {
      setAvailabilityError(formatError(error, "save model availability"))
    } finally {
      setSavingModel(undefined)
    }
  }

  function stopModel(modelId: string) {
    const controller = modelRuns.current.get(modelId)
    if (!controller) return
    controller.abort()
    modelRuns.current.delete(modelId)
    setTestingModels(previous => {
      if (!previous.has(modelId)) return previous
      const next = new Set(previous)
      next.delete(modelId)
      return next
    })
    setStopped(true)
  }

  function stopTesting() {
    let aborted = false
    if (allRun.current) {
      allRun.current.abort()
      allRun.current = null
      setTestingAll(false)
      aborted = true
    }
    if (modelRuns.current.size > 0) {
      for (const controller of modelRuns.current.values()) controller.abort()
      modelRuns.current.clear()
      setTestingModels(new Set())
      aborted = true
    }
    if (aborted) setStopped(true)
  }

  async function probeModel(modelId: string, signal: AbortSignal): Promise<ProbeResult> {
    try {
      const response = await fetch("/api/models/" + encodeURIComponent(id) + "/test", {
        method: "POST",
        headers: { "X-VibeRouter": "dashboard", "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelId }),
        signal,
      })
      if (!response.ok) {
        const text = await response.text().catch(() => "")
        const trimmed = text.trim()
        if (trimmed.startsWith("{")) {
          try {
            const json = JSON.parse(trimmed)
            if (typeof json?.error === "string" && json.error.trim()) {
              return {
                error: json.error.trim(),
                status: typeof json.status === "number" ? json.status : undefined,
                url: typeof json.url === "string" ? json.url : undefined,
                ms: typeof json.ms === "number" ? json.ms : undefined,
                contentType: typeof json.content_type === "string" ? json.content_type : undefined,
                detail: typeof json.detail === "string" ? json.detail : undefined,
                body: typeof json.body === "string" ? json.body : undefined,
                truncated: json.truncated === true,
              }
            }
          } catch {
            // Fall through to plain text handling.
          }
        }
        return { error: trimmed || `Request failed (HTTP ${response.status}).` }
      }
      const data = await parseJson(response)
      if (typeof data?.ms !== "number") throw Error("Invalid test response")
      return data.ms
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Request failed" }
    }
  }

  function toggleError(modelId: string) {
    setExpandedErrors(previous => {
      const next = new Set(previous)
      if (next.has(modelId)) next.delete(modelId)
      else next.add(modelId)
      return next
    })
  }

  async function testModel(model: Model) {
    if (!result || testingAll || modelRuns.current.has(model.id)) return
    const controller = new AbortController()
    modelRuns.current.set(model.id, controller)
    setTestingModels(previous => new Set(previous).add(model.id))
    setStopped(false)
    setChecks(previous => {
      const next = new Map(previous)
      next.delete(model.id)
      return next
    })
    setExpandedErrors(previous => {
      if (!previous.has(model.id)) return previous
      const next = new Set(previous)
      next.delete(model.id)
      return next
    })
    try {
      const outcome = await probeModel(model.id, controller.signal)
      if (!controller.signal.aborted) setChecks(previous => new Map(previous).set(model.id, outcome))
    } finally {
      if (modelRuns.current.get(model.id) === controller) {
        modelRuns.current.delete(model.id)
        setTestingModels(previous => {
          if (!previous.has(model.id)) return previous
          const next = new Set(previous)
          next.delete(model.id)
          return next
        })
      }
    }
  }

  async function testAllModels() {
    if (!result || allRun.current || modelRuns.current.size > 0) return
    const controller = new AbortController()
    allRun.current = controller
    setTestingAll(true)
    setStopped(false)
    setChecks(new Map())
    setExpandedErrors(new Set())
    const queue = [...result.models]
    async function worker() {
      while (!controller.signal.aborted) {
        const model = queue.shift()
        if (!model) return
        const outcome = await probeModel(model.id, controller.signal)
        if (!controller.signal.aborted) setChecks(previous => new Map(previous).set(model.id, outcome))
      }
    }
    const concurrency = Math.max(1, Math.min(16, modelTestSettings.concurrency))
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
    if (allRun.current === controller) {
      allRun.current = null
      setTestingAll(false)
    }
  }

  const anyTesting = testingAll || testingModels.size > 0

  const passed = [...checks.values()].filter(value => typeof value === "number").length
  useEffect(() => {
    if (attempt === 0 && modelCache.has(id)) {
      setResult(modelCache.get(id))
      setLoading(false)
      setFailure("")
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setFailure("")
    setElapsed(0)
    const start = Date.now()
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000)

    void (async () => {
      try {
        const response = await fetch("/api/models/" + encodeURIComponent(id), {
          headers: { "X-VibeRouter": "dashboard" },
          cache: "no-store",
          signal: controller.signal,
        })
        if (!response.ok) throw Error(await readErrorBody(response, "load models"))
        const data = await parseJson(response)
        if (!data || !Array.isArray(data.models)) {
          throw Error("The endpoint returned an unexpected models payload.")
        }
        if (!controller.signal.aborted) {
          modelCache.set(id, data)
          setResult(data)
        }
      } catch (error) {
        if (!controller.signal.aborted) setFailure(formatError(error, "load models from endpoint"))
      } finally {
        window.clearInterval(timer)
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => {
      window.clearInterval(timer)
      controller.abort()
    }
  }, [id, attempt])

  const trimmedQuery = query.trim().toLowerCase()
  const found = result?.models.filter(model =>
    [model.id, model.display_name, model.owned_by].some(value => value?.toLowerCase().includes(trimmedQuery)),
  ) || []

  return (
    <div className="endpoint-models" aria-label="Available models">
      <div className="endpoint-models-head">
        <h3>{result ? `Models (${result.models.length})` : "Models"}</h3>
        {modelTestSettings.useCli && (
          <span className="pill active" title="Testing uses real CLI processes (codex / claude) with custom endpoint config">
            CLI mode · {modelTestSettings.concurrency}x
          </span>
        )}
        {result && result.models.length > 0 && (
          <>
            <span role="status">
              {stopped && "Testing stopped. "}
              {checks.size > 0 && `${passed} passed, ${checks.size - passed} failed`}
            </span>
            <button type="button" className="btn btn-sm" disabled={loading || anyTesting}
              title="Send a short request to every listed model. Provider charges may apply."
              onClick={testAllModels}>
              {testingAll ? <><Spinner />Testing {checks.size}/{result.models.length}</> : "Test all"}
            </button>
            {(testingAll || [...testingModels].some(modelId => !found.some(model => model.id === modelId))) && (
              <button type="button" className="btn btn-sm" onClick={stopTesting}>Stop</button>
            )}
          </>
        )}
        <button
          type="button"
          className="btn btn-sm"
          disabled={loading || anyTesting}
          aria-busy={loading || undefined}
          title={loading ? "Fetching models from endpoint" : "Refresh model list"}
          onClick={() => { setChecks(new Map()); setExpandedErrors(new Set()); setStopped(false); retry(attempt + 1) }}
        >
          {loading ? <><Spinner />Refreshing…</> : <><RefreshCw size={12} />Refresh</>}
        </button>
      </div>

      {availabilityError && <div className="alert-error inline-feedback" role="alert">{availabilityError}</div>}
      {failure && <div className="alert-error inline-feedback" role="alert">{failure}</div>}

      {loading && !result ? (
        <p role="status">
          <Spinner />{" "}
          {elapsed >= 5 ? "Still fetching models from endpoint…" : "Loading models…"}
        </p>
      ) : result ? (
        <>
          {result.truncated && <p role="status">Showing the first 10 pages returned by the endpoint.</p>}
          {result.models.length > 0 && (
            <div className="filter-input-bar">
              <div className="filter-input-wrap">
                <input
                  className="field-input"
                  aria-label="Filter models"
                  placeholder="Filter models"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    className="filter-clear-btn"
                    aria-label="Clear filter"
                    title="Clear filter"
                    onClick={() => setQuery("")}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
              <span className="filter-count">
                Showing {found.length} of {result.models.length}
              </span>
            </div>
          )}
          {found.length ? (
            <ul>
              {found.map(model => {
                const key = modelKey(model.id)
                const disabled = disabledModels.includes(key)
                const check = checks.get(model.id)
                const testingThis = testingModels.has(model.id)
                const pending = testingThis || (testingAll && check === undefined)
                const failureInfo = check !== undefined && typeof check !== "number" ? check : undefined
                const isExpanded = failureInfo !== undefined && expandedErrors.has(model.id)
                return (
                  <li key={model.id}>
                    <code>{model.id}</code>
                    {typeof check === "number"
                      ? <span className="probe-ok">Pong · {check} ms</span>
                      : failureInfo !== undefined
                        ? (
                          <button
                            type="button"
                            className="probe-error probe-error-toggle"
                            aria-expanded={isExpanded}
                            onClick={() => toggleError(model.id)}
                            title={isExpanded ? "Hide error details" : "Click to view request error details"}
                          >
                            <ChevronRight size={13} className={isExpanded ? "probe-chevron open" : "probe-chevron"} />
                            <span>Failed · {failureInfo.error}</span>
                          </button>
                        )
                        : null}
                    <span>{model.display_name || model.owned_by}</span>
                    <CopyButton text={slug ? `${slug}/${model.id}` : model.id} label="Copy ID" />
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label={`${disabled ? "Enable" : "Disable"} ${model.id} for routing`}
                      disabled={savingModel !== undefined}
                      aria-busy={savingModel === key}
                      onClick={() => changeAvailability(model.id, !disabled)}
                    >
                      {savingModel === key ? <><Spinner />Saving</> : disabled ? "Enable" : "Disable"}
                    </button>
                    <button type="button" className="btn btn-sm"
                      aria-label={`Test ${model.id}`}
                      aria-busy={pending}
                      disabled={loading || pending || testingAll}
                      onClick={() => testModel(model)}>
                      {pending ? <><Spinner />Testing</> : "Test"}
                    </button>
                    {testingThis && (
                      <button type="button" className="btn btn-sm"
                        aria-label={`Stop testing ${model.id}`} onClick={() => stopModel(model.id)}>
                        Stop
                      </button>
                    )}
                    {isExpanded && failureInfo && (
                      <div className="probe-details" role="region" aria-label={`Error details for ${model.id}`}>
                        <div className="probe-details-head">
                          <div className="probe-details-meta">
                            {failureInfo.status !== undefined && <span>HTTP {failureInfo.status}</span>}
                            {failureInfo.ms !== undefined && <span>{failureInfo.ms} ms</span>}
                            {failureInfo.contentType && <span>{failureInfo.contentType}</span>}
                            {failureInfo.url && <code>POST {failureInfo.url}</code>}
                            {failureInfo.status === undefined && !failureInfo.url && <span>{failureInfo.error}</span>}
                          </div>
                          <CopyButton text={formatProbeDiagnostics(model.id, failureInfo)} label="Copy" />
                        </div>
                        {failureInfo.detail && (
                          <div className="probe-details-message">{failureInfo.detail}</div>
                        )}
                        {failureInfo.body && (
                          <pre className="probe-details-body">{formatProbeBody(failureInfo.body)}</pre>
                        )}
                        {failureInfo.truncated && (
                          <div className="probe-details-note">Response body truncated at 8 KB.</div>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          ) : result.models.length ? (
            <div className="inline-feedback">
              <p>No models match “{query.trim()}”.</p>
              <button type="button" className="btn btn-sm inline-feedback" onClick={() => setQuery("")}>Clear filter</button>
            </div>
          ) : (
            <p>This endpoint returned no models. Verify its base URL ends with the right API path (such as <code>/v1</code>) and that its API key has permission to list models.</p>
          )}
        </>
      ) : null}
    </div>
  )
}

function ClientSetup({ client, data, busy, status, onApply, onClose }: {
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
  const ready = data.connections.some(c => c.provider === "acp" || (c.hasKey && (c.provider === "openai" || c.provider === "anthropic")))
  const sshSnippet = `ssh -N -L 127.0.0.1:${port}:127.0.0.1:${port} user@server`
  const codexSnippet = [
    'model_provider = "viberouter"',
    "",
    "[model_providers.viberouter]",
    'name = "VibeRouter"',
    `base_url = "${baseUrl}/v1"`,
    'wire_api = "responses"',
    apiOnly ? 'env_key = "OPENAI_API_KEY"' : 'requires_openai_auth = true',
    "supports_websockets = true",
    ...(data.relayTokenRequired ? ['env_http_headers = { "X-VibeRouter-Token" = "VIBEROUTER_TOKEN" }'] : []),
  ].join("\n")
  const claudeSnippet = JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: `${baseUrl}/claude`,
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
    ...(apiOnly ? { ANTHROPIC_AUTH_TOKEN: "viberouter-local" } : {}),
    ...(data.relayTokenRequired ? { ANTHROPIC_CUSTOM_HEADERS: "X-VibeRouter-Token: YOUR_VIBEROUTER_TOKEN" } : {}),
  } }, null, 2)

  return (
    <div className="modal-overlay open" onClick={onClose}>
      <section className="modal client-setup" role="dialog" aria-modal="true" aria-labelledby="client-setup-title"
        onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <h2 className="modal-title" id="client-setup-title">Set up {names[client]}</h2>
          <button
            type="button"
            className="icon-sm-btn"
            aria-label="Close dialog"
            disabled={busy}
            title={busy ? "Applying configuration" : "Close dialog"}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          {isCodex && !ready && (
            <p className="client-setup-notice warn" role="status">
              Save an API endpoint and key if you plan to use API routing.
            </p>
          )}
          <p>Target URL: <code>{isCodex ? `${baseUrl}/v1` : `${baseUrl}/claude`}</code></p>
          <label>
            <input type="checkbox" checked={apiOnly} disabled={busy} onChange={e => setApiOnly(e.target.checked)} />
            {" "}Use an API key without a {isCodex ? "ChatGPT" : "Claude"} account
          </label>
          {apiOnly ? (
            <p>Save a key for an endpoint in APIs and select API in Settings.
              {isCodex && <> Set <code>OPENAI_API_KEY</code> to <code>viberouter-local</code> for the Codex client.</>}
            </p>
          ) : (
            <p>Sign in to {names[client]} for Subscription routing, or choose API in Settings to use saved endpoints.</p>
          )}
          {isCodex && data.relayTokenRequired && <p>Set <code>VIBEROUTER_TOKEN</code> to your server's relay token.</p>}
          {data.localSetup ? (
            <p>Apply updates the existing user config and saves a backup. Reopen <code>{client}</code> to use the proxy.</p>
          ) : (
            <>
              <p>If VibeRouter runs on a server, open an SSH tunnel from your computer and leave it running.</p>
              <CodeBlock code={sshSnippet} />
              {isCodex ? (
                <p>In <code>~/.codex/config.toml</code>, set <code>model_provider</code> before the first table and add or update the provider table below.</p>
              ) : (
                <p>In <code>~/.claude/settings.json</code>, merge these settings into the existing <code>env</code> object.</p>
              )}
              <CodeBlock code={isCodex ? codexSnippet : claudeSnippet} />
              {!isCodex && data.relayTokenRequired && <p>Replace <code>YOUR_VIBEROUTER_TOKEN</code> with your server's relay token.</p>}
              <p>Then run <code>{client}</code> as usual. On your own computer, start VibeRouter with <code>VIBEROUTER_LOCAL_SETUP=1</code> to enable Apply.</p>
            </>
          )}
          {isCodex && <p>Proxy requests use the API endpoint's billing.</p>}
          {status && (
            status.ok
              ? <p className="client-setup-notice ok" role="status">{status.text}</p>
              : <div className="alert-error" role="alert">{status.text}</div>
          )}
        </div>
        <div className="modal-foot">
          <button
            type="button"
            className="btn"
            disabled={busy}
            title={busy ? "Applying configuration" : undefined}
            onClick={onClose}
          >
            Close
          </button>
          {data.localSetup && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              aria-busy={busy || undefined}
              title={busy ? "Applying configuration" : undefined}
              onClick={() => onApply(apiOnly)}
            >
              {busy ? <><Spinner />Applying…</> : `Apply to ${names[client]}`}
            </button>
          )}
        </div>
      </section>
    </div>
  )
}

async function auth(action: string, fields: object = {}) {
  const response = await fetch("/api/auth", {
    method: "POST",
    headers: { "X-VibeRouter": "dashboard", "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...fields }),
  })
  if (!response.ok) throw Error(await readErrorBody(response, action))
  return (await parseJson(response)) ?? {}
}

function Login({ data, passkey, onUpdated }: { data?: Snapshot; passkey: boolean; onUpdated?: () => void }) {
  const [message, setMessage] = useState("")
  const [success, setSuccess] = useState("")
  const [pendingAction, setPendingAction] = useState<string>()
  const [password, setPassword] = useState("")
  const [next, setNext] = useState("")
  const [confirmPassword, setConfirm] = useState("")
  const [showCurrent, setShowCurrent] = useState(false)
  const [showNew, setShowNew] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [confirmingDisable, setConfirmingDisable] = useState(false)
  const [touchedConfirm, setTouchedConfirm] = useState(false)
  const local = location.hostname === "localhost"
  const enabled = data?.password
  const busy = !!pendingAction

  const passwordLongEnough = next.length >= 12
  const passwordsMatch = next.length > 0 && confirmPassword.length > 0 && next === confirmPassword
  const confirmMismatch = !!confirmPassword && next !== confirmPassword

  const submitDisabledReason = busy
    ? "Request in progress"
    : !data
      ? (!password ? "Enter your password" : undefined)
      : enabled && !password
        ? "Enter your current password"
        : !passwordLongEnough
          ? "New password must be at least 12 characters"
          : confirmPassword !== next
            ? "New passwords do not match"
            : undefined

  async function run(action: string) {
    setPendingAction(action)
    setMessage("")
    setSuccess("")
    try {
      if (action === "register" || action === "challenge") {
        if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON) {
          throw Error("Use a browser with WebAuthn JSON support.")
        }
        const result = await auth(action, { password })
        if (action === "register") {
          const credential = await navigator.credentials.create({
            publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(result.publicKey),
          })
          await auth("enroll", { credential })
        } else {
          const credential = await navigator.credentials.get({
            publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(result.options.publicKey),
          })
          await auth("authenticate", { credential, challenge: result.challenge })
        }
      } else {
        if (action === "password" && next !== confirmPassword) {
          setTouchedConfirm(true)
          return
        }
        await auth(action, { password, new_password: next })
      }

      if (!data || action === "logout") {
        location.reload()
        return
      }
      setConfirmingDisable(false)
      setNext("")
      setConfirm("")
      setTouchedConfirm(false)
      if (action === "password") setSuccess(enabled ? "Password updated." : "Dashboard login enabled.")
      else if (action === "disable") setSuccess("Dashboard login disabled.")
      else if (action === "register") setSuccess("Passkey added.")
      else if (action === "remove") setSuccess("Passkey removed.")
      onUpdated?.()
    } catch (e) {
      setMessage(formatError(e, action === "challenge" || action === "register" ? "use passkey" : action))
    } finally {
      setPendingAction(undefined)
    }
  }

  const passkeyDisabledReason = busy
    ? "Request in progress"
    : data && !password
      ? "Enter your current password first"
      : undefined

  return (
    <section className={data ? "routing" : "sign-in routing"}>
      <div className="routing-heading">
        <h2>{data ? "Dashboard login" : "Sign in to VibeRouter"}</h2>
        {enabled && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            aria-busy={pendingAction === "logout" || undefined}
            title={busy ? "Request in progress" : undefined}
            onClick={() => run("logout")}
          >
            {pendingAction === "logout" ? <><Spinner />Signing out…</> : "Sign out"}
          </button>
        )}
      </div>

      {data && (
        <p>
          {enabled
            ? "Login is on. Enter your current password to change login settings."
            : "Login is off. Set a password to protect the dashboard. CLI and API access stay separate."}
        </p>
      )}

      {success && <div className="status-ok-pill" role="status">{success}</div>}

      <form
        className="login-fields"
        noValidate
        onSubmit={e => {
          e.preventDefault()
          if (submitDisabledReason) return
          run(data ? "password" : "login")
        }}
      >
        <input hidden readOnly autoComplete="username" value="admin" />

        {(!data || enabled) && (
          <div className="field-group">
            <label className="field-header" htmlFor="login-current">{data ? "Current password" : "Password"}</label>
            <div className="password-wrap">
              <input
                id="login-current"
                className="field-input"
                type={showCurrent ? "text" : "password"}
                autoComplete="current-password"
                required
                value={password}
                onChange={e => setPassword(e.target.value)}
              />
              <button
                type="button"
                className="password-toggle"
                aria-label={showCurrent ? "Hide password" : "Show password"}
                onClick={() => setShowCurrent(v => !v)}
              >
                {showCurrent ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          </div>
        )}

        {data && (
          <>
            <div className="field-group">
              <label className="field-header" htmlFor="login-new">New password</label>
              <div className="password-wrap">
                <input
                  id="login-new"
                  className="field-input"
                  autoComplete="new-password"
                  type={showNew ? "text" : "password"}
                  minLength={12}
                  required
                  placeholder="At least 12 characters"
                  value={next}
                  onChange={e => setNext(e.target.value)}
                />
                <button
                  type="button"
                  className="password-toggle"
                  aria-label={showNew ? "Hide new password" : "Show new password"}
                  onClick={() => setShowNew(v => !v)}
                >
                  {showNew ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
              <ul className="check-list" aria-live="polite">
                <li className={"check-item " + (passwordLongEnough ? "met" : "")}>
                  {passwordLongEnough ? <Check size={12} /> : <span aria-hidden="true">○</span>}
                  <span>12+ characters ({next.length}/12)</span>
                </li>
              </ul>
            </div>

            <div className="field-group">
              <label className="field-header" htmlFor="login-confirm">Confirm password</label>
              <div className="password-wrap">
                <input
                  id="login-confirm"
                  className="field-input"
                  autoComplete="new-password"
                  type={showConfirm ? "text" : "password"}
                  required
                  value={confirmPassword}
                  aria-invalid={(confirmMismatch || (touchedConfirm && confirmPassword !== next)) || undefined}
                  aria-describedby={confirmMismatch ? "login-confirm-err" : undefined}
                  onChange={e => setConfirm(e.target.value)}
                  onBlur={() => setTouchedConfirm(true)}
                />
                <button
                  type="button"
                  className="password-toggle"
                  aria-label={showConfirm ? "Hide confirm password" : "Show confirm password"}
                  onClick={() => setShowConfirm(v => !v)}
                >
                  {showConfirm ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
              {confirmMismatch ? (
                <span className="field-error" id="login-confirm-err" role="alert">The new passwords do not match.</span>
              ) : passwordsMatch ? (
                <span className="check-item met"><Check size={12} /><span>Passwords match</span></span>
              ) : null}
            </div>
          </>
        )}

        <div className="setting-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!!submitDisabledReason}
            aria-busy={pendingAction === "login" || pendingAction === "password" || undefined}
            title={submitDisabledReason}
          >
            {pendingAction === "login"
              ? <><Spinner />Signing in…</>
              : pendingAction === "password"
                ? <><Spinner />Saving…</>
                : !data ? "Sign in" : enabled ? "Change password" : "Enable login"}
          </button>

          {enabled && (confirmingDisable ? (
            <span className="inline-confirm" role="group" aria-label="Confirm disabling login">
              <span>Disable login &amp; remove passkey?</span>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={busy || !password}
                aria-busy={pendingAction === "disable" || undefined}
                title={busy ? "Request in progress" : !password ? "Enter your current password first" : undefined}
                onClick={() => run("disable")}
              >
                {pendingAction === "disable" ? <><Spinner />Disabling…</> : "Confirm disable"}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                title={busy ? "Request in progress" : undefined}
                onClick={() => setConfirmingDisable(false)}
              >
                Cancel
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={busy || !password}
              title={busy ? "Request in progress" : !password ? "Enter your current password first" : undefined}
              onClick={() => setConfirmingDisable(true)}
            >
              Disable login
            </button>
          ))}
        </div>
      </form>

      {(data || passkey) && (
        <>
          <h2>Passkey</h2>
          {data && !enabled ? (
            <p>Enable password login first so you have a backup.</p>
          ) : !local ? (
            <p><a href={`http://localhost:${location.port}/`}>Open VibeRouter on localhost</a> to use a passkey.</p>
          ) : (
            <div className="setting-actions">
              <button
                type="button"
                className="btn"
                disabled={!!passkeyDisabledReason}
                aria-busy={pendingAction === "challenge" || pendingAction === "register" || pendingAction === "remove" || undefined}
                title={passkeyDisabledReason}
                onClick={() => run(!data ? "challenge" : passkey ? "remove" : "register")}
              >
                {pendingAction === "challenge" || pendingAction === "register"
                  ? <><Spinner />Waiting for passkey…</>
                  : pendingAction === "remove"
                    ? <><Spinner />Removing…</>
                    : !data ? "Sign in with passkey" : passkey ? "Remove passkey" : "Add passkey"}
              </button>
            </div>
          )}
        </>
      )}

      {message && <div className="alert-error" role="alert">{message}</div>}
    </section>
  )
}

function proxyMode(stored: string | undefined, inherit: boolean) {
  if (!stored) return inherit ? "inherit" : "direct"
  return stored === "direct" || stored.startsWith("saved:") ? stored : "custom"
}

function ProxyOptions({ proxies, inherit, custom }: { proxies: SavedProxy[]; inherit: boolean; custom: boolean }) {
  return (
    <>
      {inherit && <option value="inherit">Use global</option>}
      <option value="direct">Direct</option>
      {proxies.map(proxy => <option key={proxy.id} value={proxy.id}>{proxy.label}</option>)}
      {custom && <option value="custom">Custom proxy</option>}
    </>
  )
}

function ProxySettings({ data, accounts, endpoints, save }: {
  data: Snapshot
  accounts: Connection[]
  endpoints: Connection[]
  save: (body: object) => Promise<void>
}) {
  const [editing, setEditing] = useState<string>()
  const [label, setLabel] = useState("")
  const [url, setUrl] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const urlError = url.trim() || editing === "" ? validateProxyUrl(url) : ""

  function start(proxy?: SavedProxy) {
    setEditing(proxy?.id ?? "")
    setLabel(proxy?.label ?? "")
    setUrl("")
    setError("")
  }

  async function submit(body: object) {
    setBusy(true)
    setError("")
    try {
      await save(body)
      setEditing(undefined)
      setUrl("")
    } catch (e) {
      setError(formatError(e, "save proxy settings"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="routing">
      <div className="routing-heading">
        <h2>Saved proxies</h2>
        <button type="button" className="btn" disabled={busy || editing !== undefined} onClick={() => start()}>
          <Plus size={16} /> Add proxy
        </button>
      </div>
      <p>Use HTTP, HTTPS, SOCKS5 or SOCKS5H. Put <code>{"{sessionId}"}</code> in the proxy URL to request a pinned session, for example <code>{"http://user-session-{sessionId}:password@host:8080"}</code>. API clients can send <code>X-Session-Id</code> to reuse a pin.</p>
      {data.savedProxies.map(proxy => (
        <div className="proxy-row" key={proxy.id}>
          <div className="routing-heading">
            <div className="card-id">
              <b>{proxy.label}</b>
              <p>{proxy.address}</p>
            </div>
            <div className="setting-actions">
              <button type="button" className="btn" disabled={busy || editing !== undefined} aria-label={`Edit ${proxy.label}`} onClick={() => start(proxy)}>Edit</button>
              <button type="button" className="btn" disabled={busy || editing !== undefined} aria-label={`Remove ${proxy.label}`} onClick={() => submit({ action: "delete-proxy", id: proxy.id })}>Remove</button>
            </div>
          </div>
        </div>
      ))}
      {editing !== undefined && (
        <form className="proxy-row" onSubmit={e => {
          e.preventDefault()
          if (!busy && label.trim() && !urlError) submit({ action: "save-proxy", id: editing, label, url })
        }}>
          <div className="field-group">
            <label className="field-header" htmlFor="saved-proxy-name">Name</label>
            <input id="saved-proxy-name" className="field-input" maxLength={80} autoFocus value={label} onChange={e => setLabel(e.target.value)} />
          </div>
          <div className="field-group">
            <label className="field-header" htmlFor="saved-proxy-url">Proxy URL</label>
            <input
              id="saved-proxy-url"
              className="field-input"
              type="password"
              autoComplete="new-password"
              maxLength={2048}
              placeholder={editing ? "Leave blank to keep the saved URL" : "http://user:password@host:8080"}
              value={url}
              aria-invalid={!!url.trim() && !!urlError || undefined}
              aria-describedby={url.trim() && urlError ? "saved-proxy-url-error" : undefined}
              onChange={e => setUrl(e.target.value)}
            />
            {url.trim() && urlError && <span className="field-error" id="saved-proxy-url-error">{urlError}</span>}
          </div>
          <div className="setting-actions">
            <button type="submit" className="btn btn-primary" disabled={busy || !label.trim() || !!urlError}>{busy ? "Saving…" : "Save proxy"}</button>
            <button type="button" className="btn" disabled={busy} onClick={() => { setEditing(undefined); setUrl(""); setError("") }}>Cancel</button>
          </div>
        </form>
      )}
      {error && <div className="alert-error" role="alert">{error}</div>}
      <h2>Proxy assignments</h2>
      <p>API requests use changes immediately. Relaunch CLI sessions to apply proxy changes.</p>
      <ProxyRow data={data} save={save} />
      {([["Accounts", accounts], ["API endpoints", endpoints]] as const).map(([title, connections]) => connections.length > 0 && (
        <React.Fragment key={title}>
          <h2>{title}</h2>
          {connections.map(connection => <ProxyRow key={connection.id} connection={connection} data={data} save={save} />)}
        </React.Fragment>
      ))}
    </section>
  )
}

function ProxyRow({ connection, data, save }: { connection?: Connection; data: Snapshot; save: (body: object) => Promise<void> }) {
  const id = connection?.id ?? "global"
  const stored = data.proxies[id]
  const mode = proxyMode(stored, !!connection)
  const [editing, setEditing] = useState(false)
  const [url, setUrl] = useState("")
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [savedOk, setSavedOk] = useState(false)
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(timer.current), [])

  const urlError = editing ? validateProxyUrl(url) : ""
  const title = connection ? names[connection.provider] + " · " + connection.label : "Global proxy"

  async function apply(label: string) {
    setBusy(true)
    setError("")
    setSavedOk(false)
    try {
      await save({ action: "proxy", id, label, url: label === "custom" ? url.trim() : "" })
      setEditing(false)
      setUrl("")
      setTouched(false)
      setSavedOk(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setSavedOk(false), 2500)
    } catch (e) {
      setError(formatError(e, "save proxy setting"))
    } finally {
      setBusy(false)
    }
  }

  function startEdit() {
    setUrl("")
    setTouched(false)
    setError("")
    setEditing(true)
  }

  return (
    <div className="proxy-row">
      <div className="routing-heading">
        <div className="card-id">
          {connection && <Icon p={connection.provider} />}
          <b>{title}</b>
          {savedOk && <span className="status-ok-pill" role="status">Saved</span>}
        </div>
        <select
          aria-label={title}
          className="field-select"
          disabled={busy}
          value={editing ? "custom" : mode}
          onChange={e => e.target.value === "custom" ? startEdit() : apply(e.target.value)}
        >
          <ProxyOptions proxies={data.savedProxies} inherit={!!connection} custom />
        </select>
      </div>

      {editing ? (
        <form
          className="field-group"
          noValidate
          onSubmit={e => {
            e.preventDefault()
            setTouched(true)
            if (!urlError) apply("custom")
          }}
        >
          <div className="setting-actions">
            <input
              aria-label="Proxy URL"
              className="field-input"
              type="password"
              autoComplete="new-password"
              autoFocus
              placeholder="http://user:password@host:port"
              value={url}
              aria-invalid={touched && !!urlError || undefined}
              aria-describedby={touched && urlError ? `proxy-err-${id}` : undefined}
              onChange={e => setUrl(e.target.value)}
              onBlur={() => setTouched(true)}
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || !!urlError}
              aria-busy={busy || undefined}
              title={busy ? "Saving proxy URL" : urlError || undefined}
            >
              {busy ? <><Spinner />Saving…</> : "Apply"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              title={busy ? "Saving proxy URL" : undefined}
              onClick={() => { setEditing(false); setUrl(""); setTouched(false); setError("") }}
            >
              Cancel
            </button>
          </div>
          {touched && urlError && <span className="field-error" id={`proxy-err-${id}`}>{urlError}</span>}
        </form>
      ) : mode === "custom" ? (
        <div className="setting-actions">
          <p>{stored}</p>
          <button type="button" className="btn" onClick={startEdit}>Change</button>
        </div>
      ) : null}

      {error && <div className="alert-error" role="alert">{error}</div>}
    </div>
  )
}

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
)
