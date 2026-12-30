import { strict as assert } from "assert"

const home = (await Bun.$`mktemp -d`.text()).trim()
const port = 18779
const host = "http://127.0.0.1:" + port
const headers = { "x-viberouter": "dashboard", "content-type": "application/json" }

const seenAuth: string[] = []
let failKeys = new Set<string>()

const mockPrices = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    return Response.json({
      data: [
        {
          id: "openai/gpt-4o",
          pricing: { prompt: "0.01", completion: "0.02" },
        },
        {
          id: "anthropic/claude-3.5-sonnet",
          pricing: { prompt: "0.003", completion: "0.015" },
        },
      ],
    })
  },
})

const mock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const auth = req.headers.get("authorization") ?? req.headers.get("x-api-key") ?? ""
    const key = auth.replace(/^Bearer\s+/i, "")
    if (req.url.endsWith("/models")) {
      return Response.json({ data: [{ id: "gpt-4o" }, { id: "claude-3.5-sonnet" }] })
    }
    seenAuth.push(key)
    if (failKeys.has(key)) {
      return Response.json({ error: { message: "rate limited" } }, { status: 429 })
    }
    // 100 input ($1.00) + 50 output ($1.00) = $2.00 for gpt-4o at mock prices
    return Response.json({
      model: "gpt-4o",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    })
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
      VIBEROUTER_PRICES_URL: mockPrices.url.origin + "/api/v1/models",
    },
    stdout: "pipe",
    stderr: "inherit",
  })
}

async function post(path: string, body: object) {
  const res = await fetch(host + path, {
    method: "POST",
    headers: { ...headers, authorization: "Bearer local" },
    body: JSON.stringify(body),
  })
  assert.equal(res.ok, true, await res.text())
  return res
}

const edit = (body: object) => post("/api/edit", body)
const state = async () => (await (await fetch(host + "/api/state", { headers })).json()).connections
const quota = async () => (await (await fetch(host + "/quota.json", { headers })).json()).accounts

const child = start()
try {
  await child.stdout.getReader().read()
  const url = mock.url.origin

  // 1. Add OpenAI endpoint with two API keys and separate balances
  await edit({
    action: "add",
    provider: "openai",
    label: "MultiOpenAI",
    url,
    keys: [
      { label: "Primary", api_key: "sk-key-1", balance: 10 },
      { label: "Backup", api_key: "sk-key-2", balance: 20 },
    ],
  })

  const conns = await state()
  const ep = conns.find((c: any) => c.label === "MultiOpenAI")
  assert.ok(ep, "endpoint created")
  assert.equal(ep.hasKey, true)
  assert.equal(ep.apiKeyCount, 2)
  assert.equal(ep.apiKeyEntries.length, 2)
  assert.equal(ep.apiKeyEntries[0].label, "Primary")
  assert.equal(ep.apiKeyEntries[0].balance, 10)
  assert.equal(ep.apiKeyEntries[1].label, "Backup")
  assert.equal(ep.apiKeyEntries[1].balance, 20)

  const key1Id = ep.apiKeyEntries[0].id
  const key2Id = ep.apiKeyEntries[1].id

  // 2. First request uses Primary key and deducts only from Primary
  seenAuth.length = 0
  await post("/v1/chat/completions", { model: "gpt-4o", messages: [] })
  await edit({ action: "auto-price", id: ep.id })
  assert.deepEqual(seenAuth, ["sk-key-1"])

  const afterFirst = (await state()).find((c: any) => c.id === ep.id)
  assert.ok(Math.abs(afterFirst.apiKeyEntries[0].spent - 2) < 1e-6, "Primary spent $2")
  assert.equal(afterFirst.apiKeyEntries[1].spent, 0, "Backup untouched")

  // 3. /quota.json emits separate accounts per key balance
  const q1 = await quota()
  assert.equal(q1.length, 2)
  assert.equal(q1[0].label, "MultiOpenAI · Primary · $8.00 left")
  assert.ok(Math.abs(q1[0].windows[0].usedPercent - 20) < 1e-6)
  assert.equal(q1[1].label, "MultiOpenAI · Backup · $20.00 left")
  assert.equal(q1[1].windows[0].usedPercent, 0)

  // 4. Failover: when Primary returns 429, Backup is tried automatically
  seenAuth.length = 0
  failKeys = new Set(["sk-key-1"])
  await post("/v1/chat/completions", { model: "gpt-4o", messages: [] })
  failKeys.clear()
  assert.deepEqual(seenAuth, ["sk-key-1", "sk-key-2"])

  const afterFailover = (await state()).find((c: any) => c.id === ep.id)
  assert.ok(Math.abs(afterFailover.apiKeyEntries[0].spent - 2) < 1e-6, "Primary still $2")
  assert.ok(Math.abs(afterFailover.apiKeyEntries[1].spent - 2) < 1e-6, "Backup now $2")

  // 5. Exhausted Primary key (balance: 0) is skipped in favor of Backup
  await edit({
    action: "update",
    id: ep.id,
    label: "MultiOpenAI",
    url,
    keys: [
      { id: key1Id, label: "Primary", api_key: "", balance: 0, reset_balance: true },
      { id: key2Id, label: "Backup", api_key: "" },
    ],
  })
  seenAuth.length = 0
  await post("/v1/chat/completions", { model: "gpt-4o", messages: [] })
  assert.deepEqual(seenAuth, ["sk-key-2"], "exhausted Primary should be skipped")

  const afterExhausted = (await state()).find((c: any) => c.id === ep.id)
  assert.equal(afterExhausted.apiKeyEntries[0].balance, 0)
  assert.ok(Math.abs(afterExhausted.apiKeyEntries[1].spent - 4) < 1e-6, "Backup accumulated $4")

  // 6. Legacy single-key Anthropic endpoint can migrate to multiple keys seamlessly
  await edit({
    action: "add",
    provider: "anthropic",
    label: "LegacyAnthropic",
    url,
    api_key: "ant-key-1",
    balance: 5,
  })
  const ant = (await state()).find((c: any) => c.label === "LegacyAnthropic")
  assert.equal(ant.hasKey, true)
  assert.equal(ant.apiKeyCount, 1)

  await edit({
    action: "update",
    id: ant.id,
    label: "LegacyAnthropic",
    url,
    keys: [
      { id: "legacy", label: "Original", api_key: "" },
      { label: "Second", api_key: "ant-key-2", balance: 15 },
    ],
  })
  const antAfter = (await state()).find((c: any) => c.id === ant.id)
  assert.equal(antAfter.apiKeyCount, 2)
  assert.equal(antAfter.apiKeyEntries[0].label, "Original")
  assert.equal(antAfter.apiKeyEntries[0].hasKey, true)
  assert.equal(antAfter.apiKeyEntries[0].balance, 5)
  assert.equal(antAfter.apiKeyEntries[1].label, "Second")
  assert.equal(antAfter.apiKeyEntries[1].hasKey, true)
  assert.equal(antAfter.apiKeyEntries[1].balance, 15)

  console.log("Multi API key checks passed")
} finally {
  child.kill()
  await child.exited
  mock.stop(true)
  mockPrices.stop(true)
  await Bun.$`rm -rf ${home}`
}
