# VibeRouter

VibeRouter is a local Rust server and React dashboard for managing AI CLI accounts, tracking subscription quotas, and routing compatible API traffic. It binds to `127.0.0.1:8317`, embeds its compiled web interface into a single binary, and keeps request bodies, replies, and credentials out of logs.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/quotas-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/quotas-light.png">
  <img alt="VibeRouter Quotas dashboard showing five-hour and weekly quota bars, even-pace markers, and depletion forecasts" src="assets/screenshots/quotas-light.png">
</picture>

## What VibeRouter does

- Tracks five-hour and weekly quotas for Codex, Claude Code, Antigravity, and local Agent Client Protocol agents, with depletion forecasts and even-pace markers.
- Launches official Codex, Claude Code, and Antigravity CLIs under isolated per-profile directories, picking the profile with the highest available quota balance.
- Routes `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, and `/claude/v1/messages` across subscriptions, OpenAI-compatible APIs, Anthropic-compatible APIs, and local Agent Client Protocol agents.
- Translates requests and streaming Server-Sent Events between OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages, and forwards native bodies byte for byte when the family and model match.
- Ranks compatible API endpoints by smoothed response latency and reliability, with favorites, manual ordering, and temporary demotion after repeated failures.
- Tracks custom API token usage, USD balances, and model prices resolved from the public OpenRouter catalog.
- Exposes pooled quotas to T3 Code through `/quota.json` and the CLIProxyAPI usage hub protocol.
- Supports password and passkey dashboard authentication, global and per-endpoint HTTP or SOCKS5 proxies with `{sessionId}` pinning, automatic five-hour limit pings, and configurable request log filters.

## Quick start

Install Bun and stable Rust. To save API keys, proxy credentials, or ACP environment variables, you also need Linux with `/usr/bin/systemd-creds` and support for `--user`. Run the following commands in the repository root.

```sh
bun install --frozen-lockfile
bun run start
```

Open `http://127.0.0.1:8317` in a browser. The build compiles the React dashboard, stylesheet, and provider icons into `target/release/viberouter`. After the first build, you can start `./target/release/viberouter` directly. Run `bun run start` again after editing files in `ui/`.

Change the listening port with `VIBEROUTER_PORT` and the data directory with `VIBEROUTER_HOME`. By default, VibeRouter listens on port `8317` and stores state in `~/.viberouter`. Keep the data directory outside your Git checkout. It can contain account profiles and login data.

### Linux user service

After running a release build, install the binary into `~/.local/bin` and enable the systemd user service:

```sh
bash packaging/install.sh
```

Stop any manually launched instance before enabling the service. The unit reads optional environment variables from `~/.config/viberouter/environment`. Restart the service with `systemctl --user restart viberouter`.

## Compatible APIs, ranking, and balances

Open APIs in the dashboard to add OpenAI-compatible endpoints, Anthropic-compatible endpoints, or local Agent Client Protocol commands. A trailing `/v1` in the base URL is optional, and loopback HTTP works for local inference servers.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/apis-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/apis-light.png">
  <img alt="VibeRouter APIs dashboard showing latency-ranked endpoints, favorite priority, and the 30-day usage and pricing chart" src="assets/screenshots/apis-light.png">
</picture>

VibeRouter encrypts saved endpoint keys with Linux `systemd-creds --user` and verifies decryption before writing them to disk. Existing plaintext keys migrate on startup. Saved keys override client-supplied headers during forwarding and are never returned to the browser or written to logs.

- OpenAI-compatible endpoints accept `/v1/chat/completions` and `/v1/responses`, including WebSocket upgrades on `/v1/responses`.
- Anthropic-compatible endpoints accept `/v1/messages` and `/claude/v1/messages`.
- Each endpoint row lets you inspect its discovered `/models` catalog, copy a provider-prefixed model identifier such as `openrouter/claude-sonnet-4-5`, disable individual models, or run direct ping probes with expandable failure details.
- You can run individual model probes concurrently or click Test all to probe the catalog at up to three concurrent requests with per-model and global Stop controls.

### Priority ranking

When multiple API endpoints offer the same model, VibeRouter tries favorite endpoints first. In Fastest first mode, VibeRouter ranks the remaining endpoints by exponentially weighted moving average latency and reliability, temporarily demoting endpoints for 60 seconds after repeated failures. Switch to Manual order on the APIs page or under Settings to control the fallback sequence by hand.

### Custom API balances and pricing

Enter a starting USD balance when adding or editing an API endpoint, or leave the balance blank to count tokens alone. VibeRouter records token counts from successful HTTP and streamed relay responses and groups them across the last 30 UTC days and all-time totals by model.

