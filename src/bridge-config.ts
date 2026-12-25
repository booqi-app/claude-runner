/**
 * Bridge configuration and SDK query-option construction.
 *
 * This module is deliberately dependency-free: it imports neither the Claude
 * Agent SDK nor `node:http`. That is what makes the options object the bridge
 * hands to `query()` assertable in a unit test without installing, starting or
 * stubbing the SDK. `claude-bridge.ts` owns the transport; this file owns the
 * shape of what the transport sends, and `index.ts` owns only the wiring.
 */

/**
 * One entry of the SDK's `mcpServers` map.
 *
 * The Agent SDK accepts several transport shapes here (`{ type: "http", url }`,
 * `{ type: "sse", url }`, a stdio `{ command, args }`, …). The bridge does not
 * choose between them and does not rewrite them: the value is cell
 * configuration written by whoever provisions the cell, and the SDK is the
 * component that validates it. Narrowing this type here would mean this
 * repository has to be changed every time the SDK grows a transport.
 *
 * Named `McpServerEntry` rather than `McpServerConfig` on purpose: the SDK
 * exports a type of the latter name, and a file that one day imports both
 * would otherwise not compile.
 */
export type McpServerEntry = Record<string, unknown>;

export interface BridgeConfig {
  port: number;
  workDir: string;
  skipPermissions: boolean;
  maxTurns?: number;
  maxRetries?: number;
  queueMinDelayMs?: number;
  queueMaxDelayMs?: number;
  queueMaxConcurrency?: number;
  sessionTtlMs?: number;
  /**
   * The tool set the SDK session may use, passed into the query options as
   * `tools`.
   *
   * **An absent key means NO tools.** It used to mean "every built-in tool the
   * SDK has" -- `Bash`, `Read`, `Write`, `Edit`, `WebFetch`, `WebSearch` -- and
   * it meant that *under* `permissionMode: "bypassPermissions"`, which
   * `buildQueryOptions` sets a few lines before it reads this key. See
   * `readTools` for the three states and why `absent` is one of them rather
   * than a synonym for the most permissive one.
   */
  tools?: string[];
  /**
   * MCP servers the SDK session may reach, passed into the SDK query options
   * as `mcpServers`.
   *
   * This is how a cell reaches its Tool API: the cell gateway serves one MCP
   * server on a fixed container-loopback URL and the cell configuration names
   * it here. A `.mcp.json` in the workspace is not relied on -- that file is
   * workspace content, and the workspace of a cell comes from a pinned
   * template that must stay identical between tenants.
   *
   * Typed `unknown` because this is raw configuration: it is sanitised by
   * `readMcpServers()` at the one place that matters, immediately before the
   * value is handed to the SDK.
   */
  mcpServers?: unknown;
  /**
   * Whether every answer ends with the context status bar -- the
   * `\n░░░░░░░░░░ 0% · Turn 1 · 0.2k / 1000k tokens` line the bridge appends as
   * the last text delta (streaming) or to the result text (non-streaming).
   *
   * Defaults to `true`: an absent key keeps the behaviour every existing install
   * of this runner already has. `false` switches the bar off on BOTH paths. The
   * machine-readable usage (the `usage` and `context` fields of the final chunk
   * or response, and the `X-Context-*` headers) is NOT affected -- the switch
   * removes text a person reads, not data a client parses.
   *
   * A Booqi cell is meant to set it to `false` (booqi-app/infra#363 AC-3, in
   * booqi-app/infra): the bar is a status line for an operator's own chat, and
   * in a cell it landed under every answer a tenant's user reads. See
   * `readContextBar` for the accepted values.
   */
  contextBar?: boolean;
  /**
   * Whether the SDK session uses only the MCP servers passed in these options.
   *
   * Defaults to `true`. That is a deliberate fail-closed choice and it is a
   * behaviour change for an install that relied on the SDK discovering MCP
   * servers from the filesystem: set it to `false` to get the old behaviour
   * back. A cell must leave it at the default -- the workspace is a shared
   * template, so anything that drops a `.mcp.json` into it would otherwise
   * open a channel no configuration ever named.
   */
  strictMcpConfig?: boolean;
  effort?: "low" | "medium" | "high" | "max";
  maxBudgetUsd?: number;
  /**
   * How the system prompt the caller sends is combined with the Claude Code
   * preset prompt. Defaults to `"replace"`.
   *
   * - `"replace"` (default) -- `systemPrompt: <the caller's prompt>` as a
   *   plain string. The session's system prompt is the agent's own prompt and
   *   nothing else.
   * - `"append"` -- NO system-prompt option is sent at all, and the caller's
   *   prompt is delivered as CONTENT on the first turn of the SDK session,
   *   wrapped in `<agent-instructions>`. The session keeps Claude Code's own
   *   preset prompt, which is what keeps the call first-party.
   *
   * ## Why `"append"` no longer sets an option (booqi-app/infra#333)
   *
   * Measured on `@anthropic-ai/claude-agent-sdk@0.3.263` with the real 59k
   * OpenClaw system prompt and both OAuth pool tokens:
   *
   * | option | billing | instructions honoured |
   * |---|---|---|
   * | `systemPrompt: "<string>"` | **400** `Third-party apps now draw from your extra usage, not your plan limits.` | yes |
   * | `appendSystemPrompt: "<string>"` | ok | **no** -- silently discarded |
   * | `systemPrompt: { type: "preset", preset: "claude_code", append }` | **400**, same message | n/a |
   * | no system-prompt option, instructions as first-turn content | ok | yes |
   *
   * The "instructions honoured" column is a real probe, not a reading of the
   * request: a prompt saying "answer every message with exactly BANANA"
   * produced `"Paris."` under `appendSystemPrompt` and `"BANANA"` under
   * `systemPrompt`. Replacing the preset is what Anthropic bills as a
   * third-party app, so there is no option that is both first-party and
   * honoured -- hence the content path.
   *
   * Why `appendSystemPrompt` passes billing while delivering nothing:
   * it is STILL not a key of the SDK's `Options` type on 0.3.263 (verified
   * with `tsc`: `"appendSystemPrompt" extends keyof Options` is `false`;
   * the name exists only on the internal control-protocol `initialize`
   * message, which the SDK derives from `systemPrompt`). The SDK discards the
   * unknown key. What CHANGED since 0.2.92 is the consequence of the discard:
   * then it still sent `systemPrompt: ""` and so suppressed the preset; on
   * 0.3.263 the discard leaves the preset intact, which is exactly why the
   * call bills as first-party and the instructions are simply absent.
   *
   * ## What the choice actually costs, measured
   *
   * Measured against `@anthropic-ai/claude-agent-sdk@0.2.92` by driving the
   * real bundled `cli.js` at a local mock Messages API, with `settingSources`
   * omitted exactly as this bridge leaves it:
   *
   * | mode | system prompt | CLAUDE.md loaded | today's date present |
   * |---|---|---|---|
   * | `"replace"` | 158 chars | yes | yes |
   * | `"append"` | 26,811 chars | yes | yes |
   *
   * That row for `"append"` was taken when the mode still set the preset
   * object; booqi-app/infra#333 stopped it setting any option, so the
   * ~26.8 KB is now the preset the SDK sends by default rather than one this
   * bridge asks for. The size, and the point being made with it, are the same.
   *
   * **CLAUDE.md/memory loading and the environment block (today's date) are
   * NOT carried by the preset.** The CLI injects both into the first user
   * message, driven by `cwd`, in both modes. An earlier revision of this file
   * claimed the opposite and used it to justify defaulting to `"append"`;
   * that claim was false and the measurement above is what replaced it.
   *
   * Note `settingSources` omitted is NOT the same as `settingSources: []`.
   * With `[]` the CLAUDE.md is genuinely not loaded; the bridge omits the key
   * and so gets project memory. Do not "tidy" that into an empty array.
   *
   * So the only difference between the modes is ~26.6 KB of Claude Code
   * preset: coding-agent identity and instructions to use `Bash`, `Read`,
   * `Write`, `Edit` and friends. `"replace"` is the default because a
   * bookkeeping cell is required to have those very tools disabled, so the
   * preset tells it to use tools it does not have, contradicts its `boekhouder`
   * identity before its own prompt is read, and costs ~6.7k tokens on every
   * request of a shared rate limit -- in exchange for nothing the session did
   * not already have.
   *
   * `"append"` remains available for an installation that genuinely wants the
   * coding-agent prompt, e.g. an operational OpenClaw instance doing software
   * work rather than a tenant cell.
   *
   * See booqi-app/infra#202. Before that issue neither mode happened: the
   * prompt was passed under `appendSystemPrompt`, which is not an SDK option,
   * so the SDK sent `systemPrompt: ""` and the session ran with essentially no
   * system prompt -- an 83-char billing header plus a 62-char SDK identity
   * line, NOT, as was long assumed, the Claude Code default. An empty string
   * is not an absent one to this SDK: it is stored and used, and it suppresses
   * the preset.
   */
  systemPromptMode?: SystemPromptMode;
  /**
   * Path of a file holding the bearer every request to the bridge must carry
   * (`Authorization: Bearer <token>`). Opt-in: an ABSENT key means no check at
   * all, which is the behaviour every existing install already has.
   *
   * When it is set, the bridge reads the file once at start, keeps only a
   * SHA-256 digest of the token, and answers every request on every route and
   * method that does not carry the same token with 401 -- before any handler
   * runs. A file that is missing, unreadable, empty, shorter than
   * `MIN_AUTH_TOKEN_LENGTH` or holds anything but printable ASCII stops the bridge
   * from starting, so a broken setup can never serve without auth.
   *
   * Why: a preview cell's runner listens on a loopback that other processes
   * share (booqi-app/infra#447 option B), and without a credential any of them
   * could spend the token pool. A file rather than the value itself so the
   * token never sits in `config.json` next to non-secret settings.
   */
  authTokenFile?: string;
}

/** The shortest bearer `authTokenFile` may hold (booqi-app/infra#447: min 32 chars). */
export const MIN_AUTH_TOKEN_LENGTH = 32;

/**
 * Reads the `authTokenFile` configuration value. Three states: absent ->
 * `undefined` (no auth, unchanged behaviour); a non-blank string -> the path;
 * anything else (`null`, `""`, a number, ...) -> throws at configuration load,
 * because a typo must not silently switch the check off.
 */
export function readAuthTokenFile(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(
      `claude-runner: authTokenFile must be a non-empty path string when present, got ${raw === null ? "null" : typeof raw}`
      + `${typeof raw === "string" ? " (blank)" : ""}. Remove the key to run without bridge auth.`,
    );
  }
  return raw;
}

/**
 * Validates the CONTENTS of the token file and returns the token. Leading and
 * trailing whitespace (a trailing newline from `echo` or `openssl rand`) is
 * dropped. What is left must be printable ASCII (0x21-0x7E): whitespace inside
 * would never parse as one bearer, and a non-ASCII token could never match,
 * because Node reads header bytes as latin1 -- both would be a permanent 401
 * that only shows up at the first turn, so they are refused at start instead.
 * Error messages carry lengths only, never the contents.
 */
