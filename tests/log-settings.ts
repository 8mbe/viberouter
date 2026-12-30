function check(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)
  return port
}

interface LogSettings {
  enabled: boolean
  detailLevel: "minimal" | "detailed"
  maxEntries: number
  logRequests: boolean
  logCountTokens: boolean
  logModels: boolean
  logSubscriptions: boolean
  statusFilter: "all" | "errors" | "success"
  ignoredProviders: string[]
  ignoredApis: string[]
  ignoredPaths: string[]
}

const DEFAULT_LOG_SETTINGS: LogSettings = {
  enabled: true,
  detailLevel: "detailed",
  maxEntries: 200,
  logRequests: true,
  logCountTokens: true,
  logModels: true,
  logSubscriptions: true,
  statusFilter: "all",
  ignoredProviders: [],
  ignoredApis: [],
  ignoredPaths: [],
}

function makeStub(tag: string) {
  let nextStatus = 200
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/v1/models") {
        if (nextStatus !== 200) {
          return new Response("upstream failure", { status: nextStatus })
        }
        return Response.json({ data: [{ id: `${tag}-model`, owned_by: tag }] })
      }
      if (nextStatus !== 200) {
        return new Response(JSON.stringify({ error: `${tag} error` }), {
          status: nextStatus,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.pathname === "/v1/messages/count_tokens") {
        return Response.json({ input_tokens: 42 })
      }
      return Response.json({ ok: true, stub: tag, path: url.pathname })
    },
  })
  return {
    server,
    url: server.url.origin + "/v1",
    setStatus(status: number) {
      nextStatus = status
    },
  }
}

const stubA = makeStub("openai-a")
const stubB = makeStub("openai-b")
const stubAnthropic = makeStub("anthropic")

const dir = (await Bun.$`mktemp -d`.text()).trim()
const port = freePort()
const host = `http://127.0.0.1:${port}`
const token = "log-settings-test-token"
const env = {
  ...process.env,
  CODEX_HOME: dir,
  VIBEROUTER_HOME: dir,
  VIBEROUTER_TOKEN: token,
  VIBEROUTER_PORT: String(port),
}

const dashHeaders = { "x-viberouter": "dashboard", "content-type": "application/json" }
const relayHeaders = {
  "x-viberouter-token": token,
  "x-api-key": "stub-key",
  "content-type": "application/json",
}

async function start() {
  const child = Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"], {
    env,
    stdout: "pipe",
    stderr: "inherit",
  })
  const reader = child.stdout.getReader()
  const { done } = await reader.read()
  reader.releaseLock()
  check(!done, "Server startup failed")
  return child
}

async function edit(data: object, expectedStatus = 204) {
  const res = await fetch(`${host}/api/edit`, {
    method: "POST",
    headers: dashHeaders,
    body: JSON.stringify(data),
  })
  const text = await res.text()
  check(
    res.status === expectedStatus,
    `Expected /api/edit ${JSON.stringify(data)} -> ${expectedStatus}, got ${res.status}: ${text}`,
  )
  return res
}

async function setLogSettings(patch: Partial<LogSettings>, expectedStatus = 204) {
  return edit(
    {
      action: "log-settings",
      log_settings: { ...DEFAULT_LOG_SETTINGS, ...patch },
    },
    expectedStatus,
  )
}

async function clearLogs() {
  await edit({ action: "clear-logs" })
}

async function getStateWithTag(ifNoneMatch?: string) {
  const headers: Record<string, string> = { "x-viberouter": "dashboard" }
  if (ifNoneMatch) headers["if-none-match"] = ifNoneMatch
  const res = await fetch(`${host}/api/state`, { headers })
  const tag = res.headers.get("etag") ?? ""
  if (res.status === 304) return { status: 304, tag, body: null as any }
  check(res.ok, `GET /api/state failed with ${res.status}`)
  return { status: res.status, tag, body: await res.json() }
}

const getState = async () => (await getStateWithTag()).body

async function relay(path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) {
  const method = init.method ?? "POST"
  const headers = { ...relayHeaders, ...(init.headers ?? {}) }
  return fetch(`${host}${path}`, {
    method,
    headers,
    body: method === "GET" ? undefined : (init.body ?? JSON.stringify({ model: "stub-model" })),
  })
}

async function fetchModels(id: string) {
  return fetch(`${host}/api/models/${id}`, { headers: { "x-viberouter": "dashboard" } })
}

