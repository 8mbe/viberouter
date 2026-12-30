function check(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)
  return port
}

const apiKey = "super-secret-probe-key-12345"
const seenOpenAI: { path: string; ua: string; model: string; auth: string }[] = []
const seenAnthropic: { path: string; ua: string; model: string }[] = []

const openaiStub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      return Response.json({ data: [] })
    }
    const body = await req.json() as { model?: string }
    const model = body.model ?? ""
    const ua = req.headers.get("user-agent") ?? ""
    const auth = req.headers.get("authorization") ?? ""
    seenOpenAI.push({ path: url.pathname, ua, model, auth })

    if (url.pathname === "/v1/chat/completions") {
      return Response.json({
        id: "chatcmpl_1",
        choices: [{ message: { role: "assistant", content: "pong" } }],
      })
    }
    if (model === "missing-model") {
      return Response.json(
        { error: { message: `Model not found: ${model} (key=${apiKey})` } },
        { status: 404 },
      )
    }
    const sse = [
      "event: response.created",
      `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress" } })}`,
      "",
      "event: response.output_item.added",
      `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } })}`,
      "",
      "event: response.output_text.delta",
      `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "pong" })}`,
      "",
      "event: response.output_item.done",
      `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "pong" }] } })}`,
      "",
      "event: response.completed",
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } })}`,
      "",
      "",
    ].join("\n")
    return new Response(sse, { headers: { "content-type": "text/event-stream" } })
  },
})

const anthropicStub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      return Response.json({ data: [] })
    }
    const body = await req.json() as { model?: string }
    seenAnthropic.push({
      path: url.pathname,
      ua: req.headers.get("user-agent") ?? "",
      model: body.model ?? "",
    })
    return Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: body.model ?? "claude-test",
      content: [{ type: "text", text: "pong" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 5, output_tokens: 1 },
    })
  },
})

const dir = (await Bun.$`mktemp -d`.text()).trim()
const port = freePort()
const host = `http://127.0.0.1:${port}`
const env = {
  ...process.env,
  CODEX_HOME: dir,
  VIBEROUTER_HOME: dir,
  VIBEROUTER_TOKEN: "model-test-cli-token",
  VIBEROUTER_PORT: String(port),
}
const dashHeaders = { "x-viberouter": "dashboard", "content-type": "application/json" }

