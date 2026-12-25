# openclaw-claude-runner

OpenClaw extension that routes LLM requests through the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) instead of API calls.

Instead of paying per-token via the Anthropic API, this uses the Agent SDK with your Max plan subscription — giving you full agentic capabilities (tool use, file editing, multi-step reasoning, MCP servers, memory) at flat-rate pricing.

## How it works

```
Request → OpenClaw Gateway → claude-runner provider
  → bridge server (OpenAI-compat on localhost:7779)
    → SDK query() with session resume
      → SDKMessage stream → SSE translation → back to OpenClaw

Discord context overlay (separate process):
  → watches bot messages → fetches bridge sessions API
    → edits message to append context fill embed
```

The extension registers as an OpenClaw LLM provider. When the gateway sends a chat completion request, the bridge invokes the Claude Agent SDK's `query()` function and translates the streaming messages back into OpenAI-compatible SSE chunks.

### Session continuity

The bridge derives a stable session ID from the conversation's first user message. On subsequent messages in the same conversation, the SDK resumes the session — maintaining full context including tool use history, file edits, and reasoning chains.

### Context tracking & auto-compaction

The bridge tracks token usage per session from SDK result messages. When context fill reaches 75%, the session automatically rotates — a summary is injected into the next request's system prompt so the conversation continues seamlessly with a fresh context window.

## Prerequisites

- [OpenClaw](https://github.com/openclaw/openclaw) installed and running
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) installed and authenticated (`claude login`)
- Anthropic Max subscription

## Install

```bash
git clone https://github.com/siimvene/openclaw-claude-runner.git
cd openclaw-claude-runner
bash install.sh
```

The install script:
- Copies the extension to `~/.openclaw/extensions/claude-runner/`
- Runs `npm install` for the Agent SDK dependency
- Enables the plugin via `openclaw plugins enable`
- Registers the provider via `openclaw config set`
- Creates a default `config.json` if one doesn't exist
- Installs the Discord context overlay (if Discord token found in OpenClaw config)
- Creates a systemd service for the overlay

After install:

```bash
# 1. Authenticate Claude Code CLI (if not already done)
claude login

# 2. Restart the gateway to pick up the extension
openclaw gateway restart

# 3. Start the context overlay (if installed)
systemctl --user start openclaw-context-overlay
```

## Configuration

Extension settings are in `~/.openclaw/extensions/claude-runner/config.json`:

