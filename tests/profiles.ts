const root = (await Bun.$`mktemp -d`.text()).trim()
const bin = process.env.VR_BIN ?? "target/release/viberouter"
const env = { HOME: root, VIBEROUTER_HOME: root, PATH: root + ":/usr/bin:/bin", VIBEROUTER_PORT: "18738" }
const headers = { "x-viberouter": "dashboard", "content-type": "application/json" }
const host = "http://127.0.0.1:18738/api/"
const state = async () => (await fetch(host + "state", { headers })).json()
function check(ok: unknown, message: string) { if (!ok) throw Error(message) }
async function edit(body: object, expected = 204) {
  const response = await fetch(host + "edit", { headers, method: "POST", body: JSON.stringify(body) })
  check(response.status === expected, JSON.stringify(body) + " " + await response.text())
}
async function waitFor(test: (s: any) => boolean) {
  for (let i = 0; i < 100; i++) {
    const s = await state()
    if (test(s)) return s
    await Bun.sleep(50)
  }
  throw Error("Status timeout")
}

await Bun.write(root + "/claude", `#!/bin/sh
if [ "$2" = status ]; then
  if [ -n "$CLAUDE_CONFIG_DIR" ] && [ ! -e "$CLAUDE_CONFIG_DIR/signed" ]; then echo '{"loggedIn":false}'; exit 1; fi
  echo '{"loggedIn":true}'; exit 0
fi
if [ "$2" = login ]; then sleep 0.3; echo logged-in > "$CLAUDE_CONFIG_DIR/signed"; fi
`)
await Bun.write(root + "/codex", `#!/bin/sh
if [ "$1" = login ]; then echo logged-in > "$CODEX_HOME/signed"; exit 0; fi
while read -r line; do case "$line" in
*'"initialize"'*) echo '{"id":1,"result":{}}';;
*account/read*) echo '{"id":2,"result":{"account":{"type":"chatgpt"}}}';;
*rateLimits/read*) echo '{"id":3,"result":{"rateLimits":{}}}';;
esac; done
`)
await Bun.write(root + "/agy", `#!/bin/sh
case "$1" in
  login) [ "$2" = --status ] && exit 0; echo logged-in > "$HOME/signed";;
  usage) echo '{"command":{"data":{"groups":[{"name":"Sample","buckets":[{"window":"weekly","remaining_fraction":0.4}]}]}}}';;
  *) echo "$HOME";;
esac
`)
await Bun.$`chmod +x ${root}/claude ${root}/codex ${root}/agy`
const child = Bun.spawn([bin], { env, stdout: "pipe", stderr: "inherit" })
try {
  await child.stdout.getReader().read()
  await waitFor(s => s.accountGroups.agy?.length && s.codex.codex)
  for (const provider of ["claude", "codex", "agy"]) {
    await edit({ action: "login", id: provider })
    const created = (await state()).connections.find((c: any) => c.provider === provider && c.id !== provider)
    check(created && !created.active, "Keep preferred account for " + provider)
    const id = created.id
    if (provider === "claude") {
      await edit({ action: "login", id: provider }, 409)
      await edit({ action: "delete", id }, 409)
    }
    await waitFor(s => s.codex[id] !== "Signing in")
    check(await Bun.file(root + "/profiles/" + id + "/signed").exists(), "Isolated sign-in for " + provider)
    check(!await Bun.file(root + "/signed").exists(), "Original profile unchanged")
    await edit({ action: "rename", id, label: "Work" })
    await edit({ action: "select", id })
    if (provider === "agy") {
      await waitFor(s => s.accountGroups[id]?.[0].buckets[0].history.length && s.accountGroups.agy?.length)
      const run = Bun.spawn([bin, "launch", "agy"], { env, stdout: "pipe" })
      check((await new Response(run.stdout).text()).trim() === root + "/profiles/" + id, "Antigravity launch")
    }
    await edit({ action: "delete", id })
    const after = await state()
    check(after.connections.some((c: any) => c.id === provider && c.active), "Preference restored")
    check(!after.connections.some((c: any) => c.id === id) && !after.accountGroups[id], "Profile removed")
    check(await Bun.file(root + "/profiles/" + id + "/signed").exists(), "CLI files preserved")
  }
  await edit({ action: "add", provider: "claude", label: "Empty" })
  const empty = (await state()).connections.find((c: any) => c.label === "Empty")
  await edit({ action: "login", id: empty.id })
  const result = await waitFor(s => s.codex[empty.id] === "Signed in")
  check(result.connections.length === 4, "Reuse confirmed empty profile")
  console.log("Passed sign-in isolation, profile management and quota checks")
} finally {
  child.kill()
  await child.exited
  await Bun.$`rm -r ${root}`
}
