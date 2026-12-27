import React, { useEffect, useState } from "react"

type Tokens = { input: number; cached: number; write: number; output: number; requests: number }
export type Price = {
  input: number
  output: number
  cached?: number
  write?: number
  auto?: boolean
  matched_id?: string
}
type Usage = Record<string, Tokens>
export type Billing = {
  balance: number | null
  prices: Record<string, Price>
  totals: Usage
  period: Usage
  days: Record<string, Usage>
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 })
const money = (value: number) => usd.format(value)
function cost(t: Tokens, p: Price) {
  return (t.input * p.input + t.output * p.output + t.cached * (p.cached ?? p.input) + t.write * (p.write ?? p.input)) / 1e6
}
export function remaining(b: Billing) {
  if (b.balance == null) return undefined
  return b.balance - Object.entries(b.period).reduce((sum, [id, t]) =>
    sum + (Object.hasOwn(b.prices, id) ? cost(t, b.prices[id]) : 0), 0)
}
export function balanceText(b: Billing) {
  const value = remaining(b)
  return value == null ? "" : money(value) + " left" + (Object.keys(b.period).some(id => !Object.hasOwn(b.prices, id)) ? " · Missing prices" : "")
}

const rates = ["input", "output", "cached", "write"] as const
const labels = ["Input", "Output", "Cache read", "Cache write"]
function fields(p?: Price) {
  return rates.map(k => p?.[k] == null ? "" : String(p[k]))
}