export function readAuthToken(contents: string): string {
  const token = contents.trim();
  if (token.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new Error(
      `claude-runner: authTokenFile holds a ${token.length}-char token; at least ${MIN_AUTH_TOKEN_LENGTH} chars are required.`,
    );
  }
  if (!/^[\x21-\x7E]+$/.test(token)) {
    throw new Error(
      "claude-runner: authTokenFile holds a token with whitespace or non-ASCII characters inside it;"
      + " a bearer is one word of printable ASCII.",
    );
  }
  return token;
}

/**
 * The token of an `Authorization: Bearer <token>` header, or `undefined` when
 * the header is absent, not a string, of another scheme, or not exactly one
 * scheme word plus one token. The scheme is matched case-insensitively
 * (RFC 9110 section 11.1); the token is returned exactly as sent.
 */
export function parseBearer(header: unknown): string | undefined {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match ? match[1] : undefined;
}

/** @see BridgeConfig.systemPromptMode */
export type SystemPromptMode = "append" | "replace";

/**
 * Every key `buildQueryOptions` sets that IS a real SDK `Options` key.
 *
 * `buildQueryOptions` returns `Record<string, any>`, so a misspelt option
 * compiles, passes any test that reads the key back, and is silently ignored by
 * the SDK. `typecheck/sdk-options.ts` asserts this list is a subset of the
 * SDK's `Options` keys; it is compiled by CI against the real SDK and is the
 * only thing here that can catch a name the SDK does not accept. This module
 * stays dependency-free so the unit suite needs no install.
 */
export const SDK_OPTION_NAMES = [
  "abortController",
  "allowDangerouslySkipPermissions",
  "cwd",
  "effort",
  "includePartialMessages",
  "maxBudgetUsd",
  "maxTurns",
  "mcpServers",
  "model",
  "permissionMode",
  "resume",
  "sessionId",
  "strictMcpConfig",
  "systemPrompt",
  "tools",
] as const;

/**
 * Keys `buildQueryOptions` sets that the SDK does NOT accept, each mapped to
 * the issue tracking its fix.
 *
 * This is an escape hatch from the guard in `typecheck/sdk-options.ts`, so it
 * is deliberately awkward to widen: the type requires an issue reference, a
 * unit test pins the exact contents, and `typecheck/sdk-options.ts` asserts the
 * reverse direction -- that nothing listed here IS an `Options` key -- so an
 * entry cannot be left behind once it is fixed. Adding a name here to silence
 * the guard is a visible, reviewable act, not a two-line edit.
 *
 * It is currently EMPTY, and that is the intended steady state. Its one entry,
 * `appendSystemPrompt`, was removed by booqi-app/infra#202: the bridge now
 * sets the real `systemPrompt` option instead. The machinery is kept rather
 * than deleted because the failure mode it guards -- `buildQueryOptions`
 * returns `Record<string, any>`, so an invented option name compiles, passes
 * every behavioural test and is silently discarded by the SDK -- has not gone
 * away.
 */
export const KNOWN_NON_SDK_OPTIONS = {} as const satisfies Record<
  string,
  `booqi-app/infra#${number}`
>;

export const KNOWN_NON_SDK_OPTION_NAMES = Object.keys(
  KNOWN_NON_SDK_OPTIONS,
) as unknown as readonly (keyof typeof KNOWN_NON_SDK_OPTIONS)[];

export const DEFAULT_MAX_TURNS = 30;
export const DEFAULT_PORT = 7779;
export const DEFAULT_SYSTEM_PROMPT_MODE: SystemPromptMode = "replace";

/**
 * Narrow a configured `systemPromptMode` to a value the bridge understands.
 *
 * `config.json` is read with `JSON.parse` and handed over as
 * `Record<string, unknown>`; the `enum` in `openclaw.plugin.json` does NOT
 * police it, because OpenClaw validates the `config` block of `openclaw.json`
 * and this extension reads its own `config.json` directly. So a typo would
 * otherwise fail open.
 *
 * It fails open deliberately -- an unusable config must not stop a cell from
 * starting -- but it returns the recognised value so the caller can say so.
 * `"Replace"` is a typo, not a request for the coding-agent preset, and
 * silently giving it 26 KB of the opposite of what was asked for is the
 * failure this exists to make visible.
 */
export function normaliseSystemPromptMode(
  value: unknown,
): SystemPromptMode {
  if (value === "append" || value === "replace") return value;
  return DEFAULT_SYSTEM_PROMPT_MODE;
}

/** True when a configured value was present but not a mode the bridge knows. */
export function isUnknownSystemPromptMode(value: unknown): boolean {
  return value !== undefined && value !== "append" && value !== "replace";
}

/** The heading the compaction summary is filed under inside the system prompt. */
export const COMPACT_SUMMARY_HEADING = "\n\n## Previous conversation summary\n";

/**
 * The system prompt for ONE turn of a conversation.
 *
 * Extracted out of `claude-bridge.ts` so that it is assertable without the
 * Agent SDK installed: that module imports the SDK at the top level, so the
 * hermetic unit suite cannot import it, and before booqi-app/infra#202 the
 * rule below was an inline `if` inside a retry loop that no test could reach.
 *
 * ## `resumeSessionId` is accepted and deliberately ignored
 *
 * That is the fix, and the parameter is here so the fix has somewhere to be
 * tested. Until booqi-app/infra#202 the bridge sent a system prompt only on
 * the first turn, on the stated premise that "resumed sessions already have
 * it". That premise is false for this SDK: `--resume` replays the TRANSCRIPT,
 * and the CLI rebuilds the system prompt from the CURRENT query options on
 * every query. So an omitted prompt on turn 2 is not an inherited prompt, it
 * is an empty one, and the agent's persona would silently flip after turn 1.
 *
 * Taking the id as an argument and ignoring it keeps that decision in one
 * place, expressed as code, where re-introducing the guard is a one-line
 * change inside a function the suite covers -- rather than an untestable
 * branch in the transport.
 *
 * @param systemPrompt    the prompt the caller sent, if any
 * @param compactSummary  a summary of the rotated-away conversation, if any
 * @param resumeSessionId the SDK session being resumed, if any -- ignored
 */
export function resolveSystemPrompt(
  systemPrompt: string | undefined,
  compactSummary: string | undefined,
  resumeSessionId: string | undefined,
): string | undefined {
  void resumeSessionId;

  if (!compactSummary) return systemPrompt;

  return [systemPrompt, `${COMPACT_SUMMARY_HEADING}${compactSummary}`]
    .filter(Boolean)
    .join("");
}

/** The element the caller's system prompt is delivered inside, in append mode. */
export const AGENT_INSTRUCTIONS_TAG = "agent-instructions";

/**
 * Deliver a system prompt as CONTENT on the first turn of a session.
 *
 * This is `"append"` mode's whole mechanism. Nothing can be said in the SDK's
 * system-prompt options that is both first-party and honoured on 0.3.263 --
 * see the table on `BridgeConfig.systemPromptMode` -- so the instructions go
 * where the model will certainly read them: the user message. The SDK writes
 * them into the session transcript, `--resume` replays that transcript, and so
 * they must NOT be resent on a resumed turn; the caller decides that by
 * calling this only when there is no resume id.
 *
 * Extracted here, beside `resolveSystemPrompt`, for the same reason: the
 * transport imports the Agent SDK and the hermetic unit suite cannot load it,
 * so anything asserted about prompt assembly has to live in this module.
 * booqi-app/infra#333.
 */
export function wrapSystemPromptAsInstructions(
  systemPrompt: string,
  prompt: string,
): string {
  return `<${AGENT_INSTRUCTIONS_TAG}>\n${systemPrompt}\n</${AGENT_INSTRUCTIONS_TAG}>\n\n${prompt}`;
}

/**
 * Server names that cannot survive being written into a plain object.
 *
 * `out["__proto__"] = value` replaces the prototype of `out` instead of adding
 * a key, and `JSON.parse` really does produce such an own key. Defining it
 * safely here does not help: the Agent SDK rebuilds the map with exactly that
 * assignment before serialising it, so the entry disappears inside the SDK and
 * its contents land on the prototype of the object the SDK sends. A name like
 * this is also unusable -- the tool prefix would be `mcp____proto____`. So it
 * is dropped, and reported as dropped, rather than kept in a form that only
 * looks like it survived.
 */
