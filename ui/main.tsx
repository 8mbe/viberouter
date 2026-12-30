import React, { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import {
  AlertCircle,
  Cable,
  Gauge,
  KeyRound,
  Logs,
  Menu,
  Moon,
  Plus,
  Server,
  Settings,
  Sun,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { hasQuota } from "@/quota"
import {
  cliProviders,
  DEFAULT_API_KEY_SETTINGS,
  formatError,
  formatUsd,
  hasAnyMetrics,
  mergeLogSettings,
  mergeModelTestSettings,
  mergeStreamFooter,
  modelCache,
  names,
  official,
  orderEndpoints,
  parseJson,
  parseRoute,
  readErrorBody,
  readStorage,
  resolveCategory,
  routeHash,
  validPages,
  writeStorage,
  type ApiKey,
  type ApiKeyEnforcement,
  type Category,
  type Connection,
  type DialogState,
  type EmailDisplay,
  type LogSettings,
  type MainPage,
  type ModalPayload,
  type ModelTestSettings,
  type Page,
  type Provider,
  type SchedulerSettings,
  type Snapshot,
  type StreamFooterSettings,
} from "@/lib/types"
import { ErrorBoundary, ProviderIcon } from "@/components/brand-icons"
import {
  ApiKeyDialog,
  ApiKeySecretDialog,
  type ApiKeyFormPayload,
} from "@/components/api-key-dialog"
import { Login } from "@/components/auth/login"
import { ClientSetup } from "@/components/client-setup"
import { DialogModal } from "@/components/dialog-modal"
import { ApisView } from "@/components/views/apis-view"
import { KeysView } from "@/components/views/keys-view"
import { LogsView } from "@/components/views/logs-view"
import { ProvidersView } from "@/components/views/providers-view"
import { QuotasView } from "@/components/views/quotas-view"
import { SettingsView } from "@/components/views/settings-view"
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Toaster } from "@/components/ui/sonner"
import { Spinner } from "@/components/ui/spinner"
import { TooltipProvider } from "@/components/ui/tooltip"

const navItems: { key: MainPage; icon: React.ComponentType<{ className?: string }> }[] = [
  { key: "Quotas", icon: Gauge },
  { key: "Providers", icon: Server },
  { key: "APIs", icon: Cable },
  { key: "Keys", icon: KeyRound },
  { key: "Logs", icon: Logs },
  { key: "Settings", icon: Settings },
]

const shortProviderNames: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Antigravity",
}