async function resolveModelPrice(model: string, provider: string): Promise<Price | null> {
  const params = new URLSearchParams({ model, provider })
  const res = await fetch("/api/prices/resolve?" + params.toString(), {
    headers: { "x-viberouter": "dashboard" },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw Error("Could not resolve model price.")
  const data = await res.json() as { price: Price | null }
  return data.price ?? null
}

function priceHint(p?: Price) {
  if (!p) return ""
  if (p.auto && p.matched_id) return "Auto · " + p.matched_id
  if (p.auto) return "Auto-matched"
  return "Manual"
}

export function ApiUsage({ billing: b, catalog, id, provider, save, autoResolve }: {
  billing: Billing
  catalog: string[]
  id: string
  provider: string
  save: (model: string, price: Price | null) => Promise<void>
  autoResolve: () => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const ids = [...new Set([...Object.keys(b.totals), ...Object.keys(b.prices), ...(open ? catalog : [])])]
  const [model, setModel] = useState(ids[0] ?? catalog[0] ?? "")
  const [values, setValues] = useState(fields(b.prices[model]))
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState("")
  const today = Math.floor(Date.now() / 86400000)
  const days = Array.from({ length: 30 }, (_, i) => {
    const day = today - 29 + i
    const entries = Object.entries(b.days[day] ?? {}).filter(([key]) => !filter || key === filter)
    const tokens = entries.reduce((sum, [, t]) => sum + t.input + t.cached + t.write + t.output, 0)
    return { date: new Date(day * 86400000).toISOString().slice(0, 10), tokens }
  })
  const max = Math.max(...days.map(d => d.tokens))

  useEffect(() => {
    if (!open || !model) return
    const saved = b.prices[model]
    if (saved) {
      setValues(fields(saved))
      setNotice(saved.auto ? `Auto-matched from ${saved.matched_id ?? "OpenRouter"}. Edit and save to override.` : "Custom rate saved.")
      return
    }
    let cancelled = false
    setValues(fields())
    setNotice("")
    const timer = setTimeout(() => {
      resolveModelPrice(model, provider).then(resolved => {
        if (cancelled || !resolved) return
        setValues(fields(resolved))
        setNotice(`Auto-matched from ${resolved.matched_id ?? "OpenRouter"}. Save to confirm or edit to override.`)
      }).catch(() => {})
    }, 220)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, model, provider, b.prices])

  function select(key: string) {
    setModel(key)
    const saved = b.prices[key]
    setValues(fields(saved))
    setNotice(saved ? (saved.auto ? `Auto-matched from ${saved.matched_id ?? "OpenRouter"}.` : "Custom rate saved.") : "")
  }

  async function change(action: "fetch" | "save" | "remove" | "auto-all") {
    setBusy(true)
    setNotice("")
    try {
      if (action === "auto-all") {
        await autoResolve()
        setNotice("Auto-resolved model prices.")
      } else if (action === "fetch") {
        const resolved = await resolveModelPrice(model, provider)
        if (!resolved) {
          setNotice("No OpenRouter match found. Enter the rates below.")
        } else {
          setValues(fields(resolved))
          setNotice(`Auto-matched from ${resolved.matched_id ?? "OpenRouter"}. Edit to override or save.`)
        }
      } else {
        const price: Price = {
          input: Number(values[0]),
          output: Number(values[1]),
          ...(values[2] === "" ? {} : { cached: Number(values[2]) }),
          ...(values[3] === "" ? {} : { write: Number(values[3]) }),
        }
        await save(model, action === "remove" ? null : price)
        if (action === "remove") {
          setValues(fields())
          setNotice("Price removed.")
        } else {
          setNotice("Custom price saved.")
        }
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update prices.")
    } finally { setBusy(false) }
  }

  const savedPrice = b.prices[model]
  const missingCount = Object.keys(b.totals).filter(k => !Object.hasOwn(b.prices, k)).length

  return <details className="api-usage" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Usage and pricing {b.balance != null && <strong> · {balanceText(b)}</strong>}</summary>
    {open && <div className="usage-body">
      <div className="usage-tools"><b>Daily tokens · 30 days UTC</b>
        <div className="usage-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => change("auto-all")}>
            {missingCount > 0 ? `Auto-resolve prices (${missingCount})` : "Refresh auto prices"}
          </button>
          <select aria-label="Chart model" className="field-input" value={filter} onChange={e => setFilter(e.target.value)}>
            <option value="">All models</option>
            {Object.keys(b.totals).map(key => <option key={key}>{key}</option>)}
          </select>
        </div>
      </div>
      {max ? <div>
        <div className="usage-bars">{days.map(d => <span key={d.date} title={d.date + " · " + d.tokens.toLocaleString() + " tokens"}
          style={{ height: d.tokens ? Math.max(2, 100 * d.tokens / max) + "%" : "1px" }} />)}</div>
        <div className="usage-tools"><span>{days[0].date}</span><span>Peak {max.toLocaleString()}</span><span>Today</span></div>
      </div> : <p>No token counts reported in the past 30 days.</p>}
      {Object.keys(b.totals).length > 0 && <div style={{ overflowX: "auto" }}>
        <table><caption>All usage at current rates</caption>
          <thead><tr>{["Model", "Requests", "Input", "Cache read", "Cache write", "Output", "Rate", "Estimate"].map(x => <th key={x}>{x}</th>)}</tr></thead>
          <tbody>{Object.entries(b.totals).map(([key, t]) => {
            const p = b.prices[key]
            return <tr key={key}>
              <td><button className="btn" disabled={busy} onClick={() => select(key)}>{key}</button></td>
              {[t.requests, t.input, t.cached, t.write, t.output].map((v, i) => <td key={i}>{v.toLocaleString()}</td>)}
              <td title={priceHint(p)}>{p ? (p.auto ? "Auto" : "Manual") : "—"}</td>
              <td>{p ? money(cost(t, p)) : "Unpriced"}</td>
            </tr>
          })}</tbody>
        </table>
      </div>}
      <form onSubmit={e => { e.preventDefault(); void change("save") }}>
        <b>USD per million tokens</b>
        <div className="usage-tools">
          <input className="field-input" placeholder="Model ID" aria-label="Model ID" list={"prices-" + id} required disabled={busy} value={model} onChange={e => select(e.target.value)} />
          <datalist id={"prices-" + id}>{ids.map(key => <option key={key} value={key} />)}</datalist>
          <button type="button" className="btn" disabled={busy || !model} onClick={() => change("fetch")}>Resolve rate</button>
        </div>
        <div className="usage-rates">{rates.map((key, i) => <label key={key}>{labels[i]}
          <input className="field-input" type="number" step="any" min="0" max="1e12" required={i < 2} disabled={busy} placeholder={i >= 2 ? "Input rate" : "USD"} value={values[i]} onChange={e => setValues(values.map((v, j) => i === j ? e.target.value : v))} />
        </label>)}</div>
        <p>Prices are resolved automatically from OpenRouter for used models. Save a custom rate to override it; manual rates are never overwritten.</p>
        <div className="usage-tools">
          <button className="btn" disabled={busy || !model}>Save custom price</button>
          {savedPrice && !savedPrice.auto && <button className="btn" type="button" disabled={busy} onClick={async () => {
            setBusy(true)
            setNotice("")
            try {
              await save(model, null)
              await autoResolve()
              setNotice("Reverted to automatic pricing.")
            } catch (error) {
              setNotice(error instanceof Error ? error.message : "Could not reset price.")
            } finally { setBusy(false) }
          }}>Use auto price</button>}
          {savedPrice && <button className="btn" type="button" disabled={busy} onClick={() => change("remove")}>Remove price</button>}
          <span role="status">{busy ? "Working…" : notice}</span>
        </div>
      </form>
    </div>}
  </details>
}
