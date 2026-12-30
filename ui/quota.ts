export type Reading = { tokens?: { input: number; cached: number }; time: number; short: number; week: number; short_reset: number; week_reset: number }
export const hour = 3600000
const minute = 60000
const shortWindow = 5 * hour
const weekWindow = 7 * 24 * hour

export type ProjectionScenario = "current" | "recent" | "idle" | "even" | "custom"
export type BurnInterval = "1h" | "6h" | "24h" | "7d"

export function intervalToMs(interval: BurnInterval): number {
  switch (interval) {
    case "1h": return hour
    case "6h": return 6 * hour
    case "24h": return 24 * hour
    case "7d": return 7 * 24 * hour
  }
}

export type CombinedTimelineOptions = {
  lookbackMs?: number
  scenario?: ProjectionScenario
  customRatePerHour?: number
}

export type QuotaPoint = { time: number; left: number }
export type ResetEvent = { time: number; accountLabel: string; delta: number }

export function evenPaceLeft(period: string, reset: number, now: number) {
  const duration = period === "5h" ? shortWindow : period === "weekly" ? weekWindow : undefined
  if (!duration || !Number.isFinite(reset) || reset <= now) return undefined
  return Math.min(100, 100 * (reset - now) / duration)
}

type Period = "short" | "week"
type Point = QuotaPoint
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

