import { strict as assert } from "assert"

const home = (await Bun.$`mktemp -d`.text()).trim()
const port = 18791
const host = `http://127.0.0.1:${port}`
const admin = { "x-viberouter": "dashboard", "content-type": "application/json" }
const UPSTREAM_OPENAI_KEY = "sk-upstream-openai"
const UPSTREAM_SECOND_KEY = "sk-upstream-second"
const PRIMARY_MODELS = ["gpt-5", "gpt-5-mini", "o3-pro", "claude-sonnet-4-5"]
const SECOND_MODELS = ["special-model"]

interface SeenRequest {
  path: string
  authorization: string | null
  apiKey: string | null
  model?: string
}

const seen: SeenRequest[] = []

function sse(events: unknown[]) {
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n"
  return new Response(payload, { headers: { "content-type": "text/event-stream" } })
}

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

const mockPrices = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    return Response.json({ data: [] })
  },
})

const mock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    const auth = req.headers.get("authorization")
    const apiKey = req.headers.get("x-api-key")
    seen.push({ path: url.pathname, authorization: auth, apiKey })

    if (url.pathname === "/primary/v1/models") {
      if (auth !== `Bearer ${UPSTREAM_OPENAI_KEY}`) {
        return new Response(null, { status: 401 })
      }
      return Response.json({ data: PRIMARY_MODELS.map((id) => ({ id, owned_by: "mock" })) })
    }

    if (url.pathname === "/second/v1/models") {
      if (auth !== `Bearer ${UPSTREAM_SECOND_KEY}`) {
        return new Response(null, { status: 401 })
      }
      return Response.json({ data: SECOND_MODELS.map((id) => ({ id, owned_by: "mock-second" })) })
    }

    if (url.pathname === "/primary/v1/chat/completions") {
      if (auth !== `Bearer ${UPSTREAM_OPENAI_KEY}`) {
        return new Response(null, { status: 401 })
      }
      const body = await req.json()
      seen[seen.length - 1].model = body.model
      const content = typeof body.messages?.[0]?.content === "string"
        ? body.messages[0].content
        : JSON.stringify(body.messages?.[0]?.content ?? "")
      const shouldBill = content.includes("bill-me")

      if (body.stream) {
        return sse([
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            model: body.model,
            choices: [{ index: 0, delta: { content: "ok" } }],
          },
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            ...(shouldBill ? { usage: { prompt_tokens: 600, completion_tokens: 400 } } : {}),
          },
        ])
      }

      return Response.json({
        id: "chatcmpl-1",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        ...(shouldBill ? { usage: { prompt_tokens: 600, completion_tokens: 400 } } : {}),
      })
    }

    if (url.pathname === "/second/v1/chat/completions") {
      if (auth !== `Bearer ${UPSTREAM_SECOND_KEY}`) {
        return new Response(null, { status: 401 })
      }
      const body = await req.json()
      seen[seen.length - 1].model = body.model
      return Response.json({
        id: "chatcmpl-second",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "second-ok" }, finish_reason: "stop" }],
      })
    }

    return new Response(null, { status: 404 })
  },
})

function start() {
  return Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"], {
    env: {
      ...process.env,
      CODEX_HOME: home,
      CLAUDE_CONFIG_DIR: home,
      VIBEROUTER_HOME: home,
      VIBEROUTER_PORT: String(port),
      VIBEROUTER_PRICES_URL: `${mockPrices.url.origin}/api/v1/models`,
      // Ensure VIBEROUTER_TOKEN is unset so auto/optional modes accept arbitrary client tokens
      VIBEROUTER_TOKEN: "",
    },
    stdout: "pipe",
    stderr: "inherit",
  })
}

async function waitReady(child: ReturnType<typeof start>) {
  const { done } = await child.stdout.getReader().read()
  assert.equal(done, false, "Server failed to start")
}

async function edit(body: object) {
  const res = await fetch(`${host}/api/edit`, {
    method: "POST",
    headers: admin,
    body: JSON.stringify(body),
  })
  assert.equal(res.status, 204, await res.text())
}

async function getState() {
  const res = await fetch(`${host}/api/state`, { headers: admin })
  const text = await res.text()
  assert.equal(res.ok, true, text)
  return JSON.parse(text)
}