function App() {
  const [page, setPage] = useState<Page>(() => {
    const routed = parseRoute(location.hash)?.page
    const saved = readStorage("session", "viberouter.page")
    return routed ?? validPages.find(p => p === saved) ?? "Quotas"
  })
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = readStorage("local", "theme")
    if (saved === "dark" || saved === "light") return saved
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light"
  })
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [subnavFade, setSubnavFade] = useState({ left: false, right: false })
  const [data, setData] = useState<Snapshot>()
  const [initialError, setInitialError] = useState("")
  const [pollError, setPollError] = useState("")
  const [dialogError, setDialogError] = useState("")
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [rowNotices, setRowNotices] = useState<Record<string, string>>({})
  const [loadElapsed, setLoadElapsed] = useState(0)
  const [updated, stamp] = useState(0)
  const [filter, filterBy] = useState("all")
  const [dialog, modal] = useState<DialogState>()
  const [keyDialog, setKeyDialog] = useState<{ mode: "create" } | { mode: "edit"; key: ApiKey }>()
  const [keyDialogError, setKeyDialogError] = useState("")
  const [revealedKey, setRevealedKey] = useState<{
    name: string
    secret: string
    rotated?: boolean
  }>()
  const [catalog, setCatalog] = useState<string>()
  const [setup, setSetup] = useState<"codex" | "claude">()
  const [setupStatus, setSetupStatus] = useState<{ text: string; ok: boolean }>()
  const [pending, setPending] = useState<Record<string, string>>({})
  const [viewed, view] = useState<Record<string, string>>({})
  const [emailDisplay, setEmailDisplay] = useState<EmailDisplay>(() => {
    const saved = readStorage("local", "viberouter.emailDisplay")
    return saved === "blurred" || saved === "yes" ? saved : "no"
  })
  const [locked, setLocked] = useState<boolean>()
  const [category, setCategory] = useState<Category>(() => {
    const routed = parseRoute(location.hash)?.category
    const saved = readStorage("session", "viberouter.category")
    return routed ?? resolveCategory(saved) ?? "General"
  })

  const stateTag = useRef("")
  const noticeTimers = useRef<Record<string, number>>({})
  const hasDataRef = useRef(false)
  const mobileSubnavRef = useRef<HTMLElement>(null)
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
      const result = await request(
        "/api/client-setup",
        {
          client,
          base_url: location.origin,
          [`${client}_api_only`]: apiOnly,
        },
        undefined,
        `configure ${names[client]}`,
      )
      const payload = await parseJson(result)
      const path = payload?.path ?? "config file"
      const backup = payload?.backup
      setSetupStatus({
        text: `Saved ${path}. Restart the client.${backup ? ` Backup saved to ${backup}.` : ""}`,
        ok: true,
      })
      toast.success(`${names[client]} configured`)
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
    setData(cur =>
      cur && {
        ...cur,
        connections: cur.connections.map(c =>
          c.provider === target.provider ? { ...c, active: c.id === id } : c,
        ),
      },
    )
    try {
      await request("/api/edit", { action: "select", id }, undefined, "update preferred account")
      const label = official(target.provider) ? "Preferred" : "Active"
      showRowNotice(feedbackKey, label)
      toast.success(`${target.label} set as ${label.toLowerCase()}`)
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
      await request(
        "/api/edit",
        { action: "login", provider, id },
        undefined,
        `start ${names[provider]} sign-in`,
      )
      showRowNotice("provider:" + provider, "Check your browser to finish signing in", 6000)
      if (id) showRowNotice("card:" + id, "Check your browser to finish signing in", 6000)
      await refresh()
    } catch (e) {
      const msg = formatError(e, `start ${names[provider]} sign-in`)
      setRowErrors(prev => ({
        ...prev,
        ["provider:" + provider]: msg,
        ...(id ? { ["card:" + id]: msg } : {}),
      }))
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
    setData(cur =>
      cur && {
        ...cur,
        connections: cur.connections.map(item =>
          item.id === c.id ? { ...item, favorite: nextFav } : item,
        ),
      },
    )
    try {
      await request(
        "/api/edit",
        { action: "favorite", id: c.id, favorite: nextFav },
        undefined,
        "update favorite",
      )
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
      await request(
        "/api/edit",
        { action: "auto-rank", auto_rank: enabled },
        undefined,
        "update API ranking mode",
      )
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
      setRowErrors(prev => ({
        ...prev,
        "page:APIs": formatError(e, "reorder API endpoints"),
      }))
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
      await request(
        "/api/edit",
        id ? { action: "reset-metrics", id } : { action: "reset-metrics" },
        undefined,
        "reset API speed stats",
      )
      await refresh()
      if (!rethrow) {
        showRowNotice(id ? "card:" + id : "page:APIs", "Stats reset")
        toast.success("Speed stats reset")
      }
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
      await request(
        "/api/edit",
        { action: "log-settings", log_settings: next },
        undefined,
        "save log settings",
      )
      await refresh()
    } catch (e) {
      setData(cur => cur && { ...cur, logSettings: prev })
      throw e
    }
  }

  function changeEmailDisplay(next: EmailDisplay) {
    setEmailDisplay(next)
    writeStorage("local", "viberouter.emailDisplay", next)
  }

  async function saveSchedulerSettings(settings: SchedulerSettings) {
    if (!data) return
    const prev = data.schedulerSettings
    setData(cur => cur && { ...cur, schedulerSettings: settings })
    try {
      await request(
        "/api/edit",
        { action: "scheduler-settings", scheduler_settings: settings },
        undefined,
        "save scheduler settings",
      )
      await refresh()
      toast.success("Scheduler settings saved")
    } catch (e) {
      setData(cur => cur && { ...cur, schedulerSettings: prev })
      throw e
    }
  }

  async function clearCooldown(id: string) {
    const response = await fetch(`/api/cooldowns/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: {
        "x-viberouter": "dashboard",
      },
      cache: "no-store",
    })
    if (response.status === 401) {
      const payload = await parseJson(response)
      setLocked(payload?.passkey === true)
      setData(undefined)
      stateTag.current = ""
      throw Error("Sign in required")
    }
    if (!response.ok) {
      throw Error(await readErrorBody(response, "clear cooldown"))
    }
    await refresh()
    toast.success("Cooldown cleared")
  }

  async function saveModelTestSettings(next: ModelTestSettings) {
    if (!data) return
    const prev = data.modelTestSettings
    setData(cur => cur && { ...cur, modelTestSettings: next })
    try {
      await request(
        "/api/edit",
        { action: "model-test-settings", model_test_settings: next },
        undefined,
        "save model testing settings",
      )
      await refresh()
    } catch (e) {
      setData(cur => cur && { ...cur, modelTestSettings: prev })
      throw e
    }
  }

  async function saveStreamFooter(next: StreamFooterSettings) {
    if (!data) return
    const prev = data.streamFooter
    setData(cur => cur && { ...cur, streamFooter: next })
    try {
      await request(
        "/api/edit",
        { action: "stream-footer", stream_footer: next },
        undefined,
        "save stream footer settings",
      )
      await refresh()
    } catch (e) {
      setData(cur => cur && { ...cur, streamFooter: prev })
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
      if (!rethrow) {
        showRowNotice("page:Logs", "Logs cleared", 2500)
        toast.success("Logs cleared")
      }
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

  async function submitApiKeyForm(payload: ApiKeyFormPayload) {
    if (!keyDialog) return
    setKeyDialogError("")
    setScopedPending("key-dialog", keyDialog.mode === "create" ? "Creating…" : "Saving…")
    try {
      if (keyDialog.mode === "create") {
        const res = await request(
          "/api/keys",
          { action: "create", ...payload },
          undefined,
          "create API key",
        )
        const json = await parseJson(res)
        if (!json?.secret || !json?.key) {
          throw Error("Server did not return the created API key.")
        }
        setKeyDialog(undefined)
        await refresh()
        setRevealedKey({ name: json.key.name ?? payload.name, secret: json.secret })
        toast.success(`API key "${json.key.name ?? payload.name}" created`)
      } else {
        await request(
          "/api/keys",
          { action: "update", id: keyDialog.key.id, ...payload },
          undefined,
          "update API key",
        )
        setKeyDialog(undefined)
        await refresh()
        toast.success(`API key "${payload.name}" updated`)
      }
    } catch (e) {
      setKeyDialogError(
        formatError(e, keyDialog.mode === "create" ? "create API key" : "update API key"),
      )
    } finally {
      setScopedPending("key-dialog")
    }
  }

  async function copyApiKey(key: ApiKey): Promise<string> {
    const scope = "key-copy:" + key.id
    setScopedPending(scope, "Copying…")
    try {
      const res = await request(
        "/api/keys",
        { action: "reveal", id: key.id },
        undefined,
        "copy API key",
      )
      const json = await parseJson(res)
      if (!json?.secret) throw Error("Secret is unavailable for this key.")
      return json.secret
    } finally {
      setScopedPending(scope)
    }
  }

  async function toggleApiKey(key: ApiKey, enabled: boolean) {
    const scope = "key-toggle:" + key.id
    if (pending[scope]) return
    clearRowError("page:Keys")
    setScopedPending(scope, "Saving…")
    try {
      await request(
        "/api/keys",
        { action: "toggle", id: key.id, enabled },
        undefined,
        enabled ? "enable API key" : "disable API key",
      )
      await refresh()
      toast.success(enabled ? `${key.name} enabled` : `${key.name} disabled`)
    } catch (e) {
      setRowErrors(prev => ({
        ...prev,
        "page:Keys": formatError(e, enabled ? "enable API key" : "disable API key"),
      }))
    } finally {
      setScopedPending(scope)
    }
  }

  async function rotateApiKey(key: ApiKey, resetUsage: boolean) {
    const scope = "key-rotate:" + key.id
    clearRowError("page:Keys")
    setScopedPending(scope, "Rotating…")
    try {
      const res = await request(
        "/api/keys",
        { action: "rotate", id: key.id, resetUsage },
        undefined,
        "rotate API key",
      )
      const json = await parseJson(res)
      if (!json?.secret) throw Error("Server did not return the rotated API key.")
      await refresh()
      setRevealedKey({ name: json.key?.name ?? key.name, secret: json.secret, rotated: true })
      toast.success(`API key "${key.name}" rotated`)
    } finally {
      setScopedPending(scope)
    }
  }

  async function resetApiKeyUsage(key: ApiKey) {
    const scope = "key-reset:" + key.id
    clearRowError("page:Keys")
    setScopedPending(scope, "Resetting…")
    try {
      await request(
        "/api/keys",
        { action: "reset-usage", id: key.id },
        undefined,
        "reset API key usage",
      )
      await refresh()
      toast.success(`Usage reset for "${key.name}"`)
    } finally {
      setScopedPending(scope)
    }
  }

  async function deleteApiKey(key: ApiKey) {
    const scope = "key-delete:" + key.id
    clearRowError("page:Keys")
    setScopedPending(scope, "Deleting…")
    try {
      await request("/api/keys", { action: "delete", id: key.id }, undefined, "delete API key")
      await refresh()
      toast.success(`API key "${key.name}" deleted`)
    } finally {
      setScopedPending(scope)
    }
  }

  async function changeApiKeyEnforcement(enforcement: ApiKeyEnforcement) {
    const scope = "key-settings"
    if (pending[scope]) return
    const prev = data?.apiKeySettings
    clearRowError("page:Keys")
    setScopedPending(scope, "Saving…")
    setData(cur => cur && { ...cur, apiKeySettings: { enforcement } })
    try {
      await request(
        "/api/keys",
        { action: "settings", enforcement },
        undefined,
        "update API key enforcement",
      )
      await refresh()
      toast.success(
        enforcement === "required"
          ? "API keys required for relay requests"
          : enforcement === "optional"
            ? "API keys set to optional"
            : "API key enforcement set to auto",
      )
    } catch (e) {
      setData(cur => cur && { ...cur, apiKeySettings: prev })
      setRowErrors(cur => ({
        ...cur,
        "page:Keys": formatError(e, "update API key enforcement"),
      }))
    } finally {
      setScopedPending(scope)
    }
  }

  async function submitModal(body: ModalPayload) {
    const verb = body.action === "delete" ? "Removing…" : "Saving…"
    setDialogError("")
    setScopedPending("modal", verb)
    try {
      await request(
        "/api/edit",
        body,
        undefined,
        body.action === "delete" ? "remove connection" : "save changes",
      )
      if (body.id && (body.action === "update" || body.action === "delete")) {
        modelCache.delete(body.id)
        if (catalog === body.id) setCatalog(undefined)
      }
      const successMsg =
        body.action === "delete"
          ? "Removed"
          : body.action === "reading"
            ? "Limits recorded"
            : body.action === "rename"
              ? "Profile renamed"
              : body.action === "update"
                ? body.remove_key
                  ? "API key removed"
                  : body.api_key
                    ? "API key updated"
                    : body.provider === "acp"
                      ? "ACP agent updated"
                      : "Endpoint updated"
                : body.provider && official(body.provider)
                  ? "Profile added"
                  : body.provider === "acp"
                    ? "ACP agent added"
                    : "Endpoint added"
      const targetKey =
        body.action === "delete" || body.action === "add"
          ? "page:" + page
          : body.id
            ? "card:" + body.id
            : "page:" + page
      modal(undefined)
      view({})
      await refresh()
      showRowNotice(targetKey, successMsg)
      if (
        body.id &&
        (body.action === "update" || body.action === "reading" || body.action === "rename")
      ) {
        showRowNotice("page:" + page, successMsg)
      }
      toast.success(successMsg)
    } catch (e) {
      setDialogError(
        formatError(e, body.action === "delete" ? "remove connection" : "save changes"),
      )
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
    const id = window.setInterval(
      () => setLoadElapsed(Math.floor((Date.now() - start) / 1000)),
      1000,
    )
    return () => window.clearInterval(id)
  }, [data, initialError, locked])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    document.documentElement.classList.toggle("dark", theme === "dark")
    writeStorage("local", "theme", theme)
  }, [theme])

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (dialog && !pending.modal) {
          setDialogError("")
          modal(undefined)
        }
        setMobileMenuOpen(false)
        if (setup && !pending["setup:" + setup]) setSetup(undefined)
      }
    }
    window.addEventListener("keydown", esc)
    return () => window.removeEventListener("keydown", esc)
  }, [dialog, setup, pending])

  useEffect(() => {
    const el = mobileSubnavRef.current
    if (!el) return
    const updateFade = () => {
      const max = el.scrollWidth - el.clientWidth
      setSubnavFade({
        left: el.scrollLeft > 4,
        right: max - el.scrollLeft > 4,
      })
    }
    const active = el.querySelector<HTMLElement>(".mobile-subnav-item.active")
    if (active) active.scrollIntoView({ inline: "nearest", block: "nearest" })
    updateFade()
    el.addEventListener("scroll", updateFade, { passive: true })
    window.addEventListener("resize", updateFade)
    return () => {
      el.removeEventListener("scroll", updateFade)
      window.removeEventListener("resize", updateFade)
    }
  }, [page, data])

  useEffect(() => {
    return () => {
      Object.values(noticeTimers.current).forEach(window.clearTimeout)
    }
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
      setMobileMenuOpen(false)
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
    if (next === "Settings" && routeCategory) {
      writeStorage("session", "viberouter.category", routeCategory)
      setCategory(routeCategory)
    }
    filterBy("all")
    setMobileMenuOpen(false)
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
  const apiKeys = data?.apiKeys ?? []
  const activeApiKeyCount = apiKeys.filter(k => k.status === "active").length
  const totalApiKeySpend = apiKeys.reduce((sum, k) => sum + k.spentUsd, 0)
  const apiKeyEnforcement = data?.apiKeySettings?.enforcement ?? DEFAULT_API_KEY_SETTINGS.enforcement
  const endpoints = list.filter(c => !official(c.provider))
  const orderedEndpoints = orderEndpoints(endpoints, data?.apiOrder)
  const autoRankEnabled = data?.autoRank !== false
  const logSettings = mergeLogSettings(data?.logSettings)
  const modelTestSettings = mergeModelTestSettings(data?.modelTestSettings)
  const streamFooter = mergeStreamFooter(data?.streamFooter)
  const metricsRecorded = hasAnyMetrics(endpoints, data?.apiMetrics)
  const cliConnections = list.filter(c => official(c.provider))
  const detail = cliProviders.find(p => p === page)
  const groupsFor = (id: string) =>
    (data?.accountGroups?.[id] ?? [])
      .map(group => ({
        ...group,
        buckets: group.buckets.filter(
          bucket => !bucket.disabled && bucket.remaining_fraction != null,
        ),
      }))
      .filter(group => group.buckets.length)

  const hasCachedReadings = (c: Connection) => {
    const status = data?.codex[c.id]
    return (
      c.readings.length > 0 &&
      (status === "Limits unavailable" || status === "Codex unavailable")
    )
  }

  const quotaProfiles = list.filter(
    c =>
      ((c.provider === "agy" || c.provider === "acp") && groupsFor(c.id).length > 0) ||
      (official(c.provider) &&
        (hasQuota(c.provider, c.readings, data?.codex[c.id], updated) || hasCachedReadings(c))),
  )
  const profilesFor = (p: Provider) => quotaProfiles.filter(c => c.provider === p)
  const quotaProviders: Provider[] = [...cliProviders, "acp" as const].filter(
    p => profilesFor(p).length,
  )
  const sidebarAccounts = cliProviders
    .map(provider => {
      const count = list.filter(c => {
        if (c.provider !== provider) return false
        const status = data?.codex[c.id]
        return (
          status === "Signed in" ||
          status === "Monitoring" ||
          status === "Checking limits" ||
          status === "API key · no plan limits" ||
          quotaProfiles.includes(c)
        )
      }).length
      return { provider, count }
    })
    .filter(account => account.count > 0)

  const quotaFilter = quotaProviders.some(p => p === filter) ? filter : "all"
  const signingIn = Object.values(data?.codex ?? {}).includes("Signing in")
  const profileCount = detail
    ? list.filter(c => c.provider === detail).length
    : page === "Providers"
      ? cliConnections.length
      : quotaProfiles.length
  const current = list.find(c => c.id === dialog?.id)
  const connections = (p: Provider) => list.filter(c => c.provider === p)
  const installed = (p: Provider) => !!data?.installed.includes(p)

  function openDialog(next: DialogState) {
    setDialogError("")
    modal(next)
  }

  function add(p: Provider) {
    openDialog({ action: "add", provider: p })
  }

  if (locked !== undefined) {
    return (
      <>
        <Login passkey={locked} />
        <Toaster theme={theme} />
      </>
    )
  }

  const pageNotice = rowNotices["page:" + page]
  const providerNotice = detail ? rowNotices["provider:" + detail] : undefined
  const providerError = detail ? rowErrors["provider:" + detail] : undefined
  const detailLoginPending = detail
    ? pending["login:" + (connections(detail).find(c => c.active)?.id ?? detail)] ||
      pending["login:" + detail]
    : undefined
  const detailLoginDisabledReason = detail
    ? detailLoginPending
      ? "Sign-in is already starting"
      : signingIn
        ? "Finish the sign-in currently open in your browser"
        : !installed(detail)
          ? `${names[detail]} CLI is not installed on this machine`
          : undefined
    : undefined

  const headerTitle = detail
    ? names[detail]
    : page === "Quotas"
      ? "Provider quotas"
      : page === "Keys"
        ? "API Keys"
        : page === "Logs"
          ? "Request logs"
          : page === "APIs"
            ? "API endpoints"
            : page

  const headerMeta =
    page === "Settings"
      ? category
      : page === "Keys"
        ? `${activeApiKeyCount} active · ${formatUsd(totalApiKeySpend)}`
        : page === "Logs"
          ? "Compatible API requests"
          : page === "APIs"
            ? `${endpoints.length} saved`
            : `${profileCount} ${profileCount === 1 ? "profile" : "profiles"}`

  const navCount = (key: MainPage) =>
    key === "Logs"
      ? (data?.logs.length ?? "—")
      : key === "Keys"
        ? activeApiKeyCount
        : key === "Providers"
          ? cliProviders.length
          : key === "APIs"
            ? endpoints.length
            : key === "Quotas"
              ? quotaProfiles.length
              : undefined

  const brandMark = (
    <span className="flex items-center gap-2.5 min-w-0">
      <span
        className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary text-xs font-bold text-primary-foreground"
        aria-hidden="true"
      >
        V
      </span>
      <span className="truncate font-heading text-[15px] font-semibold tracking-tight text-foreground">
        VibeRouter
      </span>
    </span>
  )

  return (
    <>
      <div
        className={"vr-drawer-backdrop" + (mobileMenuOpen ? " open" : "")}
        aria-hidden="true"
        onClick={() => setMobileMenuOpen(false)}
      />
      <aside
        id="mobile-nav-drawer"
        role="dialog"
        aria-modal="true"
        className={"vr-mobile-drawer" + (mobileMenuOpen ? " open" : "")}
        aria-label="Navigation menu"
        aria-hidden={!mobileMenuOpen || undefined}
      >
        <div className="vr-mobile-drawer-head">
          {brandMark}
          <button
            type="button"
            className="vr-icon-btn"
            aria-label="Close navigation menu"
            tabIndex={mobileMenuOpen ? 0 : -1}
            onClick={() => setMobileMenuOpen(false)}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
        <div className="vr-mobile-drawer-body">
          <div className="vr-nav-section-title">Workspace</div>
          <nav className="vr-nav-list" aria-label="Mobile primary navigation">
            {navItems.map(({ key, icon: Icon }) => {
              const active = page === key
              const count = navCount(key)
              return (
                <button
                  key={key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  tabIndex={mobileMenuOpen ? 0 : -1}
                  onClick={() => go(key)}
                  className={"vr-drawer-item" + (active ? " active" : "")}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="flex-1 truncate text-left">{key}</span>
                  {count !== undefined && <span className="vr-drawer-count">{count}</span>}
                </button>
              )
            })}
          </nav>

          {sidebarAccounts.length > 0 && (
            <>
              <div className="vr-nav-section-title mt-3">Accounts</div>
              <nav className="vr-nav-list" aria-label="Mobile provider accounts">
                {sidebarAccounts.map(({ provider, count }) => {
                  const active = detail === provider
                  return (
                    <button
                      key={provider}
                      type="button"
                      aria-current={active ? "page" : undefined}
                      tabIndex={mobileMenuOpen ? 0 : -1}
                      onClick={() => go(provider)}
                      className={"vr-drawer-item" + (active ? " active" : "")}
                    >
                      <ProviderIcon p={provider} className="size-4 shrink-0" />
                      <span className="flex-1 truncate text-left">{names[provider]}</span>
                      <span className="vr-drawer-count">{count}</span>
                    </button>
                  )
                })}
              </nav>
            </>
          )}
        </div>
      </aside>

      <div className="flex min-h-screen flex-col bg-background">
        <header className="vr-topbar">
          <div className="vr-topbar-inner">
            <button
              type="button"
              className="vr-brand-btn"
              onClick={() => go("Quotas")}
              aria-label="VibeRouter home"
            >
              {brandMark}
            </button>

            <nav className="vr-topbar-track" aria-label="Primary navigation">
              {navItems.map(({ key, icon: Icon }) => {
                const active = page === key
                const count = navCount(key)
                return (
                  <button
                    key={key}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => go(key)}
                    className={"vr-topbar-pill" + (active ? " active" : "")}
                  >
                    <Icon className="vr-topbar-pill-icon" />
                    <span>{key}</span>
                    {count !== undefined && <span className="vr-topbar-count">{count}</span>}
                  </button>
                )
              })}
            </nav>

            <div className="vr-topbar-end">
              {sidebarAccounts.length > 0 && (
                <nav className="vr-account-dock" aria-label="Provider accounts">
                  {sidebarAccounts.map(({ provider, count }) => {
                    const active = detail === provider
                    return (
                      <button
                        key={provider}
                        type="button"
                        title={`${names[provider]} (${count})`}
                        aria-label={`${names[provider]} (${count})`}
                        aria-current={active ? "page" : undefined}
                        onClick={() => go(provider)}
                        className={"vr-account-dock-btn" + (active ? " active" : "")}
                      >
                        <ProviderIcon p={provider} className="size-[15px] shrink-0" />
                        {active && (
                          <span className="vr-account-dock-name">
                            {shortProviderNames[provider] ?? names[provider]}
                          </span>
                        )}
                        <span className="vr-account-dock-count">{count}</span>
                      </button>
                    )
                  })}
                </nav>
              )}

              <button
                type="button"
                className="vr-icon-btn"
                aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
                title={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
                onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              >
                {theme === "dark" ? (
                  <Sun className="size-[15px]" aria-hidden="true" />
                ) : (
                  <Moon className="size-[15px]" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                className="vr-icon-btn vr-menu-btn"
                aria-label="Open navigation menu"
                aria-expanded={mobileMenuOpen}
                aria-controls="mobile-nav-drawer"
                onClick={() => setMobileMenuOpen(true)}
              >
                <Menu className="size-[18px]" aria-hidden="true" />
              </button>
            </div>
          </div>

          <nav
            ref={mobileSubnavRef}
            className={
              "vr-mobile-subnav"
              + (subnavFade.left ? " fade-left" : "")
              + (subnavFade.right ? " fade-right" : "")
            }
            aria-label="Mobile primary sections"
          >
            {navItems.map(({ key, icon: Icon }) => {
              const active = page === key
              const count = navCount(key)
              return (
                <button
                  key={key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => go(key)}
                  className={"mobile-subnav-item vr-mobile-subnav-item" + (active ? " active" : "")}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span>{key}</span>
                  {count !== undefined && <span className="vr-topbar-count">{count}</span>}
                </button>
              )
            })}
          </nav>
        </header>

        <main className="mx-auto flex w-full max-w-[1120px] flex-1 flex-col gap-5 px-4 py-5 lg:px-7 lg:py-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
              <h1 className="truncate font-heading text-2xl font-semibold tracking-tight text-foreground">
                {headerTitle}
              </h1>
              <span className="text-sm text-muted-foreground tabular-nums">{headerMeta}</span>
              {pageNotice && (
                <Badge variant="success" role="status">
                  {pageNotice}
                </Badge>
              )}
            </div>

            {detail ? (
              <Button
                size="sm"
                disabled={!!detailLoginDisabledReason}
                aria-busy={!!detailLoginPending || undefined}
                title={detailLoginDisabledReason}
                onClick={() => startLogin(detail, connections(detail).find(c => c.active)?.id)}
              >
                {detailLoginPending ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    {detailLoginPending}
                  </>
                ) : (
                  <>
                    <Plus data-icon="inline-start" />
                    {connections(detail).some(c => data?.codex[c.id] === "Signing in")
                      ? "Check browser"
                      : `Sign in with ${names[detail]}`}
                  </>
                )}
              </Button>
            ) : page === "Keys" ? (
              <Button
                size="sm"
                onClick={() => {
                  setKeyDialogError("")
                  setKeyDialog({ mode: "create" })
                }}
              >
                <Plus data-icon="inline-start" />
                Create key
              </Button>
            ) : (
              page !== "Logs" &&
              page !== "Settings" && (
                <Button
                  size="sm"
                  onClick={() =>
                    add(
                      page === "APIs"
                        ? "openai"
                        : page === "Quotas" && quotaFilter !== "all" && quotaFilter !== "acp"
                          ? (quotaFilter as Provider)
                          : "claude",
                    )
                  }
                >
                  <Plus data-icon="inline-start" />
                  {page === "APIs" ? "Add endpoint" : "Add profile"}
                </Button>
              )
            )}
          </div>
            {pollError && data && (
              <Alert variant="destructive">
                <AlertCircle />
                <AlertDescription>{pollError}</AlertDescription>
                <AlertAction>
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={!!pending["manual-refresh"]}
                    aria-busy={!!pending["manual-refresh"] || undefined}
                    onClick={() => refresh(true)}
                  >
                    {pending["manual-refresh"] ? (
                      <>
                        <Spinner data-icon="inline-start" />
                        Refreshing…
                      </>
                    ) : (
                      "Retry now"
                    )}
                  </Button>
                </AlertAction>
              </Alert>
            )}

            {!data ? (
              initialError ? (
                <Card className="mx-auto mt-12 w-full max-w-md">
                  <CardHeader>
                    <div className="flex items-center gap-2 text-destructive">
                      <AlertCircle className="size-5 shrink-0" />
                      <CardTitle>Could not connect to VibeRouter</CardTitle>
                    </div>
                    <CardDescription>{initialError}</CardDescription>
                  </CardHeader>
                  <CardFooter>
                    <Button
                      disabled={!!pending["manual-refresh"]}
                      aria-busy={!!pending["manual-refresh"] || undefined}
                      onClick={() => refresh(true)}
                    >
                      {pending["manual-refresh"] ? (
                        <>
                          <Spinner data-icon="inline-start" />
                          Connecting…
                        </>
                      ) : (
                        "Retry now"
                      )}
                    </Button>
                  </CardFooter>
                </Card>
              ) : (
                <div className="flex flex-col gap-4">
                  <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground" role="status">
                    <span className="inline-flex items-center gap-2">
                      <Spinner className="size-4" />
                      {loadElapsed >= 10
                        ? "Connection is taking longer than expected."
                        : loadElapsed >= 5
                          ? "Still connecting to VibeRouter…"
                          : "Connecting to VibeRouter…"}
                    </span>
                    {loadElapsed >= 10 && (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={!!pending["manual-refresh"]}
                        aria-busy={!!pending["manual-refresh"] || undefined}
                        onClick={() => refresh(true)}
                      >
                        {pending["manual-refresh"] ? (
                          <>
                            <Spinner data-icon="inline-start" />
                            Retrying…
                          </>
                        ) : (
                          "Retry now"
                        )}
                      </Button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2" aria-hidden="true">
                    {[0, 1].map(i => (
                      <Card key={i}>
                        <CardHeader>
                          <div className="flex items-center justify-between gap-4">
                            <Skeleton className="h-5 w-36" />
                            <Skeleton className="h-5 w-20" />
                          </div>
                        </CardHeader>
                        <CardContent className="flex flex-col gap-3">
                          <Skeleton className="h-14 w-full" />
                          <Skeleton className="h-32 w-full" />
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                </div>
              )
            ) : page === "Settings" ? (
              <SettingsView
                data={data}
                category={category}
                orderedEndpoints={orderedEndpoints}
                endpoints={endpoints}
                cliConnections={cliConnections}
                autoRankEnabled={autoRankEnabled}
                logSettings={logSettings}
                modelTestSettings={modelTestSettings}
                streamFooter={streamFooter}
                emailDisplay={emailDisplay}
                updated={updated}
                onSelectCategory={selectCategory}
                onChangeEmailDisplay={changeEmailDisplay}
                onAutoRank={enabled => setAutoRank(enabled, true)}
                onResetMetrics={() => resetMetrics(undefined, true)}
                onOpenAPIs={() => go("APIs")}
                onSavePriorities={async priorities => {
                  await request(
                    "/api/edit",
                    { action: "priorities", priorities },
                    undefined,
                    "save source priority",
                  )
                  setData(cur => cur && { ...cur, priorities })
                  await refresh()
                }}
                onSaveAutoStartLimits={async autoStartLimits => {
                  await request(
                    "/api/edit",
                    { action: "auto-start-limits", auto_start_limits: autoStartLimits },
                    undefined,
                    "save auto-start limits",
                  )
                  setData(cur => cur && { ...cur, autoStartLimits })
                  await refresh()
                }}
                onSaveLogSettings={saveLogSettings}
                onClearLogs={() => clearLogs(true)}
                onSaveModelTestSettings={saveModelTestSettings}
                onSaveStreamFooter={saveStreamFooter}
                onSaveSchedulerSettings={saveSchedulerSettings}
                onSaveProxy={async body => {
                  await request("/api/edit", body, undefined, "save proxy settings")
                  modelCache.clear()
                  await refresh()
                }}
                onRefresh={() => refresh()}
              />
            ) : page === "Quotas" || detail ? (
              <QuotasView
                data={data}
                page={page}
                detail={detail}
                cliConnections={cliConnections}
                quotaProfiles={quotaProfiles}
                quotaProviders={quotaProviders}
                quotaFilter={quotaFilter}
                profileCount={profileCount}
                updated={updated}
                pollError={pollError}
                pending={pending}
                rowErrors={rowErrors}
                rowNotices={rowNotices}
                viewed={viewed}
                signingIn={signingIn}
                cooldowns={data.cooldowns}
                emailDisplay={emailDisplay}
                providerNotice={providerNotice}
                providerError={providerError}
                detailLoginPending={detailLoginPending}
                detailLoginDisabledReason={detailLoginDisabledReason}
                groupsFor={groupsFor}
                profilesFor={profilesFor}
                connections={connections}
                installed={installed}
                hasCachedReadings={hasCachedReadings}
                onFilterChange={filterBy}
                onViewChange={(provider, id) => view({ ...viewed, [provider]: id })}
                onRefresh={refresh}
                onGo={go}
                onAdd={add}
                onOpenDialog={openDialog}
                onSelectConnection={selectConnection}
                onStartLogin={startLogin}
              />
            ) : page === "Providers" ? (
              <ProvidersView
                data={data}
                quotaProfiles={quotaProfiles}
                pending={pending}
                rowErrors={rowErrors}
                rowNotices={rowNotices}
                signingIn={signingIn}
                cooldowns={data.cooldowns}
                emailDisplay={emailDisplay}
                connections={connections}
                installed={installed}
                onGo={go}
                onAdd={add}
                onOpenDialog={openDialog}
                onSelectConnection={selectConnection}
                onStartLogin={startLogin}
                onClearCooldown={clearCooldown}
                onOpenSetup={client => {
                  setSetupStatus(undefined)
                  setSetup(client)
                }}
              />
            ) : page === "APIs" ? (
              <ApisView
                data={data}
                orderedEndpoints={orderedEndpoints}
                autoRankEnabled={autoRankEnabled}
                metricsRecorded={metricsRecorded}
                modelTestSettings={modelTestSettings}
                catalog={catalog}
                dialog={dialog}
                pending={pending}
                rowErrors={rowErrors}
                rowNotices={rowNotices}
                groupsFor={groupsFor}
                onAdd={add}
                onOpenDialog={openDialog}
                onSetCatalog={setCatalog}
                onSetAutoRank={enabled => void setAutoRank(enabled)}
                onReorder={(id, delta) => void reorderEndpoint(id, delta)}
                onToggleFavorite={c => void toggleFavorite(c)}
                onResetMetrics={id => void resetMetrics(id)}
                onJumpToAcpQuotas={id => {
                  view({ ...viewed, acp: id })
                  go("Quotas")
                  filterBy("acp")
                }}
                onGo={go}
                onSavePrice={async (id, model, price) => {
                  await request("/api/edit", { action: "price", id, model, price })
                  await refresh()
                }}
                onAutoResolvePrice={async id => {
                  await request("/api/edit", { action: "auto-price", id })
                  await refresh()
                }}
                onSaveModelAvailability={async (id, model, disabled) => {
                  await request(
                    "/api/edit",
                    { action: "model-availability", id, model, disabled },
                    undefined,
                    "save model availability",
                  )
                  await refresh()
                }}
              />
            ) : page === "Keys" ? (
              <KeysView
                apiKeys={apiKeys}
                enforcement={apiKeyEnforcement}
                endpoints={orderedEndpoints}
                relayTokenRequired={data.relayTokenRequired}
                pending={pending}
                rowErrors={rowErrors}
                onCreate={() => {
                  setKeyDialogError("")
                  setKeyDialog({ mode: "create" })
                }}
                onEdit={key => {
                  setKeyDialogError("")
                  setKeyDialog({ mode: "edit", key })
                }}
                onCopy={copyApiKey}
                onToggle={toggleApiKey}
                onRotate={rotateApiKey}
                onResetUsage={resetApiKeyUsage}
                onDelete={deleteApiKey}
                onChangeEnforcement={changeApiKeyEnforcement}
              />
            ) : (
              <LogsView
                logs={data.logs}
                logSettings={logSettings}
                connections={data.connections}
                emailDisplay={emailDisplay}
                pending={pending}
                rowErrors={rowErrors}
                onSaveLogSettings={saveLogSettings}
                onOpenLogSettings={openLogSettings}
                onClearLogs={() => void clearLogs(false)}
                onGo={go}
              />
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
          onClose={() => {
            if (!pending["setup:" + setup]) setSetup(undefined)
          }}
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
          onChangeProvider={provider => modal({ ...dialog, provider })}
          onClose={closeModal}
          onSubmit={submitModal}
        />
      )}

      {keyDialog && data && (
        <ApiKeyDialog
          apiKey={keyDialog.mode === "edit" ? keyDialog.key : undefined}
          endpoints={orderedEndpoints}
          rules={data.rules}
          busy={!!pending["key-dialog"]}
          error={keyDialogError}
          onClose={() => {
            if (!pending["key-dialog"]) {
              setKeyDialogError("")
              setKeyDialog(undefined)
            }
          }}
          onSubmit={submitApiKeyForm}
        />
      )}

      {revealedKey && data && (
        <ApiKeySecretDialog
          keyName={revealedKey.name}
          secret={revealedKey.secret}
          rotated={revealedKey.rotated}
          port={data.port}
          onClose={() => setRevealedKey(undefined)}
        />
      )}

      <Toaster theme={theme} />
    </>
  )
}

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <TooltipProvider>
      <App />
    </TooltipProvider>
  </ErrorBoundary>,
)
