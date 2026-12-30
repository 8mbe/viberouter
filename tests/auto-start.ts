import { hour } from "../ui/quota"

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message)
}

type PingRecord = {
  env: Record<string, string>
  args: string[]
}

async function readPings(path: string): Promise<PingRecord[]> {
  const file = Bun.file(path)
  if (!(await file.exists())) return []
  const text = await file.text()
  const records: PingRecord[] = []
  let current: PingRecord | null = null
  for (const line of text.split("\n")) {
    if (line === "END") {
      if (current) records.push(current)
      current = null
      continue
    }
    if (line === "ARGS:") {
      if (!current) current = { env: {}, args: [] }
      continue
    }
    if (line.startsWith("ENV:")) {
      if (!current) current = { env: {}, args: [] }
      const rest = line.slice(4)
      const eq = rest.indexOf("=")
      if (eq !== -1) current.env[rest.slice(0, eq)] = rest.slice(eq + 1)
      continue
    }
    if (line.startsWith("ARG:")) {
      if (!current) current = { env: {}, args: [] }
      current.args.push(line.slice(4))
    }
  }
  return records
}

function assertEmptyOrUnset(env: Record<string, string>, key: string, context: string) {
  const val = env[key]
  check(val === "<UNSET>" || val === "", `${context}: expected ${key} to be empty/unset, got ${JSON.stringify(val)}`)
}