In the background, VibeRouter fetches the public OpenRouter pricing catalog every six hours without sending your endpoint URLs, model lists, or keys. It matches exact names, normalized spellings, vendor prefixes, and date-suffixed snapshots such as `claude-3-5-sonnet-20241022`. Open Usage and pricing on any API row to search models, edit custom rates, or revert a manual override back to the catalog price. Manual overrides are never overwritten during refreshes. Set `VIBEROUTER_PRICES_URL` to override the catalog URL or set it to an empty string to disable automatic pricing fetches.

## Request routing and settings

Choose Subscription first or API only for Codex and Claude Code in Settings under Routing. The default is Subscription first. VibeRouter tries the signed-in subscription first and falls back to saved API endpoints that advertise the requested model. If a request carries no subscription credentials, VibeRouter starts with saved APIs. Subscription credentials go only to the first-party backend.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/settings-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/settings-light.png">
  <img alt="VibeRouter Settings Routing page showing per-client Subscription first and API only controls and effective endpoint rank order" src="assets/screenshots/settings-light.png">
</picture>

- When the API family and model identifier match, VibeRouter forwards the Codex Responses or Claude Code Messages body byte for byte, passes through CLI metadata headers such as session identifiers and user agent, replaces authentication with the saved endpoint key, and strips subscription-only OAuth beta flags for custom APIs.
- When the API family differs, VibeRouter translates text, images, and function tools across Messages, Responses, and Chat Completions. For OpenAI-compatible endpoints called by Claude Code, VibeRouter tries Chat Completions first and falls back to Responses if the endpoint rejects that route.
- Model catalogs refresh on startup, after configuration changes, and every 15 minutes. Normalized identifiers such as `gpt-6.3-astra` and `gpt-6-3-astra`, as well as bracketed context tags such as `[1m]`, resolve automatically. Prefix a model with its endpoint slug to force a single endpoint with no fallback.
- Codex WebSocket traffic tunnels directly when a single unrestricted OpenAI-compatible API or pinned launcher endpoint is active. If routing depends on the model or subscription fallback, or if upstream rejects the upgrade with HTTP 404, 405, 426, or 501, VibeRouter returns HTTP 426 so Codex falls back to HTTP streaming without replaying a turn.

### One-click client setup

Start VibeRouter with `VIBEROUTER_LOCAL_SETUP=1` on your local machine to enable Set up proxy in the dashboard. Clicking Apply writes the current dashboard origin into your Codex or Claude Code configuration and saves a backup beside the original file. Leave `VIBEROUTER_LOCAL_SETUP` unset on a remote server and copy the SSH tunnel and manual configuration shown in Setup instructions.

### Security, proxies, auto-start limits, and logs

- Access control. On a single-user machine with `VIBEROUTER_TOKEN` unset, the relay accepts any nonempty `Authorization: Bearer` header or `X-API-Key`. Set `VIBEROUTER_TOKEN` in the server environment to require a matching `X-VibeRouter-Token` header on HTTP and WebSocket routes, or a matching bearer token on `/claude` routes. You can also lock the dashboard behind a password and passkey under Settings in Login.
- Proxy settings. Under Settings in Proxy, configure a global HTTP, HTTPS, SOCKS5, or SOCKS5H proxy, manage reusable saved proxies with encrypted credentials, and override routing per account or per API endpoint. Proxy URLs accept a `{sessionId}` placeholder that resolves from request session headers or per-launch identifiers.
- Auto-start five-hour limits. Under Settings in Limits, enable automatic pings per subscription account. When a five-hour window resets, VibeRouter sends a small ping through the native CLI to start the next window, skipping signed-out or weekly-limited accounts.
- Request logs. The server keeps up to 2,000 recent request metadata entries in memory, with a default limit of 200. Under Settings in Logs, enable or disable logging, filter by HTTP status class, toggle relay or model-fetch categories, and ignore specific providers, APIs, or wildcard paths.

## Official CLIs and accounts

Launch official vendor CLIs through VibeRouter so it can pick an account profile before the process starts:

```sh
./target/release/viberouter launch codex
./target/release/viberouter launch claude
./target/release/viberouter launch agy
```

For new Codex and Claude Code sessions, VibeRouter picks the profile with the highest available five-hour balance capped by its estimated weekly equivalent. Pass `--account "Work"` immediately after the CLI name to pick a specific profile. A running CLI keeps its selected profile for the life of the process. Resume by session UUID finds the original profile from local history filenames, and continue uses the most recent launch for the current working directory.

Default profiles inherit your existing CLI configuration. Additional Codex profiles receive separate `CODEX_HOME` directories, additional Claude Code profiles receive separate `CLAUDE_CONFIG_DIR` directories, and additional Antigravity profiles receive isolated home, XDG, and file-backed token storage so logins do not overwrite the shared OS keyring. Direct CLI traffic goes straight to the vendor and stays out of relay logs.

To send Codex Responses traffic through VibeRouter using a configured API endpoint instead of a ChatGPT subscription, run:

