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

## Codex accounts

In Providers, choose Codex, add a profile and click Sign in with Codex. Complete the browser flow on the server machine. If the browser fails to open, run the login command below in a terminal. Each new profile becomes the default for future launches. Removing a profile drops its dashboard entry and leaves its local CLI directory intact.

```sh
./target/release/viberouter launch codex --account "Work" login
./target/release/viberouter launch codex --account "Work"
./target/release/viberouter launch codex --account "Default"
```

The account override affects only that invocation. Codex handles ChatGPT requests directly. For API traffic, configure an OpenAI-compatible endpoint below, set the same VIBEROUTER_TOKEN in the server and client environments, and set OPENAI_API_KEY in the client. Run `./target/release/viberouter launch codex --relay` to send Responses requests through VibeRouter. This uses the API key and the selected API endpoint independently of ChatGPT subscriptions.

Run `bun tests/codex.ts` with Codex installed to check profile selection and streaming against a local provider.

## Set up the usual Codex and Claude Code commands

When VibeRouter runs on your computer, start it with `VIBEROUTER_LOCAL_SETUP=1` and your existing relay token. Select a compatible endpoint in Providers, then open Set up proxy and click Apply. VibeRouter updates your user-level client config and saves a backup beside it. Reopen the client to load the new settings. To undo the change, restore the backup or remove the added provider settings if the file was new.

On a server, leave local setup off and use Setup instructions in Providers. The instructions show an SSH tunnel and the config to apply on your computer. The clients need `VIBEROUTER_TOKEN` and the selected API endpoint's key in their environment. Claude Code also needs its custom header as shown in the setup dialog. Proxy requests use the compatible endpoint's billing.

## Compatible APIs

Use a trusted single-user machine. Local processes can edit dashboard settings, including upstream destinations. Set a private `VIBEROUTER_TOKEN` in the server environment before starting to enable API forwarding. Leave it unset for dashboard and CLI use only.

In APIs, add and select an HTTPS base URL for each API family. Save an optional endpoint API key and choose View models to query its catalog. Saved keys are stored in the local configuration file, excluded from dashboard responses and request logs, and used in place of client API credentials for forwarding. A trailing `/v1` is optional. Loopback HTTP works for local servers. Send POST requests to the local server with `X-VibeRouter-Token` set to the local token. If the endpoint has no saved key, supply the upstream credentials in their usual headers. The relay strips the local token.

- OpenAI-compatible endpoints accept `/v1/chat/completions` and `/v1/responses`.
- Anthropic-compatible endpoints accept `/v1/messages`.

The server keeps the latest 200 request metadata entries in memory. Change the port with `VIBEROUTER_PORT` and the data directory with `VIBEROUTER_HOME` (default `~/.viberouter`).

## Quotas

Every minute VibeRouter checks each Codex profile through the official app server. New Codex readings go to `readings.jsonl` in the data directory. VibeRouter merges them into `config.json` at startup, when you save a setting, or when the journal reaches 1 MiB. Back up both files together. Charts require both five-hour and weekly windows. If monitoring fails, the graph retains the last reading. The dashboard checks saved data every 15 seconds. For other CLIs, use Record limits to enter percentages and reset times. The chart converts weekly quota into five-hour equivalents using the measured usage rates and shows the lower balance. Use the zoom controls to view an hour, six hours, a day or the full forecast. The forecast estimates usage from changes in the reported percentages and simulates continued use until the next weekly reset. Weekly usage pauses during five-hour lockouts.

## Verification

Run `bunx --bun tsc`, `cargo fmt --check` and, after a release build, `bun tests/smoke.ts` and `bun tests/history.ts`. Both use an isolated configuration. The smoke test uses a loopback provider. The history test uses a stub Codex to check the quota journal and restart recovery.

See the [plan and benchmark results](PLAN.md) and [original design gallery](opendesign/mockups/provider-comparison/index.html). Provider artwork comes from [Lobe Icons](https://github.com/lobehub/lobe-icons). Interface icons come from [Lucide](https://lucide.dev).
