import type { Billing } from "@/billing"
import type { Reading } from "@/quota"

export const names = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  openai: "OpenAI",
  anthropic: "Anthropic",
  acp: "ACP",
} as const

export type Provider = keyof typeof names
export const providers = Object.keys(names) as Provider[]
export const official = (p: Provider) => providers.indexOf(p) < 3
export const cliProviders = providers.filter(official)

const providerColorVars: Record<Provider, string> = {
  claude: "var(--provider-claude)",
  codex: "var(--provider-codex)",
  agy: "var(--provider-agy)",
  openai: "var(--provider-openai)",
  anthropic: "var(--provider-anthropic)",
  acp: "var(--provider-acp)",
}

export function providerColorVar(provider?: string): string {
  if (provider && provider in providerColorVars) {
    return providerColorVars[provider as Provider]
  }
  return "var(--primary)"
}

export type ApiKeyEntryView = {
  id: string
  label: string
  hasKey: boolean
  balance: number | null
  spent: number
  missingPrices: boolean
  requests: number
  status?: "ok" | "idle" | "cooldown" | "degraded" | "exhausted" | "missing"
  cooldownUntil?: number | null
  lastError?: string | null
  ewmaMs?: number | null
  successes?: number
  failures?: number
  consecutiveFailures?: number
}

export type EditKeyPayload = {
  id?: string
  label?: string
  api_key?: string
  remove?: boolean
  balance?: number | null
  reset_balance?: boolean
}

export type Connection = {
  billing: Billing
  id: string
  label: string
  email?: string | null
  provider: Provider
  url: string
  acp_args?: string[]
  acpEnvNames?: string[]
  favicon: string
  hasKey: boolean
  apiKeyCount?: number
  apiKeyEntries?: ApiKeyEntryView[]
  active: boolean
  favorite?: boolean
  readings: Reading[]
}

export type ApiMetric = {
  rank: number
  ewmaMs?: number | null
  lastMs?: number | null
  successes: number
  failures: number
  consecutiveFailures: number
  successRate?: number | null
  degraded: boolean
  cooldownUntil?: number | null
  lastFailureReason?: string | null
}

export type SchedulerStrategy =
  | "fastest"
  | "manual"
  | "round_robin"
  | "weighted"
  | "fill_first"
  | "expiring_quota_first"
  | "priority_tiers"

export const SCHEDULER_STRATEGIES: {
  value: SchedulerStrategy
  label: string
  description: string
}[] = [
  {
    value: "fastest",
    label: "Fastest",
    description: "Prefer healthy accounts with the lowest smoothed latency.",
  },
  {
    value: "expiring_quota_first",
    label: "Expiring Quota First",
    description: "Burn quota whose reset window is approaching soonest.",
  },
  {
    value: "round_robin",
    label: "Round Robin",
    description: "Rotate requests evenly across ready accounts.",
  },
  {
    value: "weighted",
    label: "Weighted",
    description: "Distribute traffic proportionally to per-account weights.",
  },
  {
    value: "fill_first",
    label: "Fill First",
    description: "Use the primary account until exhausted or cooling, then move on.",
  },
  {
    value: "priority_tiers",
    label: "Priority Tiers",
    description: "Drain lower tier numbers first; balance within the same tier.",
  },
  {
    value: "manual",
    label: "Manual",
    description: "Always try the preferred account or manual order first.",
  },
]

export type AccountPolicy = {
  tier: number
  weight: number
}

export type SchedulerSettings = {
  strategy: SchedulerStrategy
  affinity: {
    enabled: boolean
    ttlSecs: number
    breakOnCooldown: boolean
  }
  shadow: {
    enabled: boolean
    strategy: SchedulerStrategy
  }
  cooldown: {
    rateLimitSecs: number
    authSecs: number
    transientSecs: number
  }
  policies: Record<string, AccountPolicy>
}

export const DEFAULT_SCHEDULER_SETTINGS: SchedulerSettings = {
  strategy: "fastest",
  affinity: {
    enabled: true,
    ttlSecs: 1800,
    breakOnCooldown: true,
  },
  shadow: {
    enabled: false,
    strategy: "expiring_quota_first",
  },
  cooldown: {
    rateLimitSecs: 60,
    authSecs: 300,
    transientSecs: 30,
  },
  policies: {},
}

