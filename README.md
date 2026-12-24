# VibeRouter

VibeRouter runs a local Rust server with an embedded React dashboard. Install Bun and stable Rust, then run these commands from the project directory.

```sh
bun install --frozen-lockfile
bun run start
```

Open [the dashboard](http://127.0.0.1:8317). The build bundles React, CSS and provider icons into the binary. After the first build you can run `./target/release/viberouter` directly. Run `bun run start` again after UI changes.

## Official CLIs

Choose a profile in Providers and launch the installed vendor CLI through VibeRouter.

```sh
./target/release/viberouter launch codex
./target/release/viberouter launch claude
./target/release/viberouter launch agy
```

Default profiles inherit the CLI environment. Additional Codex and Claude Code profiles get separate configuration directories. Sign in through the CLI for each new profile. Antigravity uses its native account selection. Changes apply on the next launch. CLI traffic goes directly to the provider and stays out of the relay logs.

## Compatible APIs

Use a trusted single-user machine. Local processes can edit dashboard settings, including upstream destinations. Set a private `VIBEROUTER_TOKEN` in the server environment before starting to enable API forwarding. Leave it unset for dashboard and CLI use only.

In Providers, add and select an HTTPS base URL for each API family. A trailing `/v1` is optional. Loopback HTTP works for local servers. Send POST requests to the local server with `X-VibeRouter-Token` set to the local token and the upstream's usual API credentials in separate headers. The relay strips the local token.

- OpenAI-compatible endpoints accept `/v1/chat/completions` and `/v1/responses`.
- Anthropic-compatible endpoints accept `/v1/messages`.

The server keeps the latest 200 request metadata entries in memory. Change the port with `VIBEROUTER_PORT` and the data directory with `VIBEROUTER_HOME` (default `~/.viberouter`).

## Quotas

Use Record limits to enter remaining percentages and reset times from the CLI. The dashboard checks saved data every 15 seconds. It cannot retrieve live provider balances yet. The chart takes the lower of the five-hour and weekly balances. Multiple readings let it estimate future usage.

## Verification

Run `bunx --bun tsc`, `cargo fmt --check` and, after a release build, `bun tests/smoke.ts`. The smoke test uses an isolated configuration and a loopback provider.

See the [plan and benchmark results](PLAN.md) and [original design gallery](opendesign/mockups/provider-comparison/index.html). Provider artwork comes from [Lobe Icons](https://github.com/lobehub/lobe-icons). Interface icons come from [Lucide](https://lucide.dev).