const UNUSABLE_SERVER_NAMES = new Set(["__proto__"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read an `mcpServers` value out of raw configuration.
 *
 * Returns `undefined` for anything that is not a non-empty object of objects,
 * so that a malformed or absent value leaves the query options without an
 * `mcpServers` key rather than handing the SDK something it will reject at
 * session start. An empty map is treated as absent for the same reason: it
 * carries no server, and an empty `mcpServers` key is indistinguishable in
 * effect from no key while being harder to read in a log.
 *
 * Server names are preserved verbatim -- the SDK derives tool names from them
 * (`mcp__<name>__<tool>`), so rewriting a name silently breaks every tool call.
 * The one exception is `__proto__`; see `UNUSABLE_SERVER_NAMES`.
 */
export function readMcpServers(raw: unknown): Record<string, McpServerEntry> | undefined {
  if (!isPlainObject(raw)) return undefined;

  const out: Record<string, McpServerEntry> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!isPlainObject(value)) continue;
    if (UNUSABLE_SERVER_NAMES.has(name)) continue;
    out[name] = value;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * What a raw `mcpServers` value amounts to, for logging.
 *
 * `readMcpServers` fails open by design -- a bad entry is skipped rather than
 * taking the whole bridge down. Silence about that would be the worse half of
 * the trade: with the built-in tools disabled, a cell whose only MCP entry was
 * dropped has no tools at all and answers from the model alone. This is what
 * makes that visible in one log line.
 */
export function summariseMcpServers(raw: unknown): {
  accepted: string[];
  dropped: string[];
  /** Accepted entries carrying `headers` or `env`, i.e. possible secrets. */
  withSecretsRisk: string[];
} {
  if (!isPlainObject(raw)) {
    return { accepted: [], dropped: raw === undefined ? [] : ["<the whole value>"], withSecretsRisk: [] };
  }

  const accepted: string[] = [];
  const dropped: string[] = [];
  const withSecretsRisk: string[] = [];

  for (const [name, value] of Object.entries(raw)) {
    if (!isPlainObject(value) || UNUSABLE_SERVER_NAMES.has(name)) {
      dropped.push(name);
      continue;
    }
    accepted.push(name);
    if ("headers" in value || "env" in value) withSecretsRisk.push(name);
  }

  return { accepted, dropped, withSecretsRisk };
}

/**
 * The log line for the entries `summariseMcpServers` reports as dropped --
 * the same ones `readMcpServers` throws away.
 *
 * Lives here rather than inline in `index.ts` so it can be asserted: the
 * `__proto__` clause is conditional, and an unconditional one points the reader
 * at a name that is nowhere in the message.
 */
export function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export function droppedMcpServersMessage(dropped: string[]): string {
  const names = dropped.map((n) => JSON.stringify(n)).join(", ");
  const noun = plural(dropped.length, "entry", "entries");
  const protoNote = dropped.includes("__proto__")
    ? ', and "__proto__" is not a usable server name'
    : "";

  return `Claude Runner: ignored ${dropped.length} unusable mcpServers ${noun}: ${names}`
    + ` -- each must be an object${protoNote}`;
}

/**
 * Query parameter the cell gateway's MCP relay reads the chat session from.
 *
 * The reader is merged code: `apps/cell/src/mcp-relay.ts` exports
 * `CHAT_SESSION_QUERY = "session"` and resolves a session with
 * `headerValue(req, CHAT_SESSION_HEADER) ?? requestUrl.searchParams.get(CHAT_SESSION_QUERY)`.
 * It accepts either form; the query parameter is the one this module can write,
 * because the SDK takes a URL from `mcpServers` and the bridge never touches
 * the request the SDK then sends.
 *
 * Owner ruling, 2026-09-26T21:32:09Z, quoted verbatim:
 * *"'1 chat sessie is 1 agent sessie (zoals een thread op discord) maar een
 * gebruiker kan meerdere chats (threads) starten.' ... **Ruling: YES.** ...
 * `?session=<chatSessionId>` is expressible; the SDK session starts per chat
 * session ... Authorisation of the hint: option 1 (`chatSessionId` as carrier)
 * is sufficient for M1 because the control plane already refuses to forward a
 * foreign session id (app#434 tests). **Part C unfreezes.**"*
 */
export const SESSION_HINT_PARAM = "session";

/**
 * The per-request facts the session hint needs, injected rather than imported.
 *
 * `log` is here for the same reason `abortController` is a parameter: this
 * module must keep importing nothing, so it cannot reach a logger and must not
 * call `console` itself. `claude-bridge.ts` passes its own sink.
 */
export interface SessionHintContext {
  /**
   * The chat session this request belongs to, as named by the CALLER.
   *
   * MUST be left `undefined` when no caller named one. A value the bridge
   * invented for itself -- `deriveConversationIdFromMessages` returns
   * `"default"` for an empty message list and `derived-<hash>` otherwise -- is
   * NOT a chat session identifier, and passing one here would route every
   * such request at one guessable exchange. `apps/cell/src/sessions.ts`
   * defines `DEFAULT_SESSION_ID = "default"` and `chatSessionIdSchema` imposes
   * no entropy, so `?session=default` is guessed in one attempt.
   */
  chatSessionId?: string | undefined;
  /**
   * What the session-affinity header examination found, per header name.
   *
   * Carried so the ONE log line can report what it EXAMINED rather than only
   * that it found nothing. Optional because `buildQueryOptions` has callers
   * that never saw an HTTP request; an omitted report renders an explicit
   * `UNAVAILABLE` marker rather than degrading to the pre-S1 string, and it
   * never fabricates `ABSENT`.
   */
  affinityHeaders?: readonly AffinityHeaderExamination[] | undefined;
  /** Where the one line about the outcome goes. */
  log?: ((message: string) => void) | undefined;
}

/**
 * Narrow a candidate chat-session identifier to one that may be written.
 *
 * Three states are distinguished and `absent` is one of them: a non-string, an
 * empty string and a whitespace-only string all return `undefined`, which the
 * caller turns into the fail-closed branch. There is deliberately NO default
 * value anywhere on this path -- see `SessionHintContext.chatSessionId`.
 */
export function normaliseChatSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * OpenClaw's agent session key, as `apps/cell` mints it.
 *
 * `apps/cell/src/openclaw.ts`:
 *   `openClawSessionKey(chatSessionId) => \`agent:${OPENCLAW_AGENT_ID}:${chatSessionId}\``
 *
 * The agent id is matched as `[^:]+` rather than spelled out: the cell's agent
 * id is configuration (`agents.list[].id` in the rendered `openclaw.json`), and
 * a bridge that only recognised `boekhouder` would go quietly fail-closed the
 * day a second cell used another name.
 *
 * The tail is captured greedily so that a malformed value is captured WHOLE and
 * then refused by `CHAT_SESSION_ID` for a reportable reason, rather than
 * failing to match this pattern at all and being refused for a misleading one.
 * Both end in a refusal; only one of them is diagnosable.
 *
 * An earlier revision justified the greedy tail by claiming the chat session id
 * is not sanitised, so a colon in it had to survive. Review round 2 disproved
 * that: `apps/cell/src/openclaw.ts` does not sanitise it, but the control plane
 * does, upstream of every path that reaches the relay's binding map. A colon in
 * the tail is therefore not a conversation to preserve -- it is a fabrication.
 */
const AGENT_SESSION_KEY = /^agent:[^:]+:([\s\S]+)$/;

/**
 * A chat session id as the control plane issues one.
 *
 * Mirrors `chatSessionIdSchema` in the app repo's `packages/shared/src/chat.ts`
 * (`z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/)`). Kept as a literal
 * rather than imported because this repository is a standalone OpenClaw
 * extension with no dependency on `@booqi/shared` and a hermetic test suite
 * that installs nothing; see the coupling note in
 * {@link chatSessionFromAgentSessionKey}.
 */
const CHAT_SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * OpenClaw's own session RECORD id, as the host mints one.
 *
 * STRICTLY NARROWER THAN {@link CHAT_SESSION_ID}, AND THAT IS THE WHOLE POINT
 * (booqi-app/infra#327 AC-4). A uuid IS a valid chat session id by the control
 * plane's schema -- `/^[A-Za-z0-9_-]+$/.test("b66bdf67-0f4d-46d8-8051-4c9251fdde62")`
 * is `true` -- so "accept anything the schema admits" would accept arbitrary
 * caller junk as a routing key and would not be a relaxation at all, it would
 * be the removal of the guard. This matches uuid SHAPE: five hyphen-separated
 * hex groups of exactly 8-4-4-4-12.
 *
 * LOWER-CASE HEX ONLY, deliberately. The host writes these into
 * `agents/<id>/sessions/sessions.json` lower-cased, and `apps/cell`'s alias
 * table (`chatSessionByHostSession`, app#615) is keyed by the exact string
 * `sessions.describe` returned. Accepting `B66BDF67-...` would produce a hint
 * that misses that map -- i.e. a `bound: true` log line over a
 * `tenant_unavailable` answer, the precise false green this guard exists to
 * prevent. An upper-case uuid is refused, and an arm pins it.
 *
 * The version and variant nibbles are NOT constrained. The cell never
 * interprets this value; it only looks it up. Refusing a uuid the host really
 * minted because we disagreed about its version field would be a fail-closed
 * bug with no compensating benefit, and the narrowness AC is already satisfied
 * by the shape.
 */
const HOST_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Recover the chat session id from an OpenClaw agent session key.
 *
 * Accepts TWO shapes and nothing else, and the second one arrived with S4:
 *
 *  1. the cell's agent session key, `agent:<agentId>:<chatSessionId>`, which
 *     is unwrapped to its tail; and
 *  2. a bare OpenClaw session RECORD id -- a uuid -- which is taken verbatim,
 *     because `apps/cell`'s relay now registers it as an alias for the
 *     exchange it belongs to (`chatSessionByHostSession`, booqi-app/app#615).
 *
 * Everything else returns `undefined`, which is the whole point of the
 * function and not a defensive afterthought. Before the alias existed, (2) was
 * refused on purpose: a uuid the relay could not resolve would have bought a
 * `bound: true` log line and a `tenant_unavailable` answer behind it. The
 * refusal was load-bearing then; the alias is what makes accepting it honest
 * now, and the uuid matcher is strictly narrower than {@link CHAT_SESSION_ID}
 * so that this is a relaxation and not the removal of the guard.
 *
 * Absent is still a state; see `SessionHintContext.chatSessionId`.
 *
 * ONLY the session-affinity headers reach this function. The caller channels
 * in `resolveConversation` go through `normaliseChatSessionId` and are taken
 * verbatim, unwrapped by nothing -- `test/claude-bridge.test.ts` pins that
 * asymmetry and explains why a caller-supplied value must not be unwrapped.
 */
export function chatSessionFromAgentSessionKey(value: unknown): string | undefined {
  return examineAgentSessionKey(value).chatSessionId;
}

/**
 * The five rules that can refuse a session-affinity header value.
 *
 * One member per `return undefined` path in the classifier below, counted out
 * of the source rather than from prose. The rule NAME is the diagnostic; the
 * value it refused is never part of it -- see {@link affinityExaminationSummary}.
 *
 *  - `not-a-string`              -- `normaliseChatSessionId`, non-string branch
 *  - `blank`                     -- `normaliseChatSessionId`, empty-after-trim branch
 *  - `not-an-agent-session-key`  -- `AGENT_SESSION_KEY` did not match
 *  - `blank-tail`                -- matched, but the captured tail is whitespace
 *  - `tail-not-a-chat-session-id`-- tail fails `CHAT_SESSION_ID`
 */
export type AffinityRefusalRule =
  | "not-a-string"
  | "blank"
  | "not-an-agent-session-key"
  | "blank-tail"
  | "tail-not-a-chat-session-id";

/**
 * What one header name was found to be. THREE states, and `absent` is one.
 *
 * `absent` and `refused` are deliberately NOT the same member. Collapsing them
 * is the defect this type exists to make unrepresentable: a header the host
 * never sent and a header the host sent and we rejected have OPPOSITE remedies
 * (make the host send one / relax the rule), and until now both produced the
 * byte-identical log line `no usable chat-session identifier was available`.
 */
export type AffinityVerdict =
  | { readonly kind: "absent" }
  | { readonly kind: "accepted" }
  | { readonly kind: "refused"; readonly rule: AffinityRefusalRule };

/** One header name and the verdict reached on it. Never carries the value. */
export interface AffinityHeaderExamination {
  readonly header: string;
  readonly verdict: AffinityVerdict;
}

/** The verdict on a value, plus the chat session it yielded when accepted. */
export interface AgentSessionKeyExamination {
  readonly chatSessionId: string | undefined;
  readonly verdict: AffinityVerdict;
}

/**
 * Classify a candidate session-affinity value, naming the rule that refused it.
 *
 * This is the ONLY place the five refusal paths exist.
 * {@link chatSessionFromAgentSessionKey} is a projection of this function, so
 * the reported rule and the routing decision cannot drift apart: a change that
 * moved one without the other would have to delete the projection first.
 *
 * `undefined` in means `not-a-string`, which is NOT the same as `absent`: only
 * the CALLER knows whether the header was sent at all. See
 * {@link examineAffinityHeaders}.
 */
export function examineAgentSessionKey(value: unknown): AgentSessionKeyExamination {
  if (typeof value !== "string") {
    return { chatSessionId: undefined, verdict: { kind: "refused", rule: "not-a-string" } };
  }
  const key = normaliseChatSessionId(value);
  if (key === undefined) {
    return { chatSessionId: undefined, verdict: { kind: "refused", rule: "blank" } };
  }
  const match = AGENT_SESSION_KEY.exec(key);
  if (match === null) {
    // THE S4 RELAXATION (booqi-app/infra#327 part (iii)).
    //
    // A bare host-session uuid is now a NAME the relay can route on, because
    // `apps/cell`'s relay registers it as an alias for the exchange it belongs
    // to (`chatSessionByHostSession`, booqi-app/app#615, merged). Before that
    // alias existed this value was unresolvable and accepting it would have
    // bought a `bound: true` log line over a `tenant_unavailable` answer --
    // which is why the refusal was correct then and is wrong now.
    //
    // THE ORDER IS LOAD-BEARING AND IS ENFORCED OUTSIDE THIS REPOSITORY.
    // `docker/cell/Dockerfile:121` in `booqi-app/infra` pins the runner by
    // SHA, so this relaxation reaches no cell until that pin is bumped (S5).
    // That is the mechanism by which PO ruling infra#327#issuecomment-5981950365
    // -- "the relaxation and the alias in the same change, never before" --
    // survives the fact that the two live in different repositories.
    //
    // It is NOT a widening to `CHAT_SESSION_ID`: see {@link HOST_SESSION_UUID}.
    // An opaque value that is not uuid-shaped is still refused, under the same
    // rule name as before, so the S1 report does not lose a world.
    if (HOST_SESSION_UUID.test(key)) {
      return { chatSessionId: key, verdict: { kind: "accepted" } };
    }
    return {
      chatSessionId: undefined,
      verdict: { kind: "refused", rule: "not-an-agent-session-key" },
    };
  }
  const tail = normaliseChatSessionId(match[1]);
  if (tail === undefined) {
    return { chatSessionId: undefined, verdict: { kind: "refused", rule: "blank-tail" } };
  }
  // The tail must be a chat session id the control plane would actually have
  // issued. This is checked against the real schema rather than by blacklisting
  // the shapes we happen to have thought of (review round 2):
  //
  //   `packages/shared/src/chat.ts` -> chatSessionIdSchema
  //     z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/)
  //
  // and `apps/cell/src/protocol.ts` applies that schema to `params.sessionId`
  // on BOTH `chat.send` and `chat.history` -- i.e. on every id that can reach
  // `bindExchange` and so every id the relay's `connectionByChatSession` map
  // can ever hold. An id outside it is unbindable by construction.
  //
  // One anchored test subsumes the whole fabrication class, each of which would
  // otherwise be written into `?session=` and buy a `bound: true` log line over
  // a `tenant_unavailable` answer -- the false green this guard exists to stop:
  //
  //  - Node joins REPEATED headers of these names with ", " into ONE string, so
  //    two copies arrive as `agent:b:chat-A, agent:b:chat-B` and the greedy tail
  //    yields `chat-A, agent:b:chat-B` (comma and space are both illegal);
  //  - a nested `agent:b:agent:other:chat-9` would otherwise be unwrapped one
  //    level, yielding another agent's key as a routing key -- in ANY case,
  //    which a case-sensitive substring check missed; and
  //  - arbitrary junk carrying colons, slashes or spaces.
  //
  // THE COUPLING IS DELIBERATE AND IS NAMED HERE so it is findable: if the
  // control plane ever LOOSENS `chatSessionIdSchema`, this check starts
  // refusing ids that are by then legitimate. That failure is fail-closed --
  // the hint is dropped and one log line says so, the same branch a hintless
  // request already takes -- so it degrades to today's behaviour rather than to
  // a mis-route. The two must be changed together.
  if (!CHAT_SESSION_ID.test(tail)) {
    return {
      chatSessionId: undefined,
      verdict: { kind: "refused", rule: "tail-not-a-chat-session-id" },
    };
  }
  return { chatSessionId: tail, verdict: { kind: "accepted" } };
}

/**
 * Examine every session-affinity header name and report a verdict for each.
 *
 * ALL names are examined, including the ones after the first acceptance: the
 * routing decision is still "first that unwraps wins" (the caller takes the
 * first `accepted`), but the REPORT is complete, because "the second header
 * was also present and also refused" is exactly the fact that tells an
 * operator whether the host is sending these at all.
 *
 * Absence is decided HERE and nowhere else, and it is decided by
 * `Object.hasOwn` rather than by an `undefined` index lookup -- see the
 * comment on the check itself for why the distinction is load-bearing. Node
 * gives no value at all for a header it did not receive and never `undefined`
 * for one it did (repeated headers of these names arrive joined with ", " into
 * one string, and an empty one arrives as ""), so own-ness plus an
 * `undefined`-value check is a sound absence test. It is the only thing that
 * can tell `ABSENT` from {@link AffinityRefusalRule} `not-a-string`.
 *
 * @param names   the header names to examine, in priority order
 * @param headers a lower-cased header bag (`IncomingMessage.headers`)
 */
export function examineAffinityHeaders(
  names: readonly string[],
  headers: Record<string, unknown>,
): AffinityHeaderExamination[] {
  return names.map((header) => {
    // `Object.hasOwn`, not `headers[header] === undefined`. `IncomingMessage.headers`
    // is NOT a null-prototype object, so a header name that collides with
    // something on `Object.prototype` -- `constructor`, `toString`, `valueOf` --
    // would read as PRESENT and be refused `not-a-string` while never having
    // been sent. That is exactly the ABSENT/refused confusion this slice exists
    // to remove, so it is closed here rather than left to the next person who
    // adds a header name. (Review finding, b1006-1 loop F.)
    if (!Object.hasOwn(headers, header)) {
      return { header, verdict: { kind: "absent" } as AffinityVerdict };
    }
    const raw = headers[header];
    if (raw === undefined) return { header, verdict: { kind: "absent" } as AffinityVerdict };
    return { header, verdict: examineAgentSessionKey(raw).verdict };
  });
}

/**
 * The per-header report, as one log fragment. COUNTS AND RULES, NEVER VALUES.
 *
 * The values on these headers are session identifiers -- routing keys. The
 * rule that refused one is a diagnostic; the identifier itself is a
 * disclosure, and the same reasoning that keeps it out of
 * {@link sessionHintMessage} keeps it out of here. Nothing derived from the
 * value (no prefix, no suffix, no length) is rendered either: only the name of
 * the header and the name of the rule, both of which are compile-time
 * constants of this module.
 *
 * The aggregate counts come first so the line can be read at a glance, and the
 * per-name verdicts follow so `ABSENT` can never be inferred from a total.
 */
export function affinityExaminationSummary(examined: readonly AffinityHeaderExamination[]): string {
  const accepted = examined.filter((e) => e.verdict.kind === "accepted").length;
  const refused = examined.filter((e) => e.verdict.kind === "refused").length;
  const absent = examined.filter((e) => e.verdict.kind === "absent").length;
  const perName = examined
    .map((e) => {
      const v = e.verdict;
      const verdict = v.kind === "absent"
        ? "ABSENT"
        : v.kind === "accepted"
          ? "accepted"
          : `present-but-refused(${v.rule})`;
      return `${JSON.stringify(e.header)}=${verdict}`;
    })
    .join(", ");
  const noun = plural(examined.length, "name", "names");
  return `examined ${examined.length} session-affinity header ${noun}:`
    + ` ${accepted} accepted, ${refused} present-but-refused, ${absent} ABSENT`
    + ` [${perName}]`;
}

/** What `applySessionHint` did, per server name. */
export interface SessionHintOutcome {
  /** The map to hand to the SDK. A new object; the input is never mutated. */
  servers: Record<string, McpServerEntry>;
  /** Names whose `url` now carries the hint. */
  hinted: string[];
  /**
   * Names that carry a `url` but did NOT get the hint -- either because no
   * identifier was available, or because the configured URL does not parse.
   * Their URL is handed to the SDK unchanged.
   */
  unhinted: string[];
}

/**
 * Set `?session=<chatSessionId>` on one configured URL.
 *
 * `set`, not append: `URLSearchParams.set` replaces an existing `session` and
 * leaves every other parameter alone, so a configured `.../mcp?foo=1` keeps
 * `foo=1` and never grows a second `session`. The value is encoded by the
 * serialiser, so an identifier carrying `&`, `=`, `/` or a space cannot inject
 * a parameter -- and it round-trips through the relay's own
 * `searchParams.get("session")`, which is the reader that matters.
 *
 * Returns `undefined` for a URL that does not parse. That is the fail-closed
 * answer: a URL this module cannot read is a URL it must not rewrite, and the
 * caller then hands the configured string through untouched and says so.
 */
function withSessionHint(url: string, chatSessionId: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  parsed.searchParams.set(SESSION_HINT_PARAM, chatSessionId);
  return parsed.toString();
}

/**
 * Write the chat-session hint into every `mcpServers` entry that has a URL.
 *
 * Only an entry whose value carries a string `url` is rewritten: a stdio entry
 * (`{ command, args }`) has no URL to carry a hint and is passed through as the
 * very same object, so nothing about it can change here. Server names are
 * preserved verbatim -- the SDK derives `mcp__<name>__<tool>` from them, so a
 * rewritten name silently breaks every tool call.
 *
 * With `chatSessionId === undefined` NOTHING is rewritten and every URL-bearing
 * entry is reported as `unhinted`. That is the safe branch and it is the point:
 * the merged relay answers a hintless session's `tools/list` with `{tools: []}`,
 * which leaks nothing, whereas a guessed or defaulted hint is a cross-tenant
 * routing fault.
 */
export function applySessionHint(
  servers: Record<string, McpServerEntry>,
  chatSessionId: string | undefined,
): SessionHintOutcome {
  const out: Record<string, McpServerEntry> = {};
  const hinted: string[] = [];
  const unhinted: string[] = [];

  for (const [name, entry] of Object.entries(servers)) {
    // Re-applied rather than assumed: `readMcpServers` already drops these,
    // but this function is exported and `out[name] = ...` on such a name
    // writes to the prototype instead of adding a key.
    if (UNUSABLE_SERVER_NAMES.has(name)) continue;

    const url = entry["url"];
    if (typeof url !== "string") {
      out[name] = entry;
      // A `url` that is present but not a string is a MISCONFIGURATION, and it
      // is reported as such. An entry with no `url` at all is a stdio entry and
      // is silent on purpose -- there is nothing to hint. Collapsing the two
      // would let a `url: 7` reach the SDK with no line saying why the session
      // has no tools, which is `absent` coinciding with `in order`.
      if ("url" in entry) unhinted.push(name);
      continue;
    }

    const rewritten = chatSessionId === undefined
      ? undefined
      : withSessionHint(url, chatSessionId);

    if (rewritten === undefined) {
      out[name] = entry;
      unhinted.push(name);
      continue;
    }

    out[name] = { ...entry, url: rewritten };
    hinted.push(name);
  }

  return { servers: out, hinted, unhinted };
}

function quotedNames(names: string[]): string {
  return names.map((n) => JSON.stringify(n)).join(", ");
}

/**
 * The one log line for a request whose hint WAS written.
 *
 * It names the servers and never the identifier. The identifier is the routing
 * key and it has no entropy in the default path, so logging it is a disclosure
 * rather than a diagnostic: anything that can read the log can then address
 * that exchange. The server names are enough to tell "the hint was written"
 * from "it was not", which is the only question a log can answer here.
 */
export function sessionHintMessage(hinted: string[]): string {
  const noun = plural(hinted.length, "entry", "entries");
  return `Claude Runner: wrote the chat-session hint into ${hinted.length} mcpServers ${noun}:`
    + ` ${quotedNames(hinted)} -- the identifier is the routing key and is not logged`;
}

/**
 * The one log line for a request whose hint was NOT written.
 *
 * Silence here is the failure this exists to prevent: a cell whose SDK session
 * names no exchange gets `{tools: []}` from its gateway and answers from the
 * model alone, which looks like a bad answer rather than a missing hint.
 */
export function unhintedMcpServersMessage(
  unhinted: string[],
  haveIdentifier: boolean,
  hinted: string[] = [],
  affinityHeaders: readonly AffinityHeaderExamination[] = [],
): string {
  const noun = plural(unhinted.length, "entry", "entries");
  const reason = haveIdentifier
    ? "its configured URL is not a parseable URL string"
    : "no usable chat-session identifier was available for this request";
  // What it examined, not just what went wrong: with one entry hinted and
  // another not, a line naming only the failure reads as if NOTHING was
  // hinted. The counts are the cheapest thing that cannot be misread.
  // The hintless branch is the one the whole chain-head reading rests on, and
  // on its own it cannot tell ABSENT from present-but-refused -- two worlds
  // with opposite remedies. Appending the per-header examination is what
  // separates them. Only rendered when there is no identifier: when the
  // identifier came from a NON-affinity channel the affinity verdicts did not
  // decide anything and reporting them would read as if they had.
  // An EMPTY report renders as an explicit "unavailable", never as silence.
  // Silence here would be byte-identical to a pre-S1 build, so an operator
  // reading `docker logs` could not tell "the old image is still deployed"
  // from "the new image is deployed and the report was not threaded through".
  // This line is the measurement instrument for the whole infra#327 chain-head
  // reading; it must not have a failure mode that looks like the old world.
  const affinitySuffix = !haveIdentifier
    ? (affinityHeaders.length > 0
      ? ` ${affinityExaminationSummary(affinityHeaders)}.`
      : " affinity-header examination UNAVAILABLE (no report was threaded to this log line).")
    : "";
  const alsoHinted = hinted.length > 0
    ? ` ${hinted.length} other ${plural(hinted.length, "entry", "entries")} DID get the hint:`
      + ` ${quotedNames(hinted)}.`
    : "";
  return `Claude Runner: no chat-session hint written for ${unhinted.length} mcpServers ${noun}:`
    + ` ${quotedNames(unhinted)} -- ${reason};`
    + " the URL goes to the SDK unchanged and the cell gateway will answer tools/list with an empty list."
    + alsoHinted
    + affinitySuffix;
}

/**
 * The tool set an absent `tools` key means: none at all.
 *
 * Deliberately fail-closed, and a behaviour change for any consumer of this
 * fork that is not a Booqi cell: a `config.json` with no `tools` key used to
 * get the SDK's full built-in tool set and now gets nothing. The direction is
 * the intended one -- `roadmap/architecture/cell.md` §1.1 requires the cell's
 * SDK tool set to be restricted to the MCP tools of its connection, and before
 * this that requirement held only as long as somebody remembered to write the
 * key. See README.md for the upgrade note.
 *
 * `Object.freeze`, not just `readonly`: `readonly` is erased by the compiler, so
 * one `(DEFAULT_TOOLS_WHEN_ABSENT as string[]).push("Bash")` anywhere in the
 * process would widen the default for every absent-key session that follows.
 * `readTools` returns a fresh copy as well -- both, because the copy protects
 * the caller and the freeze protects the constant.
 */
export const DEFAULT_TOOLS_WHEN_ABSENT: readonly string[] = Object.freeze([]);

/** How a configured value is named in `unusableToolsMessage`. */
function describeConfiguredValue(raw: unknown): string {
  if (raw === null) return "null";
  if (Array.isArray(raw)) return "an array";
  if (typeof raw === "object") return "an object";
  if (typeof raw === "string") return `the string ${JSON.stringify(raw)}`;
  return `the ${typeof raw} \`${String(raw)}\``;
}

/**
 * The error message for a `tools` key that is present but not an array.
 *
 * A function rather than an inline string so a test can assert the message a
 * given value produces without matching a regex against the source.
 */
export function unusableToolsMessage(raw: unknown): string {
  return 'Claude Runner: configuration key "tools" must be an array of tool names,'
    + ` but it is ${describeConfiguredValue(raw)}.`
    + ' Use "tools": [] for no tools, or omit the key -- an absent key also means'
    + " no tools. The bridge does not start on an unusable tool set, because the"
    // Deliberately NOT the word "session" anywhere in this message:
    // `claude-bridge.ts` classifies an SDK error as a stale conversation with
    // /no conversation found|session/i and responds by discarding the caller's
    // conversation. A configuration message that matched that pattern would
    // throw away a user's chat to report a typo in `config.json`.
    + " alternative is an SDK run with every built-in tool under"
    + ' permissionMode "bypassPermissions".';
}

/**
 * Read a `tools` value out of raw configuration -- three states, named.
 *
 * The three are kept apart on purpose, because two of them used to be one:
 *
 * - **present-and-restrictive** (`[]`, or a list of MCP tool names) -- returned
 *   as it came in, by identity. The configured value is what ships; this
 *   function must never turn the restriction into a constant of its own.
 * - **present-and-permissive** -- there is no such value any more. A permissive
 *   tool set has to be written out name by name, which is a visible act.
 * - **absent** (`undefined`) -- `DEFAULT_TOOLS_WHEN_ABSENT`, i.e. no tools.
 *
 * Anything else -- a string, a number, `null`, `false`, `""`, an object --
 * **throws**, naming the key. It is not coerced and it is not quietly replaced
 * by the default, because those two dispositions are exactly the hazard: the
 * predicate this replaces was `if (config.tools)`, so every falsy present value
 * was already indistinguishable from an absent one, and `absent` was in turn
 * indistinguishable from "give it everything".
 *
 * Note what is deliberately NOT a length test. `if (config.tools?.length)` and
 * `if (config.tools && config.tools.length)` both read as more careful than the
 * original and are both strictly worse: they silently drop a configured `[]`,
 * which is the one value a cell actually ships (booqi-app/infra#195 AC-4), and
 * the full built-in tool set comes back with every test still green.
 */
export function readTools(raw: unknown): string[] {
  if (raw === undefined) return [...DEFAULT_TOOLS_WHEN_ABSENT];
  if (!Array.isArray(raw)) throw new Error(unusableToolsMessage(raw));
  return raw as string[];
}

/** The value an absent `contextBar` key means: the bar is shown, as before. */
export const DEFAULT_CONTEXT_BAR = true;

/**
 * Read a `contextBar` value out of raw configuration.
 *
 * - **absent** (`undefined`) -- `DEFAULT_CONTEXT_BAR`, i.e. the bar is shown.
 *   Other users of this runner see no change unless they write the key.
 * - **`true` / `false`** -- returned as given.
 *
 * Anything else -- the string `"off"`, `0`, `null`, an object -- **throws**,
 * naming the key. It is not coerced: `"off"` is truthy, and `"false"` is too,
 * so a coercing reader would turn the one spelling an operator is most likely
 * to type into the opposite of what they meant, silently. Refusing at
 * configuration load is visible; a bar that keeps appearing is not obviously a
 * configuration error at all.
 */
export function readContextBar(raw: unknown): boolean {
  if (raw === undefined) return DEFAULT_CONTEXT_BAR;
  if (typeof raw === "boolean") return raw;
  throw new Error(
    `Claude Runner: the "contextBar" key in config.json is ${describeConfiguredValue(raw)};`
      + " it must be true or false (or absent, which means true). Refusing to guess:"
      + " a string such as \"off\" is truthy and would leave the bar ON.",
  );
}

/** The subset of `BridgeConfig` that comes from the extension's `config.json`. */
export type ExtensionBridgeOptions = Omit<BridgeConfig, "workDir">;

/**
 * Map a parsed `config.json` onto bridge options.
 *
 * This lives here rather than in `index.ts` so that it can be tested: the
 * plugin entry point imports `openclaw/plugin-sdk/core` and cannot be loaded
 * outside an OpenClaw install, which would otherwise leave the whole
 * configuration-to-bridge path proved by nothing but a regex over source text.
 */
/**
 * Session-affinity override reporting (slice S2' of booqi-app/infra#327).
 *
 * The override itself is one key. Whether it REACHES the request is decided by
 * the host, and it depends entirely on which of `discovery.run`'s two branches
 * fired. Measured in OpenClaw 2026.7.1-beta.5:
 *
 *   src/agents/models-config.providers.implicit.ts:287-294
 *     return {
 *       ...implicit,
 *       ...existing,
 *       models:
 *         Array.isArray(existing.models) && existing.models.length > 0
 *           ? existing.models        // the RAW openclaw.json array
 *           : implicit.models,       // what this plugin returned
 *     };
 *
 * `existing` is resolved at `:449-459` as
 * `discovered[providerId] ?? resolveExistingImplicitProviderFromContext(...)`,
 * and that fallback (`:326-339`) reads
 * `ctx.explicitProviders ?? ctx.config.models.providers` -- the SAME object the
 * plugin reads to decide its first branch. The `discovered[providerId]` limb is
 * an earlier plugin's result for the same provider id; it does not apply to the
 * measured cell, and naming it matters only so the next reader does not think
 * the chain is shorter than it is. So the condition that selects the
 * config-declared branch is logically the same condition that makes
 * `existing.models` win. On that branch the decorated array is discarded
 * wholesale, and the config array cannot carry the key: per-model `compat` in
 * `openclaw.json` is `ModelCompatSchema`, `.strict()` over 24 enumerated keys,
 * and this key is not one of them (an unknown key there exits 78).
 *
 * The `dynamicProviderModels` escape (`:282-286`) is not one either:
 * `mergeProviderModels` (`src/agents/models-config.merge.ts:80-118`) rebuilds
 * each row as `Object.assign({}, explicitModel, { input, reasoning }, ...token
 * limits)` and copies nothing else off the implicit row. `compat` is not in
 * that list. And `PROVIDER_IMPLICIT_MERGERS` (`:46-53`), which would let a
 * provider say "keep the implicit models", is a HOST-SIDE table containing only
 * `ollama`; a plugin cannot register into it from this repository.
 *
 * 🔴 EVERYTHING ABOVE IS STILL TRUE OF THE DISCOVERY RETURN, AND IT IS NO
 * LONGER THE WHOLE STORY. An earlier head of this file concluded from it that
 * "on the config-declared route this plugin CANNOT make the override take
 * effect". That conclusion was exhaustive over the `models-config` MERGE layer
 * and never looked at the provider-runtime HOOK layer beneath it. Measured in
 * the installed OpenClaw `2026.7.1-beta.5` tree, every hop:
 *
 *   src/plugins/types.ts:1346-1355      `normalizeResolvedModel?: (ctx) =>
 *                                        ProviderRuntimeModel | null | undefined`,
 *                                        docstring: "rewrite a resolved model
 *                                        without forking the generic runner:
 *                                        swap API ids, update base URLs, or
 *                                        adjust compat flags for a provider's
 *                                        transport quirks."
 *   src/plugins/types.ts:548-555        the context: six fields, three optional
 *                                        (`config`, `agentDir`, `workspaceDir`),
 *                                        plus `provider`, `modelId`, `model`.
 *   src/plugins/provider-validation.ts
 *     :378-401                          `normalizeRegisteredProvider`
 *                                        destructures out only wizard/docsPath/
 *                                        aliases/envVars/catalog/discovery and
 *                                        spreads `...restProvider`, so the hook
 *                                        survives registration VERBATIM.
 *   src/plugins/provider-hook-runtime.ts
 *     :178-193                          `findProviderRuntimePluginInRegistry`
 *                                        matches over `registry.providers` by
 *                                        provider id with NO
 *                                        `origin === "bundled"` filter -- unlike
 *                                        the `normalizeConfig` surface, which is
 *                                        gated. A path-loaded plugin qualifies.
 *   src/plugins/provider-runtime.ts
 *     :325-347                          `normalizeProviderResolvedModelWithPlugin`
 *                                        calls it and `?? undefined`s a nullish
 *                                        return, so returning `undefined` means
 *                                        "no change".
 *   src/agents/embedded-agent-runner/model.ts
 *     :272-285                          the hook runs FIRST inside the local
 *                                        `normalizeResolvedModel`, and its
 *                                        result is what the transport pass and
 *                                        `normalizeResolvedProviderModel` see.
 *     :937, :994, :1030, :1185,          SIX invocation sites, not the two the
 *     :1338, :1760                        first draft of this comment named: all
 *                                        three `kind: "resolved"` returns
 *                                        (`:935`, `:988`, `:1028`) go through it,
 *                                        plus the dynamic and registry paths. All
 *                                        are DOWNSTREAM of
 *                                        `mergeImplicitProviderConfig`, i.e. after
 *                                        the config array has already replaced
 *                                        ours. Counted by an independent reviewer;
 *                                        the original claim under-reported it.
 *     :88-104, :136-150                  the hook is live in
 *                                        TARGET/DEFAULT/SKIP_AGENT_DISCOVERY
 *                                        hook sets. It is a no-op ONLY in
 *                                        STATIC_PROVIDER_RUNTIME_HOOKS, reached
 *                                        only via `skipProviderRuntimeHooks:
 *                                        true`, whose sole non-test callers are
 *                                        `src/agents/tools/image-tool.ts:516`
 *                                        and `src/media-understanding/image.ts:161`
 *                                        -- not the chat path.
 *   src/agents/embedded-agent-runner/model.provider-normalization.ts:10-12
 *                                       is `normalizeModelCompat`, and
 *                                       `src/plugins/provider-model-compat.ts:115-119`
 *                                       is a spread, so a `compat` key it does
 *                                       not itself carry survives it.
 *
 * The hook's return is IN-MEMORY and never zod-validated -- the same argument
 * that makes the discovery return safe -- so the unknown key is legal there and
 * the exit-78 trap above does not apply to it.
 *
 * 🔴 WHAT IS `ONGEMETEN`, AND EXACTLY WHERE IT CAN BREAK. No LIVE run was
 * observed; structural reachability is not an executed path. The hook only fires
 * if `resolveProviderRuntimePlugin` (`provider-hook-runtime.ts:229`) finds this
 * plugin, and there are TWO concrete gates on that, both found by an independent
 * reviewer and neither measured. Anyone debugging missing headers should start
 * here rather than re-deriving the route:
 *   * route (a), the loaded-registry path
 *     (`findProviderRuntimePluginInLoadedRegistries:138-176` ->
 *     `active-runtime-registry.ts:101-135`): at **`:124-126`**, if
 *     `params.workspaceDir` is defined and differs from
 *     `getActivePluginRegistryWorkspaceDir()`, this returns `undefined` and the
 *     loaded registry is silently skipped. `model.ts` passes the agent's
 *     `workspaceDir` straight through, so a workspaceDir mismatch is a silent
 *     miss. This is the load-bearing route.
 *   * route (b), the fallback (`providers.runtime.ts:320-373`): at
 *     **`:357-368`**, `onlyPluginIds?.length === 0` yields an undefined registry
 *     and an empty result. `onlyPluginIds` comes from the INSTALLED-plugin index
 *     (`:272-281`), and a plugin mounted via `plugins.load.paths` is not
 *     guaranteed to be in that index; `model.ts` passes no
 *     `pluginMetadataSnapshot`. Genuinely doubtful.
 * Both are recorded on booqi-app/infra#327 rather than assumed away here.
 *
 * So the verdict below reports which MECHANISM carries the override on the route
 * taken, and the counts distinguish the rows whose discovery-return decoration
 * the host discards from the rows the runtime hook re-decorates. The failure
 * this slice cannot afford is still a SILENT one, so the line still reports what
 * it EXAMINED rather than asserting an outcome.
 *
 * 🔴 AND IF ANYONE EVER DOES EDIT THE CELL: the shape is `"models": []`, NOT
 * the deletion of the key. No remedy is PRINTED any more -- the runtime hook
 * removes the need for one -- but the trap is kept here and asserted by arms
 * V1/V2, because the knowledge is what stops the next person from taking the
 * cell down. `ModelProvidersSchema.superRefine`
 * (`src/config/zod-schema.core.ts:559-567`) raises "custom model providers must
 * declare models" for any provider that is not in
 * `BUILT_IN_MODEL_PROVIDER_OVERLAY_IDS` (`:435-515`), and `claude-runner` is not
 * in that list -- `grep -ac claude-runner` over that file returns 0. An invalid
 * config is `EXIT_CONFIG_ERROR` 78 (`src/cli/gateway-cli/run.ts:82,453`), which
 * is ALSO `SYSTEMD_NO_RESTART_EXIT_STATUS` (`src/daemon/service-runtime.ts:44`),
 * so the cell does not crash-loop -- it stays DOWN until a human intervenes.
 * An earlier version of this line told the operator to delete the key. A line
 * addressed to whoever is debugging an empty `tools/list` must not be the thing
 * that takes the cell down, so the message states both the working remedy and
 * the trap.
 */
export type SessionAffinityRoute = "plugin-advertised" | "config-declared";

export interface SessionAffinityOverrideReport {
  route: SessionAffinityRoute;
  examined: number;
  /** Rows on which the override will actually reach the request. */
  effective: number;
  /**
   * Rows whose DISCOVERY-RETURN decoration the host replaces with the config
   * row (`implicit.ts:287-294`). This is NOT a count of rows that lose the
   * override: `normalizeResolvedModel` re-applies it downstream of that merge.
   * It is kept, and named for what it measures, because it is the number that
   * says which mechanism is load-bearing on this route.
   */
  discoveryReturnDiscardedByHost: number;
  /** Rows carried by the plugin's own advertised catalog. */
  effectiveViaCatalog: number;
  /** Rows carried by the `normalizeResolvedModel` runtime hook. */
  effectiveViaRuntimeHook: number;
}

export function sessionAffinityOverrideReport(params: {
  route: SessionAffinityRoute;
  modelCount: number;
}): SessionAffinityOverrideReport {
  // Never negative and never NaN: a count that arrives broken must not silently
  // become a reassuring zero in `discardedByHost`.
  const examined =
    Number.isFinite(params.modelCount) && params.modelCount > 0
      ? Math.floor(params.modelCount)
      : 0;
  // Every examined row is effective on BOTH routes now, by two different
  // mechanisms. The split is what makes the line diagnostic rather than
  // reassuring: on the config-declared route the discovery-return decoration IS
  // discarded, and saying so is what tells the next reader which surface to go
  // look at when the headers are missing.
  const viaCatalog = params.route === "plugin-advertised" ? examined : 0;
  return {
    route: params.route,
    examined,
    effective: examined,
    discoveryReturnDiscardedByHost: examined - viaCatalog,
    effectiveViaCatalog: viaCatalog,
    effectiveViaRuntimeHook: examined - viaCatalog,
  };
}

/**
 * The verdicts are rendered per route AND per count, so the line can never read
 * as reassuring while the count says otherwise. `0 effective` is the signal.
 */
export function sessionAffinityOverrideMessage(report: SessionAffinityOverrideReport): string {
  const tail =
    `examined ${report.examined} ${plural(report.examined, "model row", "model rows")}:`
    + ` ${report.effective} effective`
    + ` (${report.effectiveViaCatalog} via the advertised catalog,`
    + ` ${report.effectiveViaRuntimeHook} via the normalizeResolvedModel runtime hook),`
    + ` ${report.discoveryReturnDiscardedByHost} discovery-return-discarded-by-host`;

  if (report.route === "plugin-advertised") {
    return (
      `Claude Runner: session-affinity override ACTIVE on the plugin-advertised model catalog`
      + ` -- compat.sendSessionAffinityHeaders is set on every advertised row and the host`
      + ` merge keeps it. Whether it reaches the request also needs a non-empty sessionId and`
      + ` cacheRetention != "none", neither of which this plugin can observe. ${tail}.`
    );
  }
  return (
    `Claude Runner: session-affinity override ACTIVE STRUCTURALLY (no live run observed)`
    + ` via the normalizeResolvedModel runtime hook. openclaw.json declares models.providers."claude-runner".models, so OpenClaw's`
    + ` implicit-provider merge replaces the discovered models array with the config one`
    + ` (models-config.providers.implicit.ts:287-294) and the decoration on the discovery`
    + ` return is discarded. The provider's normalizeResolvedModel hook re-applies`
    + ` compat.sendSessionAffinityHeaders DOWNSTREAM of that merge`
    + ` (src/agents/embedded-agent-runner/model.ts:937 and :994), so the override does reach`
    + ` the request on this route -- every hop verified in the installed tree, none of them`
    + ` executed. If the three session-affinity headers are nevertheless`
    + ` absent, the hook did not fire: check that this plugin is in the gateway's LOADED`
    + ` plugin registry (plugins.load.paths) -- and check cacheRetention, which is the`
    + ` second condition on the same emission. ${tail}.`
  );
}

export function buildBridgeOptions(extConfig: Record<string, unknown>): ExtensionBridgeOptions {
  return {
    port: (extConfig.port as number) ?? DEFAULT_PORT,
    skipPermissions: (extConfig.skipPermissions as boolean) ?? true,
    maxTurns: (extConfig.maxTurns as number) ?? DEFAULT_MAX_TURNS,
    queueMinDelayMs: extConfig.queueMinDelayMs as number | undefined,
    queueMaxDelayMs: extConfig.queueMaxDelayMs as number | undefined,
    queueMaxConcurrency: extConfig.queueMaxConcurrency as number | undefined,
    sessionTtlMs: extConfig.sessionTtlMs as number | undefined,
    maxRetries: extConfig.maxRetries as number | undefined,
    // NOT a cast. `readTools` throws here, at configuration load, so an
    // unusable value stops the bridge from registering at all rather than
    // reaching `buildQueryOptions` as something the SDK will mis-handle.
    tools: readTools(extConfig.tools),
    mcpServers: extConfig.mcpServers,
    strictMcpConfig: extConfig.strictMcpConfig as boolean | undefined,
    effort: extConfig.effort as BridgeConfig["effort"],
    maxBudgetUsd: extConfig.maxBudgetUsd as number | undefined,
    systemPromptMode: extConfig.systemPromptMode as SystemPromptMode | undefined,
    // NOT a cast, for the same reason as `tools`: a non-boolean throws here,
    // at configuration load, rather than being read as truthy per request.
    contextBar: readContextBar(extConfig.contextBar),
    // NOT a cast: a present but unusable value throws here, so a typo cannot
    // quietly switch the bridge auth off.
    authTokenFile: readAuthTokenFile(extConfig.authTokenFile),
  };
}

/**
 * Build the options object handed to the Agent SDK's `query()`.
 */
export function buildQueryOptions(
  model: string,
  systemPrompt: string | undefined,
  resumeSessionId: string | undefined,
  newSessionId: string | undefined,
  config: BridgeConfig,
  abortController: AbortController,
  /**
   * REQUIRED, deliberately. A defaulted `{}` would make a call site that
   * forgot the argument indistinguishable from one that genuinely has no
   * identifier -- and, because `log` would also be absent, it would emit no
   * line at all, silently voiding AC-C2. A caller with nothing to say passes
   * `{}` explicitly, which is a visible act.
   */
  session: SessionHintContext,
): Record<string, any> {
  const opts: Record<string, any> = {
    model,
    cwd: config.workDir,
    maxTurns: config.maxTurns ?? DEFAULT_MAX_TURNS,
    includePartialMessages: true,
    abortController,
    // Set HERE, unconditionally, and not under an `if` further down.
    //
    // It used to be `if (config.tools) { opts.tools = config.tools; }`, below
    // the `bypassPermissions` assignment that follows a few lines on. An absent
    // key therefore left the option unset and the Agent SDK fell back to its
    // full built-in tool set -- `Bash`, `Read`, `Write`, `Edit`, `WebFetch`,
    // `WebSearch` -- under bypassPermissions. `absent` coincided silently with
    // the most permissive value there is, which is this estate's dominant
    // defect class and here its security-relevant instance (booqi-app/infra#207).
    //
    // Being in the object literal is itself part of the fix: there is no branch
    // left for a later reader to make conditional, so `tools` is a key of every
    // object this function returns. The only other way out of this function is
    // the throw inside `readTools`, which produces no object at all.
    tools: readTools(config.tools),
  };

  if (config.skipPermissions) {
    opts.permissionMode = "bypassPermissions";
    opts.allowDangerouslySkipPermissions = true;
  }

  if (resumeSessionId) {
    opts.resume = resumeSessionId;
  } else if (newSessionId) {
    opts.sessionId = newSessionId;
  }

  if (systemPrompt && normaliseSystemPromptMode(config.systemPromptMode) !== "append") {
    // `systemPrompt`, NOT `appendSystemPrompt`.
    //
    // `appendSystemPrompt` is still not an `Options` key on
    // @anthropic-ai/claude-agent-sdk@0.3.263 -- verified with `tsc`, see
    // `BridgeConfig.systemPromptMode`. CORRECTION to the rest of what this
    // comment said until booqi-app/infra#333: setting it no longer makes the
    // SDK send `systemPrompt: ""`. On 0.3.263 the discarded key leaves the
    // preset intact, so the call bills fine and the instructions are merely
    // absent -- which is a quieter failure than the one described here, and
    // the reason the old wording read as reassuring.
    //
    // Neither it nor `{ type: "preset", preset: "claude_code", append }` is
    // usable: the append-shaped option delivers nothing, and anything that
    // replaces the preset makes Anthropic bill the call as a third-party app
    // and answer `400 Third-party apps now draw from your extra usage, not
    // your plan limits.` The measurement table is on
    // `BridgeConfig.systemPromptMode`.
    //
    // So only `"replace"` sets an option here, and it accepts the 400 risk
    // knowingly -- it is the mode for an install whose plan allows it. In
    // `"append"` mode this function sets NO system-prompt option of any kind,
    // and the caller delivers the prompt as first-turn CONTENT instead; see
    // `wrapSystemPromptAsInstructions`. An absent key is the point, so do not
    // "tidy" this into an empty string: this SDK stores `""` and uses it to
    // suppress the preset (booqi-app/infra#202).
    opts.systemPrompt = systemPrompt;
  }

  const mcpServers = readMcpServers(config.mcpServers);
  if (mcpServers) {
    // The session hint. This is the writer the merged relay has been waiting
    // for: it reads `?session=` (and the header) and nothing wrote either, so
    // in production the SDK session named no exchange and `tools/list`
    // answered `{tools: []}`. See booqi-app/app#459 part C.
    //
    // Exactly one line is logged per request, whichever branch is taken --
    // never none, so an absent hint cannot pass for a written one, and never
    // two, so the line is countable.
    const chatSessionId = normaliseChatSessionId(session.chatSessionId);
    const outcome = applySessionHint(mcpServers, chatSessionId);
    opts.mcpServers = outcome.servers;

    if (outcome.unhinted.length > 0) {
      session.log?.(unhintedMcpServersMessage(
        outcome.unhinted, chatSessionId !== undefined, outcome.hinted,
        session.affinityHeaders ?? [],
      ));
    } else if (outcome.hinted.length > 0) {
      session.log?.(sessionHintMessage(outcome.hinted));
    }
  }

  // Set unconditionally, including when no server is configured -- that is the
  // case where an unnoticed MCP configuration on the filesystem matters most.
  //
  // Verified against @anthropic-ai/claude-agent-sdk 0.2.92: the SDK's own type
  // declaration calls this "strict validation of MCP server configurations",
  // which is NOT what it does. It drives the CLI's `--strict-mcp-config`, whose
  // documented meaning is "only use MCP servers from --mcp-config, ignoring all
  // other MCP configurations". That is the behaviour relied on here. Recorded
  // because the stale docstring makes this line look like a misreading.
  //
  // Two consequences, both intended. The SDK emits `--mcp-config` only when the
  // map is non-empty, so with no configured server the session has no MCP
  // server at all. And on a host carrying an enterprise-managed MCP config the
  // CLI refuses to start at all with this flag set; such a host must configure
  // strictMcpConfig: false.
  opts.strictMcpConfig = config.strictMcpConfig ?? true;

  if (config.effort) {
    opts.effort = config.effort;
  }

  if (config.maxBudgetUsd) {
    opts.maxBudgetUsd = config.maxBudgetUsd;
  }

  return opts;
}

/* ------------------------------------------------------------------------- *
 * `wrapStreamFn` — the carrier that repairs OpenClaw's dropped `sessionId`
 * ------------------------------------------------------------------------- *
 *
 * WHY THIS EXISTS. OpenClaw's managed *completions* transport loses
 * `options.sessionId` by construction: the caller has it
 * (`openai-transport-stream-*.js:2374`, `typeof options.sessionId === "string"`)
 * but the client factory is invoked with FOUR arguments
 * (`:2404`, `createOpenAICompletionsClient(model, context, apiKey, options?.headers)`)
 * and no `sessionId` parameter exists at `:2321`, so
 * `buildOpenAIClientHeaders` (`:1834`) receives `undefined` and emits no
 * session-affinity header. The *responses* transport threads it correctly
 * (`:1897`, five arguments). That asymmetry is upstream OpenClaw, not ours.
 *
 * WHY NOT THE COMPAT FLAG. `model.compat.sendSessionAffinityHeaders` is set by
 * `normalizeResolvedClaudeRunnerModel` and measurably reaches the model, but
 * the gate it feeds (`openai-completions-*.mjs:416`) never executes on this
 * path: because `claude-runner` registers a LOCAL service, OpenClaw overrides
 * the api (`provider-stream-*.js:1272/1317/1386`) with a transport that emits
 * no session-affinity header at all. Measured booqi-app/infra#337. Adjusting
 * the flag cannot help; the flag's gate is dead code here. The same is true of
 * the more idiomatic-looking `resolveTransportTurnState` hook: turn state is
 * resolved only at `:1934`/`:2222`, the *responses* transports, and `:2347`
 * passes three arguments — so that hook is dead for `openai-completions` too,
 * and `wrapStreamFn` is not merely one option among several.
 *
 * WHAT `options.headers` IS. It is the ONE argument that IS threaded end to end
 * (it is the fourth argument at `:2404`). So a wrapper placed around
 * `agent.streamFn` can copy the identifier the caller still holds into the
 * channel that survives. This is the change that was simulated end to end on
 * the live cell and moved the chat from `"bound": false` to **`"bound": true`**
 * for the first time on this estate (booqi-app/infra#337, comments 6038102981
 * and 6038277467).
 *
 * WHERE THE SIGNATURE COMES FROM — derived, not invented:
 *
 *  - The ARITY of this hook and its single argument come from the host's own
 *    consumer, `provider-hook-runtime-*.js:261-263`:
 *        ensureProviderRuntimePluginHandle(params).plugin?.wrapStreamFn?.(params.context) ?? void 0
 *    Note the trailing `?? void 0`: THAT is the clause that makes a nullish
 *    return mean "no change", and the install site then does
 *    `extra-params-*.js:695  agent.streamFn = pluginWrappedStreamFn ?? providerStreamBase`.
 *    The SDK's own type agrees: `wrapStreamFn?: (ctx) => StreamFn | null | undefined`
 *    (`types-*.d.ts:11211`). Returning `undefined` is therefore the documented
 *    "leave it alone" answer — the convention `normalizeResolvedClaudeRunnerModel`
 *    already follows, which is the one hook of ours proven to fire.
 *
 *  - The CONTEXT SHAPE comes from the measured `ctx_keys` of that same call:
 *        agentDir, agentId, config, extraParams, model, modelId,
 *        nativeWebSearchAllowedByToolPolicy, provider, streamFn,
 *        thinkingLevel, workspaceDir
 *    with `typeof ctx.streamFn === "function"` and `ctx.provider === "claude-runner"`.
 *    Only `provider` and `streamFn` are read here.
 *
 *  - The WRAPPED FUNCTION's parameter list comes from the call site that loses
 *    the argument, `openai-transport-stream-*.js:2374/2404`: `(model, context,
 *    options)`. It is declared rest-tolerant, but be honest about what that
 *    buys: every host layer between the agent core and the transport passes
 *    exactly THREE arguments (`provider-stream-*.js:1397`, `extra-params-*.js:596`),
 *    so `...rest` cannot currently fire. It is forward-tolerance, not a closed
 *    risk, and the arm that covers it pins a property the host does not yet
 *    produce.
 *
 * ⚠️ ONE MORE EFFECT OF RETURNING A WRAPPER, which "install or don't" hides.
 * `extra-params-*.js:697` sets `providerWrapperHandled = true` whenever this
 * hook returns anything, and `:516-533` then SKIPS six of the host's own
 * wrappers (DeepSeek thinking + sanitizer, MiMo, thinking-only-final-text,
 * Google thinking payload, OpenAI-responses context management). That is benign
 * here — each is internally gated on a model predicate that is false for
 * `openai-completions` Claude rows — but it is not nothing, and a future reader
 * who adds a seventh host wrapper needs to know this hook suppresses it.
 *
 * ⚠️ WHICH SHAPE THIS CARRIER ACTUALLY PRODUCES. The value is carried verbatim.
 * The host supplies the OpenClaw session RECORD uuid
 * (`sessions-*.js:12412`, `sessionManager.getSessionId()`), i.e. a bare
 * lower-case uuid — which is {@link examineAgentSessionKey}'s *second*
 * admitted shape ({@link HOST_SESSION_UUID}), admitted only because the relay
 * gained an alias table. It is NOT the `agent:<agentId>:<chatSessionId>` shape.
 * This carrier deliberately does NOT normalise or reshape the value: the bridge
 * refuses an upper-case uuid on purpose and an arm pins that refusal, so
 * lower-casing here would silently subvert a deliberate bridge rule and move
 * the admission decision out of the one function that owns it. A value the
 * classifier rejects is delivered and then refused, visibly — which is the
 * correct failure, not a hidden one.
 *
 * ⚠️ MEASUREMENT SCOPE, stated rather than glossed: the hook was observed
 * firing on `openclaw agent --local`. `applyExtraParamsToAgent` lives in the
 * embedded-agent runner that the gateway path shares, but no gateway-driven
 * turn was instrumented, so the gateway path is **ONGEMETEN** — consistent
 * with, not proven by, that reading.
 */

/**
 * The provider id this carrier is for.
 *
 * `index.ts` imports this rather than declaring its own literal. That is the
 * point: a second hardcoded `"claude-runner"` in this file would be an
 * UNTRUSTED DUPLICATION of `index.ts`'s `PROVIDER_ID`, and renaming one would
 * make the hook decline forever, silently — the same failure class this
 * module's header comment is about, and the one the duplicated header-name list
 * below is pinned against. There is nothing to pin if there is one declaration.
 */
export const CARRIER_PROVIDER_ID = "claude-runner";

/**
 * The header names the bridge examines, in the order it prefers them.
 *
 * Duplicated from `SESSION_AFFINITY_HEADERS` in `src/claude-bridge.ts:411`
 * rather than imported, because this module is deliberately IMPORT-FREE: the
 * unit suite runs it with no `node_modules` at all and `claude-bridge.ts`
 * pulls in the Agent SDK's types. The duplication is not trusted — a test
 * asserts the two arrays are equal AND that the names this module writes are
 * the names {@link examineAffinityHeaders} actually classifies, so a divergence
 * fails the suite instead of silently writing a header nobody reads.
 */
export const SESSION_AFFINITY_HEADER_NAMES = [
  "session_id",
  "x-client-request-id",
  "x-session-affinity",
] as const;

/** The options bag of OpenClaw's provider stream function, as far as we read it. */
export interface ProviderStreamOptions {
  sessionId?: unknown;
  headers?: Record<string, unknown>;
  [key: string]: unknown;
}

/** `agent.streamFn` as the host hands it over and as the host reinstalls it. */
export type ProviderStreamFn = (
  model: unknown,
  context: unknown,
  options?: ProviderStreamOptions,
  ...rest: unknown[]
) => unknown;

/** `params.context` of the host's `wrapStreamFn` consumer; keys per the measured `ctx_keys`. */
export interface ProviderStreamWrapContext {
  provider?: unknown;
  streamFn?: unknown;
  [key: string]: unknown;
}

/**
 * What was decided for ONE header name. FOUR distinguishable states, and
 * `absent` is one of them.
 *
 * This type exists for the same reason {@link AffinityVerdict} does: the three
 * states a header can be in have DIFFERENT remedies, and collapsing them is
 * how a guard certifies something it never examined. `host-value-kept` (the
 * host sent a real value) and `written-over-empty` (the host sent an empty
 * one) are not the same event even though both mean "the key was present", and
 * `written-into-absent` is not the same as either.
 */
export type SessionAffinityHeaderDecision =
  | "written-into-absent"
  | "written-over-empty"
  | "host-value-kept";

/** What {@link planSessionAffinityHeaders} examined, per name. Never carries a value. */
export interface SessionAffinityCarryPlan {
  /** `undefined` when there was nothing to carry; otherwise the new header bag. */
  readonly headers: Record<string, unknown> | undefined;
  /** One entry per examined name, in the order examined. */
  readonly decisions: readonly { readonly header: string; readonly decision: SessionAffinityHeaderDecision }[];
  /** How many names this carrier wrote. `0` means it changed nothing. */
  readonly written: number;
}

/**
 * Look up a header by name CASE-INSENSITIVELY.
 *
 * Header names are case-insensitive, and the host dedupes them that way with
 * `precedence: "caller-wins"` (`provider-request-config-*.js:165-180`, `:351`)
 * while comparing lowercased itself (`openai-transport-stream-*.js:1854`). An
 * exact-key lookup here would therefore MISS a host-set `Session_Id`, we would
 * add our own `session_id`, and the host's merge would delete the host's key
 * and keep ours — the exact INVERSE of the "a host value is authoritative"
 * rule this function exists to implement. (Review finding, reviewer A, round 1.)
 */
function findHeaderEntry(
  headers: Record<string, unknown>,
  name: string,
): { key: string; value: unknown } | undefined {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) return { key, value: headers[key] };
  }
  return undefined;
}

/** A plain object — `{}` or `Object.create(null)` — and not a `Map`, `Headers` or array. */
function isPlainHeaderBag(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Decide, per header name, what this carrier would do — and report it.
 *
 * Separated from {@link applySessionAffinityHeaders} so the decision is
 * OBSERVABLE: a carrier that only returns a bag can be tested for its happy
 * path, but the three states of an existing header (absent / present-and-empty
 * / present-and-real) are indistinguishable from the outside. This function
 * reports what it EXAMINED, which is the same discipline
 * {@link affinityExaminationSummary} applies on the bridge side.
 */
export function planSessionAffinityHeaders(
  options?: ProviderStreamOptions,
): SessionAffinityCarryPlan {
  const none = { headers: undefined, decisions: [], written: 0 } as const;
  if (options === null || typeof options !== "object") return none;
  const sessionId = options.sessionId;
  if (typeof sessionId !== "string" || sessionId.length === 0) return none;

  const existing = options.headers;
  // THREE states for the bag itself, and `null` belongs with `undefined`.
  //
  // A NON-PLAIN object -- a `Headers` instance, a `Map` -- spreads to `{}`, so
  // copying it would DROP every header the host set (including authorization)
  // on the good path. We cannot write into a shape we do not understand, so we
  // decline rather than destroy: no plan, the bag goes through untouched.
  //
  // 🔴 But `null` is NOT such a shape: `{...null}` is `{}` and destroys
  // nothing, so `null` means "nothing there" exactly as `undefined` does and
  // must CARRY. An earlier version of this guard tested only `!== undefined`,
  // which put `null` on the decline path and silently dropped the identifier --
  // reintroducing the very defect this carrier exists to fix, measured as a
  // behaviour change against the previous head. The host preserves a falsy
  // `headers` verbatim (`provider-stream-*.js:1391-1392` returns `options` by
  // identity when `headers === options?.headers`), so it reaches us unchanged.
  if (existing !== undefined && existing !== null && !isPlainHeaderBag(existing)) return none;

  const headers: Record<string, unknown> =
    existing === undefined || existing === null ? {} : { ...existing };
  const decisions: { header: string; decision: SessionAffinityHeaderDecision }[] = [];
  let written = 0;

  for (const name of SESSION_AFFINITY_HEADER_NAMES) {
    const found = findHeaderEntry(headers, name);
    if (found === undefined) {
      headers[name] = sessionId;
      written += 1;
      decisions.push({ header: name, decision: "written-into-absent" });
      continue;
    }
    if (typeof found.value === "string" && found.value.length > 0) {
      // The host sent a real value. The responses transport DOES thread
      // `sessionId`, so such a value is the host's own and is authoritative.
      decisions.push({ header: name, decision: "host-value-kept" });
      continue;
    }
    // Present but carrying nothing. Written under the host's own spelling of
    // the key, so the host's case-insensitive merge cannot end up with two.
    headers[found.key] = sessionId;
    written += 1;
    decisions.push({ header: name, decision: "written-over-empty" });
  }

  if (written === 0) return { headers: undefined, decisions, written: 0 };
  return { headers, decisions, written };
}

/**
 * Copy a chat-session identifier into the headers of one options bag.
 *
 * When there is nothing to carry, the options bag is returned BY IDENTITY, not
 * copied. That is deliberate and it is asserted on BOTH of its paths (no
 * identifier, and every name already host-set): a wrapper that reallocates on
 * a path it does not change is a wrapper whose inertness cannot be observed.
 */
export function applySessionAffinityHeaders(
  options?: ProviderStreamOptions,
): ProviderStreamOptions | undefined {
  if (options === null || typeof options !== "object") return options;
  const plan = planSessionAffinityHeaders(options);
  if (plan.headers === undefined) return options;
  return { ...options, headers: plan.headers };
}

/*
 * 🔴 A GUARD THAT WAS ADDED HERE AND THEN REMOVED, recorded so it is not
 * re-added blindly — this is round-2 review fallout on round-2 code.
 *
 * Reviewer A (round 1, MN-1) observed that the hook decides "is this
 * claude-runner?" once at install time from `ctx.provider`, while the wrapper
 * it installs outlives that decision, and that two live host callers hand the
 * CURRENTLY WRAPPED `agent.streamFn` to secondary generators
 * (`sessions-*.js:10715` compaction, `:11337` branch summary). A
 * `perCallModelIsForeign(model)` check was added to decline when the per-call
 * model's `provider` is not ours.
 *
 * It was REMOVED in the same round, because the trade is inverted:
 *
 *  - The leak it closes is NOT REACHABLE on this host version. Reviewer A
 *    measured that `selection-*.js:12878/12926` and `compact-*.js:173`
 *    reinstall `agent.streamFn` from the cached pristine base before
 *    `applyExtraParamsToAgent` runs.
 *  - The decline it introduces IS reachable, and it is silent. `model.provider`
 *    is an **ONGEMETEN** field: every other field this module reads is
 *    justified by a probe (the context shape by the measured `ctx_keys`, the
 *    arity by `provider-hook-runtime-*.js:261-263`, the wrapped signature by
 *    `openai-transport-stream-*.js:2374/2404`) and there is no measured
 *    `model_keys` anywhere. If the resolved model's `provider` is the api
 *    (`"openai-completions"`), the upstream vendor (`"anthropic"`), or a
 *    composite (`"claude-runner/claude-opus-4-6"` — the spelling this plugin's
 *    own `defaultModel` uses), the carrier declines, all three headers are
 *    ABSENT, and the chat is back to `"bound": false` with a green suite.
 *
 * Fail-closed on an unmeasured field is the defect class this whole file
 * argues against. So MN-1 is deliberately LEFT OPEN as a MINOR, with its
 * reason, rather than closed by a guard that can reintroduce the bug it is
 * neighbours with. To close it properly, first MEASURE `model.provider` on a
 * real turn (the probe data for it was never collected), then decline only for
 * a provider id that is positively known to belong to someone else.
 */

/**
 * The `wrapStreamFn` provider-runtime hook.
 *
 * Returns `undefined` — the host's "leave `agent.streamFn` as it was" answer,
 * via the `?? void 0` at `provider-hook-runtime-*.js:262` and the `??` at
 * `extra-params-*.js:695` — for any context this hook has no business in: a
 * non-object context, another provider, or a context whose `streamFn` is not a
 * function. It never throws into the host's turn setup.
 */
export function wrapClaudeRunnerStreamFn(
  ctx: ProviderStreamWrapContext,
): ProviderStreamFn | undefined {
  if (ctx === null || typeof ctx !== "object") return undefined;
  // Resolved the way the HOST resolves a provider id -- `normalizeProviderId`
  // is `trim().toLowerCase()` (`packages/model-catalog-core/src/provider-id.ts:6-8`,
  // reached via `matchesProviderId`) -- for the same reason as in
  // `normalizeResolvedClaudeRunnerModel`: an exact-key comparison diverges on
  // any case or whitespace variant. An ABSENT provider is not treated as ours.
  if (typeof ctx.provider !== "string") return undefined;
  if (ctx.provider.trim().toLowerCase() !== CARRIER_PROVIDER_ID) return undefined;

  const base = ctx.streamFn;
  if (typeof base !== "function") return undefined;
  const baseFn = base as ProviderStreamFn;

  return (model, context, options, ...rest) =>
    baseFn(model, context, applySessionAffinityHeaders(options), ...rest);
}
