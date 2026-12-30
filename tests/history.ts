// Checks the quota journal, conditional state requests and the fallback for older Codex versions.
import { appendFileSync, existsSync, statSync } from "node:fs"
function check(ok: unknown, msg: string) { if (!ok) throw Error(msg) }
const dir = (await Bun.$`mktemp -d`.text()).trim()
const config = dir + "/config.json", journal = dir + "/readings.jsonl"
const seconds = Math.floor(Date.now() / 1000)
await Bun.$`mkdir ${dir}/bin`
// Like an older release, this stub rejects --disable.
await Bun.write(dir + "/bin/codex", `#!/bin/sh
echo "$*" >> "${dir}/calls"
[ "$1" = login ] && exit 0
[ "$2" = --disable ] && exit 1
while read -r line; do case "$line" in
*'"initialize"'*) echo '{"id":1,"result":{}}';;
*account/read*) echo '{"id":2,"result":{"account":{"type":"chatgpt"}}}';;
*rateLimits/read*) echo '{"id":3,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":30,"windowDurationMins":300,"resetsAt":${seconds + 9000}},"secondary":{"usedPercent":20,"windowDurationMins":10080,"resetsAt":${seconds + 300000}}}}}';;
esac; done
`)
await Bun.$`chmod +x ${dir}/bin/codex`
const reading = (time: number, short = 90) => ({ time, short, week: 80, short_reset: (seconds + 9000) * 1000, week_reset: (seconds + 300000) * 1000 })
const old = Array.from({ length: 10080 }, (_, i) => reading(1000 + i))
await Bun.write(config, JSON.stringify({ connections: [{ id: "codex", provider: "codex", label: "Default", url: "", active: true, readings: old }] }))
const env = { HOME: dir, PATH: dir + "/bin:/usr/bin:/bin", VIBEROUTER_HOME: dir, VIBEROUTER_PORT: "18733" }
const host = "http://127.0.0.1:18733", headers = { "x-viberouter": "dashboard", "content-type": "application/json" }
const spawn = (stderr: "inherit" | "ignore" = "inherit") => Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"], { env, stdout: "pipe", stderr })
async function start() {
  const child = spawn()
  check(!(await child.stdout.getReader().read()).done, "Server startup")
  return child
}
const get = (tag?: string) => fetch(host + "/api/state", { headers: { ...headers, ...(tag ? { "if-none-match": tag } : {}) } })
const history = async () => (await (await get()).json()).connections[0].readings as ReturnType<typeof reading>[]
async function until(test: () => unknown, msg: string) {
  for (let i = 0; i < 100; i++) { if (await test()) return; await Bun.sleep(50) }
  throw Error(msg)
}
const saved = async () => (await Bun.file(config).json()).connections[0].readings as ReturnType<typeof reading>[]
let child = await start()
try {
  await until(async () => (await (await get()).json()).codex.codex === "Monitoring", "Older Codex versions still report limits")
  check((await Bun.file(dir + "/calls").text()) === "app-server --disable plugins\napp-server\n", "Unsupported flag falls back once")
  let rows = await history()
  check(rows.length === 10080 && rows[0].time === 1001 && rows.at(-1)!.short === 70, "A new reading drops only the oldest one")
  check((await saved()).at(-1)!.time === old.at(-1)!.time && statSync(journal).size < 300, "A reading appends to the journal only")
  check((statSync(journal).mode & 0o77) === 0, "Journal stays private")

  const tag = (await get()).headers.get("etag")!
  const unchanged = await get(tag)
  check(unchanged.status === 304 && !(await unchanged.text()), "Unchanged state returns 304")
  check((await fetch(host + "/api/state", { headers: { "if-none-match": tag } })).status === 403, "304 still needs the dashboard header")
  check((await fetch(host + "/api/edit", { method: "POST", headers, body: '{"action":"login","id":"codex"}' })).status === 204, "Sign in")
  await until(async () => (await history()).filter(r => r.short === 70).length === 2, "Sign-in triggers a check")
  check((await get(tag)).status === 200, "New readings invalidate the tag")
  await until(async () => {
    const { connections } = await (await get()).json()
    return connections.length === 2 && connections[1].readings.length === 1
  }, "Sign-in monitors the new profile separately")
  check((await Bun.file(dir + "/calls").text()).endsWith("login\napp-server\napp-server\n"), "Both profiles use the remembered fallback")

  const before = await Bun.file(journal).text()
  const second = spawn("ignore")
  check(await second.exited !== 0 && await Bun.file(journal).text() === before, "A duplicate instance leaves the journal alone")

  rows = await history()
  child.kill(9); await child.exited
  // Simulate a write cut off mid-line, then a later entry, a duplicate and a removed account.
  const next = reading(rows.at(-1)!.time + 1, 55)
  appendFileSync(journal, '\n{"id":"codex","reading":{"time":1')
  for (const [id, r] of [["codex", next], ["codex", rows.at(-1)!], ["gone", next]] as const) appendFileSync(journal, "\n" + JSON.stringify({ id, reading: r }))
  await Bun.write(dir + "/bin/codex", "#!/bin/sh\nexit 1\n")
  child = await start()
  const recovered = await history()
  check(JSON.stringify(recovered) === JSON.stringify([...rows.slice(1), next]), "Restart recovers every complete reading once and in order")
  check(!existsSync(journal) && (await saved()).at(-1)!.time === next.time, "Startup folds the journal into config.json")
  await until(async () => (await (await get()).json()).codex.codex === "Codex unavailable", "Failing Codex is reported")
  console.log("Passed quota journal, recovery, conditional state and Codex fallback checks")
} finally {
  child.kill(); await child.exited; await Bun.$`rm -r ${dir}`
}
