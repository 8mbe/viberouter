import React, { useState } from "react"
import { AlertTriangle, CheckCircle2 } from "lucide-react"
import { bucketForecast, combinedTimeline, evenPaceLeft, hour, nearestQuotaLine, paceTimeline, quotaAt } from "@/quota"
import { providerColorVar, time, when, type Bucket, type Connection, type Provider } from "@/lib/types"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

const SOON_LIMIT_MS = 3 * hour

function formatUntil(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000))
  if (mins < 1) return "under a minute"
  if (mins < 60) return `~${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hrs < 24) return remMins > 0 ? `~${hrs}h ${remMins}m` : `~${hrs}h`
  const days = Math.floor(hrs / 24)
  const remHrs = hrs % 24
  return remHrs > 0 ? `~${days}d ${remHrs}h` : `~${days}d`
}

export function QuotaMeter({
  period,
  left,
  reset,
  provider,
}: {
  period: string
  left?: number
  reset?: number
  provider?: Provider
}) {
  const label = period === "5h" ? "5-hour" : period === "weekly" ? "Weekly" : period
  const target = left == null || reset == null ? undefined : evenPaceLeft(period, reset, Date.now())
  const pct = left == null ? 0 : Math.min(100, Math.max(0, left))
  const barColor = providerColorVar(provider)

  return (
    <div className="flex flex-col gap-2 rounded-2xl border bg-muted/35 p-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-foreground/75">{label}</span>
          <span className="text-sm font-semibold tabular-nums text-foreground">
            {left == null ? "Unavailable" : `${left}% left`}
          </span>
        </div>
        {reset != null && Number.isFinite(reset) && (
          <span className="text-xs tabular-nums text-foreground/80">Resets {when(reset)}</span>
        )}
      </div>

      {left != null && (
        <div
          className="flex flex-col gap-1.5"
          title={target == null ? undefined : `At an even pace, ${Math.round(target)}% would be left now.`}
        >
          <div className="relative h-2.5 w-full overflow-visible rounded-full bg-secondary" aria-hidden="true">
            <div
              className="h-full rounded-full transition-[width] duration-300"
              style={{ width: `${pct}%`, backgroundColor: barColor }}
            />
            {target != null && (
              <div
                className="pointer-events-none absolute -top-1 -bottom-1 w-0.5 rounded-full bg-foreground ring-1 ring-background"
                style={{ left: `${Math.min(100, Math.max(0, target))}%` }}
              />
            )}
          </div>
          {target != null && (
            <span className="text-xs tabular-nums text-foreground/80">
              Even pace · {Math.round(target)}% left
            </span>
          )}
        </div>
      )}
    </div>
  )
}

export function pickLimitingBucket(buckets: Bucket[]): Bucket | undefined {
  const candidates = buckets.filter(b => b.history && b.history.length > 0)
  if (!candidates.length) return undefined
  if (candidates.length === 1) return candidates[0]

  const rank = (b: Bucket) => {
    const left = b.remaining_fraction ?? b.history.at(-1)?.[1] ?? 1
    if (left <= 0) return { tier: 0, time: 0, left: 0, windowOrder: b.window === "5h" ? 0 : 1 }
    const reset = Date.parse(b.reset_time ?? "")
    const forecast = bucketForecast(b.history, b.window, reset)
    const empty = forecast.find(point => point.left === 0)
    if (empty) {
      return { tier: 1, time: empty.time, left, windowOrder: b.window === "5h" ? 0 : 1 }
    }
    return { tier: 2, time: Infinity, left, windowOrder: b.window === "5h" ? 0 : 1 }
  }

  return [...candidates].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra.tier !== rb.tier) return ra.tier - rb.tier
    if (ra.time !== rb.time) return ra.time - rb.time
    if (ra.left !== rb.left) return ra.left - rb.left
    return ra.windowOrder - rb.windowOrder
  })[0]
}

export function QuotaChart({ account }: { account: Connection }) {
  const [zoom, setZoom] = useState(6)
  const [hover, setHover] = useState<{ x: number; y: number; width: number; height: number }>()
  const last = account.readings.at(-1)
  if (!last) return null

  const now = Date.now()
  const { observed, forecast, firstLimitKind, sparseWeekly, weeklyScale, cachePercent } = combinedTimeline(
    account.readings,
    now,
  )
  const pace = paceTimeline(last, now, weeklyScale)
  const latest = observed.at(-1)
  if (!latest) return null

  const fullStart = Math.min(observed[0].time, last.time - 60000)
  const fullEnd = forecast.at(-1)?.time ?? (pace.length ? Math.min(last.short_reset, last.week_reset) : last.time)
  const start = zoom === 0 ? fullStart : Math.max(fullStart, last.time - (zoom * hour) / 4)
  const end = zoom === 0 ? fullEnd : Math.min(fullEnd, start + zoom * hour)
  const span = Math.max(1, end - start)
  const x = (t: number) => (100 * (t - start)) / span
  const empty = forecast.find(point => point.left === 0)
  const stale = now >= Math.min(last.short_reset, last.week_reset)
  const limitLabel = firstLimitKind === "weekly" ? "weekly limit" : "5-hour limit"
  const emptyMs = empty ? empty.time - now : undefined
  const limitSoon = emptyMs !== undefined && emptyMs <= SOON_LIMIT_MS
  const seriesColor = providerColorVar(account.provider)
  const path = (points: typeof observed) =>
    points.map(({ time: t, left }, i) => (i ? "L" : "M") + x(t) + " " + (100 - left)).join(" ")

  function updateHover(e: React.PointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    const pad = 12
    const innerH = Math.max(1, r.height - pad * 2)
    setHover({
      x: Math.max(0, Math.min(r.width, e.clientX - r.left)),
      y: Math.max(0, Math.min(innerH, e.clientY - r.top - pad)),
      width: r.width,
      height: innerH,
    })
  }

  const hit =
    hover && hover.width > 0
      ? nearestQuotaLine(
          [
            { label: "Used", points: observed },
            { label: "Projected", points: forecast },
            { label: "Even pace", points: pace },
          ],
          start,
          start + span,
          hover.width,
          hover.height,
          hover.x,
          hover.y,
        )
      : undefined
  const hoverTime = hover === undefined || hover.width <= 0 ? undefined : start + (span * hover.x) / hover.width
  const points = hoverTime !== undefined && hoverTime > latest.time ? forecast : observed
  const balance = hoverTime === undefined ? undefined : quotaAt(points, hoverTime)
  const target = hoverTime === undefined ? undefined : quotaAt(pace, hoverTime)
  const activeTime = hit ? hit.time : hoverTime
  const activeLeft = hit ? hit.left : balance

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <QuotaMeter period="5h" left={last.short} reset={last.short_reset} provider={account.provider} />
        <QuotaMeter period="weekly" left={last.week} reset={last.week_reset} provider={account.provider} />
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <h3 className="text-xs font-medium uppercase tracking-wide text-foreground/75">
              {firstLimitKind === "weekly" ? "Available weekly quota" : "Available five-hour quota"}
            </h3>
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
              <span className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">
                {Math.floor(latest.left)}%
                <span className="ml-1 text-sm font-normal text-foreground/75">left</span>
              </span>
              {stale ? (
                <span className="text-xs text-foreground/80">Awaiting new reading</span>
              ) : !forecast.length && latest.left > 0 ? (
                <span className="text-xs text-foreground/80">Waiting for a change in quota</span>
              ) : empty && !limitSoon && latest.left > 0 ? (
                <span className="text-xs text-foreground/85 tabular-nums">
                  At current pace, {limitLabel} around {when(empty.time)} ({formatUntil(emptyMs!)})
                </span>
              ) : !empty && latest.left > 0 ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-success-foreground">
                  <CheckCircle2 className="size-3.5 shrink-0" />
                  At current pace, quota lasts until weekly reset
                </span>
              ) : null}
            </div>
          </div>

          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            spacing={0}
            aria-label="Quota chart zoom"
            value={String(zoom)}
            onValueChange={val => {
              if (val) {
                setZoom(Number(val))
                setHover(undefined)
              }
            }}
          >
            {[1, 6, 24, 0].map(hours => (
              <ToggleGroupItem key={hours} value={String(hours)} className="h-7 px-2.5 text-xs tabular-nums">
                {hours ? `${hours}h` : "Full"}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        {!stale && latest.left === 0 ? (
          <div
            role="status"
            className="flex items-center gap-2.5 rounded-xl border border-destructive/35 bg-destructive/12 px-3.5 py-2.5 text-sm font-medium text-destructive"
          >
            <AlertTriangle className="size-4 shrink-0" />
            <span>
              {firstLimitKind === "weekly" ? "Weekly limit reached" : "5-hour limit reached"} — waiting for the next
              reset.
            </span>
          </div>
        ) : !stale && empty && limitSoon ? (
          <div
            role="status"
            className="flex items-center gap-2.5 rounded-xl border border-warning/50 bg-warning/15 px-3.5 py-2.5 text-sm font-medium text-warning-foreground dark:bg-warning/20"
          >
            <AlertTriangle className="size-4 shrink-0" />
            <span>
              At current pace, you&apos;ll hit the {limitLabel} in{" "}
              <strong className="font-semibold tabular-nums">{formatUntil(emptyMs!)}</strong>{" "}
              <span className="font-normal opacity-90">({when(empty.time)})</span>.
            </span>
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <div className="flex items-stretch gap-2">
            <div className="relative w-9 shrink-0 py-3 select-none" aria-hidden="true">
              <div className="relative size-full">
                {[100, 50, 0].map(v => (
                  <span
                    key={v}
                    className="absolute right-0 -translate-y-1/2 text-[11px] font-medium tabular-nums text-foreground/75"
                    style={{ top: `${100 - v}%` }}
                  >
                    {v}%
                  </span>
                ))}
              </div>
            </div>

            <div
              className="relative h-40 min-w-0 flex-1 cursor-crosshair overflow-hidden rounded-2xl border bg-muted/25 py-3 touch-none select-none"
              onPointerDown={updateHover}
              onPointerMove={updateHover}
              onPointerLeave={() => setHover(undefined)}
              onPointerCancel={() => setHover(undefined)}
            >
              <div className="relative size-full">
                {[100, 50, 0].map(v => (
                  <div
                    key={v}
                    className="pointer-events-none absolute inset-x-0 border-t border-dashed border-border/75"
                    style={{ top: `${100 - v}%` }}
                  />
                ))}

                <svg className="absolute inset-0 size-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none">
                  <path
                    d={path(pace)}
                    fill="none"
                    stroke="var(--pace-line)"
                    strokeOpacity={0.9}
                    strokeWidth={1.75}
                    strokeDasharray="3 3"
                    vectorEffect="non-scaling-stroke"
                  />
                  <path
                    d={path(observed)}
                    fill="none"
                    stroke={seriesColor}
                    strokeWidth={2.25}
                    vectorEffect="non-scaling-stroke"
                  />
                  <path
                    d={path(forecast)}
                    fill="none"
                    stroke={seriesColor}
                    strokeOpacity={0.82}
                    strokeWidth={2}
                    strokeDasharray="5 4"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>

                <div
                  className="pointer-events-none absolute inset-y-0 border-l border-dashed border-foreground/45"
                  style={{ left: `${x(last.time)}%` }}
                >
                  {forecast.length > 0 && (
                    <span className="absolute top-1 left-1.5 rounded bg-background/90 px-1 text-[10px] font-medium text-foreground/80">
                      Latest
                    </span>
                  )}
                </div>

                <div
                  className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background shadow-xs"
                  style={{
                    left: `${x(last.time)}%`,
                    top: `${100 - latest.left}%`,
                    backgroundColor: seriesColor,
                  }}
                />

                {activeTime !== undefined && (
                  <div
                    className="pointer-events-none absolute inset-y-0 border-l border-foreground/40"
                    style={{ left: `${x(activeTime)}%` }}
                  />
                )}

                {activeTime !== undefined && activeLeft !== undefined && (
                  <div
                    className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background ring-2 ring-foreground/25"
                    style={{
                      left: `${x(activeTime)}%`,
                      top: `${100 - activeLeft}%`,
                      backgroundColor: hit?.label === "Even pace" ? "var(--pace-line)" : seriesColor,
                    }}
                  />
                )}

                {hit ? (
                  <div
                    className="pointer-events-none absolute rounded-xl border bg-popover/95 px-2.5 py-1.5 text-xs text-popover-foreground shadow-md backdrop-blur-sm"
                    style={{
                      left: `${Math.min(96, Math.max(4, x(hit.time)))}%`,
                      transform: x(hit.time) > 55 ? "translateX(-100%)" : undefined,
                      top: hit.left > 50 ? "auto" : 6,
                      bottom: hit.left > 50 ? 6 : "auto",
                    }}
                  >
                    <div className="font-medium tabular-nums">
                      {hit.label} · {hit.left.toFixed(1)}% left
                    </div>
                    <div className="text-[11px] text-muted-foreground">{when(hit.time)}</div>
                  </div>
                ) : (
                  hoverTime !== undefined &&
                  (balance !== undefined || target !== undefined) && (
                    <div
                      className="pointer-events-none absolute top-1.5 rounded-xl border bg-popover/95 px-2.5 py-1.5 text-xs text-popover-foreground shadow-md backdrop-blur-sm"
                      style={{
                        left: `${Math.min(96, Math.max(4, x(hoverTime)))}%`,
                        transform: x(hoverTime) > 55 ? "translateX(-100%)" : undefined,
                      }}
                    >
                      <div className="text-[11px] text-muted-foreground">{when(hoverTime)}</div>
                      {balance !== undefined && (
                        <div className="font-medium tabular-nums">
                          {points === forecast ? "Projected" : "Used"} · {balance.toFixed(1)}% left
                        </div>
                      )}
                      {target !== undefined && (
                        <div className="tabular-nums text-muted-foreground">Even pace · {target.toFixed(1)}% left</div>
                      )}
                    </div>
                  )
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between pl-11 pr-0.5 text-xs tabular-nums text-foreground/75">
            {[0, 1, 2, 3].map(step => (
              <span key={step}>{(span >= 24 * hour ? when : time)(start + (span * step) / 3)}</span>
            ))}
          </div>
        </div>

        {(cachePercent !== undefined || weeklyScale === undefined || sparseWeekly) && (
          <div className="flex flex-col gap-1 text-xs text-foreground/80">
            {cachePercent !== undefined && (
              <p>Recent usage · {cachePercent}% of input tokens served from cache</p>
            )}
            {weeklyScale === undefined ? (
              <p>Weekly conversion needs changes in both balances.</p>
            ) : (
              sparseWeekly && <p>Weekly conversion is based on only a few quota changes.</p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export function BucketGraph({ bucket, provider }: { bucket: Bucket; provider?: Provider }) {
  const [zoom, setZoom] = useState(6)
  const [hover, setHover] = useState<{ x: number; y: number; width: number; height: number }>()
  const samples = bucket.history
  const last = samples.at(-1)
  if (!last) return null

  const now = Date.now()
  const reset = Date.parse(bucket.reset_time ?? "")
  const observed = samples.map(([t, value]) => ({
    time: t,
    left: Math.min(100, Math.max(0, value * 100)),
  }))
  const latest = observed.at(-1)!
  const forecast = bucketForecast(samples, bucket.window, reset)
  const duration = bucket.window === "5h" ? 5 * hour : 168 * hour
  const target = evenPaceLeft(bucket.window, reset, last[0])
  const pace =
    target != null && Number.isFinite(reset)
      ? [
          { time: reset - duration, left: 100 },
          { time: reset, left: 0 },
        ]
      : []

  const fullStart = Math.min(observed[0].time, last[0] - 60000)
  const fullEnd = forecast.at(-1)?.time ?? (Number.isFinite(reset) && reset > last[0] ? reset : last[0])
  const start = zoom === 0 ? fullStart : Math.max(fullStart, last[0] - (zoom * hour) / 4)
  const end = zoom === 0 ? fullEnd : Math.min(fullEnd, start + zoom * hour)
  const span = Math.max(1, end - start)
  const x = (t: number) => (100 * (t - start)) / span
  const path = (points: typeof observed) =>
    points.map(({ time: t, left }, i) => (i ? "L" : "M") + x(t) + " " + (100 - left)).join(" ")

  const seriesColor = providerColorVar(provider)
  const stale = Number.isFinite(reset) && now >= reset
  const empty = forecast.find(point => point.left === 0)
  const emptyMs = empty ? empty.time - now : undefined
  const limitSoon = emptyMs !== undefined && emptyMs <= SOON_LIMIT_MS
  const windowHeading =
    bucket.window === "5h"
      ? "Available five-hour quota"
      : bucket.window === "weekly"
        ? "Available weekly quota"
        : `Available ${bucket.window} quota`
  const windowLabel =
    bucket.window === "5h"
      ? "5-hour limit"
      : bucket.window === "weekly"
        ? "weekly limit"
        : `${bucket.window} limit`
  const resetLabel =
    bucket.window === "5h"
      ? "5-hour reset"
      : bucket.window === "weekly"
        ? "weekly reset"
        : "reset"

  function updateHover(e: React.PointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    const pad = 12
    const innerH = Math.max(1, r.height - pad * 2)
    setHover({
      x: Math.max(0, Math.min(r.width, e.clientX - r.left)),
      y: Math.max(0, Math.min(innerH, e.clientY - r.top - pad)),
      width: r.width,
      height: innerH,
    })
  }

  const hit =
    hover && hover.width > 0
      ? nearestQuotaLine(
          [
            { label: "Used", points: observed },
            { label: "Projected", points: forecast },
            { label: "Even pace", points: pace },
          ],
          start,
          start + span,
          hover.width,
          hover.height,
          hover.x,
          hover.y,
        )
      : undefined
  const hoverTime = hover === undefined || hover.width <= 0 ? undefined : start + (span * hover.x) / hover.width
  const hoverPoints = hoverTime !== undefined && hoverTime > last[0] ? forecast : observed
  const balance = hoverTime === undefined ? undefined : quotaAt(hoverPoints, hoverTime)
  const paceVal = hoverTime === undefined ? undefined : quotaAt(pace, hoverTime)
  const activeTime = hit ? hit.time : hoverTime
  const activeLeft = hit ? hit.left : balance

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-xs font-medium uppercase tracking-wide text-foreground/75">
            {windowHeading}
          </h3>
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <span className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">
              {Math.floor(latest.left)}%
              <span className="ml-1 text-sm font-normal text-foreground/75">left</span>
            </span>
            {stale ? (
              <span className="text-xs text-foreground/80">Awaiting new reading</span>
            ) : !forecast.length && latest.left > 0 ? (
              <span className="text-xs text-foreground/80">Waiting for a change in quota</span>
            ) : empty && !limitSoon && latest.left > 0 ? (
              <span className="text-xs text-foreground/85 tabular-nums">
                At current pace, {windowLabel} around {when(empty.time)} ({formatUntil(emptyMs!)})
              </span>
            ) : !empty && latest.left > 0 ? (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-success-foreground">
                <CheckCircle2 className="size-3.5 shrink-0" />
                At current pace, quota lasts until {resetLabel}
              </span>
            ) : null}
          </div>
        </div>

        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          aria-label="Quota chart zoom"
          value={String(zoom)}
          onValueChange={val => {
            if (val) {
              setZoom(Number(val))
              setHover(undefined)
            }
          }}
        >
          {[1, 6, 24, 0].map(hours => (
            <ToggleGroupItem key={hours} value={String(hours)} className="h-7 px-2.5 text-xs tabular-nums">
              {hours ? `${hours}h` : "Full"}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>

      {!stale && latest.left === 0 ? (
        <div
          role="status"
          className="flex items-center gap-2.5 rounded-xl border border-destructive/35 bg-destructive/12 px-3.5 py-2.5 text-sm font-medium text-destructive"
        >
          <AlertTriangle className="size-4 shrink-0" />
          <span>
            {bucket.window === "weekly" ? "Weekly limit reached" : `${windowLabel} reached`} — waiting for the next
            reset.
          </span>
        </div>
      ) : !stale && empty && limitSoon ? (
        <div
          role="status"
          className="flex items-center gap-2.5 rounded-xl border border-warning/50 bg-warning/15 px-3.5 py-2.5 text-sm font-medium text-warning-foreground dark:bg-warning/20"
        >
          <AlertTriangle className="size-4 shrink-0" />
          <span>
            At current pace, you&apos;ll hit the {windowLabel} in{" "}
            <strong className="font-semibold tabular-nums">{formatUntil(emptyMs!)}</strong>{" "}
            <span className="font-normal opacity-90">({when(empty.time)})</span>.
          </span>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <div className="flex items-stretch gap-2">
          <div className="relative w-9 shrink-0 py-3 select-none" aria-hidden="true">
            <div className="relative size-full">
              {[100, 50, 0].map(v => (
                <span
                  key={v}
                  className="absolute right-0 -translate-y-1/2 text-[11px] font-medium tabular-nums text-foreground/75"
                  style={{ top: `${100 - v}%` }}
                >
                  {v}%
                </span>
              ))}
            </div>
          </div>

          <div
            className="relative h-40 min-w-0 flex-1 cursor-crosshair overflow-hidden rounded-2xl border bg-muted/25 py-3 touch-none select-none"
            role="img"
            aria-label={`${bucket.window} quota history, ${Math.round(last[1] * 100)}% left`}
            onPointerDown={updateHover}
            onPointerMove={updateHover}
            onPointerLeave={() => setHover(undefined)}
            onPointerCancel={() => setHover(undefined)}
          >
            <div className="relative size-full">
              {[100, 50, 0].map(v => (
                <div
                  key={v}
                  className="pointer-events-none absolute inset-x-0 border-t border-dashed border-border/75"
                  style={{ top: `${100 - v}%` }}
                />
              ))}

              <svg className="absolute inset-0 size-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none">
                {pace.length > 0 && (
                  <path
                    d={path(pace)}
                    fill="none"
                    stroke="var(--pace-line)"
                    strokeOpacity={0.9}
                    strokeWidth={1.75}
                    strokeDasharray="3 3"
                    vectorEffect="non-scaling-stroke"
                  >
                    <title>Even pace</title>
                  </path>
                )}
                <path
                  d={path(observed)}
                  fill="none"
                  stroke={seriesColor}
                  strokeWidth={2.25}
                  vectorEffect="non-scaling-stroke"
                >
                  <title>Used</title>
                </path>
                {forecast.length > 0 && (
                  <path
                    d={path(forecast)}
                    fill="none"
                    stroke={seriesColor}
                    strokeOpacity={0.82}
                    strokeWidth={2}
                    strokeDasharray="5 4"
                    vectorEffect="non-scaling-stroke"
                  >
                    <title>Projected</title>
                  </path>
                )}
              </svg>

              <div
                className="pointer-events-none absolute inset-y-0 border-l border-dashed border-foreground/45"
                style={{ left: `${x(last[0])}%` }}
              >
                {forecast.length > 0 && (
                  <span className="absolute top-1 left-1.5 rounded bg-background/90 px-1 text-[10px] font-medium text-foreground/80">
                    Latest
                  </span>
                )}
              </div>

              <div
                className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background shadow-xs"
                title={when(last[0])}
                style={{
                  left: `${x(last[0])}%`,
                  top: `${100 - latest.left}%`,
                  backgroundColor: seriesColor,
                }}
              />

              {activeTime !== undefined && (
                <div
                  className="pointer-events-none absolute inset-y-0 border-l border-foreground/40"
                  style={{ left: `${x(activeTime)}%` }}
                />
              )}

              {activeTime !== undefined && activeLeft !== undefined && (
                <div
                  className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background ring-2 ring-foreground/25"
                  style={{
                    left: `${x(activeTime)}%`,
                    top: `${100 - activeLeft}%`,
                    backgroundColor: hit?.label === "Even pace" ? "var(--pace-line)" : seriesColor,
                  }}
                />
              )}

              {hit ? (
                <div
                  className="pointer-events-none absolute rounded-xl border bg-popover/95 px-2.5 py-1.5 text-xs text-popover-foreground shadow-md backdrop-blur-sm"
                  style={{
                    left: `${Math.min(96, Math.max(4, x(hit.time)))}%`,
                    transform: x(hit.time) > 55 ? "translateX(-100%)" : undefined,
                    top: hit.left > 50 ? "auto" : 6,
                    bottom: hit.left > 50 ? 6 : "auto",
                  }}
                >
                  <div className="font-medium tabular-nums">
                    {hit.label} · {hit.left.toFixed(1)}% left
                  </div>
                  <div className="text-[11px] text-muted-foreground">{when(hit.time)}</div>
                </div>
              ) : (
                hoverTime !== undefined &&
                (balance !== undefined || paceVal !== undefined) && (
                  <div
                    className="pointer-events-none absolute top-1.5 rounded-xl border bg-popover/95 px-2.5 py-1.5 text-xs text-popover-foreground shadow-md backdrop-blur-sm"
                    style={{
                      left: `${Math.min(96, Math.max(4, x(hoverTime)))}%`,
                      transform: x(hoverTime) > 55 ? "translateX(-100%)" : undefined,
                    }}
                  >
                    <div className="text-[11px] text-muted-foreground">{when(hoverTime)}</div>
                    {balance !== undefined && (
                      <div className="font-medium tabular-nums">
                        {hoverPoints === forecast ? "Projected" : "Used"} · {balance.toFixed(1)}% left
                      </div>
                    )}
                    {paceVal !== undefined && (
                      <div className="tabular-nums text-muted-foreground">Even pace · {paceVal.toFixed(1)}% left</div>
                    )}
                  </div>
                )
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between pl-11 pr-0.5 text-xs tabular-nums text-foreground/75">
          {[0, 1, 2, 3].map(step => (
            <span key={step}>{(span >= 24 * hour ? when : time)(start + (span * step) / 3)}</span>
          ))}
        </div>
      </div>
    </div>
  )
}