export function mergeSchedulerSettings(raw?: Partial<SchedulerSettings>): SchedulerSettings {
  return {
    strategy: raw?.strategy ?? DEFAULT_SCHEDULER_SETTINGS.strategy,
    affinity: {
      enabled: raw?.affinity?.enabled ?? DEFAULT_SCHEDULER_SETTINGS.affinity.enabled,
      ttlSecs:
        typeof raw?.affinity?.ttlSecs === "number" && Number.isFinite(raw.affinity.ttlSecs)
          ? Math.max(0, Math.round(raw.affinity.ttlSecs))
          : DEFAULT_SCHEDULER_SETTINGS.affinity.ttlSecs,
      breakOnCooldown:
        raw?.affinity?.breakOnCooldown ?? DEFAULT_SCHEDULER_SETTINGS.affinity.breakOnCooldown,
    },
    shadow: {
      enabled: raw?.shadow?.enabled ?? DEFAULT_SCHEDULER_SETTINGS.shadow.enabled,
      strategy: raw?.shadow?.strategy ?? DEFAULT_SCHEDULER_SETTINGS.shadow.strategy,
    },
    cooldown: {
      rateLimitSecs:
        typeof raw?.cooldown?.rateLimitSecs === "number" && Number.isFinite(raw.cooldown.rateLimitSecs)
          ? Math.max(0, Math.round(raw.cooldown.rateLimitSecs))
          : DEFAULT_SCHEDULER_SETTINGS.cooldown.rateLimitSecs,
      authSecs:
        typeof raw?.cooldown?.authSecs === "number" && Number.isFinite(raw.cooldown.authSecs)
          ? Math.max(0, Math.round(raw.cooldown.authSecs))
          : DEFAULT_SCHEDULER_SETTINGS.cooldown.authSecs,
      transientSecs:
        typeof raw?.cooldown?.transientSecs === "number" && Number.isFinite(raw.cooldown.transientSecs)
          ? Math.max(0, Math.round(raw.cooldown.transientSecs))
          : DEFAULT_SCHEDULER_SETTINGS.cooldown.transientSecs,
    },
    policies: raw?.policies ? { ...raw.policies } : {},
  }
}

export type CooldownView = {
  targetId: string
  cooldownUntil: number
  remainingMs: number
  reason: string | null
  class: string | null
  consecutiveFailures: number
}

export type SessionAssignment = {
  sessionKey: string
  provider: string
  accountId: string
  accountLabel: string
  model: string
  assignedAt: number
  lastSeenAt: number
  parentSession: string | null
  strictContinuation: boolean
  hits: number
}

export type CandidateTrace = {
  id: string
  label: string
  status: string
  reason: string
  rank: number | null
  inFlight: number
  cooldownUntil: number | null
}

export type RoutingDecision = {
  time: number
  sessionKey: string | null
  provider: string
  model: string
  strategy: string
  selectedId: string | null
  selectedLabel: string | null
  reason: string
  affinityHit: boolean
  fallbackFrom: string | null
  shadowSelectedId: string | null
  shadowReason: string | null
  candidates: CandidateTrace[]
}

export type QuotaHistoryPoint = {
  time: number
  totalRemaining: number
  totalCapacity: number
  accountCount: number
  byAccount: Record<string, number>
}

export type QuotaHistoryResponse = {
  provider: string
  windowMs: number
  stepMs: number
  nowMs: number
  series: QuotaHistoryPoint[]
}

export type EmailDisplay = "no" | "blurred" | "yes"

export function buildAccountAliases(connections: Connection[]): Record<string, string> {
  const counts: Record<string, number> = {}
  const map: Record<string, string> = {}
  for (const c of connections) {
    if (!cliProviders.includes(c.provider as (typeof cliProviders)[number])) continue
    const n = (counts[c.provider] ?? 0) + 1
    counts[c.provider] = n
    map[c.id] = `Account ${n}`
  }
  return map
}

