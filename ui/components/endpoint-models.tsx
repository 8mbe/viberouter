import React, { useEffect, useRef, useState } from "react"
import { AlertCircle, ChevronRight, RefreshCw, Search, X } from "lucide-react"
import { cn } from "@/lib/utils"
import {
  endpointSlug,
  formatError,
  formatProbeBody,
  formatProbeDiagnostics,
  modelCache,
  modelKey,
  parseJson,
  readErrorBody,
  type Model,
  type ModelTestSettings,
  type ProbeResult,
} from "@/lib/types"
import { CopyButton } from "@/components/brand-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"

export function EndpointModels({
  id,
  label,
  disabledModels,
  modelTestSettings,
  saveAvailability,
}: {
  id: string
  label: string
  disabledModels: string[]
  modelTestSettings: ModelTestSettings
  saveAvailability: (model: string, disabled: boolean) => Promise<void>
}) {
  const slug = endpointSlug(label, id)
  const cached = modelCache.get(id)
  const [result, setResult] = useState<{ models: Model[]; truncated: boolean } | undefined>(cached)
  const [loading, setLoading] = useState(!cached)
  const [elapsed, setElapsed] = useState(0)
  const [failure, setFailure] = useState("")
  const [attempt, retry] = useState(0)
  const [query, setQuery] = useState("")

  const [testingAll, setTestingAll] = useState(false)
  const [testingModels, setTestingModels] = useState<Set<string>>(() => new Set())
  const [stopped, setStopped] = useState(false)
  const [savingModel, setSavingModel] = useState<string>()
  const [availabilityError, setAvailabilityError] = useState("")
  const [checks, setChecks] = useState(new Map<string, ProbeResult>())
  const [expandedErrors, setExpandedErrors] = useState<Set<string>>(() => new Set())
  const allRun = useRef<AbortController | null>(null)
  const modelRuns = useRef(new Map<string, AbortController>())

  useEffect(
    () => () => {
      allRun.current?.abort()
      allRun.current = null
      for (const controller of modelRuns.current.values()) controller.abort()
      modelRuns.current.clear()
    },
    [id],
  )

  async function changeAvailability(model: string, disabled: boolean) {
    setSavingModel(modelKey(model))
    setAvailabilityError("")
    try {
      await saveAvailability(model, disabled)
    } catch (error) {
      setAvailabilityError(formatError(error, "save model availability"))
    } finally {
      setSavingModel(undefined)
    }
  }

  function stopModel(modelId: string) {
    const controller = modelRuns.current.get(modelId)
    if (!controller) return
    controller.abort()
    modelRuns.current.delete(modelId)
    setTestingModels((previous) => {
      if (!previous.has(modelId)) return previous
      const next = new Set(previous)
      next.delete(modelId)
      return next
    })
    setStopped(true)
  }

  function stopTesting() {
    let aborted = false
    if (allRun.current) {
      allRun.current.abort()
      allRun.current = null
      setTestingAll(false)
      aborted = true
    }
    if (modelRuns.current.size > 0) {
      for (const controller of modelRuns.current.values()) controller.abort()
      modelRuns.current.clear()
      setTestingModels(new Set())
      aborted = true
    }
    if (aborted) setStopped(true)
  }

  async function probeModel(modelId: string, signal: AbortSignal): Promise<ProbeResult> {
    try {
      const response = await fetch("/api/models/" + encodeURIComponent(id) + "/test", {
        method: "POST",
        headers: { "X-VibeRouter": "dashboard", "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelId }),
        signal,
      })
      if (!response.ok) {
        const text = await response.text().catch(() => "")
        const trimmed = text.trim()
        if (trimmed.startsWith("{")) {
          try {
            const json = JSON.parse(trimmed)
            if (typeof json?.error === "string" && json.error.trim()) {
              return {
                error: json.error.trim(),
                status: typeof json.status === "number" ? json.status : undefined,
                url: typeof json.url === "string" ? json.url : undefined,
                ms: typeof json.ms === "number" ? json.ms : undefined,
                contentType: typeof json.content_type === "string" ? json.content_type : undefined,
                detail: typeof json.detail === "string" ? json.detail : undefined,
                body: typeof json.body === "string" ? json.body : undefined,
                truncated: json.truncated === true,
              }
            }
          } catch {
            // Fall through to plain text handling.
          }
        }
        return { error: trimmed || `Request failed (HTTP ${response.status}).` }
      }
      const data = await parseJson(response)
      if (typeof data?.ms !== "number") throw Error("Invalid test response")
      return data.ms
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Request failed" }
    }
  }

  function toggleError(modelId: string) {
    setExpandedErrors((previous) => {
      const next = new Set(previous)
      if (next.has(modelId)) next.delete(modelId)
      else next.add(modelId)
      return next
    })
  }

  async function testModel(model: Model) {
    if (!result || testingAll || modelRuns.current.has(model.id)) return
    const controller = new AbortController()
    modelRuns.current.set(model.id, controller)
    setTestingModels((previous) => new Set(previous).add(model.id))
    setStopped(false)
    setChecks((previous) => {
      const next = new Map(previous)
      next.delete(model.id)
      return next
    })
    setExpandedErrors((previous) => {
      if (!previous.has(model.id)) return previous
      const next = new Set(previous)
      next.delete(model.id)
      return next
    })
    try {
      const outcome = await probeModel(model.id, controller.signal)
      if (!controller.signal.aborted) setChecks((previous) => new Map(previous).set(model.id, outcome))
    } finally {
      if (modelRuns.current.get(model.id) === controller) {
        modelRuns.current.delete(model.id)
        setTestingModels((previous) => {
          if (!previous.has(model.id)) return previous
          const next = new Set(previous)
          next.delete(model.id)
          return next
        })
      }
    }
  }

  async function testAllModels() {
    if (!result || allRun.current || modelRuns.current.size > 0) return
    const controller = new AbortController()
    allRun.current = controller
    setTestingAll(true)
    setStopped(false)
    setChecks(new Map())
    setExpandedErrors(new Set())
    const queue = [...result.models]
    async function worker() {
      while (!controller.signal.aborted) {
        const model = queue.shift()
        if (!model) return
        const outcome = await probeModel(model.id, controller.signal)
        if (!controller.signal.aborted) setChecks((previous) => new Map(previous).set(model.id, outcome))
      }
    }
    const concurrency = Math.max(1, Math.min(16, modelTestSettings.concurrency))
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
    if (allRun.current === controller) {
      allRun.current = null
      setTestingAll(false)
    }
  }

  const anyTesting = testingAll || testingModels.size > 0
  const passed = [...checks.values()].filter((value) => typeof value === "number").length

  useEffect(() => {
    if (attempt === 0 && modelCache.has(id)) {
      setResult(modelCache.get(id))
      setLoading(false)
      setFailure("")
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setFailure("")
    setElapsed(0)
    const start = Date.now()
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000)

    void (async () => {
      try {
        const response = await fetch("/api/models/" + encodeURIComponent(id), {
          headers: { "X-VibeRouter": "dashboard" },
          cache: "no-store",
          signal: controller.signal,
        })
        if (!response.ok) throw Error(await readErrorBody(response, "load models"))
        const data = await parseJson(response)
        if (!data || !Array.isArray(data.models)) {
          throw Error("The endpoint returned an unexpected models payload.")
        }
        if (!controller.signal.aborted) {
          modelCache.set(id, data)
          setResult(data)
        }
      } catch (error) {
        if (!controller.signal.aborted) setFailure(formatError(error, "load models from endpoint"))
      } finally {
        window.clearInterval(timer)
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => {
      window.clearInterval(timer)
      controller.abort()
    }
  }, [id, attempt])

  const trimmedQuery = query.trim().toLowerCase()
  const found =
    result?.models.filter((model) =>
      [model.id, model.display_name, model.owned_by].some((value) =>
        value?.toLowerCase().includes(trimmedQuery),
      ),
    ) || []

  const showGlobalStop =
    testingAll || [...testingModels].some((modelId) => !found.some((model) => model.id === modelId))

  return (
    <div className="flex flex-col gap-3 rounded-2xl border bg-muted/25 p-4" aria-label="Available models">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto flex items-center gap-2">
          <h3 className="text-sm font-medium text-foreground">
            {result ? `Models (${result.models.length})` : "Models"}
          </h3>
          {modelTestSettings.useCli && (
            <Badge
              variant="secondary"
              title="Testing uses real CLI processes (codex / claude) with custom endpoint config"
              className="tabular-nums"
            >
              CLI mode · {modelTestSettings.concurrency}x
            </Badge>
          )}
        </div>
        {result && result.models.length > 0 && (
          <>
            {(stopped || checks.size > 0) && (
              <span role="status" className="text-xs text-muted-foreground tabular-nums">
                {stopped && "Testing stopped. "}
                {checks.size > 0 && `${passed} passed, ${checks.size - passed} failed`}
              </span>
            )}
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={loading || anyTesting}
              title="Send a short request to every listed model. Provider charges may apply."
              onClick={testAllModels}
            >
              {testingAll ? (
                <>
                  <Spinner data-icon="inline-start" />
                  Testing {checks.size}/{result.models.length}
                </>
              ) : (
                "Test all"
              )}
            </Button>
            {showGlobalStop && (
              <Button type="button" variant="outline" size="xs" onClick={stopTesting}>
                Stop
              </Button>
            )}
          </>
        )}
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={loading || anyTesting}
          aria-busy={loading || undefined}
          title={loading ? "Fetching models from endpoint" : "Refresh model list"}
          onClick={() => {
            setChecks(new Map())
            setExpandedErrors(new Set())
            setStopped(false)
            retry(attempt + 1)
          }}
        >
          {loading ? (
            <>
              <Spinner data-icon="inline-start" />
              Refreshing…
            </>
          ) : (
            <>
              <RefreshCw data-icon="inline-start" />
              Refresh
            </>
          )}
        </Button>
      </div>

      {availabilityError && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{availabilityError}</AlertDescription>
        </Alert>
      )}
      {failure && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{failure}</AlertDescription>
        </Alert>
      )}

      {loading && !result ? (
        <div role="status" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Spinner />
          <span>{elapsed >= 5 ? "Still fetching models from endpoint…" : "Loading models…"}</span>
        </div>
      ) : result ? (
        <>
          {result.truncated && (
            <p role="status" className="text-xs text-muted-foreground">
              Showing the first 10 pages returned by the endpoint.
            </p>
          )}
          {result.models.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <InputGroup className="min-w-48 flex-1">
                <InputGroupAddon align="inline-start">
                  <Search />
                </InputGroupAddon>
                <InputGroupInput
                  aria-label="Filter models"
                  placeholder="Filter models"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      size="icon-xs"
                      aria-label="Clear filter"
                      title="Clear filter"
                      onClick={() => setQuery("")}
                    >
                      <X />
                    </InputGroupButton>
                  </InputGroupAddon>
                )}
              </InputGroup>
              <Badge variant="secondary" className="tabular-nums">
                Showing {found.length} of {result.models.length}
              </Badge>
            </div>
          )}

          {found.length > 0 ? (
            <div className="overflow-hidden rounded-xl border bg-card">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Model</TableHead>
                    <TableHead className="hidden sm:table-cell">Details</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {found.map((model) => {
                    const key = modelKey(model.id)
                    const disabled = disabledModels.includes(key)
                    const check = checks.get(model.id)
                    const testingThis = testingModels.has(model.id)
                    const pending = testingThis || (testingAll && check === undefined)
                    const failureInfo = check !== undefined && typeof check !== "number" ? check : undefined
                    const isExpanded = failureInfo !== undefined && expandedErrors.has(model.id)
                    const meta = model.display_name || model.owned_by
                    return (
                      <React.Fragment key={model.id}>
                        <TableRow className={cn(disabled && "opacity-65")}>
                          <TableCell className="max-w-[20rem] whitespace-normal">
                            <div className="flex flex-wrap items-center gap-2">
                              <code className="break-all font-mono text-xs text-foreground">{model.id}</code>
                              {disabled && <Badge variant="outline">Disabled</Badge>}
                              {typeof check === "number" ? (
                                <Badge variant="success" className="tabular-nums">
                                  Pong · {check} ms
                                </Badge>
                              ) : failureInfo !== undefined ? (
                                <Button
                                  type="button"
                                  variant="destructive"
                                  size="xs"
                                  className="h-5 rounded-2xl px-2 text-xs"
                                  aria-expanded={isExpanded}
                                  onClick={() => toggleError(model.id)}
                                  title={isExpanded ? "Hide error details" : "Click to view request error details"}
                                >
                                  <ChevronRight
                                    data-icon="inline-start"
                                    className={cn("transition-transform", isExpanded && "rotate-90")}
                                  />
                                  <span className="max-w-52 truncate">Failed · {failureInfo.error}</span>
                                </Button>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell className="hidden max-w-44 truncate text-xs text-muted-foreground sm:table-cell">
                            {meta || "—"}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center justify-end gap-1.5">
                              <CopyButton text={slug ? `${slug}/${model.id}` : model.id} label="Copy ID" />
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                aria-label={`${disabled ? "Enable" : "Disable"} ${model.id} for routing`}
                                disabled={savingModel !== undefined}
                                aria-busy={savingModel === key}
                                onClick={() => changeAvailability(model.id, !disabled)}
                              >
                                {savingModel === key ? (
                                  <>
                                    <Spinner data-icon="inline-start" />
                                    Saving
                                  </>
                                ) : disabled ? (
                                  "Enable"
                                ) : (
                                  "Disable"
                                )}
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                aria-label={`Test ${model.id}`}
                                aria-busy={pending}
                                disabled={loading || pending || testingAll}
                                onClick={() => testModel(model)}
                              >
                                {pending ? (
                                  <>
                                    <Spinner data-icon="inline-start" />
                                    Testing
                                  </>
                                ) : (
                                  "Test"
                                )}
                              </Button>
                              {testingThis && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="xs"
                                  aria-label={`Stop testing ${model.id}`}
                                  onClick={() => stopModel(model.id)}
                                >
                                  Stop
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                        {isExpanded && failureInfo && (
                          <TableRow className="bg-muted/30 hover:bg-muted/30">
                            <TableCell colSpan={3} className="whitespace-normal p-3">
                              <div
                                role="region"
                                aria-label={`Error details for ${model.id}`}
                                className="flex flex-col gap-2.5 rounded-xl border bg-background p-3"
                              >
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {failureInfo.status !== undefined && (
                                      <Badge variant="destructive" className="tabular-nums">
                                        HTTP {failureInfo.status}
                                      </Badge>
                                    )}
                                    {failureInfo.ms !== undefined && (
                                      <Badge variant="outline" className="tabular-nums">
                                        {failureInfo.ms} ms
                                      </Badge>
                                    )}
                                    {failureInfo.contentType && (
                                      <Badge variant="outline">{failureInfo.contentType}</Badge>
                                    )}
                                    {failureInfo.url && (
                                      <Badge variant="secondary" className="max-w-full font-mono font-normal">
                                        <span className="truncate">POST {failureInfo.url}</span>
                                      </Badge>
                                    )}
                                    {failureInfo.status === undefined && !failureInfo.url && (
                                      <Badge variant="destructive">{failureInfo.error}</Badge>
                                    )}
                                  </div>
                                  <CopyButton text={formatProbeDiagnostics(model.id, failureInfo)} label="Copy" />
                                </div>
                                {failureInfo.detail && (
                                  <p className="text-xs text-foreground">{failureInfo.detail}</p>
                                )}
                                {failureInfo.body && (
                                  <pre className="max-h-64 overflow-auto rounded-xl border bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                                    {formatProbeBody(failureInfo.body)}
                                  </pre>
                                )}
                                {failureInfo.truncated && (
                                  <p className="text-xs text-muted-foreground">Response body truncated at 8 KB.</p>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                        )}
                      </React.Fragment>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          ) : result.models.length > 0 ? (
            <Empty className="border bg-card py-8">
              <EmptyHeader>
                <EmptyTitle className="text-base">No models match “{query.trim()}”.</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <Button type="button" variant="outline" size="sm" onClick={() => setQuery("")}>
                  Clear filter
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <Empty className="border bg-card py-8">
              <EmptyHeader>
                <EmptyTitle className="text-base">No models returned</EmptyTitle>
                <EmptyDescription>
                  This endpoint returned no models. Verify its base URL ends with the right API path (such as{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">/v1</code>) and that
                  its API key has permission to list models.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </>
      ) : null}
    </div>
  )
}
