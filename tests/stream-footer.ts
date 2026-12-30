import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const PORT = 18748
const host = `http://127.0.0.1:${PORT}`
const adminHeaders = {
  "Content-Type": "application/json",
  "X-VibeRouter": "dashboard",
}

const bin = process.env.VR_BIN ?? "target/release/viberouter"
const dir = mkdtempSync(join(tmpdir(), "viberouter-stream-footer-"))

function sseResponse(events: string[]) {
  const body = events.join("")
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  })
}

const openaiStub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/v1/models") {
      return Response.json({
        object: "list",
        data: [{ id: "sf-chat-model" }, { id: "sf-resp-model" }],
      })
    }
    const body = (await req.json().catch(() => ({}))) as any
    if (url.pathname === "/v1/chat/completions") {
      if (body.messages?.[0]?.content === "tool") {
        return sseResponse([
          `data: ${JSON.stringify({
            id: "chatcmpl-tool",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "sf-chat-model",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "ping", arguments: "{}" } }],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl-tool",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "sf-chat-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          })}\n\n`,
          "data: [DONE]\n\n",
        ])
      }
      return sseResponse([
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "sf-chat-model",
          choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "sf-chat-model",
          choices: [{ index: 0, delta: { content: " world" }, finish_reason: null }],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "sf-chat-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "sf-chat-model",
          choices: [],
          usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
        })}\n\n`,
        "data: [DONE]\n\n",
      ])
    }
    if (url.pathname === "/v1/responses") {
      if (body.input === "tool") {
        return sseResponse([
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_tool",
              object: "response",
              status: "completed",
              model: "sf-resp-model",
              output: [{ type: "function_call", id: "fc_1", call_id: "c1", name: "ping", arguments: "{}" }],
              usage: { input_tokens: 50, output_tokens: 10 },
            },
          })}\n\n`,
        ])
      }
      return sseResponse([
        `event: response.output_text.delta\ndata: ${JSON.stringify({
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: "Responses OK",
        })}\n\n`,
        `event: response.output_text.done\ndata: ${JSON.stringify({
          type: "response.output_text.done",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          text: "Responses OK",
        })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_1",
            object: "response",
            status: "completed",
            model: "sf-resp-model",
            output: [
              {
                type: "message",
                id: "msg_1",
                role: "assistant",
                content: [{ type: "output_text", text: "Responses OK" }],
              },
            ],
            usage: { input_tokens: 90, output_tokens: 25 },
          },
        })}\n\n`,
      ])
    }
    return new Response("not found", { status: 404 })
  },
})

const anthropicStub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/v1/models") {
      return Response.json({ data: [{ id: "sf-claude-model" }] })
    }
    const body = (await req.json().catch(() => ({}))) as any
    if (url.pathname === "/v1/messages") {
      if (body.messages?.[0]?.content === "tool") {
        return sseResponse([
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: { id: "msg_t", model: "sf-claude-model", usage: { input_tokens: 40, output_tokens: 0 } },
          })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_1", name: "ping", input: {} },
          })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 15 },
          })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ])
      }
      return sseResponse([
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: { id: "msg_1", model: "sf-claude-model", usage: { input_tokens: 80, output_tokens: 0 } },
        })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Claude OK" },
        })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 30 },
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ])
    }
    return new Response("not found", { status: 404 })
  },
})

async function startServer() {
  const proc = Bun.spawn([bin], {
    env: {
      ...process.env,
      VIBEROUTER_HOME: dir,
      VIBEROUTER_PORT: String(PORT),
      CODEX_HOME: join(dir, "empty-codex"),
      CLAUDE_CONFIG_DIR: join(dir, "empty-claude"),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const reader = proc.stdout.getReader()
  await reader.read()
  reader.releaseLock()
  return proc
}

async function edit(body: Record<string, unknown>, expected = 204) {
  const res = await fetch(`${host}/api/edit`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify(body),
  })
  assert.equal(res.status, expected, `edit ${body.action} failed: ${await res.text()}`)
}

async function state() {
  const res = await fetch(`${host}/api/state`, { headers: adminHeaders })
  assert.equal(res.status, 200)
  return (await res.json()) as any
}

function collectOpenAiChatText(sse: string): string {
  let out = ""
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data:")) continue
    const raw = line.slice(5).trim()
    if (!raw || raw === "[DONE]") continue
    const obj = JSON.parse(raw)
    const content = obj.choices?.[0]?.delta?.content
    if (typeof content === "string") out += content
  }
  return out
}

function collectAnthropicText(sse: string): string {
  let out = ""
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data:")) continue
    const raw = line.slice(5).trim()
    if (!raw) continue
    const obj = JSON.parse(raw)
    if (obj.type === "content_block_delta" && obj.delta?.type === "text_delta") {
      out += obj.delta.text
    }
  }
  return out
}

