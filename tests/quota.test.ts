import { expect, test } from "bun:test"
import { agyModels, agyPlanBadge, bucketForecast, combinedTimeline, evenPaceLeft, hasQuota, hour, nearestQuotaLine, paceTimeline, quotaAt } from "../ui/quota"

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
