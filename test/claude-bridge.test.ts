/**
 * Behavioural tests for the transport, `src/claude-bridge.ts`.
 *
 * WHY THIS FILE EXISTS. The first round of booqi-app/infra#202 proved the
 * transport only with regexes over its own source text, because the module
 * imported the Agent SDK at the top level and the hermetic suite could not
 * load it. Three independent reviewers each re-introduced the very defect the
 * issue exists to fix, in a spelling those regexes did not match, with all 55
 * tests green:
 *
 *   - sever the prompt at both `buildQueryOptions` call sites
 *   - `const p = resolveSystemPrompt(...); const eff = resumeSessionId ? undefined : p;`
 *   - invert the compaction-summary restore guard, or `if (false && ...)`
 *
 * A regex can pin one spelling of a bug. It cannot pin a property. So the SDK
 * import was made lazy and injectable (`__testing.setQuery`) and these tests
 * assert what the transport actually hands to the SDK. Each test below names
 * the mutant it kills.
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __testing,
  executeWithRetries,
  resolveConversation,
  SESSION_AFFINITY_HEADERS,
  startBridgeServer,
  stopBridgeServer,
  type QueryFn,
} from "../src/claude-bridge.ts";
import type { AffinityHeaderExamination } from "../src/bridge-config.ts";
import { buildQueryOptions, type BridgeConfig } from "../src/bridge-config.ts";

const config: BridgeConfig = {
  port: 7779,
  workDir: "/home/agent/.openclaw/workspace",
  skipPermissions: true,
  maxRetries: 0,
  queueMinDelayMs: 0,
  queueMaxDelayMs: 0,
};

/**
 * What the fake `query()` was handed, per call.
 *
 * `prompt` is captured as well as `options` because, since
 * booqi-app/infra#333, the system prompt of an `"append"`-mode session travels
 * as CONTENT on the first turn -- there is no usable system-prompt option on
 * this SDK. A test that only reads `options` cannot see it, and the mutant
 * that drops the instructions block would stay green.
 */
type Captured = { options: Record<string, any>; prompt: unknown };

/** A fake `query()` that records its arguments and then behaves as told. */
function fakeQuery(captured: Captured[], behaviour: "success" | "fail"): QueryFn {
  return (({ prompt, options }: any) => {
    captured.push({ options, prompt });
    return (async function* () {
      if (behaviour === "fail") {
        // A non-transient SDK failure, before anything reaches the client.
        throw new Error("invalid request: model refused");
      }
      yield {
        type: "result",
        subtype: "success",
        result: "ok",
        session_id: "sdk-session-1",
      } as any;
    })();
  }) as unknown as QueryFn;
}

/**
 * Minimal ServerResponse stand-in: only what the handlers touch.
 *
 * `headersSent` flips synchronously in `writeHead`, as node:http does -- that
 * fidelity is the whole point, since the bug this file exists to catch was a
 * restore condition that re-read `headersSent` after the 502 had set it.
 * `writableEnded` is modelled too: the streaming handler branches on it three
 * times, and an `undefined` there would make those branches pass by luck.
 *
 * `failEndAfterHeaders` simulates the client disconnecting between
 * `writeHead` and `end` (EPIPE), which is the only way to reach the catch
 * block's `res.headersSent` arm.
 *
 * `headers` records what `writeHead` was handed, exactly as handed (names are
 * NOT normalised), so a test can read the response headers the client would
 * see -- `x-should-retry` is behaviour, not decoration (booqi-app/app#318
 * row 1).
 */
function fakeRes(opts: { failEndAfterHeaders?: boolean } = {}) {
  return {
    headersSent: false,
    writableEnded: false,
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: "",
    setHeader() {},
    writeHead(status: number, headers?: Record<string, string>) {
      this.statusCode = status;
      this.headers = { ...(headers ?? {}) };
      this.headersSent = true;
      return this;
    },
    write(chunk: string) {
      this.body += chunk;
      return true;
    },
    end(chunk?: string) {
      if (opts.failEndAfterHeaders) throw new Error("EPIPE: client went away");
      if (chunk) this.body += chunk;
      this.headersSent = true;
      this.writableEnded = true;
    },
  } as any;
}

async function run(opts: {
  systemPrompt: string | undefined;
  resumeSessionId?: string;
  compactSummary?: string;
  behaviour: "success" | "fail";
  /**
   * `true` exercises `handleStreamingResponse`. This matters more than it
   * looks: `claude-bridge.ts` computes `const stream = body.stream !== false`,
   * so STREAMING IS THE PRODUCTION DEFAULT. A round of these tests that only
   * drove `stream: false` left the streaming `buildQueryOptions` call site
   * pinned by nothing, and severing the prompt there alone kept the suite
   * green. Every assertion about what the SDK receives runs for both.
   */
  stream?: boolean;
  failEndAfterHeaders?: boolean;
  /** The chat session a caller named, or nothing -- booqi-app/app#459 part C. */
  chatSessionId?: string;
  /** Configuration the request runs with. Defaults to the module `config`. */
  bridgeConfig?: BridgeConfig;
  /** The per-header affinity verdicts the one log line must report. */
  affinityHeaders?: readonly AffinityHeaderExamination[];
}) {
  const runConfig = opts.bridgeConfig ?? config;
  const { sessionStore } = __testing.initialiseStores(runConfig);
  const conversationId = "conv-1";
  const logs: string[] = [];

  if (opts.resumeSessionId) sessionStore.record(conversationId, opts.resumeSessionId);
  if (opts.compactSummary) {
    if (!opts.resumeSessionId) sessionStore.record(conversationId, "");
    sessionStore.setCompactSummary(conversationId, opts.compactSummary);
  }

  const captured: Captured[] = [];
  __testing.setQuery(fakeQuery(captured, opts.behaviour));
  __testing.setLog((message) => logs.push(message));
  const res = fakeRes({ failEndAfterHeaders: opts.failEndAfterHeaders });

  try {
    await executeWithRetries(
      "hello", "claude-opus-4-6", opts.systemPrompt, conversationId,
      opts.stream ?? false, res, "req-1", runConfig, opts.chatSessionId,
      opts.affinityHeaders,
    );
  } finally {
    __testing.setQuery(undefined);
    __testing.setLog(undefined);
  }

  return { captured, res, sessionStore, conversationId, logs };
}

// ── AC-1: the prompt actually leaves the transport ──────────────────

// Both transports, every time. `handleStreamingResponse` and
// `handleNonStreamingResponse` each build their own options with their own
// `buildQueryOptions(...)` call, so a test that drives only one of them pins
// only one of them -- and streaming is the production default.
for (const stream of [false, true]) {
  const via = stream ? "streaming" : "non-streaming";

  test(`the caller's system prompt reaches the SDK query options (${via})`, async () => {
    // KILLS the mutant that severs the prompt at a buildQueryOptions call
    // site: `buildQueryOptions(model, undefined, ...)`. Nothing observed the
    // value that actually left executeWithRetries before this.
    const { captured } = await run({ systemPrompt: "you are a bookkeeper", behaviour: "success", stream });

    assert.equal(captured.length, 1);
    assert.equal(captured[0].options.systemPrompt, "you are a bookkeeper");
  });

  test(`a RESUMED turn still carries the system prompt into the SDK options (${via})`, async () => {
    const { captured } = await run({
      systemPrompt: "you are a bookkeeper",
      resumeSessionId: "sdk-session-9",
      behaviour: "success",
      stream,
    });

    assert.equal(captured[0].options.resume, "sdk-session-9", "precondition: this is a resumed turn");
    assert.equal(
      captured[0].options.systemPrompt, "you are a bookkeeper",
      "a resumed turn went out with no system prompt -- the persona flips after turn 1 (booqi-app/infra#202)",
    );
  });

  test(`a compaction summary reaches the SDK prompt (${via})`, async () => {
    const { captured } = await run({
      systemPrompt: "P", compactSummary: "SUMMARY-TEXT", behaviour: "success", stream,
    });

    assert.ok(
      String(captured[0].options.systemPrompt).includes("SUMMARY-TEXT"),
      "the summary never reached the model",
    );
  });

  // ── booqi-app/infra#333: append mode delivers the prompt as CONTENT ──
  //
  // On @anthropic-ai/claude-agent-sdk@0.3.263 there is no system-prompt option
  // that is both first-party and honoured: anything that replaces the preset
  // (a plain string, or `{ type: "preset", preset: "claude_code", append }`)
  // makes Anthropic answer `400 Third-party apps now draw from your extra
  // usage, not your plan limits.`, and `appendSystemPrompt` is not an
  // `Options` key, so it is discarded and delivers nothing. So append mode
  // sends NO option and puts the instructions in the first user turn instead.

  test(`append mode on a FRESH session wraps the prompt in instructions (${via})`, async () => {
    // KILLS the mutant that leaves `prompt` at the buildQueryOptions call
    // sites: nothing but the dispatched prompt observes the instructions.
    const { captured } = await run({
      systemPrompt: "BE A BOOKKEEPER",
      behaviour: "success",
      stream,
      bridgeConfig: { ...config, systemPromptMode: "append" },
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0].options.resume, undefined, "precondition: this is a fresh session");

    const sent = String(captured[0].prompt);
    assert.match(sent, /<agent-instructions>/);
    assert.match(sent, /<\/agent-instructions>/);
    assert.ok(sent.includes("BE A BOOKKEEPER"), "the instructions never reached the model");
    assert.ok(sent.endsWith("hello"), "the caller's own turn was lost");

    // And no option of either spelling: the one is a 400, the other a no-op.
    assert.equal("systemPrompt" in captured[0].options, false);
    assert.equal("appendSystemPrompt" in captured[0].options, false);
  });

  test(`append mode on a RESUMED session does not resend the instructions (${via})`, async () => {
    // KILLS the mutant that drops the `!resumeSessionId` guard. `--resume`
    // replays the SDK transcript, which already contains the first turn's
    // instructions block, so resending it would repeat 59k of system prompt on
    // every single turn.
    const { captured } = await run({
      systemPrompt: "BE A BOOKKEEPER",
      resumeSessionId: "sdk-session-9",
      behaviour: "success",
      stream,
      bridgeConfig: { ...config, systemPromptMode: "append" },
    });

    assert.equal(captured[0].options.resume, "sdk-session-9", "precondition: this is a resumed turn");
    assert.equal(captured[0].prompt, "hello", "the instructions were resent on a resumed turn");
    assert.equal("systemPrompt" in captured[0].options, false);
    assert.equal("appendSystemPrompt" in captured[0].options, false);
  });

  test(`replace mode sends the plain string option and an untouched prompt (${via})`, async () => {
    // The other half of the pair: append mode must not have leaked into the
    // default path. The prompt is the caller's, verbatim, and the agent's
    // prompt is the whole system prompt.
    for (const resumeSessionId of [undefined, "sdk-session-9"]) {
      const { captured } = await run({
        systemPrompt: "BE A BOOKKEEPER",
        resumeSessionId,
        behaviour: "success",
        stream,
        bridgeConfig: { ...config, systemPromptMode: "replace" },
      });

      assert.equal(captured[0].options.systemPrompt, "BE A BOOKKEEPER", `resume=${resumeSessionId}`);
      assert.equal(captured[0].prompt, "hello", `resume=${resumeSessionId}`);
      assert.ok(
        !String(captured[0].prompt).includes("agent-instructions"),
        "replace mode wrapped the prompt -- the instructions block belongs to append mode only",
      );
    }
  });
}

// ── AC-2: every turn, resumed or not ────────────────────────────────

test("the first turn and a resumed turn send an identical system prompt", async () => {
  const first = await run({ systemPrompt: "P", behaviour: "success" });
  const resumed = await run({ systemPrompt: "P", resumeSessionId: "sdk-session-9", behaviour: "success" });

  assert.deepEqual(resumed.captured[0].options.systemPrompt, first.captured[0].options.systemPrompt);
});

// ── AC-5: the compaction summary survives a failed request ──────────

test("a compaction summary is restored when the request fails without reaching the client", async () => {
  // KILLS both the inverted guard and `if (false && ...)`, and it is the test
  // that catches the bug the first round shipped: the restore was conditioned
  // on `!res.headersSent`, but the 502 is written inside the try and
  // `writeHead` sets `headersSent` synchronously, so the restore was dead code
  // on exactly the path it existed for.
  const { res, sessionStore, conversationId } = await run({
    systemPrompt: "P", compactSummary: "SUMMARY-TEXT", behaviour: "fail",
  });

  assert.equal(res.statusCode, 502, "precondition: the request failed without reaching the client");
  assert.equal(
    sessionStore.get(conversationId)?.compactSummary, "SUMMARY-TEXT",
    "the rotated-away conversation's summary was consumed and then lost",
  );
});

