import { connect } from "node:net"
import { hour } from "../ui/quota"

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message)
}

const near = (a: number | undefined, b: number, tolerance = 0.05) =>
  typeof a === "number" && Number.isFinite(a) && Math.abs(a - b) <= tolerance

const isIsoUtc = (value: unknown): value is string =>
  typeof value === "string" && value.endsWith("Z") && !Number.isNaN(Date.parse(value))

const VALID_KINDS = new Set(["session", "weekly", "monthly", "other"])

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

type AuthFile = {
  id: string
  auth_index: string
  provider: string
  disabled: boolean
}

function validateQuotaPayload(payload: any, context: string): QuotaResponse {
  check(payload && payload.version === 1, `${context}: version must be 1`)
  check(Array.isArray(payload.accounts), `${context}: accounts must be an array`)
  const ids = new Set<string>()
  for (const account of payload.accounts) {
    check(typeof account.id === "string" && account.id.trim().length > 0, `${context}: account id required`)
    check(!ids.has(account.id), `${context}: duplicate account id ${account.id}`)
    ids.add(account.id)
    check(typeof account.label === "string" && account.label.trim().length > 0, `${context}: account label required`)
    check(Array.isArray(account.windows) && account.windows.length > 0, `${context}: account ${account.id} has no active windows`)
    for (const win of account.windows) {
      check(typeof win.id === "string" && win.id.trim().length > 0, `${context}: window id required`)
      check(typeof win.label === "string" && win.label.trim().length > 0, `${context}: window label required`)
      check(VALID_KINDS.has(win.kind), `${context}: invalid window kind ${win.kind}`)
      check(
        typeof win.usedPercent === "number" &&
          Number.isFinite(win.usedPercent) &&
          win.usedPercent >= 0 &&
          win.usedPercent <= 100,
        `${context}: window usedPercent out of range (${win.usedPercent})`,
      )
      if (win.resetsAt !== undefined) {
        check(isIsoUtc(win.resetsAt), `${context}: invalid UTC ISO resetsAt (${win.resetsAt})`)
      }
    }
  }
  return payload as QuotaResponse
}

function makeReading(short: number, week: number, shortReset: number, weekReset: number, time: number) {
  return { short, week, time, short_reset: shortReset, week_reset: weekReset }
}

async function startServer(env: Record<string, string>) {
  const bin = process.env.VR_BIN ?? "target/release/viberouter"
  const child = Bun.spawn([bin], { env, stdout: "pipe", stderr: "inherit" })
  const { done } = await child.stdout.getReader().read()
  check(!done, "Server failed to start")
  return child
}

async function waitForReady(baseUrl: string, expectedAgyGroups: number) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/state`, {
      headers: { "x-viberouter": "dashboard" },
    })
    if (res.ok) {
      const state = (await res.json()) as { groups?: unknown[]; codex?: Record<string, string> }
      if (
        Array.isArray(state.groups) &&
        state.groups.length >= expectedAgyGroups &&
        state.codex?.codex === "Monitoring"
      ) {
        return
      }
    }
    await Bun.sleep(100)
  }
  throw Error(`Timed out waiting for Codex monitoring and ${expectedAgyGroups} Antigravity groups`)
}

function codexStubScript(shortUsed: number, weekUsed: number, shortResetSec: number, weekResetSec: number) {
  return `#!/bin/sh
while read -r line; do case "$line" in
*'"initialize"'*) echo '{"id":1,"result":{}}';;
*account/read*)
  if [ -n "$CODEX_HOME" ]; then
    echo '{"id":2,"result":{"account":null}}'
  else
    echo '{"id":2,"result":{"account":{"type":"chatgpt"}}}'
  fi
  ;;
