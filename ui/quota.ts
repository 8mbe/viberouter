export type Reading = { time: number; short: number; week: number; short_reset: number; week_reset: number }
export const hour = 3600000
export function timeline(history: Reading[]) {
  const last = history.at(-1)!
  const observed = history
    .filter((r) => r.time >= last.time - 24 * hour)
    .map((r) => ({ time: r.time, left: Math.min(r.short, r.week) }))
  if (history.length < 2) return { observed, forecast: [] }
  function rate(key: "short" | "week") {
    let used = 0,
      elapsed = 0
    for (let i = history.length - 1; i > 0; i--) {
      const a = history[i - 1],
        b = history[i]
      if (b.time <= last.time - (key === "short" ? 5 : 168) * hour) break
      if (a[key === "short" ? "short_reset" : "week_reset"] <= b.time || a[key] < b[key]) continue
      used += a[key] - b[key]
      elapsed += b.time - a.time
    }
    return elapsed > 0 ? used / elapsed : null
  }
  const h = rate("short"),
    w = rate("week")
  if (h === null || w === null) return { observed, forecast: [] }
  const end = last.time + 48 * hour
  const times = new Set([last.time, end])
  for (const [reset, period] of [
    [last.short_reset, 5 * hour],
    [last.week_reset, 168 * hour],
  ]) {
    for (let t = reset; t <= end; t += period) {
      times.add(t - 1)
      times.add(t)
    }
  }
  for (let t = last.time; t < end; t += 5 * 60000) times.add(t)
  function balance(t: number, initial: number, reset: number, period: number, pace: number) {
    return Math.max(0, t < reset ? initial - (t - last.time) * pace : 100 - ((t - reset) % period) * pace)
  }
  const forecast = [...times]
    .sort((a, b) => a - b)
    .map((time) => ({
      time,
      left: Math.min(
        balance(time, last.short, last.short_reset, 5 * hour, h),
        balance(time, last.week, last.week_reset, 168 * hour, w),
      ),
    }))
  return { observed, forecast }
}
