# VibeRouter

VibeRouter runs a local Rust server with an embedded React dashboard. Install Bun and stable Rust, then run these commands from the project directory.

```sh
bun install --frozen-lockfile
bun run start
```

Open [the dashboard](http://127.0.0.1:8317). The build bundles React, CSS and provider icons into the binary. After the first build you can run `./target/release/viberouter` directly. Run `bun run start` again after UI changes.

## Linux installation

After the release build, run `bash packaging/install.sh` to install the executable under `~/.local/bin` and enable the VibeRouter user service at login. Stop any manually launched instance first. The service reads optional settings from `~/.config/viberouter/environment`. Restart with `systemctl --user restart viberouter`.

## Official CLIs

Launch the installed vendor CLI through VibeRouter. For new Codex and Claude Code sessions, the launcher selects the highest available five-hour balance capped by the estimated weekly equivalent. Providers sets the preference for ties and missing readings. Use `--account "Work"` immediately after the CLI name to pick a specific profile.

The CLI keeps its profile for the life of the process. At zero, a new launch can select another available profile. Resume by session UUID looks for the original profile in local history filenames. Continue uses the most recent launch for this working directory. When multiple terminals share a directory, specify the profile or session UUID to disambiguate.

```sh
./target/release/viberouter launch codex
./target/release/viberouter launch claude
./target/release/viberouter launch agy
```

Default profiles inherit the CLI environment. Additional Codex and Claude Code profiles get separate configuration directories. Each additional Antigravity profile has its own home and XDG directories. Antigravity launches the preferred profile unless you pass `--account`. Changes apply on the next launch. CLI traffic goes directly to the provider and stays out of the relay logs.

## Agent Client Protocol

### ACP agents inside VibeRouter

Add local ACP agent commands under **APIs → Add endpoint → ACP agent (local command)**—for example, `/home/admin/.local/bin/mirasim-acp`—with optional CLI arguments and environment overrides. VibeRouter spawns the agent over stdio JSON-RPC 2.0 to:

- Monitor `_meta.t3code.usageLimits` on the **Quotas** page and in `/quota.json` (queried periodically and refreshed during model discovery, probes, and relay requests).
- Discover advertised models via `session/new` (`models.availableModels` and `configOptions`) and expose them in `/api/models/{id}`, `/v1/models`, and `/claude/v1/models`.
- Test connectivity and measure latency via **Test model** (`/api/models/{id}/test`).
- Relay `/v1/chat/completions`, `/v1/responses`, and `/v1/messages` requests (streaming SSE and non-streaming), automatically cancelling `session/request_permission` prompts.

### Using VibeRouter as an ACP command

Start VibeRouter, then add a **Local command** in T3 Code or another ACP client. Set **Executable** to the absolute path to `viberouter` and **Arguments** to `acp claude` for Claude Code or `acp codex` for Codex. The editor needs Bun on its `PATH`. The first launch downloads the adapter and its bundled CLI.

VibeRouter selects a profile when the ACP process starts and keeps it for the life of the process. Append `--account "Work"` to select a profile. For a subscription, sign in with `viberouter launch claude --account "Work" auth login` or `viberouter launch codex --account "Work" login`. To use saved API keys without a subscription, choose **API only** for that client in VibeRouter Settings, then start a new ACP connection.

In API-only mode, Claude Code adds the relay's advertised models to its picker. To start either adapter on a specific model, append `--model MODEL`. For example, use `acp codex --model my-api-model` for a model outside Codex's built-in list.

Set `VIBEROUTER_PORT` and `VIBEROUTER_HOME` in the ACP client if your local server uses custom values. If the relay requires `VIBEROUTER_TOKEN`, give the ACP command the same value.

## Provider accounts

Choose Claude Code, Codex or Antigravity under Accounts to compare profiles, rename them or choose a preferred account. Removing a profile drops its dashboard entry and quota history. Its CLI files stay on disk.

Sign in opens the browser on the server machine. If the selected profile has readings, is already in use or has an unknown login state, VibeRouter creates a separate profile and keeps your current preference. Add profile lets you name a new preferred profile before signing in. To sign in through a terminal, specify an empty profile by name.

```sh
./target/release/viberouter launch codex --account "Work" login
./target/release/viberouter launch codex --account "Work"
./target/release/viberouter launch codex --account "Default"
```

The account override affects only that invocation. Codex handles ChatGPT requests directly. For API traffic, configure an OpenAI-compatible endpoint below and set `OPENAI_API_KEY` in the client. If the server sets `VIBEROUTER_TOKEN`, set the same value in the client. Run `./target/release/viberouter launch codex --relay` to send Responses requests through VibeRouter. This uses the API key and the selected API endpoint independently of ChatGPT subscriptions.

Run `bun tests/codex.ts` and `bun tests/codex.ts --no-token` with Codex installed to check profile selection and streaming against a local provider.

## Set up the usual Codex and Claude Code commands

When VibeRouter runs on your computer, start it with `VIBEROUTER_LOCAL_SETUP=1`. Open Set up proxy and click Apply to write the current dashboard URL into your user-level client config. VibeRouter saves a backup beside the file. Reopen the client to load the settings. To undo the change, restore the backup or remove the added settings.

On a server, leave local setup off and use Setup instructions in Providers. The instructions show an SSH tunnel and the config to apply on your computer. When the server requires a relay token, the dialog shows how to configure it.

## Request routing

Choose **Subscription first** or **API only** for each client in Settings. The default is **Subscription first**. VibeRouter tries the signed-in subscription, then tries saved API endpoints that offer the requested model. If the request has no subscription credentials, VibeRouter starts with the APIs. VibeRouter sends subscription credentials only to the first-party backend.

When several APIs offer the same model, VibeRouter tries the endpoints in the order shown in APIs. If the provider returns an error or fails to respond, VibeRouter tries the next matching endpoint. Once a provider accepts the request, VibeRouter uses that response. Each API request uses the selected endpoint's billing.

When the API family and model ID match, VibeRouter forwards the original Codex Responses or Claude Code Messages body byte for byte. It passes through CLI metadata such as session IDs and the user agent, replaces credentials with the saved endpoint key, and strips subscription-only OAuth flags for custom APIs.

VibeRouter translates Messages, Responses, and Chat Completions requests across API families for text, images, and function tools. For OpenAI-compatible endpoints selected by Claude Code, it tries Chat Completions and uses Responses if the endpoint rejects that route. Other harnesses can use the Messages or OpenAI-compatible URLs and share the corresponding Claude Code or Codex setting. An API route needs a saved endpoint key. To use Claude Code without a Claude account, select the API key option in its setup dialog.

VibeRouter refreshes catalogs in the background on startup, after configuration changes and every 15 minutes. IDs such as `gpt-6.3-astra` and `gpt-6-3-astra` resolve to the same model. The relay lists each model once and sends the selected endpoint its own spelling. Use **Disable** in an endpoint's model list to exclude that model from routing through that endpoint.

Run `viberouter launch codex -m gpt-6.3-astra` or `viberouter launch claude --model MODEL`. Without a model flag, VibeRouter looks for a configured model in the client profile. Explicit account selection, resume and manual relay commands bypass these rules. Model preferences apply at launch. Requests pinned to an endpoint by the launcher use that endpoint for the session. The launcher authenticates its endpoint-specific requests using the local user’s private `launcher.token` file.

## Compatible APIs

Use a trusted single-user machine. Local processes can edit dashboard settings, including upstream destinations. When `VIBEROUTER_TOKEN` is unset or empty, the relay accepts any nonempty key in `Authorization: Bearer <key>` or `X-API-Key`. Anyone who can reach the relay can use a saved endpoint key and incur charges. If the Claude Code endpoint has no saved key, Claude Code must supply the upstream key in `X-API-Key`.

To restrict access, set `VIBEROUTER_TOKEN` in the server environment and restart VibeRouter. Clients must then send the matching `X-VibeRouter-Token` header for HTTP and WebSocket requests. Claude Code can also send the relay token as a bearer token on the dedicated `/claude` routes.

In APIs, add the HTTPS base URL for each endpoint. Save an optional endpoint API key and choose View models to query its catalog. VibeRouter encrypts saved keys using Linux `systemd-creds --user` and verifies decryption before saving. Existing plaintext keys migrate at startup. Keep your original keys available when changing machines or users. Saved keys take precedence over client credentials during forwarding. A trailing `/v1` is optional. Loopback HTTP works for local servers. If the endpoint has no saved key, supply the upstream credentials in their usual headers. The relay strips the local token.

- OpenAI-compatible endpoints accept `/v1/chat/completions` and `/v1/responses`. The latter also accepts WebSocket upgrades. Codex setup enables WebSockets. The relay can tunnel a connection to a single unrestricted OpenAI-compatible API or a pinned launcher endpoint. When routing depends on the model or subscription fallback, the relay returns 426 so Codex uses HTTP streaming. Run Codex setup again to enable WebSockets in an existing profile.
- The relay uses the same endpoint, proxy and API key for both transports. It opens one upstream connection per WebSocket and logs the handshake. If an endpoint rejects the upgrade with HTTP 404, 405, 426 or 501, VibeRouter returns 426 so Codex can fall back to HTTP. VibeRouter never replays a turn.
- Anthropic-compatible endpoints accept `/v1/messages`.

The server keeps the latest 200 request metadata entries in memory. Change the port with `VIBEROUTER_PORT` and the data directory with `VIBEROUTER_HOME` (default `~/.viberouter`).

## Quotas

Every minute VibeRouter checks each Codex profile through the official app server. New Codex readings go to `readings.jsonl` in the data directory. VibeRouter merges them into `config.json` at startup, when you save a setting, or when the journal reaches 1 MiB. Back up both files together. Charts require both five-hour and weekly windows. If monitoring fails, the graph retains the last reading. The dashboard checks saved data every 15 seconds. Interactive `viberouter launch claude` sessions supply the five-hour and weekly counters through a session-specific status line. This takes over the status line for that launch. With custom `--settings`, print mode, or unavailable counters, use Record limits. Antigravity reports its native quota groups every five minutes via `agy usage --json`. Its graphs show up to seven days of samples collected since the server started.

Codex token counts come from recent usage events in the last 512 KiB of up to eight recently updated local sessions under the current and previous UTC dates. Claude Code reports cache reads in its status line. After two samples with at least half the input served from cache, the forecast uses measured quota changes during the cache-heavy stretch. Only aggregate counts go into the quota history.

The chart converts weekly quota into five-hour equivalents using the measured usage rates and shows the lower balance. Use the zoom controls to view an hour, six hours, a day or the full forecast. The forecast estimates usage from changes in the reported percentages and simulates continued use until the next weekly reset. Weekly usage pauses during five-hour lockouts.

## Custom API balances

In **APIs**, add or edit an endpoint to enter its current USD balance. Leave it blank to track usage alone. VibeRouter automatically fetches the public OpenRouter pricing catalog in the background (sending no endpoint URL, model ID, or API key) and auto-assigns matching prices to used models — including normalized names and date-suffixed snapshots like `gpt-4o-2024-11-20` or `claude-3-5-sonnet-20241022`. Open **Usage and pricing** to view daily tokens for the last 30 UTC days, all-time counts by model, and resolved prices. Click any model to override its rate manually; manual rates are never overwritten by automatic refreshes. Use **Auto-resolve prices** to trigger an immediate refresh or **Use auto price** to revert a manual override. Set `VIBEROUTER_PRICES_URL` to override or disable (empty value) the pricing catalog URL.

The estimate uses token counts from successful HTTP relay responses, including streamed events. Calls outside VibeRouter, WebSocket traffic, responses without usage and fees unrelated to tokens are excluded. Unpriced models still appear in the chart. Changing a price recalculates past costs. Entering a new balance starts a new spending period and keeps the usage history.

## T3 Code usage hub

Connect VibeRouter in **T3 Code → Settings → Providers → Usage providers** using either protocol (or combine them):

- **HTTP quota source (`+ Add HTTP source`, recommended):** Point T3 Code at `http://127.0.0.1:8317/quota.json` for complete coverage of **Codex** (5-hour & weekly), **Claude Code** (5-hour & weekly), **Antigravity** (all native quota groups plus manual readings), **ACP agents** (`_meta.t3code.usageLimits` windows), and custom APIs with a balance. Each API shows the estimated dollars left and the percentage spent since the latest balance entry. Pass `?provider=agy,acp,openai,anthropic` if you also add the usage hub and want to avoid duplicating Codex and Claude Code.
- **Usage hub (`+ Add hub`):** Point T3 Code at `http://127.0.0.1:8317` to use the CLIProxyAPI hub protocol (`/v0/management/auth-files` and `/v0/management/api-call`) for pooled **Codex** and **Claude Code** accounts.

When `VIBEROUTER_TOKEN` is set on the server, enter it in T3 Code's **Bearer token** field (HTTP quota source) or **Management key** field (usage hub). When `VIBEROUTER_TOKEN` is unset, leave **Bearer token** blank for HTTP quota sources; for usage hubs, enter any non-empty value (for example, `viberouter`) because T3 Code requires a non-empty management key.

## Verification

Run `bunx --bun tsc`, `cargo fmt --check` and, after a release build, `bun tests/smoke.ts`, `bun tests/history.ts`, and `bun tests/t3-usage.ts`. All use an isolated configuration. The smoke test uses a loopback provider. The history test uses a stub Codex to check the quota journal and restart recovery. The T3 usage test verifies both the HTTP quota source and CLIProxyAPI hub endpoints.

Run `bun tests/acp.ts` to check Claude Code and Codex through their ACP adapters against a loopback provider. Run `bun tests/acp-provider.ts` to verify ACP agent endpoints end to end against a mock stdio ACP agent (usage monitoring, `/quota.json`, model discovery, probes, `/v1/chat/completions`, `/v1/responses`, `/v1/messages` streaming and non-streaming relay, permission cancellation, update, and delete).

See the [plan and benchmark results](PLAN.md) and [original design gallery](opendesign/mockups/provider-comparison/index.html). Provider artwork comes from [Lobe Icons](https://github.com/lobehub/lobe-icons). Interface icons come from [Lucide](https://lucide.dev).
