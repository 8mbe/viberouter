import { join } from "node:path"

const root = (await Bun.$`mktemp -d`.text()).trim()
const port = 18741
const host = `http://127.0.0.1:${port}`
const admin = { "x-viberouter": "dashboard", "content-type": "application/json" }
const relay = { authorization: "Bearer client-token", "content-type": "application/json" }

const seen: Array<{ path: string; model: string }> = []
let slowStatus = 200
let fastStatus = 200
let slowDelayMs = 150

const sse = (data: unknown[]) =>
  new Response(
    data.map(e => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )

const mock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path.endsWith("/models")) {
      const ids = path.startsWith("/slow/")
        ? ["only-slow", "shared-1.0"]
        : ["only-fast", "shared-1.0"]
      return Response.json({ data: ids.map(id => ({ id })) })
    }
    const body = (await req.json()) as { model: string }
    seen.push({ path, model: body.model })
    const isSlow = path.startsWith("/slow/")
    const status = isSlow ? slowStatus : fastStatus
    if (status !== 200) {
      return new Response(null, { status })
    }
    if (isSlow && slowDelayMs > 0) {
      await Bun.sleep(slowDelayMs)
    }
    const label = isSlow ? "Slow response" : "Fast response"
    if (path.endsWith("/chat/completions")) {
      return sse([
        { id: "chat-1", choices: [{ delta: { content: label }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 2, completion_tokens: 3 } },
      ])
    }
    if (path.endsWith("/responses")) {
      return sse([
        { type: "response.created", response: { id: "resp_1" } },
        { type: "response.output_text.delta", delta: label },
        { type: "response.completed", response: { usage: { input_tokens: 2, output_tokens: 3 } } },
      ])
    }
    return new Response(null, { status: 404 })
  },
})

const check = (condition: unknown, message: string): asserts condition => {
  if (!condition) throw new Error(message)
}

const spawnServer = async () => {
  const proc = Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"], {
    env: { ...process.env, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, VIBEROUTER_HOME: root, VIBEROUTER_PORT: String(port) },
    stdout: "pipe",
    stderr: "inherit",
  })
  const reader = proc.stdout.getReader()
  await reader.read()
  reader.releaseLock()
  return proc
}

const editRaw = (body: object) =>
  fetch(host + "/api/edit", {
    method: "POST",
    headers: admin,
    body: JSON.stringify(body),
  })

const edit = async (body: object) => {
  const result = await editRaw(body)
  if (!result.ok) throw new Error(`edit failed (${result.status}): ${await result.text()}`)
}

const state = async (): Promise<any> => {
  const res = await fetch(host + "/api/state", { headers: admin })
  if (!res.ok) throw new Error(`state failed (${res.status}): ${await res.text()}`)
  return res.json()
}

const chat = async (model: string) => {
  const offset = seen.length
  const res = await fetch(host + "/v1/chat/completions", {
    method: "POST",
    headers: relay,
    body: JSON.stringify({
      model,
      stream: true,
      messages: [{ role: "user", content: "Test" }],
    }),
  })
  const text = await res.text()
  return { res, text, attempts: seen.slice(offset) }
}

const pathIds = (attempts: Array<{ path: string }>) =>
  attempts.map(a => (a.path.startsWith("/slow/") ? "slow" : "fast"))

let child: ReturnType<typeof Bun.spawn> | null = null

