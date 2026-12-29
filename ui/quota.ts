export type Reading = { tokens?: { input: number; cached: number }; time: number; short: number; week: number; short_reset: number; week_reset: number }
export const hour = 3600000
const minute = 60000
const shortWindow = 5 * hour
const weekWindow = 7 * 24 * hour

export function evenPaceLeft(period: string, reset: number, now: number) {
  const duration = period === "5h" ? shortWindow : period === "weekly" ? weekWindow : undefined
  if (!duration || !Number.isFinite(reset) || reset <= now) return undefined
  return Math.min(100, 100 * (reset - now) / duration)
}

type Period = "short" | "week"
type Point = { time: number; left: number }
type Crossing = { level: number; earliest: number; latest: number; time: number }

export function paceTimeline(last: Reading, now: number, weeklyScale?: number) {
  const points: Point[] = []
  if (now >= Math.min(last.short_reset, last.week_reset)) return points
  const weekStart = last.week_reset - weekWindow
  for (let reset = last.short_reset; reset - shortWindow < last.week_reset; reset += shortWindow) {
    const start = Math.max(reset - shortWindow, weekStart)
    const end = Math.min(reset, last.week_reset)
    const short = (time: number) => 100 * (reset - time) / shortWindow
    const week = (time: number) => weeklyScale === undefined ? Infinity
      : 100 * (last.week_reset - time) / weekWindow * weeklyScale
    const add = (time: number) => points.push({ time, left: Math.min(short(time), week(time)) })
    add(start)
    // The limiting window can change between resets.
    const a = short(start) - week(start)
    const b = short(end) - week(end)
    if (a * b < 0) add(start + (end - start) * a / (a - b))
    add(end)
  }
  return points
}

export function quotaAt(points: Point[], time: number) {
  if (!points.length || time < points[0].time || time > points.at(-1)!.time) return undefined
  const next = points.findIndex(point => point.time > time)
  if (next < 0) return points.at(-1)!.left
  const before = points[next - 1], after = points[next]
  return before.left + (after.left - before.left) * (time - before.time) / (after.time - before.time)
}

function estimateUsage(history: Reading[], period: Period, window: number) {
  const reset = period === "short" ? "short_reset" : "week_reset"
  const last = history.at(-1)!
  let start = history.length - 1
  while (start > 0) {
    const before = history[start - 1], after = history[start]
    if (Math.abs(before[reset] - after[reset]) > 2 * minute
      || after.time >= before[reset] || after[period] > before[period] + 1) break
    start--
  }

  // A rounded reading locates each crossed percentage between two polls.
  const crossings: Crossing[] = []
  let level = history[start][period]
  for (let i = start + 1; i < history.length; i++) {
    const reading = history[i]
    if (reading[period] >= level || reading.time <= history[i - 1].time) continue
    const earliest = (history[i - 1].time - last.time) / minute
    const latest = (reading.time - last.time) / minute
    const drop = level - reading[period]
    for (let step = 1; step <= drop; step++) {
      crossings.push({ level: level - step + 0.5, earliest, latest, time: earliest + (latest - earliest) * step / (drop + 1) })
    }
    level = reading[period]
  }

  const count = crossings.length
  const reported = last[period]
  let balance = reported
  let pace = 0
  if (count === 1) {
    pace = (history[start][period] - reported) / ((last.time - history[start].time) / minute)
  } else if (count === 2) {
    const [first, second] = crossings
    pace = (first.level - second.level) / (second.time - first.time)
    balance = second.level + pace * second.time
  } else if (count > 2) {
    const halfLife = window / minute / 10
    const weights = crossings.map(point => 2 ** (point.time / halfLife))
    const total = weights.reduce((sum, weight) => sum + weight, 0)
    const average = (field: "time" | "level") =>
      crossings.reduce((sum, point, index) => sum + weights[index] * point[field], 0) / total
    const meanTime = average("time")
    const meanLevel = average("level")
    let variance = 0
    let covariance = 0
    crossings.forEach((point, index) => {
      const dt = point.time - meanTime
      variance += weights[index] * dt ** 2
      covariance += weights[index] * dt * (point.level - meanLevel)
    })
    pace = variance > 0 ? Math.max(0, -covariance / variance) : 0
    balance = meanLevel + pace * meanTime
  }

  const minutesSinceCrossing = -(crossings.at(-1)?.latest ?? 0)
  if (reported > 0 && minutesSinceCrossing > 0) pace = Math.min(pace, 1 / minutesSinceCrossing)
  balance = reported === 0 ? 0 : Math.max(0, reported - 0.5, Math.min(100, reported + 0.5, balance))
  return { balance, rate: pace / minute, crossings: count }
}

