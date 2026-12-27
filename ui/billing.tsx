import React, { useState } from "react"

type Tokens = { input: number; cached: number; write: number; output: number; requests: number }
type Price = { input: number; output: number; cached?: number; write?: number }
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
  return b.balance - Object.entries(b.period).reduce((sum, [id,t]) =>
    sum + (Object.hasOwn(b.prices,id) ? cost(t,b.prices[id]) : 0), 0)
}
export function balanceText(b: Billing) {
  const value = remaining(b)
  return value == null ? "" : money(value) + " left" + (Object.keys(b.period).some(id => !Object.hasOwn(b.prices,id)) ? " · Missing prices" : "")
}

const rates = ["input", "output", "cached", "write"] as const
const labels = ["Input", "Output", "Cache read", "Cache write"]
function fields(p?: Price) {
  return rates.map(k => p?.[k] == null ? "" : String(p[k]))
}

async function lookup(model: string) {
  const res = await fetch("https://openrouter.ai/api/v1/models", { credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw Error("OpenRouter could not load prices. Enter them below.")
  const {data} = await res.json() as {data: {id:string; pricing:Record<string,string>}[]}
  const matches = data.filter(m => m.id.split("/").at(-1) === model)
  const match = data.find(m => m.id === model) ?? (matches.length === 1 ? matches[0] : undefined)
  if (!match) throw Error("No unique OpenRouter match. Enter the rates below.")
  const values = ["prompt","completion","input_cache_read","input_cache_write"].map(key => {
    const raw = match.pricing[key]
    const n = Number(raw) * 1e6
    return raw && Number.isFinite(n) && n >= 0 ? String(Number(n.toPrecision(12))) : ""
  })
  if (!values[0] || !values[1]) throw Error("OpenRouter has no fixed rates for this model.")
  return { values, id: match.id }
}

export function ApiUsage({billing:b, catalog, id, save}: {
  billing: Billing; catalog:string[]; id:string; save:(model:string,price:Price|null)=>Promise<void>
}) {
  const [open,setOpen] = useState(false)
  const ids = [...new Set([...Object.keys(b.totals), ...Object.keys(b.prices), ...(open ? catalog : [])])]
  const [model,setModel] = useState(ids[0] ?? catalog[0] ?? "")
  const [values,setValues] = useState(fields(b.prices[model]))
  const [notice,setNotice] = useState("")
  const [busy,setBusy] = useState(false)
  const [filter,setFilter] = useState("")
  const today = Math.floor(Date.now()/86400000)
  const days = Array.from({length:30},(_,i) => {
    const day = today - 29 + i
    const entries = Object.entries(b.days[day] ?? {}).filter(([key]) => !filter || key === filter)
    const tokens = entries.reduce((sum,[,t]) => sum+t.input+t.cached+t.write+t.output,0)
    return {date:new Date(day*86400000).toISOString().slice(0,10),tokens}
  })
  const max = Math.max(...days.map(d => d.tokens))
  function select(key:string) {
    setModel(key)
    setValues(fields(b.prices[key]))
    setNotice("")
  }
  async function change(action:"fetch"|"save"|"remove") {
    setBusy(true)
    setNotice("")
    try {
      if (action === "fetch") {
        const result = await lookup(model)
        setValues(result.values)
        setNotice("OpenRouter · " + result.id + ". Check the rates before saving.")
      } else {
        const price = Object.fromEntries(rates.flatMap((key,i) => values[i] === "" ? [] : [[key,Number(values[i])]])) as Price
        await save(model,action === "remove" ? null : price)
        if (action === "remove") setValues(fields())
        setNotice(action === "remove" ? "Price removed." : "Price saved.")
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update prices.")
    } finally { setBusy(false) }
  }
  return <details className="api-usage" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>Usage and pricing {b.balance != null && <strong> · {balanceText(b)}</strong>}</summary>
    {open && <div className="usage-body">
      <div className="usage-tools"><b>Daily tokens · 30 days UTC</b>
        <select aria-label="Chart model" className="field-input" value={filter} onChange={e=>setFilter(e.target.value)}>
          <option value="">All models</option>
          {Object.keys(b.totals).map(key=><option key={key}>{key}</option>)}
        </select>
      </div>
      {max ? <div>
        <div className="usage-bars">{days.map(d=><span key={d.date} title={d.date+" · "+d.tokens.toLocaleString()+" tokens"}
          style={{height:d.tokens ? Math.max(2,100*d.tokens/max)+"%" : "1px"}} />)}</div>
        <div className="usage-tools"><span>{days[0].date}</span><span>Peak {max.toLocaleString()}</span><span>Today</span></div>
      </div> : <p>No token counts reported in the past 30 days.</p>}
      {Object.keys(b.totals).length > 0 && <div style={{overflowX:"auto"}}>
        <table><caption>All usage at current rates</caption>
          <thead><tr>{["Model","Requests","Input","Cache read","Cache write","Output","Estimate"].map(x=><th key={x}>{x}</th>)}</tr></thead>
          <tbody>{Object.entries(b.totals).map(([key,t])=><tr key={key}>
            <td><button className="btn" disabled={busy} onClick={()=>select(key)}>{key}</button></td>
            {[t.requests,t.input,t.cached,t.write,t.output].map((v,i)=><td key={i}>{v.toLocaleString()}</td>)}
            <td>{Object.hasOwn(b.prices,key) ? money(cost(t,b.prices[key])) : "Unpriced"}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      <form onSubmit={e=>{e.preventDefault(); void change("save")}}>
        <b>USD per million tokens</b>
        <div className="usage-tools">
          <input className="field-input" placeholder="Model ID" aria-label="Model ID" list={"prices-"+id} required disabled={busy} value={model} onChange={e=>select(e.target.value)} />
          <datalist id={"prices-"+id}>{ids.map(key=><option key={key} value={key}/>)}</datalist>
          <button type="button" className="btn" disabled={busy || !model} onClick={()=>change("fetch")}>Fetch OpenRouter rates</button>
        </div>
        <div className="usage-rates">{rates.map((key,i)=><label key={key}>{labels[i]}
          <input className="field-input" type="number" step="any" min="0" max="1e12" required={i<2} disabled={busy} placeholder={i>=2 ? "Input rate" : "USD"} value={values[i]} onChange={e=>setValues(values.map((v,j)=>i===j ? e.target.value : v))}/>
        </label>)}</div>
        <p>Rates apply to past and future tokens. The balance counts priced usage since your last balance entry. Requests without token counts are excluded.</p>
        <div className="usage-tools">
          <button className="btn" disabled={busy || !model}>Save price</button>
          {Object.hasOwn(b.prices,model) && <button className="btn" type="button" disabled={busy} onClick={()=>change("remove")}>Remove price</button>}
          <span role="status">{busy ? "Working…" : notice}</span>
        </div>
      </form>
    </div>}
  </details>
}