try {
  child = await spawnServer()

  // Add Slow FIRST, Fast SECOND.
  await edit({
    action: "add",
    provider: "openai",
    label: "Slow",
    url: mock.url.origin + "/slow/v1",
    api_key: "slow-key",
  })
  await edit({
    action: "add",
    provider: "openai",
    label: "Fast",
    url: mock.url.origin + "/fast/v1",
    api_key: "fast-key",
  })
  await edit({ action: "priorities", priorities: { claude: true, codex: true } })

  for (let n = 0; n < 100; n++) {
    if ((await state()).rules.filter((r: any) => r.catalog).length === 2) break
    await Bun.sleep(50)
  }

  let s = await state()
  const slowId: string = s.connections.find((c: any) => c.label === "Slow").id
  const fastId: string = s.connections.find((c: any) => c.label === "Fast").id
  check(slowId && fastId, "Missing added API endpoints")
  check(s.autoRank === true, "Expected autoRank to default to true")

  // Warm/measure both endpoints so VibeRouter records real latencies.
  const warmSlow = await chat("only-slow")
  check(warmSlow.res.ok && warmSlow.text.includes("Slow response"), "Warm request to only-slow failed")
  const warmFast = await chat("only-fast")
  check(warmFast.res.ok && warmFast.text.includes("Fast response"), "Warm request to only-fast failed")

  s = await state()
  check(s.autoRank === true, "Expected autoRank === true")
  check(
    s.apiOrder[0] === fastId && s.apiOrder[1] === slowId,
    `Expected Fast before Slow in apiOrder, got ${JSON.stringify(s.apiOrder)}`,
  )
  check(
    s.apiMetrics[fastId]?.rank === 1 && s.apiMetrics[slowId]?.rank === 2,
    `Unexpected ranks: ${JSON.stringify(s.apiMetrics)}`,
  )
  check(
    typeof s.apiMetrics[fastId]?.ewmaMs === "number" &&
      typeof s.apiMetrics[slowId]?.ewmaMs === "number" &&
      s.apiMetrics[fastId].ewmaMs < s.apiMetrics[slowId].ewmaMs,
    `Expected Fast ewmaMs < Slow ewmaMs, got ${JSON.stringify(s.apiMetrics)}`,
  )

  // Shared model should route to Fast first with only 1 attempt.
  let res = await chat("shared-1.0")
  check(
    res.res.ok && res.text.includes("Fast response") && pathIds(res.attempts).join(",") === "fast",
    `Expected shared-1.0 to try only Fast, got ${JSON.stringify(pathIds(res.attempts))}`,
  )

  // Favorite Slow -> Slow moves to #1 and is tried first.
  await edit({ action: "favorite", id: slowId, favorite: true })
  s = await state()
  check(
    s.connections.find((c: any) => c.id === slowId)?.favorite === true,
    "Expected Slow favorite === true",
  )
  check(s.apiOrder[0] === slowId, `Expected favorited Slow at apiOrder[0], got ${JSON.stringify(s.apiOrder)}`)
  res = await chat("shared-1.0")
  check(
    res.res.ok && res.text.includes("Slow response") && pathIds(res.attempts).join(",") === "slow",
    `Expected favorited Slow to be tried first (1 attempt), got ${JSON.stringify(pathIds(res.attempts))}`,
  )

  // Favorited Slow returns 503 -> tries Slow first, seamlessly fails over to Fast.
  slowStatus = 503
  res = await chat("shared-1.0")
  check(
    res.res.ok &&
      res.text.includes("Fast response") &&
      pathIds(res.attempts).join(",") === "slow,fast",
    `Expected failover from favorited Slow to Fast, got status=${res.res.status} attempts=${JSON.stringify(pathIds(res.attempts))}`,
  )

  // Unfavorite Slow, restore Slow to 200, clear Slow's transient cooldown, make Fast return 503.
  await edit({ action: "favorite", id: slowId, favorite: false })
  slowStatus = 200
  fastStatus = 503
  await fetch(`${host}/api/cooldowns/${slowId}`, { method: "DELETE", headers: admin })
  for (let i = 1; i <= 3; i++) {
    if (i > 1) {
      await fetch(`${host}/api/cooldowns/${fastId}`, { method: "DELETE", headers: admin })
    }
    res = await chat("shared-1.0")
    check(
      res.res.ok &&
        res.text.includes("Slow response") &&
        pathIds(res.attempts).join(",") === "fast,slow",
      `Expected attempt ${i} to try Fast then fail over to Slow, got status=${res.res.status} attempts=${JSON.stringify(pathIds(res.attempts))}`,
    )
  }

  s = await state()
  check(
    s.apiMetrics[fastId]?.degraded === true,
    `Expected Fast degraded === true after 3 consecutive failures, got ${JSON.stringify(s.apiMetrics[fastId])}`,
  )
  check(
    s.apiOrder[0] === slowId,
    `Expected healthy Slow at apiOrder[0] while Fast is degraded, got ${JSON.stringify(s.apiOrder)}`,
  )

  // Another shared-1.0 skips degraded Fast and hits healthy Slow directly (1 attempt).
  res = await chat("shared-1.0")
  check(
    res.res.ok && res.text.includes("Slow response") && pathIds(res.attempts).join(",") === "slow",
    `Expected healthy Slow first with 1 attempt, got ${JSON.stringify(pathIds(res.attempts))}`,
  )

  // Restore Fast to 200, clear Fast's cooldown, disable auto-rank, verify manual reorder and favorite override.
  fastStatus = 200
  await fetch(`${host}/api/cooldowns/${fastId}`, { method: "DELETE", headers: admin })
  await edit({ action: "auto-rank", auto_rank: false })
  s = await state()
  check(s.autoRank === false, "Expected autoRank === false")

  await edit({ action: "reorder", ids: [fastId, slowId] })
  s = await state()
  check(
    s.apiOrder[0] === fastId && s.apiOrder[1] === slowId,
    `Expected manual apiOrder [fast, slow], got ${JSON.stringify(s.apiOrder)}`,
  )
  res = await chat("shared-1.0")
  check(
    res.res.ok && res.text.includes("Fast response") && pathIds(res.attempts).join(",") === "fast",
    `Expected manual order to route to Fast first, got ${JSON.stringify(pathIds(res.attempts))}`,
  )

  await edit({ action: "reorder", ids: [slowId, fastId] })
  s = await state()
  check(
    s.apiOrder[0] === slowId && s.apiOrder[1] === fastId,
    `Expected manual apiOrder [slow, fast], got ${JSON.stringify(s.apiOrder)}`,
  )
  res = await chat("shared-1.0")
  check(
    res.res.ok && res.text.includes("Slow response") && pathIds(res.attempts).join(",") === "slow",
    `Expected manual order to route to Slow first, got ${JSON.stringify(pathIds(res.attempts))}`,
  )

  // Starring Fast still puts it first even in manual mode.
  await edit({ action: "favorite", id: fastId, favorite: true })
  s = await state()
  check(
    s.apiOrder[0] === fastId && s.apiOrder[1] === slowId,
    `Expected favorited Fast first in manual mode, got ${JSON.stringify(s.apiOrder)}`,
  )
  res = await chat("shared-1.0")
  check(
    res.res.ok && res.text.includes("Fast response") && pathIds(res.attempts).join(",") === "fast",
    `Expected favorited Fast to route first in manual mode, got ${JSON.stringify(pathIds(res.attempts))}`,
  )

  // Validation: favorite on a CLI profile (codex) -> 400, invalid reorder IDs -> 400.
  await edit({ action: "add", provider: "codex", label: "Work" })
  const codexId: string = (await state()).connections.find((c: any) => c.provider === "codex").id
  const favCli = await editRaw({ action: "favorite", id: codexId, favorite: true })
  check(favCli.status === 400, `Expected 400 favoriting CLI profile, got ${favCli.status}`)

  for (const badIds of [
    [fastId],
    [fastId, fastId],
    [fastId, "nonexistent"],
    [fastId, slowId, codexId],
  ]) {
    const bad = await editRaw({ action: "reorder", ids: badIds })
    check(
      bad.status === 400,
      `Expected 400 for invalid reorder ${JSON.stringify(badIds)}, got ${bad.status}`,
    )
  }

  // Re-enable auto-rank and verify persistence across restart.
  await edit({ action: "auto-rank", auto_rank: true })
  const before = await state()
  const metricsFile = join(root, "api-metrics.json")
  for (let i = 0; i < 40 && !(await Bun.file(metricsFile).exists()); i++) {
    await Bun.sleep(50)
  }
  check(await Bun.file(metricsFile).exists(), "Expected api-metrics.json to exist on disk")

  child.kill()
  await child.exited
  child = await spawnServer()

  const after = await state()
  check(after.autoRank === before.autoRank && after.autoRank === true, "autoRank did not persist")
  check(
    after.connections.find((c: any) => c.id === fastId)?.favorite === true &&
      after.connections.find((c: any) => c.id === slowId)?.favorite === false,
    "favorite flags did not persist",
  )
  check(
    JSON.stringify(after.apiOrder) === JSON.stringify(before.apiOrder),
    `apiOrder did not persist: before=${JSON.stringify(before.apiOrder)} after=${JSON.stringify(after.apiOrder)}`,
  )
  check(
    JSON.stringify(after.apiMetrics) === JSON.stringify(before.apiMetrics),
    `apiMetrics did not persist: before=${JSON.stringify(before.apiMetrics)} after=${JSON.stringify(after.apiMetrics)}`,
  )

  // Reset metrics clears ewmaMs, successes, and failures.
  await edit({ action: "reset-metrics" })
  const cleared = await state()
  for (const id of [fastId, slowId]) {
    const m = cleared.apiMetrics[id]
    check(
      m &&
        m.ewmaMs === null &&
        m.lastMs === null &&
        m.successes === 0 &&
        m.failures === 0 &&
        m.consecutiveFailures === 0 &&
        m.successRate === null &&
        m.degraded === false,
      `Expected cleared metrics for ${id}, got ${JSON.stringify(m)}`,
    )
  }

  console.log(
    "Passed API priority, favorites, speed ranking, failover, degradation, manual reorder, validation, persistence, and reset-metrics",
  )
} finally {
  if (child) {
    child.kill()
    await child.exited
  }
  mock.stop(true)
  await Bun.$`rm -rf ${root}`
}