test("a delivered compaction summary is NOT restored after success", async () => {
  const { sessionStore, conversationId } = await run({
    systemPrompt: "P", compactSummary: "SUMMARY-TEXT", behaviour: "success",
  });

  assert.equal(
    sessionStore.get(conversationId)?.compactSummary, undefined,
    "the summary was replayed into the next turn although this one delivered it",
  );
});

test("a summary is not restored when the turn succeeded but res.end() then failed", async () => {
  // The delivery point that nothing held: the catch block's
  // `if (res.headersSent)` arm. The SDK query succeeded, so the summary DID
  // reach the model; the client then went away during res.end(). Without
  // `summaryDelivered = true` on that arm the finally puts the summary back
  // and the next turn's system prompt carries it a second time.
  const { res, sessionStore, conversationId } = await run({
    systemPrompt: "P", compactSummary: "SUMMARY-TEXT",
    behaviour: "success", failEndAfterHeaders: true,
  });

  assert.equal(res.headersSent, true, "precondition: headers were sent before the failure");
  // `headersSent` alone is also true on the happy path, so it cannot tell the
  // two apart. `writableEnded` stays false only when end() threw, which pins
  // that this test really took the EPIPE path -- without it, neutering the
  // fake's throw silently turns this into a duplicate of the success test.
  assert.equal(res.writableEnded, false, "precondition: res.end() threw, so this is the EPIPE path");
  assert.equal(
    sessionStore.get(conversationId)?.compactSummary, undefined,
    "the summary was restored although the SDK query had already consumed it -- "
      + "it will be duplicated in the next turn's system prompt",
  );
});

test("a newer summary written during the request is not clobbered by the restore", async () => {
  // KILLS the mutant that drops `&& !sessionStore.get(cid)?.compactSummary`
  // from the restore condition. `scheduleCompaction` runs synchronously inside
  // both handlers and `rotateSession` writes a FRESH summary into the store
  // during the very request whose finally then runs, so restoring the stale
  // one unconditionally silently reverts the compaction.
  const { sessionStore } = __testing.initialiseStores(config);
  const conversationId = "conv-clobber";
  sessionStore.record(conversationId, "");
  sessionStore.setCompactSummary(conversationId, "OLD-SUMMARY");

  __testing.setQuery((() => (async function* () {
    // Stand in for scheduleCompaction()/rotateSession() firing mid-request.
    sessionStore.setCompactSummary(conversationId, "NEWER-SUMMARY");
    throw new Error("invalid request: model refused");
  })()) as unknown as QueryFn);

  const res = fakeRes();
  try {
    await executeWithRetries(
      "hello", "claude-opus-4-6", "P", conversationId, false, res, "req-3", config,
    );
  } finally {
    __testing.setQuery(undefined);
  }

  assert.equal(res.statusCode, 502, "precondition: the request failed without reaching the client");
  assert.equal(
    sessionStore.get(conversationId)?.compactSummary, "NEWER-SUMMARY",
    "the restore clobbered a newer summary with the stale one, reverting the compaction",
  );
});

test("a resumed turn also carries the compaction summary", async () => {
  const { captured } = await run({
    systemPrompt: "P", compactSummary: "SUMMARY-TEXT",
    resumeSessionId: "sdk-session-9", behaviour: "success",
  });

  const sent = String(captured[0].options.systemPrompt);
  assert.ok(sent.includes("P"));
  assert.ok(sent.includes("SUMMARY-TEXT"));
});

// The arm above runs in the DEFAULT mode (`"replace"`), so until this test
// existed the append path of the very same assertion was pinned by nothing --
// and it was broken. A pending summary is consumed from the store before the
// first attempt, so a turn that neither wraps it into the instructions block
// nor sets a system-prompt option loses it permanently: success sets
// `summaryDelivered`, which suppresses the `finally` restore. Both transports,
// because each builds its own options. booqi-app/infra#333.
for (const stream of [false, true]) {
  const via = stream ? "streaming" : "non-streaming";

  test(`append mode delivers a pending compaction summary on a RESUMED turn (${via})`, async () => {
    const { captured, sessionStore, conversationId } = await run({
      systemPrompt: "P", compactSummary: "SUMMARY-TEXT",
      resumeSessionId: "sdk-session-9", behaviour: "success", stream,
      bridgeConfig: { ...config, systemPromptMode: "append" },
    });

    assert.equal(captured.length, 1);
    const dispatched = String(captured[0].prompt);

    // The summary reached the model. This is the assertion whose absence let
    // silent data loss through.
    assert.ok(
      dispatched.includes("SUMMARY-TEXT"),
      `the pending compaction summary was not delivered on a resumed turn; dispatched ${JSON.stringify(dispatched)}`,
    );
    // It travels as CONTENT, inside the instructions block -- append mode must
    // still set no system-prompt option of any kind, or the 400 is back.
    assert.ok(dispatched.includes("<agent-instructions>"));
    assert.ok(dispatched.includes("</agent-instructions>"));
    assert.equal("systemPrompt" in captured[0].options, false);
    assert.equal("appendSystemPrompt" in captured[0].options, false);
    // The caller's own turn still survives, last.
    assert.ok(dispatched.endsWith("hello"));
    // It really was the resumed path.
    assert.equal(captured[0].options.resume, "sdk-session-9");
    // Delivered, so correctly not left pending in the store.
    assert.equal(sessionStore.get(conversationId)?.compactSummary, undefined);
  });
}

// ── the mode actually reaches the wire ──────────────────────────────


// ── The session hint on the wire (booqi-app/app#459, AC-C1, AC-C2, AC-C6) ──
//
// `bridge-config.test.ts` asserts the options object `buildQueryOptions`
// returns. These assert what the SDK CALL receives, through the real transport,
// for BOTH transports -- `handleStreamingResponse` and
// `handleNonStreamingResponse` each build their own options with their own
// `buildQueryOptions(...)` call, and streaming is the production default
// (`const stream = body.stream !== false`). A round that drove only one of them
// would leave the other pinned by nothing, which is precisely how the
// system-prompt defect survived three reviewers on this file.

const MCP_URL = "http://127.0.0.1:3004/mcp";

const configWithMcp: BridgeConfig = {
  ...config,
  mcpServers: { booqi: { type: "http", url: MCP_URL } },
};

for (const stream of [false, true]) {
  const via = stream ? "streaming" : "non-streaming";

  test(`the SDK call receives the hinted MCP url (${via})`, async () => {
    const { captured } = await run({
      systemPrompt: "you are a bookkeeper",
      behaviour: "success",
      stream,
      chatSessionId: "chat-42",
      bridgeConfig: configWithMcp,
    });

    assert.equal(captured.length, 1);
    const url: string = captured[0].options.mcpServers.booqi.url;
    assert.equal(url, `${MCP_URL}?session=chat-42`);
    // Read it back the way the cell gateway's relay does.
    assert.equal(new URL(url).searchParams.get("session"), "chat-42");
  });

  test(`a hintless request sends the url unchanged and logs once (${via})`, async () => {
    const { captured, logs } = await run({
      systemPrompt: "you are a bookkeeper",
      behaviour: "success",
      stream,
      bridgeConfig: configWithMcp,
    });

    assert.equal(captured[0].options.mcpServers.booqi.url, MCP_URL);
    assert.equal(new URL(captured[0].options.mcpServers.booqi.url).searchParams.get("session"), null);
    assert.equal(logs.length, 1, `expected one line, got ${logs.length}: ${logs}`);
    assert.match(logs[0], /no chat-session hint written/);
  });

  test(`no log line on the wire carries the identifier (${via})`, async () => {
    const identifier = "chat-cafe1234-secret";
    const { logs } = await run({
      systemPrompt: "you are a bookkeeper",
      behaviour: "success",
      stream,
      chatSessionId: identifier,
      bridgeConfig: configWithMcp,
    });

    assert.equal(logs.length, 1);
    for (const line of logs) {
      assert.equal(line.includes(identifier), false, `log discloses the identifier: ${line}`);
    }
  });
}

// ── Provenance: the bridge never hints with an id it invented itself ──
//
// This is the fail-OPEN form of the whole feature and the reason
// `chatSessionId` is a separate value from `conversationId`. The session store
// needs a key for every request, so `conversationId` is always a string --
// `"default"` for an empty message list, `derived-<hash>` otherwise. Handing
// either to the cell gateway as a tenant routing key would route every
// hintless request at one guessable exchange. `absent` must stay absent.

function reqWith(headers: Record<string, string> = {}): any {
  return { headers };
}

test("a caller-named chat session becomes the hint, by header or by body", () => {
  for (const [label, req, body] of [
    ["x-booqi-chat-session", reqWith({ "x-booqi-chat-session": "chat-7" }), {}],
    ["x-session-id", reqWith({ "x-session-id": "chat-7" }), {}],
    ["x-conversation-id", reqWith({ "x-conversation-id": "chat-7" }), {}],
    ["conversation_id", reqWith(), { conversation_id: "chat-7" }],
    ["metadata.conversation_id", reqWith(), { metadata: { conversation_id: "chat-7" } }],
  ] as Array<[string, any, Record<string, any>]>) {
    const resolved = resolveConversation(req, body);
    assert.equal(resolved.chatSessionId, "chat-7", `not carried by ${label}`);
    assert.equal(resolved.conversationId, "chat-7", `conversation key wrong for ${label}`);
  }
});

// ── OpenClaw's session-affinity headers (booqi-app/infra#327 item 1) ──────
//
// MEASURED on the dev host, 2026-10-04, inside the running reference cell
// `/opt/booqi/cells/demo-boekhouding/` (OpenClaw 2026.7.1-beta.5):
//
//   /app/node_modules/@openclaw/ai/src/providers/openai-completions.ts:620
//     if (sessionId && compat.sendSessionAffinityHeaders) {
//       headers.session_id = sessionId;
//       headers["x-client-request-id"] = sessionId;
//       headers["x-session-affinity"] = sessionId;
//     }
//
// So the host DOES send a session identifier to an OpenAI-compatible provider
// -- under three names none of which this bridge used to read. That corrects
// the claim this file and `resolveConversation` carried since 2026-10-01.
//
// What it does NOT send is the cell's `sessionKey`. The value is OpenClaw's own
// session RECORD id: `agents/boekhouder/sessions/sessions.json` maps the key
// `agent:boekhouder:<chatSessionId>` onto `{ sessionId: "<uuid>" }`, and the
// provider call site reads `ctx.params.session.id`. A uuid is meaningless to
// `apps/cell`'s relay, whose `connectionByChatSession` map is keyed by the
// control plane's chat session id.
//
// Hence the rule these tests pin: an affinity header is honoured ONLY when it
// carries the `agent:<agentId>:<chatSessionId>` key shape, and an opaque value
// is refused. Writing `?session=<uuid>` instead would make the relay log
// `bound: true` while `backendFor` still resolved to nothing -- a tool call
// answered `tenant_unavailable` behind a log line claiming it was bound. The
// fail-closed branch is diagnosable; that one is not.

// ── S4: a bare host-session uuid is now a NAME (infra#327 part (iii)) ──
//
// The refusal the block above describes was correct while `apps/cell`'s relay
// had nothing to resolve a uuid against. booqi-app/app#615 (MERGED, on `app`
// main) registers the host session uuid as an ALIAS for the exchange it
// belongs to, so the value is resolvable and refusing it now LOSES the demo
// path rather than protecting it.
//
// Two exemplars are used throughout, and keeping them distinct is the point:
// the uuid is the value the host really sends and is now ACCEPTED, while an
// opaque non-uuid value is still REFUSED under the unchanged rule name. Every
// arm below that merely needs "something refused" uses the second one, so that
// S1's ABSENT-vs-REFUSED arms keep testing what they were written to test
// instead of silently becoming S4 arms.

/** The literal uuid measured in the reference cell's `sessions.json`. */
const MEASURED_HOST_SESSION_UUID = "b66bdf67-0f4d-46d8-8051-4c9251fdde62";

/**
 * STRUCTURALLY DISTINCT host-session uuids, all of which must be accepted and
 * returned VERBATIM.
 *
 * FINDING F-V1, raised by the independent verification reviewer on this PR and
 * fixed in the same round. The suite previously contained exactly ONE distinct
 * uuid literal, so an implementation that ignored its input and always returned
 * that one constant was indistinguishable from a correct one -- the reviewer
 * demonstrated it as a SURVIVING mutant. Verbatim-ness across distinct values
 * is precisely the property `apps/cell`'s alias table depends on, because
 * `chatSessionByHostSession` is keyed by the exact string `sessions.describe`
 * returned, so a constant or a transform would miss it on every session but
 * one.
 *
 * It also supplies the arm the version and variant nibbles never had. The
 * matcher deliberately does NOT constrain them -- the cell never interprets
 * this value, it only looks it up, so refusing a uuid the host really minted
 * because we disagreed about its version field would be a fail-closed bug with
 * no compensating benefit. The measured exemplar is a well-formed v4, so that
 * deliberate looseness was unarmed until this list existed.
 *
 * The nil uuid is included on purpose: it is admitted, that is deliberate, and
 * it is not a hole. An alias is a lookup and never an authorisation, so a
 * uuid-shaped value no alias knows still serves nothing.
 */