export function combinedTimeline(history: Reading[], now: number, opts?: CombinedTimelineOptions) {
  const last = history.at(-1)!
  const lookbackMs = opts?.lookbackMs && opts.lookbackMs > 0 ? opts.lookbackMs : shortWindow
  const scenario: ProjectionScenario = opts?.scenario ?? "current"
  const windowForLookback = opts?.lookbackMs ? lookbackMs : shortWindow
  const warm = scenario === "current" || scenario === "recent" ? warmHistory(history) : undefined
  const baselineShort = estimateUsage(history, "short", windowForLookback)
  const baselineWeek = estimateUsage(history, "week", Math.max(weekWindow, windowForLookback))
  const warmShort = warm && estimateUsage(warm.rows, "short", shortWindow)
  const warmWeek = warm && estimateUsage(warm.rows, "week", weekWindow)
  let short = warmShort && warm
    ? warmShort.crossings ? warmShort : {
        ...warmShort,
        rate: Math.min(baselineShort.rate, 1 / Math.max(1, last.time - warm.rows[0].time)),
      }
    : baselineShort
  let week = warmWeek?.crossings ? warmWeek : baselineWeek
  const cachePercent = warm?.percent
  const { scale: weeklyScale, crossings: weeklyCrossings } = estimateWeeklyScale(history)
  let weeklyRate = weeklyScale ? short.rate / weeklyScale : week.rate
  const sparseWeekly = weeklyCrossings <= 2

  if (scenario === "recent") {
    const recentSpan = Math.max(30 * minute, Math.min(lookbackMs, 2 * hour))
    const recentRows = history.filter(r => r.time >= last.time - recentSpan)
    if (recentRows.length >= 2) {
      const rShort = estimateUsage(recentRows, "short", recentSpan)
      const rWeek = estimateUsage(recentRows, "week", recentSpan)
      if (rShort.crossings > 0) short = rShort
      if (rWeek.crossings > 0) weeklyRate = weeklyScale ? short.rate / weeklyScale : rWeek.rate
    }
  } else if (scenario === "idle") {
    short = { balance: last.short, rate: 0, crossings: short.crossings }
    week = { balance: last.week, rate: 0, crossings: week.crossings }
    weeklyRate = 0
  } else if (scenario === "even") {
    const shortRemMs = Math.max(1, last.short_reset - last.time)
    const weekRemMs = Math.max(1, last.week_reset - last.time)
    short = { balance: last.short, rate: last.short_reset > last.time ? last.short / shortRemMs : 0, crossings: short.crossings }
    week = { balance: last.week, rate: last.week_reset > last.time ? last.week / weekRemMs : 0, crossings: week.crossings }
    weeklyRate = week.rate
  } else if (scenario === "custom") {
    const customPerMs = Math.max(0, opts?.customRatePerHour ?? 0) / hour
    short = { balance: last.short, rate: customPerMs, crossings: short.crossings }
    week = { balance: last.week, rate: week.rate, crossings: week.crossings }
    weeklyRate = weeklyScale ? customPerMs / weeklyScale : customPerMs * (shortWindow / weekWindow)
  }

  // Convert weekly balance to the amount of five-hour quota that the same usage would consume.
  const available = (shortLeft: number, weekLeft: number) => weekLeft <= 0
    ? 0
    : Math.min(shortLeft, weeklyScale === undefined ? Infinity : weekLeft * weeklyScale)
  const observed = history.filter(r => r.time >= last.time - lookbackMs).map(r => ({
    time: r.time, left: available(r.short, r.week),
  }))
  const forecast: Point[] = []
  let firstLimitKind: "5h" | "weekly" | undefined
  const forceForecast = scenario === "idle" || scenario === "even" || scenario === "custom"
  if ((!forceForecast && !baselineShort.crossings && !baselineWeek.crossings && last.short > 0 && last.week > 0)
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
  const startPoint = observed.at(-1) ?? { time: last.time, left: available(last.short, last.week) }
  forecast.push(startPoint)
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

export type QuotaBucketLike = {
  id?: string
  window: string
  remaining_fraction?: number
  reset_time?: string
  disabled?: boolean
  history: [number, number][]
}

export type QuotaGroupLike = {
  name: string
  description?: string | null
  buckets: QuotaBucketLike[]
}

export type QuotaAccountLike = {
  id: string
  label: string
  provider?: string
  readings: Reading[]
}

export type CooldownLike = {
  targetId: string
  cooldownUntil: number
}

function groupMatchesModel(group: QuotaGroupLike, modelFilter?: string): boolean {
  if (!modelFilter || modelFilter === "all") return true
  const needle = modelFilter.toLowerCase()
  if (group.name.toLowerCase() === needle) return true
  const models = agyModels(group.description)
  return models.some(m => m.toLowerCase() === needle)
}

function pickBucketForAccount(groups: QuotaGroupLike[], modelFilter?: string): QuotaBucketLike | undefined {
  const matched = groups.filter(g => groupMatchesModel(g, modelFilter))
  const candidates = (matched.length ? matched : []).flatMap(g =>
    g.buckets.filter(b => !b.disabled && b.remaining_fraction != null),
  )
  if (!candidates.length) return undefined
  return [...candidates].sort((a, b) => {
    const la = a.remaining_fraction ?? 1
    const lb = b.remaining_fraction ?? 1
    if (la !== lb) return la - lb
    return (a.window === "5h" ? 0 : 1) - (b.window === "5h" ? 0 : 1)
  })[0]
}

function accountEffectiveRemaining(
  account: QuotaAccountLike,
  groups: QuotaGroupLike[],
  modelFilter?: string,
): number {
  if (groups.length > 0) {
    const bucket = pickBucketForAccount(groups, modelFilter)
    if (!bucket || bucket.remaining_fraction == null) return 0
    return Math.round(Math.min(100, Math.max(0, bucket.remaining_fraction * 100)))
  }
  const last = account.readings.at(-1)
  if (!last) return 0
  if (last.week <= 0) return 0
  return Math.round(Math.min(100, Math.max(0, Math.min(last.short, last.week))))
}

function estimateBucketDrainRatePerMs(
  samples: [number, number][],
  window: string,
  reset: number,
  scenario: ProjectionScenario,
  lookbackMs: number,
  customRatePerHour?: number,
): number {
  if (scenario === "idle") return 0
  if (scenario === "custom") return Math.max(0, customRatePerHour ?? 0) / hour
  const last = samples.at(-1)
  if (!last) return 0
  const lastLeft = Math.min(100, Math.max(0, last[1] * 100))
  if (scenario === "even") {
    return Number.isFinite(reset) && reset > last[0] ? lastLeft / (reset - last[0]) : 0
  }
  const span = scenario === "recent" ? Math.max(30 * minute, Math.min(lookbackMs, 2 * hour)) : lookbackMs
  const filtered = samples.filter(([t]) => t >= last[0] - span)
  const use = filtered.length >= 2 ? filtered : samples
  if (use.length < 2) return 0
  let drop = 0
  let dt = 0
  for (let i = 1; i < use.length; i++) {
    const [t0, v0] = use[i - 1]
    const [t1, v1] = use[i]
    if (t1 <= t0) continue
    const left0 = Math.min(100, Math.max(0, v0 * 100))
    const left1 = Math.min(100, Math.max(0, v1 * 100))
    if (left1 > left0 + 0.5) continue
    drop += Math.max(0, left0 - left1)
    dt += t1 - t0
  }
  void window
  return dt > 0 ? drop / dt : 0
}

function estimateReadingsDrainRatePerMs(
  history: Reading[],
  scenario: ProjectionScenario,
  lookbackMs: number,
  customRatePerHour?: number,
): number {
  if (scenario === "idle") return 0
  if (scenario === "custom") return Math.max(0, customRatePerHour ?? 0) / hour
  const last = history.at(-1)
  if (!last) return 0
  if (scenario === "even") {
    const remMs = Math.max(1, last.short_reset - last.time)
    return last.short_reset > last.time ? Math.min(last.short, last.week) / remMs : 0
  }
  const span = scenario === "recent" ? Math.max(30 * minute, Math.min(lookbackMs, 2 * hour)) : lookbackMs
  const filtered = history.filter(r => r.time >= last.time - span)
  const use = filtered.length >= 2 ? filtered : history
  if (use.length < 2) return 0
  const est = estimateUsage(use, "short", span)
  if (est.crossings > 0 && est.rate > 0) return est.rate
  const wEst = estimateUsage(use, "week", Math.max(span, weekWindow))
  return wEst.crossings > 0 ? wEst.rate : 0
}

export function aggregateProviderQuotas(
  accounts: QuotaAccountLike[],
  groupsMap: Record<string, QuotaGroupLike[]> | undefined,
  cooldowns: CooldownLike[] | undefined,
  now: number,
  modelFilter?: string,
) {
  const activeCooldownIds = new Set(
    (cooldowns ?? []).filter(cd => cd.cooldownUntil > now).map(cd => cd.targetId),
  )
  let totalRemaining = 0
  let readyCount = 0
  let coolingCount = 0
  let exhaustedCount = 0
  let hourlyDrainRate = 0
  let limitingLabel: string | null = null
  let limitingPct = Infinity

  for (const account of accounts) {
    const groups = groupsMap?.[account.id] ?? []
    const remaining = accountEffectiveRemaining(account, groups, modelFilter)
    totalRemaining += remaining

    if (activeCooldownIds.has(account.id)) {
      coolingCount++
    } else if (remaining <= 0) {
      exhaustedCount++
    } else {
      readyCount++
    }

    if (remaining < limitingPct) {
      limitingPct = remaining
      limitingLabel = account.label
    }

    if (groups.length > 0) {
      const bucket = pickBucketForAccount(groups, modelFilter)
      if (bucket && bucket.history.length >= 2) {
        const reset = Date.parse(bucket.reset_time ?? "")
        hourlyDrainRate +=
          estimateBucketDrainRatePerMs(bucket.history, bucket.window, reset, "current", 6 * hour) * hour
      }
    } else if (account.readings.length >= 2) {
      hourlyDrainRate +=
        estimateReadingsDrainRatePerMs(account.readings, "current", 6 * hour) * hour
    }
  }

  const accountCount = accounts.length
  const totalCapacity = accountCount * 100
  const remainingPercent = totalCapacity > 0 ? (totalRemaining / totalCapacity) * 100 : 0

  return {
    totalRemaining: Math.round(totalRemaining * 10) / 10,
    totalCapacity,
    remainingPercent: Math.round(remainingPercent * 10) / 10,
    accountCount,
    readyCount,
    coolingCount,
    exhaustedCount,
    hourlyDrainRate: Math.round(hourlyDrainRate * 10) / 10,
    limitingLabel,
  }
}

function sampleSeriesClamped(points: Point[], time: number): number {
  if (!points.length) return 0
  if (time <= points[0].time) return points[0].left
  const last = points.at(-1)!
  if (time >= last.time) return last.left
  // Walk right-to-left or binary search? Handle exact step resets cleanly by picking last point at time.
  let lo = 0
  let hi = points.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (points[mid].time <= time) lo = mid
    else hi = mid - 1
  }
  const a = points[lo]
  if (a.time === time || lo === points.length - 1) return a.left
  const b = points[lo + 1]
  if (b.time <= a.time) return b.left
  return a.left + (b.left - a.left) * ((time - a.time) / (b.time - a.time))
}

function sampleForecastRightLimit(points: Point[], time: number, side: "left" | "right"): number {
  if (!points.length) return 0
  if (time < points[0].time) return points[0].left
  const last = points.at(-1)!
  if (time > last.time) return last.left
  // Handle duplicate timestamps created by step resets.
  if (side === "left") {
    const exactIdx = points.findIndex(p => p.time === time)
    if (exactIdx >= 0) return points[exactIdx].left
  } else {
    let lastExact = -1
    for (let i = 0; i < points.length; i++) {
      if (points[i].time === time) lastExact = i
      else if (points[i].time > time) break
    }
    if (lastExact >= 0) return points[lastExact].left
  }
  return sampleSeriesClamped(points, time)
}

export function computeDrainRateSeries(points: QuotaPoint[], intervalMs: number): QuotaPoint[] {
  if (points.length < 2) return []
  const win = intervalMs > 0 ? intervalMs : hour
  const segments: { t0: number; t1: number; drop: number; dt: number }[] = []
  let prev = points[0]
  for (let i = 1; i < points.length; i++) {
    const curr = points[i]
    const dt = curr.time - prev.time
    if (dt <= 0 || !Number.isFinite(dt)) continue
    // Ignore upward reset jumps so resets never produce negative burn spikes.
    const drop = curr.left > prev.left + 0.5 ? 0 : Math.max(0, prev.left - curr.left)
    segments.push({ t0: prev.time, t1: curr.time, drop, dt })
    prev = curr
  }
  if (!segments.length) return []

  const result: QuotaPoint[] = []
  for (const seg of segments) {
    const endT = seg.t1
    const startT = endT - win
    let totalDrop = 0
    let totalDt = 0
    for (const s of segments) {
      if (s.t1 <= startT) continue
      if (s.t0 >= endT) break
      const overlapStart = Math.max(s.t0, startT)
      const overlapEnd = Math.min(s.t1, endT)
      const overlapDt = overlapEnd - overlapStart
      if (overlapDt <= 0) continue
      totalDrop += s.drop * (overlapDt / s.dt)
      totalDt += overlapDt
    }
    const rate = totalDt > 0 ? (totalDrop / totalDt) * hour : 0
    result.push({
      time: endT,
      left: Number.isFinite(rate) ? Math.max(0, Math.round(rate * 100) / 100) : 0,
    })
  }
  return result
}

export type AggregateTimelineOptions = {
  lookbackMs?: number
  intervalMs?: number
  scenario?: ProjectionScenario
  customRatePerHour?: number
  modelFilter?: string
}

export function aggregateTimeline(
  accounts: QuotaAccountLike[],
  groupsMap: Record<string, QuotaGroupLike[]> | undefined,
  now: number,
  opts?: AggregateTimelineOptions,
): {
  observed: QuotaPoint[]
  forecast: QuotaPoint[]
  maxCapacity: number
  resetEvents: ResetEvent[]
  hourlyDrainRate: number
} {
  const maxCapacity = accounts.length * 100
  if (!accounts.length) {
    return { observed: [], forecast: [], maxCapacity: 0, resetEvents: [], hourlyDrainRate: 0 }
  }

  const lookbackMs = opts?.lookbackMs && opts.lookbackMs > 0 ? opts.lookbackMs : 6 * hour
  const scenario: ProjectionScenario = opts?.scenario ?? "current"
  const customRatePerHour = opts?.customRatePerHour
  const modelFilter = opts?.modelFilter

  const perAccountObserved: Point[][] = []
  const perAccountForecast: Point[][] = []
  const resetEvents: ResetEvent[] = []
  let hourlyDrainRate = 0

  for (const account of accounts) {
    const groups = groupsMap?.[account.id] ?? []
    let obs: Point[] = []
    let fc: Point[] = []
    let ratePerMs = 0

    if (groups.length > 0) {
      const bucket = pickBucketForAccount(groups, modelFilter)
      if (bucket && bucket.history.length > 0) {
        const last = bucket.history.at(-1)!
        const reset = Date.parse(bucket.reset_time ?? "")
        const cutoff = now - lookbackMs
        obs = bucket.history
          .filter(([t]) => t >= cutoff)
          .map(([t, v]) => ({ time: t, left: Math.min(100, Math.max(0, v * 100)) }))
        if (!obs.length) {
          obs = [{ time: last[0], left: Math.min(100, Math.max(0, last[1] * 100)) }]
        }
        const curLeft =
          bucket.remaining_fraction != null
            ? Math.min(100, Math.max(0, bucket.remaining_fraction * 100))
            : obs.at(-1)!.left
        if (obs.at(-1)!.time < now) obs.push({ time: now, left: curLeft })
        else obs[obs.length - 1] = { time: now, left: curLeft }

        ratePerMs = estimateBucketDrainRatePerMs(
          bucket.history,
          bucket.window,
          reset,
          scenario,
          lookbackMs,
          customRatePerHour,
        )
        const duration = bucket.window === "5h" ? shortWindow : weekWindow
        const horizonEnd = now + Math.max(lookbackMs, shortWindow)
        if (Number.isFinite(reset) && reset > now) {
          const endT = Math.min(Math.max(reset, horizonEnd), now + weekWindow)
          fc.push({ time: now, left: curLeft })
          if (ratePerMs > 0) {
            const untilEmpty = curLeft / ratePerMs
            if (now + untilEmpty < reset) {
              fc.push({ time: now + untilEmpty, left: 0 })
              fc.push({ time: reset, left: 0 })
            } else {
              fc.push({ time: reset, left: Math.max(0, curLeft - (reset - now) * ratePerMs) })
            }
          } else {
            fc.push({ time: reset, left: curLeft })
          }
          // After reset, bucket refills to 100%.
          const preReset = fc.at(-1)!.left
          if (100 - preReset >= 1) {
            fc.push({ time: reset, left: 100 })
            resetEvents.push({
              time: reset,
              accountLabel: account.label,
              delta: Math.round(100 - preReset),
            })
          }
          if (endT > reset) {
            const rem = endT - reset
            const afterLeft = ratePerMs > 0 ? Math.max(0, 100 - rem * ratePerMs) : 100
            fc.push({ time: endT, left: afterLeft })
            // Handle additional short resets if within horizon.
            let nextReset = reset + duration
            while (nextReset <= endT && duration === shortWindow) {
              const pLeft = fc.at(-1)!.left
              if (100 - pLeft >= 5) {
                resetEvents.push({
                  time: nextReset,
                  accountLabel: account.label,
                  delta: Math.round(100 - pLeft),
                })
              }
              nextReset += duration
            }
          }
        } else {
          fc = [{ time: now, left: curLeft }]
        }
      } else {
        const rem = accountEffectiveRemaining(account, groups, modelFilter)
        obs = [{ time: now, left: rem }]
        fc = [{ time: now, left: rem }]
      }
    } else if (account.readings.length > 0) {
      const last = account.readings.at(-1)!
      const cutoff = now - lookbackMs
      const tl = combinedTimeline(account.readings, now, {
        lookbackMs,
        scenario,
        customRatePerHour,
      })
      obs = tl.observed.filter(p => p.time >= cutoff)
      if (!obs.length) {
        const val = last.week <= 0 ? 0 : Math.min(last.short, last.week)
        obs = [{ time: last.time, left: Math.max(0, Math.min(100, val)) }]
      }
      const curLeft = obs.at(-1)!.left
      if (obs.at(-1)!.time < now) obs.push({ time: now, left: curLeft })

      ratePerMs = estimateReadingsDrainRatePerMs(
        account.readings,
        scenario,
        lookbackMs,
        customRatePerHour,
      )

      if (tl.forecast.length >= 2) {
        fc = tl.forecast.map(p => ({ time: p.time, left: Math.max(0, Math.min(100, p.left)) }))
        // Ensure forecast anchors at `now`
        if (fc[0].time < now) {
          const valAtNow = sampleSeriesClamped(fc, now)
          fc = [{ time: now, left: valAtNow }, ...fc.filter(p => p.time > now)]
        }
      } else if (last.short_reset > now && ratePerMs === 0) {
        // Idle with zero historical crossings still shows flat line + reset step
        fc = [
          { time: now, left: curLeft },
          { time: last.short_reset, left: curLeft },
        ]
        if (last.week > 0 && curLeft < 99) {
          const target = Math.min(100, last.week)
          if (target > curLeft) {
            fc.push({ time: last.short_reset, left: target })
          }
        }
      } else {
        fc = [{ time: now, left: curLeft }]
      }

      // Detect upward reset jumps in this account's forecast.
      for (let i = 1; i < fc.length; i++) {
        const prev = fc[i - 1]
        const curr = fc[i]
        const jump = curr.left - prev.left
        if (jump >= 5) {
          resetEvents.push({
            time: curr.time,
            accountLabel: account.label,
            delta: Math.round(jump),
          })
        }
      }
    } else {
      obs = [{ time: now, left: 0 }]
      fc = [{ time: now, left: 0 }]
    }

    hourlyDrainRate += ratePerMs * hour
    perAccountObserved.push(obs)
    perAccountForecast.push(fc)
  }

  // Merge observed timestamps
  const obsTimeSet = new Set<number>()
  for (const series of perAccountObserved) {
    for (const p of series) obsTimeSet.add(p.time)
  }
  const obsTimes = [...obsTimeSet].sort((a, b) => a - b)
  const observed: QuotaPoint[] = obsTimes.map(t => {
    let sum = 0
    for (const series of perAccountObserved) sum += sampleSeriesClamped(series, t)
    return { time: t, left: Math.max(0, Math.min(maxCapacity, Math.round(sum * 10) / 10)) }
  })

  // Merge forecast timestamps; preserve duplicate times where any account has a step reset!
  const fcTimeSet = new Set<number>()
  let maxFcTime = now
  for (const series of perAccountForecast) {
    for (const p of series) {
      if (p.time >= now) {
        fcTimeSet.add(p.time)
        if (p.time > maxFcTime) maxFcTime = p.time
      }
    }
  }
  const fcTimes = [...fcTimeSet].sort((a, b) => a - b)
  const forecast: QuotaPoint[] = []
  if (fcTimes.length > 0 && maxFcTime > now) {
    for (const t of fcTimes) {
      let sumLeft = 0
      let sumRight = 0
      for (const series of perAccountForecast) {
        sumLeft += sampleForecastRightLimit(series, t, "left")
        sumRight += sampleForecastRightLimit(series, t, "right")
      }
      const leftVal = Math.max(0, Math.min(maxCapacity, Math.round(sumLeft * 10) / 10))
      const rightVal = Math.max(0, Math.min(maxCapacity, Math.round(sumRight * 10) / 10))
      forecast.push({ time: t, left: leftVal })
      if (Math.abs(rightVal - leftVal) >= 0.5) {
        forecast.push({ time: t, left: rightVal })
      }
    }
  }

  resetEvents.sort((a, b) => a.time - b.time)
  return {
    observed,
    forecast,
    maxCapacity,
    resetEvents,
    hourlyDrainRate: Math.round(hourlyDrainRate * 10) / 10,
  }
}
