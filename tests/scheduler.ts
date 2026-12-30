import { strict as assert } from "node:assert"
import { mkdirSync } from "node:fs"
import { join } from "node:path"

const root = (await Bun.$`mktemp -d`.text()).trim()
const codexHome = join(root, "codex-default")
const claudeHome = join(root, "claude-default")
mkdirSync(codexHome, { recursive: true })
mkdirSync(claudeHome, { recursive: true })

const port = 18745
const host = `http://127.0.0.1:${port}`
const admin = { "x-viberouter": "dashboard", "content-type": "application/json" }
const relay = { authorization: "Bearer client-token", "content-type": "application/json" }

interface Attempt {
  kind: "codex" | "api"
  target: string
  path: string
  model: string
}

const attempts: Attempt[] = []

let codexMode: Record<string, "ok" | "429-ra" | "503" | "400" | "sse-pre-err" | "sse-post-err"> = {
  A: "ok",
  B: "ok",
}
let apiMode: Record<string, "ok" | "429-ra" | "503" | "400" | "sse-pre-err" | "sse-post-err"> = {
  api1: "ok",
  api2: "ok",
}

const sseResponse = (chunks: string[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        for (const chunk of chunks) {
          controller.enqueue(enc.encode(chunk))
        }
        controller.close()
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )

const codexMock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    const auth = req.headers.get("authorization") ?? ""
    const target = auth.includes("tok-a") ? "A" : auth.includes("tok-b") ? "B" : "unknown"
    const body = (await req.json()) as { model: string }
    attempts.push({ kind: "codex", target, path, model: body.model })
    const mode = codexMode[target] ?? "ok"
    if (mode === "429-ra") {
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "2" },
      })
    }
    if (mode === "503") {
      return new Response(JSON.stringify({ error: { message: "unavailable" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })
    }
    if (mode === "400") {
      return new Response(JSON.stringify({ error: { message: "bad request" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    }
    if (mode === "sse-pre-err") {
      return sseResponse([
        `event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          response: { error: { message: "pre-first-byte failure" } },
        })}\n\n`,
      ])
    }
    if (mode === "sse-post-err") {
      return sseResponse([
        `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_post" } })}\n\n` +
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: `partial-${target}` })}\n\n` +
          `event: error\ndata: ${JSON.stringify({ type: "error", error: { message: "mid-stream boom" } })}\n\n`,
      ])
    }
    return sseResponse([
      `data: ${JSON.stringify({ type: "response.created", response: { id: `resp_${target}` } })}\n\n`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: `codex-${target}-ok` })}\n\n`,
      `data: ${JSON.stringify({
        type: "response.completed",
        response: { usage: { input_tokens: 4, output_tokens: 2 } },
      })}\n\n`,
    ])
  },
})

const apiMock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    const target = path.startsWith("/api1/") ? "api1" : "api2"
    if (path.endsWith("/models")) {
      return Response.json({ data: [{ id: "api-shared" }] })
    }
    const body = (await req.json()) as { model: string }
    attempts.push({ kind: "api", target, path, model: body.model })
    const mode = apiMode[target] ?? "ok"
    if (mode === "429-ra") {
      return new Response(JSON.stringify({ error: { message: "api rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "2" },
      })
    }
    if (mode === "503") {
      return new Response(JSON.stringify({ error: { message: "api unavailable" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })
    }
    if (mode === "400") {
      return new Response(JSON.stringify({ error: { message: "api bad request" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    }
    if (mode === "sse-pre-err") {
      return sseResponse([
        `event: error\ndata: ${JSON.stringify({
          type: "error",
          error: { message: "api pre-byte error" },
        })}\n\n`,
      ])
    }
    if (mode === "sse-post-err") {
      return sseResponse([
        `data: ${JSON.stringify({
          id: "c1",
          choices: [{ delta: { content: `partial-${target}` } }],
        })}\n\n` +
          `event: error\ndata: ${JSON.stringify({
            type: "error",
            error: { message: "mid-stream api error" },
          })}\n\n`,
      ])
    }
    return sseResponse([
      `data: ${JSON.stringify({
        id: "chat-1",
        choices: [{ delta: { content: `api-${target}-ok` }, finish_reason: "stop" }],
      })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\n`,
      "data: [DONE]\n\n",
    ])
  },
})

const writeCodexProfile = async (dir: string, token: string, accountId: string, slugs: string[]) => {
  mkdirSync(dir, { recursive: true })
  await Bun.write(
    join(dir, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: token,
        account_id: accountId,
      },
    }),
  )
  await Bun.write(
    join(dir, "models_cache.json"),
    JSON.stringify({
      models: slugs.map(slug => ({ slug, visibility: "list" })),
    }),
  )
}

const edit = async (body: object) => {
  const res = await fetch(`${host}/api/edit`, {
    method: "POST",
    headers: admin,
    body: JSON.stringify(body),
  })
  assert.equal(res.status, 204, await res.text())
}

const state = async (): Promise<any> => {
  const res = await fetch(`${host}/api/state`, { headers: admin })
  assert.equal(res.status, 200)
  return res.json()
}

const clearCooldown = async (id: string, expected = 204) => {
  const res = await fetch(`${host}/api/cooldowns/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: admin,
  })
  assert.equal(res.status, expected, `DELETE /api/cooldowns/${id} -> ${res.status}`)
}

const responses = async (model: string, extraHeaders: Record<string, string> = {}) => {
  const offset = attempts.length
  const res = await fetch(`${host}/v1/responses`, {
    method: "POST",
    headers: { ...relay, ...extraHeaders },
    body: JSON.stringify({ model, stream: true, input: [] }),
  })
  const text = await res.text()
  return { res, text, slice: attempts.slice(offset) }
}

const chat = async (model: string) => {
  const offset = attempts.length
  const res = await fetch(`${host}/v1/chat/completions`, {
    method: "POST",
    headers: relay,
    body: JSON.stringify({
      model,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  const text = await res.text()
  return { res, text, slice: attempts.slice(offset) }
}

const child = Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"], {
  env: {
    ...process.env,
    HOME: root,
    PATH: `${root}:/usr/bin:/bin`,
    VIBEROUTER_HOME: root,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeHome,
    VIBEROUTER_PORT: String(port),
    VIBEROUTER_CODEX_SUBSCRIPTION_BASE: `${codexMock.url.origin}/codex`,
    VIBEROUTER_PRICES_URL: "",
  },
  stdout: "pipe",
  stderr: "inherit",
})

try {
  await child.stdout.getReader().read()

  // Seed default Codex profile A and add secondary Codex profile B
  await writeCodexProfile(codexHome, "tok-a", "acct-a", ["only-a", "shared-codex"])
  await edit({ action: "add", provider: "codex", label: "Codex B" })
  const st0 = await state()
  const codexAId = "codex"
  const codexBId: string = st0.connections.find(
    (c: any) => c.provider === "codex" && c.label === "Codex B",
  ).id
  assert.ok(codexBId)
  await writeCodexProfile(
    join(root, "profiles", codexBId),
    "tok-b",
    "acct-b",
    ["only-b", "shared-codex"],
  )
  await edit({ action: "select", id: codexAId })

  // Add two API endpoints offering api-shared
  await edit({
    action: "add",
    provider: "openai",
    label: "API 1",
    url: `${apiMock.url.origin}/api1/v1`,
    api_key: "key-1",
  })
  await edit({
    action: "add",
    provider: "openai",
    label: "API 2",
    url: `${apiMock.url.origin}/api2/v1`,
    api_key: "key-2",
  })
  let st = await state()
  for (let i = 0; i < 100 && st.rules.filter((r: any) => r.catalog).length < 2; i++) {
    await Bun.sleep(50)
    st = await state()
  }
  const api1Id: string = st.connections.find((c: any) => c.label === "API 1").id
  const api2Id: string = st.connections.find((c: any) => c.label === "API 2").id

  // 1. Per-account model eligibility filtering
  let r = await responses("only-a")
  assert.equal(r.res.status, 200, r.text)
  assert.ok(r.text.includes("codex-A-ok"))
  assert.deepEqual(
    r.slice.map(a => a.target),
    ["A"],
  )

  r = await responses("only-b")
  assert.equal(r.res.status, 200, r.text)
  assert.ok(r.text.includes("codex-B-ok"))
  assert.deepEqual(
    r.slice.map(a => a.target),
    ["B"],
  )

  // 2. Multi-account Codex pool failover on 429 + Retry-After: 2 cooldown
  await edit({ action: "auto-rank", auto_rank: false })
  await edit({
    action: "scheduler-settings",
    scheduler_settings: {
      strategy: "manual",
      affinity: { enabled: false, ttlSecs: 3600, breakOnCooldown: true },
      shadow: { enabled: true, strategy: "round_robin" },
      cooldown: { rateLimitSecs: 60, authSecs: 300, transientSecs: 30 },
      policies: {},
    },
  })

  codexMode = { A: "429-ra", B: "ok" }
  r = await responses("shared-codex")
  assert.equal(r.res.status, 200, r.text)
  assert.ok(r.text.includes("codex-B-ok"))
  assert.deepEqual(
    r.slice.map(a => a.target),
    ["A", "B"],
  )

  // Cooldown visible via /api/cooldowns and /api/state
  const cdRes = await (await fetch(`${host}/api/cooldowns`, { headers: admin })).json()
  assert.ok(
    cdRes.cooldowns.some((c: any) => c.targetId === codexAId && c.remainingMs > 0),
    `Expected cooldown for ${codexAId}, got ${JSON.stringify(cdRes)}`,
  )
  st = await state()
  assert.ok(
    st.cooldowns.some((c: any) => c.targetId === codexAId),
    "Expected cooldown reflected in /api/state",
  )

  // Subsequent request skips cooling account A
  codexMode = { A: "ok", B: "ok" }
  r = await responses("shared-codex")
  assert.equal(r.res.status, 200, r.text)
  assert.deepEqual(
    r.slice.map(a => a.target),
    ["B"],
  )

  // DELETE /api/cooldowns/{id} clears it; second delete returns 404
  await clearCooldown(codexAId, 204)
  await clearCooldown(codexAId, 404)
  const cdAfter = await (await fetch(`${host}/api/cooldowns`, { headers: admin })).json()
  assert.ok(!cdAfter.cooldowns.some((c: any) => c.targetId === codexAId))

  // Now A is eligible again
  r = await responses("shared-codex")
  assert.equal(r.res.status, 200, r.text)
  assert.deepEqual(
    r.slice.map(a => a.target),
    ["A"],
  )

  // 3. Failover on 503 for Codex pool
  codexMode = { A: "503", B: "ok" }
  r = await responses("shared-codex")
  assert.equal(r.res.status, 200, r.text)
  assert.deepEqual(
    r.slice.map(a => a.target),
    ["A", "B"],
  )
  await clearCooldown(codexAId, 204)

  // 4. Non-retryable 400 stops immediately after 1 attempt (Codex pool & API pool)
  codexMode = { A: "400", B: "ok" }
  r = await responses("shared-codex")
  assert.equal(r.res.status, 400)
  assert.deepEqual(
    r.slice.map(a => a.target),
    ["A"],
    "400 must not fail over to B",
  )
  codexMode = { A: "ok", B: "ok" }

  apiMode = { api1: "400", api2: "ok" }
  let c = await chat("api-shared")
  assert.equal(c.res.status, 400)
  assert.deepEqual(
    c.slice.map(a => a.target),
    ["api1"],
    "400 must not fail over to api2",
  )

  // 5. Pre-first-byte SSE error triggers failover; post-first-byte error does NOT retry
  codexMode = { A: "sse-pre-err", B: "ok" }
  r = await responses("shared-codex")
  assert.equal(r.res.status, 200, r.text)
  assert.ok(r.text.includes("codex-B-ok"))
  assert.deepEqual(
    r.slice.map(a => a.target),
    ["A", "B"],
  )
  await clearCooldown(codexAId, 204)

  codexMode = { A: "sse-post-err", B: "ok" }
  r = await responses("shared-codex")
  assert.equal(r.res.status, 200)
  assert.ok(r.text.includes("partial-A"), `Expected partial chunk, got ${r.text}`)
  assert.ok(!r.text.includes("codex-B-ok"), "Post-first-byte error must not fail over")
  assert.deepEqual(
    r.slice.map(a => a.target),
    ["A"],
  )

  apiMode = { api1: "sse-pre-err", api2: "ok" }
  c = await chat("api-shared")
  assert.equal(c.res.status, 200, c.text)
  assert.ok(c.text.includes("api-api2-ok"))
  assert.deepEqual(
    c.slice.map(a => a.target),
    ["api1", "api2"],
  )
  await clearCooldown(api1Id, 204)

  apiMode = { api1: "sse-post-err", api2: "ok" }
  c = await chat("api-shared")
  assert.equal(c.res.status, 200)
  assert.ok(c.text.includes("partial-api1"))
  assert.ok(!c.text.includes("api-api2-ok"))
  assert.deepEqual(
    c.slice.map(a => a.target),
    ["api1"],
  )

  // 6. Strategy switching (round_robin + shadow_mode) verified via GET /api/routing-decisions
  codexMode = { A: "ok", B: "ok" }
  await edit({
    action: "scheduler-settings",
    scheduler_settings: {
      strategy: "round_robin",
      affinity: { enabled: false, ttlSecs: 3600, breakOnCooldown: true },
      shadow: { enabled: true, strategy: "fill_first" },
      cooldown: { rateLimitSecs: 60, authSecs: 300, transientSecs: 30 },
      policies: {},
    },
  })
  const rr1 = await responses("shared-codex")
  const rr2 = await responses("shared-codex")
  assert.equal(rr1.res.status, 200)
  assert.equal(rr2.res.status, 200)
  assert.notEqual(
    rr1.slice[0]?.target,
    rr2.slice[0]?.target,
    `Expected round_robin alternation, got ${rr1.slice[0]?.target} and ${rr2.slice[0]?.target}`,
  )

  const decRes = await (await fetch(`${host}/api/routing-decisions?limit=10`, { headers: admin })).json()
  const recentRR = decRes.decisions.filter(
    (d: any) => d.model === "shared-codex" && d.strategy === "round_robin",
  )
  assert.ok(recentRR.length >= 2, `Expected >=2 round_robin decisions, got ${JSON.stringify(decRes.decisions.slice(0, 5))}`)
  assert.ok(recentRR[0].selectedId, "Missing selectedId in routing decision")
  assert.ok(recentRR[0].reason, "Missing reason in routing decision")
  assert.ok(
    recentRR[0].shadowSelectedId,
    `Expected shadowSelectedId in routing decision, got ${JSON.stringify(recentRR[0])}`,
  )

  // Verify API endpoint cooldown is also clearable
  apiMode = { api1: "429-ra", api2: "ok" }
  c = await chat("api-shared")
  assert.equal(c.res.status, 200)
  assert.deepEqual(c.slice.map(a => a.target), ["api1", "api2"])
  await clearCooldown(api1Id, 204)
  assert.ok(api2Id)

  // 7. GET /api/quotas/history?provider=codex&window=24h returns valid aligned series
  await edit({ action: "reading", id: codexAId, short: 72, week: 85, hours: 4, days: 5 })
  const histRes = await fetch(`${host}/api/quotas/history?provider=codex&window=24h`, {
    headers: admin,
  })
  assert.equal(histRes.status, 200)
  const hist = (await histRes.json()) as any
  assert.equal(hist.provider, "codex")
  assert.equal(hist.windowMs, 24 * 3_600_000)
  assert.ok(Array.isArray(hist.series) && hist.series.length >= 1)
  const last = hist.series.at(-1)
  assert.equal(last.time, hist.nowMs)
  assert.equal(last.accountCount, 1)
  assert.equal(last.byAccount[codexAId], 72)
  assert.equal(last.totalCapacity, 100)
  assert.equal(last.totalRemaining, 72)

  console.log(
    "Passed scheduler integration test (eligibility, failover, non-retryable 400, Retry-After cooldowns, SSE pre/post-first-byte, round_robin + shadow decisions, quota history)",
  )
} finally {
  child.kill()
  await child.exited
  codexMock.stop(true)
  apiMock.stop(true)
  await Bun.$`rm -rf ${root}`
}
