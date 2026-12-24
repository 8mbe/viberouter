# VibeRouter implementation plan

**For Codex, Claude Code and Antigravity, the account is the only routing choice.** Users keep working in the vendor's official CLI. The proxy preserves the provider, model, method, path, query, request body, tool calls and response stream. It never converts an official request to a prompt or runs a second agent.

OpenAI-compatible and Anthropic-compatible clients get separate HTTP routes. A generic API client cannot select an official account by changing a model name or user-agent string.

## Recommended stack

Use **Bun and TypeScript** for the first local server. Keep the existing HTML, CSS and SVG dashboard. Use an in-memory table for routing and a separate worker for SQLite writes, quota history and forecasts. This is a proposed stack. The [benchmark](bench/latency.ts) uses a small HTTP relay and a fake provider. The full server is still to build.

| Component | Choice | Reason |
| --- | --- | --- |
| Official CLIs | Local profile selection before launch | When the CLI can own the connection, it sends requests straight to the provider. This path adds no HTTP hop. |
| Compatible API relay | [Bun.serve](https://bun.com/docs/runtime/http/server) and [fetch](https://bun.com/docs/runtime/networking/fetch) | Bun supports streaming and reuses upstream connections. Keep one process alive. |
| Route selection | Immutable in-memory map keyed by local route ID | Resolve the endpoint and selected account before reading the body. Replace the map on configuration changes. |
| Quota history | [SQLite](https://bun.com/docs/runtime/sqlite) in a worker | The driver is synchronous. Keep queries, batched writes and forecast calculations off the forwarding thread. |
| Dashboard | Static assets and a cached snapshot | A slow provider status call must never delay a request. |

For a compatible API request, resolve the local route, validate access, forward the body stream immediately, and pass response chunks through as they arrive. Keep the upstream path fixed by configuration. Preserve backpressure and propagate cancellation. Never wait for a quota check, run a CLI process, parse a large JSON body or write logs to disk before forwarding. Use a bounded queue for usage metadata. If it fills, count dropped samples and mark the history incomplete.

For official CLIs, prefer direct provider connections after account selection. Test a separate byte relay only when the CLI supports it and a relay is needed. Verify connection upgrades, long-lived streams and backpressure independently. If a necessary transport fails the tests, evaluate a small Rust relay for that path. The HTTP experiment below says nothing about encrypted tunnels or native CLI support.

### Latency budget and local results

Aim for less than **1 ms added at p95** and **2 ms added at p99** on warm local connections for the workloads below. Measure time to the first complete server-sent event. Run `bun bench/latency.ts` to reproduce the experiment.

| POST body | Concurrent requests | Samples per path per run | Direct p95, ms | Via relay p95, ms | Difference at p95, ms | Difference at p99, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 KiB | 1 | 300 | 0.214 / 0.291 | 0.413 / 0.474 | 0.199 / 0.183 | 0.198 / 0.176 |
| 4 KiB | 16 | 1,200 | 0.943 / 0.949 | 1.184 / 1.220 | 0.241 / 0.271 | 0.263 / 0.231 |
| 64 KiB | 16 | 1,200 | 1.247 / 1.249 | 2.017 / 2.154 | 0.770 / 0.905 | 1.486 / 1.034 |

Each pair shows run 1 and run 2 on this machine with Bun 1.4.0. The client, relay and fake provider ran in separate processes on loopback. Each test discarded 15 warmup batches and alternated direct and proxied batch order. The fake provider read the body, emitted one event immediately and finished 10 ms later. The client checked both events. Differences compare the two distributions at the same percentile.

These numbers cover plain HTTP forwarding only. Repeat the test with the actual access checks, active dashboard, background writes, slow readers, large prompts and long streams. Measure cold DNS and TLS setup separately. Compare the same provider directly and through the proxy before making a latency promise.

## Quota forecasts

Track each profile and limit separately. Record the observation time, remaining amount, capacity, reset time and source. Use documented provider readings where available. An encrypted relay cannot infer provider quota from traffic volume. If a limit is unavailable, show that explicitly. Keep API budgets separate.

- Show five-hour and weekly limits side by side when the account reports both. Viewing a different profile in Quotas leaves the selection in Providers unchanged.
- For each time slot, take the median consumption rate in that slot over three prior cycles. Blend in up to 40% recent consumption. Use the last hour for five-hour limits, the last day for weekly limits and the last seven days for monthly budgets. Reduce that weight when the current window has less history.
- Start at the latest observed balance. Stop the forecast at the next reset and clamp it at zero. Show the estimated time to exhaustion or the expected balance just before reset. Never count a reset as negative usage. Omit projections for paused accounts or insufficient history.
- The prototype refreshes sample readings every minute while visible and on return to the tab. In production, update from supported provider events or background checks, respect rate limits and display the age of stale data. Keep prompts, replies and credentials out of the samples.

## What to take from CLIProxyAPI

[CLIProxyAPI's selector](https://github.com/router-for-me/CLIProxyAPI/blob/main/sdk/cliproxy/auth/selector.go) separates account choice from provider execution. Its [example configuration](https://github.com/router-for-me/CLIProxyAPI/blob/main/config.example.yaml) supports several selection policies and can keep a session on one account. Reuse that separation. Start with explicit account selection. Leave automatic policies for later.

[CLIProxyAPI also translates protocols](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/runtime/executor/claude_executor.go). VibeRouter can omit that layer. The account selector takes a provider and a local session handle. It returns an authorized account reference. It never needs the prompt.

## Official CLI routes

| Client | Account setup to verify | When a switch takes effect |
| --- | --- | --- |
| Codex only, `codex` | Give each account its own [Codex home](https://developers.openai.com/codex/config-advanced/) and use [Codex login](https://developers.openai.com/codex/auth/) in that context. Test isolation with the installed credential store. | At launch with the chosen `CODEX_HOME`, unless the installed CLI documents a per-request account selector. |
| Claude Code only, `claude` | Follow [Claude Code's multiple-account setup](https://code.claude.com/docs/en/authentication). Sign in within each `CLAUDE_CONFIG_DIR`. | At launch with the chosen directory. Keep the CLI in charge of sign-in and refresh. |
| Antigravity CLI only, `agy` | Verify account switching against the installed [Antigravity CLI](https://antigravity.google/docs/cli/reference/). The reference documents `/logout`. A separate account selector still needs verification. | Use the account selected in the CLI. Require an official account change and a new session if isolated profiles are unavailable. |

**The first technical check is where account selection can happen.** An encrypted tunnel can relay a request unchanged, but cannot change the account inside it. Use a documented provider mechanism for per-request account selection where available. Otherwise select the profile before the CLI opens its connection and relay the traffic unchanged. Label that mode as switching on the next launch. Treat per-request switching as unverified for all three until each passes the tests below.

Keep credentials in the official client. Never import session files, intercept TLS, impersonate a CLI or pool users' subscriptions. [Anthropic restricts third-party routing through consumer credentials](https://code.claude.com/docs/en/legal-and-compliance). Keep subscription use within the user's own Claude Code session. If a provider disallows proxying, offer local profile selection only and mark relay support unavailable.

## Build order

1. **Verify the client boundary.** For each installed CLI, record its version, supported proxy configuration, account selection method and transport. Confirm that a second profile changes only the intended identity. Profiles may carry settings and history. Check for model, endpoint or tool-setting differences before switching. Publish a support matrix for relay, profile switching and per-request switching.
2. **Build the local selector.** Use Bun and TypeScript. Store a provider, display label and opaque profile reference per account. Scope each selection to the local user and provider. Start with a manual choice. Pin active conversations and streams to their original account. Never change a global environment variable for another running process.
3. **Verify each official path.** Start with Codex, then Claude Code and Antigravity. Test the direct profile launch first. Where a relay is necessary, use the CLI's supported proxy configuration and a local, process-bound channel with fixed provider destinations. Require a verified launch of the matching official executable. A header or port number alone cannot prove client identity. If the platform cannot enforce that boundary, leave that relay disabled. Preserve streaming, cancellation and upstream errors. Return a limit or login error without silently replaying work on another account.
4. **Build the compatible API routes independently.** Bind to loopback, require a local access token and configure each upstream URL and key reference explicitly. Forward [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat/create) and [Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create) in their native formats. Enable Responses only for endpoints that support it. Keep official profiles out of this registry. Never forward the local token.
5. **Connect the selected UI.** Report the active provider, account label and when a pending switch takes effect. Keep request bodies, raw credentials and responses out of logs. Only show quotas when the provider supplies them. The comparison page uses invented numbers and illustrates possible layouts.

## Acceptance checks

- With local test endpoints, send the same request under two authorized test accounts. Compare method, target, model, raw body bytes, tool definitions and all non-authentication application headers. Verify the intended account at the receiving end. For tunnels, compare traffic at the controlled endpoints.
- Switch accounts during a stream. The stream must finish on the original account. The next eligible request or launch must use the chosen account. Run concurrent sessions to catch cross-account changes.
- Test missing CLIs, unsupported versions, expired sign-in, rejected access, rate limits, interrupted streams and cancellation. Check that the proxy never retries a partially delivered request.
- Reject generic clients on official routes, including clients that copy a CLI header. Verify that API aliases cannot reach official accounts.
- Smoke-test each supported combination with the user's own CLI and an authorized account before marking it available.

## Interface direction

Use the [Neon prototype](index.html) as the starting point. Quotas opens first. Providers groups official CLI profiles and compatible API endpoints separately. Each row shows the selected connection and links to its quota chart. The sidebar contains Quotas, Providers and Logs, with only the theme switcher in the footer.

The prototype assumes a new CLI launch for profile changes. Verify that behavior per provider before connecting real accounts. Automatic account selection and extra API protocols remain open decisions.