async function manageKeys(body: object, expectedStatus = 200) {
  const res = await fetch(`${host}/api/keys`, {
    method: "POST",
    headers: admin,
    body: JSON.stringify(body),
  })
  const text = await res.text()
  assert.equal(res.status, expectedStatus, `POST /api/keys ${JSON.stringify(body)} -> ${res.status}: ${text}`)
  return text ? JSON.parse(text) : null
}

async function waitForCatalogs(expectedCount: number) {
  for (let i = 0; i < 100; i++) {
    const st = await getState()
    if (st.rules.filter((r: any) => r.catalog).length >= expectedCount) return st
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for ${expectedCount} discovered model catalogs`)
}

async function waitForKey(id: string, predicate: (key: any) => boolean, label: string) {
  for (let i = 0; i < 80; i++) {
    const st = await getState()
    const found = st.apiKeys.find((k: any) => k.id === id)
    if (found && predicate(found)) return found
    await Bun.sleep(25)
  }
  const st = await getState()
  throw new Error(`Timed out waiting for key ${id} (${label}); state=${JSON.stringify(st.apiKeys)}`)
}

async function chat(model: string, headers: Record<string, string>, extra: object = {}) {
  return fetch(`${host}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "hi" }],
      ...extra,
    }),
  })
}

let child = start()
try {
  await waitReady(child)

  // Add primary OpenAI mock endpoint with saved upstream key
  await edit({
    action: "add",
    provider: "openai",
    label: "Primary",
    url: `${mock.url.origin}/primary/v1`,
    api_key: UPSTREAM_OPENAI_KEY,
  })
  const initialState = await waitForCatalogs(1)
  const endpoint1Id: string = initialState.connections.find((c: any) => c.label === "Primary").id

  // 1. Default `auto` mode backward compatibility with 0 managed keys
  assert.equal(initialState.apiKeySettings.enforcement, "auto")
  assert.equal(initialState.apiKeys.length, 0)
  const openRes = await chat("gpt-5-mini", { authorization: "Bearer any-key" })
  assert.equal(openRes.status, 200, await openRes.text())
  assert.equal(seen.at(-1)?.authorization, `Bearer ${UPSTREAM_OPENAI_KEY}`)

  // 2. Create key & secret hygiene
  const created = await manageKeys(
    {
      action: "create",
      name: "Dev Key",
      note: "Integration test",
      spendLimitUsd: 0.05,
      spendWindow: "daily",
      allowedModels: ["gpt-5*", "claude-sonnet-4-5"],
      rpmLimit: 5,
      maxTokensPerRequest: 500,
    },
    201,
  )
  const devId: string = created.key.id
  const devSecret: string = created.secret
  assert.ok(devSecret.startsWith("vr_"), "Secret must start with vr_")
  assert.equal(devSecret.length, 51, "Secret must be 51 characters")
  assert.equal(created.key.prefix, `${devSecret.slice(0, 11)}…${devSecret.slice(-4)}`)
  assert.equal(created.key.status, "active")
  assert.equal(created.key.note, "Integration test")
  assert.equal(created.key.spendLimitUsd, 0.05)
  assert.equal(created.key.spendWindow, "daily")
  assert.equal(created.key.rpmLimit, 5)
  assert.equal(created.key.maxTokensPerRequest, 500)
  assert.equal("secret" in created.key, false)
  assert.equal("hash" in created.key, false)
  assert.equal(created.key.hasSecret, true)

  const stateWithKey = await getState()
  const stateKey = stateWithKey.apiKeys.find((k: any) => k.id === devId)
  assert.ok(stateKey, "GET /api/state must include apiKeys entry")
  assert.equal("secret" in stateKey, false)
  assert.equal("hash" in stateKey, false)
  assert.equal(stateKey.hasSecret, true)
  assert.equal(JSON.stringify(stateWithKey).includes(devSecret), false, "Secret must not appear in /api/state")

  const revealed = await manageKeys({ action: "reveal", id: devId })
  assert.equal(revealed.secret, devSecret, "reveal action must return encrypted secret")
  const missingReveal = await fetch(`${host}/api/keys`, {
    method: "POST",
    headers: admin,
    body: JSON.stringify({ action: "reveal", id: "key-missing" }),
  })
  assert.equal(missingReveal.status, 404)

  const diskRaw = await Bun.file(`${home}/config.json`).text()
  const diskConfig = JSON.parse(diskRaw)
  const expectedHash = await sha256Hex(devSecret)
  assert.equal(diskRaw.includes(devSecret), false, "Plaintext secret must never be written to config.json")
  assert.equal(diskConfig.client_keys[0].hash, expectedHash, "config.json must store SHA-256 hash of secret")

  // 3. `auto` enforcement once keys exist & upstream secret isolation
  const randomRejected = await chat("gpt-5-mini", { authorization: "Bearer random-key" })
  assert.equal(randomRejected.status, 401, "Arbitrary bearer key must be rejected when managed keys exist")

  const unknownVrRejected = await chat("gpt-5-mini", {
    authorization: "Bearer vr_000000000000000000000000000000000000000000000000",
  })
  assert.equal(unknownVrRejected.status, 401, "Unknown vr_ key must be rejected")

  const seenBeforeAuth = seen.length
  const bearerOk = await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })
  assert.equal(bearerOk.status, 200, await bearerOk.text())
  const upstreamReq1 = seen.slice(seenBeforeAuth)
  assert.ok(upstreamReq1.length >= 1)
  for (const r of upstreamReq1) {
    assert.equal(r.authorization, `Bearer ${UPSTREAM_OPENAI_KEY}`)
    assert.notEqual(r.authorization, `Bearer ${devSecret}`)
    assert.notEqual(r.apiKey, devSecret)
  }

  const seenBeforeXApi = seen.length
  const xApiOk = await fetch(`${host}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": devSecret },
    body: JSON.stringify({
      model: "claude-sonnet-4-5",
      stream: true,
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  const xApiText = await xApiOk.text()
  assert.equal(xApiOk.status, 200, xApiText)
  assert.ok(xApiText.includes("ok"), "Translated /v1/messages stream must include assistant text")
  const upstreamReq2 = seen.slice(seenBeforeXApi)
  assert.ok(upstreamReq2.length >= 1)
  for (const r of upstreamReq2) {
    assert.equal(r.authorization, `Bearer ${UPSTREAM_OPENAI_KEY}`)
    assert.equal(r.apiKey, null)
  }

  // 4. Model allowlist & /v1/models filtering
  const modelsRes = await fetch(`${host}/v1/models`, {
    headers: { authorization: `Bearer ${devSecret}` },
  })
  assert.equal(modelsRes.status, 200)
  const modelsJson = await modelsRes.json()
  const modelIds: string[] = modelsJson.data.map((m: any) => m.id)
  assert.ok(modelIds.includes("gpt-5"), `Expected gpt-5 in ${modelIds}`)
  assert.ok(modelIds.includes("gpt-5-mini"), `Expected gpt-5-mini in ${modelIds}`)
  assert.ok(modelIds.includes("claude-sonnet-4-5"), `Expected claude-sonnet-4-5 in ${modelIds}`)
  assert.equal(
    modelIds.some((id) => id === "o3-pro" || id.endsWith("/o3-pro")),
    false,
    `o3-pro must be excluded from /v1/models: ${modelIds}`,
  )
  for (const id of modelIds) {
    const bare = id.includes("/") ? id.split("/").slice(1).join("/") : id
    assert.ok(
      bare.startsWith("gpt-5") || bare === "claude-sonnet-4-5",
      `Unexpected model returned by /v1/models: ${id}`,
    )
  }

  const allowedModelRes = await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })
  assert.equal(allowedModelRes.status, 200, await allowedModelRes.text())

  const deniedModelRes = await chat("o3-pro", { authorization: `Bearer ${devSecret}` })
  assert.equal(deniedModelRes.status, 403, await deniedModelRes.text())

  // 5. `maxTokensPerRequest` enforcement
  // Wait: Dev Key was created with rpmLimit: 5 and has already made 4 non-models requests.
  // Clear its bucket via reset-usage so maxTokensPerRequest and spend tests don't collide with RPM.
  await manageKeys({ action: "reset-usage", id: devId })
  const tooManyTokens = await chat(
    "gpt-5-mini",
    { authorization: `Bearer ${devSecret}` },
    { max_tokens: 600 },
  )
  assert.equal(tooManyTokens.status, 400, await tooManyTokens.text())

  const okTokens = await chat(
    "gpt-5-mini",
    { authorization: `Bearer ${devSecret}` },
    { max_tokens: 200 },
  )
  assert.equal(okTokens.status, 200, await okTokens.text())

  // 6. Spend tracking, spend limit enforcement & `reset-usage`
  // $100 per 1M input/output tokens -> 600 input + 400 output = $0.10 (> $0.05 limit)
  await edit({
    action: "price",
    id: endpoint1Id,
    model: "gpt-5-mini",
    price: { input: 100, output: 100 },
  })
  const billedRes = await chat(
    "gpt-5-mini",
    { authorization: `Bearer ${devSecret}` },
    { messages: [{ role: "user", content: "bill-me" }] },
  )
  assert.equal(billedRes.status, 200, await billedRes.text())

  const billedKey = await waitForKey(
    devId,
    (k) => k.spentUsd >= 0.09 && k.spendExceeded === true,
    "spend limit reached",
  )
  assert.ok(Math.abs(billedKey.spentUsd - 0.1) < 1e-6, `Expected spentUsd ~0.10, got ${billedKey.spentUsd}`)
  assert.ok(
    Math.abs(billedKey.effectivePeriodSpentUsd - 0.1) < 1e-6,
    `Expected effectivePeriodSpentUsd ~0.10, got ${billedKey.effectivePeriodSpentUsd}`,
  )
  assert.ok(billedKey.requests >= 1, `Expected requests >= 1, got ${billedKey.requests}`)
  assert.equal(billedKey.inputTokens, 600)
  assert.equal(billedKey.outputTokens, 400)
  assert.ok(typeof billedKey.lastUsedAt === "number" && billedKey.lastUsedAt > 0)
  assert.equal(billedKey.spendExceeded, true)
  assert.equal(billedKey.status, "limit_reached")

  const overBudget = await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })
  assert.equal(overBudget.status, 429, await overBudget.text())

  const afterReset = await manageKeys({ action: "reset-usage", id: devId })
  assert.equal(afterReset.key.spentUsd, 0)
  assert.equal(afterReset.key.effectivePeriodSpentUsd, 0)
  assert.equal(afterReset.key.requests, 0)
  assert.equal(afterReset.key.status, "active")

  const postResetOk = await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })
  assert.equal(postResetOk.status, 200, await postResetOk.text())

  // 7. Endpoint allowlist (`allowedEndpoints`)
  await edit({
    action: "add",
    provider: "openai",
    label: "Secondary",
    url: `${mock.url.origin}/second/v1`,
    api_key: UPSTREAM_SECOND_KEY,
  })
  await waitForCatalogs(2)

  await manageKeys({
    action: "update",
    id: devId,
    allowedEndpoints: [endpoint1Id],
    allowedModels: [],
    rpmLimit: null,
  })
  const epModelsRes = await fetch(`${host}/v1/models`, {
    headers: { authorization: `Bearer ${devSecret}` },
  })
  assert.equal(epModelsRes.status, 200)
  const epModelIds: string[] = (await epModelsRes.json()).data.map((m: any) => m.id)
  assert.ok(epModelIds.includes("gpt-5-mini"), `Expected gpt-5-mini in ${epModelIds}`)
  assert.equal(
    epModelIds.some((id) => id === "special-model" || id.endsWith("/special-model")),
    false,
    `special-model must be excluded from /v1/models: ${epModelIds}`,
  )

  const deniedEndpointRes = await chat("special-model", { authorization: `Bearer ${devSecret}` })
  assert.equal(deniedEndpointRes.status, 403, await deniedEndpointRes.text())

  const allowedEndpointRes = await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })
  assert.equal(allowedEndpointRes.status, 200, await allowedEndpointRes.text())

  // 8. Expiration (`expiresAt`) & clearing via `null`
  const expiredUpdate = await manageKeys({
    action: "update",
    id: devId,
    expiresAt: Date.now() - 60_000,
  })
  assert.equal(expiredUpdate.key.status, "expired")
  const expiredRes = await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })
  assert.equal(expiredRes.status, 401, await expiredRes.text())

  const clearedUpdate = await manageKeys({
    action: "update",
    id: devId,
    expiresAt: null,
  })
  assert.equal("expiresAt" in clearedUpdate.key, false, "expiresAt should be cleared when set to null")
  assert.equal(clearedUpdate.key.status, "active")
  const afterClearRes = await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })
  assert.equal(afterClearRes.status, 200, await afterClearRes.text())

  // 9. Toggle disable/enable
  const disabled = await manageKeys({ action: "toggle", id: devId, enabled: false })
  assert.equal(disabled.key.status, "disabled")
  assert.equal((await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })).status, 401)

  const reenabled = await manageKeys({ action: "toggle", id: devId, enabled: true })
  assert.equal(reenabled.key.status, "active")
  assert.equal((await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })).status, 200)

  // 10. Rotate secret
  const rotated = await manageKeys({ action: "rotate", id: devId })
  const secret2: string = rotated.secret
  assert.ok(secret2.startsWith("vr_") && secret2.length === 51)
  assert.notEqual(secret2, devSecret)
  assert.equal((await manageKeys({ action: "reveal", id: devId })).secret, secret2)
  assert.equal((await chat("gpt-5-mini", { authorization: `Bearer ${devSecret}` })).status, 401)
  assert.equal((await chat("gpt-5-mini", { authorization: `Bearer ${secret2}` })).status, 200)

  // 11. Rate limiting (`rpmLimit`)
  const rpmCreated = await manageKeys(
    {
      action: "create",
      name: "RPM Key",
      rpmLimit: 2,
    },
    201,
  )
  const rpmId: string = rpmCreated.key.id
  const rpmSecret: string = rpmCreated.secret
  assert.equal((await chat("gpt-5-mini", { authorization: `Bearer ${rpmSecret}` })).status, 200)
  assert.equal((await chat("gpt-5-mini", { authorization: `Bearer ${rpmSecret}` })).status, 200)
  assert.equal((await chat("gpt-5-mini", { authorization: `Bearer ${rpmSecret}` })).status, 429)

  // 12. Enforcement modes (`optional` and `required`)
  const optSettings = await manageKeys({ action: "settings", enforcement: "optional" })
  assert.equal(optSettings.settings.enforcement, "optional")
  assert.equal((await chat("gpt-5-mini", { authorization: "Bearer random-key" })).status, 200)
  assert.equal(
    (await chat("gpt-5-mini", { authorization: "Bearer vr_111111111111111111111111111111111111111111111111" })).status,
    401,
  )
  await manageKeys({ action: "toggle", id: devId, enabled: false })
  assert.equal((await chat("gpt-5-mini", { authorization: `Bearer ${secret2}` })).status, 401)

  await manageKeys({ action: "delete", id: devId })
  await manageKeys({ action: "delete", id: rpmId })
  const reqSettings = await manageKeys({ action: "settings", enforcement: "required" })
  assert.equal(reqSettings.settings.enforcement, "required")
  assert.equal((await getState()).apiKeys.length, 0)
  assert.equal((await chat("gpt-5-mini", { authorization: "Bearer random-key" })).status, 401)

  // 13. Persistence across restart
  const persistCreated = await manageKeys(
    {
      action: "create",
      name: "Persist Key",
      note: "Survives restart",
      allowedModels: ["gpt-5-mini"],
    },
    201,
  )
  const persistId: string = persistCreated.key.id
  const persistSecret: string = persistCreated.secret
  const preRestartOk = await chat("gpt-5-mini", { authorization: `Bearer ${persistSecret}` })
  assert.equal(preRestartOk.status, 200)
  await waitForKey(persistId, (k) => k.requests === 1, "pre-restart usage recorded")

  child.kill()
  await child.exited
  child = start()
  await waitReady(child)

  const afterRestartState = await getState()
  assert.equal(afterRestartState.apiKeySettings.enforcement, "required")
  const persistedKey = afterRestartState.apiKeys.find((k: any) => k.id === persistId)
  assert.ok(persistedKey, "Persisted key missing after restart")
  assert.equal(persistedKey.name, "Persist Key")
  assert.equal(persistedKey.note, "Survives restart")
  assert.equal(persistedKey.requests, 1)
  assert.equal(persistedKey.hasSecret, true)
  assert.equal(JSON.stringify(afterRestartState).includes(persistSecret), false)
  assert.equal((await manageKeys({ action: "reveal", id: persistId })).secret, persistSecret)
  assert.equal((await chat("gpt-5-mini", { authorization: `Bearer ${persistSecret}` })).status, 200)
  assert.equal((await chat("o3-pro", { authorization: `Bearer ${persistSecret}` })).status, 403)
  assert.equal((await chat("gpt-5-mini", { authorization: "Bearer random-key" })).status, 401)

  console.log("Passed managed API keys end-to-end integration checks")
} finally {
  child.kill()
  await child.exited
  mock.stop(true)
  mockPrices.stop(true)
  await Bun.$`rm -rf ${home}`
}
