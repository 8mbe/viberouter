export type Reading = { time: number; short: number; week: number; short_reset: number; week_reset: number }
export const hour = 3600000
export function timeline(history: Reading[], key: "short" | "week") {
  const last = history.at(-1)!
  const resetKey = key === "short" ? "short_reset" : "week_reset"
  const reset = last[resetKey]
  const windowStart = reset - (key === "short" ? 5 : 168) * hour
  const observed = history
    .filter(r => r.time >= windowStart && r.time <= last.time)
    .map(r => ({ time: r.time, left: r[key] }))
  const forecast: typeof observed = []
  let used = 0, elapsed = 0
  for (let i = history.length - 1; i > 0; i--) {
    const a = history[i - 1], b = history[i]
    if (a.time < windowStart || a[resetKey] <= b.time || a[key] < b[key]) break
    used += a[key] - b[key]
    elapsed += b.time - a.time
  }
  if (elapsed >= hour / 4 && reset > last.time) {
    const pace = used / elapsed
    forecast.push({ time: last.time, left: last[key] })
    const empty = pace ? last.time + last[key] / pace : Infinity
    if (empty < reset && empty > last.time) forecast.push({ time: empty, left: 0 })
    forecast.push({ time: reset, left: Math.max(0, last[key] - pace * (reset - last.time)) })
  }
  return { observed, forecast, reset }
}
