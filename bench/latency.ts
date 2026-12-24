// Run with bash bench/compare.sh path/to/image.png.
const host = "127.0.0.1"
const [role, port] = process.argv.slice(2)
const encoder = new TextEncoder()
let type = "application/json"
const lastEvent = "data: [DONE]\n\n"
const path = "/v1/chat/completions"

if (role === "origin" || role === "relay") {
  const target = new URL("http://" + host + ":" + Number(port ?? 0) + path)
  const server = Bun.serve({
    hostname: host,
    idleTimeout: 120,
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== path)
        return new Response(null, { status: 404 })
      if (role === "relay") {
        return fetch(target, {
          method: "POST",
          headers: { "content-type": request.headers.get("content-type")! },
          body: request.body,
          redirect: "manual",
          signal: request.signal,
        })
      }
      const payload = await request.arrayBuffer()
      const event = encoder.encode("data: " + payload.byteLength + "\n\n")
      let timer: ReturnType<typeof setTimeout>
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(event)
            timer = setTimeout(() => {
              controller.enqueue(encoder.encode(lastEvent))
              controller.close()
            }, 10)
          },
          cancel() {
            clearTimeout(timer)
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
    const cmd =
      args[0] === "go"
        ? [process.env.VR_GO!, args[1]]
        : args[0] === "rust"
          ? [process.env.VR_RUST!, args[1]]
          : [process.execPath, import.meta.path, ...args]
    const child = Bun.spawn(cmd, {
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

  async function measure(port: number, body: Uint8Array) {
    const start = performance.now()
    const response = await fetch("http://" + host + ":" + port + path, {
      method: "POST",
      headers: { "content-type": type },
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
    if (text !== "data: " + body.byteLength + "\n\n" + lastEvent) throw new Error("Bad event stream")
    return first
  }

  function percentiles(times: number[]) {
    if (!times.length) return null
    times.sort((a, b) => a - b)
    return [0.5, 0.95, 0.99].map((q) => Number(times[Math.ceil(q * times.length) - 1].toFixed(3)))
  }

  try {
    const origin = await launch("origin")
    const ports = [
      origin,
      await launch("relay", String(origin)),
      await launch("go", String(origin)),
      await launch("rust", String(origin)),
    ]
    const image = await Bun.file(role).arrayBuffer()
    const png = Buffer.from(image).toString("base64")
    for (const [name, size, lanes] of [
      ["thread", 11158, 1],
      ["text", 1048576, 1],
      ["PNG", 0, 1],
      ["8 PNG", 0, 1],
      ["file", 8388608, 1],
      ["parallel", 65536, 16],
      ["uploads", 2097152, 8],
    ] as const) {
      if (process.env.PARALLEL_ONLY && lanes === 1) continue
      type = "application/json"
      let body = encoder.encode(JSON.stringify({ input: "a".repeat(Math.max(0, size - 12)) }))
      if (name.includes("PNG"))
        body = encoder.encode(
          JSON.stringify({
            images: Array(name === "PNG" ? 1 : 8).fill("data:image/png;base64," + png),
          }),
        )
      if (name === "file" || name === "uploads") {
        type = "multipart/form-data; boundary=vrtest"
        body = encoder.encode(
          '--vrtest\r\nContent-Disposition: form-data; name="file"; filename="sample.txt"\r\nContent-Type: text/plain\r\n\r\n' +
            "x".repeat(size) +
            "\r\n--vrtest--\r\n",
        )
      }
      const samples = ports.map(() => [] as number[])
      const rounds = lanes === 1 ? 100 : 32
      for (let i = 0; i < rounds + 8; i++)
        for (let j = 0; j < 4; j++) {
          const k = (i + j) % 4
          const batch = await Promise.all(
            Array.from({ length: lanes }, () =>
              measure(ports[k], body).catch((err) => {
                console.error(k, err.message)
                return 0
              }),
            ),
          )
          if (i >= 8) samples[k].push(...batch)
        }
      console.log(
        JSON.stringify({
          name,
          bytes: body.length,
          lanes,
          n: samples[0].length,
          failures: samples.map((a) => a.filter((x) => !x).length),
          results: samples.map((a) => percentiles(a.filter(Boolean))),
        }),
      )
    }
  } finally {
    for (const child of children) child.kill()
    await Promise.all(children.map((child) => child.exited))
  }
}