*rateLimits/read*) echo '{"id":3,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":${shortUsed},"windowDurationMins":300,"resetsAt":${shortResetSec}},"secondary":{"usedPercent":${weekUsed},"windowDurationMins":10080,"resetsAt":${weekResetSec}}}}}';;
esac; done
`
}

function rawGetStatus(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port })
    let response = ""
    socket.on("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "Connection: close",
        "",
        "",
      ]
      socket.write(lines.join("\r\n"))
    })
    socket.on("data", chunk => {
      response += chunk.toString("utf8")
    })
    socket.on("end", () => {
      const match = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(response)
      if (!match) return reject(Error(`Invalid HTTP response: ${response.slice(0, 120)}`))
      resolve(Number(match[1]))
    })
    socket.on("error", reject)
  })
}

async function apiCall(
  baseUrl: string,
  headers: Record<string, string>,
  payload: { auth_index: string; method: string; url: string; header?: Record<string, string> },
) {
  const res = await fetch(`${baseUrl}/v0/management/api-call`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ header: {}, ...payload }),
  })
  check(res.status === 200, `api-call expected HTTP 200, got ${res.status}`)
  return (await res.json()) as { status_code: number; body: string }
}

async function runScenario1() {
  const root = (await Bun.$`mktemp -d`.text()).trim()
  const port = 18743
  const baseUrl = `http://127.0.0.1:${port}`
  const now = Date.now()
  const nowSec = Math.floor(now / 1000)
  const futureIso1 = new Date(now + 4 * hour).toISOString()
  const futureIso2 = new Date(now + 36 * hour).toISOString()

  const connections = [
    {
      id: "codex",
      provider: "codex",
      label: "Default",
      active: true,
      url: "",
      readings: [makeReading(70, 40, now + 4 * hour, now + 36 * hour, now - 60_000)],
    },
    {
      id: "codex-expired",
      provider: "codex",
      label: "Expired",
      active: false,
      url: "",
      readings: [makeReading(50, 50, now - 10_000, now - 5_000, now - 120_000)],
    },
    {
      id: "claude",
      provider: "claude",
      label: "Default",
      active: true,
      url: "",
      readings: [makeReading(85, 20, now + 3 * hour, now + 48 * hour, now - 60_000)],
    },
    {
      id: "claude-weekly",
      provider: "claude",
      label: "WeeklyOnly",
      active: false,
      url: "",
      readings: [makeReading(10, 55, now - 10_000, now + 72 * hour, now - 60_000)],
    },
    {
      id: "agy",
      provider: "agy",
      label: "Default",
      active: true,
      url: "",
      readings: [],
    },
  ]

  const agyPayload = {
    command: {
      data: {
        groups: [
          {
            name: "Claude",
            buckets: [
              { window: "5h", remaining_fraction: 0.75, reset_time: futureIso1 },
              { window: "weekly", remaining_fraction: 0.1, reset_time: futureIso2, disabled: true },
            ],
          },
          {
            name: "Gemini Pro",
            buckets: [
              { window: "weekly", remaining_fraction: 0.4, reset_time: "not-a-date" },
            ],
          },
        ],
      },
    },
  }

  await Bun.write(`${root}/config.json`, JSON.stringify({ connections }))
  await Bun.write(`${root}/agy`, `#!/bin/sh\necho '${JSON.stringify(agyPayload)}'\n`)
  await Bun.write(`${root}/codex`, codexStubScript(30, 60, nowSec + 4 * 3600, nowSec + 36 * 3600))
  await Bun.write(`${root}/claude`, `#!/bin/sh\nexit 1\n`)
  await Bun.$`chmod +x ${root}/agy ${root}/codex ${root}/claude`

  const child = await startServer({
    HOME: root,
    VIBEROUTER_HOME: root,
    PATH: `${root}:/usr/bin:/bin`,
    VIBEROUTER_PORT: String(port),
  })

  try {
    await waitForReady(baseUrl, 2)

    // Anonymous GET /quota.json succeeds when VIBEROUTER_TOKEN is unset
    const quotaRes = await fetch(`${baseUrl}/quota.json`)
    check(quotaRes.status === 200, `GET /quota.json expected 200, got ${quotaRes.status}`)
    const quota = validateQuotaPayload(await quotaRes.json(), "quota.json")

    check(!quota.accounts.some(a => a.label.includes("Expired")), "Expired Codex profile must be excluded")

    const codexAcc = quota.accounts.find(a => a.label.includes("Codex") && a.label.includes("Default"))
    check(codexAcc, "Missing Codex Default account in /quota.json")
    check(codexAcc.windows.length === 2, "Codex Default should have 2 active windows")
    const codex5h = codexAcc.windows.find(w => w.kind === "session")
    const codexWeek = codexAcc.windows.find(w => w.kind === "weekly")
    check(codex5h && near(codex5h.usedPercent, 30) && isIsoUtc(codex5h.resetsAt), "Codex 5h window mismatch")
    check(codexWeek && near(codexWeek.usedPercent, 60) && isIsoUtc(codexWeek.resetsAt), "Codex weekly window mismatch")

    const claudeAcc = quota.accounts.find(a => a.label.includes("Claude") && a.label.includes("Default"))
    check(claudeAcc, "Missing Claude Default account in /quota.json")
    check(claudeAcc.windows.length === 2, "Claude Default should have 2 active windows")
    const claude5h = claudeAcc.windows.find(w => w.kind === "session")
    const claudeWeek = claudeAcc.windows.find(w => w.kind === "weekly")
    check(claude5h && near(claude5h.usedPercent, 15) && isIsoUtc(claude5h.resetsAt), "Claude 5h window mismatch")
    check(claudeWeek && near(claudeWeek.usedPercent, 80) && isIsoUtc(claudeWeek.resetsAt), "Claude weekly window mismatch")

    const claudeWeeklyAcc = quota.accounts.find(a => a.label.includes("Claude") && a.label.includes("WeeklyOnly"))
    check(claudeWeeklyAcc, "Missing Claude WeeklyOnly account in /quota.json")
    check(claudeWeeklyAcc.windows.length === 1, "Claude WeeklyOnly should expose only the active weekly window")
    check(
      claudeWeeklyAcc.windows[0].kind === "weekly" &&
        near(claudeWeeklyAcc.windows[0].usedPercent, 45) &&
        isIsoUtc(claudeWeeklyAcc.windows[0].resetsAt),
      "Claude WeeklyOnly window mismatch",
    )

    const agyAcc = quota.accounts.find(
      a => a.label.toLowerCase().includes("antigravity") || a.label.toLowerCase().includes("agy"),
    )
    check(agyAcc, "Missing Antigravity account in /quota.json")
    check(agyAcc.windows.length === 2, "Antigravity should have 2 enabled buckets (disabled bucket excluded)")
    check(!agyAcc.windows.some(w => near(w.usedPercent, 90)), "Disabled Antigravity bucket leaked into /quota.json")
    const agy5h = agyAcc.windows.find(w => w.kind === "session")
    const agyWeek = agyAcc.windows.find(w => w.kind === "weekly")
    check(agy5h && near(agy5h.usedPercent, 25) && isIsoUtc(agy5h.resetsAt), "Antigravity 5h bucket mismatch")
    check(agyWeek && near(agyWeek.usedPercent, 60) && agyWeek.resetsAt === undefined, "Antigravity invalid reset_time should omit resetsAt")

    // Provider filters
    const agyOnlyRes = await fetch(`${baseUrl}/quota.json?provider=agy`)
    check(agyOnlyRes.status === 200, "GET /quota.json?provider=agy expected 200")
    const agyOnly = validateQuotaPayload(await agyOnlyRes.json(), "quota.json?provider=agy")
    check(agyOnly.accounts.length === 1 && agyOnly.accounts[0].id === agyAcc.id, "provider=agy must return only Antigravity")

    const ccOnlyRes = await fetch(`${baseUrl}/quota.json?provider=codex,claude`)
    check(ccOnlyRes.status === 200, "GET /quota.json?provider=codex,claude expected 200")
    const ccOnly = validateQuotaPayload(await ccOnlyRes.json(), "quota.json?provider=codex,claude")
    check(ccOnly.accounts.length === 3, "provider=codex,claude must return 3 accounts")
    check(!ccOnly.accounts.some(a => a.id === agyAcc.id), "provider=codex,claude must exclude Antigravity")

    // /v0/management/auth-files requires a non-empty key even without VIBEROUTER_TOKEN
    check((await fetch(`${baseUrl}/v0/management/auth-files`)).status === 401, "auth-files without auth must return 401")

    const authHeaders = { authorization: "Bearer local-hub" }
    const filesRes = await fetch(`${baseUrl}/v0/management/auth-files`, { headers: authHeaders })
    check(filesRes.status === 200, `auth-files expected 200, got ${filesRes.status}`)
    const { files } = (await filesRes.json()) as { files: AuthFile[] }
    check(Array.isArray(files) && files.length === 3, `Expected 3 active auth-files, got ${files?.length}`)
    check(new Set(files.map(f => f.id)).size === files.length, "auth-files IDs must be unique")
    check(files.every(f => f.provider === "codex" || f.provider === "claude"), "auth-files must exclude agy")
    check(files.every(f => f.disabled === false), "auth-files entries must have disabled: false")
    check(!files.some(f => f.id.includes("Expired")), "auth-files must exclude expired profile")

    const mgmtHeaderRes = await fetch(`${baseUrl}/v0/management/auth-files`, {
      headers: { "x-management-key": "local-hub" },
    })
    check(mgmtHeaderRes.status === 200, "auth-files should accept X-Management-Key")

    const codexFile = files.find(f => f.provider === "codex")
    const claudeFile = files.find(f => f.provider === "claude" && f.id.includes("Default"))
    const claudeWeeklyFile = files.find(f => f.provider === "claude" && f.id.includes("WeeklyOnly"))
    check(codexFile && claudeFile && claudeWeeklyFile, "Expected Codex, Claude Default and Claude WeeklyOnly auth-files")

    // /v0/management/auth-files/models
    check(
      (await fetch(`${baseUrl}/v0/management/auth-files/models?name=${encodeURIComponent(codexFile.id)}`)).status === 401,
      "auth-files/models without auth must return 401",
    )
    const modelsRes = await fetch(
      `${baseUrl}/v0/management/auth-files/models?name=${encodeURIComponent(codexFile.id)}`,
      { headers: authHeaders },
    )
    check(modelsRes.status === 404, `auth-files/models expected 404 when authorized, got ${modelsRes.status}`)

    // /v0/management/api-call auth check
    check(
      (
        await fetch(`${baseUrl}/v0/management/api-call`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            auth_index: codexFile.auth_index,
            method: "GET",
            url: "https://chatgpt.com/backend-api/wham/usage",
            header: {},
          }),
        })
      ).status === 401,
      "api-call without auth must return 401",
    )

    // Codex usage
    const codexUsage = await apiCall(baseUrl, authHeaders, {
      auth_index: codexFile.auth_index,
      method: "GET",
      url: "https://chatgpt.com/backend-api/wham/usage",
    })
    check(codexUsage.status_code === 200, "Codex usage status_code must be 200")
    const codexBody = JSON.parse(codexUsage.body)
    const primary = codexBody?.rate_limit?.primary_window
    const secondary = codexBody?.rate_limit?.secondary_window
    check(
      primary && near(primary.used_percent, 30) && primary.limit_window_seconds === 18000 && primary.reset_at > nowSec,
      "Codex primary_window mismatch",
    )
    check(
      secondary &&
        near(secondary.used_percent, 60) &&
        secondary.limit_window_seconds === 604800 &&
        secondary.reset_at > nowSec,
      "Codex secondary_window mismatch",
    )

    // Codex reset credits
    const codexCredits = await apiCall(baseUrl, authHeaders, {
      auth_index: codexFile.auth_index,
      method: "GET",
      url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
    })
    check(codexCredits.status_code === 404 && codexCredits.body === "", "Codex reset credits should return 404 empty body")

    // Claude Default usage (both windows active)
    const claudeUsage = await apiCall(baseUrl, authHeaders, {
      auth_index: claudeFile.auth_index,
      method: "GET",
      url: "https://api.anthropic.com/api/oauth/usage",
    })
    check(claudeUsage.status_code === 200, "Claude Default usage status_code must be 200")
    const claudeBody = JSON.parse(claudeUsage.body)
    check(
      claudeBody?.five_hour && near(claudeBody.five_hour.utilization, 15) && isIsoUtc(claudeBody.five_hour.resets_at),
      "Claude five_hour mismatch",
    )
    check(
      claudeBody?.seven_day && near(claudeBody.seven_day.utilization, 80) && isIsoUtc(claudeBody.seven_day.resets_at),
      "Claude seven_day mismatch",
    )

    // Claude WeeklyOnly usage (partial expired window)
    const claudePartial = await apiCall(baseUrl, authHeaders, {
      auth_index: claudeWeeklyFile.auth_index,
      method: "GET",
      url: "https://api.anthropic.com/api/oauth/usage",
    })
    check(claudePartial.status_code === 200, "Claude WeeklyOnly usage status_code must be 200")
    const claudePartialBody = JSON.parse(claudePartial.body)
    check(claudePartialBody?.five_hour == null, "Expired Claude five_hour should be omitted/null")
    check(
      claudePartialBody?.seven_day &&
        near(claudePartialBody.seven_day.utilization, 45) &&
        isIsoUtc(claudePartialBody.seven_day.resets_at),
      "Claude WeeklyOnly seven_day mismatch",
    )

    // Disallowed / SSRF URLs and unknown auth_index
    for (const bad of [
      { auth_index: codexFile.auth_index, method: "GET", url: "http://127.0.0.1:1/secret" },
      { auth_index: claudeFile.auth_index, method: "GET", url: "https://evil.example/steal" },
      { auth_index: "nonexistent-index", method: "GET", url: "https://chatgpt.com/backend-api/wham/usage" },
    ]) {
      const res = await apiCall(baseUrl, authHeaders, bad)
      check(res.status_code === 404 && res.body === "", `Disallowed api-call (${bad.url}) must return 404 empty body`)
    }
  } finally {
    child.kill()
    await child.exited
    await Bun.$`rm -rf ${root}`
  }
}