export function maskEmail(email: string): string {
  const trimmed = email.trim()
  const at = trimmed.indexOf("@")
  if (at <= 0) return trimmed.length <= 2 ? "***" : `${trimmed[0]}***`
  const local = trimmed.slice(0, at)
  const domain = trimmed.slice(at + 1)
  if (local.length <= 1) return `*@${domain}`
  if (local.length === 2) return `${local[0]}*@${domain}`
  return `${local[0]}***${local.at(-1)}@${domain}`
}

export function formatCountdown(ms: number): string {
  const totalSecs = Math.max(0, Math.ceil(ms / 1000))
  if (totalSecs < 60) return `${totalSecs}s`
  const mins = Math.floor(totalSecs / 60)
  const secs = totalSecs % 60
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, "0")}s`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return `${hrs}h ${String(remMins).padStart(2, "0")}m`
}

export type Rule = {
  catalog?: string[]
  client: "codex" | "claude"
  endpoint: string
  subscription: string
  api: string
  apiFirst: boolean
  defaultModel: boolean
}

export type Priorities = Partial<Record<"codex" | "claude", boolean>>

export type AutoStartStatus = {
  state: "idle" | "pinging" | "pinged" | "error"
  lastPing?: number
  error?: string
}

export type Bucket = {
  id?: string
  kind?: string
  window: string
  remaining_fraction?: number
  reset_time?: string
  disabled: boolean
  history: [number, number][]
}

export type SavedProxy = { id: string; label: string; address: string }

export type LogStatusFilter = "all" | "errors" | "success"
export type LogDetailLevel = "minimal" | "detailed"

export type LogSettings = {
  enabled: boolean
  detailLevel: LogDetailLevel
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

export const DEFAULT_LOG_SETTINGS: LogSettings = {
  enabled: true,
  detailLevel: "detailed",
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

export function mergeLogSettings(raw?: Partial<LogSettings>): LogSettings {
  return {
    enabled: raw?.enabled ?? DEFAULT_LOG_SETTINGS.enabled,
    detailLevel: raw?.detailLevel === "minimal" ? "minimal" : DEFAULT_LOG_SETTINGS.detailLevel,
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

export function isDefaultLogSettings(s: LogSettings): boolean {
  return (
    s.enabled === DEFAULT_LOG_SETTINGS.enabled &&
    s.detailLevel === DEFAULT_LOG_SETTINGS.detailLevel &&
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

export function hasActiveLogFilters(s: LogSettings): boolean {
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

export function validateIgnoredPath(raw: string, existing: string[]): string {
  const path = raw.trim()
  if (!path) return "Enter a path starting with /."
  if (!path.startsWith("/")) return "Path must start with /."
  if (/\s/.test(path)) return "Path cannot contain whitespace."
  if (path.length > 200) return "Path must be 200 characters or fewer."
  if (existing.length >= 50) return "You can ignore up to 50 paths."
  if (existing.includes(path)) return "This path is already ignored."
  return ""
}

export type ModelTestSettings = {
  useCli: boolean
  concurrency: number
}

export type StreamFooterSettings = {
  enabled: boolean
  template: string
}

export const STREAM_FOOTER_MAX_LENGTH = 1000

export const DEFAULT_STREAM_FOOTER: StreamFooterSettings = {
  enabled: false,
  template: "\n\n---\n*{provider} · {model} · TTFT {ttft} · {tps} · {quota}*",
}

export function mergeStreamFooter(raw?: Partial<StreamFooterSettings>): StreamFooterSettings {
  return {
    enabled: raw?.enabled === true,
    template:
      typeof raw?.template === "string"
        ? raw.template.slice(0, STREAM_FOOTER_MAX_LENGTH)
        : DEFAULT_STREAM_FOOTER.template,
  }
}

export function isDefaultStreamFooter(s: StreamFooterSettings): boolean {
  return (
    s.enabled === DEFAULT_STREAM_FOOTER.enabled &&
    s.template === DEFAULT_STREAM_FOOTER.template
  )
}

export type ApiKeyEnforcement = "auto" | "required" | "optional"
export type ApiKeySpendWindow = "total" | "daily" | "monthly"
export type ApiKeyStatus = "active" | "disabled" | "expired" | "limit_reached"

export type ApiKeySettings = {
  enforcement: ApiKeyEnforcement
}

export const DEFAULT_API_KEY_SETTINGS: ApiKeySettings = {
  enforcement: "auto",
}

export type ApiKey = {
  id: string
  name: string
  note: string
  prefix: string
  hasSecret?: boolean
  enabled: boolean
  createdAt: number
  updatedAt: number
  lastUsedAt?: number | null
  expiresAt?: number | null
  spendLimitUsd?: number | null
  spendWindow: ApiKeySpendWindow
  allowedModels: string[]
  allowedEndpoints: string[]
  rpmLimit?: number | null
  tpmLimit?: number | null
  maxTokensPerRequest?: number | null
  spentUsd: number
  periodSpentUsd: number
  effectivePeriodSpentUsd: number
  periodKey: string
  requests: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  writeTokens: number
  resetAt?: number | null
  expired: boolean
  spendExceeded: boolean
  status: ApiKeyStatus
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "$0.00"
  if (Math.abs(value) < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}

export const DEFAULT_MODEL_TEST_SETTINGS: ModelTestSettings = {
  useCli: false,
  concurrency: 6,
}

export function mergeModelTestSettings(raw?: Partial<ModelTestSettings>): ModelTestSettings {
  const concurrency =
    typeof raw?.concurrency === "number" && Number.isInteger(raw.concurrency)
      ? Math.max(1, Math.min(16, raw.concurrency))
      : DEFAULT_MODEL_TEST_SETTINGS.concurrency
  return {
    useCli: raw?.useCli === true,
    concurrency,
  }
}

export type LogKind = "request" | "count_tokens" | "models" | "websocket"

export type LogEntry = {
  id?: number
  time: number
  provider: Provider
  sourceProvider?: string
  label?: string
  model?: string
  requestedModel?: string
  path: string
  status: number
  ms: number
  kind?: LogKind
  protocol?: string
  stream?: boolean
  streaming?: boolean
  subscription?: boolean
  bridged?: boolean
  attempt?: number
  ttfbMs?: number
  ttftMs?: number
  genMs?: number
  tps?: number
  itlMs?: number
  inputTokens?: number
  outputTokens?: number
  cachedTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  totalTokens?: number
  costUsd?: number
  finishReason?: string
  error?: string
  chunks?: number
  responseBytes?: number
  requestId?: string
  accountId?: string
  apiKeyId?: string
  clientKeyId?: string
  strategy?: string
  reason?: string
  fallbackFrom?: string
  shadowSelectedId?: string
  shadowReason?: string
  affinityHit?: boolean
  sessionKey?: string
}

export type AccountGroup = {
  name: string
  description?: string | null
  buckets: Bucket[]
}

export type Snapshot = {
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
  accountGroups: Record<string, AccountGroup[]>
  installed: string[]
  connections: Connection[]
  autoRank?: boolean
  apiOrder?: string[]
  apiMetrics?: Record<string, ApiMetric>
  logSettings?: LogSettings
  modelTestSettings?: ModelTestSettings
  streamFooter?: StreamFooterSettings
  apiKeys?: ApiKey[]
  apiKeySettings?: ApiKeySettings
  schedulerSettings?: SchedulerSettings
  cooldowns?: CooldownView[]
  activeSessions?: SessionAssignment[]
  routingDecisions?: RoutingDecision[]
  relayTokenRequired: boolean
  localSetup: boolean
  port: number
  logs: LogEntry[]
}

export type Model = { id: string; display_name?: string; owned_by?: string }

export const modelCache = new Map<string, { models: Model[]; truncated: boolean }>()

export const mainPageKeys = ["Quotas", "Providers", "APIs", "Keys", "Logs", "Settings"] as const
export type MainPage = (typeof mainPageKeys)[number]
export type Page = MainPage | Provider

export const categories = ["General", "Logs", "Proxy & Login", "Integrations"] as const
export type Category = (typeof categories)[number]
export type Route = { page: Page; category?: Category }

const categorySlugs: Record<Category, string> = {
  General: "general",
  Logs: "logs",
  "Proxy & Login": "proxy-login",
  Integrations: "integrations",
}

const categoryAliases: Record<string, Category> = {
  general: "General",
  routing: "General",
  limits: "General",
  testing: "General",
  logs: "Logs",
  "proxy & login": "Proxy & Login",
  "proxy-login": "Proxy & Login",
  proxy: "Proxy & Login",
  login: "Proxy & Login",
  security: "Proxy & Login",
  access: "Proxy & Login",
  integrations: "Integrations",
  "t3 code": "Integrations",
  "t3-code": "Integrations",
  import: "Integrations",
}

export function resolveCategory(raw?: string | null): Category | undefined {
  const key = raw?.trim().toLowerCase()
  if (!key || !Object.hasOwn(categoryAliases, key)) return undefined
  return categoryAliases[key]
}

export const validPages: Page[] = [...mainPageKeys, ...cliProviders]

export function routeHash(page: Page, category?: Category): string {
  if (page === "Settings") {
    return category ? "#/settings/" + categorySlugs[category] : "#/settings"
  }
  return "#/" + encodeURIComponent(page.toLowerCase())
}

export function parseRoute(hash: string): Route | null {
  if (!hash.startsWith("#/")) return null
  try {
    const raw = hash.slice(2)
    const slash = raw.indexOf("/")
    const pagePart = decodeURIComponent(slash >= 0 ? raw.slice(0, slash) : raw)
    const match = validPages.find(p => p.toLowerCase() === pagePart.toLowerCase())
    if (!match) return null
    if (match === "Settings") {
      const catPart = decodeURIComponent(slash >= 0 ? raw.slice(slash + 1) : "")
      const category = resolveCategory(catPart)
      return category ? { page: match, category } : { page: match }
    }
    return { page: match }
  } catch {
    return null
  }
}

export type DialogState = {
  action: "reading" | "add" | "delete" | "update" | "rename"
  provider: Provider
  id?: string
}

export type ModalPayload = DialogState & {
  balance?: number | null
  reset_balance?: boolean
  label?: string
  url?: string
  acp_args?: string[]
  acp_env?: Record<string, string | null>
  favicon?: string
  api_key?: string
  remove_key?: boolean
  keys?: EditKeyPayload[]
  proxy?: string
  short?: number
  hours?: number
  week?: number
  days?: number
}

export type ProbeFailure = {
  error: string
  status?: number
  url?: string
  ms?: number
  contentType?: string
  detail?: string
  body?: string
  truncated?: boolean
}

export type ProbeResult = number | ProbeFailure

export function readStorage(kind: "local" | "session", key: string): string | null {
  try {
    return (kind === "local" ? localStorage : sessionStorage).getItem(key)
  } catch {
    return null
  }
}

export function writeStorage(kind: "local" | "session", key: string, value: string) {
  try {
    ;(kind === "local" ? localStorage : sessionStorage).setItem(key, value)
  } catch {
    // Ignore storage access errors in restricted browsing contexts.
  }
}

export function formatError(err: unknown, action?: string): string {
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

export async function parseJson(response: Response): Promise<any> {
  return response.json().catch(() => null)
}

export async function readErrorBody(response: Response, action?: string): Promise<string> {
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

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  const host = trimmed.split(/[/:?#]/)[0]?.toLowerCase() ?? ""
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "[::1]"
  return (isLocal ? "http://" : "https://") + trimmed
}

export function validateBaseUrl(raw: string): { normalized: string; error: string; preview?: string } {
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

export function validateOptionalUrl(raw: string): string {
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

export function validateCommand(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return "Enter a command or executable path."
  if (trimmed.length > 1024) return "Keep the command to 1024 characters or fewer."
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "Command must not contain control characters."
  return ""
}

export function parseAcpEnv(raw: string, saved: string[] = [], commandChanged = false) {
  const env: Record<string, string | null> = Object.create(null)
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    const eq = line.indexOf("=")
    const key = eq < 0 ? line : line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || (eq < 0 && !saved.includes(key))) {
      return { env: {}, error: `Enter KEY=VALUE on line ${i + 1}.` }
    }
    if (eq < 0 && commandChanged) {
      return { env: {}, error: "Re-enter or remove saved variables after changing the command or arguments." }
    }
    if (key in env) return { env: {}, error: `Line ${i + 1} repeats a variable name.` }
    env[key] = eq < 0 ? null : line.slice(eq + 1)
  }
  return { env, error: "" }
}

export function validateProxyUrl(raw: string): string {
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

export function parseDurationInput(
  raw: string,
  unit: "hours" | "days",
  max: number,
): { value: number; error: string; hint?: string } {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return { value: NaN, error: `Enter remaining ${unit} (0–${max}).` }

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

export function parsePercentInput(raw: string): { value: number; error: string } {
  const trimmed = raw.trim().replace(/%$/, "").trim()
  if (!trimmed) return { value: NaN, error: "Enter a percentage (0–100)." }
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return { value: NaN, error: "Enter a valid number between 0 and 100." }
  if (num < 0 || num > 100) return { value: NaN, error: "Must be between 0% and 100%." }
  return { value: num, error: "" }
}

export const time = (t: number) =>
  new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

export const when = (t: number) =>
  new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })

export function formatLastPing(t: number, now: number): string {
  const delta = Math.max(0, now - t)
  if (delta < 60_000) return "just now"
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`
  return when(t)
}

