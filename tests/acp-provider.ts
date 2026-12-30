import { createServer, type AddressInfo } from "node:net"

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message)
}

async function expectStatus(res: Response, expected: number, context: string) {
  if (res.status !== expected) {
    throw Error(`${context}: expected ${expected}, got ${res.status}: ${await res.text()}`)
  }
}

const near = (a: number | undefined, b: number, tolerance = 0.05) =>
  typeof a === "number" && Number.isFinite(a) && Math.abs(a - b) <= tolerance

type StateConnection = {
  id: string
  provider: string
  label: string
  url: string
  acp_args?: string[]
  acpEnvNames?: string[]
}

type StateBucket = {
  id?: string
  kind?: string
  window: string
  remaining_fraction?: number | null
  reset_time?: string | null
}

type StateGroup = {
  name: string
  buckets: StateBucket[]
}

type ApiState = {
  connections: StateConnection[]
  codex: Record<string, string>
  accountGroups: Record<string, StateGroup[]>
}

type QuotaWindow = {
  id: string
  kind: string
  label: string
  usedPercent: number
  resetsAt?: string
}

type QuotaAccount = {
  id: string
  label: string
  windows: QuotaWindow[]
}

type QuotaResponse = {
  version: number
  accounts: QuotaAccount[]
}

const DASHBOARD = { "x-viberouter": "dashboard" }
const DASHBOARD_JSON = { "x-viberouter": "dashboard", "content-type": "application/json" }
const RELAY_HEADERS = {
  authorization: "Bearer test-key",
  "content-type": "application/json",
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null
      server.close(err => {
        if (err) reject(err)
        else if (!addr) reject(Error("Failed to allocate ephemeral port"))
        else resolve(addr.port)
      })
    })
  })
}

async function startServer(env: Record<string, string>) {
  const bin = process.env.VR_BIN ?? "target/release/viberouter"
  const child = Bun.spawn([bin], { env, stdout: "pipe", stderr: "inherit" })
  const { done } = await child.stdout.getReader().read()
  check(!done, "Server failed to start")
  return child
}

async function fetchState(baseUrl: string): Promise<ApiState> {
  const res = await fetch(`${baseUrl}/api/state`, { headers: DASHBOARD })
  check(res.status === 200, `GET /api/state expected 200, got ${res.status}`)
  return (await res.json()) as ApiState
}

async function waitForAcpReady(baseUrl: string, id: string) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const state = await fetchState(baseUrl)
    const groups = state.accountGroups?.[id]
    if (Array.isArray(groups) && groups.length > 0 && state.codex?.[id] === "Monitoring") {
      return state
    }
    await Bun.sleep(100)
  }
  throw Error(`Timed out waiting for ACP endpoint ${id} to report Monitoring status and usage`)
}

function parseSseEvents(raw: string): Array<{ event?: string; data: string }> {
  const events: Array<{ event?: string; data: string }> = []
  for (const block of raw.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue
    let event: string | undefined
    const dataLines: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim()
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length > 0) events.push({ event, data: dataLines.join("\n") })
  }
  return events
}