function assertArgsEqual(actual: string[], expected: string[], context: string) {
  check(
    actual.length === expected.length && actual.every((v, i) => v === expected[i]),
    `${context}: expected args ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  )
}

const root = (await Bun.$`mktemp -d`.text()).trim()
const logsDir = `${root}/logs`
await Bun.$`mkdir -p ${logsDir}`

const port = 18768
const baseUrl = `http://127.0.0.1:${port}`
const headers = {
  "x-viberouter": "dashboard",
  "content-type": "application/json",
}
const bin = process.env.VR_BIN ?? `${process.cwd()}/target/release/viberouter`
const env: Record<string, string> = {
  HOME: root,
  VIBEROUTER_HOME: root,
  PATH: `${root}:/usr/bin:/bin`,
  VIBEROUTER_PORT: String(port),
  VIBEROUTER_TOKEN: "auto-start-test",
  ANTHROPIC_BASE_URL: "https://example.invalid",
  ANTHROPIC_API_KEY: "should-be-cleared",
  ANTHROPIC_AUTH_TOKEN: "should-be-cleared",
  ANTHROPIC_CUSTOM_HEADERS: "X-Bad: 1",
  OPENAI_API_KEY: "should-be-cleared",
}

const now = Date.now()
const makeReading = (short: number, week: number, shortReset: number, weekReset: number, time = now - 60_000) => ({
  short,
  week,
  time,
  short_reset: shortReset,
  week_reset: weekReset,
})

const pastResetSec = Math.floor((now - 10_000) / 1000)
const futureWeekSec = Math.floor((now + 48 * hour) / 1000)
const pastIso = new Date(now - 10_000).toISOString()
const futureIso = new Date(now + 48 * hour).toISOString()

const connections = [
  {
    id: "openai-api",
    provider: "openai",
    label: "Test API",
    active: true,
    url: "http://127.0.0.1:1",
    readings: [],
  },
  {
    id: "claude",
    provider: "claude",
    label: "Default",
    active: true,
    url: "",
    readings: [makeReading(40, 60, now - 10_000, now + 24 * hour)],
  },
  {
    id: "claude-1",
    provider: "claude",
    label: "Secondary",
    active: false,
    url: "",
    readings: [makeReading(50, 70, now - 10_000, now + 24 * hour)],
  },
  {
    id: "claude-weekly",
    provider: "claude",
    label: "WeeklyExhausted",
    active: false,
    url: "",
    readings: [makeReading(0, 0, now - 10_000, now + 24 * hour)],
  },
  {
    id: "claude-out",
    provider: "claude",
    label: "SignedOut",
    active: false,
    url: "",
    readings: [makeReading(40, 60, now - 10_000, now + 24 * hour)],
  },
  {
    id: "claude-fail",
    provider: "claude",
    label: "FailPing",
    active: false,
    url: "",
    readings: [makeReading(40, 60, now - 10_000, now + 24 * hour)],
  },
  {
    id: "codex",
    provider: "codex",
    label: "Default",
    active: true,
    url: "",
    readings: [],
  },
  {
    id: "codex-off",
    provider: "codex",
    label: "Disabled",
    active: false,
    url: "",
    readings: [makeReading(50, 80, now - 10_000, now + 24 * hour)],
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

await Bun.write(`${root}/config.json`, JSON.stringify({ connections }))

// Stub claude binary
await Bun.write(
  `${root}/claude`,
  `#!/bin/sh
if [ -n "$CLAUDE_CONFIG_DIR" ]; then
  profile="\${CLAUDE_CONFIG_DIR##*/}"
else
  profile="default"
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ "$profile" = "claude-out" ]; then
    echo '{"loggedIn":false}'
    exit 1
  fi
  echo '{"loggedIn":true}'
  exit 0
fi
log="${logsDir}/claude-\${profile}.log"
{
  printf 'ENV:ANTHROPIC_BASE_URL=%s\\n' "\${ANTHROPIC_BASE_URL-<UNSET>}"
  printf 'ENV:ANTHROPIC_API_KEY=%s\\n' "\${ANTHROPIC_API_KEY-<UNSET>}"
  printf 'ENV:ANTHROPIC_AUTH_TOKEN=%s\\n' "\${ANTHROPIC_AUTH_TOKEN-<UNSET>}"
  printf 'ENV:ANTHROPIC_CUSTOM_HEADERS=%s\\n' "\${ANTHROPIC_CUSTOM_HEADERS-<UNSET>}"
  printf 'ENV:VIBEROUTER_TOKEN=%s\\n' "\${VIBEROUTER_TOKEN-<UNSET>}"
  printf 'ARGS:\\n'
  for arg in "$@"; do
    printf 'ARG:%s\\n' "$arg"
  done
  printf 'END\\n'
} >> "$log"
if [ "$profile" = "claude-fail" ]; then
  echo "Upstream temporary error" >&2
  exit 1
fi
exit 0
`,
)

// Stub codex binary
await Bun.write(
  `${root}/codex`,
  `#!/bin/sh
if [ -n "$CODEX_HOME" ]; then
  profile="\${CODEX_HOME##*/}"
else
  profile="default"
fi
if [ "$1" = "app-server" ]; then
  while read -r line; do
    case "$line" in
      *'"initialize"'*) echo '{"id":1,"result":{}}' ;;
      *account/read*) echo '{"id":2,"result":{"account":{"type":"chatgpt"}}}' ;;
      *rateLimits/read*)
        if [ "$profile" = "default" ]; then
          echo '{"id":3,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":0,"windowDurationMins":300},"secondary":{"usedPercent":20,"windowDurationMins":10080,"resetsAt":${futureWeekSec}}}}}'
        else
          echo '{"id":3,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":50,"windowDurationMins":300,"resetsAt":${pastResetSec}},"secondary":{"usedPercent":20,"windowDurationMins":10080,"resetsAt":${futureWeekSec}}}}}'
        fi
        ;;
    esac
  done
  exit 0
fi
log="${logsDir}/codex-\${profile}.log"
{
  printf 'ENV:OPENAI_API_KEY=%s\\n' "\${OPENAI_API_KEY-<UNSET>}"
  printf 'ENV:VIBEROUTER_TOKEN=%s\\n' "\${VIBEROUTER_TOKEN-<UNSET>}"
  printf 'ARGS:\\n'
  for arg in "$@"; do
    printf 'ARG:%s\\n' "$arg"
  done
  printf 'END\\n'
} >> "$log"
exit 0
`,
)

// Stub agy binary
const agyUsagePayload = {
  command: {
    data: {
      groups: [
        {
          name: "Gemini",
          buckets: [
            { window: "5h", remaining_fraction: 0.5, reset_time: pastIso },
            { window: "weekly", remaining_fraction: 0.6, reset_time: futureIso },
          ],
        },
      ],
    },
  },
}
await Bun.write(
  `${root}/agy`,
  `#!/bin/sh
if [ "$HOME" = "${root}" ]; then
  profile="default"
else
  profile="\${HOME##*/}"
fi
if [ "$1" = "login" ] && [ "$2" = "--status" ]; then
  exit 0
fi
if [ "$1" = "usage" ]; then
  echo '${JSON.stringify(agyUsagePayload)}'
  exit 0
fi
log="${logsDir}/agy-\${profile}.log"
{
  printf 'ENV:VIBEROUTER_TOKEN=%s\\n' "\${VIBEROUTER_TOKEN-<UNSET>}"
  printf 'ARGS:\\n'
  for arg in "$@"; do
    printf 'ARG:%s\\n' "$arg"
  done
  printf 'END\\n'
} >> "$log"
exit 0
`,
)

await Bun.$`chmod +x ${root}/claude ${root}/codex ${root}/agy`

async function startServer() {
  const proc = Bun.spawn([bin], { env, stdout: "pipe", stderr: "inherit" })
  const { done } = await proc.stdout.getReader().read()
  check(!done, "Server failed to start")
  return proc
}

async function getState(): Promise<any> {
  const res = await fetch(`${baseUrl}/api/state`, { headers })
  check(res.status === 200, `GET /api/state expected 200, got ${res.status}`)
  return res.json()
}

async function edit(body: object, expectedStatus = 204) {
  const res = await fetch(`${baseUrl}/api/edit`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
  const text = await res.text()
  check(
    res.status === expectedStatus,
    `POST /api/edit ${JSON.stringify(body)} expected ${expectedStatus}, got ${res.status}: ${text}`,
  )
}

async function waitFor(predicate: (state: any) => boolean, description: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  let last: any
  while (Date.now() < deadline) {
    last = await getState()
    if (predicate(last)) return last
    await Bun.sleep(100)
  }
  throw Error(`Timed out waiting for ${description}; last state: ${JSON.stringify({
    autoStartLimits: last?.autoStartLimits,
    autoStartStatus: last?.autoStartStatus,
    codex: last?.codex,
  })}`)
}

let child = await startServer()
try {
  // Wait for initial probes to populate codex status and agy groups.
  const initial = await waitFor(
    s =>
      s.codex?.codex === "5h and weekly limits unavailable" &&
      Boolean(s.codex?.["codex-off"]) &&
      Array.isArray(s.accountGroups?.agy) &&
      s.accountGroups.agy.length > 0,
    "initial codex and agy probes",
  )

  // 1. Settings API validation & persistence
  check("autoStartLimits" in initial, "state must expose autoStartLimits")
  check("autoStartStatus" in initial, "state must expose autoStartStatus")
  await edit({ action: "auto-start-limits" }, 400)
  await edit({ action: "auto-start-limits", auto_start_limits: { "openai-api": true } }, 400)
  await edit({ action: "auto-start-limits", auto_start_limits: { "nonexistent-id": true } }, 400)

  await edit({ action: "auto-start-limits", auto_start_limits: { "claude-1": true } }, 204)
  const enabledState = await waitFor(
    s => s.autoStartLimits?.["claude-1"] === true && s.autoStartStatus?.["claude-1"]?.state === "pinged",
    "claude-1 enabled and pinged",
  )
  check(typeof enabledState.autoStartStatus["claude-1"].lastPing === "number", "claude-1 lastPing must be a number")

  // Verify persistence across server restart.
  child.kill()
  await child.exited
  child = await startServer()
  const restarted = await waitFor(
    s => s.autoStartLimits?.["claude-1"] === true && s.autoStartStatus?.["claude-1"]?.state === "pinged",
    "claude-1 autoStartLimits persisted across restart and pinged",
  )
  check(restarted.autoStartLimits["claude-1"] === true, "autoStartLimits did not persist across restart")

  // Verify deleting secondary CLI profile cleans up autoStartLimits and autoStartStatus.
  await edit({ action: "delete", id: "claude-1" }, 204)
  const afterDelete = await getState()
  check(!afterDelete.autoStartLimits["claude-1"], "delete must remove profile from autoStartLimits")
  check(!afterDelete.autoStartStatus["claude-1"], "delete must remove profile from autoStartStatus")

  // 2–7. Enable claude, claude-weekly, claude-out, claude-fail, codex, agy (keep codex-off disabled).
  await edit(
    {
      action: "auto-start-limits",
      auto_start_limits: {
        claude: true,
        "claude-weekly": true,
        "claude-out": true,
        "claude-fail": true,
        codex: true,
        agy: true,
      },
    },
    204,
  )

  const settled = await waitFor(
    s =>
      s.autoStartStatus?.claude?.state === "pinged" &&
      s.autoStartStatus?.codex?.state === "pinged" &&
      s.autoStartStatus?.agy?.state === "pinged" &&
      s.autoStartStatus?.["claude-fail"]?.state === "error" &&
      s.codex?.["claude-out"] === "Signed out",
    "all auto-start scenarios to settle",
  )

  // 2. Claude expired 5-hour window auto-ping & env isolation
  check(typeof settled.autoStartStatus.claude.lastPing === "number", "claude lastPing must be a number")
  const claudePings = await readPings(`${logsDir}/claude-default.log`)
  check(claudePings.length === 1, `Expected 1 claude ping, got ${claudePings.length}`)
  assertArgsEqual(
    claudePings[0].args,
    ["-p", "--no-session-persistence", "--tools", "", "ping"],
    "claude ping args",
  )
  check(
    claudePings[0].env.ANTHROPIC_BASE_URL === "https://api.anthropic.com",
    `claude ANTHROPIC_BASE_URL mismatch: ${JSON.stringify(claudePings[0].env.ANTHROPIC_BASE_URL)}`,
  )
  assertEmptyOrUnset(claudePings[0].env, "ANTHROPIC_API_KEY", "claude")
  assertEmptyOrUnset(claudePings[0].env, "ANTHROPIC_AUTH_TOKEN", "claude")
  assertEmptyOrUnset(claudePings[0].env, "ANTHROPIC_CUSTOM_HEADERS", "claude")
  assertEmptyOrUnset(claudePings[0].env, "VIBEROUTER_TOKEN", "claude")

  // 5. Codex unstarted 5-hour window & native env override
  check(typeof settled.autoStartStatus.codex.lastPing === "number", "codex lastPing must be a number")
  const codexPings = await readPings(`${logsDir}/codex-default.log`)
  check(codexPings.length === 1, `Expected 1 codex ping, got ${codexPings.length}`)
  assertArgsEqual(
    codexPings[0].args,
    ["exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "-c", 'model_provider="openai"', "ping"],
    "codex ping args",
  )
  assertEmptyOrUnset(codexPings[0].env, "OPENAI_API_KEY", "codex")
  assertEmptyOrUnset(codexPings[0].env, "VIBEROUTER_TOKEN", "codex")

  // 6. Antigravity expired 5h session bucket
  check(typeof settled.autoStartStatus.agy.lastPing === "number", "agy lastPing must be a number")
  const agyPings = await readPings(`${logsDir}/agy-default.log`)
  check(agyPings.length === 1, `Expected 1 agy ping, got ${agyPings.length}`)
  assertArgsEqual(
    agyPings[0].args,
    ["-p", "--disable-slash-commands", "--print-timeout", "30s", "ping"],
    "agy ping args",
  )
  assertEmptyOrUnset(agyPings[0].env, "VIBEROUTER_TOKEN", "agy")

  // 7. Error reporting check
  check(
    typeof settled.autoStartStatus["claude-fail"].error === "string" &&
      settled.autoStartStatus["claude-fail"].error.includes("Upstream temporary error"),
    `claude-fail error mismatch: ${JSON.stringify(settled.autoStartStatus["claude-fail"])}`,
  )

  // Wait briefly and verify no duplicate ping for the same short_reset & skipped accounts stayed skipped.
  await Bun.sleep(1500)
  check((await readPings(`${logsDir}/claude-default.log`)).length === 1, "Duplicate claude ping sent for same short_reset")
  check((await readPings(`${logsDir}/codex-default.log`)).length === 1, "Duplicate codex ping sent")
  check((await readPings(`${logsDir}/agy-default.log`)).length === 1, "Duplicate agy ping sent")

  // 3. Weekly-exhausted & disabled accounts are skipped
  check((await readPings(`${logsDir}/claude-claude-weekly.log`)).length === 0, "Weekly-exhausted claude profile must not be pinged")
  check((await readPings(`${logsDir}/codex-codex-off.log`)).length === 0, "Disabled codex profile must not be pinged")

  // 4. Signed-out Claude profile is skipped
  check((await readPings(`${logsDir}/claude-claude-out.log`)).length === 0, "Signed-out claude profile must not be pinged")

  const postWait = await getState()
  check(!postWait.autoStartStatus["claude-weekly"], "claude-weekly must not have autoStartStatus")
  check(!postWait.autoStartStatus["codex-off"], "codex-off must not have autoStartStatus")
  check(!postWait.autoStartStatus["claude-out"], "claude-out must not have autoStartStatus")
  check(postWait.codex["claude-out"] === "Signed out", "claude-out should remain Signed out")

  // 7b. Disable claude-fail and verify its autoStartStatus is cleared.
  await edit(
    {
      action: "auto-start-limits",
      auto_start_limits: {
        claude: true,
        "claude-weekly": true,
        "claude-out": true,
        "claude-fail": false,
        codex: true,
        agy: true,
      },
    },
    204,
  )
  const afterDisable = await getState()
  check(!afterDisable.autoStartLimits["claude-fail"], "claude-fail must be removed from autoStartLimits when disabled")
  check(!afterDisable.autoStartStatus["claude-fail"], "claude-fail must be cleared from autoStartStatus when disabled")
  check(afterDisable.autoStartStatus.claude?.state === "pinged", "claude status should remain pinged")
  check(afterDisable.autoStartStatus.codex?.state === "pinged", "codex status should remain pinged")
  check(afterDisable.autoStartStatus.agy?.state === "pinged", "agy status should remain pinged")

  console.log("Passed auto-start validation, persistence, cleanup, Claude/Codex/Agy ping, skip, and error checks")
} finally {
  child.kill()
  await child.exited
  await Bun.$`rm -rf ${root}`
}