export function orderEndpoints(endpoints: Connection[], apiOrder?: string[]): Connection[] {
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

export function formatLatency(ms: number): string {
  return ms < 1 ? "<1 ms" : `${Math.round(ms)} ms`
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—"
  if (ms < 1) return "<1 ms"
  if (ms < 10) return `${ms.toFixed(1)} ms`
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`
  const totalSecs = Math.round(ms / 1000)
  const mins = Math.floor(totalSecs / 60)
  const secs = totalSecs % 60
  return `${mins}m ${secs}s`
}

export function formatTps(tps: number): string {
  if (!Number.isFinite(tps) || tps < 0) return "—"
  if (tps >= 1000) return `${(tps / 1000).toFixed(1)}k tok/s`
  if (tps >= 100) return `${Math.round(tps)} tok/s`
  return `${tps.toFixed(1)} tok/s`
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return n.toLocaleString()
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—"
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatSuccessRate(metric: ApiMetric): number | null {
  if (metric.successRate != null && Number.isFinite(metric.successRate)) {
    const pct = metric.successRate <= 1 ? metric.successRate * 100 : metric.successRate
    return Math.max(0, Math.min(100, Math.round(pct)))
  }
  const total = metric.successes + metric.failures
  if (total <= 0) return null
  return Math.round((metric.successes / total) * 100)
}

export function hasAnyMetrics(endpoints: Connection[], apiMetrics?: Record<string, ApiMetric>): boolean {
  if (!apiMetrics) return false
  return endpoints.some(c => {
    const m = apiMetrics[c.id]
    return !!m && (m.successes > 0 || m.failures > 0)
  })
}

export function modelKey(id: string): string {
  return id.trim().toLowerCase().replace(/[._]/g, "-")
}

export function proxyMode(stored: string | undefined, inherit: boolean): string {
  if (!stored) return inherit ? "inherit" : "direct"
  if (stored === "direct" || stored.startsWith("saved:")) return stored
  return "custom"
}

export function formatProbeBody(body: string): string {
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

export function formatProbeDiagnostics(modelId: string, failure: ProbeFailure): string {
  const lines = [`Model: ${modelId}`, `Error: ${failure.error}`]
  if (failure.detail) lines.push(`Detail: ${failure.detail}`)
  if (failure.status != null) lines.push(`HTTP Status: ${failure.status}`)
  if (failure.ms != null) lines.push(`Duration: ${failure.ms} ms`)
  if (failure.url) lines.push(`URL: POST ${failure.url}`)
  if (failure.contentType) lines.push(`Content-Type: ${failure.contentType}`)
  if (failure.body) {
    lines.push("", "Response body:", formatProbeBody(failure.body))
    if (failure.truncated) lines.push("(truncated)")
  }
  return lines.join("\n")
}

export function endpointSlug(label: string, id: string): string {
  const fromLabel = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  if (fromLabel) return fromLabel
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
}
