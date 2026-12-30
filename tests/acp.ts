import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "viberouter-acp-"));
const workspace = join(root, "workspace");
await mkdir(workspace);
const portProbe = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: { data() {} },
});
const port = portProbe.port;
portProbe.stop(true);
const env = {
  HOME: root,
  PATH: process.env.PATH,
  BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(process.env.HOME!, ".bun/install/cache"),
  VIBEROUTER_HOME: root,
  VIBEROUTER_PORT: String(port),
  ...(!Bun.argv.includes("--no-token") && { VIBEROUTER_TOKEN: "test-local" }),
  VIBEROUTER_PRICES_URL: "",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
};
const bin = process.env.VR_BIN ?? join(import.meta.dir, "../target/release/viberouter");
const models = { claude: "example-claude", codex: "example-codex" };
const requests: { model: string; key: string | null; leakedToken: boolean }[] = [];

function sse(events: { type: string }[], named = false) {
  const body = events.map(event =>
    (named ? `event: ${event.type}\n` : "") + `data: ${JSON.stringify(event)}\n\n`
  ).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const model = path.startsWith("/claude/") ? models.claude : models.codex;
    if (path.endsWith("/models")) return Response.json({ data: [{ id: model }] });
    if (!path.endsWith("/messages") && !path.endsWith("/responses")) {
      return new Response(null, { status: 404 });
    }
    const body = await req.json();
    requests.push({
      model: body.model,
      key: req.headers.get("x-api-key") ?? req.headers.get("authorization"),
      leakedToken: req.headers.has("x-viberouter-token"),
    });
    if (path.endsWith("/messages")) {
      const message = {
        id: "msg_1", type: "message", role: "assistant", model,
        content: [{ type: "text", text: "claude-acp-ok" }],
        stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 4 },
      };
      if (!body.stream) return Response.json(message);
      return sse([
        { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "claude-acp-ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
        { type: "message_stop" },
      ], true);
    }
    const item = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "codex-acp-ok" }] };
    const response = { id: "resp_1", status: "completed", output: [item] };
    return sse([
      { type: "response.created", response },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "codex-acp-ok" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ]);
  },
});

const host = `http://127.0.0.1:${port}`;
const server = Bun.spawn([bin], { env, stdout: "pipe", stderr: "inherit" });
async function edit(body: object) {
  const result = await fetch(host + "/api/edit", {
    headers: { "x-viberouter": "dashboard", "content-type": "application/json" },
    method: "POST",
    body: JSON.stringify(body),
  });
  if (!result.ok) throw Error(await result.text());
}

async function testAgent(client: keyof typeof models) {
  const args = [bin, "acp", client, "--account", "ACP Test"];
  if (client === "codex") args.push("--model", models.codex);
  const child = Bun.spawn(args, {
    cwd: workspace,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000);
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let id = 0;
  let streamed = "";
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  async function call(method: string, params: object) {
    send({ id: ++id, method, params });
    while (true) {
      const end = buffer.indexOf("\n");
      if (end === -1) {
        const { done, value } = await reader.read();
        if (done) throw Error(`${client}: stdout closed while waiting for ${method}`);
        buffer += value;
        continue;
      }
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.method === "session/request_permission") {
        send({ id: message.id, result: { outcome: { outcome: "cancelled" } } });
      }
      const update = message.params?.update;
      if (update?.sessionUpdate === "agent_message_chunk") streamed += update.content.text;
      if (message.id !== id || message.method) continue;
      if (message.error) throw Error(`${client}: ${method}: ${JSON.stringify(message.error)}`);
      return message.result;
    }
  }
  try {
    const init = await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    if (init.protocolVersion !== 1) throw Error(`${client}: expected ACP v1`);
    const auth = await call("auth/status", {});
    if (auth.state !== "authenticated" && auth.state !== "not_required") {
      throw Error(`${client}: ACP reported ${auth.state} in API-only mode`);
    }
    const { sessionId, configOptions } = await call("session/new", { cwd: workspace, mcpServers: [] });
    const picker = configOptions?.find((option: any) => option.id === "model");
    if (client === "claude") {
      if (!picker?.options.some((option: any) => option.value === models.claude)) {
        throw Error("Claude did not discover the saved API model.");
      }
      await call("session/set_config_option", { sessionId, configId: "model", value: models.claude });
    } else if (picker?.currentValue !== models.codex) {
      throw Error("Codex did not select the model from --model.");
    }
    const result = await call("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Reply briefly." }],
    });
    if (result.stopReason !== "end_turn" || !streamed.includes(`${client}-acp-ok`)) {
      throw Error(`${client}: missing streamed text: ${JSON.stringify({ streamed, result })}`);
    }
    const expectedKey = client === "claude" ? "test-claude" : "Bearer test-codex";
    if (!requests.some(record => record.model === models[client] && record.key === expectedKey && !record.leakedToken)) {
      throw Error(`${client}: expected the selected model and saved key at the upstream`);
    }
    child.stdin.end();
    if (await child.exited !== 0) throw Error(`${client}: adapter did not shut down cleanly`);
    console.log(`${client}: ACP handshake, streamed relay response and shutdown passed`);
  } catch (error) {
    child.kill();
    throw Error(`${error}\n${(await stderr).slice(-6000)}`);
  } finally {
    clearTimeout(timeout);
    child.kill();
    await child.exited;
  }
}

try {
  await server.stdout.getReader().read();
  await edit({ action: "add", provider: "anthropic", label: "Claude API", url: upstream.url.origin + "/claude", api_key: "test-claude" });
  await edit({ action: "add", provider: "openai", label: "Codex API", url: upstream.url.origin + "/codex", api_key: "test-codex" });
  await edit({ action: "add", provider: "claude", label: "ACP Test" });
  await edit({ action: "add", provider: "codex", label: "ACP Test" });
  await edit({ action: "priorities", priorities: { claude: true, codex: true } });
  const clients = ["claude", "codex"] as const;
  const selected = clients.filter(client => Bun.argv.includes(client));
  for (const client of selected.length ? selected : clients) await testAgent(client);
} finally {
  server.kill();
  await server.exited;
  upstream.stop(true);
  await rm(root, { recursive: true, force: true });
}