async function runScenario2() {
  const root = (await Bun.$`mktemp -d`.text()).trim()
  const port = 18744
  const baseUrl = `http://127.0.0.1:${port}`
  const token = "hub-secret-token"
  const now = Date.now()

  const connections = [
    {
      id: "codex",
      provider: "codex",
      label: "Default",
      active: true,
      url: "",
      readings: [makeReading(60, 50, now + 4 * hour, now + 36 * hour, now - 60_000)],
    },
    {
      id: "claude",
      provider: "claude",
      label: "Default",
      active: true,
      url: "",
      readings: [makeReading(80, 70, now + 3 * hour, now + 48 * hour, now - 60_000)],
    },
  ]

  await Bun.write(`${root}/config.json`, JSON.stringify({ connections }))
  await Bun.write(`${root}/agy`, `#!/bin/sh\nexit 1\n`)
  await Bun.write(`${root}/codex`, codexStubScript(40, 50, Math.floor(now / 1000) + 4 * 3600, Math.floor(now / 1000) + 36 * 3600))
  await Bun.write(`${root}/claude`, `#!/bin/sh\nexit 1\n`)
  await Bun.$`chmod +x ${root}/agy ${root}/codex ${root}/claude`

  const child = await startServer({
    HOME: root,
    VIBEROUTER_HOME: root,
    PATH: `${root}:/usr/bin:/bin`,
    VIBEROUTER_PORT: String(port),
    VIBEROUTER_TOKEN: token,
  })

  try {
    await waitForReady(baseUrl, 0)
    // /quota.json auth checks
    check((await fetch(`${baseUrl}/quota.json`)).status === 401, "quota.json without token must return 401")
    check(
      (await fetch(`${baseUrl}/quota.json`, { headers: { authorization: "Bearer wrong-token" } })).status === 401,
      "quota.json with wrong Bearer token must return 401",
    )
    check(
      (await fetch(`${baseUrl}/quota.json`, { headers: { "x-viberouter-token": "wrong-token" } })).status === 401,
      "quota.json with wrong X-VibeRouter-Token must return 401",
    )
    const bearerQuota = await fetch(`${baseUrl}/quota.json`, {
      headers: { authorization: `Bearer ${token}` },
    })
    check(bearerQuota.status === 200, "quota.json with valid Bearer token must return 200")
    validateQuotaPayload(await bearerQuota.json(), "scenario2 quota.json Bearer")

    const headerQuota = await fetch(`${baseUrl}/quota.json`, {
      headers: { "x-viberouter-token": token },
    })
    check(headerQuota.status === 200, "quota.json with valid X-VibeRouter-Token must return 200")
    validateQuotaPayload(await headerQuota.json(), "scenario2 quota.json X-VibeRouter-Token")

    // /v0/management/auth-files auth checks
    check(
      (await fetch(`${baseUrl}/v0/management/auth-files`, { headers: { authorization: "Bearer wrong-token" } }))
        .status === 401,
      "auth-files with wrong Bearer token must return 401",
    )
    check(
      (await fetch(`${baseUrl}/v0/management/auth-files`, { headers: { "x-management-key": "wrong-token" } }))
        .status === 401,
      "auth-files with wrong X-Management-Key must return 401",
    )

    const authFilesBearer = await fetch(`${baseUrl}/v0/management/auth-files`, {
      headers: { authorization: `Bearer ${token}` },
    })
    check(authFilesBearer.status === 200, "auth-files with valid Bearer token must return 200")
    const { files } = (await authFilesBearer.json()) as { files: AuthFile[] }
    const codexFile = files.find(f => f.provider === "codex")
    check(codexFile, "Expected Codex auth-file in scenario 2")

    check(
      (await fetch(`${baseUrl}/v0/management/auth-files`, { headers: { "x-management-key": token } })).status === 200,
      "auth-files with valid X-Management-Key must return 200",
    )

    // /v0/management/api-call auth checks
    const payload = {
      auth_index: codexFile.auth_index,
      method: "GET",
      url: "https://chatgpt.com/backend-api/wham/usage",
      header: {},
    }
    check(
      (
        await fetch(`${baseUrl}/v0/management/api-call`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
          body: JSON.stringify(payload),
        })
      ).status === 401,
      "api-call with wrong token must return 401",
    )

    const validCallBearer = await apiCall(baseUrl, { authorization: `Bearer ${token}` }, payload)
    check(validCallBearer.status_code === 200, "api-call with valid Bearer token must return status_code 200")

    const validCallKey = await apiCall(baseUrl, { "x-management-key": token }, payload)
    check(validCallKey.status_code === 200, "api-call with valid X-Management-Key must return status_code 200")

    // Host header rejection (use raw socket because fetch() ignores forbidden Host header overrides)
    const badHostStatus = await rawGetStatus(port, "/quota.json", {
      Host: `evil.example:${port}`,
      Authorization: `Bearer ${token}`,
    })
    check(badHostStatus === 403, `Expected 403 for rejected Host header, got ${badHostStatus}`)
  } finally {
    child.kill()
    await child.exited
    await Bun.$`rm -rf ${root}`
  }
}

await runScenario1()
await runScenario2()
console.log("Passed T3 usage hub, HTTP quota source, auth-files, api-call and token/host checks")