// Estimate how many 5-hour percentage points correspond to 1 weekly percentage point
// by pairing drops across non-resetting intervals in the current week, so idle gaps
// and varying burn rates across windows do not distort the conversion.
function estimateWeeklyScale(history: Reading[]) {
  let start = history.length - 1
  while (start > 0) {
    const before = history[start - 1], after = history[start]
    if (Math.abs(before.week_reset - after.week_reset) > 2 * minute
      || after.time >= before.week_reset || after.week > before.week + 1) break
    start--
  }

  let shortMin = history[start].short
  let weekMin = history[start].week
  let shortUsed = 0
  let weekUsed = 0
  const crossings: { w: number; u: number }[] = []

  for (let i = start + 1; i < history.length; i++) {
    const before = history[i - 1], after = history[i]
    if (after.time <= before.time) continue
    if (Math.abs(before.short_reset - after.short_reset) > 2 * minute
      || after.time >= before.short_reset || after.short > before.short + 1) {
      shortMin = after.short
      weekMin = after.week
      continue
    }
    const dShort = Math.max(0, shortMin - after.short)
    const dWeek = Math.max(0, weekMin - after.week)
    if (dShort > 0) shortMin = after.short
    if (dWeek > 0) weekMin = after.week
    const uPrev = shortUsed
    const wPrev = weekUsed
    shortUsed += dShort
    weekUsed += dWeek
    for (let step = 1; step <= dWeek; step++) {
      crossings.push({ w: wPrev + step - 0.5, u: uPrev + dShort * step / (dWeek + 1) })
    }
  }

  if (shortUsed <= 0 || weekUsed <= 0) return { scale: undefined, crossings: crossings.length }

  let scale = 0
  if (crossings.length === 2) {
    const [first, second] = crossings
    scale = (second.u - first.u) / (second.w - first.w)
  } else if (crossings.length > 2) {
    const lastW = crossings.at(-1)!.w
    const weights = crossings.map(point => 2 ** ((point.w - lastW) / 20))
    const total = weights.reduce((sum, weight) => sum + weight, 0)
    const meanW = crossings.reduce((sum, point, index) => sum + weights[index] * point.w, 0) / total
    const meanU = crossings.reduce((sum, point, index) => sum + weights[index] * point.u, 0) / total
    let variance = 0
    let covariance = 0
    crossings.forEach((point, index) => {
      const dw = point.w - meanW
      variance += weights[index] * dw ** 2
      covariance += weights[index] * dw * (point.u - meanU)
    })
    scale = variance > 0 ? covariance / variance : 0
  }

  if (!(scale > 0)) scale = shortUsed / weekUsed
  return { scale, crossings: crossings.length }
}

// A cache-heavy run starts after the last cold interval. Use its measured quota
// slope once two cache-heavy samples confirm it, including any idle polls.
function warmHistory(history: Reading[]) {
  let samples = 0
  let input = 0
  let cached = 0
  let first = history.length
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i]
    if (history.at(-1)!.time - row.time > shortWindow || row.short_reset <= history.at(-1)!.time) break
    if (!row.tokens?.input) continue
    if (row.tokens.cached < row.tokens.input / 2) break
    samples++
    first = i
    input += row.tokens.input
    cached += row.tokens.cached
  }
  if (samples < 2) return undefined
  return { rows: history.slice(Math.max(0, first - 1)), percent: Math.round(100 * cached / input) }
}