```sh
./target/release/viberouter launch codex --relay
```

Manage, rename, compare, and sign in to profiles under Accounts in the sidebar. If the selected profile already has readings or an unknown login state, Sign in creates a separate profile instead of overwriting it. Removing a profile deletes its dashboard entry and quota history while leaving its CLI files on disk.

## Quotas and forecasts

VibeRouter monitors each Codex profile every minute through the Codex app server and appends new readings to `readings.jsonl`. It compacts the journal into `config.json` on startup, when settings change, or when the journal reaches 1 MiB. Interactive `viberouter launch claude` sessions report five-hour and weekly counters through a session-specific status line. Antigravity profiles poll `agy usage --json` every five minutes and persist 24 hours of sample history in `agy-groups.json` along with plan badges and included model lists.

The quota chart converts weekly quota into five-hour equivalents from paired usage drops, displays the lower available balance, draws an even-pace dotted reference line, and projects usage until the next reset while pausing weekly drain during five-hour lockouts. Zoom controls switch between 1 hour, 6 hours, 24 hours, and the full forecast. After two cache-heavy samples with at least half of input tokens served from cache, forecasts adjust using the measured burn rate during that stretch.

## Agent Client Protocol

### ACP agents inside VibeRouter

Under APIs, choose Add endpoint, then ACP agent. Enter an executable path such as `/usr/local/bin/my-acp-agent`. Only use agents you trust. The agent receives the environment values you supply, and it controls the content of its replies.

Keep secrets out of the command and arguments. Those fields remain visible in the dashboard and on disk. Enter environment variables as `KEY=VALUE`, one per line. VibeRouter encrypts the values with `systemd-creds --user` and migrates existing plaintext overrides on startup. If migration fails, startup stops. Older backups can still contain plaintext values.

When you edit an agent, the dashboard shows only the saved variable names. Leave a name alone to keep its value, enter `KEY=VALUE` to replace it, or delete the line to remove it. If you change the command or arguments, re-enter the values you want to pass to the new command.

VibeRouter uses JSON-RPC 2.0 over standard input and output to perform these tasks.

- Poll `_meta.t3code.usageLimits` windows for the Quotas page and `/quota.json`.
- Discover advertised models from `session/new` and expose them on `/api/models/{id}`, `/v1/models`, and `/claude/v1/models`.
- Run latency probes from Test model on `/api/models/{id}/test`.
- Relay `/v1/chat/completions`, `/v1/responses`, and `/v1/messages` in both streaming and non-streaming modes, cancelling `session/request_permission` prompts automatically.

### Using VibeRouter as an ACP command

Start VibeRouter, then register a local command in T3 Code or another Agent Client Protocol client. Set the executable to the absolute path of `viberouter` and set the arguments to `acp claude` for Claude Code or `acp codex` for Codex. Bun must be on `PATH` for the client so the first launch can download the adapter and bundled CLI.

Append `--account "Work"` to pin a specific profile, or `--model MODEL` to start on a specific model such as a custom API model. To route an ACP session through saved API keys without a subscription, set the client to API only in Settings before starting the connection. Pass `VIBEROUTER_PORT`, `VIBEROUTER_HOME`, and `VIBEROUTER_TOKEN` in the ACP client environment if your server uses non-default values.

## T3 Code usage hub

Connect VibeRouter in T3 Code under Settings, then Providers, then Usage providers using either protocol:

- HTTP quota source. Add `http://127.0.0.1:8317/quota.json` to display Codex, Claude Code, Antigravity native quota groups, ACP agent windows, and custom API balances with dollars remaining and percentage spent. Append `?provider=agy,acp,openai,anthropic` if you also enable the usage hub and want to avoid duplicate Codex and Claude Code entries.
- Usage hub. Add `http://127.0.0.1:8317` to expose pooled Codex and Claude Code accounts through the CLIProxyAPI hub routes `/v0/management/auth-files` and `/v0/management/api-call`.

When `VIBEROUTER_TOKEN` is set, enter it in T3 Code as the Bearer token for HTTP quota sources or the Management key for usage hubs. When `VIBEROUTER_TOKEN` is unset, leave Bearer token blank for HTTP quota sources and enter any nonempty value such as `viberouter` for usage hubs.

## Verification

Run type checking, formatting checks, and the isolated integration suites after a release build:

```sh
bunx --bun tsc
cargo fmt --check
cargo test
bun test
bun tests/smoke.ts
bun tests/history.ts
bun tests/t3-usage.ts
bun tests/acp.ts
bun tests/acp-provider.ts
```

Every test runs against an isolated temporary configuration directory and loopback mock providers. Provider icons come from [Lobe Icons](https://github.com/lobehub/lobe-icons) and interface icons come from [Lucide](https://lucide.dev).

## License

VibeRouter is available under the [MIT License](LICENSE).
