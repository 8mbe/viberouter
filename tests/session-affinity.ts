import { strict as assert } from "node:assert"
import { mkdirSync } from "node:fs"
import { join } from "node:path"

const root = (await Bun.$`mktemp -d`.text()).trim()
const codexHome = join(root, "codex-default")
const claudeHome = join(root, "claude-default")
mkdirSync(codexHome, { recursive: true })
mkdirSync(claudeHome, { recursive: true })

const port = 18746
const host = `http://127.0.0.1:${port}`
const admin = { "x-viberouter": "dashboard", "content-type": "application/json" }
const relay = { authorization: "Bearer client-token", "content-type": "application/json" }

const codexHits: string[] = []
const claudeHits: Array<{ target: string; beta: string | null }> = []
let codexMode: Record<string, "ok" | "429"> = { A: "ok", B: "ok" }

const sse = (events: string[]) =>
  new Response(events.join(""), { headers: { "content-type": "text/event-stream" } })

const codexMock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const auth = req.headers.get("authorization") ?? ""
    const target = auth.includes("codex-tok-a") ? "A" : "B"
    codexHits.push(target)
    if (codexMode[target] === "429") {
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "5" },
      })
    }
    return sse([
      `data: ${JSON.stringify({ type: "response.created", response: { id: `resp_${target}` } })}\n\n`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: `codex-${target}` })}\n\n`,
      `data: ${JSON.stringify({
        type: "response.completed",
        response: { usage: { input_tokens: 2, output_tokens: 1 } },
      })}\n\n`,
    ])
  },
})

const futureResetSecs = () => Math.floor(Date.now() / 1000) + 3600
const futureWeekResetSecs = () => Math.floor(Date.now() / 1000) + 5 * 86400

const claudeMock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const auth = req.headers.get("authorization") ?? ""
    const target = auth.includes("claude-tok-a") ? "claudeA" : "claudeB"
    claudeHits.push({ target, beta: req.headers.get("anthropic-beta") })
    const fiveHUtil = target === "claudeA" ? "0.35" : "0.60"
    const sevenDUtil = target === "claudeA" ? "0.20" : "0.45"
    return new Response(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: `hello-from-${target}` }],
        stop_reason: "end_turn",
        usage: { input_tokens: 5, output_tokens: 3 },
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "anthropic-ratelimit-unified-5h-utilization": fiveHUtil,
          "anthropic-ratelimit-unified-5h-reset": String(futureResetSecs()),
          "anthropic-ratelimit-unified-7d-utilization": sevenDUtil,
          "anthropic-ratelimit-unified-7d-reset": String(futureWeekResetSecs()),
        },
      },
    )
  },
})

const writeCodexProfile = async (dir: string, token: string, accountId: string) => {
  mkdirSync(dir, { recursive: true })
  await Bun.write(
    join(dir, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: token, account_id: accountId },
    }),
  )
  await Bun.write(
    join(dir, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "shared-codex", visibility: "list" }] }),
  )
}

const writeClaudeProfile = async (dir: string, token: string, email: string) => {
  mkdirSync(dir, { recursive: true })
  await Bun.write(
    join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: token,
        refreshToken: `${token}-refresh`,
        expiresAt: Date.now() + 24 * 3_600_000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
        email,
      },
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

const sendCodex = async (extraHeaders: Record<string, string>) => {
  const offset = codexHits.length
  const res = await fetch(`${host}/v1/responses`, {
    method: "POST",
    headers: { ...relay, ...extraHeaders },
    body: JSON.stringify({ model: "shared-codex", stream: true, input: [] }),
  })
  const text = await res.text()
  assert.equal(res.status, 200, text)
  return { text, targets: codexHits.slice(offset) }
}

const sendClaude = async (extraHeaders: Record<string, string>) => {
  const offset = claudeHits.length
  const res = await fetch(`${host}/v1/messages`, {
    method: "POST",
    headers: { ...relay, ...extraHeaders },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  const text = await res.text()
  assert.equal(res.status, 200, text)
  return { text, hits: claudeHits.slice(offset) }
}

const child = Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"], {
  env: {
    ...process.env,
    HOME: root,
    VIBEROUTER_HOME: root,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeHome,
    VIBEROUTER_PORT: String(port),
    VIBEROUTER_CODEX_SUBSCRIPTION_BASE: `${codexMock.url.origin}/codex`,
    VIBEROUTER_CLAUDE_SUBSCRIPTION_BASE: claudeMock.url.origin,
    VIBEROUTER_PRICES_URL: "",
  },
  stdout: "pipe",
  stderr: "inherit",
})

try {
  await child.stdout.getReader().read()

  // Seed two Codex profiles & two Claude profiles
  await writeCodexProfile(codexHome, "codex-tok-a", "acct-a")
  await edit({ action: "add", provider: "codex", label: "Codex B" })
  await writeClaudeProfile(claudeHome, "claude-tok-a", "a@example.com")
  await edit({ action: "add", provider: "claude", label: "Claude B" })

  const st0 = await state()
  const codexBId: string = st0.connections.find(
    (c: any) => c.provider === "codex" && c.label === "Codex B",
  ).id
  const claudeBId: string = st0.connections.find(
    (c: any) => c.provider === "claude" && c.label === "Claude B",
  ).id
  await writeCodexProfile(join(root, "profiles", codexBId), "codex-tok-b", "acct-b")
  await writeClaudeProfile(join(root, "profiles", claudeBId), "claude-tok-b", "b@example.com")

  // Enable round_robin + session affinity with breakOnCooldown: true
  await edit({
    action: "scheduler-settings",
    scheduler_settings: {
      strategy: "round_robin",
      affinity: { enabled: true, ttlSecs: 3600, breakOnCooldown: true },
      shadow: { enabled: false, strategy: "round_robin" },
      cooldown: { rateLimitSecs: 60, authSecs: 300, transientSecs: 30 },
      policies: {},
    },
  })

  // 1. Same x-session-id stays pinned under round_robin
  const s1a = await sendCodex({ "x-session-id": "sess-alpha" })
  const s1b = await sendCodex({ "x-session-id": "sess-alpha" })
  const s1c = await sendCodex({ "x-session-id": "sess-alpha" })
  const pinnedTarget = s1a.targets[0]
  assert.ok(pinnedTarget === "A" || pinnedTarget === "B")
  assert.equal(s1b.targets[0], pinnedTarget, "Same session must stay pinned")
  assert.equal(s1c.targets[0], pinnedTarget, "Same session must stay pinned on 3rd hit")

  // 2. Different x-session-id rotates to the other account
  const otherTarget = pinnedTarget === "A" ? "B" : "A"
  const s2 = await sendCodex({ "x-session-id": "sess-beta" })
  assert.equal(
    s2.targets[0],
    otherTarget,
    `Expected different session to rotate from ${pinnedTarget} to ${otherTarget}, got ${s2.targets[0]}`,
  )

  // 3. Child subagent carrying x-codex-parent-thread-id inherits parent's pinned account
  const childReq = await sendCodex({
    "x-session-id": "sess-alpha-child",
    "x-codex-parent-thread-id": "sess-alpha",
  })
  assert.equal(
    childReq.targets[0],
    pinnedTarget,
    `Expected child thread to inherit ${pinnedTarget}, got ${childReq.targets[0]}`,
  )

  // 4. GET /api/sessions exposes active assignments with hit counts
  const sessRes = await (await fetch(`${host}/api/sessions`, { headers: admin })).json()
  const alphaEntry = sessRes.sessions.find((s: any) => s.sessionKey === "sess-alpha")
  const childEntry = sessRes.sessions.find((s: any) => s.sessionKey === "sess-alpha-child")
  assert.ok(alphaEntry, `Missing sess-alpha in ${JSON.stringify(sessRes.sessions)}`)
  assert.ok(
    alphaEntry.hits >= 3,
    `Expected sess-alpha hits >= 3, got ${alphaEntry.hits}`,
  )
  assert.ok(childEntry, "Missing sess-alpha-child in /api/sessions")
  assert.equal(childEntry.parentSession, "sess-alpha")
  assert.equal(childEntry.accountId, alphaEntry.accountId)

  // 5. Cooling down pinned account re-binds cleanly when breakOnCooldown: true
  codexMode = { [pinnedTarget]: "429", [otherTarget]: "ok" }
  const failReq = await sendCodex({ "x-session-id": "sess-alpha" })
  assert.deepEqual(failReq.targets, [pinnedTarget, otherTarget])
  codexMode = { A: "ok", B: "ok" }
  const reboundReq = await sendCodex({ "x-session-id": "sess-alpha" })
  assert.deepEqual(
    reboundReq.targets,
    [otherTarget],
    `Expected sess-alpha to re-bind to ${otherTarget} while ${pinnedTarget} cools down`,
  )

  // 6. Pooled Claude execution + live anthropic-ratelimit-unified-* header capture
  const c1 = await sendClaude({ "x-session-id": "claude-sess-1" })
  const c2 = await sendClaude({ "x-session-id": "claude-sess-2" })
  assert.ok(c1.hits[0]?.beta?.includes("oauth-"), "Expected oauth anthropic-beta header")
  assert.ok(c2.hits[0]?.beta?.includes("oauth-"), "Expected oauth anthropic-beta header")
  assert.notEqual(
    c1.hits[0]?.target,
    c2.hits[0]?.target,
    `Expected Claude round_robin across both profiles, got ${c1.hits[0]?.target} and ${c2.hits[0]?.target}`,
  )

  // Poll briefly because accounts::record_claude runs in a spawned task
  let foundA = false
  let foundB = false
  for (let i = 0; i < 60 && !(foundA && foundB); i++) {
    const st = await state()
    const connA = st.connections.find((c: any) => c.id === "claude")
    const connB = st.connections.find((c: any) => c.id === claudeBId)
    const rA = connA?.readings?.at(-1)
    const rB = connB?.readings?.at(-1)
    if (rA && Math.abs(rA.short - 65) < 0.5 && Math.abs(rA.week - 80) < 0.5) foundA = true
    if (rB && Math.abs(rB.short - 40) < 0.5 && Math.abs(rB.week - 55) < 0.5) foundB = true
    if (!(foundA && foundB)) await Bun.sleep(50)
  }
  assert.ok(foundA, "Expected live Claude 5h/7d reading captured for default claude profile (65%/80%)")
  assert.ok(foundB, "Expected live Claude 5h/7d reading captured for secondary claude profile (40%/55%)")

  console.log(
    "Passed session affinity integration test (round_robin pinning, rotation, parent-thread inheritance, breakOnCooldown re-bind, /api/sessions hits, pooled Claude + live rate-limit headers)",
  )
} finally {
  child.kill()
  await child.exited
  codexMock.stop(true)
  claudeMock.stop(true)
  await Bun.$`rm -rf ${root}`
}