export function combinedTimeline(history: Reading[], now: number) {
  const last = history.at(-1)!
  const warm = warmHistory(history)
  const baselineShort = estimateUsage(history, "short", shortWindow)
  const baselineWeek = estimateUsage(history, "week", weekWindow)
  const warmShort = warm && estimateUsage(warm.rows, "short", shortWindow)
  const warmWeek = warm && estimateUsage(warm.rows, "week", weekWindow)
  const short = warmShort && warm
    ? warmShort.crossings ? warmShort : {
        ...warmShort,
        rate: Math.min(baselineShort.rate, 1 / Math.max(1, last.time - warm.rows[0].time)),
      }
    : baselineShort
  const week = warmWeek?.crossings ? warmWeek : baselineWeek
  const cachePercent = warm?.percent
  const { scale: weeklyScale, crossings: weeklyCrossings } = estimateWeeklyScale(history)
  const weeklyRate = weeklyScale ? short.rate / weeklyScale : week.rate
  const sparseWeekly = weeklyCrossings <= 2
  // Convert weekly balance to the amount of five-hour quota that the same usage would consume.
  const available = (shortLeft: number, weekLeft: number) => weekLeft <= 0
    ? 0
    : Math.min(shortLeft, weeklyScale === undefined ? Infinity : weekLeft * weeklyScale)
  const observed = history.filter(r => r.time >= last.time - shortWindow).map(r => ({
    time: r.time, left: available(r.short, r.week),
  }))
  const forecast: Point[] = []
  let firstLimitKind: "5h" | "weekly" | undefined
  if ((!baselineShort.crossings && !baselineWeek.crossings && last.short > 0 && last.week > 0)
    || now >= Math.min(last.short_reset, last.week_reset)) {
    return { observed, forecast, firstLimitKind, sparseWeekly, weeklyScale, cachePercent }
  }

  const end = last.week_reset
  let time = last.time
  let shortReset = last.short_reset
  let shortLeft = short.balance
  let weekLeft = week.balance
  if (weekLeft <= 0) firstLimitKind = "weekly"
  else if (shortLeft <= 0) firstLimitKind = "5h"
  forecast.push(observed.at(-1)!)
  // Advance from one limit or reset event to the next.
  while (time < end) {
    if (weekLeft <= 0) {
      if (!firstLimitKind) firstLimitKind = "weekly"
      forecast.push({ time: end, left: 0 })
      break
    }
    if (shortLeft <= 0) {
      if (!firstLimitKind) firstLimitKind = "5h"
      time = Math.min(shortReset, end)
      forecast.push({ time, left: 0 })
    } else {
      const untilShortEmpty = short.rate ? shortLeft / short.rate : Infinity
      const untilWeekEmpty = weeklyRate ? weekLeft / weeklyRate : Infinity
      const untilEvent = Math.min(untilShortEmpty, untilWeekEmpty, shortReset - time, end - time)
      time = untilEvent === end - time ? end : untilEvent === shortReset - time ? shortReset : time + untilEvent
      shortLeft = untilEvent === untilShortEmpty ? 0 : Math.max(0, shortLeft - untilEvent * short.rate)
      weekLeft = untilEvent === untilWeekEmpty ? 0 : Math.max(0, weekLeft - untilEvent * weeklyRate)
      if (!firstLimitKind) {
        if (weekLeft <= 0) firstLimitKind = "weekly"
        else if (shortLeft <= 0) firstLimitKind = "5h"
      }
      forecast.push({ time, left: available(shortLeft, weekLeft) })
    }
    if (time >= shortReset && time < end && weekLeft > 0) {
      shortReset += shortWindow
      shortLeft = 100
      const left = available(shortLeft, weekLeft)
      if (left !== forecast.at(-1)!.left) forecast.push({ time, left })
    }
  }
  return { observed, forecast, firstLimitKind, sparseWeekly, weeklyScale, cachePercent }
}