const mockAcpSource = `
import readline from "node:readline"

let selectedModel = "mock-alpha"
let nextId = 1000
const pending = new Map<number, (msg: any) => void>()

function send(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\\n")
}

function requestClient(method: string, params: unknown): Promise<any> {
  const id = nextId++
  return new Promise(resolve => {
    pending.set(id, resolve)
    send({ jsonrpc: "2.0", id, method, params })
  })
}

function extractPromptText(params: any): string {
  const prompt = params?.prompt
  if (!Array.isArray(prompt)) return ""
  return prompt
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\\n")
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

async function handleMessage(msg: any) {
  if (msg && msg.id !== undefined && msg.method === undefined) {
    const resolver = pending.get(msg.id)
    if (resolver) {
      pending.delete(msg.id)
      resolver(msg)
    }
    return
  }

  const { id, method, params } = msg ?? {}
  if (method === "initialize") {
    if (process.env.MOCK_ACP_ERROR) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: process.env.MOCK_ACP_ERROR } })
      return
    }
    if (!process.argv.includes("--flag")) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Missing expected --flag argument" },
      })
      return
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        _meta: {
          t3code: {
            usageLimits: {
              windows: [
                {
                  id: "personal-credit",
                  kind: "other",
                  label: "Personal credit · 500.00 left · expires 23 Apr 2027",
                  usedPercent: 25,
                },
              ],
            },
          },
          mockArgv: process.argv.slice(2),
          mockEnv: process.env.MOCK_ACP_TAG ?? "",
        },
      },
    })
    return
  }

  if (method === "session/new") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "sess-1",
        models: {
          availableModels: [{ modelId: "mock-alpha", name: "Mock Alpha" }],
        },
        configOptions: [
          {
            id: "model",
            options: [
              { value: "mock-alpha", name: "Mock Alpha" },
              { value: "mock-beta", name: "Mock Beta" },
            ],
          },
        ],
      },
    })
    return
  }

  if (method === "session/set_mode") {
    send({ jsonrpc: "2.0", id, result: {} })
    return
  }

  if (method === "session/set_config_option") {
    if (params?.configId === "model" && typeof params?.value === "string") {
      selectedModel = params.value
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: [
          {
            id: "model",
            currentValue: selectedModel,
            options: [
              { value: "mock-alpha", name: "Mock Alpha" },
              { value: "mock-beta", name: "Mock Beta" },
            ],
          },
        ],
      },
    })
    return
  }

  if (method === "session/set_model") {
    if (typeof params?.modelId === "string") {
      selectedModel = params.modelId
    }
    send({ jsonrpc: "2.0", id, result: {} })
    return
  }

  if (method === "session/prompt") {
    const promptText = extractPromptText(params)
    if (promptText.toLowerCase().includes("pong")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params?.sessionId ?? "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "pong" },
          },
        },
      })
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
      return
    }

    const permissionReply = await requestClient("session/request_permission", {
      sessionId: params?.sessionId ?? "sess-1",
      toolCall: { title: "Mock permission check" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    })
    const outcome = permissionReply?.result?.outcome?.outcome
    if (outcome !== "cancelled") {
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: \`Expected permission outcome cancelled, got \${JSON.stringify(permissionReply)}\`,
        },
      })
      return
    }

    const tag = process.env.MOCK_ACP_TAG ?? ""
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params?.sessionId ?? "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello from " },
        },
      },
    })
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params?.sessionId ?? "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: \`\${selectedModel} \${tag}\` },
        },
      },
    })
    send({
      jsonrpc: "2.0",
      id,
      result: {
        stopReason: "end_turn",
        usage: { input_tokens: 12, output_tokens: 5 },
      },
    })
    return
  }

  if (id !== undefined) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: \`Unsupported method: \${method}\` },
    })
  }
}

rl.on("line", line => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg: any
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }
  void handleMessage(msg)
})
`

const root = (await Bun.$`mktemp -d`.text()).trim()
const mockTs = `${root}/mock-acp.ts`
const mockScript = `${root}/mock-acp`
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`

await Bun.write(mockTs, mockAcpSource)
await Bun.write(mockScript, `#!/bin/sh\nexec "${process.execPath}" "${mockTs}" "$@"\n`)
await Bun.$`chmod +x ${mockScript}`

const serverEnv = {
  HOME: root,
  XDG_CONFIG_HOME: `${root}/.config`,
  VIBEROUTER_HOME: root,
  PATH: `${root}:/usr/bin:/bin`,
  VIBEROUTER_PORT: String(port),
  VIBEROUTER_PRICES_URL: "",
}
let child = await startServer(serverEnv)
const configPath = `${root}/config.json`

async function restart() {
  child.kill()
  await child.exited
  child = await startServer(serverEnv)
}

async function checkProtected(state: ApiState, value: string) {
  const disk = await Bun.file(configPath).text()
  check(!disk.includes(value) && !disk.includes('"acp_env"'), "Found plaintext ACP variables on disk")
  check(JSON.parse(disk).encrypted_keys, "Missing encrypted credentials")
  check(!JSON.stringify(state).includes(value), "Dashboard exposed an ACP variable value")
}

