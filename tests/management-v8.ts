import { strict as assert } from "node:assert"
import { mkdirSync } from "node:fs"
import http from "node:http"
import { join } from "node:path"

const root = (await Bun.$`mktemp -d`.text()).trim()
const codexHome = join(root, "codex-default")
const claudeHome = join(root, "claude-default")
mkdirSync(codexHome, { recursive: true })
mkdirSync(claudeHome, { recursive: true })

const port = 18747
const host = `http://127.0.0.1:${port}`
const mgmtToken = "mgmt-v8-secret-token"
const admin = { "x-viberouter": "dashboard", "content-type": "application/json" }
const mgmtHeaders = { "x-management-key": mgmtToken, "content-type": "application/json" }
const relay = {
  authorization: "Bearer client-token",
  "x-viberouter-token": mgmtToken,
  "content-type": "application/json",
}

const SECRETS = [
  "sk-openai-ultra-secret-999",
  "sk-ant-api-ultra-secret-888",
  "codex-oauth-access-secret-777",
  "codex-oauth-refresh-secret-666",
  "claude-oauth-access-secret-555",
  "claude-oauth-refresh-secret-444",
  "acp-env-ultra-secret-333",
]

let mock429 = false
const mock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path.endsWith("/models")) {
      return Response.json({ data: [{ id: "v8-test-model" }] })
    }
    if (mock429) {
      return new Response(JSON.stringify({ error: { message: "slow down" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "10" },
      })
    }
    return Response.json({
      id: "chat-v8",
      choices: [{ index: 0, message: { role: "assistant", content: "v8-ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 1 },
    })
  },
})

const rawHostRequest = (path: string, customHost: string, headers: Record<string, string>) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: { ...headers, Host: customHost },
      },
      res => {
        const chunks: Buffer[] = []
        res.on("data", chunk => chunks.push(chunk))
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        )
      },
    )
    req.on("error", reject)
    req.end()
  })

const assertNoSecrets = (body: string, endpoint: string) => {
  for (const secret of SECRETS) {
    assert.ok(!body.includes(secret), `Secret leaked in ${endpoint}: ${secret}`)
  }
  assert.ok(!body.includes(mgmtToken), `Management token leaked in ${endpoint}`)
}

const edit = async (body: object) => {
  const res = await fetch(`${host}/api/edit`, {
    method: "POST",
    headers: admin,
    body: JSON.stringify(body),
  })
  assert.equal(res.status, 204, await res.text())
}

// Seed secret-bearing Codex and Claude credentials BEFORE spawning so startup monitors see them
await Bun.write(
  join(codexHome, "auth.json"),
  JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: "codex-oauth-access-secret-777",
      refresh_token: "codex-oauth-refresh-secret-666",
      account_id: "acct-v8",
    },
  }),
)
await Bun.write(
  join(codexHome, "models_cache.json"),
  JSON.stringify({ models: [{ slug: "codex-v8-model", visibility: "list" }] }),
)
await Bun.write(
  join(claudeHome, ".credentials.json"),
  JSON.stringify({
    claudeAiOauth: {
      accessToken: "claude-oauth-access-secret-555",
      refreshToken: "claude-oauth-refresh-secret-444",
      expiresAt: Date.now() + 24 * 3_600_000,
      email: "v8@example.com",
    },
  }),
)

const child = Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"], {
  env: {
    ...process.env,
    HOME: root,
    PATH: `${root}:/usr/bin:/bin`,
    VIBEROUTER_HOME: root,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeHome,
    VIBEROUTER_PORT: String(port),
    VIBEROUTER_TOKEN: mgmtToken,
    VIBEROUTER_PRICES_URL: "",
  },
  stdout: "pipe",
  stderr: "inherit",
})

