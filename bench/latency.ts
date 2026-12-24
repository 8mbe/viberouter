// Run with bun bench/latency.ts. All three processes use loopback and synthetic data.
const host = "127.0.0.1"
const [role, port] = process.argv.slice(2)
const encoder = new TextEncoder()
const firstEvent = "data: first\n\n"
const lastEvent = "data: [DONE]\n\n"
const path = "/v1/chat/completions"

if (role === "origin" || role === "relay") {
  const target = new URL("http://" + host + ":" + Number(port ?? 0) + path)
  const server = Bun.serve({
    hostname: host,
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== path)
        return new Response(null, { status: 404 })
      if (role === "relay") {
        return fetch(target, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: request.body,
          redirect: "manual",
          signal: request.signal,
        })
      }
      const payload = await request.text()
      if (!payload.startsWith('{"input":"') || !payload.endsWith('"}'))
        return new Response(null, { status: 400 })
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(firstEvent))
            setTimeout(() => {
              controller.enqueue(encoder.encode(lastEvent))
              controller.close()
            }, 10)
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  console.log(server.port)
} else {
  const children: ReturnType<typeof Bun.spawn>[] = []
  async function launch(...args: string[]) {
    const child = Bun.spawn([process.execPath, import.meta.path, ...args], {
      stdout: "pipe",
      stderr: "inherit",
    })
    children.push(child)
    const reader = child.stdout.getReader()
    const { value } = await reader.read()
    reader.releaseLock()
    const port = Number(new TextDecoder().decode(value).trim())
    if (!port) throw new Error("Missing test port")
    return port
  }

  async function measure(port: number, body: string) {
    const start = performance.now()
    const response = await fetch("http://" + host + ":" + port + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok || !response.body) throw new Error("Bad response: " + response.status)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let text = ""
    let first = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value)
      if (!first && text.includes("\n\n")) first = performance.now() - start
    }
    if (text !== firstEvent + lastEvent) throw new Error("Bad event stream")
    return first
  }

  function percentiles(times: number[]) {
    times.sort((a, b) => a - b)
    return [0.5, 0.95, 0.99].map((q) => Number(times[Math.ceil(q * times.length) - 1].toFixed(3)))
  }

  try {
    const origin = await launch("origin")
    const relay = await launch("relay", String(origin))
    console.log("Milliseconds to first SSE event, p50 / p95 / p99. Bun " + Bun.version)
    for (const [lanes, bytes] of [
      [1, 4096],
      [16, 4096],
      [16, 65536],
    ]) {
      const body = JSON.stringify({ input: "a".repeat(bytes - 12) })
      const batch = (port: number) => Promise.all(Array.from({ length: lanes }, () => measure(port, body)))
      const direct: number[] = [],
        forwarded: number[] = []
      const rounds = lanes === 1 ? 300 : 75
      for (let i = -15; i < rounds; i++) {
        for (const port of i % 2 ? [origin, relay] : [relay, origin]) {
          const samples = await batch(port)
          if (i >= 0) (port === origin ? direct : forwarded).push(...samples)
        }
      }
      const baseline = percentiles(direct),
        proxied = percentiles(forwarded)
      console.log(
        JSON.stringify({
          lanes,
          bytes,
          n: direct.length,
          baseline,
          proxied,
          difference: proxied.map((v, i) => Number((v - baseline[i]).toFixed(3))),
        }),
      )
    }
  } finally {
    for (const child of children) child.kill()
    await Promise.all(children.map((child) => child.exited))
  }
}
