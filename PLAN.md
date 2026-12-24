# VibeRouter implementation plan

**For Codex, Claude Code and Antigravity, the account is the only routing choice.** Users keep working in the vendor's official CLI. The proxy preserves the provider, model, method, path, query, request body, tool calls and response stream. It never converts an official request to a prompt or runs a second agent.

OpenAI-compatible and Anthropic-compatible clients get separate HTTP routes. A generic API client cannot select an official account by changing a model name or user-agent string.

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
3. **Implement one official relay at a time.** Start with Codex, then Claude Code and Antigravity. Use the CLI's supported proxy configuration and a local, process-bound channel with fixed provider destinations. Require a verified launch of the matching official executable. A header or port number alone cannot prove client identity. If the platform cannot enforce that boundary, leave that relay disabled. Preserve streaming, cancellation and upstream errors. Return a limit or login error without silently replaying work on another account.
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

The prototype assumes a new CLI launch for profile changes. Verify that behavior per provider before connecting real accounts. Automatic selection, usage history, quota forecasts and extra API protocols remain open decisions.