let child = await startServer()
try {
  // 1. Disabled by default
  const initial = await state()
  assert.equal(initial.streamFooter.enabled, false)

  // Register endpoints
  await edit({ action: "add", provider: "openai", label: "MockOpenAI", url: `http://127.0.0.1:${openaiStub.port}`, api_key: "sk-test-oai" })
  await edit({ action: "add", provider: "anthropic", label: "MockAnthropic", url: `http://127.0.0.1:${anthropicStub.port}`, api_key: "sk-test-ant" })
  await edit({ action: "priorities", priorities: { codex: true, claude: true } })

  const oaiHeaders = {
    "Content-Type": "application/json",
    Authorization: "Bearer viberouter-local",
  }
  const antHeaders = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    "x-api-key": "viberouter-local",
  }

  // 2. When disabled, OpenAI Chat SSE is untouched
  const disabledRes = await fetch(`${host}/v1/chat/completions`, {
    method: "POST",
    headers: oaiHeaders,
    body: JSON.stringify({ model: "sf-chat-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(disabledRes.status, 200)
  assert.equal(collectOpenAiChatText(await disabledRes.text()), "Hello world")

  // 3. Enable custom template via /api/edit and verify persistence across restart
  const customTemplate = "\n\n[VR {provider} / {account} | {model} | {tokens} | TTFT {ttft} | {tps}]"
  await edit({
    action: "stream-footer",
    stream_footer: { enabled: true, template: customTemplate },
  })
  child.kill()
  await child.exited
  child = await startServer()
  const afterRestart = await state()
  assert.equal(afterRestart.streamFooter.enabled, true)
  assert.equal(afterRestart.streamFooter.template, customTemplate)

  // 4. OpenAI Chat SSE injects footer cleanly before finish_reason: "stop"
  const chatRes = await fetch(`${host}/v1/chat/completions`, {
    method: "POST",
    headers: oaiHeaders,
    body: JSON.stringify({ model: "sf-chat-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(chatRes.status, 200)
  const chatSse = await chatRes.text()
  const chatText = collectOpenAiChatText(chatSse)
  assert.ok(chatText.startsWith("Hello world\n\n[VR MockOpenAI / MockOpenAI | sf-chat-model |"), `Unexpected chat text: ${chatText}`)
  assert.ok(chatText.includes("160 tok"), `Missing tokens in chat text: ${chatText}`)
  // Footer chunk must appear before finish_reason: "stop"
  const footerIdx = chatSse.indexOf("[VR MockOpenAI / MockOpenAI")
  const stopIdx = chatSse.indexOf('"finish_reason":"stop"')
  assert.ok(footerIdx > 0 && stopIdx > footerIdx, "Footer must be emitted before finish_reason: stop")

  // 5. OpenAI Chat skips injection on tool_calls and json_object response_format
  const chatToolRes = await fetch(`${host}/v1/chat/completions`, {
    method: "POST",
    headers: oaiHeaders,
    body: JSON.stringify({ model: "sf-chat-model", stream: true, messages: [{ role: "user", content: "tool" }] }),
  })
  assert.ok(!(await chatToolRes.text()).includes("[VR "), "Should not inject footer on tool_calls")

  const chatJsonRes = await fetch(`${host}/v1/chat/completions`, {
    method: "POST",
    headers: oaiHeaders,
    body: JSON.stringify({
      model: "sf-chat-model",
      stream: true,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  assert.equal(collectOpenAiChatText(await chatJsonRes.text()), "Hello world")

  // 6. OpenAI Responses SSE injects delta AND patches output_text.done & response.completed
  const respRes = await fetch(`${host}/v1/responses`, {
    method: "POST",
    headers: oaiHeaders,
    body: JSON.stringify({ model: "sf-resp-model", stream: true, input: "hi" }),
  })
  assert.equal(respRes.status, 200)
  const respSse = await respRes.text()
  let respDelta = ""
  let respDoneText = ""
  let respCompletedText = ""
  for (const line of respSse.split("\n")) {
    if (!line.startsWith("data:")) continue
    const obj = JSON.parse(line.slice(5).trim())
    if (obj.type === "response.output_text.delta") respDelta += obj.delta
    if (obj.type === "response.output_text.done") respDoneText = obj.text
    if (obj.type === "response.completed") {
      respCompletedText = obj.response?.output?.[0]?.content?.[0]?.text ?? ""
    }
  }
  assert.ok(respDelta.startsWith("Responses OK\n\n[VR MockOpenAI / MockOpenAI | sf-resp-model |"), `Unexpected responses delta: ${respDelta}`)
  assert.equal(respDoneText, respDelta)
  assert.equal(respCompletedText, respDelta)

  // Skip Responses tool calls
  const respToolRes = await fetch(`${host}/v1/responses`, {
    method: "POST",
    headers: oaiHeaders,
    body: JSON.stringify({ model: "sf-resp-model", stream: true, input: "tool" }),
  })
  assert.ok(!(await respToolRes.text()).includes("[VR "), "Should not inject footer on Responses function_call")

  // 7. Anthropic Messages SSE injects a new content_block before message_stop
  const antRes = await fetch(`${host}/v1/messages`, {
    method: "POST",
    headers: antHeaders,
    body: JSON.stringify({
      model: "sf-claude-model",
      stream: true,
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  assert.equal(antRes.status, 200)
  const antSse = await antRes.text()
  const antText = collectAnthropicText(antSse)
  assert.ok(antText.startsWith("Claude OK\n\n[VR MockAnthropic / MockAnthropic | sf-claude-model |"), `Unexpected anthropic text: ${antText}`)
  assert.ok(antSse.includes('"index":1'), "Expected new content block index 1 for Anthropic footer")

  // Skip Anthropic tool_use
  const antToolRes = await fetch(`${host}/v1/messages`, {
    method: "POST",
    headers: antHeaders,
    body: JSON.stringify({
      model: "sf-claude-model",
      stream: true,
      max_tokens: 64,
      messages: [{ role: "user", content: "tool" }],
    }),
  })
  assert.ok(!(await antToolRes.text()).includes("[VR "), "Should not inject footer on Anthropic tool_use")

  console.log("Passed stream-footer end-to-end tests (OpenAI Chat, OpenAI Responses, Anthropic Messages, tool-call/JSON skips, persistence)")
} finally {
  child.kill()
  await child.exited
  openaiStub.stop(true)
  anthropicStub.stop(true)
  rmSync(dir, { recursive: true, force: true })
}