| Option | Default | Description |
|---|---|---|
| `port` | `7779` | Port for the local bridge server |
| `skipPermissions` | `true` | Use `bypassPermissions` mode |
| `maxTurns` | `30` | Max agentic turns per request |
| `defaultModel` | `"claude-opus-4-6"` | Default model when none specified |
| `workDir` | — | **Ignored.** The bridge takes its working directory from the OpenClaw workspace it is started in. The key is still accepted so that an existing `config.json` carrying it is not refused. |
| `queueMinDelayMs` | `1000` | Min delay between SDK queries (ms) |
| `queueMaxDelayMs` | `4000` | Max delay between SDK queries (ms) |
| `queueMaxConcurrency` | `1` | Max concurrent SDK queries |
| `sessionTtlMs` | `3600000` | Session cache TTL (ms) |
| `maxRetries` | `2` | How many times a transient SDK failure is retried before the request fails. A turn that has called a tool is never retried, whatever this is set to (see [Runner errors](#runner-errors)) |
| `effort` | `"medium"` | Effort level: low, medium, high, max |
| `maxBudgetUsd` | — | Cost cap per request (optional) |
| `tools` | `[]` | The tools the SDK session may use. **An absent key means NO built-in tools.** The bridge sets `tools: []` when the key is missing; it does not let the Agent SDK fall back to its full built-in set (`Bash`, `Read`, `Write`, `Edit`, `WebFetch`, `WebSearch`), which it would otherwise do *under* `permissionMode: "bypassPermissions"`. A present value must be an **array** — a string, a number, `null`, `false` or an object stops the bridge at configuration load with an error naming the key, rather than being coerced or silently dropped. `"tools": []` and an absent key behave identically; write the key when you want the restriction to be visible to the next reader. Note this governs the **built-in** tool set only — MCP tools named in `mcpServers` arrive regardless. ⚠️ **Behaviour change on upgrade:** see [An absent `tools` key now means no tools](#an-absent-tools-key-now-means-no-tools). |
| `mcpServers` | — | MCP servers handed to the SDK session as `mcpServers` in the query options. Keyed by server name; each value is a transport object the Agent SDK understands, e.g. `{"booqi": {"type": "http", "url": "http://127.0.0.1:3010/mcp"}}`. Tool names derive from the key (`mcp__<name>__<tool>`). **This value MUST NOT carry a credential:** the SDK serialises the whole map onto the `claude` subprocess command line as `--mcp-config`, where it is readable in `ps` and `/proc/<pid>/cmdline`. |
| `strictMcpConfig` | `true` | Use only the servers in `mcpServers`, ignoring MCP configuration the SDK would otherwise discover on the filesystem (a `.mcp.json` in the working directory, user-level MCP settings). Set it to `false` for the SDK's own default. **This is a change from earlier versions of this fork**, which left the SDK to discover whatever it found. Two things to know before leaving it on: with no `mcpServers` configured the session then has no MCP server at all, and on a host carrying an **enterprise-managed MCP configuration** the `claude` subprocess refuses to start while this is enabled — set it to `false` there. |
| `contextBar` | `true` | Whether every answer ends with the context status bar (`░░░░░░░░░░ 0% · Turn 1 · 0.2k / 1000k tokens`). `false` switches it off on **both** the streaming and the non-streaming path. The machine-readable usage — the `usage` and `context` fields of the final chunk or response, and the `X-Context-*` headers — is sent either way. A present value must be a **boolean**: `"off"`, `0` or `null` stops the bridge at configuration load with an error naming the key, because a coercing reader would treat `"off"` as truthy and leave the bar on. A Booqi cell is meant to set `false` (booqi-app/infra#363 AC-3, a booqi-app/infra change that follows this one). |
| `systemPromptMode` | `"replace"` | How the agent's prompt is combined with the Claude Code preset prompt. See [The system prompt](#the-system-prompt). `"replace"` (default) sends the agent's prompt alone as the `systemPrompt` option; `"append"` sends **no system-prompt option at all** and delivers the agent's prompt as content wrapped in `<agent-instructions>` rather than as an option — on the first turn of a session, and on any later turn that carries a pending compaction summary, which leaves the ~26.6 KB Claude Code preset in place as the session's own system prompt. (`"append"` is **not** a prepend of the preset into an option — that shape is billed as a third-party app and refused; see [The system prompt](#the-system-prompt) and booqi-app/infra#333.) **CLAUDE.md/memory loading and today's date are injected from `cwd` in both modes** and are not affected by this setting. |
| `authTokenFile` | — | **Opt-in bridge auth.** Path of a file holding a bearer (at least 32 characters of printable ASCII, no whitespace; a trailing newline is fine). When set, every request to the bridge — every route and method, `/health` and `OPTIONS` included — that does not carry `Authorization: Bearer <that token>` gets **401** before any handler runs. The bridge reads the file once at start and keeps only a SHA-256 digest; the comparison is constant-time; the token is never logged. A set but missing, unreadable, short or malformed file **stops the bridge from starting** rather than serving without auth. Absent = no check, which is the behaviour every existing install has. The caller (OpenClaw) must send the same token as the provider `apiKey`, which means the **config-declared** route (`models.providers.claude-runner.apiKey`); the plugin-advertised route and the onboarding flow write the placeholder key `claude-runner-local` and would get 401 on every turn. The file is read once, so a new token needs a runner restart. See booqi-app/infra#447. |

### An absent `tools` key now means no tools

**This is a behaviour change, and it affects every consumer of this fork that is not a Booqi
bookkeeping cell.** Before it, `buildQueryOptions` set the SDK's `tools` option only when the
configuration carried a `tools` key:

```ts
if (config.tools) {          // <-- absent key: never taken
  opts.tools = config.tools;
}
```

An absent key therefore left the option unset, the Agent SDK fell back to its **full built-in tool
set** — `Bash`, `Read`, `Write`, `Edit`, `WebFetch`, `WebSearch` — and it did so under
`permissionMode: "bypassPermissions"`, which the same function sets a few lines above. The shipped
`config.example.json` had no `tools` key, so the shipped example was exactly the shape that failed
open.

Now the key has three states and they are kept apart:

| configuration | what the SDK receives as `tools` | which built-in tools the session gets |
|---|---|---|
| `"tools": ["Bash"]` | exactly that list, unchanged | `Bash` |
| `"tools": []` | `[]` | **none** |
| key absent | `[]` | **none** (**changed**; it used to be all of them) |
| `"tools": "Bash"`, `0`, `false`, `""`, `null`, `{}` | nothing — **the bridge does not start.** Configuration load fails with an error naming `tools` | — |

**`tools` governs the built-in set only.** Verified against the argument the SDK
builds for the `claude` CLI: `[]` becomes `--tools ""`, a list becomes
`--tools a,b`, and an **absent** value emits no flag at all, which the CLI reads
as its default — every built-in tool. MCP tools named through `mcpServers` are
**not** affected by this key and arrive whatever it is set to. That is exactly
what a cell needs: `architecture/cell.md` §1.1 asks for the built-in file, shell
and web tools to be disabled while the MCP tools of the connection remain, and
`"tools": []` with a configured `mcpServers` is that state.

**If you were relying on the old default, add the tools you want by name.** There is no longer a
value that means "everything"; a permissive tool set has to be written out, which is a visible act
in a reviewable file. The fork exists to serve a cell that `architecture/cell.md` §1.1 requires to
have its built-in file, shell and web tools disabled, and the previous default meant that
requirement held only as long as somebody remembered to write the key.

To set as default model (optional):

```bash
openclaw config set agents.defaults.model.primary "claude-runner/claude-opus-4-6"
openclaw config set agents.defaults.model.fallbacks '["anthropic/claude-opus-4-5"]'
```

## The system prompt

The system prompt OpenClaw builds for an agent reaches the model one of two ways, chosen by `systemPromptMode`: as the `systemPrompt` query option on **every** turn (`"replace"`), or as `<agent-instructions>` content on the **first** turn of the SDK session (`"append"`).

Neither route worked until [booqi-app/infra#202](https://github.com/booqi-app/infra/issues/202), which fixed two defects at once:

- The bridge set `appendSystemPrompt`, which is **not** a key of the SDK's `Options` type — it exists only on the SDK's internal control-protocol `initialize` message, which the SDK derives from `systemPrompt`. The key was discarded and, **on 0.2.92**, `systemPrompt` went out as `""`. On the SDK's stream-json path an empty string is not the same as an omitted one: it is stored and used, and the preset prompt is then never built. So a session ran with **essentially no system prompt** — an 83-character billing header and a 62-character SDK identity line — not, as was long assumed, on the Claude Code default.
- The prompt was sent only on the first turn, on the premise that "resumed sessions already have it". They do not. `--resume` replays the *transcript*; the CLI rebuilds the system prompt from the *current* query options on every query. Left alone, that would have made the agent's persona flip after turn 1 once the first defect was fixed, which is why the two changes landed together.

### Which form, and why

`systemPromptMode` chooses, and defaults to `"replace"`:

| Mode | What goes on the wire | The session's system prompt |
|---|---|---|
| `"replace"` (default) | `systemPrompt: <prompt>`, every turn | The agent's own prompt, and nothing else. |
| `"append"` | **no system-prompt option at all**; `<agent-instructions>…</agent-instructions>` prefixed to the first user turn | The Claude Code preset, with the agent's prompt delivered as content. |

#### `"append"` sends no option — [booqi-app/infra#333](https://github.com/booqi-app/infra/issues/333)

Until that issue, `"append"` set `systemPrompt: { type: "preset", preset: "claude_code", append: <prompt> }`. Measured on `@anthropic-ai/claude-agent-sdk@0.3.263`, with the real 59k OpenClaw system prompt and both OAuth pool tokens:

| What the bridge sets | Billing | Instructions honoured |
|---|---|---|
| `systemPrompt: "<string>"` | **400** `Third-party apps now draw from your extra usage, not your plan limits.` | yes |
| `appendSystemPrompt: "<string>"` | ok | **no** — discarded as an unknown option |
| `systemPrompt: { type: "preset", preset: "claude_code", append }` | **400**, same message | n/a |
| nothing; instructions as first-turn content | ok | yes |

The "honoured" column is a probe, not a reading of the request: a prompt saying *answer every message with exactly BANANA* produced `"Paris."` under `appendSystemPrompt` and `"BANANA"` under `systemPrompt`. Replacing Claude Code's preset prompt is what Anthropic bills as a third-party app, so **no system-prompt option is both first-party and honoured**. Hence the content path.

`appendSystemPrompt` is *still* not a key of the SDK's `Options` type on 0.3.263 — verified with `tsc`, `"appendSystemPrompt" extends keyof Options` is `false` — so the SDK discards it. What changed since 0.2.92 is the consequence of the discard: then the SDK still sent `systemPrompt: ""` and suppressed the preset; now the preset is left intact, which is precisely why the call bills as first-party while the instructions never arrive.

Because the instructions are part of a user message, the SDK writes them into the session transcript, and `--resume` replays that transcript. So they are sent on a fresh session **only** and deliberately not resent on a resumed turn — the same reasoning that stops a consumed compaction summary from being replayed. (A compaction rotation clears the stored SDK session id, so the summary rides in the instructions block of the fresh session.)

This keeps OpenClaw provider-agnostic: it goes on sending a plain `system` message exactly as it does for every other provider, and translating that into something this particular target honours is the adapter's job. No `CLAUDE.md` and no Claude-Code-specific files are placed in the agent workspace.

Neither mode depends on a configured `workDir`. The SDK's `cwd` is the OpenClaw workspace the bridge is started in (`ctx.workspaceDir`, falling back to `~/.openclaw/workspace`); the `workDir` key of `config.json` is ignored, as the table above says. `cwd` does drive the CLI's memory and environment injection, but in both modes, as measured just below.

**What the two modes do NOT differ on.** Measured against `@anthropic-ai/claude-agent-sdk@0.2.92` (before infra#333, when `"append"` still asked for the preset explicitly; the preset is now simply the SDK's default, so the sizes are unchanged), driving the real bundled `cli.js` at a local mock Messages API, with `settingSources` omitted exactly as this bridge leaves it:

| mode | system prompt | CLAUDE.md loaded | today's date present |
|---|---|---|---|
| `"replace"` | 158 chars | yes | yes |
| `"append"` | 26,811 chars | yes | yes |

CLAUDE.md/memory loading and the environment block that carries today's date are **not** part of the preset. The CLI injects both into the first user message, driven by `cwd`, in both modes.

> An earlier revision of this file claimed the opposite — that `"append"` was the only mode that loaded memory and the only one that gave the session today's date — and used that to justify defaulting to `"append"`. Both claims were false. The table above is the measurement that replaced them.
>
> Note that `settingSources` **omitted** is not the same as `settingSources: []`. With an explicit empty array the CLAUDE.md is genuinely not loaded. This bridge omits the key, and so gets project memory. Do not "tidy" that into an empty array.

So the only real difference is ~26.6 KB of Claude Code preset: a coding-agent identity and instructions to use the built-in `Bash`, `Read`, `Write` and `Edit` tools.

**`"replace"` is the default** because the consumer this fork exists for is a bookkeeping cell, which is required to have those built-in tools disabled. The preset would tell it to use tools it does not have, give it an identity that contradicts its own before its own prompt is read, and cost roughly 6.7k tokens on every request of every turn against a shared rate limit — in exchange for nothing the session did not already have.

`"append"` stays available for an installation that genuinely wants the coding-agent prompt: an operational OpenClaw instance doing software work rather than a tenant cell.

That reasoning holds on the declared SDK range (`^0.2.92`). It does **not** survive 0.3.263, where a present system-prompt option is billed as a third-party app and every model call fails `400` (see the note on `""` under [Known limitations](#known-limitations)). On that version `"replace"` is not usable by anyone, and a Booqi cell MUST therefore configure `"append"` — see [booqi-app/infra#333](https://github.com/booqi-app/infra/issues/333). The default here is unchanged.

### Compaction summaries

When a session rotates at 75% context fill, the summary is prepended into the next request's system prompt (in `"append"` mode, into the instructions block of the fresh session). It is consumed from the session store once, before the retry loop, and **put back if no attempt delivered it** — otherwise a request that failed non-transiently would take the only record of the rotated-away conversation with it. Delivery is tracked by an explicit flag, not by `res.headersSent`: the 502 is written before the restore runs and would mask it.

Caveat: on the **streaming** path (the default) a turn that fails **after** answer text has gone out counts as delivered, so the summary is not restored. A failure before any output is restored on both paths (see [Runner errors](#runner-errors)).

## Available models

| Model ID | Description |
|---|---|
| `claude-runner/claude-opus-4-6` | Claude Opus 4.6 via SDK |
| `claude-runner/claude-opus-4-5` | Claude Opus 4.5 via SDK |
| `claude-runner/claude-sonnet-4-6` | Claude Sonnet 4.6 via SDK |
| `claude-runner/claude-sonnet-4` | Claude Sonnet 4 via SDK |
| `claude-runner/claude-haiku-4-5` | Claude Haiku 4.5 via SDK |

## Discord context overlay

The overlay is a standalone process that enhances bot messages with a context fill indicator — similar to Claude Code's context window display.

After each bot response, it appends a colored embed footer:

```
████░░░░░░ 38% · Turn 5 · 380.0k / 1000k tokens
```

Colors: green (< 50%), yellow (50-74%), red (75%+).

### Discord commands

| Command | Description |
|---|---|
| `!context` | Show current context fill for all sessions |
| `!compact` | Force session compaction — next message starts fresh |

### Manual overlay setup

If the install script didn't detect a Discord token, or you want to install the overlay separately:

```bash
cd overlay
npm install
export DISCORD_TOKEN="your-bot-token"
export BRIDGE_URL="http://127.0.0.1:7779/v1"  # optional, this is the default
node --import tsx discord-context-overlay.ts
```

Or use the overlay's own install script to create a systemd service:

```bash
cd overlay
bash install.sh
systemctl --user enable --now openclaw-context-overlay
```

## Bridge API

The bridge exposes additional endpoints beyond the OpenAI-compatible chat completions:

| Endpoint | Method | Description |
|---|---|---|
| `/health` | GET | Health check |
| `/v1/models` | GET | List available models |
| `/v1/chat/completions` | POST | Chat completions (OpenAI-compatible) |
| `/v1/sessions` | GET | List all active sessions with context info |
| `/v1/sessions/{id}` | GET | Get session details (context fill, turn count, tokens) |
| `/v1/sessions/{id}/compact` | POST | Force session compaction |

### Runner errors

A failed SDK turn is answered as a **provider error**, never as answer text ([booqi-app/app#318](https://github.com/booqi-app/app/issues/318)). A turn has failed when the SDK throws, or when its `result` message has `is_error: true` (with any subtype, `success` included) or a `subtype` other than `success`. This is read from those structured fields only, never from the wording of the text, so an answer that quotes an error message is still an answer.

| When the turn fails | Response |
|---|---|
| Before any answer text and before any tool call (both paths) | The existing error path: a stale-session error retries on a fresh session, an error matching the transient patterns (`maxRetries`) is retried, anything else is HTTP `502` with `{"error": {"message": …, "type": "server_error"}}`. On the streaming path the `200` header and the role chunk are only sent once the first answer text exists (or, for a turn that succeeds without any text, at its end), which is what keeps this path reachable. Once the SDK has emitted a message other than the `result` that carries a `session_id` (its `init` message, a stream event, an assistant message), the session is known to be alive, and the failure never takes the stale-session reset. A session the CLI cannot resume fails with the `result` alone and is still reset. |
| Before any answer text, **after a tool call** (both paths) | No further attempt of any kind (no transient retry, no stale-session retry), and the HTTP `502` carries the header **`x-should-retry: false`**. The body is the same `{"error": {"message": …, "type": "server_error"}}`. |
| After answer text has streamed | The stream ends with one chunk carrying `{"error": {"message": …, "type": "server_error"}}` and no `choices`. No `finish_reason: "stop"`, no context bar and no `data: [DONE]` follow. |

The error text goes into the `error` object only, never into a `content` delta.

#### No resend after a tool call

A turn that has called a tool is never run again, by the bridge or by its client ([booqi-app/app#318](https://github.com/booqi-app/app/issues/318) row 1). The tool may already have written, and running the whole turn again would run its tools again, so a write tool would write twice. A visible failure is the intended outcome; the user can resend.

- **What counts as a tool call:** the SDK announced one during the request, either as a `tool_use` block in an assistant message or as a streaming `content_block_start` of type `tool_use`. The flag is set at the announcement, not when the `tool_result` arrives, so a failure between the two also counts. It is read from the message structure only, never from error text, and it is kept per request: a later request starts without it.
- **Bridge side:** `executeWithRetries` stops at the first failure after a tool call, whatever the error class (transient, a failure of a live session, anything else).
- **Client side:** the `502` then carries `x-should-retry: false`. The only other response that carries it is the `token_pool_exhausted` `429` below. In a Booqi cell the client is OpenClaw's `openai-completions` transport, i.e. the `openai` npm SDK pinned inside OpenClaw (`openai@6.45.0` in OpenClaw `2026.7.1-beta.5`). That SDK resends every 5xx twice by default, but its `shouldRetry` obeys `x-should-retry` first. The header is not a standard one and is not in the SDK's README: this is a dependency on the pinned SDK's behaviour. A follow-up booqi-app/infra change (not yet merged when this was written) will add a tripwire to the cell image pin test, so that every OpenClaw bump re-checks that the bundled `openai` SDK still obeys it.
- **Before any tool call nothing changes:** transient errors are still retried, and the `502` carries no `x-should-retry`, so the client keeps its own resends. They are harmless there.

#### Token pool rotation (Booqi cells)

[booqi-app/infra#436](https://github.com/booqi-app/infra/issues/436) slice 3b. Fleet writes `token-pool.json` into a cell's `CLAUDE_CONFIG_DIR` when the cell's class has two or more setup tokens: an ordered JSON list of `{label, accessToken}`, mode `0600`, owned by the cell uid. `.credentials.json` stays slot 0.

- **No pool file (or no `CLAUDE_CONFIG_DIR`):** nothing changes. No `env` option is set and the SDK's CLI reads `.credentials.json` as before.
- **Selection:** before each request the bridge reads the pool and takes the first entry that is not cooling down. Its token goes to the CLI subprocess as `CLAUDE_CODE_OAUTH_TOKEN` through the SDK `env` option (the bridge's own environment, with that one variable overridden). That variable takes precedence over `.credentials.json` in the bundled CLI. This was measured on SDK `0.3.263` with fake tokens and a local mock API. No file the CLI reads is rewritten.
- **A limit:** a session or weekly limit is recognised from the SDK's `rate_limit_event` with `status: "rejected"` or from an assistant message with `error: "rate_limit"`. The text (`You've hit your … limit`, `API Error: 429`) is only a fallback. The label is put on cooldown until `rate_limit_info.resetsAt`, or else until the time parsed from `resets Dec 26, 5pm (Europe/Brussels)`. If neither is readable, or the time is in the past or more than eight days ahead, the cooldown is 30 minutes. Then the request is retried **once** on the next entry, at once. A new conversation gets a fresh SDK session id for that retry, because the CLI refuses a session id whose transcript the limited attempt already started. A resumed conversation resumes the same session; the CLI then adds its own continuation note, and the user turn appears twice in its transcript. There is no retry after a tool call (the cooldown is still recorded), and no second rotation in the same request. A limit reported after answer text has streamed is not retried either, but it still puts the token on cooldown.
- **State:** cooldowns are persisted in `token-pool-state.json` beside the pool. A cooldown more than eight days ahead is ignored when read, so a planted or clock-jumped state file cannot bench a token for good. A cooldown that cannot be persisted still holds for the rest of the request. The file is not locked: with `queueMaxConcurrency` above 1, two simultaneous limits can drop one cooldown, which costs one more request on that token. Cells run at the default of 1. Cooldowns are keyed by label plus a sha256 prefix of the token. A re-keyed label is therefore not benched by its old token's cooldown. The file holds no token value and is `0600`. It is written to a fresh `O_EXCL` temporary file and renamed into place, so a symlink planted at the path is replaced, never written through.
- **All tokens cooling:** HTTP `429`, `x-should-retry: false`, body `{"error": {"type": "token_pool_exhausted", "code": "token_pool_exhausted", "reset_at": "<ISO-8601 UTC>", "message": "token_pool_exhausted: every model token of this cell is cooling down; reset at <ISO-8601 UTC>."}}`, carrying the earliest reset. No model call is made while every token is cooling.
- **The message is a cross-repo contract** (booqi-app/infra#436 item 5). OpenClaw `2026.7.1-beta.5`, the cell image's pin, drops `type`, `code` and `reset_at` and forwards only the message, and only because it contains the hint word `reset`. The Booqi cell reads the leading `token_pool_exhausted:` marker and the single ISO instant back out of it in booqi-app/app `apps/cell/src/openclaw.ts` (`poolExhaustedFrom`, pinned by `apps/cell/test/pool-exhausted.test.ts`). `test/token-pool.test.ts` pins the exact wording; change both repos together.
- **File gates:** the pool and state files are opened `O_NOFOLLOW | O_NONBLOCK` and checked on the descriptor: a regular file, one hard link, no group or other bits, at most 64 KB. Every label must match `[A-Za-z0-9._-]{1,64}` (labels are logged). A pool that fails a gate or is malformed is ignored, with one log line per request and no value. The cell then runs on its own credential, as it did without a pool: `CLAUDE_CODE_OAUTH_TOKEN` if the bridge's environment already has one, otherwise `.credentials.json`.
- **Logs** name a token by label and sha256 prefix only.
- **Environment:** the selected token is in the CLI process environment, so anything that process starts inherits it, such as a stdio MCP server or an enabled `Bash` tool. The same uid can read `.credentials.json` anyway, so access is not widened. Do not give a cell a tool that prints its environment.

### Session info response

```json
{
  "session_id": "derived-e6f26fa0464d41fa",
  "turn_count": 5,
  "context": {
    "fill_percent": 0.38,
    "fill_percent_display": "38%",
    "context_window": 1000000,
    "input_tokens": 340000,
    "output_tokens": 40000,
    "total_tokens": 380000,
    "cost_usd": 0
  },
  "needs_compaction": false
}
```

## Why use this instead of the Anthropic API directly?

| | API (per-token) | SDK (this extension) |
|---|---|---|
| **Billing** | Pay per token | Max plan flat rate |
| **Capabilities** | Chat completions only | Full Claude Code: tool use, file editing, MCP, memory |
| **Reasoning** | Single-turn | Multi-step agentic loops |
| **Tool handling** | Build your own | Delegated to SDK |
| **Session continuity** | Stateless | Resume across messages |
| **Context management** | Manual | Auto-tracked with compaction |

## Troubleshooting

**"Invalid API key" or "Please run /login"**

Claude CLI is not authenticated. Run `claude login` on the server.

**"No API key found for provider claude-runner"**

OpenClaw requires an auth profile even though the SDK authenticates via your Claude Code login. The install script creates this automatically, but if you see this error, add it manually:

```bash
# For the main agent
mkdir -p ~/.openclaw/agents/main/agent
echo '{"version":1,"profiles":{"claude-runner:default":{"type":"api_key","provider":"claude-runner","key":"claude-runner-local"}}}' > ~/.openclaw/agents/main/agent/auth-profiles.json
```

If you have multiple agents, copy the profile to each agent's directory or merge it into the existing `auth-profiles.json`.

**Bridge not responding**

Check if the bridge is running: `curl http://127.0.0.1:7779/health`

If not, check gateway logs: `journalctl --user -u openclaw-gateway -n 50`

**Context overlay not showing embeds**

Check the overlay is running: `systemctl --user status openclaw-context-overlay`

Check logs: `journalctl --user -u openclaw-context-overlay -f`

Verify the bridge has session data: `curl http://127.0.0.1:7779/v1/sessions`

## License

MIT

## Known limitations

- **`""` is not the same as omitting the system-prompt option, and which one you get is SDK-version-dependent.** This bullet previously said that an absent option and an explicit `""` both leave the Claude Code preset unbuilt. That was measured on `@anthropic-ai/claude-agent-sdk` **0.2.92** and does **not** hold on **0.3.263**, where the two differ and the difference is the whole of booqi-app/infra#333: an **absent** option leaves the preset **intact** (which is what keeps the call first-party), whereas a **present** option — including `""` — replaces the rendered prompt and makes Anthropic bill the call as a third-party app, answering `400 Third-party apps now draw from your extra usage, not your plan limits.` This is why `"append"` mode must set no key at all rather than an empty one, and why `buildQueryOptions` tests absence with `in` rather than truthiness. On 0.3.263 a caller that wants the bare preset gets it by sending no system prompt at all (in either mode — with no prompt `"replace"` sets no option either). ⚠️ Note the version carefully: `package.json` still declares `^0.2.92`, which for a `0.x` range resolves to `>=0.2.92 <0.3.0` and therefore cannot install 0.3.263 — so on the **declared** range the older behaviour above is what you get. That mismatch between the declared range and the version the cell actually runs is pre-existing and tracked separately; it is not resolved here.
- `src/bridge-config.ts` keeps a `KNOWN_NON_SDK_OPTIONS` escape hatch for query-option names the SDK does not accept. **It is currently empty, which is the intended state.** An entry there is a shipped defect with a tracking issue, certified by `typecheck/sdk-options.ts` in both directions: a name the bridge sets that is not an `Options` key fails the build unless it is listed, and a listed name the SDK *does* accept also fails the build, so an entry cannot outlive its fix.

## Relationship to upstream

This is a patch fork of [`siimvene/openclaw-claude-runner`](https://github.com/siimvene/openclaw-claude-runner). The fork point is `6286a07`; every commit up to and including it is upstream's.

Files that are Booqi-only, and therefore the ones a rebase onto upstream will have to carry rather than merge:

- `src/bridge-config.ts` — `BridgeConfig`, `buildBridgeOptions()`, `readMcpServers()` and `buildQueryOptions()`. **`buildQueryOptions()` was moved out of `src/claude-bridge.ts`**, so an upstream change to it will land as a conflict in a file that no longer contains it. That is the known cost of making the SDK query options testable without the SDK installed.
- `src/claude-bridge.ts` — **`executeWithRetries()` was restructured** into a `try { … } finally { … }` and its SDK import made lazy (`getQuery()`), so an upstream change to that function, or to the module's import block, conflicts across nearly every line of it. That is the cost of making the transport importable by a test at all; see `test/claude-bridge.test.ts` for why it was worth paying.
- `README.md`, `openclaw.plugin.json` and `config.example.json` — these are upstream files that now carry the Booqi-only `systemPromptMode` key and its documentation.
- `test/`, `typecheck/`, `tsconfig.json` and `.github/workflows/ci.yml` — none of them exist upstream.

### Running the checks locally

`npm test` needs nothing installed: the suite imports only `src/bridge-config.ts`, which imports nothing, and Node strips the types as it runs.

The option-name check is the exception. `typecheck/sdk-options.ts` asserts that every option name the bridge hands to the SDK is a real key of the SDK's `Options` type, so it needs the SDK present and runs only under the typecheck job:

```
npm install --no-save typescript@5 @types/node@24 @anthropic-ai/claude-agent-sdk@0.2.92
npx tsc --noEmit -p tsconfig.json
```

A wrong option name is therefore invisible to `npm test` and fails in CI.