const HOST_SESSION_UUIDS = [
  MEASURED_HOST_SESSION_UUID,                 // v4, variant 8 -- the measured one
  "00000000-0000-0000-0000-000000000000",     // the nil uuid
  "ffffffff-ffff-ffff-ffff-ffffffffffff",     // every nibble f
  "0c4fbf75-1234-1abc-0def-0123456789ab",     // version nibble 1, variant nibble 0
  "9a8b7c6d-5e4f-7a3b-c2d1-e0f918273645",     // version nibble 7, variant nibble c
  "deadbeef-0000-9999-ffff-012345678900",     // mixed, trailing zeroes
] as const;

/**
 * Opaque, present, and still refused after S4.
 *
 * Deliberately a value that `chatSessionIdSchema` would ADMIT
 * (`/^[A-Za-z0-9_-]+$/`) -- see the narrowness arm in
 * `test/bridge-config.test.ts`. If the uuid matcher is ever widened to that
 * schema, this constant is accepted and the arms using it go red.
 */
const OPAQUE_NOT_A_UUID = "not-a-uuid-just-words";

test("an affinity header carrying the cell's session key yields the chat session", () => {
  for (const header of ["session_id", "x-client-request-id", "x-session-affinity"]) {
    const resolved = resolveConversation(reqWith({ [header]: "agent:boekhouder:chat-7" }), {});
    assert.equal(resolved.chatSessionId, "chat-7", `not unwrapped from ${header}`);
    assert.equal(resolved.conversationId, "chat-7", `conversation key wrong for ${header}`);
  }
});

test("AC-4: a host-session uuid on an affinity header is ACCEPTED and written", () => {
  // THE INVERSION. This arm previously asserted the exact opposite, and was
  // left in place by its author so that landing part (iii) would be DETECTED
  // rather than announced. It is inverted here, not deleted -- the negative
  // case it used to carry now lives in the arm directly below, which keeps a
  // non-uuid opaque value refused.
  //
  // Kill: revert the relaxation in `examineAgentSessionKey` -> red.
  //
  // Looped over EVERY header name and EVERY member of `HOST_SESSION_UUIDS`
  // rather than over the single measured exemplar (finding F-V1): a constant
  // return is only detectable against a population, and the version/variant
  // nibbles are only armed by one.
  for (const header of SESSION_AFFINITY_HEADERS) {
    for (const uuid of HOST_SESSION_UUIDS) {
      const resolved = resolveConversation(reqWith({ [header]: uuid }), {});
      assert.equal(
        resolved.chatSessionId,
        uuid,
        `uuid not accepted verbatim from ${header}: ${JSON.stringify(uuid)}`,
      );
      // Taken VERBATIM. The cell's alias table is keyed by the exact string
      // `sessions.describe` returned, so any transform here would miss it.
      assert.equal(resolved.conversationId, uuid);
      const entry = resolved.affinityHeaders.find((e) => e.header === header)!;
      assert.equal(entry.verdict.kind, "accepted", `${header} not reported accepted`);
    }
  }
  // The population is genuinely a population, so the loop above cannot be
  // satisfied by a constant. Asserted rather than assumed: a careless edit that
  // collapsed the list would otherwise silently restore the F-V1 blind spot.
  assert.equal(new Set(HOST_SESSION_UUIDS).size, HOST_SESSION_UUIDS.length);
  assert.ok(HOST_SESSION_UUIDS.length >= 3, "a constant return needs >=2 distinct values to detect");
});

test("AC-4: an opaque value that is NOT uuid-shaped is still refused, not written", () => {
  // The negative half of the inversion above, and the arm that makes S4 a
  // relaxation rather than the removal of the guard.
  //
  // Kill: widen the uuid matcher to `[A-Za-z0-9_-]+` (i.e. to
  // `chatSessionIdSchema`) -> red. That mutant is the one this AC exists for:
  // a uuid IS a valid chat session id by that schema, so "accept what the
  // schema admits" accepts arbitrary caller junk as a routing key.
  for (const header of SESSION_AFFINITY_HEADERS) {
    const resolved = resolveConversation(reqWith({ [header]: OPAQUE_NOT_A_UUID }), {});
    assert.equal(resolved.chatSessionId, undefined, `junk accepted from ${header}`);
    assert.equal(resolved.conversationId, "default");
    const entry = resolved.affinityHeaders.find((e) => e.header === header)!;
    assert.equal(entry.verdict.kind, "refused", `${header} must stay refused`);
    assert.equal(
      entry.verdict.kind === "refused" ? entry.verdict.rule : undefined,
      "not-an-agent-session-key",
      "the rule name must not change: S1's report would lose a world",
    );
  }
});

test("AC-4: an accepted agent session key still wins over a uuid on a later header", () => {
  // The routing rule is unchanged -- "first that unwraps wins" -- and the uuid
  // becoming acceptable must not reorder it. Kill: make the uuid branch
  // short-circuit the loop in `examineAffinityChatSession`.
  const resolved = resolveConversation(
    reqWith({
      "session_id": "agent:boekhouder:chat-keyed",
      "x-session-affinity": MEASURED_HOST_SESSION_UUID,
    }),
    {},
  );
  assert.equal(resolved.chatSessionId, "chat-keyed");
});

test("a caller-named chat session wins over an affinity header", () => {
  const resolved = resolveConversation(
    reqWith({
      "x-booqi-chat-session": "chat-named",
      "session_id": "agent:boekhouder:chat-affinity",
    }),
    {},
  );
  assert.equal(resolved.chatSessionId, "chat-named");
});

test("a session key with no chat session left in it is absent, not empty", () => {
  for (const value of ["agent:boekhouder:", "agent:boekhouder:   ", "agent:boekhouder", "agent:", "boekhouder:chat-7"]) {
    const resolved = resolveConversation(reqWith({ session_id: value }), {});
    assert.equal(resolved.chatSessionId, undefined, `accepted: ${JSON.stringify(value)}`);
  }
});

test("a blank earlier caller header does not hand the request to an affinity header", () => {
  // Review round 1, MAJOR. `||` short-circuits on the first TRUTHY value, but
  // `normaliseChatSessionId` then rejects whitespace -- so a blank
  // `x-booqi-chat-session` used to collapse the whole caller chain to
  // `undefined` and let the affinity header decide, SKIPPING a valid
  // `x-session-id`. Before this file read affinity headers at all that only
  // lost the hint, which is fail-closed; now it would route the request at a
  // DIFFERENT chat session, which is not.
  const resolved = resolveConversation(
    reqWith({
      "x-booqi-chat-session": " ",
      "x-session-id": "chat-caller-named",
      "session_id": "agent:boekhouder:chat-affinity",
    }),
    {},
  );
  assert.equal(resolved.chatSessionId, "chat-caller-named");
  assert.equal(resolved.conversationId, "chat-caller-named");
});

test("a non-string truthy caller value does not shadow a later valid one", () => {
  // Same root cause, body edition: `conversation_id: 12345` is truthy, so the
  // `||` chain stopped there and `metadata.conversation_id` was never read.
  const resolved = resolveConversation(reqWith(), {
    conversation_id: 12345,
    metadata: { conversation_id: "chat-meta" },
  });
  assert.equal(resolved.chatSessionId, "chat-meta");
});

test("every caller channel is tried in turn, not just the first truthy one", () => {
  // The precedence order itself, pinned channel by channel: each one wins over
  // the ones after it, and a blank value in any earlier channel is skipped
  // rather than being allowed to end the search.
  const channels: Array<[string, Record<string, string>, Record<string, any>]> = [
    ["x-booqi-chat-session", { "x-booqi-chat-session": "chat-win" }, {}],
    ["x-session-id", { "x-booqi-chat-session": "  ", "x-session-id": "chat-win" }, {}],
    [
      "x-conversation-id",
      { "x-booqi-chat-session": "  ", "x-session-id": " ", "x-conversation-id": "chat-win" },
      {},
    ],
    ["conversation_id", { "x-session-id": " " }, { conversation_id: "chat-win" }],
    ["metadata.conversation_id", { "x-session-id": " " }, { metadata: { conversation_id: "chat-win" } }],
  ];
  for (const [label, headers, body] of channels) {
    const resolved = resolveConversation(reqWith(headers), body);
    assert.equal(resolved.chatSessionId, "chat-win", `channel not reached: ${label}`);
  }
});

test("a duplicated affinity header is refused rather than fabricating an id", () => {
  // Review round 1, P2 raised by two reviewers independently. Node joins
  // repeated headers of these names with ", " into ONE string, so two copies
  // arrive as `agent:b:chat-A, agent:b:chat-B` and the greedy tail would hand
  // the relay `chat-A, agent:b:chat-B` -- an id belonging to nobody, written
  // into `?session=`, which is the exact `bound: true` + `tenant_unavailable`
  // false green the key-shape guard exists to prevent.
  //
  // Not reachable from the measured host (it assigns the three headers from an
  // object literal), but a proxy or retry layer that appends a second copy is
  // all it takes.
  const resolved = resolveConversation(
    reqWith({ "x-session-affinity": "agent:boekhouder:chat-A, agent:boekhouder:chat-B" }),
    {},
  );
  assert.equal(resolved.chatSessionId, undefined);
  assert.equal(resolved.conversationId, "default");
});

test("a nested session key is refused, not unwrapped one level", () => {
  const resolved = resolveConversation(
    reqWith({ session_id: "agent:boekhouder:agent:other:chat-9" }),
    {},
  );
  assert.equal(resolved.chatSessionId, undefined);
});

test("a session key on a CALLER channel is taken verbatim, not unwrapped", () => {
  // Pinned on purpose rather than changed. The unwrap is applied ONLY to the
  // affinity headers, because those are known to carry OpenClaw's identity
  // while a caller channel carries whatever the caller chose -- and the cell
  // does not sanitise the chat session id, so a value that merely LOOKS like a
  // session key could be a real chat session id.
  //
  // The consequence is deliberate and is the thing this test exists to make
  // visible: if infra#327 option (A) ever lands by having the host send its
  // session KEY on one of these names, the bridge would write
  // `?session=agent:boekhouder:chat-7` and regress to the false green. Whoever
  // implements (A) must make that choice explicitly, and this test will fail
  // and force them to.
  const resolved = resolveConversation(
    reqWith({ "x-booqi-chat-session": "agent:boekhouder:chat-7" }),
    {},
  );
  assert.equal(resolved.chatSessionId, "agent:boekhouder:chat-7");
});

test("a tail that is not a conformant chat session id is refused", () => {
  // Review round 2 REPLACED a test that asserted the opposite of this one. It
  // said "a chat session id containing colons survives the unwrap whole", on
  // the stated ground that the cell does not sanitise the id. That ground was
  // wrong: `apps/cell/src/openclaw.ts` indeed does not, but the control plane
  // does, upstream of everything that reaches the binding map --
  // `chatSessionIdSchema` (`packages/shared/src/chat.ts`,
  // `/^[A-Za-z0-9_-]+$/`, 1..200) is applied to `params.sessionId` on BOTH
  // `chat.send` and `chat.history` (`apps/cell/src/protocol.ts`). So `a:b:c` is
  // not a conversation worth preserving; it is unbindable by construction, and
  // forwarding it would buy a `bound: true` over a `tenant_unavailable`.
  const refused = [
    "agent:boekhouder:a:b:c",
    "agent:boekhouder:chat-A, agent:boekhouder:chat-B", // Node's duplicate-header join
    "agent:boekhouder:chat-A, chat-B",
    "agent:boekhouder:AGENT:other:chat-9", // nesting in another case
    "agent:boekhouder:chat 7",
    "agent:boekhouder:a/b",
    "agent:boekhouder:a.b",
    `agent:boekhouder:${"a".repeat(201)}`,
  ];
  for (const value of refused) {
    const resolved = resolveConversation(reqWith({ session_id: value }), {});
    assert.equal(resolved.chatSessionId, undefined, `accepted: ${JSON.stringify(value)}`);
    assert.equal(resolved.conversationId, "default");
  }
});

test("a session key with anything before `agent:` is refused", () => {
  // Review round 2, surviving mutant S1. Dropping the `^` anchor from
  // AGENT_SESSION_KEY left the suite green at 125/125 while really changing
  // behaviour: `sess-of-agent:b:chat-9` would unwrap to `chat-9`. That is the
  // fabrication boundary this guard exists to hold -- a value that merely
  // CONTAINS a session key is not one -- so it is pinned here rather than left
  // to the next reader to rediscover.
  for (const value of [
    "sess-of-agent:boekhouder:chat-9",
    "xxagent:boekhouder:chat-9",
    "x agent:boekhouder:chat-9",
    "1agent:boekhouder:chat-9",
  ]) {
    // NOTE: a prefix of pure WHITESPACE is deliberately absent from this list.
    // `" agent:b:chat-9"` is trimmed by `normaliseChatSessionId` before the
    // pattern is applied and then legitimately IS a session key -- Node strips
    // surrounding header whitespace too. Asserting a refusal there would pin a
    // bug, not a guard; I wrote that case first and the suite caught it.
    const resolved = resolveConversation(reqWith({ session_id: value }), {});
    assert.equal(resolved.chatSessionId, undefined, `accepted: ${JSON.stringify(value)}`);
  }
});