const child = Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"], { env, stdout: "pipe", stderr: "inherit" })
try {
  const reader = child.stdout.getReader()
  const { done } = await reader.read()
  reader.releaseLock()
  check(!done, "Server startup failed")

  // 1. Verify defaults
  let state = await (await fetch(`${host}/api/state`, { headers: dashHeaders })).json() as {
    modelTestSettings: { useCli: boolean; concurrency: number }
    connections: { id: string; provider: string; label: string }[]
  }
  check(state.modelTestSettings.useCli === false, "Default useCli should be false")
  check(state.modelTestSettings.concurrency === 6, `Default concurrency should be 6, got ${state.modelTestSettings.concurrency}`)

  // 2. Reject invalid concurrency bounds
  for (const bad of [0, 17]) {
    const res = await fetch(`${host}/api/edit`, {
      method: "POST",
      headers: dashHeaders,
      body: JSON.stringify({ action: "model-test-settings", model_test_settings: { useCli: true, concurrency: bad } }),
    })
    check(res.status === 400, `Expected 400 for concurrency ${bad}, got ${res.status}`)
  }

  // 3. Enable real CLI mode with concurrency 10
  let res = await fetch(`${host}/api/edit`, {
    method: "POST",
    headers: dashHeaders,
    body: JSON.stringify({ action: "model-test-settings", model_test_settings: { useCli: true, concurrency: 10 } }),
  })
  check(res.status === 204, `Expected 204 saving model-test-settings, got ${res.status}`)

  // 4. Add OpenAI & Anthropic endpoints
  res = await fetch(`${host}/api/edit`, {
    method: "POST",
    headers: dashHeaders,
    body: JSON.stringify({ action: "add", provider: "openai", label: "StubOpenAI", url: `${openaiStub.url.origin}/v1`, api_key: apiKey }),
  })
  check(res.status === 204, `Add OpenAI failed: ${res.status}`)

  res = await fetch(`${host}/api/edit`, {
    method: "POST",
    headers: dashHeaders,
    body: JSON.stringify({ action: "add", provider: "anthropic", label: "StubAnthropic", url: anthropicStub.url.origin, api_key: apiKey }),
  })
  check(res.status === 204, `Add Anthropic failed: ${res.status}`)

  state = await (await fetch(`${host}/api/state`, { headers: dashHeaders })).json()
  check(state.modelTestSettings.useCli === true, "useCli should persist as true")
  check(state.modelTestSettings.concurrency === 10, "concurrency should persist as 10")
  const openaiId = state.connections.find(c => c.label === "StubOpenAI")!.id
  const anthropicId = state.connections.find(c => c.label === "StubAnthropic")!.id

  // 5. Parallel test 8 OpenAI models simultaneously via real Codex CLI
  const models = Array.from({ length: 8 }, (_, i) => `parallel-model-${i}`)
  const t0 = performance.now()
  const results = await Promise.all(
    models.map(async model => {
      const r = await fetch(`${host}/api/models/${encodeURIComponent(openaiId)}/test`, {
        method: "POST",
        headers: dashHeaders,
        body: JSON.stringify({ model }),
      })
      const body = await r.json()
      return { model, status: r.status, body }
    }),
  )
  const wallMs = Math.round(performance.now() - t0)
  for (const r of results) {
    check(r.status === 200, `Expected 200 for ${r.model}, got ${r.status}: ${JSON.stringify(r.body)}`)
    check(r.body.mode === "cli" && r.body.cli === "codex", `Expected codex CLI mode for ${r.model}: ${JSON.stringify(r.body)}`)
  }
  for (const model of models) {
    const req = seenOpenAI.find(r => r.model === model)
    check(req, `Stub never received request for ${model}`)
    check(req.path === "/v1/responses", `Expected /v1/responses, got ${req.path}`)
    check(req.ua.toLowerCase().includes("codex"), `Expected codex User-Agent, got ${req.ua}`)
    check(req.auth === `Bearer ${apiKey}`, `Expected Bearer auth header`)
  }
  console.log(`8 parallel Codex CLI model tests passed in ${wallMs}ms`)

  // 6. Verify error parsing & secret redaction
  const errRes = await fetch(`${host}/api/models/${encodeURIComponent(openaiId)}/test`, {
    method: "POST",
    headers: dashHeaders,
    body: JSON.stringify({ model: "missing-model" }),
  })
  const errJson = await errRes.json()
  check(errRes.status === 502, `Expected 502 for missing model, got ${errRes.status}`)
  check(errJson.status === 404, `Expected parsed HTTP status 404, got ${JSON.stringify(errJson)}`)
  check(!JSON.stringify(errJson).includes(apiKey), "API key leaked in CLI error response!")

  // 7. Verify per-request useCli=false override hits direct HTTP chat/completions
  const directRes = await fetch(`${host}/api/models/${encodeURIComponent(openaiId)}/test`, {
    method: "POST",
    headers: dashHeaders,
    body: JSON.stringify({ model: "direct-override-model", use_cli: false }),
  })
  check(directRes.status === 200, `Expected 200 for direct override, got ${directRes.status}`)
  check(
    seenOpenAI.some(r => r.model === "direct-override-model" && r.path === "/v1/chat/completions"),
    "Expected direct override to hit /v1/chat/completions",
  )

  // 8. Verify Anthropic endpoint uses real Claude CLI
  const anthRes = await fetch(`${host}/api/models/${encodeURIComponent(anthropicId)}/test`, {
    method: "POST",
    headers: dashHeaders,
    body: JSON.stringify({ model: "claude-test-model" }),
  })
  const anthBody = await anthRes.json()
  check(anthRes.status === 200, `Expected 200 for claude CLI test, got ${anthRes.status}: ${JSON.stringify(anthBody)}`)
  check(anthBody.mode === "cli" && anthBody.cli === "claude", `Expected claude CLI mode: ${JSON.stringify(anthBody)}`)
  const anthReq = seenAnthropic.find(r => r.model === "claude-test-model")
  check(anthReq && anthReq.ua.toLowerCase().includes("claude-cli"), `Expected claude-cli User-Agent, got ${anthReq?.ua}`)

  console.log("ALL model-test-cli integration assertions passed!")
} finally {
  child.kill()
  await child.exited
  openaiStub.stop(true)
  anthropicStub.stop(true)
  await Bun.$`rm -rf ${dir}`
}
