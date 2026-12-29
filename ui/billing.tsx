import { useEffect, useState } from "react"
import {
  ChevronDownIcon,
  ChevronsUpDownIcon,
  RefreshCwIcon,
  SparklesIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { cn } from "@/lib/utils"

type Tokens = {
  input: number
  cached: number
  write: number
  output: number
  requests: number
}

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

type BusyAction = "auto-all" | "fetch" | "save" | "remove" | "use-auto" | null

const ALL_MODELS = "__all__"

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
})
const money = (value: number) => usd.format(value)

function cost(t: Tokens, p: Price) {
  return (
    (t.input * p.input +
      t.output * p.output +
      t.cached * (p.cached ?? p.input) +
      t.write * (p.write ?? p.input)) /
    1e6
  )
}

export function remaining(b: Billing): number | undefined {
  if (b.balance == null) return undefined
  return (
    b.balance -
    Object.entries(b.period).reduce(
      (sum, [id, t]) =>
        sum + (Object.hasOwn(b.prices, id) ? cost(t, b.prices[id]) : 0),
      0
    )
  )
}

export function balanceText(b: Billing): string {
  const value = remaining(b)
  return value == null
    ? ""
    : money(value) +
        " left" +
        (Object.keys(b.period).some((id) => !Object.hasOwn(b.prices, id))
          ? " · Missing prices"
          : "")
}

const rates = ["input", "output", "cached", "write"] as const
const labels = ["Input", "Output", "Cache read", "Cache write"]
function fields(p?: Price) {
  return rates.map((k) => (p?.[k] == null ? "" : String(p[k])))
}