test("whitespace inside the unwrapped tail is trimmed, not routed on", () => {
  // Review round 2, surviving mutant S2. The existing "no chat session left in
  // it" test only exercises TRAILING whitespace, which the outer
  // `normaliseChatSessionId` already strips -- so dropping the INNER trim of
  // the captured tail stayed green while yielding " chat-7" as a routing key.
  for (const value of ["agent:boekhouder: chat-7", "agent:boekhouder:\tchat-7", "agent:boekhouder:chat-7 "]) {
    const resolved = resolveConversation(reqWith({ session_id: value }), {});
    assert.equal(resolved.chatSessionId, "chat-7", `not trimmed: ${JSON.stringify(value)}`);
  }
});

test("an earlier caller channel wins over a later one that also names a session", () => {
  // Review round 2, surviving mutant S3. The precedence test above only ever
  // makes the EARLIER channels blank, so it pins "a later channel is
  // reachable" and not "the earlier one wins" -- swapping two channels stayed
  // green. `x-booqi-chat-session` is the relay's own canonical header and
  // `x-session-id` is generic, so a silent reorder would be a misroute.
  const ladder: Array<[string, Record<string, string>, Record<string, any>]> = [
    [
      "x-booqi-chat-session over x-session-id",
      { "x-booqi-chat-session": "chat-win", "x-session-id": "chat-lose" },
      {},
    ],
    [
      "x-session-id over x-conversation-id",
      { "x-session-id": "chat-win", "x-conversation-id": "chat-lose" },
      {},
    ],
    [
      "x-conversation-id over conversation_id",
      { "x-conversation-id": "chat-win" },
      { conversation_id: "chat-lose" },
    ],
    [
      "conversation_id over metadata.conversation_id",
      {},
      { conversation_id: "chat-win", metadata: { conversation_id: "chat-lose" } },
    ],
    [
      "every caller channel over every affinity header",
      {
        "metadata-placeholder": "x",
        session_id: "agent:boekhouder:chat-lose",
        "x-client-request-id": "agent:boekhouder:chat-lose",
        "x-session-affinity": "agent:boekhouder:chat-lose",
      },
      { metadata: { conversation_id: "chat-win" } },
    ],
  ];
  for (const [label, headers, body] of ladder) {
    const resolved = resolveConversation(reqWith(headers), body);
    assert.equal(resolved.chatSessionId, "chat-win", `precedence wrong: ${label}`);
  }
});

test("a conformant chat session id at the edges of the schema is accepted", () => {
  // The other half of the guard: it must not refuse what the control plane
  // would issue. Absent this, "refuse everything" would pass the test above.
  for (const id of ["a", "0", "chat-7", "abc_DEF-123", "default", "a".repeat(200)]) {
    const resolved = resolveConversation(
      reqWith({ session_id: `agent:boekhouder:${id}` }),
      {},
    );
    assert.equal(resolved.chatSessionId, id, `refused: ${JSON.stringify(id)}`);
  }
});

test("a derived conversation id is NOT offered as a chat session", () => {
  // Non-empty messages: `derived-<hash>`.
  const derived = resolveConversation(reqWith(), {
    messages: [{ role: "user", content: "hello" }],
  });
  assert.equal(derived.chatSessionId, undefined);
  assert.match(derived.conversationId, /^derived-[0-9a-f]{16}$/);

  // Empty messages: the literal "default", which is exactly the value that
  // must never leave this process as a routing key.
  const fallback = resolveConversation(reqWith(), {});
  assert.equal(fallback.chatSessionId, undefined);
  assert.equal(fallback.conversationId, "default");
  assert.notEqual(fallback.chatSessionId, "default");
});

test("an empty or blank caller value is absent, not a chat session", () => {
  for (const value of ["", "   "]) {
    const resolved = resolveConversation(reqWith({ "x-booqi-chat-session": value }), {});
    assert.equal(resolved.chatSessionId, undefined, `blank accepted: ${JSON.stringify(value)}`);
    assert.equal(resolved.conversationId, "default");
  }
});

test("a derived id reaches the SDK as no hint at all, end to end", async () => {
  // The two halves joined: what `resolveConversation` refuses is what the SDK
  // then does not receive. Without this, the refusal above and the writer in
  // bridge-config could each be right while the wiring between them was not.
  const derived = resolveConversation(reqWith(), { messages: [{ role: "user", content: "hi" }] });
  const { captured, logs } = await run({
    systemPrompt: "you are a bookkeeper",
    behaviour: "success",
    stream: true,
    chatSessionId: derived.chatSessionId,
    bridgeConfig: configWithMcp,
  });

  const url: string = captured[0].options.mcpServers.booqi.url;
  assert.equal(url, MCP_URL);
  assert.equal(url.includes("session="), false);
  assert.equal(url.includes(derived.conversationId), false);
  assert.equal(logs.length, 1);
});

/**
 * A fake `query()` whose first call fails with a stale-session error and whose
 * later calls succeed, so the retry loop of `executeWithRetries` is really
 * entered. Records one entry per call, like `fakeQuery`.
 */
function fakeQueryFailingOnce(captured: Captured[]): QueryFn {
  let calls = 0;
  return (({ prompt, options }: any) => {
    captured.push({ options, prompt });
    calls += 1;
    const failThis = calls === 1;
    return (async function* () {
      if (failThis) throw new Error("no conversation found for session");
      yield {
        type: "result", subtype: "success", result: "ok", session_id: "sdk-session-2",
      } as any;
    })();
  }) as unknown as QueryFn;
}

test("AC-C2: a retried request logs the missing hint ONCE, not once per attempt", async () => {
  // `once` has to mean once per REQUEST. Each retry builds its own options
  // with its own `buildQueryOptions(...)` call, so the naive wiring emits one
  // line per SDK attempt -- and a count that moves with the retry policy
  // cannot be used to tell "the hint is missing" from "the hint is missing a
  // lot". The logged fact is a property of the request, not of the attempt.
  const retrying: BridgeConfig = { ...configWithMcp, maxRetries: 2 };
  const { sessionStore } = __testing.initialiseStores(retrying);
  sessionStore.record("conv-1", "stale-sdk-session");

  const captured: Captured[] = [];
  const logs: string[] = [];
  __testing.setQuery(fakeQueryFailingOnce(captured));
  __testing.setLog((message) => logs.push(message));
  const res = fakeRes();

  try {
    await executeWithRetries(
      // The NON-streaming transport. Until booqi-app/app#318 the streaming
      // one wrote its 200 header before it iterated the query, so only this
      // transport could reach the retry. The streaming header is deferred now
      // and retries too (pinned by "R1 control" below); this arm keeps the
      // transport it was written against.
      "hello", "claude-opus-4-6", "you are a bookkeeper", "conv-1",
      false, res, "req-1", retrying, undefined,
    );
  } finally {
    __testing.setQuery(undefined);
    __testing.setLog(undefined);
  }

  // The retry really happened -- otherwise this test proves nothing.
  assert.ok(captured.length >= 2, `expected a retry, saw ${captured.length} SDK call(s)`);
  for (const call of captured) {
    assert.equal(call.options.mcpServers.booqi.url, MCP_URL);
  }
  assert.equal(logs.length, 1, `expected one line across ${captured.length} attempts, got ${logs.length}: ${logs}`);
});

// ── The ruling's load-bearing invariant: one URL per SDK session ──────
//
// The reader binds the hint ONCE, when the MCP session is created
// (`apps/cell/src/mcp-relay.ts`, inside `createSession`), so the hint only
// takes effect on the request that opens that session. The owner's ruling --
// one chat session is one agent session -- therefore rests on the hint being
// constant for the life of an SDK session. Today that holds because
// `resolveConversation` makes the two identifiers coincide when a caller names
// one (`conversationId: named ?? derived`, `chatSessionId: named`), so two
// requests sharing a session-store key necessarily carry the same hint.
//
// Nothing pinned that coupling. A refactor that keyed the store differently --
// a tenant prefix, say -- would let two requests share one RESUMED SDK session
// while carrying two different hints, and no test would have reddened.

test("two requests on one conversation key send one and the same hinted URL", () => {
  const first = resolveConversation(reqWith({ "x-booqi-chat-session": "chat-7" }), {
    messages: [{ role: "user", content: "hello" }],
  });
  const second = resolveConversation(reqWith({ "x-booqi-chat-session": "chat-7" }), {
    messages: [{ role: "user", content: "a completely different second turn" }],
  });

  // Same store key, so the SDK session is resumed rather than restarted...
  assert.equal(first.conversationId, second.conversationId);
  // ...and the hint the store key implies is the hint that gets written.
  assert.equal(first.chatSessionId, second.chatSessionId);
  assert.equal(first.chatSessionId, first.conversationId);

  const urlFor = (hint: string | undefined) => {
    const opts = buildQueryOptions(
      "claude-opus-4-6", undefined, undefined, "sdk-1", configWithMcp, new AbortController(),
      { chatSessionId: hint },
    );
    return opts.mcpServers.booqi.url as string;
  };

  assert.equal(urlFor(first.chatSessionId), urlFor(second.chatSessionId));
  assert.equal(urlFor(first.chatSessionId), `${MCP_URL}?session=chat-7`);
});

// ── The hint must not be mistaken for a stale SDK session ─────────────

test("an SDK error quoting the hinted URL does not discard the conversation", async () => {
  // The stale-session retry arm matches /no conversation found|session/i and,
  // when it fires, drops `resumeSessionId`, mints a new SDK session id and
  // OVERWRITES the store -- i.e. it throws the user's conversation away. This
  // PR is what puts the substring `session=` into the URL the bridge hands the
  // SDK, and an MCP transport error routinely quotes the URL it could not
  // reach. Without the guard the bridge would read its OWN hint as evidence
  // that the session had expired.
  const retrying: BridgeConfig = { ...configWithMcp, maxRetries: 0 };
  const { sessionStore } = __testing.initialiseStores(retrying);
  sessionStore.record("conv-1", "live-sdk-session");

  const captured: Captured[] = [];
  __testing.setQuery((({ prompt, options }: any) => {
    captured.push({ options, prompt });
    return (async function* () {
      // The shape an MCP transport failure takes: the URL, verbatim, hint and all.
      throw new Error(`MCP server "booqi" failed to connect: GET ${MCP_URL}?session=chat-7 ECONNREFUSED`);
    })();
  }) as unknown as QueryFn);
  __testing.setLog(() => {});
  const res = fakeRes();

  try {
    await executeWithRetries(
      "hello", "claude-opus-4-6", "you are a bookkeeper", "conv-1",
      false, res, "req-1", retrying, "chat-7",
    );
  } finally {
    __testing.setQuery(undefined);
    __testing.setLog(undefined);
  }

  // The conversation survived: the store still points at the live SDK session.
  assert.equal(
    sessionStore.get("conv-1")?.claudeSessionId, "live-sdk-session",
    "the bridge read its own session hint as a stale SDK session and discarded the conversation",
  );
  // And a genuine stale-session text is still recognised -- the fix removes
  // the collision, it does not narrow the rule.
  assert.equal(captured.length, 1);
});

test("a genuine stale-session error is still recognised", async () => {
  const retrying: BridgeConfig = { ...configWithMcp, maxRetries: 1 };
  const { sessionStore } = __testing.initialiseStores(retrying);
  sessionStore.record("conv-1", "stale-sdk-session");

  const captured: Captured[] = [];
  __testing.setQuery(fakeQueryFailingOnce(captured));
  __testing.setLog(() => {});
  const res = fakeRes();

  try {
    await executeWithRetries(
      "hello", "claude-opus-4-6", "you are a bookkeeper", "conv-1",
      false, res, "req-1", retrying, "chat-7",
    );
  } finally {
    __testing.setQuery(undefined);
    __testing.setLog(undefined);
  }

  // "no conversation found for session" still triggers the fresh-session retry.
  assert.ok(captured.length >= 2, `expected the stale-session retry, saw ${captured.length} call(s)`);
  assert.notEqual(sessionStore.get("conv-1")?.claudeSessionId, "stale-sdk-session");
});

