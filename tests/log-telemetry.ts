function check(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)
  return port
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const encoder = new TextEncoder()

function makeMockUpstream() {
  let cancelTimer: ReturnType<typeof setTimeout> | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/v1/models") {
        return Response.json({ data: [{ id: "mock-model", owned_by: "mock" }] })
      }

      if (url.pathname === "/v1/messages/count_tokens") {
        return Response.json({ input_tokens: 321 })
      }

      let body: any = {}
      try {
        body = await req.json()
      } catch {
        // leave empty
      }
      const model = String(body.model ?? "")

      if (url.pathname === "/v1/chat/completions") {
        if (model === "rate-limit-test") {
          return new Response(
            JSON.stringify({ error: { message: "Rate limit exceeded for model" } }),
            {
              status: 429,
              headers: { "content-type": "application/json" },
            },
          )
        }

        if (model === "non-stream-chat") {
          return Response.json({
            id: "chatcmpl-nonstream",
            object: "chat.completion",
            model: "non-stream-chat",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Truncated reply" },
                finish_reason: "length",
              },
            ],
            usage: {
              prompt_tokens: 60,
              completion_tokens: 30,
              total_tokens: 90,
            },
          })
        }

        if (model === "cancel-stream") {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: "chatcmpl-cancel",
                    object: "chat.completion.chunk",
                    model: "cancel-stream",
                    choices: [{ index: 0, delta: { content: "Partial" }, finish_reason: null }],
                  })}\n\n`,
                ),
              )
              // Stall long enough for the client to abort mid-stream; keep a safety timer to avoid leaking.
              cancelTimer = setTimeout(() => {
                try {
                  controller.close()
                } catch {
                  // already closed/cancelled
                }
              }, 10_000)
            },
            cancel() {
              if (cancelTimer) clearTimeout(cancelTimer)
            },
          })
          return new Response(stream, {
            headers: {
              "content-type": "text/event-stream",
              "x-request-id": "req-cancel-test-001",
            },
          })
        }

        // Default: OpenAI Chat SSE streaming with deliberate TTFT and inter-chunk delays
        const stream = new ReadableStream({
          async start(controller) {
            await sleep(45)
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl-stream-1",
                  object: "chat.completion.chunk",
                  model: "stream-chat",
                  choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }],
                })}\n\n`,
              ),
            )
            await sleep(55)
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl-stream-1",
                  object: "chat.completion.chunk",
                  model: "stream-chat",
                  choices: [{ index: 0, delta: { content: " world" }, finish_reason: null }],
                })}\n\n`,
              ),
            )
            await sleep(55)
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl-stream-1",
                  object: "chat.completion.chunk",
                  model: "stream-chat",
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: {
                    prompt_tokens: 100,
                    prompt_tokens_details: { cached_tokens: 20 },
                    completion_tokens: 50,
                    completion_tokens_details: { reasoning_tokens: 10 },
                    total_tokens: 150,
                  },
                })}\n\n`,
              ),
            )
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller.close()
          },
        })
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "x-request-id": "req-openai-sse-123",
          },
        })
      }

      if (url.pathname === "/v1/messages") {
        const stream = new ReadableStream({
          async start(controller) {
            await sleep(25)
            controller.enqueue(
              encoder.encode(
                `event: message_start\ndata: ${JSON.stringify({
                  type: "message_start",
                  message: {
                    id: "msg_stream_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-stream-test",
                    content: [],
                    stop_reason: null,
                    usage: {
                      input_tokens: 40,
                      cache_read_input_tokens: 15,
                      cache_creation_input_tokens: 10,
                      output_tokens: 1,
                    },
                  },
                })}\n\n`,
              ),
            )
            controller.enqueue(
              encoder.encode(
                `event: content_block_start\ndata: ${JSON.stringify({
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                })}\n\n`,
              ),
            )
            await sleep(20)
            controller.enqueue(
              encoder.encode(
                `event: content_block_delta\ndata: ${JSON.stringify({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "Hi " },
                })}\n\n`,
              ),
            )
            await sleep(30)
            controller.enqueue(
              encoder.encode(
                `event: content_block_delta\ndata: ${JSON.stringify({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "there!" },
                })}\n\n`,
              ),
            )
            controller.enqueue(
              encoder.encode(
                `event: message_delta\ndata: ${JSON.stringify({
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: { output_tokens: 25 },
                })}\n\n`,
              ),
            )
            controller.enqueue(
              encoder.encode(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`),
            )
            controller.close()
          },
        })
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "request-id": "req-anthropic-sse-456",
          },
        })
      }

      return Response.json({ error: `Unexpected path: ${url.pathname}` }, { status: 404 })
    },
  })
  return {
    server,
    url: `${server.url.origin}/v1`,
    stop() {
      if (cancelTimer) clearTimeout(cancelTimer)
      server.stop(true)
    },
  }
}

const upstream = makeMockUpstream()
const dir = (await Bun.$`mktemp -d`.text()).trim()
const port = freePort()
const host = `http://127.0.0.1:${port}`
const token = "log-telemetry-test-token"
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
}

async function getLogs(): Promise<any[]> {
  const res = await fetch(`${host}/api/state`, { headers: { "x-viberouter": "dashboard" } })
  check(res.ok, `GET /api/state failed with ${res.status}`)
  const body = await res.json()
  return body.logs ?? []
}

async function waitForLog(
  predicate: (log: any) => boolean,
  description: string,
  timeoutMs = 3000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let lastLogs: any[] = []
  while (Date.now() < deadline) {
    lastLogs = await getLogs()
    const match = lastLogs.find(predicate)
    if (match) return match
    await sleep(30)
  }
  throw new Error(`Timed out waiting for log (${description}). Logs: ${JSON.stringify(lastLogs, null, 2)}`)
}

let child = await start()
try {
  // Seed one OpenAI and one Anthropic endpoint (without saved keys to avoid background /v1/models refreshes).
  await edit({ action: "add", provider: "openai", label: "MockOpenAI", url: upstream.url })
  await edit({ action: "add", provider: "anthropic", label: "MockAnthropic", url: upstream.url })

  // 1. OpenAI Chat SSE streaming
  {
    const res = await fetch(`${host}/v1/chat/completions`, {
      method: "POST",
      headers: relayHeaders,
      body: JSON.stringify({
        model: "stream-chat",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    check(res.ok, `OpenAI SSE failed with ${res.status}`)
    const text = await res.text()
    check(text.includes("Hello") && text.includes(" world") && text.includes("[DONE]"), "OpenAI SSE body incomplete")

    const log = await waitForLog(
      (l) => l.path === "/v1/chat/completions" && l.requestedModel === "stream-chat" && l.streaming === undefined,
      "finalized OpenAI SSE log",
    )
    check(typeof log.id === "number" && log.id > 0, `Expected id > 0, got ${log.id}`)
    check(log.stream === true, `Expected stream === true, got ${log.stream}`)
    check(log.streaming === undefined, `Expected streaming === undefined, got ${log.streaming}`)
    check(log.protocol === "openai-chat", `Expected protocol openai-chat, got ${log.protocol}`)
    check(log.kind === "request", `Expected kind request, got ${log.kind}`)
    check(log.requestId === "req-openai-sse-123", `Expected requestId req-openai-sse-123, got ${log.requestId}`)
    check(typeof log.ttfbMs === "number" && log.ttfbMs >= 0, `Invalid ttfbMs: ${log.ttfbMs}`)
    check(
      typeof log.ttftMs === "number" && log.ttftMs >= log.ttfbMs && log.ttftMs >= 25,
      `Expected ttftMs >= ttfbMs && >= 25, got ttftMs=${log.ttftMs}, ttfbMs=${log.ttfbMs}`,
    )
    check(typeof log.ms === "number" && log.ms >= log.ttftMs, `Expected ms >= ttftMs, got ms=${log.ms}, ttftMs=${log.ttftMs}`)
    check(typeof log.genMs === "number" && log.genMs >= 25, `Expected genMs >= 25, got ${log.genMs}`)
    check(typeof log.tps === "number" && Number.isFinite(log.tps) && log.tps > 0, `Invalid tps: ${log.tps}`)
    check(typeof log.itlMs === "number" && Number.isFinite(log.itlMs) && log.itlMs > 0, `Invalid itlMs: ${log.itlMs}`)
    check(typeof log.chunks === "number" && log.chunks >= 2, `Expected chunks >= 2, got ${log.chunks}`)
    check(typeof log.responseBytes === "number" && log.responseBytes > 0, `Invalid responseBytes: ${log.responseBytes}`)
    check(log.inputTokens === 80, `Expected inputTokens === 80 (100 - 20 cached), got ${log.inputTokens}`)
    check(log.cachedTokens === 20, `Expected cachedTokens === 20, got ${log.cachedTokens}`)
    check(log.outputTokens === 50, `Expected outputTokens === 50, got ${log.outputTokens}`)
    check(log.reasoningTokens === 10, `Expected reasoningTokens === 10, got ${log.reasoningTokens}`)
    check(log.totalTokens === 150, `Expected totalTokens === 150, got ${log.totalTokens}`)
    check(log.finishReason === "stop", `Expected finishReason === "stop", got ${log.finishReason}`)
  }

  // 2. Anthropic Messages SSE streaming
  {
    const res = await fetch(`${host}/v1/messages`, {
      method: "POST",
      headers: { ...relayHeaders, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-stream-test",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    check(res.ok, `Anthropic SSE failed with ${res.status}`)
    const text = await res.text()
    check(text.includes("Hi ") && text.includes("there!") && text.includes("message_stop"), "Anthropic SSE body incomplete")

    const log = await waitForLog(
      (l) => l.path === "/v1/messages" && l.requestedModel === "claude-stream-test" && l.streaming === undefined,
      "finalized Anthropic SSE log",
    )
    check(log.protocol === "anthropic-messages", `Expected protocol anthropic-messages, got ${log.protocol}`)
    check(log.stream === true, `Expected stream === true, got ${log.stream}`)
    check(log.streaming === undefined, `Expected streaming === undefined, got ${log.streaming}`)
    check(typeof log.ttftMs === "number" && log.ttftMs > 0, `Expected ttftMs > 0, got ${log.ttftMs}`)
    check(typeof log.genMs === "number" && log.genMs >= 0, `Expected genMs >= 0, got ${log.genMs}`)
    check(typeof log.tps === "number" && Number.isFinite(log.tps) && log.tps > 0, `Invalid tps: ${log.tps}`)
    check(log.inputTokens === 40, `Expected inputTokens === 40, got ${log.inputTokens}`)
    check(log.cachedTokens === 15, `Expected cachedTokens === 15, got ${log.cachedTokens}`)
    check(log.cacheWriteTokens === 10, `Expected cacheWriteTokens === 10, got ${log.cacheWriteTokens}`)
    check(log.outputTokens === 25, `Expected outputTokens === 25, got ${log.outputTokens}`)
    check(log.totalTokens === 90, `Expected totalTokens === 90, got ${log.totalTokens}`)
    check(log.finishReason === "end_turn", `Expected finishReason === "end_turn", got ${log.finishReason}`)
    check(typeof log.chunks === "number" && log.chunks >= 2, `Expected chunks >= 2, got ${log.chunks}`)
    check(typeof log.responseBytes === "number" && log.responseBytes > 0, `Invalid responseBytes: ${log.responseBytes}`)
  }

  // 3. Non-streaming OpenAI Chat JSON
  {
    const res = await fetch(`${host}/v1/chat/completions`, {
      method: "POST",
      headers: relayHeaders,
      body: JSON.stringify({
        model: "non-stream-chat",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    check(res.ok, `Non-streaming OpenAI Chat failed with ${res.status}`)
    const data = await res.json()
    check(data.choices?.[0]?.finish_reason === "length", "Unexpected non-streaming response body")

    const log = await waitForLog(
      (l) => l.path === "/v1/chat/completions" && l.requestedModel === "non-stream-chat",
      "non-streaming OpenAI Chat log",
    )
    check(log.stream === false, `Expected stream === false, got ${log.stream}`)
    check(typeof log.ttfbMs === "number" && log.ttfbMs >= 0, `Invalid ttfbMs: ${log.ttfbMs}`)
    check(typeof log.ms === "number" && log.ms >= log.ttfbMs, `Expected ms >= ttfbMs, got ms=${log.ms}, ttfbMs=${log.ttfbMs}`)
    check(log.ttftMs === undefined, `Expected ttftMs === undefined, got ${log.ttftMs}`)
    check(typeof log.tps === "number" && Number.isFinite(log.tps) && log.tps > 0, `Invalid tps: ${log.tps}`)
    check(typeof log.itlMs === "number" && Number.isFinite(log.itlMs) && log.itlMs > 0, `Invalid itlMs: ${log.itlMs}`)
    check(log.inputTokens === 60, `Expected inputTokens === 60, got ${log.inputTokens}`)
    check(log.outputTokens === 30, `Expected outputTokens === 30, got ${log.outputTokens}`)
    check(log.totalTokens === 90, `Expected totalTokens === 90, got ${log.totalTokens}`)
    check(log.finishReason === "length", `Expected finishReason === "length", got ${log.finishReason}`)
    check(typeof log.responseBytes === "number" && log.responseBytes > 0, `Invalid responseBytes: ${log.responseBytes}`)
  }

  // 4. Anthropic count_tokens
  {
    const res = await fetch(`${host}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { ...relayHeaders, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-stream-test",
        messages: [{ role: "user", content: "count me" }],
      }),
    })
    check(res.ok, `count_tokens failed with ${res.status}`)
    const data = await res.json()
    check(data.input_tokens === 321, `Unexpected count_tokens body: ${JSON.stringify(data)}`)

    const log = await waitForLog(
      (l) => l.path === "/v1/messages/count_tokens" && l.inputTokens === 321,
      "count_tokens log",
    )
    check(log.kind === "count_tokens", `Expected kind count_tokens, got ${log.kind}`)
    check(log.protocol === "count_tokens", `Expected protocol count_tokens, got ${log.protocol}`)
    check(log.inputTokens === 321, `Expected inputTokens === 321, got ${log.inputTokens}`)
    check(typeof log.responseBytes === "number" && log.responseBytes > 0, `Invalid responseBytes: ${log.responseBytes}`)
  }

  // 5. Upstream 4xx/5xx error JSON
  {
    const res = await fetch(`${host}/v1/chat/completions`, {
      method: "POST",
      headers: relayHeaders,
      body: JSON.stringify({
        model: "rate-limit-test",
        messages: [{ role: "user", content: "boom" }],
      }),
    })
    check(res.status === 429, `Expected 429 from mock upstream, got ${res.status}`)
    await res.text()

    const log = await waitForLog(
      (l) => l.path === "/v1/chat/completions" && l.requestedModel === "rate-limit-test",
      "429 error log",
    )
    check(log.status === 429, `Expected status 429, got ${log.status}`)
    check(
      typeof log.error === "string" && log.error.includes("Rate limit exceeded for model"),
      `Expected error to contain 'Rate limit exceeded for model', got ${JSON.stringify(log.error)}`,
    )
    check(typeof log.responseBytes === "number" && log.responseBytes > 0, `Invalid responseBytes: ${log.responseBytes}`)
    check(typeof log.ttfbMs === "number" && log.ttfbMs >= 0, `Invalid ttfbMs: ${log.ttfbMs}`)
  }

  // 6. Client mid-stream cancellation
  {
    const ac = new AbortController()
    const res = await fetch(`${host}/v1/chat/completions`, {
      method: "POST",
      headers: relayHeaders,
      body: JSON.stringify({
        model: "cancel-stream",
        stream: true,
        messages: [{ role: "user", content: "abort me" }],
      }),
      signal: ac.signal,
    })
    check(res.ok, `cancel-stream request failed with ${res.status}`)
    const reader = res.body!.getReader()
    const first = await reader.read()
    check(!first.done, "Expected first chunk before cancellation")
    const firstText = new TextDecoder().decode(first.value)
    check(firstText.includes("Partial"), `Expected first chunk to contain Partial, got ${JSON.stringify(firstText)}`)
    ac.abort()
    await reader.cancel().catch(() => {})

    const log = await waitForLog(
      (l) =>
        l.path === "/v1/chat/completions" &&
        l.requestedModel === "cancel-stream" &&
        l.streaming === undefined &&
        l.finishReason !== undefined,
      "cancelled stream log",
      5000,
    )
    check(log.streaming === undefined, `Expected streaming === undefined, got ${log.streaming}`)
    check(typeof log.ttftMs === "number" && log.ttftMs > 0, `Expected ttftMs > 0, got ${log.ttftMs}`)
    check(typeof log.chunks === "number" && log.chunks >= 1, `Expected chunks >= 1, got ${log.chunks}`)
    check(log.finishReason === "cancelled", `Expected finishReason === "cancelled", got ${log.finishReason}`)
  }

  // 7. Monotonic IDs (unique positive numeric IDs in strictly descending order, newest first)
  {
    const logs = await getLogs()
    check(logs.length >= 6, `Expected at least 6 log entries, got ${logs.length}`)
    const seen = new Set<number>()
    for (let i = 0; i < logs.length; i++) {
      const id = logs[i].id
      check(typeof id === "number" && Number.isInteger(id) && id > 0, `Log[${i}] invalid id: ${id}`)
      check(!seen.has(id), `Duplicate log id: ${id}`)
      seen.add(id)
      if (i > 0) {
        check(
          id < logs[i - 1].id,
          `Log IDs not strictly descending at index ${i}: ${logs[i - 1].id} -> ${id}`,
        )
      }
    }
  }

  console.log("Passed end-to-end log telemetry checks (SSE OpenAI, SSE Anthropic, non-stream, count_tokens, 429 error, cancel, monotonic IDs)")
} finally {
  child.kill()
  await child.exited
  upstream.stop()
  await Bun.$`rm -r ${dir}`
}
