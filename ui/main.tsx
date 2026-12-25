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
} from "lucide-react"
import claude from "@lobehub/icons-static-svg/icons/claude-color.svg"
import codex from "@lobehub/icons-static-svg/icons/codex-color.svg"
import agy from "@lobehub/icons-static-svg/icons/antigravity-color.svg"
import openai from "@lobehub/icons-static-svg/icons/openai.svg"
import anthropic from "@lobehub/icons-static-svg/icons/anthropic.svg"
import { combinedTimeline, evenPaceLeft, hasQuota, hour, nearestQuotaLine, paceTimeline, quotaAt, type Reading } from "./quota"
import "./main.css"

const brands = { claude, codex, agy, openai, anthropic }
const names = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  openai: "OpenAI",
  anthropic: "Anthropic",
}
type Provider = keyof typeof names
const providers = Object.keys(names) as Provider[]
const official = (p: Provider) => providers.indexOf(p) < 3
const cliProviders = providers.filter(official)
type Connection = {
  id: string
  label: string
  provider: Provider
  url: string
  favicon: string
  hasKey: boolean
  active: boolean
  readings: Reading[]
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
type Bucket = { window: string; remaining_fraction?: number; reset_time?: string; disabled: boolean; history: [number, number][] }
type Snapshot = {
  proxies: Record<string,string>
  password: boolean
  passkey: boolean
  priorities: Priorities
  rules: Rule[]
  codex: Record<string,string>
  accountGroups: Record<string, { name: string; buckets: Bucket[] }[]>
  installed: string[]
  connections: Connection[]
  relayTokenRequired: boolean
  localSetup: boolean
  port: number
  logs: { time: number; provider: Provider; label?: string; status: number; path: string; ms: number }[]
}
function Icon({ p }: { p: Provider }) {
  return <img width="22" height="22" className={official(p) ? "" : "mono"} src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(brands[p])}`} alt="" />
}
function EndpointIcon({ endpoint }: { endpoint: Connection }) {
  const src = endpoint.favicon || new URL("/favicon.ico", endpoint.url).href
  const [failed, setFailed] = useState(false)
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
  const last = account.readings.at(-1)!
  const now = Date.now()
  const { observed, forecast, sparseWeekly, weeklyScale, cachePercent } = combinedTimeline(account.readings, now)
  const pace = paceTimeline(last, now, weeklyScale)
  const latest = observed.at(-1)!
  const [zoom, setZoom] = useState(6)
  const fullStart = Math.min(observed[0].time, last.time - 60000)
  const fullEnd = forecast.at(-1)?.time ?? (pace.length ? Math.min(last.short_reset, last.week_reset) : last.time)
  const start = zoom === 0 ? fullStart : Math.max(fullStart, last.time - zoom * hour / 4)
  const end = zoom === 0 ? fullEnd : Math.min(fullEnd, start + zoom * hour)
  const x = (t: number) => 100 * (t - start) / (end - start)
  const empty = forecast.find(point => point.left === 0)
  const stale = now >= Math.min(last.short_reset, last.week_reset)
  const path = (points: typeof observed) =>
    points.map(({ time, left }, i) => (i ? "L" : "M") + x(time) + " " + (100 - left)).join(" ")
  const [hover, setHover] = useState<{ x: number; y: number; width: number; height: number }>()
  const hit = hover && nearestQuotaLine([
    { label: "Used", points: observed },
    { label: "Projected", points: forecast },
    { label: "Even pace", points: pace },
  ], start, end, hover.width, hover.height, hover.x, hover.y)
  const hoverTime = hover === undefined ? undefined : start + (end - start) * hover.x / hover.width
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
          <span key={step}>{(end - start >= 24 * hour ? when : time)(start + (end - start) * step / 3)}</span>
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
  const x = (t: number) => 100 * (t - start) / (end - start)
  const line = samples.map(([t, value], i) => (i ? "L" : "M") + x(t) + " " + (100 - value * 100)).join(" ")
  const duration = bucket.window === "5h" ? 5 * hour : 168 * hour
  return <>
    <div className="plot bucket-plot" role="img" aria-label={bucket.window + " quota history, " + Math.round(last[1] * 100) + "% left"}>
      {[100, 50, 0].map(v => <span className="tick" key={v} style={{ top: 100 - v + "%" }}>{v}%</span>)}
      <svg className="quota-series" viewBox="0 0 100 100" preserveAspectRatio="none">
        {target != null && <path className="pace-line" d={`M${x(reset - duration)} 0 L100 100`} strokeDasharray="2 4"><title>Even pace</title></path>}
        <path d={line}><title>Used</title></path>
      </svg>
      <div className="reading-dot" title={when(last[0])} style={{ left: x(last[0]) + "%", top: 100 - last[1] * 100 + "%" }} />
    </div>
    <div className="axis quota-axis"><span>{when(start)}</span><span>{when(end)}</span></div>
  </>
}

const pages = { Quotas: Gauge, Providers: Server, APIs: Cable, Logs, Settings }
type Page = keyof typeof pages | Provider
type Dialog = { action: "reading" | "add" | "delete" | "update" | "rename"; provider: Provider; id?: string }
function App() {
  const [page, setPage] = useState<Page>(() => {
    const saved = sessionStorage.getItem("viberouter.page")
    return [...Object.keys(pages) as Page[], ...cliProviders].find(page => page === saved) ?? "Quotas"
  }),
    [theme, setTheme] = useState(localStorage.theme || "light"),
    [collapsed, collapse] = useState(false),
    [mobile, drawer] = useState(false)
  const [data, setData] = useState<Snapshot>(),
    [error, setError] = useState(""),
    [updated, stamp] = useState(0),
    [filter, filterBy] = useState("all"),
    [dialog, modal] = useState<Dialog>(),
    [catalog, setCatalog] = useState<string>(),
    [setup, setSetup] = useState<"codex" | "claude">(),
    [setupStatus, setSetupStatus] = useState<{ text: string; ok: boolean }>(),
    [busy, setBusy] = useState(false),
    [viewed, view] = useState<Record<string, string>>({})
  const [locked,setLocked]=useState<boolean>()
  const categories=["Routing","Login","Proxy"]
  const [category,setCategory]=useState(()=>categories.find(x=>x===sessionStorage.getItem("viberouter.category"))??"Routing")
  const stateTag = useRef("")
  async function request(url: string, body?: object, tag?: string) {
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
    if(response.status===401){
      setLocked((await response.json()).passkey===true)
      setData(undefined)
      stateTag.current=""
      throw Error("Sign in required")
    }
    if (!response.ok && response.status !== 304) throw Error(await response.text())
    return response
  }
  async function refresh() {
    try {
      const result = await request("/api/state", undefined, stateTag.current)
      if (result.status !== 304) {
        setData(await result.json())
        setLocked(undefined)
        stateTag.current = result.headers.get("etag") ?? ""
      }
      stamp(Date.now())
      setError("")
    } catch (e) {
      setError(String(e))
    }
  }
  async function applySetup(client: "codex" | "claude") {
    setBusy(true)
    setSetupStatus(undefined)
    try {
      const result = await request("/api/client-setup", { client, base_url: location.origin })
      const { path, backup } = await result.json()
      setSetupStatus({ text: `Saved ${path}. Restart the client.${backup ? ` Backup saved to ${backup}.` : ""}`, ok: true })
    } catch (e) {
      setSetupStatus({ text: e instanceof Error ? e.message : String(e), ok: false })
    } finally {
      setBusy(false)
    }
  }
  async function edit(body: object) {
    setBusy(true)
    try {
      await request("/api/edit", body)
      if (dialog?.action === "update" || dialog?.action === "delete") setCatalog(undefined)
      modal(undefined)
      view({})
      await refresh()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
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
    document.documentElement.dataset.theme = theme
    localStorage.theme = theme
  }, [theme])
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        modal(undefined)
        drawer(false)
        setSetup(undefined)
      }
    }
    window.addEventListener("keydown", esc)
    return () => window.removeEventListener("keydown", esc)
  }, [])
  function go(next: Page) {
    sessionStorage.setItem("viberouter.page", next)
    setPage(next)
    filterBy("all")
    drawer(false)
    document.documentElement.scrollTop = 0
  }
  const list = data?.connections || []
  const endpoints = list.filter((c) => !official(c.provider))
  const detail = cliProviders.find(p => p === page)
  const groupsFor = (id: string) => (data?.accountGroups?.[id] ?? []).map(group => ({
    ...group, buckets: group.buckets.filter(bucket => !bucket.disabled && bucket.remaining_fraction != null),
  })).filter(group => group.buckets.length)
  const quotaProfiles = list.filter(c => official(c.provider) && (
    (c.provider === "agy" && groupsFor(c.id).length > 0) ||
    hasQuota(c.provider, c.readings, data?.codex[c.id], updated)
  ))
  const profilesFor = (p: Provider) => quotaProfiles.filter(c => c.provider === p)
  const quotaProviders = cliProviders.filter(p => profilesFor(p).length)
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
  const profileCount = detail ? list.filter(c => c.provider === detail).length : page === "Providers" ? list.length - endpoints.length : quotaProfiles.length
  const current = list.find((c) => c.id === dialog?.id)
  const connections = (p: Provider) => list.filter((c) => c.provider === p)
  const installed = (p: Provider) => data?.installed.includes(p)
  function add(p: Provider) {
    setError("")
    modal({ action: "add", provider: p })
  }
  const logo = (
    <div className="brand-mark">
      <b className="logo">V</b>
      <span className="brand-name">VibeRouter</span>
    </div>
  )
  if(locked!==undefined)return <Login passkey={locked}/>
  const notice = error && <div role="alert">{error}</div>
  return (
    <>
      <div className="mobile-bar">
        <button
          className="menu-btn"
          aria-label="Menu"
          onClick={() => {
            collapse(false)
            drawer(true)
          }}
        >
          <Menu size={18} />
        </button>
        {logo}
      </div>
      {mobile && <div className="drawer-backdrop open" onClick={() => drawer(false)} />}
      <div className={"shell " + (collapsed ? "collapsed" : "")}>
        <aside className={"sidebar " + (mobile ? "mobile-open" : "")}>
          <div className="brand-row">
            {logo}
            <button className="collapse-btn" aria-label="Toggle sidebar" onClick={() => collapse(!collapsed)}>
              {collapsed ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
            </button>
          </div>
          <div className="nav-section-title">Workspace</div>
          <nav className="nav-list">
            {(Object.keys(pages) as (keyof typeof pages)[]).map((k) => {
              const I = pages[k]
              return (
                <button
                  key={k}
                  title={k}
                  onClick={() => go(k)}
                  className={"nav-item " + (k === page ? "active" : "")}
                >
                  <I />
                  <span className="nav-label">{k}</span>
                  {k !== "Settings" && <span className="nav-count">
                    {k === "Logs" ? data?.logs.length : k === "Providers" ? cliProviders.length : k === "APIs" ? endpoints.length : quotaProfiles.length}
                  </span>}
                </button>
              )
            })}
          </nav>
          {sidebarAccounts.length > 0 && <>
            <div className="nav-section-title">Accounts</div>
            <nav className="nav-list" aria-label="Provider accounts">
              {sidebarAccounts.map(({ provider, count }) => (
                <button key={provider} title={names[provider]} onClick={() => go(provider)}
                  className={"nav-item " + (detail === provider ? "active" : "")}>
                  <Icon p={provider} /><span className="nav-label">{names[provider]}</span>
                  <span className="nav-count">{count}</span>
                </button>
              ))}
            </nav>
          </>}
          <div className="sidebar-spacer" />
          <div className="sidebar-footer">
            <button
              className="theme-btn"
              aria-label="Change theme"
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
            </div>
            {detail ? (
              <button className="btn btn-primary" disabled={busy || signingIn || !installed(detail)}
                onClick={() => edit({ action: "login", provider: detail, id: connections(detail).find(c => c.active)?.id })}>
                <Plus />{connections(detail).some(c => data?.codex[c.id] === "Signing in") ? "Check browser" : "Sign in with " + names[detail]}
              </button>
            ) : page !== "Logs" && page !== "Settings" && (
              <button className="btn btn-primary" onClick={() => add(page === "APIs" ? "openai" : "claude")}>
                <Plus />
                {page === "APIs" ? "Add endpoint" : "Add profile"}
              </button>
            )}
          </header>
          {!dialog && notice}
          {!data ? (
            <p>Connecting to VibeRouter…</p>
          ) : page === "Settings" ? (
            <>
              <div className="filter-strip">{categories.map(tab=><button key={tab} className={"pill "+(category===tab?"active":"")} aria-pressed={category===tab} onClick={()=>{setCategory(tab);sessionStorage.setItem("viberouter.category",tab)}}>{tab}</button>)}</div>
              {category==="Login"?<Login data={data} passkey={data.passkey}/>:category==="Proxy"?<section className="routing">
                <h2>Outbound proxy</h2>
                <p>Use HTTP, HTTPS, SOCKS5 or SOCKS5H. API requests use changes immediately. Relaunch CLI sessions to pick up proxy environment variables.</p>
                {[undefined,...data.connections.filter(a=>official(a.provider)),...endpoints].map(c=><React.Fragment key={c?.id??"global"}>
                  {c===data.connections.find(a=>official(a.provider))&&c&&<h2>Accounts</h2>}
                  {c===endpoints[0]&&c&&<h2>API endpoints</h2>}
                  <ProxyRow connection={c} data={data} save={async body=>{await request("/api/edit",body);await refresh()}}/>
                </React.Fragment>)}
              </section>:<RoutingSettings endpoints={endpoints} saved={data.priorities} rules={data.rules} openAPIs={() => go("APIs")}
              save={async priorities => {
                await request("/api/edit", { action: "priorities", priorities })
                setData(current => current && { ...current, priorities })
                await refresh()
              }} />}
            </>
          ) : page === "Quotas" && !quotaProfiles.length ? (
            <div className="empty">
              <span>No quota data available.</span>
              <button className="btn" onClick={() => go("Providers")}>Manage providers</button>
            </div>
          ) : page === "Quotas" || detail ? (
            <>
              {detail ? <div className="account-toolbar">
                <button className="expand-trigger" onClick={() => go("Providers")}><ChevronLeft size={14} /> All providers</button>
                <button className="btn" onClick={() => add(detail)}><Plus size={14} /> Add profile</button>
              </div> : <div className="filter-strip">
                {["all" as const, ...quotaProviders].map((p: Provider | "all") => (
                  <button
                    key={p}
                    className={"pill " + (quotaFilter === p ? "active" : "")}
                    onClick={() => filterBy(p)}
                  >
                    {p === "all" ? (
                      "All"
                    ) : (
                      <>
                        <Icon p={p} />
                        {names[p]}
                      </>
                    )}
                    <span className="pill-count">{p === "all" ? profileCount : profilesFor(p).length}</span>
                  </button>
                ))}
              </div>}
              <div className="toolbar">
                <div className="legend">
                  <span>Used</span>
                  <span>Projected</span>
                  <span className="pace-key">Even pace</span>
                </div>
                <div className="sync-time">
                  <Clock3 size={14} />
                  Checked {time(updated)}
                </div>
              </div>
              <div className="cards-stack">
                {detail && !connections(detail).length && <div className="empty">
                  {installed(detail) ? "Sign in or add a profile to track quotas." : "Install " + names[detail] + " to sign in."}
                </div>}
                {(detail ? connections(detail) : quotaProviders
                  .filter(p => quotaFilter === "all" || quotaFilter === p)
                  .map(p => {
                    const group = profilesFor(p)
                    return group.find(c => c.id === viewed[p]) || group.find(c => c.active) || group[0]
                  })).map(c => {
                    const p = c.provider
                    const group = profilesFor(p)
                    const quotaGroups = groupsFor(c.id)
                    const available = quotaProfiles.includes(c)
                    const status = data.codex[c.id]
                    return (
                      <article
                        className="provider-card"
                        key={c.id}
                        style={
                          {
                            "--tone": "var(--c-" + (p === "agy" ? "antigravity" : p) + ")",
                          } as React.CSSProperties
                        }
                      >
                        <div className="card-body">
                          <div className="card-top">
                            <div className="card-id">
                              <Icon p={p} />
                              <span className="provider-name">{detail ? c.label : names[p]}</span>
                              {detail ? c.active && <span className="mode-tag cli">Preferred</span> : <span className="mode-tag cli">Official CLI</span>}
                            </div>
                            {detail ? <div className="client-actions">
                              {!c.active && <button className="btn" disabled={busy} onClick={() => edit({ action: "select", id: c.id })}>Make preferred</button>}
                              <button className="btn" onClick={() => modal({ action: "rename", provider: p, id: c.id })}>Rename</button>
                              <button className="quota-link" disabled={busy || status === "Signing in"} aria-label={"Remove " + c.label}
                                title="Remove profile" onClick={() => modal({ action: "delete", provider: p, id: c.id })}><Trash2 size={16} /></button>
                            </div> : group.length > 1 ? (
                              <select
                                aria-label="Viewing profile"
                                className="select-pill"
                                value={c.id}
                                onChange={(e) => view({ ...viewed, [p]: e.target.value })}
                              >
                                {group.map((a) => (
                                  <option key={a.id} value={a.id}>
                                    {a.label}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <span className="page-meta">{c?.label}</span>
                            )}
                          </div>
                          {!detail && p==="codex" && group.length>1 && <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBlock:12}}>
 {group.map(a=>{const r=a.readings.at(-1);return <button key={a.id} className="btn" aria-pressed={a.id===c.id} style={{borderColor:a.id===c.id?"currentColor":undefined}} onClick={()=>view({...viewed,codex:a.id})}>{a.label}{a.active?" (default)":""} · {r?"5h "+r.short+"% · Week "+r.week+"%":data.codex[a.id]||"Checking"}</button>})}
 </div>}
                          {!available ? (
                            <p className="account-status">{status === "Signing in" ? "Complete sign-in in your browser." :
                              p === "claude" ? "Launch Claude Code through VibeRouter or record limits to see quota history." : "No quota data available."}</p>
                          ) : p === "agy" && quotaGroups.length ? (
                            <div className="agy-usage">
                              {quotaGroups.map(group => <section key={group.name}>
                                <h3>{group.name}</h3>
                                {group.buckets.map(bucket => (
                                  <div key={bucket.window}>
                                  <QuotaMeter period={bucket.window}
                                    left={bucket.disabled || bucket.remaining_fraction == null ? undefined : Math.round(bucket.remaining_fraction * 100)}
                                    reset={bucket.reset_time ? Date.parse(bucket.reset_time) : undefined} />
                                  {detail && <BucketGraph bucket={bucket} />}
                                  </div>
                                ))}
                              </section>)}
                            </div>
                          ) : (
                            <QuotaChart key={c.id} account={c} />
                          )}
                        </div>
                        <footer className="card-footer">
                          <span>{status || (installed(p) ? "CLI installed" : "CLI missing")}</span>
                          <div className="client-actions">
                            {detail && !available && <button className="btn" disabled={busy || signingIn || !installed(p)}
                              onClick={() => edit({ action: "login", id: c.id })}>Sign in</button>}
                            {p !== "codex" && !quotaGroups.length && <button className="btn"
                              onClick={() => modal({ action: "reading", provider: p, id: c.id })}>Record limits</button>}
                            {!detail && <button className="expand-trigger" onClick={() => go(p)}>Manage accounts <ChevronRight size={14} /></button>}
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
                        const group = connections(p),
                          c = group.find((c) => c.active)
                        return (
                          <div key={p} className="connection connection-grid">
                            <div className="connection-id">
                              <Icon p={p} />
                              <div>
                                <button className="connection-name expand-trigger" onClick={() => go(p)}>{names[p]}</button>
                                <span className="connection-note">
                                  {installed(p) ? "Installed" : "CLI missing"}
                                </span>
                              </div>
                            </div>
                            <div>
                                <select
                                  className="select-pill"
                                  aria-label={names[p]}
                                  disabled={busy}
                                  value={c?.id || ""}
                                  onChange={(e) =>
                                    e.target.value === "add"
                                      ? add(p)
                                      : edit({ action: "select", id: e.target.value })
                                  }
                                >
                                  {!c && (
                                    <option disabled value="">
                                      Select connection
                                    </option>
                                  )}
                                  {group.map((a) => (
                                    <option value={a.id} key={a.id}>
                                      {a.label}
                                    </option>
                                  ))}
                                  <option value="add">+ Add profile</option>
                                </select>
                              <span className="connection-note">{c && data.codex[c.id]}</span>
                            </div>
                            <div className="client-actions">
                              <button className="btn" disabled={busy || !installed(p) || signingIn}
                                onClick={() => { go(p); edit({ action: "login", provider: p, id: c?.id }) }}>
                                {group.some(a => data.codex[a.id] === "Signing in") ? "Check browser" : "Sign in with " + names[p]}
                              </button>
                              {c && p !== "codex" && !quotaProfiles.includes(c) && (
                                <button className="btn" onClick={() => modal({ action: "reading", provider: p, id: c.id })}>
                                  Record limits
                                </button>
                              )}
                              {(p === "codex" || p === "claude") && (
                                <button className="btn" onClick={() => {
                                  setSetupStatus(undefined)
                                  setSetup(p)
                                }}>{data.localSetup ? "Set up proxy" : "Setup instructions"}</button>
                              )}
                            </div>
                            <button className="quota-link" aria-label={"Manage " + names[p] + " accounts"}
                              title="Manage accounts" onClick={() => go(p)}><ChevronRight size={17} /></button>
                          </div>
                        )
                      })}
                  </div>
                </section>
              <div className="provider-help codex-launch-help">
                <span>Launch with the most available quota</span>
                <code>viberouter launch codex</code>
                <span>Pin an account for one session</span>
                <code>viberouter launch codex --account "Work"</code>
                <span>Monitor Claude Code during a session</span>
                <code>viberouter launch claude</code>
                <span>Use the native Antigravity account</span>
                <code>viberouter launch agy</code>
              </div>
            </>
          ) : page === "APIs" ? (
              <section className="connections">
                <div className="directory-list">
                  {!endpoints.length && <p className="endpoint-empty">No API endpoints yet.</p>}
                  {endpoints.map((c) => (
                    <div className="connection" key={c.id}>
                      <div className="endpoint-row">
                        <div className="connection-id">
                          <EndpointIcon key={c.favicon || c.url} endpoint={c} />
                          <div>
                            <div className="connection-name">{c.label}</div>
                            <span className="connection-note" title={c.url}>{c.url}</span>
                          </div>
                        </div>
                        <div>
                          <span className="connection-note">{names[c.provider]} compatible</span>
                          <span className="connection-note">{c.hasKey ? "Key saved" : "No saved key"}</span>
                        </div>
                        <div className="endpoint-actions">
                          {c.active ? <span className="mode-tag api">Active</span> : (
                            <button className="btn" disabled={busy} onClick={() => edit({ action: "select", id: c.id })}>
                              Use endpoint
                            </button>
                          )}
                          <button className="btn" aria-expanded={catalog === c.id} onClick={() =>
                            setCatalog(catalog === c.id ? undefined : c.id)
                          }>{catalog === c.id ? "Hide models" : "View models"}</button>
                          <button className="btn" disabled={busy} onClick={() => {
                            setError("")
                            modal({ action: "update", provider: c.provider, id: c.id })
                          }}>Edit</button>
                          <button className="quota-link" aria-label={"Remove " + c.label}
                            onClick={() => modal({ action: "delete", provider: c.provider, id: c.id })}>
                            <Trash2 size={16} />
                          </button>
                        </div>
                      </div>
                      {catalog === c.id && <EndpointModels id={c.id} />}
                    </div>
                  ))}
                </div>
                <p className="provider-help api-forwarding-help">
                  {data.relayTokenRequired ? "API forwarding requires the relay token." : <>
                    The relay accepts any nonempty API key. Anyone who can reach it can use saved endpoint keys.
                    Set <code>VIBEROUTER_TOKEN</code> to restrict access.
                  </>}
                </p>
              </section>
          ) : (
            <div className="table-card table-scroll">
              {!data.logs.length ? (
                <div className="empty">No API requests yet.</div>
              ) : (
                <table className="log-table">
                  <thead>
                    <tr>
                      {["Time", "Provider", "Path", "Status", "Headers in"].map((x) => (
                        <th key={x}>{x}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.logs.map((log, i) => (
                      <tr key={i}>
                        <td>{when(log.time)}</td>
                        <td>{log.label || names[log.provider]}</td>
                        <td>{log.path}</td>
                        <td>{log.status}</td>
                        <td>{log.ms.toFixed(1)} ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </main>
      </div>
      {setup && data && (
        <ClientSetup client={setup} data={data} busy={busy} status={setupStatus}
          onApply={() => applySetup(setup)} onClose={() => setSetup(undefined)} />
      )}
      {dialog && (
        <div className="modal-overlay open">
          <form
            className="modal"
            role="dialog"
            aria-modal="true"
            onSubmit={(e) => {
              e.preventDefault()
              const fields = Object.fromEntries(new FormData(e.currentTarget))
              if (dialog.action === "reading") for (const k in fields) fields[k] = Number(fields[k]) as any
              edit({ ...dialog, ...fields, remove_key: fields.remove_key === "on" })
            }}
          >
            <div className="modal-head">
              <h2 className="modal-title">
                {dialog.action === "reading"
                  ? "Record limits"
                  : dialog.action === "delete"
                    ? "Remove connection?"
                    : dialog.action === "rename" ? "Rename profile" : dialog.action === "update" ? "Edit endpoint" : page === "APIs" ? "Add endpoint" : "Add profile"}
              </h2>
              <button type="button" className="icon-sm-btn" onClick={() => modal(undefined)}>
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              {notice}
              {dialog.action === "delete" ? (
                <p>
                  Remove {current?.label}? {data?.rules.some(rule => rule.endpoint === dialog.id) && "This also removes its model rules."}
                  {official(dialog.provider) && " This removes its quota history. CLI files stay on disk."}
                </p>
              ) : dialog.action === "reading" ? (
                <>
                  {[
                    ["short", "5-hour remaining (%)", 100],
                    ["hours", "Hours until reset", 5],
                    ["week", "Weekly remaining (%)", 100],
                    ["days", "Days until weekly reset", 7],
                  ].map(([k, label, max]) => (
                    <label key={k}>
                      {label}
                      <input
                        className="field-input"
                        type="number"
                        step="any"
                        min={k === "hours" || k === "days" ? 0.001 : 0}
                        max={max}
                        name={String(k)}
                        required
                      />
                    </label>
                  ))}
                </>
              ) : (
                <>
                  {dialog.action === "add" && !detail && <select
                    aria-label="Provider"
                    className="field-select"
                    value={dialog.provider}
                    onChange={(e) => modal({ ...dialog, provider: e.target.value as Provider })}
                  >
                    {providers
                      .filter((p) => official(p) === (page !== "APIs"))
                      .map((p) => (
                        <option key={p} value={p}>
                          {names[p]} {official(p) ? "CLI" : "compatible API"}
                        </option>
                      ))}
                  </select>}
                  <label>
                    Name
                    <input name="label" defaultValue={current?.label} placeholder={official(dialog.provider) ? "Work" : "My endpoint"} required maxLength={80} className="field-input" />
                  </label>
                  {official(dialog.provider) ? (
                    dialog.action === "add" && <p>Saving makes this profile preferred. Sign in on the {names[dialog.provider]} accounts page.</p>
                  ) : (
                    <>
                      <label>
                        Base URL
                        <input
                          className="field-input"
                          type="url"
                          required
                          name="url"
                          defaultValue={current?.url}
                          placeholder="https://api.example.com/v1"
                        />
                      </label>
                      <label>
                        Favicon URL (optional)
                        <input className="field-input" type="url" name="favicon"
                          defaultValue={current?.favicon} placeholder="https://example.com/favicon.ico" />
                      </label>
                      <label>
                        API key (optional)
                        <input className="field-input" type="password" autoComplete="new-password" name="api_key"
                          maxLength={8192} placeholder={current?.hasKey ? "Leave blank to keep saved key" : "Enter an API key"} />
                      </label>
                      {current?.hasKey && <label className="remove-api-key">
                        <input type="checkbox" name="remove_key" /> Remove saved key
                      </label>}
                      {current?.hasKey && <p>Changing the base URL clears the saved key unless you enter a replacement.</p>}
                    </>
                  )}
                </>
              )}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => modal(undefined)}>
                Cancel
              </button>
              <button disabled={busy} className="btn btn-primary">
                {dialog.action === "delete" ? "Remove" : "Save"}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  )
}
function RoutingSettings({ endpoints, saved, rules, save, openAPIs }: {
  endpoints: Connection[]
  saved: Priorities
  rules: Rule[]
  save: (priorities: Priorities) => Promise<void>
  openAPIs: () => void
}) {
  const [pending, setPending] = useState<Priorities>()
  const [feedback, setFeedback] = useState("")
  const clients = ["codex", "claude"] as const
  async function choose(client: keyof Priorities, first: boolean) {
    if (pending || saved[client] === first) return
    const next = { ...saved, [client]: first }
    setPending(next)
    setFeedback("Saving…")
    try {
      await save(next)
      setFeedback("Saved")
    } catch (e) {
      setFeedback("Could not save your preference. " + (e instanceof Error ? e.message : String(e)))
    } finally {
      setPending(undefined)
    }
  }
  return <section className="routing">
    <div className="routing-heading">
      <h2>Source priority</h2>
      <button type="button" className="btn" onClick={openAPIs}>Manage APIs</button>
    </div>
    <p>Choose which source each client tries first for every model. Running sessions keep their current source.</p>
    <div className="directory-list">
      {clients.map(client => {
        const family = client === "codex" ? "openai" : "anthropic"
        const eligible = endpoints.filter(c => c.provider === family && c.hasKey)
        const catalogs = rules.filter(r => r.client === client && r.catalog && eligible.some(c => c.id === r.endpoint))
        const models = new Set(catalogs.flatMap(r => r.catalog || []))
        const selected = (pending ?? saved)[client]
        return <section className="connection source-priority" key={client}>
          <div className="routing-heading">
            <div className="card-id"><Icon p={client} /><b>{names[client]}</b></div>
            <div className="source-options" role="group" aria-label={names[client] + " source priority"}>
              {[false, true].map(first => <button key={String(first)} type="button"
                disabled={!!pending} aria-pressed={selected === first}
                onClick={() => choose(client, first)}>
                {first ? "API first" : "Subscription first"}
              </button>)}
            </div>
          </div>
          <p>{selected === undefined ? "Using your existing launch settings."
            : selected ? "Use a matching API first. Fall back to the subscription when no API matches."
            : "Use the subscription until the available accounts run out of quota, then use a matching API."}</p>
          <span className="connection-note">{eligible.length
            ? `${eligible.length} compatible ${eligible.length === 1 ? "endpoint" : "endpoints"} with saved keys${saved[client] !== undefined ? " · " + models.size + " model IDs indexed" : ""}`
            : `Save a key for an ${names[family]}-compatible endpoint in APIs.`}</span>
        </section>
      })}
    </div>
    <p>API requests use the endpoint’s billing. VibeRouter checks all compatible catalogs and favors the active endpoint for equally good matches.</p>
    <p role="status">{feedback}</p>
  </section>
}

type Model = { id: string; display_name?: string; owned_by?: string }
function EndpointModels({ id }: { id: string }) {
  const [result, setResult] = useState<{ models: Model[]; truncated: boolean }>()
  const [failure, setFailure] = useState("")
  const [attempt, retry] = useState(0)
  const [query, setQuery] = useState("")
  const found = result?.models.filter(model =>
    [model.id, model.display_name, model.owned_by].some(value => value?.toLowerCase().includes(query.trim().toLowerCase())),
  ) || []

  useEffect(() => {
    const controller = new AbortController()
    setResult(undefined)
    setFailure("")
    void (async () => {
      try {
        const response = await fetch("/api/models/" + encodeURIComponent(id), {
          headers: { "X-VibeRouter": "dashboard" },
          cache: "no-store",
          signal: controller.signal,
        })
        if (!response.ok) throw Error(await response.text())
        const data = await response.json()
        if (!controller.signal.aborted) setResult(data)
      } catch (error) {
        if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : String(error))
      }
    })()
    return () => controller.abort()
  }, [id, attempt])

  return (
    <div className="endpoint-models" aria-label="Available models">
      <div className="endpoint-models-head">
        <h3>{result ? `Models (${result.models.length})` : "Models"}</h3>
        <button className="btn" disabled={!result && !failure} onClick={() => retry(attempt + 1)}>Refresh</button>
      </div>
      {failure ? <p role="status">{failure}</p> : !result ? <p role="status">Loading models…</p> : (
        <>
          {result.truncated && <p role="status">Showing the first 10 pages returned by the endpoint.</p>}
          {result.models.length > 0 && <input className="field-input" aria-label="Filter models" placeholder="Filter models"
            value={query} onChange={(e) => setQuery(e.target.value)} />}
          {found.length ? <ul>
            {found.map(model => <li key={model.id}>
              <code>{model.id}</code>
              <span>{model.display_name || model.owned_by}</span>
            </li>)}
          </ul> : <p>{result.models.length ? "No matching models." : "This endpoint returned no models."}</p>}
        </>
      )}
    </div>
  )
}
function ClientSetup({ client, data, busy, status, onApply, onClose }: {
  client: "codex" | "claude"
  data: Snapshot
  busy: boolean
  status?: { text: string; ok: boolean }
  onApply: () => void
  onClose: () => void
}) {
  const codex = client === "codex"
  const port = data.port
  const baseUrl = location.origin
  const family = codex ? "openai" : "anthropic"
  const key = codex ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"
  const endpoint = data.connections.find(c => c.active && c.provider === family)
  const ready = !!endpoint
  const codexSnippet = [
    'model_provider = "viberouter"',
    '',
    '[model_providers.viberouter]',
    'name = "VibeRouter"',
    `base_url = "${baseUrl}/v1"`,
    'wire_api = "responses"',
    'env_key = "OPENAI_API_KEY"',
    'supports_websockets = true',
    ...(data.relayTokenRequired ? ['env_http_headers = { "X-VibeRouter-Token" = "VIBEROUTER_TOKEN" }'] : []),
  ].join("\n")
  const claudeSnippet = JSON.stringify({ env: { ANTHROPIC_BASE_URL: `${baseUrl}/claude` } }, null, 2)
  return (
    <div className="modal-overlay open" onClick={onClose}>
      <section className="modal client-setup" role="dialog" aria-modal="true" aria-labelledby="client-setup-title"
        onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <h2 className="modal-title" id="client-setup-title">Set up {names[client]}</h2>
          <button type="button" className="icon-sm-btn" aria-label="Close setup" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="modal-body">
          {!ready && <p className="client-setup-notice warn" role="status">No {names[family]}-compatible endpoint is active yet. Select one in APIs so routed requests can succeed.</p>}
          <p>Target URL: <code>{codex ? `${baseUrl}/v1` : `${baseUrl}/claude`}</code></p>
          <p>Set <code>{key}</code> to {endpoint?.hasKey ? "any nonempty value. VibeRouter uses the saved endpoint key." : "the endpoint's API key."}</p>
          {data.relayTokenRequired && <p>Set <code>VIBEROUTER_TOKEN</code> to your server's relay token.</p>}
          {!codex && data.relayTokenRequired && <p>Also set Claude Code's request header before starting it.</p>}
          {!codex && data.relayTokenRequired && <pre>{'export ANTHROPIC_CUSTOM_HEADERS="X-VibeRouter-Token: $VIBEROUTER_TOKEN"'}</pre>}
          {data.localSetup ? (
            <p>Apply updates the existing user config and saves a backup. Reopen <code>{client}</code> to use the proxy.</p>
          ) : (
            <>
              <p>If VibeRouter runs on a server, open an SSH tunnel from your computer and leave it running.</p>
              <pre>{`ssh -N -L 127.0.0.1:${port}:127.0.0.1:${port} user@server`}</pre>
              {codex ? (
                <p>In <code>~/.codex/config.toml</code>, set <code>model_provider</code> before the first table and add or update the provider table below.</p>
              ) : (
                <p>In <code>~/.claude/settings.json</code>, merge this setting into the existing <code>env</code> object.</p>
              )}
              <pre>{codex ? codexSnippet : claudeSnippet}</pre>
              <p>Then run <code>{client}</code> as usual. On your own computer, start VibeRouter with <code>VIBEROUTER_LOCAL_SETUP=1</code> to enable Apply.</p>
            </>
          )}
          <p>Proxy requests use the API endpoint's billing.</p>
          {status && <p className={`client-setup-notice ${status.ok ? "ok" : "warn"}`} role="status">{status.text}</p>}
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={onClose}>Close</button>
          {data.localSetup && (
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={onApply}
            >
              {busy ? "Applying…" : `Apply to ${names[client]}`}
            </button>
          )}
        </div>
      </section>
    </div>
  )
}
createRoot(document.getElementById("root")!).render(<App />)

async function auth(action:string, fields:object={}) {
  const response=await fetch("/api/auth",{method:"POST",headers:{"X-VibeRouter":"dashboard","Content-Type":"application/json"},body:JSON.stringify({action,...fields})})
  if(!response.ok) throw Error(await response.text())
  return response.json()
}
function Login({data,passkey}:{data?:Snapshot;passkey:boolean}) {
  const [message,setMessage]=useState("")
  const [busy,setBusy]=useState(false)
  const [password,setPassword]=useState("")
  const [next,setNext]=useState("")
  const [confirmPassword,setConfirm]=useState("")
  const local=location.hostname==="localhost"
  async function run(action:string) {
    setBusy(true)
    setMessage("")
    try {
      if(action==="register"||action==="challenge"){
        if(!window.PublicKeyCredential?.parseCreationOptionsFromJSON) throw Error("Use a browser with WebAuthn JSON support.")
        const result=await auth(action,{password})
        if(action==="register"){
          const credential=await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(result.publicKey)})
          await auth("enroll",{credential})
        }else{
          const credential=await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(result.options.publicKey)})
          await auth("authenticate",{credential,challenge:result.challenge})
        }
      }else{
        if(action==="password" && next!==confirmPassword) throw Error("The new passwords do not match.")
        if(action==="disable"&&!confirm("Disable dashboard login and remove the passkey?"))return
        await auth(action,{password,new_password:next})
      }
      location.reload()
    } catch(e){setMessage(e instanceof Error?e.message:String(e))}
    finally{setBusy(false)}
  }
  const enabled=data?.password
  return <section className={data?"routing":"sign-in routing"}>
    <div className="routing-heading"><h2>{data?"Dashboard login":"Sign in to VibeRouter"}</h2>
      {enabled&&<button className="btn" disabled={busy} onClick={()=>run("logout")}>Sign out</button>}
    </div>
    {data&&<p>{enabled?"Login is on. Enter your current password to change login settings.":"Login is off. Set a password to protect the dashboard. CLI and API access stay separate."}</p>}
    <form className="login-fields" onSubmit={e=>{e.preventDefault();run(data?"password":"login")}}>
      <input hidden readOnly autoComplete="username" value="admin"/>
      {(!data||enabled)&&<label>{data?"Current password":"Password"}<input className="field-input" type="password" autoComplete="current-password" required value={password} onChange={e=>setPassword(e.target.value)}/></label>}
      {data&&<>
        <label>New password<input className="field-input" autoComplete="new-password" type="password" minLength={12} required placeholder="At least 12 characters" value={next} onChange={e=>setNext(e.target.value)}/></label>
        <label>Confirm password<input className="field-input" autoComplete="new-password" type="password" required value={confirmPassword} onChange={e=>setConfirm(e.target.value)}/></label>
      </>}
      <div className="setting-actions">
        <button className="btn btn-primary" disabled={busy}>{!data?"Sign in":enabled?"Change password":"Enable login"}</button>
        {enabled&&<button type="button" className="btn" disabled={busy||!password} onClick={()=>run("disable")}>Disable login</button>}
      </div>
    </form>
    {(data||passkey)&&<><h2>Passkey</h2>
      {data&&!enabled?<p>Enable password login first so you have a backup.</p>
      :!local?<p><a href={`http://localhost:${location.port}/`}>Open VibeRouter on localhost</a> to use a passkey.</p>
      :<div className="setting-actions"><button className="btn" disabled={busy||!!data&&!password} onClick={()=>run(!data?"challenge":passkey?"remove":"register")}>{!data?"Sign in with passkey":passkey?"Remove passkey":"Add passkey"}</button></div>}
    </>}
    {message&&<div role="alert">{message}</div>}
  </section>
}