// ── S1 / AC-1: the hintless line tells ABSENT from REFUSED ──────────
//
// booqi-app/infra#327, slice S1. Until this slice, FIFTEEN distinct worlds --
// three header names x five refusal rules -- collapsed into the one string
// `no usable chat-session identifier was available for this request`. A header
// the host never sent and a header the host sent and we rejected read
// identically, and they have OPPOSITE remedies: make the host send one (route
// A, `compat.sendSessionAffinityHeaders`) versus relax the rule. The entire
// chain-head reading of infra#327 rests on this one line.
//
// Each test below names the mutation it kills in its own title.

test("AC-1 arm: every affinity header name is examined INDIVIDUALLY, none folded away", () => {
  // Kill: report one aggregate instead of one entry per name.
  const resolved = resolveConversation(reqWith({}), {});
  assert.equal(
    resolved.affinityHeaders.length,
    SESSION_AFFINITY_HEADERS.length,
    "the report must have one entry per affinity header name",
  );
  // Read from the exported constant, never retyped: adding a fourth header
  // name cannot silently narrow the report.
  assert.deepEqual(
    resolved.affinityHeaders.map((e) => e.header),
    [...SESSION_AFFINITY_HEADERS],
  );
});

test("AC-1 arm: a header that was never sent is ABSENT, per name", () => {
  // Kill: treat a missing header as `not-a-string` (it IS `undefined`, so the
  // classifier alone cannot tell them apart -- only the reader of the bag can).
  const resolved = resolveConversation(reqWith({}), {});
  for (const entry of resolved.affinityHeaders) {
    assert.equal(entry.verdict.kind, "absent", `${entry.header} should be ABSENT`);
  }
});

test("AC-1 arm: a header that WAS sent and rejected is present-but-refused, with the rule named", () => {
  // Kill: drop the rule from the verdict, or report `absent` for a refusal.
  // An opaque non-uuid value. This arm is about ABSENT-vs-REFUSED, not about
  // which values are refused; it used the measured uuid until S4 made that
  // value ACCEPTED, so it now uses a value that is still refused under the
  // same rule. The intent of the arm is unchanged.
  const uuid = OPAQUE_NOT_A_UUID;
  for (const header of SESSION_AFFINITY_HEADERS) {
    const resolved = resolveConversation(reqWith({ [header]: uuid }), {});
    const entry = resolved.affinityHeaders.find((e) => e.header === header)!;
    assert.equal(entry.verdict.kind, "refused", `${header} must be present-but-refused`);
    assert.equal(
      entry.verdict.kind === "refused" ? entry.verdict.rule : undefined,
      "not-an-agent-session-key",
    );
    // and the other two, which were genuinely not sent, must NOT say the same
    for (const other of resolved.affinityHeaders.filter((e) => e.header !== header)) {
      assert.equal(other.verdict.kind, "absent", `${other.header} must stay ABSENT`);
    }
  }
});

test("AC-1 arm: an accepted header is reported as accepted and still wins the routing", () => {
  // Kill: examining all three names must not change "first that unwraps wins".
  const resolved = resolveConversation(
    reqWith({
      "session_id": "not-a-key-at-all",
      "x-client-request-id": "agent:boekhouder:chat-first",
      "x-session-affinity": "agent:boekhouder:chat-second",
    }),
    {},
  );
  assert.equal(resolved.chatSessionId, "chat-first", "first ACCEPTED header must win");
  assert.deepEqual(
    resolved.affinityHeaders.map((e) => `${e.header}:${e.verdict.kind}`),
    [
      "session_id:refused",
      "x-client-request-id:accepted",
      "x-session-affinity:accepted",
    ],
    "every name is examined, including the ones after the winner",
  );
});

test("AC-1 arm: the affinity headers are examined even when another channel names the session", () => {
  // Kill: compute the examination inside the `??` chain, which short-circuits
  // -- "not looked at" would then be reported as if it were a finding.
  const resolved = resolveConversation(
    reqWith({ "x-booqi-chat-session": "chat-named", "session_id": "garbage" }),
    {},
  );
  assert.equal(resolved.chatSessionId, "chat-named");
  assert.equal(resolved.affinityHeaders.length, SESSION_AFFINITY_HEADERS.length);
  assert.equal(resolved.affinityHeaders[0].verdict.kind, "refused");
});

for (const stream of [false, true]) {
  const via = stream ? "streaming" : "non-streaming";

  test(`AC-1 arm: ABSENT and present-but-refused produce DIFFERENT log lines (${via})`, async () => {
    // THE arm that matters. An implementation that merely adds nouns to the
    // message survives every other arm here and dies on this one, because
    // before S1 these two runs produced the byte-identical string.
    // Still-refused exemplar: see `OPAQUE_NOT_A_UUID`. Was the measured uuid
    // before S4 made that accepted; the two worlds this arm separates are
    // ABSENT and REFUSED, which is untouched by S4.
    const uuid = OPAQUE_NOT_A_UUID;
    const absentRun = await run({
      systemPrompt: undefined, behaviour: "success", stream,
      bridgeConfig: configWithMcp,
      affinityHeaders: resolveConversation(reqWith({}), {}).affinityHeaders,
    });
    const refusedRun = await run({
      systemPrompt: undefined, behaviour: "success", stream,
      bridgeConfig: configWithMcp,
      affinityHeaders: resolveConversation(
        reqWith(Object.fromEntries(SESSION_AFFINITY_HEADERS.map((h) => [h, uuid]))),
        {},
      ).affinityHeaders,
    });

    assert.equal(absentRun.logs.length, 1, `one line, got: ${absentRun.logs}`);
    assert.equal(refusedRun.logs.length, 1, `one line, got: ${refusedRun.logs}`);
    assert.notEqual(
      absentRun.logs[0],
      refusedRun.logs[0],
      "absent and refused still collapse into one indistinguishable line",
    );
    assert.match(absentRun.logs[0], /3 ABSENT/);
    assert.match(refusedRun.logs[0], /3 present-but-refused/);
    assert.match(refusedRun.logs[0], /not-an-agent-session-key/);
  });

  test(`AC-1 arm: no identifier value reaches the log line (${via})`, async () => {
    // Kill: render the refused value, or any part of it, into the message.
    // The needle must be the value actually SENT, or the assertion is
    // tautological: a string that never enters the system can never leave it.
    // (Review finding, b1006-1 loop F.)
    const planted = "agent:boekhouder:chat SECRET cafe1234";
    const { logs } = await run({
      systemPrompt: undefined, behaviour: "success", stream,
      bridgeConfig: configWithMcp,
      // Refused on the tail rule, so the classifier HELD the value and still
      // must not print it.
      affinityHeaders: resolveConversation(
        reqWith({ "session_id": planted }), {},
      ).affinityHeaders,
    });
    assert.equal(logs.length, 1);
    for (const needle of ["SECRET", "cafe1234", planted]) {
      assert.equal(
        logs[0].includes(needle),
        false,
        `log discloses the identifier (${needle}): ${logs[0]}`,
      );
    }
    assert.match(logs[0], /tail-not-a-chat-session-id/);
  });

  test(`AC-1 arm: the line reports COUNTS of what it examined, not a bare verdict (${via})`, async () => {
    // Kill: replace the counts with "ok" / "none". The counts must cover every
    // name examined, so a partial report is arithmetically detectable.
    const { logs } = await run({
      systemPrompt: undefined, behaviour: "success", stream,
      bridgeConfig: configWithMcp,
      affinityHeaders: resolveConversation(
        reqWith({ "session_id": OPAQUE_NOT_A_UUID }), {},
      ).affinityHeaders,
    });
    assert.equal(logs.length, 1);
    const m = /examined (\d+) session-affinity header names?: (\d+) accepted, (\d+) present-but-refused, (\d+) ABSENT/
      .exec(logs[0]);
    assert.ok(m, `the line does not report what it examined: ${logs[0]}`);
    const [total, accepted, refused, absent] = m.slice(1).map(Number);
    assert.equal(total, SESSION_AFFINITY_HEADERS.length);
    assert.equal(accepted + refused + absent, total, "the counts must account for every name");
    assert.deepEqual([accepted, refused, absent], [0, 1, 2]);
  });
}

// ── S1: the PRODUCTION JOIN, end to end through handleCompletions ───
//
// `handleCompletions` is the ONLY place in production where the report
// produced by `resolveConversation` reaches `executeWithRetries` and so the
// log line. Every arm above hands `executeWithRetries` a hand-computed
// report, which proves the resolver and the renderer but NOT the wire between
// them: deleting the `affinityHeaders,` argument in `handleCompletions` left
// all of them green while the deployed line reverted to the pre-S1 string.
// That is a surviving mutant on the entire purpose of the slice, and the only
// other thing that would have caught it is the deploy-and-read step this
// slice exists to serve. (Review finding, b1006-1 loop F.)

/** A fake IncomingMessage carrying a JSON body, async-iterable like the real one. */
function fakeReq(headers: Record<string, string>, body: unknown): any {
  const payload = Buffer.from(JSON.stringify(body));
  return {
    headers,
    async *[Symbol.asyncIterator]() { yield payload; },
  };
}

async function driveCompletions(headers: Record<string, string>) {
  const runConfig = configWithMcp;
  __testing.initialiseStores(runConfig);
  const logs: string[] = [];
  const captured: Captured[] = [];
  __testing.setQuery(fakeQuery(captured, "success"));
  __testing.setLog((message) => logs.push(message));
  const res = fakeRes({});
  try {
    await __testing.handleCompletions(
      fakeReq(headers, { model: "claude-runner/claude-opus-4-6", stream: false,
                         messages: [{ role: "user", content: "hello" }] }),
      res as any,
      runConfig,
    );
  } finally {
    __testing.setQuery(undefined);
    __testing.setLog(undefined);
  }
  return { logs, captured };
}

test("S1 JOIN: a real request with NO affinity header logs ABSENT, per header name", async () => {
  // Kill: delete the `affinityHeaders` argument in `handleCompletions`.
  const { logs } = await driveCompletions({});
  assert.equal(logs.length, 1, `expected one line, got: ${logs}`);
  assert.match(logs[0], /no usable chat-session identifier was available/);
  assert.match(logs[0], /examined 3 session-affinity header names: 0 accepted, 0 present-but-refused, 3 ABSENT/);
  for (const name of SESSION_AFFINITY_HEADERS) {
    assert.ok(logs[0].includes(`${JSON.stringify(name)}=ABSENT`), `${name} not reported: ${logs[0]}`);
  }
  // And the degradation marker must NOT appear: the report WAS threaded.
  assert.equal(/UNAVAILABLE/.test(logs[0]), false, `the report did not reach the log line: ${logs[0]}`);
});

test("S1 JOIN: a real request carrying an opaque non-uuid logs present-but-refused, with the rule", async () => {
  // Kill: the same deletion, and also any collapse of ABSENT into refused.
  // Re-pointed by S4 from the measured uuid, which is now accepted; the
  // present-but-refused world this arm pins still exists and is reached by any
  // opaque value that is not uuid-shaped.
  const uuid = OPAQUE_NOT_A_UUID;
  const { logs } = await driveCompletions({ "session_id": uuid });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /examined 3 session-affinity header names: 0 accepted, 1 present-but-refused, 2 ABSENT/);
  assert.match(logs[0], /"session_id"=present-but-refused\(not-an-agent-session-key\)/);
  assert.match(logs[0], /"x-client-request-id"=ABSENT/);
  assert.equal(logs[0].includes(uuid), false, `the uuid reached the log line: ${logs[0]}`);
});

test("S1 JOIN: the two worlds produce DIFFERENT lines through the real entry point", async () => {
  // The decisive arm, now over the production wire rather than a hand-built report.
  const absent = await driveCompletions({});
  const refused = await driveCompletions({ "session_id": OPAQUE_NOT_A_UUID });
  assert.notEqual(absent.logs[0], refused.logs[0]);
});

test("S4 JOIN: the measured host-session uuid reaches the SDK url as ?session=", async () => {
  // THE END-TO-END AC. Through `handleCompletions`, the real entry point: the
  // value the host actually sends now produces a hint on the MCP url, which is
  // the string `apps/cell`'s alias table (app#615) is keyed by.
  //
  // Kill: revert the relaxation -> this goes red and the hintless line returns.
  const { logs, captured } = await driveCompletions({
    "session_id": MEASURED_HOST_SESSION_UUID,
  });
  assert.equal(captured.length, 1);
  assert.equal(
    new URL(captured[0].options.mcpServers.booqi.url).searchParams.get("session"),
    MEASURED_HOST_SESSION_UUID,
    "the uuid did not reach the SDK url verbatim",
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0], /wrote the chat-session hint/);
  // The hint was written, so the hintless examination report is deliberately
  // absent from this line -- unchanged S1 behaviour.
  assert.equal(/ABSENT/.test(logs[0]), false);
  // NIT 3, review round 1: an ACCEPTED identifier is still an identifier. The
  // refused path was already armed against disclosure; this arms the accepted
  // one, which is the path that now carries a real host session id.
  assert.equal(
    logs[0].includes(MEASURED_HOST_SESSION_UUID),
    false,
    `the accepted uuid reached the log line: ${logs[0]}`,
  );
  assert.equal(logs[0].includes("b66bdf67"), false, `a fragment of the uuid reached the log line: ${logs[0]}`);
});

