import { expect, test } from "bun:test"
import {
  aggregateProviderQuotas,
  aggregateTimeline,
  agyModels,
  agyPlanBadge,
  bucketForecast,
  combinedTimeline,
  computeDrainRateSeries,
  evenPaceLeft,
  hasQuota,
  hour,
  intervalToMs,
  nearestQuotaLine,
  paceTimeline,
  quotaAt,
} from "../ui/quota"

const now = Date.UTC(2026, 11, 26)

test("the marker tracks the remaining share of each window", () => {
  expect(evenPaceLeft("5h", now + 4.5 * hour, now)).toBe(90)
  expect(evenPaceLeft("weekly", now + 25 * hour, now)).toBeCloseTo(14.88)
  expect(evenPaceLeft("5h", now + 4.5 * hour, now + 2 * hour)).toBe(50)
})

test("the marker stays within the bar and disappears at reset", () => {
  expect(evenPaceLeft("5h", now + 6 * hour, now)).toBe(100)
  expect(evenPaceLeft("weekly", now, now)).toBeUndefined()
  expect(evenPaceLeft("5h", now - 1, now)).toBeUndefined()
  expect(evenPaceLeft("weekly", NaN, now)).toBeUndefined()
  expect(evenPaceLeft("unknown", now + hour, now)).toBeUndefined()
})

const reading = { time: now, short: 31, week: 18, short_reset: now + 4.5 * hour, week_reset: now + 25 * hour }

test("the graph matches the marker and restarts at each five-hour reset", () => {
  const pace = paceTimeline(reading, now)
  expect(quotaAt(pace, now)).toBeCloseTo(90)
  expect(quotaAt(pace, reading.short_reset)).toBe(100)
  expect(quotaAt(pace, reading.week_reset + 1)).toBeUndefined()
  expect(paceTimeline(reading, reading.short_reset)).toEqual([])
})

test("the pace line follows the lower converted balance on either side of a crossover", () => {
  const pace = paceTimeline(reading, now, 2)
  expect(quotaAt(pace, now)).toBeCloseTo(2 * 100 * 25 / 168)
  expect(quotaAt(pace, now + 4 * hour)).toBeCloseTo(10)
  expect(quotaAt(pace, reading.week_reset)).toBe(0)
})

test("hover picks the closest line, including vertical resets", () => {
  const series = [
    { label: "Used", points: [{ time: 0, left: 80 }, { time: 50, left: 80 }] },
    { label: "Projected", points: [{ time: 50, left: 80 }, { time: 75, left: 0 }, { time: 75, left: 100 }] },
    { label: "Even pace", points: [{ time: 0, left: 75 }, { time: 100, left: 75 }] },
  ]
  const hover = (x: number, y: number) => nearestQuotaLine(series, 0, 100, 400, 100, x, y)
  expect(hover(100, 21)?.label).toBe("Used")
  expect(hover(100, 24)?.label).toBe("Even pace")
  expect(hover(250, 60)?.label).toBe("Projected")
  expect(hover(301, 50)).toEqual({ label: "Projected", time: 75, left: 50 })
  expect(hover(100, 90)).toBeUndefined()
})