export function nearestQuotaLine(series: { label: string; points: Point[] }[], start: number, end: number,
  width: number, height: number, x: number, y: number) {
  let nearest: (Point & { label: string }) | undefined
  let distance = 8
  const scale = width / Math.max(1, end - start)
  for (const { label, points } of series) {
    for (let i = 0; i < points.length; i++) {
      const a = points[Math.max(0, i - 1)], b = points[i]
      if (b.time < start || a.time > end) continue
      const ax = (a.time - start) * scale, ay = (100 - a.left) * height / 100
      const dx = (b.time - a.time) * scale, dy = (a.left - b.left) * height / 100
      // Measure in screen pixels so steep lines and vertical resets remain selectable.
      const lengthSquared = dx * dx + dy * dy
      const t = lengthSquared ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSquared)) : 0
      const d = Math.hypot(x - ax - t * dx, y - ay - t * dy)
      if (d < distance) {
        distance = d
        nearest = { label, time: a.time + t * (b.time - a.time), left: a.left + t * (b.left - a.left) }
      }
    }
  }
  return nearest
}

export function bucketForecast(samples: [number, number][], window: string, reset: number): Point[] {
  const duration = window === "5h" ? shortWindow : window === "weekly" ? weekWindow : undefined
  const last = samples.at(-1)
  if (!duration || !last || !Number.isFinite(reset) || reset <= last[0]) return []
  const lastLeft = Math.min(100, Math.max(0, last[1] * 100))
  if (lastLeft <= 0) return [{ time: last[0], left: 0 }, { time: reset, left: 0 }]

  let start = samples.length - 1
  while (start > 0) {
    const before = samples[start - 1], after = samples[start]
    if (after[0] <= before[0] || before[0] < reset - duration || after[1] > before[1] + 0.01) break
    start--
  }

  const startLeft = Math.min(100, Math.max(0, samples[start][1] * 100))
  const totalDrop = startLeft - lastLeft
  if (totalDrop <= 0 || last[0] <= samples[start][0]) return []

  const readings: Reading[] = samples.slice(start).map(([t, value]) => ({
    time: t,
    short: Math.round(Math.min(100, Math.max(0, value * 100))),
    week: Math.round(Math.min(100, Math.max(0, value * 100))),
    short_reset: reset,
    week_reset: reset,
  }))
  const estimate = estimateUsage(readings, window === "5h" ? "short" : "week", duration)
  const rate = estimate.crossings ? estimate.rate : totalDrop / (last[0] - samples[start][0])
  if (rate <= 0) return [{ time: last[0], left: lastLeft }, { time: reset, left: lastLeft }]

  const untilEmpty = lastLeft / rate
  if (last[0] + untilEmpty < reset) {
    return [
      { time: last[0], left: lastLeft },
      { time: last[0] + untilEmpty, left: 0 },
      { time: reset, left: 0 },
    ]
  }
  return [
    { time: last[0], left: lastLeft },
    { time: reset, left: Math.max(0, lastLeft - (reset - last[0]) * rate) },
  ]
}

export function hasQuota(provider: string, readings: Reading[], status: string | undefined, now: number) {
  if (status === "Signed out" || status === "API key · no plan limits" || status === "Sign-in failed") return false
  const last = readings.at(-1)
  if (!last) return false
  if (provider === "codex" && (status === "Limits unavailable" || status === "Codex unavailable")) return false
  return Math.max(last.short_reset, last.week_reset) > now
}

export function agyModels(description?: string | null): string[] {
  if (!description) return []
  const match = description.match(/models within this group:\s*(.+)/i)
  const raw = match ? match[1] : description
  return raw.split(/,\s*/).map(s => s.trim()).filter(Boolean)
}

export function agyPlanBadge(
  groups: { name: string; description?: string | null; buckets?: { id?: string | null; window?: string | null }[] }[],
): string | undefined {
  const models = groups.flatMap(g => agyModels(g.description))
  const buckets = groups.flatMap(g => g.buckets ?? [])
  const hasClaude = groups.some(g => /claude/i.test(g.name)) || models.some(m => /claude/i.test(m))
  const hasProGemini = models.some(m => /\b(carbon|neon|pro|ultra)\b/i.test(m))
  const hasPaidBucket = buckets.some(b => /^3p-/i.test(b.id ?? "") || b.window === "5h")
  if (hasClaude || hasProGemini || hasPaidBucket) return "Paid plan"
  if (models.length > 0 || buckets.some(b => b.window === "weekly")) return "Starter"
  return undefined
}