test("S1 JOIN: an accepted affinity header routes, and the hint reaches the SDK url", async () => {
  // Proves the join does not merely log: the same report path still routes.
  const { logs, captured } = await driveCompletions({ "session_id": "agent:boekhouder:chat-7" });
  assert.equal(captured.length, 1);
  assert.equal(
    new URL(captured[0].options.mcpServers.booqi.url).searchParams.get("session"),
    "chat-7",
  );
  // Hint written -> the hinted line, which deliberately carries no examination.
  assert.equal(logs.length, 1);
  assert.match(logs[0], /wrote the chat-session hint/);
});


// ── booqi-app/app#318 slice 1: a runner error is a PROVIDER error ──────
//
// Measured on 9123e5d: an SDK throw was written into the stream as an
// assistant CONTENT delta (`\n\nError: Claude Code returned an error result:
// You've hit your weekly limit ...`), closed with `finish_reason: "stop"` and
// followed by the normal tail and `[DONE]`. OpenClaw saw a well-formed,
// successful completion, so a demo user got the English runner text as the
// answer and the turn was stored as such. A `result` message with
// `is_error: true` -- with ANY subtype, `success` included -- was not read at
// all on the streaming path.
//
// Every test below drives the real entry point, `handleCompletions`, with a
// fake `query()`. Detection is by the STRUCTURED signal only (the throw,
// `is_error`, `subtype`); R3 is the arm that kills any text-matching variant.
// Each test names the mutant it kills (DoR comment 7095953954, section 7).

/** The SDK's own envelope, as a demo user saw it on 2026-11-21. */
const QUOTA_ENVELOPE =
  "Claude Code returned an error result: You've hit your weekly limit · resets 4pm (UTC)";

/** Words of the upstream error that must never reach an answer. */
const UPSTREAM_ERROR_WORDS = /error result|weekly|limit|resets|API Error|upstream boom|max turns/i;

/**
 * One retry allowed, so "not retried" is a measurement and not a consequence
 * of a zero retry budget. The context bar is left ON (the default) so that a
 * tail that still runs after an error shows up as a content delta.
 */
const errorConfig: BridgeConfig = { ...config, maxRetries: 1 };

type StreamRead = {
  res: any;
  calls: number;
  /** Every non-empty `delta.content`, in order. */
  contents: string[];
  /** Any choice carried `finish_reason: "stop"`. */
  stop: boolean;
  /** A `data: [DONE]` line was written. */
  done: boolean;
  /** Chunks carrying a top-level `error` object. */
  errorChunks: any[];
  /** The SDK session id stored for the conversation after the request. */
  storedSession: string | undefined;
};

/** The conversation key the resumed-turn arms name through the request body. */
const RESUMED_CONVERSATION = "chat-318";

async function driveRunnerError(
  makeTurn: (call: number) => AsyncGenerator<any>,
  opts: { stream?: boolean; resumeSessionId?: string } = {},
): Promise<StreamRead> {
  const { sessionStore } = __testing.initialiseStores(errorConfig);
  if (opts.resumeSessionId) sessionStore.record(RESUMED_CONVERSATION, opts.resumeSessionId);
  let calls = 0;
  __testing.setQuery(((_: any) => {
    calls += 1;
    return makeTurn(calls);
  }) as unknown as QueryFn);
  __testing.setLog(() => {});
  const res = fakeRes();
  try {
    await __testing.handleCompletions(
      fakeReq({}, {
        model: "claude-runner/claude-opus-4-6",
        stream: opts.stream ?? true,
        messages: [{ role: "user", content: "hello" }],
        ...(opts.resumeSessionId ? { conversation_id: RESUMED_CONVERSATION } : {}),
      }),
      res as any,
      errorConfig,
    );
  } finally {
    __testing.setQuery(undefined);
    __testing.setLog(undefined);
  }
  const lines = res.body.split("\n").filter((l: string) => l.startsWith("data: ")).map((l: string) => l.slice(6));
  const chunks = lines.filter((l: string) => l !== "[DONE]").map((l: string) => JSON.parse(l));
  return {
    res,
    calls,
    contents: chunks
      .flatMap((c: any) => (c.choices ?? []).map((ch: any) => ch.delta?.content ?? ""))
      .filter((s: string) => s.length > 0),
    stop: chunks.some((c: any) => (c.choices ?? []).some((ch: any) => ch.finish_reason === "stop")),
    done: lines.includes("[DONE]"),
    errorChunks: chunks.filter((c: any) => c.error !== undefined),
    storedSession: sessionStore.get(RESUMED_CONVERSATION)?.claudeSessionId,
  };
}

/** The shared assertions of AC-1 for a failure before any answer byte. */
function assertFailedBeforeOutput(r: StreamRead): void {
  assert.deepEqual(r.contents, [], `a content delta was written for a failed turn: ${JSON.stringify(r.contents)}`);
  assert.equal(r.stop, false, "finish_reason stop after an error");
  assert.equal(r.done, false, "[DONE] after an error");
  assert.equal(r.res.statusCode, 502, "the failure did not take the existing 502 path");
  assert.equal(r.calls, 1, "a non-transient error was retried");
  // The 502 is a JSON error object, not an event stream with a role chunk.
  const parsed = JSON.parse(r.res.body);
  assert.equal(parsed.error?.type, "server_error");
  assert.equal(parsed.choices, undefined);
}

test("R1: an SDK throw (the weekly-limit envelope) is a 502, never answer text, and is not retried", async () => {
  // Kills M1 (the catch writes the error text as content), M4 (the stop /
  // [DONE] tail still runs) and M5 (the quota error counted as transient).
  const r = await driveRunnerError(async function* () {
    throw new Error(QUOTA_ENVELOPE);
  });
  assertFailedBeforeOutput(r);
});

test("R1 control: a transient SDK throw before any output IS retried on the streaming path", async () => {
  // Without this arm, R1's `calls === 1` could pass because the harness can
  // never retry. Deferring the 200 header is what lets the existing retry
  // policy reach the streaming path at all, so this pins that half too.
  const r = await driveRunnerError(async function* (call: number) {
    if (call === 1) throw new Error("529 overloaded");
    yield { type: "result", subtype: "success", is_error: false, result: "second try", session_id: "s-2" };
  });
  assert.equal(r.calls, 2, "the transient error was not retried");
  assert.equal(r.res.statusCode, 200);
  assert.ok(r.contents.join("").includes("second try"));
  assert.equal(r.stop, true);
  assert.equal(r.done, true);
});

test("R2: a result with is_error:true and subtype error_during_execution is a 502, not an answer", async () => {
  // Kills M3 (no envelope, no throw: a text match sees nothing here).
  const r = await driveRunnerError(async function* () {
    yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["upstream boom"], session_id: "s-1" };
  });
  assertFailedBeforeOutput(r);
});

test("R2b: a result with subtype success but is_error:true (API Error: 401) is a 502, not an answer", async () => {
  // Kills M2 (the check reads only `subtype`) and M3.
  const r = await driveRunnerError(async function* () {
    yield { type: "result", subtype: "success", is_error: true, result: "API Error: 401 {\"type\":\"error\"}", session_id: "s-1" };
  });
  assertFailedBeforeOutput(r);
});

test("R2c: a non-success subtype is an error even without is_error", async () => {
  // Kills the mirror of M2: a check that reads only `is_error`.
  const r = await driveRunnerError(async function* () {
    yield { type: "result", subtype: "error_max_turns", errors: ["max turns reached"], session_id: "s-1" };
  });
  assertFailedBeforeOutput(r);
});

test("R3: a successful answer QUOTING the envelope phrase streams as an answer and ends in stop", async () => {
  // AC-2. Kills M3 and any other text-matching detection: this is green
  // before the fix and must stay green after it.
  const text = "The log said: Claude Code returned an error result. That line is harmless.";
  const r = await driveRunnerError(async function* () {
    yield { type: "result", subtype: "success", is_error: false, result: text, session_id: "s-1" };
  });
  assert.equal(r.res.statusCode, 200);
  assert.ok(r.contents.join("").includes(text), "the answer was not streamed");
  assert.equal(r.stop, true);
  assert.equal(r.done, true);
  assert.deepEqual(r.errorChunks, []);
  assert.equal(r.calls, 1);
});

test("R3b: the same quoting answer arriving as text deltas also streams normally", async () => {
  const r = await driveRunnerError(async function* () {
    yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Claude Code returned an error result " } } };
    yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "is a phrase." } } };
    yield { type: "result", subtype: "success", is_error: false, result: "Claude Code returned an error result is a phrase.", session_id: "s-1" };
  });
  assert.equal(r.res.statusCode, 200);
  assert.equal(r.contents.slice(0, 2).join(""), "Claude Code returned an error result is a phrase.");
  assert.equal(r.stop, true);
  assert.equal(r.done, true);
});

test("R4: an SDK throw AFTER text ends the stream with an error chunk, no stop and no [DONE]", async () => {
  // Kills M1 and M4 on the after-output path.
  const r = await driveRunnerError(async function* () {
    yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Partial " } } };
    throw new Error(QUOTA_ENVELOPE);
  });
  assert.equal(r.res.statusCode, 200, "precondition: the answer had started");
  assert.deepEqual(r.contents, ["Partial "], `only the answer text may be content: ${JSON.stringify(r.contents)}`);
  assert.equal(r.contents.some((c) => UPSTREAM_ERROR_WORDS.test(c)), false);
  assert.equal(r.stop, false, "finish_reason stop after an error");
  assert.equal(r.done, false, "[DONE] after an error");
  assert.equal(r.errorChunks.length, 1, "the stream did not end with exactly one error chunk");
  assert.equal(r.errorChunks[0].error.type, "server_error");
  assert.equal(r.res.writableEnded, true, "the stream was left open");
  assert.equal(r.calls, 1);
});

test("R4b: an is_error result AFTER text ends the stream with an error chunk, no stop and no [DONE]", async () => {
  // Kills M2 on the after-output path.
  const r = await driveRunnerError(async function* () {
    yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Partial " } } };
    yield { type: "result", subtype: "success", is_error: true, result: "API Error: 529 overloaded", session_id: "s-1" };
  });
  assert.deepEqual(r.contents, ["Partial "]);
  assert.equal(r.stop, false);
  assert.equal(r.done, false);
  assert.equal(r.errorChunks.length, 1);
  assert.equal(r.res.writableEnded, true);
});

test("R2b non-streaming: subtype success with is_error:true is a 502, not an answer", async () => {
  // The same structured check on `handleNonStreamingResponse`: before the fix
  // it returned the upstream text as a 200 `chat.completion`.
  const r = await driveRunnerError(async function* () {
    yield { type: "result", subtype: "success", is_error: true, result: "API Error: 401 {\"type\":\"error\"}", session_id: "s-1" };
  }, { stream: false });
  assert.equal(r.res.statusCode, 502);
  const parsed = JSON.parse(r.res.body);
  assert.equal(parsed.choices, undefined, "the upstream error was returned as a chat completion");
  assert.equal(parsed.error?.type, "server_error");
  assert.equal(r.calls, 1);
});

test("R3 non-streaming: a successful answer quoting the envelope phrase is returned as the answer", async () => {
  const text = "Claude Code returned an error result -- quoted, not an error.";
  const r = await driveRunnerError(async function* () {
    yield { type: "result", subtype: "success", is_error: false, result: text, session_id: "s-1" };
  }, { stream: false });
  assert.equal(r.res.statusCode, 200);
  const parsed = JSON.parse(r.res.body);
  assert.ok(parsed.choices[0].message.content.startsWith(text));
  assert.equal(parsed.choices[0].finish_reason, "stop");
});

test("a compaction summary is restored when a STREAMING request fails before any output", async () => {
  // Before booqi-app/app#318 the streaming header was sent before the query
  // ran, so this failure counted as delivered and the summary was lost (the
  // caveat the README recorded). With the header deferred, the failure reaches
  // the 502 path and the restore, as on the non-streaming path.
  const { res, sessionStore, conversationId } = await run({
    systemPrompt: "P", compactSummary: "SUMMARY-TEXT", behaviour: "fail", stream: true,
  });

  assert.equal(res.statusCode, 502, "precondition: the streaming request failed without reaching the client");
  assert.equal(sessionStore.get(conversationId)?.compactSummary, "SUMMARY-TEXT");
});