function sameSettings(a: LogSettings, b: LogSettings, msg: string) {
  check(JSON.stringify(a) === JSON.stringify(b), `${msg}\nExpected: ${JSON.stringify(b)}\nActual:   ${JSON.stringify(a)}`)
}

let child = await start()
try {
  // 1. Default logSettings in GET /api/state
  const initial = await getState()
  sameSettings(initial.logSettings, DEFAULT_LOG_SETTINGS, "Default logSettings mismatch")

  // Add two OpenAI endpoints (apiA, apiB) and one Anthropic endpoint without saved keys
  // (avoids background refresh_catalogs adding unexpected /v1/models logs).
  await edit({ action: "add", provider: "openai", label: "OpenAI-A", url: stubA.url })
  await edit({ action: "add", provider: "openai", label: "OpenAI-B", url: stubB.url })
  await edit({ action: "add", provider: "anthropic", label: "Anthropic-A", url: stubAnthropic.url })

  const seeded = await getState()
  const apiA = seeded.connections.find((c: any) => c.label === "OpenAI-A")
  const apiB = seeded.connections.find((c: any) => c.label === "OpenAI-B")
  const apiAnthropic = seeded.connections.find((c: any) => c.label === "Anthropic-A")
  check(apiA && apiB && apiAnthropic, "Expected seeded API endpoints")

  // 2. Validation errors (400) and dashboard guard (403)
  const unauthEdit = await fetch(`${host}/api/edit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "log-settings", log_settings: DEFAULT_LOG_SETTINGS }),
  })
  check(unauthEdit.status === 403, `Expected 403 without dashboard header, got ${unauthEdit.status}`)

  await edit({ action: "log-settings" }, 400)
  await setLogSettings({ maxEntries: 9 }, 400)
  await setLogSettings({ maxEntries: 2001 }, 400)
  await setLogSettings({ ignoredProviders: ["agy"] }, 400)
  await setLogSettings({ ignoredProviders: ["unknown"] }, 400)
  await setLogSettings({ ignoredApis: ["claude"] }, 400)
  await setLogSettings({ ignoredApis: ["nonexistent-endpoint-id"] }, 400)
  await setLogSettings({ ignoredPaths: ["v1/models"] }, 400)
  await setLogSettings({ ignoredPaths: ["/v1/bad path"] }, 400)
  // State must remain unchanged after rejected edits
  sameSettings((await getState()).logSettings, DEFAULT_LOG_SETTINGS, "Rejected edits must not mutate logSettings")

  // 3. enabled: false stops new logs and keeps ETag unchanged (for non-metric routes)
  await clearLogs()
  check((await relay("/v1/messages/count_tokens")).ok, "Initial count_tokens failed")
  check((await getState()).logs.length === 1, "Expected 1 log before disabling")

  await setLogSettings({ enabled: false })
  const beforeDisabled = await getStateWithTag()
  check(beforeDisabled.body.logs.length === 1, "Disabling logging should preserve existing logs")
  check((await relay("/v1/models", { method: "GET" })).ok, "GET /v1/models failed")
  check((await fetchModels(apiA.id)).ok, "GET /api/models/:id failed")
  check((await relay("/v1/messages/count_tokens")).ok, "count_tokens while disabled failed")
  const afterDisabled = await getStateWithTag(beforeDisabled.tag)
  check(afterDisabled.status === 304, `Expected 304 ETag unchanged while disabled, got ${afterDisabled.status}`)
  check((await relay("/v1/chat/completions")).ok, "chat/completions while disabled failed")
  check((await getState()).logs.length === 1, "No new logs should be recorded while disabled")

  // 4. clear-logs clears logs and updates ETag
  const preClear = await getStateWithTag()
  check(preClear.body.logs.length === 1, "Expected 1 log before clear-logs")
  await clearLogs()
  const postClear = await getStateWithTag(preClear.tag)
  check(postClear.status === 200, `Expected ETag update after clear-logs, got ${postClear.status}`)
  check(postClear.body.logs.length === 0, "Expected logs to be empty after clear-logs")

  // 5. statusFilter: "errors" and "success"
  await setLogSettings({ statusFilter: "errors" })
  stubA.setStatus(200)
  stubAnthropic.setStatus(200)
  check((await relay("/v1/chat/completions")).ok, "200 chat failed")
  check((await fetchModels(apiA.id)).ok, "200 models failed")
  stubA.setStatus(500)
  check((await relay("/v1/chat/completions")).status === 500, "Expected 500 from stubA")
  check((await fetchModels(apiA.id)).status === 502, "Expected 502 from models fetch on stub 500")
  const errorLogs = (await getState()).logs
  check(errorLogs.length === 2, `statusFilter=errors expected 2 logs, got ${errorLogs.length}: ${JSON.stringify(errorLogs)}`)
  check(errorLogs.every((l: any) => l.status >= 400), `Expected only >=400 logs, got ${JSON.stringify(errorLogs)}`)
  check(errorLogs.some((l: any) => l.path === "/v1/chat/completions" && l.status === 500), "Missing 500 chat log")
  check(errorLogs.some((l: any) => l.path === "/v1/models" && l.status === 502), "Missing 502 models log")

  await clearLogs()
  await setLogSettings({ statusFilter: "success" })
  stubA.setStatus(500)
  check((await relay("/v1/chat/completions")).status === 500, "Expected 500 from stubA")
  check((await fetchModels(apiA.id)).status === 502, "Expected 502 from models fetch")
  stubA.setStatus(200)
  check((await relay("/v1/chat/completions")).ok, "Expected 200 from stubA")
  check((await fetchModels(apiA.id)).ok, "Expected 200 from models fetch")
  const successLogs = (await getState()).logs
  check(successLogs.length === 2, `statusFilter=success expected 2 logs, got ${successLogs.length}: ${JSON.stringify(successLogs)}`)
  check(successLogs.every((l: any) => l.status < 400), `Expected only <400 logs, got ${JSON.stringify(successLogs)}`)

  // 6. Category toggles
  await clearLogs()
  await setLogSettings({ logRequests: false })
  check((await relay("/v1/chat/completions")).ok, "chat/completions failed")
  check((await relay("/v1/messages")).ok, "messages failed")
  check((await relay("/v1/models", { method: "GET" })).ok, "models failed")
  check((await relay("/v1/messages/count_tokens")).ok, "count_tokens failed")
  const noReqLogs = (await getState()).logs
  check(noReqLogs.length === 2, `logRequests=false expected 2 logs, got ${noReqLogs.length}: ${JSON.stringify(noReqLogs)}`)
  check(noReqLogs.some((l: any) => l.path === "/v1/models"), "Expected /v1/models to be logged")
  check(noReqLogs.some((l: any) => l.path === "/v1/messages/count_tokens"), "Expected count_tokens to be logged")

  await clearLogs()
  await setLogSettings({ logCountTokens: false })
  check((await relay("/v1/messages/count_tokens")).ok, "count_tokens failed")
  check((await relay("/v1/messages")).ok, "messages failed")
  const noCountLogs = (await getState()).logs
  check(noCountLogs.length === 1 && noCountLogs[0].path === "/v1/messages", `logCountTokens=false unexpected logs: ${JSON.stringify(noCountLogs)}`)

  await clearLogs()
  await setLogSettings({ logModels: false })
  check((await relay("/v1/models", { method: "GET" })).ok, "GET /v1/models failed")
  check((await fetchModels(apiA.id)).ok, "GET /api/models/:id failed")
  check((await relay("/v1/messages")).ok, "messages failed")
  const noModelLogs = (await getState()).logs
  check(noModelLogs.length === 1 && noModelLogs[0].path === "/v1/messages", `logModels=false unexpected logs: ${JSON.stringify(noModelLogs)}`)

  // 7. ignoredProviders
  await clearLogs()
  await setLogSettings({ ignoredProviders: ["openai"] })
  check((await relay("/v1/chat/completions")).ok, "openai chat failed")
  check((await fetchModels(apiA.id)).ok, "openai models fetch failed")
  check((await relay("/v1/messages")).ok, "anthropic messages failed")
  const ignoreOpenaiLogs = (await getState()).logs
  check(ignoreOpenaiLogs.length === 1 && ignoreOpenaiLogs[0].provider === "anthropic", `ignoredProviders=['openai'] unexpected: ${JSON.stringify(ignoreOpenaiLogs)}`)

  await clearLogs()
  await setLogSettings({ ignoredProviders: ["anthropic"] })
  check((await relay("/v1/messages")).ok, "anthropic messages failed")
  check((await fetchModels(apiAnthropic.id)).ok, "anthropic models fetch failed")
  check((await relay("/v1/chat/completions")).ok, "openai chat failed")
  const ignoreAnthropicLogs = (await getState()).logs
  check(ignoreAnthropicLogs.length === 1 && ignoreAnthropicLogs[0].provider === "openai", `ignoredProviders=['anthropic'] unexpected: ${JSON.stringify(ignoreAnthropicLogs)}`)

  // 8. ignoredApis (apiA ignored, apiB still logged)
  await clearLogs()
  await setLogSettings({ ignoredApis: [apiA.id] })
  await edit({ action: "select", id: apiA.id })
  check((await relay("/v1/chat/completions")).ok, "relay via apiA failed")
  check((await fetchModels(apiA.id)).ok, "models via apiA failed")
  await edit({ action: "select", id: apiB.id })
  check((await relay("/v1/chat/completions")).ok, "relay via apiB failed")
  check((await fetchModels(apiB.id)).ok, "models via apiB failed")
  const ignoreApiLogs = (await getState()).logs
  check(ignoreApiLogs.length === 2, `ignoredApis=[apiA] expected 2 logs, got ${ignoreApiLogs.length}: ${JSON.stringify(ignoreApiLogs)}`)
  check(ignoreApiLogs.every((l: any) => l.label === "OpenAI-B"), `Expected only OpenAI-B logs, got ${JSON.stringify(ignoreApiLogs)}`)

  // 9. ignoredPaths (exact, wildcard prefix, /claude/v1/models matched by /v1/models)
  await clearLogs()
  await setLogSettings({ ignoredPaths: ["/v1/messages/count_tokens", "/v1/chat/*", "/v1/models"] })
  check((await relay("/v1/messages/count_tokens")).ok, "count_tokens failed")
  check((await relay("/v1/chat/completions")).ok, "chat/completions failed")
  check((await relay("/v1/models", { method: "GET" })).ok, "GET /v1/models failed")
  check((await relay("/claude/v1/models", { method: "GET" })).ok, "GET /claude/v1/models failed")
  check((await relay("/v1/messages")).ok, "messages failed")
  const pathLogs = (await getState()).logs
  check(pathLogs.length === 1 && pathLogs[0].path === "/v1/messages", `ignoredPaths unexpected logs: ${JSON.stringify(pathLogs)}`)

  // 10. maxEntries truncation and cap
  await clearLogs()
  await setLogSettings({ maxEntries: 50 })
  for (let i = 0; i < 15; i++) {
    check((await relay("/v1/messages/count_tokens")).ok, `count_tokens #${i} failed`)
  }
  check((await getState()).logs.length === 15, "Expected 15 logs before lowering maxEntries")
  await setLogSettings({ maxEntries: 10 })
  check((await getState()).logs.length === 10, "Expected immediate truncation to 10 logs")
  check((await relay("/v1/messages")).ok, "post-truncation /v1/messages failed")
  const cappedLogs = (await getState()).logs
  check(cappedLogs.length === 10, `Expected cap to remain 10, got ${cappedLogs.length}`)
  check(cappedLogs[0].path === "/v1/messages", "Expected newest log at front after capping")

  // 11. Cascade cleanup on endpoint delete
  await setLogSettings({ ignoredApis: [apiA.id, apiB.id] })
  check((await getState()).logSettings.ignoredApis.length === 2, "Expected both APIs in ignoredApis")
  await edit({ action: "delete", id: apiA.id })
  const afterDelete = await getState()
  check(
    JSON.stringify(afterDelete.logSettings.ignoredApis) === JSON.stringify([apiB.id]),
    `Expected deleted apiA to be removed from ignoredApis, got ${JSON.stringify(afterDelete.logSettings.ignoredApis)}`,
  )

  // 12. Persistence across server restart
  const persistedSettings: LogSettings = {
    enabled: false,
    detailLevel: "minimal",
    maxEntries: 42,
    logRequests: false,
    logCountTokens: false,
    logModels: true,
    logSubscriptions: false,
    statusFilter: "errors",
    ignoredProviders: ["openai"],
    ignoredApis: [apiB.id],
    ignoredPaths: ["/v1/chat/*", "/v1/models"],
  }
  await setLogSettings(persistedSettings)
  child.kill()
  await child.exited
  child = await start()
  const afterRestart = await getState()
  sameSettings(afterRestart.logSettings, persistedSettings, "logSettings did not persist across restart")

  console.log("Passed all log settings end-to-end checks")
} finally {
  child.kill()
  await child.exited
  stubA.server.stop(true)
  stubB.server.stop(true)
  stubAnthropic.server.stop(true)
  await Bun.$`rm -rf ${dir}`
}
