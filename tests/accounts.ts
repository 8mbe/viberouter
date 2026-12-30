import { combinedTimeline, hour } from "../ui/quota"

function check(value: unknown, message: string) {
  if (!value) throw Error(message)
}
const root = (await Bun.$`mktemp -d`.text()).trim()
const now = Date.now()
const reading = (short: number, week: number, time = now) => ({
  short, week, time, short_reset: now + 4 * hour, week_reset: now + 36 * hour,
})
const sample = [100, 75, 74, 73, 72].map((short, i) => reading(short, 90, now - (4 - i) * 60000))
const measured = sample.map((row, i) => ({...row, tokens: { input: 10000, cached: i > 1 ? 9000 : 0 }}))
const warm = combinedTimeline(measured, now)
const normal = combinedTimeline(sample, now)
check(warm.cachePercent === 90, "Warm input share")
check(warm.forecast[1].time > normal.forecast[1].time, "Cold start does not dominate warm forecast")
check(warm.observed[1].left === 75, "Recorded cold cost remains visible")

const bin = process.env.VR_BIN ?? "target/release/viberouter"
const env = { HOME: root, VIBEROUTER_HOME: root, PATH: root + ":/usr/bin:/bin", VIBEROUTER_PORT: "18734" }
const host = "http://127.0.0.1:18734/api/"
const headers = { "x-viberouter": "dashboard", "content-type": "application/json" }
const connections = ["codex", "claude"].flatMap(provider =>
  ["Default", "Work"].map((label, i) => ({
    id: i ? provider + "-1" : provider, provider, label, active: !i, url: "",
    readings: [reading(i ? 81 : 30, 55, now-90000)]
  }))
)
connections.push({id:"agy",provider:"agy",label:"Default",active:true,url:"",readings:[]})
await Bun.write(root + "/config.json", JSON.stringify({ connections }))
await Bun.write(root + "/agy", '#!/bin/sh\necho \'{"command":{"data":{"groups":[{"name":"Sample","buckets":[{"window":"weekly","remaining_fraction":0.4}]}]}}}\'\n')
await Bun.write(root + "/codex", '#!/bin/sh\n[ "$1" = app-server ] && exit 1\necho "${CODEX_HOME:-default}"\n')
await Bun.write(root + "/claude", '#!/bin/sh\necho "${CLAUDE_CONFIG_DIR:-default}"\n')
await Bun.$`chmod +x ${root}/agy ${root}/codex ${root}/claude`
const child = Bun.spawn([bin], { env, stdout: "pipe", stderr: "inherit" })
try {
  await child.stdout.getReader().read()
  for (const p of ["claude", "codex"]) {
    const run = async (...args: string[]) => {
      const proc = Bun.spawn([bin, "launch", p, ...args], {env,stdout:"pipe"})
      return (await new Response(proc.stdout).text()).trim()
    }
    check((await run()).endsWith(p+"-1"), "Highest remaining quota")
    check((await run("--resume")).endsWith(p+"-1"), "Continue uses last launched profile")
    check(await run("--account", "Default") === "default", "Explicit override")
  }
  const limits = {five_hour:{used_percentage:100, resets_at: Math.floor(now/1000)+3600},seven_day:{used_percentage:10,resets_at:Math.floor(now/1000)+86400}}
  const status = Bun.spawn([bin,"claude-status"],{
    env:{...env,VIBEROUTER_PROFILE:"claude-1"},
    stdin:new Blob([JSON.stringify({rate_limits:limits,context_window:{current_usage:{input_tokens:100,cache_read_input_tokens:300}}})]),
    stdout:"pipe",
  })
  check(await status.exited===0,"Claude status command")
  const state = await (await fetch(host+"state",{headers})).json()
  check(state.groups[0].buckets[0].remaining_fraction===0.4,"Antigravity usage groups")
  const latest=state.connections.find((c:any)=>c.id==="claude-1").readings.at(-1)
  check(latest.short===0 && latest.tokens.cached===300,"Claude quota and cache counters")
  const next = Bun.spawn([bin,"launch","claude"],{env,stdout:"pipe"})
  check((await new Response(next.stdout).text()).trim()==="default","Skip exhausted account after journal update")
  console.log("Passed cache-aware forecast, account selection, Claude status and Antigravity quota checks")
} finally {
  child.kill()
  await child.exited
  await Bun.$`rm -r ${root}`
}