// ── A quota error on a RESUMED turn keeps the conversation ─────────────
//
// Review round 1 (MAJOR, found independently by two reviewers): the pinned
// SDK words its five-hour quota "You've hit your session limit", and the
// stale-session reset in `executeWithRetries` is the text match
// `/no conversation found|session/i`. Deferring the streaming header made that
// reset reachable on the streaming path, so a quota error on any resumed turn
// minted a fresh session, overwrote the store -- discarding the user's
// conversation -- and retried a non-transient error. The fix reads the message
// stream, not the wording: once the SDK has emitted a NON-`result` message
// carrying a `session_id`, the session is alive (`LiveSessionError`).
//
// Review round 2 (MAJOR): a session the pinned CLI cannot resume yields ONE
// message, a `result` (`error_during_execution`, `num_turns: 0`, the stale id
// as `session_id`, `errors: ["No conversation found ..."]`), measured against
// the real `query()`. So a `result` is not evidence of a live session, and the
// stale-session control below uses that measured shape.

const SESSION_LIMIT_ENVELOPE =
  "Claude Code returned an error result: You've hit your session limit · resets 4pm (UTC)";

for (const stream of [true, false]) {
  const via = stream ? "streaming" : "non-streaming";

  test(`R1 resumed: a session-limit throw after init keeps the session and is not retried (${via})`, async () => {
    // Kills: dropping the LiveSessionError guard from the stale-session branch,
    // or not marking the error on this transport.
    const r = await driveRunnerError(async function* () {
      yield { type: "system", subtype: "init", session_id: "sdk-session-9" };
      throw new Error(SESSION_LIMIT_ENVELOPE);
    }, { stream, resumeSessionId: "sdk-session-9" });
    assert.equal(r.res.statusCode, 502);
    assert.equal(r.calls, 1, "the quota error was retried");
    assert.equal(r.storedSession, "sdk-session-9", "the conversation's session was discarded");
    assert.deepEqual(r.contents, []);
  });

  test(`R2 resumed: an is_error result naming the session limit keeps the session (${via})`, async () => {
    const r = await driveRunnerError(async function* () {
      yield { type: "system", subtype: "init", session_id: "sdk-session-9" };
      yield { type: "result", subtype: "success", is_error: true, result: "You've hit your session limit · resets 4pm (UTC)", session_id: "sdk-session-9" };
    }, { stream, resumeSessionId: "sdk-session-9" });
    assert.equal(r.res.statusCode, 502);
    assert.equal(r.calls, 1, "the quota error was retried");
    assert.equal(r.storedSession, "sdk-session-9", "the conversation's session was discarded");
  });

  test(`control: a genuine stale session (the measured result-only shape) still gets a fresh session (${via})`, async () => {
    // Kills: counting a `result` as proof of a live session (round-2 MAJOR).
    const r = await driveRunnerError(async function* (call: number) {
      if (call === 1) {
        yield {
          type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0,
          session_id: "sdk-session-9", errors: ["No conversation found with session ID: sdk-session-9"],
        };
        return;
      }
      yield { type: "result", subtype: "success", is_error: false, result: "fresh answer", session_id: "sdk-session-10" };
    }, { stream, resumeSessionId: "sdk-session-9" });
    assert.equal(r.calls, 2, "the stale session was not reset and retried");
    assert.equal(r.res.statusCode, 200);
    assert.equal(r.storedSession, "sdk-session-10");
  });

  test(`a transient error after init is still retried, its message intact (${via})`, async () => {
    // Kills: a LiveSessionError that drops or replaces the original message --
    // `isTransientError` reads it, so the retry would silently stop.
    const r = await driveRunnerError(async function* (call: number) {
      yield { type: "system", subtype: "init", session_id: "sdk-session-9" };
      if (call === 1) throw new Error("529 overloaded");
      yield { type: "result", subtype: "success", is_error: false, result: "second try", session_id: "sdk-session-9" };
    }, { stream, resumeSessionId: "sdk-session-9" });
    assert.equal(r.calls, 2, "the transient error after init was not retried");
    assert.equal(r.res.statusCode, 200);
    assert.equal(r.storedSession, "sdk-session-9");
  });

  test(`a non-transient error after init keeps its message in the 502 body (${via})`, async () => {
    const r = await driveRunnerError(async function* () {
      yield { type: "system", subtype: "init", session_id: "sdk-session-9" };
      throw new Error("invalid request: model refused");
    }, { stream, resumeSessionId: "sdk-session-9" });
    assert.equal(r.res.statusCode, 502);
    assert.equal(JSON.parse(r.res.body).error.message, "invalid request: model refused");
  });

  test(`control: a stale session that throws before any message still gets a fresh session (${via})`, async () => {
    // Without this arm the two above could pass because the reset never fires.
    const r = await driveRunnerError(async function* (call: number) {
      if (call === 1) throw new Error("No conversation found with session ID: sdk-session-9");
      yield { type: "result", subtype: "success", is_error: false, result: "fresh answer", session_id: "sdk-session-10" };
    }, { stream, resumeSessionId: "sdk-session-9" });
    assert.equal(r.calls, 2, "the stale session was not reset and retried");
    assert.equal(r.res.statusCode, 200);
    assert.equal(r.storedSession, "sdk-session-10");
  });
}

// ── booqi-app/app#318 row 1: no resend of a turn whose tool already ran ──
//
// Measured on 925ffec9 (start-FA b1124-2): a turn that announced a
// `tool_use`, got its `tool_result` and then failed with `529 overloaded` was
// run AGAIN by the bridge's own transient retry (`calls=2` on both paths), and
// the 502 that followed carried `Content-Type` only. OpenClaw's bundled
// `openai@6.45.0` client resends every 5xx twice unless the response carries
// `x-should-retry`, so one user message ran the tool turn 6 times -- a write
// tool included.
//
// Two layers, both decided by ONE per-request flag -- "this request's SDK turn
// announced a tool call" -- and never by the error class or its text:
//   L1  `executeWithRetries` makes no further attempt once the flag is set;
//   L2  the 502 that follows carries `x-should-retry: false`, so the client
//       does not resend either.
// A failure BEFORE any tool call keeps both retries and no header (T3).
// Each test names the mutant it kills (grant app#318 comment 7125769924).

/** A recorded response header, looked up the way HTTP does: by name, case-insensitively. */
function headerNamed(res: any, name: string): string | undefined {
  const hit = Object.entries(res.headers ?? {}).find(([k]) => k.toLowerCase() === name);
  return hit === undefined ? undefined : String(hit[1]);
}

/**
 * A turn that calls a tool and then fails: `init`, an assistant `tool_use`, its
 * `tool_result`, then `fail` throws when `failOn(call)` -- otherwise the turn
 * answers. Every message carries the session id, as the pinned SDK's do.
 */
function toolTurn(failOn: (call: number) => boolean, message = "529 overloaded") {
  return async function* (call: number) {
    yield { type: "system", subtype: "init", session_id: "sdk-session-9" };
    yield {
      type: "assistant", session_id: "sdk-session-9",
      message: { content: [{ type: "tool_use", id: `toolu_${call}`, name: "mcp__booqi__propose_booking", input: { intake_id: "i-1" } }] },
    };
    yield {
      type: "user", session_id: "sdk-session-9",
      message: { content: [{ type: "tool_result", tool_use_id: `toolu_${call}`, content: "ok" }] },
    };
    if (failOn(call)) throw new Error(message);
    yield { type: "result", subtype: "success", is_error: false, result: "second try", session_id: "sdk-session-9" };
  };
}

/** The 502 JSON error body, unchanged by row 1: `server_error`, no `choices`. */
function assertErrorBody(r: StreamRead, message: string): void {
  assert.equal(r.res.statusCode, 502);
  const parsed = JSON.parse(r.res.body);
  assert.equal(parsed.error?.type, "server_error");
  assert.equal(parsed.error?.message, message);
  assert.equal(parsed.choices, undefined);
  assert.equal(r.done, false);
}

for (const stream of [true, false]) {
  const via = stream ? "streaming" : "non-streaming";

  test(`T1: a transient error AFTER a tool_use is not retried by the bridge (${via})`, async () => {
    // AC-1. Kills M1 (flag never set) and M3 (the L1 guard dropped): the
    // second attempt would answer, so a retry shows up as calls=2 and a 200.
    const r = await driveRunnerError(toolTurn((call) => call === 1), { stream });
    assert.equal(r.calls, 1, `the tool turn was run again: calls=${r.calls}`);
    assertErrorBody(r, "529 overloaded");
    assert.deepEqual(r.contents, []);
  });

  test(`T2: the 502 after a tool_use carries x-should-retry: false, body unchanged (${via})`, async () => {
    // AC-2. Kills M1, M4 (header dropped) and M7 (value `true`, or a misspelt
    // name). Fails on EVERY attempt, so the header is read on the 502 even if
    // L1 were gone.
    const r = await driveRunnerError(toolTurn(() => true), { stream });
    assertErrorBody(r, "529 overloaded");
    assert.equal(headerNamed(r.res, "x-should-retry"), "false",
      `the 502 after a tool_use lets the client resend: ${JSON.stringify(r.res.headers)}`);
    assert.equal(headerNamed(r.res, "content-type"), "application/json");
  });

  test(`T3 control: a transient error with NO tool_use is still retried, and its 502 has no x-should-retry (${via})`, async () => {
    // AC-3. Kills M5 (header on every 502) and M6 (no retry on any failure).
    // Before any tool call a resend is harmless, so the bridge retries and the
    // client keeps its own resends.
    const r = await driveRunnerError(async function* () {
      yield { type: "system", subtype: "init", session_id: "sdk-session-9" };
      throw new Error("529 overloaded");
    }, { stream });
    assert.equal(r.calls, 2, "the transient error before any tool call was not retried");
    assertErrorBody(r, "529 overloaded");
    assert.equal(headerNamed(r.res, "x-should-retry"), undefined,
      `a 502 before any tool call forbids the client's resend: ${JSON.stringify(r.res.headers)}`);
  });

  test(`T4: a tool_use seen only as a streaming content_block_start counts as seen (${via})`, async () => {
    // Kills M2 (flag set from assistant messages only). The tool call is
    // announced and the turn dies before the assistant message is assembled.
    const r = await driveRunnerError(async function* (call: number) {
      yield { type: "system", subtype: "init", session_id: "sdk-session-9" };
      yield {
        type: "stream_event", session_id: "sdk-session-9",
        event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${call}`, name: "mcp__booqi__propose_booking", input: {} } },
      };
      if (call === 1) throw new Error("529 overloaded");
      yield { type: "result", subtype: "success", is_error: false, result: "second try", session_id: "sdk-session-9" };
    }, { stream });
    assert.equal(r.calls, 1, `the announced tool turn was run again: calls=${r.calls}`);
    assertErrorBody(r, "529 overloaded");
    assert.equal(headerNamed(r.res, "x-should-retry"), "false");
  });

  test(`T5: a stale-session error text after a tool_use is not reset, not retried, and its LiveSessionError 502 carries x-should-retry: false (${via})`, async () => {
    // R1-A3: the header follows the tool flag, not the error class. This error
    // is NOT transient, so it reaches the 502 through the LiveSessionError /
    // non-transient branch. Kills M9 (header only on the transient branch).
    const stale = "No conversation found with session ID: sdk-session-9";
    const r = await driveRunnerError(toolTurn((call) => call === 1, stale), {
      stream, resumeSessionId: "sdk-session-9",
    });
    assert.equal(r.calls, 1, `the tool turn was run again: calls=${r.calls}`);
    assert.equal(r.storedSession, "sdk-session-9", "the conversation's session was reset");
    assertErrorBody(r, stale);
    assert.equal(headerNamed(r.res, "x-should-retry"), "false",
      `the LiveSessionError 502 after a tool_use lets the client resend: ${JSON.stringify(r.res.headers)}`);
  });

  test(`T6: the tool flag is per request -- a later request without a tool_use gets its normal retry (${via})`, async () => {
    // Kills M8 (the flag leaks across requests).
    const first = await driveRunnerError(toolTurn(() => true), { stream });
    assert.equal(first.calls, 1, "precondition: request 1 called a tool and was not retried");
    assert.equal(headerNamed(first.res, "x-should-retry"), "false", "precondition: request 1's 502 forbids a resend");

    const second = await driveRunnerError(async function* () {
      yield { type: "system", subtype: "init", session_id: "sdk-session-9" };
      throw new Error("529 overloaded");
    }, { stream });
    assert.equal(second.calls, 2, "request 2 inherited request 1's tool flag and lost its retry");
    assertErrorBody(second, "529 overloaded");
    assert.equal(headerNamed(second.res, "x-should-retry"), undefined,
      "request 2 inherited request 1's tool flag on its 502");
  });

  test(`T1b: a tool_use announced in a multi-block assistant message counts BEFORE its tool_result arrives (${via})`, async () => {
    // R1-A3: the flag is set at the announcement, not at the tool_result. The
    // turn dies after `[text, tool_use]` and before any tool_result. Kills a
    // flag set from `tool_result` and a check of `content[0]` only (review
    // round 1, verification MINOR-1 and NIT-1).
    const r = await driveRunnerError(async function* (call: number) {
      yield { type: "system", subtype: "init", session_id: "sdk-session-9" };
      yield {
        type: "assistant", session_id: "sdk-session-9",
        message: { content: [
          { type: "text", text: "Let me file that." },
          { type: "tool_use", id: `toolu_${call}`, name: "mcp__booqi__propose_booking", input: { intake_id: "i-1" } },
        ] },
      };
      if (call === 1) throw new Error("529 overloaded");
      yield { type: "result", subtype: "success", is_error: false, result: "second try", session_id: "sdk-session-9" };
    }, { stream });
    assert.equal(r.calls, 1, `the announced tool turn was run again: calls=${r.calls}`);
    assertErrorBody(r, "529 overloaded");
    assert.equal(headerNamed(r.res, "x-should-retry"), "false");
  });

  test(`T5b: after a tool_use the stale-session reset does not fire even when no message proved the session alive (${via})`, async () => {
    // L1 stops the stale-session retry too, by itself: here no message carries
    // a `session_id`, so the error is NOT a LiveSessionError and only the tool
    // flag stands between it and the reset. Kills the L1 guard placed after
    // the stale-session branch (review round 1, correctness MINOR).
    const stale = "No conversation found with session ID: sdk-session-9";
    const r = await driveRunnerError(async function* (call: number) {
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${call}`, name: "mcp__booqi__propose_booking", input: {} }] } };
      if (call === 1) throw new Error(stale);
      yield { type: "result", subtype: "success", is_error: false, result: "fresh answer", session_id: "sdk-session-10" };
    }, { stream, resumeSessionId: "sdk-session-9" });
    assert.equal(r.calls, 1, `the tool turn was run again on a fresh session: calls=${r.calls}`);
    assert.equal(r.storedSession, "sdk-session-9", "the conversation's session was reset");
    assertErrorBody(r, stale);
    assert.equal(headerNamed(r.res, "x-should-retry"), "false");
  });
}