async function resolveModelPrice(
  model: string,
  provider: string
): Promise<Price | null> {
  const params = new URLSearchParams({ model, provider })
  const res = await fetch("/api/prices/resolve?" + params.toString(), {
    headers: { "x-viberouter": "dashboard" },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw Error("Could not resolve model price.")
  const data = (await res.json()) as { price: Price | null }
  return data.price ?? null
}

function priceHint(p?: Price) {
  if (!p) return ""
  if (p.auto && p.matched_id) return "Auto · " + p.matched_id
  if (p.auto) return "Auto-matched"
  return "Manual"
}

function ModelPicker({
  id,
  value,
  options,
  prices,
  disabled,
  onSelect,
}: {
  id: string
  value: string
  options: string[]
  prices: Record<string, Price>
  disabled: boolean
  onSelect: (model: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")

  const trimmed = query.trim()
  const needle = trimmed.toLowerCase()
  const filtered = needle
    ? options.filter((opt) => opt.toLowerCase().includes(needle))
    : options
  const exactMatch =
    needle !== "" && options.some((opt) => opt.toLowerCase() === needle)
  const showCustom = trimmed !== "" && !exactMatch

  function handleOpenChange(next: boolean) {
    setOpen(next)
    if (!next) setQuery("")
  }

  function pick(choice: string) {
    onSelect(choice)
    setQuery("")
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-label="Model ID"
          aria-expanded={open}
          disabled={disabled}
          className="w-full min-w-0 flex-1 justify-between font-normal sm:max-w-md"
        >
          <span
            className={cn(
              "truncate text-left",
              value ? "font-mono text-xs" : "text-muted-foreground"
            )}
          >
            {value || "Select or search a model…"}
          </span>
          <ChevronsUpDownIcon
            data-icon="inline-end"
            className="text-muted-foreground"
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) min-w-72 p-0"
      >
        <Command shouldFilter={false}>
          <CommandInput
            placeholder="Search or enter a model ID…"
            value={query}
            onValueChange={setQuery}
          />
          <CommandList>
            {filtered.length === 0 && !showCustom ? (
              <CommandEmpty className="py-5 text-xs text-muted-foreground">
                Type a model ID to price it
              </CommandEmpty>
            ) : (
              <CommandGroup heading={filtered.length > 0 ? "Models" : "Custom"}>
                {filtered.map((opt) => {
                  const p = prices[opt]
                  const isSelected = opt === value
                  return (
                    <CommandItem
                      key={opt}
                      value={opt}
                      data-checked={isSelected}
                      onSelect={() => pick(opt)}
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-xs">
                        {opt}
                      </span>
                      {p && (
                        <Badge
                          variant={p.auto ? "secondary" : "outline"}
                          title={priceHint(p)}
                        >
                          {p.auto ? "Auto" : "Manual"}
                        </Badge>
                      )}
                    </CommandItem>
                  )
                })}
                {showCustom && (
                  <CommandItem
                    key={"__custom__" + trimmed}
                    value={"__custom__" + trimmed}
                    onSelect={() => pick(trimmed)}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      Use &ldquo;{trimmed}&rdquo;
                    </span>
                  </CommandItem>
                )}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

export function ApiUsage({
  billing: b,
  catalog,
  id,
  provider,
  save,
  autoResolve,
}: {
  billing: Billing
  catalog: string[]
  id: string
  provider: string
  save: (model: string, price: Price | null) => Promise<void>
  autoResolve: () => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const ids = [
    ...new Set([
      ...Object.keys(b.totals),
      ...Object.keys(b.prices),
      ...(open ? catalog : []),
    ]),
  ]
  const [model, setModel] = useState(ids[0] ?? catalog[0] ?? "")
  const [values, setValues] = useState(fields(b.prices[model]))
  const [notice, setNotice] = useState("")
  const [busyAction, setBusyAction] = useState<BusyAction>(null)
  const [filter, setFilter] = useState("")
  const [hoveredDay, setHoveredDay] = useState<number | null>(null)

  const busy = busyAction !== null
  const today = Math.floor(Date.now() / 86400000)
  const days = Array.from({ length: 30 }, (_, i) => {
    const day = today - 29 + i
    const entries = Object.entries(b.days[day] ?? {}).filter(
      ([key]) => !filter || key === filter
    )
    const tokens = entries.reduce(
      (sum, [, t]) => sum + t.input + t.cached + t.write + t.output,
      0
    )
    return {
      date: new Date(day * 86400000).toISOString().slice(0, 10),
      tokens,
    }
  })
  const max = Math.max(...days.map((d) => d.tokens))

  useEffect(() => {
    if (!open || !model) return
    const saved = b.prices[model]
    if (saved) {
      setValues(fields(saved))
      setNotice(
        saved.auto
          ? `Auto-matched from ${saved.matched_id ?? "OpenRouter"}. Edit and save to override.`
          : "Custom rate saved."
      )
      return
    }
    let cancelled = false
    setValues(fields())
    setNotice("")
    const timer = setTimeout(() => {
      resolveModelPrice(model, provider)
        .then((resolved) => {
          if (cancelled || !resolved) return
          setValues(fields(resolved))
          setNotice(
            `Auto-matched from ${resolved.matched_id ?? "OpenRouter"}. Save to confirm or edit to override.`
          )
        })
        .catch(() => {})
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
    setNotice(
      saved
        ? saved.auto
          ? `Auto-matched from ${saved.matched_id ?? "OpenRouter"}.`
          : "Custom rate saved."
        : ""
    )
  }

  async function change(action: "fetch" | "save" | "remove" | "auto-all") {
    setBusyAction(action)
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
          setNotice(
            `Auto-matched from ${resolved.matched_id ?? "OpenRouter"}. Edit to override or save.`
          )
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
      setNotice(
        error instanceof Error ? error.message : "Could not update prices."
      )
    } finally {
      setBusyAction(null)
    }
  }

  async function revertToAuto() {
    setBusyAction("use-auto")
    setNotice("")
    try {
      await save(model, null)
      await autoResolve()
      setNotice("Reverted to automatic pricing.")
    } catch (error) {
      setNotice(
        error instanceof Error ? error.message : "Could not reset price."
      )
    } finally {
      setBusyAction(null)
    }
  }

  const savedPrice = b.prices[model]
  const totalModels = Object.keys(b.totals)
  const missingCount = totalModels.filter(
    (k) => !Object.hasOwn(b.prices, k)
  ).length

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col gap-3">
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="-mx-2 h-auto w-[calc(100%+1rem)] justify-between px-2 py-1.5 text-left"
        >
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">
              Usage and pricing
            </span>
            {b.balance != null && (
              <Badge variant="secondary" className="tabular-nums">
                {balanceText(b)}
              </Badge>
            )}
          </span>
          <ChevronDownIcon
            data-icon="inline-end"
            className={cn(
              "text-muted-foreground transition-transform duration-200",
              open && "rotate-180"
            )}
          />
        </Button>
      </CollapsibleTrigger>

      <CollapsibleContent className="flex flex-col gap-5 pt-1">
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-medium text-foreground">
              Daily tokens · 30 days UTC
            </h4>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => change("auto-all")}
              >
                {busyAction === "auto-all" ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    Working…
                  </>
                ) : (
                  <>
                    <RefreshCwIcon data-icon="inline-start" />
                    {missingCount > 0
                      ? `Auto-resolve prices (${missingCount})`
                      : "Refresh auto prices"}
                  </>
                )}
              </Button>
              <Select
                value={filter === "" ? ALL_MODELS : filter}
                onValueChange={(next) =>
                  setFilter(next === ALL_MODELS ? "" : next)
                }
              >
                <SelectTrigger
                  size="sm"
                  aria-label="Chart model"
                  className="max-w-56"
                >
                  <SelectValue placeholder="All models" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value={ALL_MODELS}>All models</SelectItem>
                    {totalModels.map((key) => (
                      <SelectItem key={key} value={key}>
                        <span className="truncate font-mono text-xs">
                          {key}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>

          {max > 0 ? (
            <div className="flex flex-col gap-2">
              <div
                className="relative rounded-2xl border bg-muted/25 p-3 touch-none select-none"
                onPointerLeave={() => setHoveredDay(null)}
                onPointerCancel={() => setHoveredDay(null)}
              >
                <div className="flex h-24 items-end gap-1">
                  {days.map((d, idx) => {
                    const active = hoveredDay === idx
                    return (
                      <div
                        key={d.date}
                        className="flex h-full min-w-0 flex-1 cursor-crosshair items-end"
                        onPointerEnter={() => setHoveredDay(idx)}
                        onPointerDown={() => setHoveredDay(idx)}
                      >
                        <span
                          className={cn(
                            "block w-full rounded-t-sm transition-colors",
                            d.tokens > 0
                              ? active
                                ? "bg-primary ring-1 ring-foreground/30"
                                : "bg-primary/75 hover:bg-primary"
                              : active
                                ? "bg-foreground/40"
                                : "bg-border/60"
                          )}
                          style={{
                            height: d.tokens
                              ? Math.max(4, (100 * d.tokens) / max) + "%"
                              : "2px",
                          }}
                        />
                      </div>
                    )
                  })}
                </div>
                {hoveredDay !== null && days[hoveredDay] && (
                  <div
                    className="pointer-events-none absolute top-2 rounded-xl border bg-popover/95 px-2.5 py-1.5 text-xs text-popover-foreground shadow-md backdrop-blur-sm"
                    style={{
                      left: `${Math.min(96, Math.max(4, ((hoveredDay + 0.5) / days.length) * 100))}%`,
                      transform:
                        hoveredDay > days.length / 2
                          ? "translateX(-100%)"
                          : undefined,
                    }}
                  >
                    <div className="font-medium tabular-nums">
                      {days[hoveredDay].tokens.toLocaleString()} tokens
                    </div>
                    <div className="text-[11px] text-muted-foreground tabular-nums">
                      {days[hoveredDay].date} ·{" "}
                      {Math.round((days[hoveredDay].tokens / max) * 100)}% of peak
                    </div>
                  </div>
                )}
              </div>
              <div className="flex items-center justify-between gap-2 text-xs text-foreground/80 tabular-nums">
                <span>{days[0].date}</span>
                <span>Peak {max.toLocaleString()}</span>
                <span>Today</span>
              </div>
            </div>
          ) : (
            <p className="rounded-2xl border bg-muted/25 px-3 py-6 text-center text-sm text-muted-foreground">
              No token counts reported in the past 30 days.
            </p>
          )}
        </section>

        {totalModels.length > 0 && (
          <>
            <Separator />
            <section className="flex flex-col gap-2">
              <div className="overflow-hidden rounded-2xl border bg-background">
                <Table>
                  <TableCaption className="mt-0 border-t px-3 py-2 text-left text-xs">
                    All usage at current rates
                  </TableCaption>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Model</TableHead>
                      <TableHead className="text-right">Requests</TableHead>
                      <TableHead className="text-right">Input</TableHead>
                      <TableHead className="text-right">Cache read</TableHead>
                      <TableHead className="text-right">Cache write</TableHead>
                      <TableHead className="text-right">Output</TableHead>
                      <TableHead>Rate</TableHead>
                      <TableHead className="text-right">Estimate</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {Object.entries(b.totals).map(([key, t]) => {
                      const p = b.prices[key]
                      return (
                        <TableRow
                          key={key}
                          data-state={key === model ? "selected" : undefined}
                        >
                          <TableCell>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              className="h-auto px-1.5 py-0.5 font-mono text-xs font-medium"
                              onClick={() => select(key)}
                            >
                              {key}
                            </Button>
                          </TableCell>
                          {[t.requests, t.input, t.cached, t.write, t.output].map(
                            (v, i) => (
                              <TableCell
                                key={i}
                                className="text-right tabular-nums"
                              >
                                {v.toLocaleString()}
                              </TableCell>
                            )
                          )}
                          <TableCell title={priceHint(p)}>
                            {p ? (
                              <Badge variant={p.auto ? "secondary" : "outline"}>
                                {p.auto ? "Auto" : "Manual"}
                              </Badge>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {p ? (
                              money(cost(t, p))
                            ) : (
                              <span className="text-muted-foreground">
                                Unpriced
                              </span>
                            )}
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            </section>
          </>
        )}

        <Separator />

        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            void change("save")
          }}
        >
          <div className="flex flex-col gap-2">
            <h4 className="text-sm font-medium text-foreground">
              USD per million tokens
            </h4>
            <div className="flex flex-wrap items-center gap-2">
              <ModelPicker
                id={"model-picker-" + id}
                value={model}
                options={ids}
                prices={b.prices}
                disabled={busy}
                onSelect={select}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || !model}
                onClick={() => change("fetch")}
              >
                {busyAction === "fetch" ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    Working…
                  </>
                ) : (
                  <>
                    <SparklesIcon data-icon="inline-start" />
                    Resolve rate
                  </>
                )}
              </Button>
            </div>
          </div>

          <FieldGroup className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {rates.map((key, i) => {
              const fieldId = `rate-${id}-${key}`
              return (
                <Field key={key} className="gap-1.5">
                  <FieldLabel htmlFor={fieldId}>{labels[i]}</FieldLabel>
                  <Input
                    id={fieldId}
                    type="number"
                    step="any"
                    min="0"
                    max="1e12"
                    required={i < 2}
                    disabled={busy}
                    placeholder={i >= 2 ? "Input rate" : "USD"}
                    className="tabular-nums"
                    value={values[i]}
                    onChange={(e) =>
                      setValues(
                        values.map((v, j) => (i === j ? e.target.value : v))
                      )
                    }
                  />
                </Field>
              )
            })}
          </FieldGroup>

          <FieldDescription>
            Prices are resolved automatically from OpenRouter for used models.
            Save a custom rate to override it; manual rates are never
            overwritten.
          </FieldDescription>

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={busy || !model}>
              {busyAction === "save" ? (
                <>
                  <Spinner data-icon="inline-start" />
                  Working…
                </>
              ) : (
                "Save custom price"
              )}
            </Button>
            {savedPrice && !savedPrice.auto && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void revertToAuto()}
              >
                {busyAction === "use-auto" ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    Working…
                  </>
                ) : (
                  "Use auto price"
                )}
              </Button>
            )}
            {savedPrice && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => change("remove")}
              >
                {busyAction === "remove" ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    Working…
                  </>
                ) : (
                  "Remove price"
                )}
              </Button>
            )}
            <span
              role="status"
              className="text-xs text-muted-foreground sm:ml-auto"
            >
              {busy ? "Working…" : notice}
            </span>
          </div>
        </form>
      </CollapsibleContent>
    </Collapsible>
  )
}