try {
  // 1. Add ACP agent via POST /api/edit
  const addRes = await fetch(`${baseUrl}/api/edit`, {
    method: "POST",
    headers: DASHBOARD_JSON,
    body: JSON.stringify({
      action: "add",
      provider: "acp",
      label: "Mock ACP",
      url: mockScript,
      acp_args: ["--flag"],
      acp_env: { MOCK_ACP_TAG: "env-ok" },
    }),
  })
  await expectStatus(addRes, 204, "POST /api/edit add")

  const initialState = await fetchState(baseUrl)
  const conn = initialState.connections.find(c => c.provider === "acp" && c.label === "Mock ACP")
  check(conn, "Added ACP connection missing from /api/state")
  check(conn.url === mockScript, `Expected ACP command url ${mockScript}, got ${conn.url}`)
  check(JSON.stringify(conn.acp_args) === JSON.stringify(["--flag"]), "acp_args not persisted")
  check(conn.acpEnvNames?.join() === "MOCK_ACP_TAG", "Missing saved variable name")
  await checkProtected(initialState, "env-ok")
  const id = conn.id

  async function editAgent(changes: object, status = 204) {
    const res = await fetch(`${baseUrl}/api/edit`, {
      method: "POST",
      headers: DASHBOARD_JSON,
      body: JSON.stringify({ action: "update", id, label: "Mock ACP", url: mockScript, ...changes }),
    })
    await expectStatus(res, status, "Edit ACP variables")
  }

  await restart()
  await editAgent({ acp_env: { MOCK_ACP_TAG: null, EXTRA: "extra-value" } })
  await editAgent({ acp_env: { MOCK_ACP_TAG: null } })
  await editAgent({ acp_env: { MISSING: null } }, 400)
  await editAgent({ url: "/bin/false", acp_env: { MOCK_ACP_TAG: null } }, 400)
  await editAgent({ acp_args: ["--different"] }, 400)
  await editAgent({})
  await restart()
  const restored = await fetchState(baseUrl)
  await checkProtected(restored, "env-ok")
  check(restored.connections.find(c => c.id === id)?.acpEnvNames?.join() === "MOCK_ACP_TAG", "Unexpected variables after restart")

  // 2. Poll GET /api/state until monitoring reports usage limits
  const readyState = await waitForAcpReady(baseUrl, id)
  const groups = readyState.accountGroups[id]
  check(groups?.length === 1, `Expected 1 usage group for ${id}, got ${groups?.length}`)
  const bucket = groups[0].buckets[0]
  check(bucket && bucket.id === "personal-credit", "Missing personal-credit bucket in /api/state")
  check(bucket.kind === "other", `Expected bucket kind other, got ${bucket.kind}`)
  check(near(bucket.remaining_fraction ?? undefined, 0.75, 0.001), `Expected remaining_fraction 0.75, got ${bucket.remaining_fraction}`)
  check(bucket.window.includes("500.00 left"), `Unexpected bucket window label: ${bucket.window}`)

  // 3. Verify GET /quota.json and GET /quota.json?provider=acp
  for (const path of ["/quota.json", "/quota.json?provider=acp"]) {
    const quotaRes = await fetch(`${baseUrl}${path}`)
    check(quotaRes.status === 200, `GET ${path} expected 200, got ${quotaRes.status}`)
    const quota = (await quotaRes.json()) as QuotaResponse
    check(quota.version === 1, `${path}: version must be 1`)
    const acc = quota.accounts.find(a => a.id === id)
    check(acc, `${path}: missing ACP account ${id}`)
    check(acc.label === "ACP · Mock ACP", `${path}: expected label "ACP · Mock ACP", got "${acc.label}"`)
    if (path.includes("provider=acp")) {
      check(quota.accounts.length === 1, `${path}: expected only 1 ACP account, got ${quota.accounts.length}`)
    }
    const win = acc.windows.find(w => w.id === "personal-credit")
    check(win, `${path}: missing personal-credit window`)
    check(win.kind === "other", `${path}: expected kind "other", got "${win.kind}"`)
    check(near(win.usedPercent, 25), `${path}: expected usedPercent 25, got ${win.usedPercent}`)
    check(win.label.includes("500.00 left"), `${path}: expected label containing "500.00 left", got "${win.label}"`)
  }

  // 4. Verify GET /api/models/{id}
  const modelsRes = await fetch(`${baseUrl}/api/models/${encodeURIComponent(id)}`, { headers: DASHBOARD })
  check(modelsRes.status === 200, `GET /api/models/${id} expected 200, got ${modelsRes.status}`)
  const modelsPayload = (await modelsRes.json()) as { models: Array<{ id: string }> }
  const modelIds = modelsPayload.models.map(m => m.id)
  check(modelIds.includes("mock-alpha") && modelIds.includes("mock-beta"), `Expected mock-alpha and mock-beta, got ${JSON.stringify(modelIds)}`)

  // 5. Verify POST /api/models/{id}/test
  const probeRes = await fetch(`${baseUrl}/api/models/${encodeURIComponent(id)}/test`, {
    method: "POST",
    headers: DASHBOARD_JSON,
    body: JSON.stringify({ model: "mock-alpha" }),
  })
  await expectStatus(probeRes, 200, `POST /api/models/${id}/test`)
  const probePayload = (await probeRes.json()) as { ms?: unknown }
  check(typeof probePayload.ms === "number" && Number.isFinite(probePayload.ms), `Expected numeric ms, got ${JSON.stringify(probePayload)}`)

  // 6. Verify GET /v1/models and GET /claude/v1/models
  for (const path of ["/v1/models", "/claude/v1/models"]) {
    const res = await fetch(`${baseUrl}${path}`, { headers: { authorization: "Bearer test-key" } })
    check(res.status === 200, `GET ${path} expected 200, got ${res.status}`)
    const payload = (await res.json()) as { data: Array<{ id: string }> }
    const ids = payload.data.map(m => m.id)
    check(ids.includes("mock-alpha") && ids.includes("mock-beta"), `GET ${path} missing mock models: ${JSON.stringify(ids)}`)
  }

  // 7. Chat Completions (non-streaming and streaming)
  {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: RELAY_HEADERS,
      body: JSON.stringify({
        model: "mock-alpha",
        stream: false,
        messages: [{ role: "user", content: "Say hello" }],
      }),
    })
    await expectStatus(res, 200, "POST /v1/chat/completions non-stream")
    const data = (await res.json()) as any
    check(
      data?.choices?.[0]?.message?.content === "Hello from mock-alpha env-ok",
      `Unexpected chat completion content: ${JSON.stringify(data)}`,
    )
    check(data?.usage?.prompt_tokens === 12 && data?.usage?.completion_tokens === 5, `Unexpected chat usage: ${JSON.stringify(data?.usage)}`)

    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: RELAY_HEADERS,
      body: JSON.stringify({
        model: "mock-alpha",
        stream: true,
        messages: [{ role: "user", content: "Say hello" }],
      }),
    })
    check(streamRes.status === 200, `POST /v1/chat/completions stream expected 200, got ${streamRes.status}`)
    const events = parseSseEvents(await streamRes.text())
    check(events.some(e => e.data === "[DONE]"), "Chat stream missing [DONE]")
    const text = events
      .filter(e => e.data !== "[DONE]")
      .map(e => JSON.parse(e.data)?.choices?.[0]?.delta?.content ?? "")
      .join("")
    check(text === "Hello from mock-alpha env-ok", `Unexpected chat stream text: "${text}"`)
  }

  // 8. Responses API (non-streaming and streaming)
  {
    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: RELAY_HEADERS,
      body: JSON.stringify({
        model: "mock-beta",
        stream: false,
        input: "Say hello",
      }),
    })
    await expectStatus(res, 200, "POST /v1/responses non-stream")
    const data = (await res.json()) as any
    check(
      data?.output?.[0]?.content?.[0]?.text === "Hello from mock-beta env-ok",
      `Unexpected responses output: ${JSON.stringify(data)}`,
    )
    check(data?.usage?.input_tokens === 12 && data?.usage?.output_tokens === 5, `Unexpected responses usage: ${JSON.stringify(data?.usage)}`)

    const streamRes = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: RELAY_HEADERS,
      body: JSON.stringify({
        model: "mock-beta",
        stream: true,
        input: "Say hello",
      }),
    })
    check(streamRes.status === 200, `POST /v1/responses stream expected 200, got ${streamRes.status}`)
    const events = parseSseEvents(await streamRes.text())
    const text = events
      .filter(e => e.event === "response.output_text.delta")
      .map(e => JSON.parse(e.data)?.delta ?? "")
      .join("")
    check(text === "Hello from mock-beta env-ok", `Unexpected responses stream text: "${text}"`)
    const completed = events.find(e => e.event === "response.completed")
    check(completed, "Responses stream missing response.completed")
    const completedPayload = JSON.parse(completed.data)
    check(
      completedPayload?.response?.usage?.input_tokens === 12 &&
        completedPayload?.response?.usage?.output_tokens === 5,
      `Unexpected responses stream usage: ${JSON.stringify(completedPayload?.response?.usage)}`,
    )
  }

  // 9. Anthropic Messages API (non-streaming and streaming)
  {
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: RELAY_HEADERS,
      body: JSON.stringify({
        model: "mock-alpha",
        stream: false,
        max_tokens: 64,
        messages: [{ role: "user", content: "Say hello" }],
      }),
    })
    await expectStatus(res, 200, "POST /v1/messages non-stream")
    const data = (await res.json()) as any
    check(
      data?.content?.[0]?.text === "Hello from mock-alpha env-ok",
      `Unexpected messages content: ${JSON.stringify(data)}`,
    )
    check(data?.usage?.input_tokens === 12 && data?.usage?.output_tokens === 5, `Unexpected messages usage: ${JSON.stringify(data?.usage)}`)

    const streamRes = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: RELAY_HEADERS,
      body: JSON.stringify({
        model: "mock-alpha",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: "Say hello" }],
      }),
    })
    check(streamRes.status === 200, `POST /v1/messages stream expected 200, got ${streamRes.status}`)
    const events = parseSseEvents(await streamRes.text())
    const text = events
      .filter(e => e.event === "content_block_delta")
      .map(e => JSON.parse(e.data)?.delta?.text ?? "")
      .join("")
    check(text === "Hello from mock-alpha env-ok", `Unexpected messages stream text: "${text}"`)
    check(events.some(e => e.event === "message_stop"), "Messages stream missing message_stop")
    const msgDelta = events.find(e => e.event === "message_delta")
    check(msgDelta, "Messages stream missing message_delta")
    check(JSON.parse(msgDelta.data)?.usage?.output_tokens === 5, `Unexpected messages stream usage: ${msgDelta.data}`)
  }

  // 10. Update ACP agent and verify changes apply
  const updateRes = await fetch(`${baseUrl}/api/edit`, {
    method: "POST",
    headers: DASHBOARD_JSON,
    body: JSON.stringify({
      action: "update",
      id,
      provider: "acp",
      label: "Mock ACP Updated",
      url: mockScript,
      acp_args: ["--flag", "--updated"],
      acp_env: { MOCK_ACP_TAG: "env-updated" },
    }),
  })
  await expectStatus(updateRes, 204, "POST /api/edit update")

  const updatedState = await fetchState(baseUrl)
  const updatedConn = updatedState.connections.find(c => c.id === id)
  check(updatedConn, "Updated ACP connection missing from /api/state")
  check(updatedConn.label === "Mock ACP Updated", `Expected updated label, got "${updatedConn.label}"`)
  check(JSON.stringify(updatedConn.acp_args) === JSON.stringify(["--flag", "--updated"]), "Updated acp_args mismatch")
  check(updatedConn.acpEnvNames?.join() === "MOCK_ACP_TAG", "Missing updated variable name")
  await checkProtected(updatedState, "env-updated")

  const postUpdateChat = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: RELAY_HEADERS,
    body: JSON.stringify({
      model: "mock-alpha",
      stream: false,
      messages: [{ role: "user", content: "After update" }],
    }),
  })
  check(postUpdateChat.status === 200, `Post-update chat expected 200, got ${postUpdateChat.status}`)
  const postUpdateBody = (await postUpdateChat.json()) as any
  check(
    postUpdateBody?.choices?.[0]?.message?.content === "Hello from mock-alpha env-updated",
    `Expected updated env tag in reply, got ${JSON.stringify(postUpdateBody)}`,
  )

  await editAgent({ acp_env: { MOCK_ACP_ERROR: "private-agent-diagnostic" } })
  const failed = await fetch(`${baseUrl}/api/models/${id}`, { headers: DASHBOARD })
  check(failed.status === 502, "Expected a failed agent initialization")
  check(!(await failed.text()).includes("private-agent-diagnostic"), "ACP error exposed a saved value")

  await editAgent({ acp_env: {} })
  check(!(await Bun.file(configPath).json()).encrypted_keys, "Clearing variables left encrypted data behind")

  // Simulate an older installation with plaintext variables and an encrypted proxy.
  const proxy = await fetch(`${baseUrl}/api/edit`, {
    method: "POST",
    headers: DASHBOARD_JSON,
    body: JSON.stringify({ action: "save-proxy", label: "Test proxy", url: "http://127.0.0.1:1" }),
  })
  await expectStatus(proxy, 204, "Save test proxy")
  child.kill()
  await child.exited
  const legacy = await Bun.file(configPath).json()
  check(legacy.encrypted_keys, "Expected an encrypted proxy before migration")
  legacy.connections.find((c: StateConnection) => c.id === id).acp_env = { MOCK_ACP_TAG: "legacy-value" }
  await Bun.write(configPath, JSON.stringify(legacy))
  child = await startServer(serverEnv)
  await checkProtected(await fetchState(baseUrl), "legacy-value")
  await restart()
  const migrated = await fetchState(baseUrl)
  check(migrated.connections.find(c => c.id === id)?.acpEnvNames?.join() === "MOCK_ACP_TAG", "Migration lost ACP variables")
  await editAgent({ acp_env: {} })
  check((await Bun.file(configPath).json()).encrypted_keys, "Migration lost the saved proxy credential")
  await editAgent({ acp_env: { MOCK_ACP_TAG: "after-migration" } })
  const removeProxy = await fetch(`${baseUrl}/api/edit`, {
    method: "POST",
    headers: DASHBOARD_JSON,
    body: JSON.stringify({ action: "delete-proxy", id: legacy.saved_proxies[0].id }),
  })
  await expectStatus(removeProxy, 204, "Remove test proxy")
  await checkProtected(await fetchState(baseUrl), "after-migration")

  // 11. Delete ACP agent and verify cleanup
  const deleteRes = await fetch(`${baseUrl}/api/edit`, {
    method: "POST",
    headers: DASHBOARD_JSON,
    body: JSON.stringify({ action: "delete", id }),
  })
  await expectStatus(deleteRes, 204, "POST /api/edit delete")

  check(!(await Bun.file(configPath).json()).encrypted_keys, "Deleted ACP endpoint left encrypted variables behind")
  const finalState = await fetchState(baseUrl)
  check(!finalState.connections.some(c => c.id === id), "Deleted ACP connection still in /api/state connections")
  check(!(id in finalState.accountGroups), "Deleted ACP usage group still in /api/state accountGroups")
  check(!(id in finalState.codex), "Deleted ACP status still in /api/state codex map")

  const finalQuotaRes = await fetch(`${baseUrl}/quota.json?provider=acp`)
  check(finalQuotaRes.status === 200, `Final GET /quota.json?provider=acp expected 200, got ${finalQuotaRes.status}`)
  const finalQuota = (await finalQuotaRes.json()) as QuotaResponse
  check(finalQuota.accounts.length === 0, `Expected 0 ACP accounts after delete, got ${finalQuota.accounts.length}`)
} finally {
  child.kill()
  await child.exited
  await Bun.$`rm -rf ${root}`
}

console.log("Passed ACP provider integration test (monitoring, quota.json, models, probe, chat/responses/messages relay, permission cancellation, update and delete)")