// ── Opt-in bearer auth on the bridge (booqi-app/infra#447 option B, slice 1) ──
//
// AC-7: "A request to the runner port without the cell's bearer gets 401;
// with it, the turn runs. The test fails when the check is reverted." These
// tests drive the REAL listener (`startBridgeServer` on an ephemeral port) over
// real HTTP, because the gate lives in the request handler and a unit-level
// call of a helper would not prove that every route sits behind it.
//
// The tokens below are dummies made up for this file. None is a credential.

const DUMMY_TOKEN = "dummy-bridge-bearer-0123456789abcdef0123456789";
const DUMMY_WRONG = "dummy-bridge-bearer-0123456789abcdef012345678X";

/** The temp dirs this file made; removed once the file's tests are done. */
const authTestDirs: string[] = [];
after(() => {
  for (const dir of authTestDirs) rmSync(dir, { recursive: true, force: true });
});

function authTestDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "claude-runner-auth-test-"));
  authTestDirs.push(dir);
  return dir;
}

/** Writes `contents` to a fresh token file and returns its path. */
function tokenFile(contents: string): string {
  const file = join(authTestDir(), "bridge-bearer");
  writeFileSync(file, contents, { mode: 0o600 });
  return file;
}

/**
 * Starts the real server with a fake SDK and a captured log, runs `body`
 * against it, and always stops it again. `calls` counts the SDK `query()`
 * invocations: a refused request must leave it at zero.
 */
async function withServer(
  authTokenFile: string | undefined,
  body: (ctx: { base: string; calls: Captured[]; logs: string[] }) => Promise<void>,
): Promise<void> {
  const calls: Captured[] = [];
  const logs: string[] = [];
  __testing.setQuery(fakeQuery(calls, "success"));
  __testing.setLog((message) => logs.push(message));
  const server = await startBridgeServer({ ...config, port: 0, authTokenFile });
  try {
    const address = server.address() as AddressInfo;
    await body({ base: `http://127.0.0.1:${address.port}`, calls, logs });
  } finally {
    await stopBridgeServer(server);
    __testing.setQuery(undefined);
    __testing.setLog(undefined);
  }
}

const CHAT_BODY = JSON.stringify({
  model: "claude-runner/claude-opus-4-6",
  stream: false,
  messages: [{ role: "user", content: "hello" }],
});

/**
 * Every route and method the handler knows, plus one it does not. The gate
 * must sit in front of ALL of them: a route left out is a way to reach the
 * runner (or read its session list) without the bearer.
 */
const EVERY_ROUTE: ReadonlyArray<{ method: string; path: string; body?: string }> = [
  { method: "POST", path: "/v1/chat/completions", body: CHAT_BODY },
  { method: "GET", path: "/health" },
  { method: "GET", path: "/v1/health" },
  { method: "GET", path: "/v1/models" },
  { method: "GET", path: "/v1/sessions" },
  { method: "GET", path: "/v1/sessions/conv-1" },
  { method: "POST", path: "/v1/sessions/conv-1/compact" },
  { method: "OPTIONS", path: "/v1/chat/completions" },
  { method: "HEAD", path: "/health" },
  { method: "PUT", path: "/v1/chat/completions", body: CHAT_BODY },
  { method: "GET", path: "/no-such-route" },
];

async function send(
  base: string,
  route: { method: string; path: string; body?: string },
  authorization?: string,
): Promise<{ status: number; text: string; headers: Headers }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (authorization !== undefined) headers.authorization = authorization;
  const res = await fetch(base + route.path, { method: route.method, headers, body: route.body });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

test("AC-7: with a bearer configured, a request WITHOUT it gets 401 on every route and no turn runs", async () => {
  await withServer(tokenFile(DUMMY_TOKEN), async ({ base, calls }) => {
    for (const route of EVERY_ROUTE) {
      const res = await send(base, route);
      assert.equal(res.status, 401, `${route.method} ${route.path} without a bearer`);
      assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer\b/, `${route.method} ${route.path} names the scheme`);
    }
    assert.equal(calls.length, 0, "no SDK query ran for a refused request");
  });
});

test("AC-7: with a bearer configured, a WRONG or malformed bearer gets 401 and no turn runs", async () => {
  const refused = [
    `Bearer ${DUMMY_WRONG}`,                    // same length, last char differs
    `Bearer ${DUMMY_TOKEN.slice(0, -1)}`,        // a prefix of the right token
    `Bearer ${DUMMY_TOKEN}x`,                    // the right token plus one char
    `Bearer ${DUMMY_TOKEN} ${DUMMY_TOKEN}`,      // two tokens
    `Basic ${DUMMY_TOKEN}`,                      // the right token, wrong scheme
    DUMMY_TOKEN,                                 // no scheme at all
    `Bearer${DUMMY_TOKEN}`,                      // no separator
    "Bearer ",                                   // scheme, no token
    "Bearer",
    "",
  ];
  await withServer(tokenFile(DUMMY_TOKEN), async ({ base, calls }) => {
    for (const authorization of refused) {
      for (const route of [EVERY_ROUTE[0], EVERY_ROUTE[1], EVERY_ROUTE[4]]) {
        const res = await send(base, route, authorization);
        assert.equal(res.status, 401, `${route.method} ${route.path} with ${JSON.stringify(authorization.replace(DUMMY_TOKEN, "<token>"))}`);
      }
    }
    assert.equal(calls.length, 0, "no SDK query ran for a refused request");
  });
});

test("AC-7: with a bearer configured, the RIGHT bearer reaches the handlers and the turn runs", async () => {
  await withServer(tokenFile(DUMMY_TOKEN), async ({ base, calls }) => {
    const chat = await send(base, EVERY_ROUTE[0], `Bearer ${DUMMY_TOKEN}`);
    assert.equal(chat.status, 200, chat.text);
    assert.equal(JSON.parse(chat.text).choices[0].message.content.startsWith("ok"), true);
    assert.equal(calls.length, 1, "exactly one SDK query ran");

    // The scheme is case-insensitive (RFC 9110 section 11.1).
    const health = await send(base, EVERY_ROUTE[1], `bearer ${DUMMY_TOKEN}`);
    assert.equal(health.status, 200);
    const models = await send(base, EVERY_ROUTE[3], `Bearer ${DUMMY_TOKEN}`);
    assert.equal(models.status, 200);
    const unknown = await send(base, EVERY_ROUTE[10], `Bearer ${DUMMY_TOKEN}`);
    assert.equal(unknown.status, 404, "an authorised request to an unknown route is still a 404");
  });
});

test("AC-7: a token file with a trailing newline is accepted (the file form a shell writes)", async () => {
  await withServer(tokenFile(`${DUMMY_TOKEN}\n`), async ({ base }) => {
    assert.equal((await send(base, EVERY_ROUTE[1], `Bearer ${DUMMY_TOKEN}`)).status, 200);
    assert.equal((await send(base, EVERY_ROUTE[1])).status, 401);
  });
});

test("opt-in: with NO bearer configured, every request behaves as before (existing cells do not change)", async () => {
  await withServer(undefined, async ({ base, calls }) => {
    const chat = await send(base, EVERY_ROUTE[0]);
    assert.equal(chat.status, 200, chat.text);
    assert.equal(calls.length, 1);
    assert.equal((await send(base, EVERY_ROUTE[1])).status, 200);
    assert.equal((await send(base, EVERY_ROUTE[3])).status, 200);
    assert.equal((await send(base, EVERY_ROUTE[7])).status, 204);
    // A caller that already sends OpenClaw's placeholder key is not refused either.
    assert.equal((await send(base, EVERY_ROUTE[1], "Bearer claude-runner-local")).status, 200);
  });
});

test("the bearer never reaches a log line, neither the configured one nor a presented one", async () => {
  await withServer(tokenFile(DUMMY_TOKEN), async ({ base, logs }) => {
    await send(base, EVERY_ROUTE[0]);
    await send(base, EVERY_ROUTE[0], `Bearer ${DUMMY_WRONG}`);
    await send(base, EVERY_ROUTE[0], `Bearer ${DUMMY_TOKEN}`);
    // Positive control: the refusals ARE logged, so an empty search below is
    // a search over real lines, not over nothing.
    assert.equal(logs.filter((l) => l.includes("bridge auth: refused")).length, 2, logs.join("\n"));
    for (const line of logs) {
      // The shared prefix of the two dummies is 45 chars; any 16-char window
      // of either token in a line is a leak.
      for (const secret of [DUMMY_TOKEN, DUMMY_WRONG]) {
        for (let i = 0; i + 16 <= secret.length; i += 8) {
          assert.equal(line.includes(secret.slice(i, i + 16)), false, `log line leaks a token slice: ${line.length} chars`);
        }
      }
    }
  });
});

test("a configured but unusable token file refuses to START, rather than serving without auth", async () => {
  const cases: Array<[string, string]> = [
    ["missing file", join(authTestDir(), "absent")],
    ["empty file", tokenFile("")],
    ["whitespace only", tokenFile(" \n")],
    ["shorter than the minimum", tokenFile("dummy-short-bearer")],
    ["whitespace inside the token", tokenFile("dummy bridge bearer 0123456789abcdef0123456789")],
    ["non-ASCII inside the token", tokenFile("dummy-bridge-bearer-\u00e9-0123456789abcdef0123456789")],
  ];
  for (const [label, file] of cases) {
    let started: Awaited<ReturnType<typeof startBridgeServer>> | undefined;
    try {
      await assert.rejects(
        (async () => { started = await startBridgeServer({ ...config, port: 0, authTokenFile: file }); })(),
        (err: Error) => {
          assert.match(err.message, /authTokenFile/, label);
          assert.equal(err.message.includes("dummy"), false, `${label}: the error does not quote the file contents`);
          return true;
        },
        label,
      );
    } finally {
      if (started) await stopBridgeServer(started);
    }
  }
});

test("the bearer comparison runs over two fixed-length digests (the shape timingSafeEqual needs)", () => {
  const expected = __testing.bearerDigest(DUMMY_TOKEN);
  // Equal, unequal at the end, unequal at the start, a different length, and
  // absent all go through the same fixed-length digest comparison.
  assert.equal(__testing.bearerMatches(expected, `Bearer ${DUMMY_TOKEN}`), true);
  assert.equal(__testing.bearerMatches(expected, `Bearer ${DUMMY_WRONG}`), false);
  assert.equal(__testing.bearerMatches(expected, `Bearer X${DUMMY_TOKEN.slice(1)}`), false);
  assert.equal(__testing.bearerMatches(expected, "Bearer short"), false);
  assert.equal(__testing.bearerMatches(expected, undefined), false);
  assert.equal(__testing.bearerMatches(expected, [`Bearer ${DUMMY_TOKEN}`] as unknown as string), false);
  // The digest is fixed-length whatever the token length, which is what lets
  // timingSafeEqual run without a length short-circuit in front of it.
  assert.equal(expected.length, 32);
  assert.equal(__testing.bearerDigest("x").length, 32);
});
