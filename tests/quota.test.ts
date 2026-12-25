import { expect, test } from "bun:test"
import { evenPaceLeft, hasQuota, hour, nearestQuotaLine, paceTimeline, quotaAt } from "../ui/quota"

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

test("quota cards require accessible data and keep exhausted balances visible", () => {
  expect(hasQuota("claude", [], undefined, now)).toBeFalse()
  expect(hasQuota("claude", [reading], undefined, now)).toBeTrue()
  expect(hasQuota("claude", [reading], undefined, reading.week_reset)).toBeFalse()
  expect(hasQuota("codex", [reading], "Signed out", now)).toBeFalse()
  expect(hasQuota("codex", [reading], "Limits unavailable", now)).toBeFalse()
  expect(hasQuota("codex", [{ ...reading, short: 0, week: 0 }], "Monitoring", now)).toBeTrue()
})