try {
  await child.stdout.getReader().read()

  // Add API endpoints & ACP endpoint with acp_env secret
  await edit({
    action: "add",
    provider: "openai",
    label: "OpenAI Secret",
    url: `${mock.url.origin}/openai/v1`,
    api_key: "sk-openai-ultra-secret-999",
  })
  await edit({
    action: "add",
    provider: "anthropic",
    label: "Anthropic Secret",
    url: `${mock.url.origin}/anthropic/v1`,
    api_key: "sk-ant-api-ultra-secret-888",
  })
  await edit({
    action: "add",
    provider: "acp",
    label: "ACP Secret",
    url: "echo",
    acp_env: { SUPER_SECRET_KEY: "acp-env-ultra-secret-333" },
  })
  await edit({ action: "priorities", priorities: { codex: true, claude: true } })

  const st0 = await (await fetch(`${host}/api/state`, { headers: admin })).json()
  for (let i = 0; i < 100; i++) {
    const s = await (await fetch(`${host}/api/state`, { headers: admin })).json()
    if (s.rules.filter((r: any) => r.catalog).length >= 2) break
    await Bun.sleep(50)
  }
  const openaiId: string = st0.connections.find((c: any) => c.label === "OpenAI Secret").id

  // 1. 401 without valid management token across all /v8/management/* routes
  const getRoutes = [
    "/v8/management/status",
    "/v8/management/auth-files",
    "/v8/management/auth-files/models",
    "/v8/management/scheduler",
    "/v8/management/cooldowns",
    "/v8/management/sessions",
    "/v8/management/decisions",
    "/v8/management/plugins",
  ]
  for (const path of getRoutes) {
    const noTok = await fetch(`${host}${path}`)
    assert.equal(noTok.status, 401, `Expected 401 without token on ${path}, got ${noTok.status}`)
    const badTok = await fetch(`${host}${path}`, {
      headers: { "x-management-key": "wrong-token" },
    })
    assert.equal(badTok.status, 401, `Expected 401 with bad token on ${path}, got ${badTok.status}`)
  }
  const badPatch = await fetch(`${host}/v8/management/scheduler`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ strategy: "round_robin" }),
  })
  assert.equal(badPatch.status, 401)
  const badDel = await fetch(`${host}/v8/management/cooldowns/codex`, { method: "DELETE" })
  assert.equal(badDel.status, 401)

  // 2. 403 on untrusted Host header
  const untrusted = await rawHostRequest("/v8/management/status", "evil.example:18747", {
    "x-management-key": mgmtToken,
  })
  assert.equal(untrusted.status, 403, `Expected 403 for untrusted Host, got ${untrusted.status}`)

  // 3. Generate real session, decision, and cooldown state
  const okChat = await fetch(`${host}/v1/chat/completions`, {
    method: "POST",
    headers: { ...relay, "x-session-id": "v8-session-1" },
    body: JSON.stringify({
      model: "v8-test-model",
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  assert.equal(okChat.status, 200, await okChat.text())

  mock429 = true
  const cdChat = await fetch(`${host}/v1/chat/completions`, {
    method: "POST",
    headers: { ...relay, "x-session-id": "v8-session-2" },
    body: JSON.stringify({
      model: "v8-test-model",
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  assert.equal(cdChat.status, 429)
  mock429 = false

  // 4. Verify every GET /v8/management/* endpoint + zero secret leakage
  const statusText = await (
    await fetch(`${host}/v8/management/status`, { headers: mgmtHeaders })
  ).text()
  assertNoSecrets(statusText, "/v8/management/status")
  const statusJson = JSON.parse(statusText)
  assert.ok(statusJson.version)
  assert.ok(statusJson.accounts >= 2)
  assert.equal(statusJson.endpoints, 3)
  assert.ok(statusJson.active_sessions >= 1)
  assert.ok(statusJson.cooling_targets >= 1)

  const authFilesText = await (
    await fetch(`${host}/v8/management/auth-files`, { headers: mgmtHeaders })
  ).text()
  assertNoSecrets(authFilesText, "/v8/management/auth-files")
  const authFilesJson = JSON.parse(authFilesText)
  const codexFile = authFilesJson.files.find((f: any) => f.id === "codex")
  const claudeFile = authFilesJson.files.find((f: any) => f.id === "claude")
  assert.ok(codexFile?.has_credentials, "Expected codex has_credentials=true")
  assert.equal(codexFile?.models_count, 1)
  assert.ok(claudeFile?.has_credentials, "Expected claude has_credentials=true")
  assert.equal(claudeFile?.email, "v8@example.com")

  const modelsAllText = await (
    await fetch(`${host}/v8/management/auth-files/models`, { headers: mgmtHeaders })
  ).text()
  assertNoSecrets(modelsAllText, "/v8/management/auth-files/models")
  const modelsAll = JSON.parse(modelsAllText)
  assert.deepEqual(modelsAll.accounts.codex, ["codex-v8-model"])
  assert.ok(modelsAll.accounts.claude.includes("claude-sonnet-4-6"))

  const modelsOne = await (
    await fetch(`${host}/v8/management/auth-files/models?id=codex`, { headers: mgmtHeaders })
  ).json()
  assert.deepEqual(Object.keys(modelsOne.accounts), ["codex"])

  const modelsMissing = await fetch(`${host}/v8/management/auth-files/models?id=no-such-id`, {
    headers: mgmtHeaders,
  })
  assert.equal(modelsMissing.status, 404)

  // 5. GET/PATCH /v8/management/scheduler
  const schedBeforeText = await (
    await fetch(`${host}/v8/management/scheduler`, { headers: mgmtHeaders })
  ).text()
  assertNoSecrets(schedBeforeText, "/v8/management/scheduler")
  const schedBefore = JSON.parse(schedBeforeText)
  assert.ok(schedBefore.strategy)

  const badField = await fetch(`${host}/v8/management/scheduler`, {
    method: "PATCH",
    headers: mgmtHeaders,
    body: JSON.stringify({ unknownField: true }),
  })
  assert.equal(badField.status, 400)

  const patchedRes = await fetch(`${host}/v8/management/scheduler`, {
    method: "PATCH",
    headers: mgmtHeaders,
    body: JSON.stringify({
      strategy: "round_robin",
      shadow: { enabled: true, strategy: "fill_first" },
    }),
  })
  assert.equal(patchedRes.status, 200)
  const patchedText = await patchedRes.text()
  assertNoSecrets(patchedText, "PATCH /v8/management/scheduler")
  const patched = JSON.parse(patchedText)
  assert.equal(patched.strategy, "round_robin")
  assert.equal(patched.shadow.enabled, true)

  const statusAfter = await (
    await fetch(`${host}/v8/management/status`, { headers: mgmtHeaders })
  ).json()
  assert.equal(statusAfter.scheduler_strategy, "round_robin")
  assert.equal(statusAfter.shadow_mode, true)

  // 6. GET/DELETE /v8/management/cooldowns
  const cooldownsText = await (
    await fetch(`${host}/v8/management/cooldowns`, { headers: mgmtHeaders })
  ).text()
  assertNoSecrets(cooldownsText, "/v8/management/cooldowns")
  const cooldownsJson = JSON.parse(cooldownsText)
  assert.ok(
    cooldownsJson.cooldowns.some((c: any) => c.id === openaiId),
    `Expected cooldown for ${openaiId}, got ${cooldownsText}`,
  )
  const delOk = await fetch(`${host}/v8/management/cooldowns/${encodeURIComponent(openaiId)}`, {
    method: "DELETE",
    headers: mgmtHeaders,
  })
  assert.equal(delOk.status, 204)
  const delAgain = await fetch(`${host}/v8/management/cooldowns/${encodeURIComponent(openaiId)}`, {
    method: "DELETE",
    headers: mgmtHeaders,
  })
  assert.equal(delAgain.status, 404)

  // 7. GET /v8/management/sessions
  const sessionsText = await (
    await fetch(`${host}/v8/management/sessions`, { headers: mgmtHeaders })
  ).text()
  assertNoSecrets(sessionsText, "/v8/management/sessions")
  const sessionsJson = JSON.parse(sessionsText)
  assert.ok(sessionsJson.sessions.some((s: any) => s.session_id === "v8-session-1"))

  // 8. GET /v8/management/decisions
  const decisionsText = await (
    await fetch(`${host}/v8/management/decisions?limit=5`, { headers: mgmtHeaders })
  ).text()
  assertNoSecrets(decisionsText, "/v8/management/decisions")
  const decisionsJson = JSON.parse(decisionsText)
  assert.ok(decisionsJson.decisions.length >= 1 && decisionsJson.decisions.length <= 5)

  // 9. GET /v8/management/plugins
  const pluginsText = await (
    await fetch(`${host}/v8/management/plugins`, { headers: mgmtHeaders })
  ).text()
  assertNoSecrets(pluginsText, "/v8/management/plugins")
  const pluginsJson = JSON.parse(pluginsText)
  assert.ok(Array.isArray(pluginsJson.executors))
  assert.ok(pluginsJson.executors.length >= 1)

  console.log(
    "Passed v8 management API integration test (401/403 auth & host checks, all endpoints, scheduler patch, cooldown delete, zero secret leakage)",
  )
} finally {
  child.kill()
  await child.exited
  mock.stop(true)
  await Bun.$`rm -rf ${root}`
}