function ProxyRow({connection,data,save}:{connection?:Connection;data:Snapshot;save:(body:object)=>Promise<void>}) {
  const id=connection?.id??"global"
  const stored=data.proxies[id]
  const mode=!stored?(connection?"inherit":"direct"):stored==="direct"?"direct":"custom"
  const [editing,setEditing]=useState(false)
  const [url,setUrl]=useState("")
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState("")
  async function apply(label:string) {
    setBusy(true)
    setError("")
    try{
      await save({action:"proxy",id,label,url:label==="custom"?url:""})
      setEditing(false)
      setUrl("")
    }catch(e){setError(e instanceof Error?e.message:String(e))}
    finally{setBusy(false)}
  }
  const title=connection?names[connection.provider]+" · "+connection.label:"Global proxy"
  return <div className="proxy-row">
    <div className="routing-heading">
      <div className="card-id">{connection&&<Icon p={connection.provider}/>}<b>{title}</b></div>
      <select aria-label={title} className="field-select" disabled={busy} value={editing?"custom":mode}
        onChange={e=>e.target.value==="custom"?setEditing(true):apply(e.target.value)}>
        {connection&&<option value="inherit">Use global</option>}
        <option value="direct">Direct</option><option value="custom">Custom proxy</option>
      </select>
    </div>
    {editing?<form className="setting-actions" onSubmit={e=>{e.preventDefault();apply("custom")}}>
      <input aria-label="Proxy URL" className="field-input" type="password" autoComplete="off" placeholder="http://user:password@host:port" required value={url} onChange={e=>setUrl(e.target.value)}/>
      <button className="btn btn-primary" disabled={busy}>Apply</button>
      <button type="button" className="btn" disabled={busy} onClick={()=>{setEditing(false);setUrl("");setError("")}}>Cancel</button>
    </form>:mode==="custom"?<div className="setting-actions"><p>{stored}</p><button className="btn" onClick={()=>setEditing(true)}>Change</button></div>:null}
    {error&&<div role="alert">{error}</div>}
  </div>
}