test("agy helpers parse included models and distinguish starter vs paid plans", () => {
  expect(agyModels("Models within this group: Gemini Helium, Gemini Hydrogen"))
    .toEqual(["Gemini Helium", "Gemini Hydrogen"])
  expect(agyModels(undefined)).toEqual([])
  expect(agyPlanBadge([
    { name: "Gemini Models", description: "Models within this group: Gemini Helium, Gemini Hydrogen" },
  ])).toBe("Starter")
  expect(agyPlanBadge([
    { name: "Gemini Models", description: "Models within this group: Gemini Carbon, Gemini Neon, Gemini Helium" },
  ])).toBe("Paid plan")
  expect(agyPlanBadge([
    { name: "Claude Models", description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5" },
  ])).toBe("Paid plan")
  expect(agyPlanBadge([
    { name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly" }] },
  ])).toBe("Starter")
  expect(agyPlanBadge([
    { name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly" }, { id: "gemini-5h", window: "5h" }] },
  ])).toBe("Paid plan")
  expect(agyPlanBadge([
    { name: "Models", buckets: [{ id: "3p-weekly", window: "weekly" }] },
  ])).toBe("Paid plan")
  expect(agyPlanBadge([{ name: "Gemini Models" }])).toBeUndefined()
})

test("quota cards require accessible data and keep exhausted balances visible", () => {
  expect(hasQuota("claude", [], undefined, now)).toBeFalse()
  expect(hasQuota("claude", [reading], undefined, now)).toBeTrue()
  expect(hasQuota("claude", [reading], undefined, reading.week_reset)).toBeFalse()
  expect(hasQuota("codex", [reading], "Signed out", now)).toBeFalse()
  expect(hasQuota("codex", [reading], "Limits unavailable", now)).toBeFalse()
  expect(hasQuota("codex", [{ ...reading, short: 0, week: 0 }], "Monitoring", now)).toBeTrue()
})

test("weekly conversion ignores idle gaps across five-hour windows and caps future resets", () => {
  const min = 60000
  const shortReset = now + 4 * hour
  const weekReset = now + 24.5 * hour
  const history = []
  // Earlier session 24h ago: 100% 5h = 10% weekly (true scale = 10)
  for (let m = 0; m <= 120; m += 2) {
    history.push({
      time: now - 24 * hour + m * min,
      short: Math.max(0, Math.round(100 - (m / 120) * 100)),
      week: Math.round(32 - (m / 120) * 10),
      short_reset: now - 19 * hour,
      week_reset: weekReset,
    })
  }
  // Recent session after a long idle gap: 92% -> 0% 5h, 22% -> 13% weekly
  for (let m = 0; m <= 58; m++) {
    history.push({
      time: now - (58 - m) * min,
      short: Math.max(0, Math.round(92 - (m / 58) * 92)),
      week: Math.round(22 - (m / 58) * 9),
      short_reset: shortReset,
      week_reset: weekReset,
    })
  }
  const result = combinedTimeline(history, now)
  expect(result.weeklyScale).toBeGreaterThan(9)
  expect(result.weeklyScale).toBeLessThan(11)
  expect(result.sparseWeekly).toBeFalse()
  // With 13% weekly left (~130% of 5h quota), the first reset reaches 100%,
  // the second reset is capped well below 100%, and weekly quota runs out before the third.
  const firstReset = result.forecast.findLast(p => p.time === shortReset)
  const secondReset = result.forecast.findLast(p => p.time === shortReset + 5 * hour)
  const thirdReset = result.forecast.findLast(p => p.time === shortReset + 10 * hour)
  expect(firstReset?.left).toBe(100)
  expect(secondReset?.left).toBeGreaterThan(20)
  expect(secondReset?.left).toBeLessThan(40)
  expect(thirdReset).toBeUndefined()
  expect(result.forecast.at(-1)).toEqual({ time: weekReset, left: 0 })
})

test("waiting at zero five-hour quota does not decay the projected burn rate", () => {
  const min = 60000
  const shortReset = now + 4 * hour
  const weekReset = now + 48 * hour
  const history = []
  for (let m = 0; m <= 60; m += 2) {
    history.push({
      time: now - (120 - m) * min,
      short: Math.max(0, Math.round(100 - (m / 60) * 100)),
      week: Math.round(50 - (m / 60) * 10),
      short_reset: shortReset,
      week_reset: weekReset,
    })
  }
  // Poll at 0% for an hour while waiting for reset.
  for (let m = 2; m <= 60; m += 2) {
    history.push({ time: now - (60 - m) * min, short: 0, week: 40, short_reset: shortReset, week_reset: weekReset })
  }
  const result = combinedTimeline(history, now)
  const nextEmpty = result.forecast.find(p => p.time > shortReset && p.left === 0)
  expect(nextEmpty).toBeDefined()
  expect(nextEmpty!.time - shortReset).toBeLessThan(90 * min)
})

test("bucketForecast projects usage drops, exhaustion, and stays empty without a drop", () => {
  const min = 60000
  const reset = now + 4 * hour
  // Single sample or flat history produces no forecast line
  expect(bucketForecast([[now, 0.9]], "5h", reset)).toEqual([])
  expect(bucketForecast([[now - 10 * min, 0.9], [now, 0.9]], "5h", reset)).toEqual([])
  // Exhausted bucket stays flat at 0% until reset
  expect(bucketForecast([[now, 0]], "weekly", reset)).toEqual([
    { time: now, left: 0 },
    { time: reset, left: 0 },
  ])
  // Rapid drop projects hitting 0% before reset and staying at 0%
  const depleted = bucketForecast([
    [now - 10 * min, 1.0],
    [now - 5 * min, 0.9],
    [now, 0.8],
  ], "5h", reset)
  expect(depleted.length).toBe(3)
  expect(depleted[0]).toEqual({ time: now, left: 80 })
  expect(depleted[1].left).toBe(0)
  expect(depleted[1].time).toBeGreaterThan(now)
  expect(depleted[1].time).toBeLessThan(reset)
  expect(depleted[2]).toEqual({ time: reset, left: 0 })
  // Slow drop lasts past reset and ends above 0%
  const weekReset = now + 72 * hour
  const lasting = bucketForecast([
    [now - 60 * min, 0.9],
    [now, 0.89],
  ], "weekly", weekReset)
  expect(lasting.length).toBe(2)
  expect(lasting[0]).toEqual({ time: now, left: 89 })
  expect(lasting[1].time).toBe(weekReset)
  expect(lasting[1].left).toBeGreaterThan(0)
  // Unknown window or past reset returns empty
  expect(bucketForecast([[now - 5 * min, 1], [now, 0.8]], "unknown", reset)).toEqual([])
  expect(bucketForecast([[now - 5 * min, 1], [now, 0.8]], "5h", now)).toEqual([])
})

test("aggregateProviderQuotas sums multi-account capacity and classifies ready, cooling, and exhausted", () => {
  const accounts = [
    { id: "a1", label: "Work 1", readings: [{ time: now, short: 100, week: 100, short_reset: now + 3 * hour, week_reset: now + 48 * hour }] },
    { id: "a2", label: "Work 2", readings: [{ time: now, short: 100, week: 100, short_reset: now + 3 * hour, week_reset: now + 48 * hour }] },
    { id: "a3", label: "Work 3", readings: [{ time: now, short: 100, week: 100, short_reset: now + 3 * hour, week_reset: now + 48 * hour }] },
    { id: "a4", label: "Work 4", readings: [{ time: now, short: 100, week: 100, short_reset: now + 3 * hour, week_reset: now + 48 * hour }] },
    { id: "a5", label: "Work 5", readings: [{ time: now, short: 100, week: 100, short_reset: now + 3 * hour, week_reset: now + 48 * hour }] },
    { id: "a6", label: "Work 6", readings: [{ time: now, short: 100, week: 100, short_reset: now + 3 * hour, week_reset: now + 48 * hour }] },
    { id: "a7", label: "Work 7", readings: [{ time: now, short: 90, week: 95, short_reset: now + 3 * hour, week_reset: now + 48 * hour }] },
  ]
  const summary = aggregateProviderQuotas(accounts, {}, [], now)
  expect(summary.totalRemaining).toBe(690)
  expect(summary.totalCapacity).toBe(700)
  expect(summary.remainingPercent).toBeCloseTo(98.6, 1)
  expect(summary.accountCount).toBe(7)
  expect(summary.readyCount).toBe(7)
  expect(summary.coolingCount).toBe(0)
  expect(summary.exhaustedCount).toBe(0)
  expect(summary.limitingLabel).toBe("Work 7")

  const withStates = aggregateProviderQuotas(
    [
      ...accounts.slice(0, 5),
      { id: "a6", label: "Cooling", readings: [{ time: now, short: 50, week: 80, short_reset: now + 3 * hour, week_reset: now + 48 * hour }] },
      { id: "a7", label: "Empty", readings: [{ time: now, short: 0, week: 40, short_reset: now + 3 * hour, week_reset: now + 48 * hour }] },
    ],
    {},
    [
      { targetId: "a6", cooldownUntil: now + 60_000 },
      { targetId: "a5", cooldownUntil: now - 1_000 },
    ],
    now,
  )
  expect(withStates.readyCount).toBe(5)
  expect(withStates.coolingCount).toBe(1)
  expect(withStates.exhaustedCount).toBe(1)
  expect(withStates.limitingLabel).toBe("Empty")
  expect(withStates.totalRemaining).toBe(550)
})

test("aggregateTimeline merges staggered reset windows and emits reset step events", () => {
  const accounts = [
    {
      id: "c1",
      label: "Alpha",
      readings: [
        { time: now - 60 * 60000, short: 80, week: 90, short_reset: now + 1 * hour, week_reset: now + 48 * hour },
        { time: now, short: 60, week: 85, short_reset: now + 1 * hour, week_reset: now + 48 * hour },
      ],
    },
    {
      id: "c2",
      label: "Beta",
      readings: [
        { time: now - 60 * 60000, short: 50, week: 80, short_reset: now + 3 * hour, week_reset: now + 48 * hour },
        { time: now, short: 30, week: 75, short_reset: now + 3 * hour, week_reset: now + 48 * hour },
      ],
    },
  ]
  const tl = aggregateTimeline(accounts, {}, now, { lookbackMs: 6 * hour, scenario: "idle" })
  expect(tl.maxCapacity).toBe(200)
  expect(tl.observed.length).toBeGreaterThanOrEqual(2)
  expect(tl.observed.at(-1)?.left).toBe(90)
  expect(tl.hourlyDrainRate).toBe(0)
  expect(tl.resetEvents.length).toBeGreaterThanOrEqual(2)
  expect(tl.resetEvents[0].accountLabel).toBe("Alpha")
  expect(tl.resetEvents[0].time).toBe(now + 1 * hour)
  expect(tl.resetEvents.some(ev => ev.accountLabel === "Beta" && ev.time === now + 3 * hour)).toBeTrue()
  // Combined forecast steps upward at Alpha's reset, then again at Beta's reset.
  const atAlpha = tl.forecast.filter(p => p.time === now + 1 * hour)
  expect(atAlpha.length).toBe(2)
  expect(atAlpha[1].left).toBeGreaterThan(atAlpha[0].left)
})

test("computeDrainRateSeries calculates %/h, ignores reset jumps, and guards clock skew", () => {
  const rate = computeDrainRateSeries(
    [
      { time: now, left: 100 },
      { time: now + 30 * 60000, left: 90 },
      { time: now + 60 * 60000, left: 80 },
    ],
    hour,
  )
  expect(rate.length).toBe(2)
  expect(rate[0].left).toBeCloseTo(20, 1)
  expect(rate[1].left).toBeCloseTo(20, 1)

  // Reset jump (20 -> 100) must not produce negative drain rate
  const withReset = computeDrainRateSeries(
    [
      { time: now, left: 40 },
      { time: now + 60 * 60000, left: 20 },
      { time: now + 61 * 60000, left: 100 },
      { time: now + 121 * 60000, left: 90 },
    ],
    hour,
  )
  expect(withReset.every(p => p.left >= 0 && Number.isFinite(p.left))).toBeTrue()
  expect(withReset.at(-1)?.left).toBeCloseTo(10, 1)

  // Clock skew / non-increasing timestamps are skipped
  const skewed = computeDrainRateSeries(
    [
      { time: now + 60 * 60000, left: 100 },
      { time: now + 30 * 60000, left: 80 },
      { time: now + 60 * 60000, left: 70 },
      { time: now + 120 * 60000, left: 60 },
    ],
    hour,
  )
  expect(skewed.length).toBe(1)
  expect(skewed[0].left).toBeCloseTo(40, 1)
  expect(computeDrainRateSeries([{ time: now, left: 50 }], hour)).toEqual([])
})

test("combinedTimeline respects lookbackMs and idle, even, and custom scenarios", () => {
  expect(intervalToMs("1h")).toBe(hour)
  expect(intervalToMs("6h")).toBe(6 * hour)
  expect(intervalToMs("24h")).toBe(24 * hour)
  expect(intervalToMs("7d")).toBe(7 * 24 * hour)

  const history = [
    { time: now - 12 * hour, short: 100, week: 90, short_reset: now + 2 * hour, week_reset: now + 48 * hour },
    { time: now - 3 * hour, short: 80, week: 85, short_reset: now + 2 * hour, week_reset: now + 48 * hour },
    { time: now - 30 * 60000, short: 60, week: 80, short_reset: now + 2 * hour, week_reset: now + 48 * hour },
    { time: now, short: 50, week: 78, short_reset: now + 2 * hour, week_reset: now + 48 * hour },
  ]

  const oneHour = combinedTimeline(history, now, { lookbackMs: intervalToMs("1h") })
  const day = combinedTimeline(history, now, { lookbackMs: intervalToMs("24h") })
  expect(oneHour.observed.length).toBe(2)
  expect(day.observed.length).toBe(4)

  const idle = combinedTimeline(history, now, { lookbackMs: 6 * hour, scenario: "idle" })
  expect(idle.forecast.length).toBeGreaterThan(1)
  // Stays flat at 50 until short_reset
  const beforeReset = idle.forecast.find(p => p.time === now + 2 * hour)
  expect(beforeReset?.left).toBe(50)

  const even = combinedTimeline(history, now, { lookbackMs: 6 * hour, scenario: "even" })
  expect(even.forecast.length).toBeGreaterThan(1)
  const evenAtReset = even.forecast.find(p => p.time === now + 2 * hour)
  expect(evenAtReset?.left).toBeCloseTo(0, 1)

  const custom = combinedTimeline(history, now, {
    lookbackMs: 6 * hour,
    scenario: "custom",
    customRatePerHour: 50,
  })
  const customEmpty = custom.forecast.find(p => p.left === 0)
  expect(customEmpty).toBeDefined()
  expect(customEmpty!.time - now).toBeCloseTo(hour, -4)
})
