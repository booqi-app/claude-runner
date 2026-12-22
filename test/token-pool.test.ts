/**
 * Token pool rotation (booqi-app/infra#436 slice 3b).
 *
 * Two layers: the pure module `src/token-pool.ts` (file gates, state file,
 * selection, limit recognition, reset parsing), and the transport
 * `executeWithRetries` driven against a fake `query()` that answers per TOKEN,
 * so each test observes which token every attempt actually ran on.
 *
 * Every token in this file is a fake string. The fake `query()` emits the
 * message sequence measured on SDK 0.3.263 against a mock API answering 429
 * with `anthropic-ratelimit-unified-status: rejected`.
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { __testing, executeWithRetries, type QueryFn } from "../src/claude-bridge.ts";
import type { BridgeConfig } from "../src/bridge-config.ts";
import {
  DEFAULT_COOLDOWN_MS,
  POOL_EXHAUSTED_TYPE,
  TOKEN_POOL_FILE,
  TOKEN_POOL_STATE_FILE,
  classifyLimit,
  fingerprintOf,
  loadPoolState,
  loadTokenPool,
  newLimitSignals,
  observeLimitSignal,
  parseResetText,
  poolExhaustedBody,
  savePoolState,
  selectToken,
} from "../src/token-pool.ts";

const TOK_A = "fake-token-alpha-0000";
const TOK_B = "fake-token-bravo-1111";
const TOK_C = "fake-token-charlie-2222";

const created: string[] = [];
after(() => {
  for (const dir of created) {
    try { chmodSync(dir, 0o700); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function cellDir(pool?: unknown, mode = 0o600): string {
  const dir = mkdtempSync(join(tmpdir(), "token-pool-test-"));
  created.push(dir);
  if (pool !== undefined) {
    writeFileSync(join(dir, TOKEN_POOL_FILE), typeof pool === "string" ? pool : JSON.stringify(pool), { mode });
    chmodSync(join(dir, TOKEN_POOL_FILE), mode);
  }
  return dir;
}

const POOL_AB = [{ label: "secondary-setup-token", accessToken: TOK_A }, { label: "cell-pool-setup-token-1", accessToken: TOK_B }];
const POOL_ABC = [...POOL_AB, { label: "cell-pool-setup-token-2", accessToken: TOK_C }];

// ── the pool file ────────────────────────────────────────────────────

test("no directory and no pool file both mean: no pool", () => {
  const logs: string[] = [];
  assert.equal(loadTokenPool(undefined, (m) => logs.push(m)), null);
  assert.equal(loadTokenPool(cellDir(), (m) => logs.push(m)), null);
  assert.deepEqual(logs, [], "an absent pool is today's state and logs nothing");
});

test("a valid pool is read in order, with fingerprints, and its values are never logged", () => {
  const logs: string[] = [];
  const pool = loadTokenPool(cellDir(POOL_AB), (m) => logs.push(m));
  assert.ok(pool);
  assert.deepEqual(pool.entries.map((e) => e.label), ["secondary-setup-token", "cell-pool-setup-token-1"]);
  assert.equal(pool.entries[1].fingerprint, fingerprintOf(TOK_B));
  assert.equal(pool.entries[1].fingerprint.length, 10);
});

for (const [name, content] of [
  ["not JSON", "{nope"],
  ["an object, not a list", JSON.stringify({ label: "x", accessToken: TOK_A })],
  ["an empty list", "[]"],
  ["an entry without a token", JSON.stringify([{ label: "a" }])],
  ["an entry without a label", JSON.stringify([{ accessToken: TOK_A }])],
  ["a duplicate label", JSON.stringify([{ label: "a", accessToken: TOK_A }, { label: "a", accessToken: TOK_B }])],
] as const) {
  test(`a pool that is ${name} is ignored (cell credential used), with a value-free log line`, () => {
    const logs: string[] = [];
    assert.equal(loadTokenPool(cellDir(content), (m) => logs.push(m)), null);
    assert.equal(logs.length, 1);
    for (const t of [TOK_A, TOK_B]) assert.ok(!logs[0].includes(t), "a token value reached a log line");
  });
}

test("a label that is not label-shaped is refused WITHOUT being printed (a token in the wrong key, a forged log line)", () => {
  for (const pool of [
    [{ label: TOK_A, accessToken: "x" }, { label: TOK_A, accessToken: "y" }].map((e) => ({ ...e, label: `${e.label}\u0000` })),
    [{ label: "ok-label", accessToken: TOK_A }, { label: "evil\nClaude Runner forged line", accessToken: TOK_B }],
    [{ label: `sk-ant-oat01-${"Z".repeat(80)}`, accessToken: TOK_A }],
  ]) {
    const logs: string[] = [];
    assert.equal(loadTokenPool(cellDir(pool), (m) => logs.push(m)), null);
    assert.equal(logs.length, 1);
    assert.ok(!logs[0].includes("\n") && !logs[0].includes(TOK_A) && !logs[0].includes("sk-ant") && !logs[0].includes("forged"), logs[0]);
  }
});

test("a pool readable by group or others is refused", () => {
  const logs: string[] = [];
  assert.equal(loadTokenPool(cellDir(POOL_AB, 0o640), (m) => logs.push(m)), null);
  assert.match(logs[0], /mode 640/);
});

test("a pool path that is a symlink is refused, not followed", () => {
  const real = cellDir(POOL_AB);
  const dir = cellDir();
  symlinkSync(join(real, TOKEN_POOL_FILE), join(dir, TOKEN_POOL_FILE));
  const logs: string[] = [];
  assert.equal(loadTokenPool(dir, (m) => logs.push(m)), null);
  assert.match(logs[0], /symlink/);
});

test("a pool file with a second hard link is refused", () => {
  const dir = cellDir(POOL_AB);
  linkSync(join(dir, TOKEN_POOL_FILE), join(dir, "elsewhere.json"));
  const logs: string[] = [];
  assert.equal(loadTokenPool(dir, (m) => logs.push(m)), null);
  assert.match(logs[0], /2 hard links/);
});

test("a FIFO at the pool path does not hang the request", () => {
  const dir = cellDir();
  execFileSync("mkfifo", ["-m", "600", join(dir, TOKEN_POOL_FILE)]);
  const logs: string[] = [];
  assert.equal(loadTokenPool(dir, (m) => logs.push(m)), null);
  assert.match(logs[0], /not a regular file/);
});

// ── the state file ───────────────────────────────────────────────────

test("the state file round-trips, is 0600, drops expired cooldowns and holds no token", () => {
  const dir = cellDir(POOL_AB);
  const now = Date.parse("2026-12-22T15:00:00Z");
  savePoolState(dir, {
    "secondary-setup-token": { until: now + 3_600_000, fingerprint: fingerprintOf(TOK_A), reason: "seven_day" },
    "cell-pool-setup-token-1": { until: now - 1, fingerprint: fingerprintOf(TOK_B), reason: "five_hour" },
  }, now);
  const path = join(dir, TOKEN_POOL_STATE_FILE);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const text = readFileSync(path, "utf8");
  assert.ok(!text.includes(TOK_A) && !text.includes(TOK_B), "a token value reached the state file");
  const state = loadPoolState(dir, () => {});
  assert.deepEqual(Object.keys(state), ["secondary-setup-token"]);
  assert.equal(state["secondary-setup-token"].until, now + 3_600_000);
});

test("a symlink planted at the state path is replaced, never written through", () => {
  const dir = cellDir(POOL_AB);
  const victim = join(cellDir(), "victim.txt");
  writeFileSync(victim, "untouched", { mode: 0o600 });
  symlinkSync(victim, join(dir, TOKEN_POOL_STATE_FILE));
  savePoolState(dir, { a: { until: Date.now() + 1000, fingerprint: "x", reason: "r" } }, Date.now());
  assert.equal(readFileSync(victim, "utf8"), "untouched");
  assert.ok(statSync(join(dir, TOKEN_POOL_STATE_FILE)).isFile());
});

test("a cooldown beyond the eight-day cap is ignored on READ (a planted or clock-jumped state file)", () => {
  const dir = cellDir(POOL_AB);
  const now = Date.parse("2026-12-22T15:00:00Z");
  writeFileSync(join(dir, TOKEN_POOL_STATE_FILE), JSON.stringify({ version: 1, cooldowns: {
    "secondary-setup-token": { until: "2099-01-01T00:00:00Z", fingerprint: fingerprintOf(TOK_A), reason: "x" },
    "cell-pool-setup-token-1": { until: "2026-12-23T15:00:00Z", fingerprint: fingerprintOf(TOK_B), reason: "x" },
  } }), { mode: 0o600 });
  assert.deepEqual(Object.keys(loadPoolState(dir, () => {}, now)), ["cell-pool-setup-token-1"]);
});

test("a malformed state file is an empty state", () => {
  const dir = cellDir(POOL_AB);
  writeFileSync(join(dir, TOKEN_POOL_STATE_FILE), "{broken", { mode: 0o600 });
  const logs: string[] = [];
  assert.deepEqual(loadPoolState(dir, (m) => logs.push(m)), {});
  assert.equal(logs.length, 1);
});

// ── selection ────────────────────────────────────────────────────────

test("selection takes the first entry not cooling down, and a re-keyed label is not cooling", () => {
  const pool = loadTokenPool(cellDir(POOL_ABC), () => {})!;
  const now = 1_000_000;
  assert.equal((selectToken(pool, {}, now) as any).index, 0);
  const coolA = { "secondary-setup-token": { until: now + 10, fingerprint: fingerprintOf(TOK_A), reason: "r" } };
  assert.equal((selectToken(pool, coolA, now) as any).index, 1);
  const staleFp = { "secondary-setup-token": { until: now + 10, fingerprint: "0000000000", reason: "r" } };
  assert.equal((selectToken(pool, staleFp, now) as any).index, 0, "a cooldown of the label's OLD token must not bench the new one");
  const expired = { "secondary-setup-token": { until: now, fingerprint: fingerprintOf(TOK_A), reason: "r" } };
  assert.equal((selectToken(pool, expired, now) as any).index, 0);
});

test("with every entry cooling, selection reports the EARLIEST reset", () => {
  const pool = loadTokenPool(cellDir(POOL_AB), () => {})!;
  const now = 1_000_000;
  const sel = selectToken(pool, {
    "secondary-setup-token": { until: now + 500, fingerprint: fingerprintOf(TOK_A), reason: "r" },
    "cell-pool-setup-token-1": { until: now + 200, fingerprint: fingerprintOf(TOK_B), reason: "r" },
  }, now);
  assert.deepEqual(sel, { kind: "exhausted", earliestReset: now + 200 });
});

// ── recognising a limit ──────────────────────────────────────────────

test("the structured rate_limit_event wins and carries the reset time", () => {
  const now = Date.parse("2026-12-22T15:00:00Z");
  const s = newLimitSignals();
  observeLimitSignal({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 1 } }, s);
  assert.equal(s.rejected, false, "a warning is not a limit");
  observeLimitSignal({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: now / 1000 + 7200, rateLimitType: "seven_day" } }, s);
  const v = classifyLimit(s, "You've hit your limit · resets Dec 25, 4pm (Europe/Brussels)", now);
  assert.deepEqual(v, { resetAt: now + 7_200_000, parsed: true, reason: "seven_day" });
});

test("an ordinary error is not a limit", () => {
  assert.equal(classifyLimit(newLimitSignals(), "invalid request: model refused", Date.now()), null);
  assert.equal(classifyLimit(newLimitSignals(), "No conversation found with session ID x", Date.now()), null);
});

test("the text fallback reads the 2026-12-21 wording, with the zone", () => {
  const now = Date.parse("2026-12-22T15:00:00Z");
  const v = classifyLimit(newLimitSignals(), "You've hit your weekly limit · resets Dec 26, 5pm (Europe/Brussels)", now);
  assert.deepEqual(v, { resetAt: Date.parse("2026-12-26T16:00:00Z"), parsed: true, reason: "limit_text" });
});

test("a limit whose reset cannot be read gets the default backoff", () => {
  const now = Date.parse("2026-12-22T15:00:00Z");
  for (const text of ["You've hit your weekly limit · resets Dec 26", "You've hit your session limit", "API Error: 429 Too Many Requests"]) {
    assert.deepEqual(classifyLimit(newLimitSignals(), text, now), { resetAt: now + DEFAULT_COOLDOWN_MS, parsed: false, reason: "limit_text" }, text);
  }
});

test("an implausible structured reset (past, or beyond eight days) falls back", () => {
  const now = Date.parse("2026-12-22T15:00:00Z");
  for (const resetsAt of [now / 1000 - 60, now / 1000 + 30 * 86400]) {
    const s = newLimitSignals();
    observeLimitSignal({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } }, s);
    assert.equal(classifyLimit(s, "", now)!.resetAt, now + DEFAULT_COOLDOWN_MS);
  }
});

test("reset parsing: time only, year roll-over, DST zone, unknown zone", () => {
  const now = Date.parse("2026-12-22T15:00:00Z"); // 16:00 in Brussels
  assert.equal(parseResetText("resets 4:30pm (Europe/Brussels)", now), Date.parse("2026-12-22T15:30:00Z"));
  assert.equal(parseResetText("resets 3pm (Europe/Brussels)", now), Date.parse("2026-12-23T14:00:00Z"), "a past time today is tomorrow");
  assert.equal(parseResetText("resets Jan 2, 9am (Europe/Brussels)", now), Date.parse("2027-01-02T08:00:00Z"));
  assert.equal(parseResetText("resets Jul 1, 12pm (Europe/Brussels)", Date.parse("2026-06-28T00:00:00Z")), Date.parse("2026-07-01T10:00:00Z"));
  assert.equal(parseResetText("resets Dec 26, 5pm (Mars/Olympus)", now), undefined);
  assert.equal(parseResetText("resets Dec 26, 5pm", now), undefined);
});

// ── the transport ────────────────────────────────────────────────────

const config: BridgeConfig = {
  port: 7779, workDir: "/tmp", skipPermissions: true, maxRetries: 0, queueMinDelayMs: 0, queueMaxDelayMs: 0,
};

type Behaviour = "ok" | "limit" | "limit-text" | "tool-then-limit" | "text-then-limit";

/** A fake `query()` that answers according to the token the attempt runs on. */
type Call = { token: string | undefined; hasEnv: boolean; resume?: string; sessionId?: string };

/**
 * Like the real CLI, this fake REFUSES a `sessionId` it has already started a
 * transcript for ("Session ID ... is already in use", measured on 0.3.263):
 * a rotation that reuses the new-session id of the limited attempt must fail
 * here exactly as it fails in a cell.
 */
function tokenQuery(byToken: Record<string, Behaviour>, calls: Call[], resetEpochS: number): QueryFn {
  const started = new Set<string>();
  return (({ options }: any) => {
    const token: string | undefined = options.env?.CLAUDE_CODE_OAUTH_TOKEN;
    calls.push({ token, hasEnv: "env" in options, resume: options.resume, sessionId: options.sessionId });
    const behaviour = byToken[token ?? "<credentials.json>"] ?? "ok";
    const sessionId: string | undefined = options.sessionId;
    return (async function* () {
      if (sessionId !== undefined) {
        if (started.has(sessionId)) throw new Error(`Session ID ${sessionId} is already in use.`);
        started.add(sessionId);
      }
      yield { type: "system", subtype: "init", session_id: "s-1" } as any;
      if (behaviour === "ok") {
        yield { type: "result", subtype: "success", is_error: false, result: "answer", session_id: "s-1" } as any;
        return;
      }
      if (behaviour === "text-then-limit") {
        yield { type: "stream_event", session_id: "s-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial " } } } as any;
      }
      if (behaviour === "tool-then-limit") {
        yield { type: "assistant", session_id: "s-1", message: { content: [{ type: "tool_use", id: "t", name: "x", input: {} }] } } as any;
      }
      const text = "You've hit your weekly limit · resets Dec 26, 5pm (Europe/Brussels)";
      if (behaviour !== "limit-text") {
        yield { type: "rate_limit_event", session_id: "s-1", rate_limit_info: { status: "rejected", resetsAt: resetEpochS, rateLimitType: "seven_day" } } as any;
        yield { type: "assistant", session_id: "s-1", error: "rate_limit", message: { content: [{ type: "text", text }] } } as any;
      }
      yield { type: "result", subtype: "success", is_error: true, result: text, session_id: "s-1" } as any;
    })();
  }) as unknown as QueryFn;
}

function fakeRes() {
  return {
    headersSent: false, writableEnded: false, statusCode: 0, headers: {} as Record<string, string>, body: "",
    setHeader() {},
    writeHead(status: number, headers?: Record<string, string>) { this.statusCode = status; this.headers = { ...(headers ?? {}) }; this.headersSent = true; return this; },
    write(chunk: string) { this.body += chunk; return true; },
    end(chunk?: string) { if (chunk) this.body += chunk; this.headersSent = true; this.writableEnded = true; },
  } as any;
}

async function request(dir: string | undefined, byToken: Record<string, Behaviour>, opts: { stream?: boolean; resume?: string; resetEpochS?: number; bridgeConfig?: BridgeConfig } = {}) {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  if (dir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = dir;
  const { sessionStore } = __testing.initialiseStores(opts.bridgeConfig ?? config);
  if (opts.resume) sessionStore.record("conv-1", opts.resume);
  const calls: Call[] = [];
  const logs: string[] = [];
  const resetEpochS = opts.resetEpochS ?? Math.floor(Date.now() / 1000) + 2 * 86400;
  __testing.setQuery(tokenQuery(byToken, calls, resetEpochS));
  __testing.setLog((m) => logs.push(m));
  const res = fakeRes();
  try {
    await executeWithRetries("hello", "claude-opus-4-6", undefined, "conv-1", opts.stream ?? false, res, "req-1", opts.bridgeConfig ?? config);
  } finally {
    __testing.setQuery(undefined);
    __testing.setLog(undefined);
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
  for (const line of logs) for (const t of [TOK_A, TOK_B, TOK_C]) assert.ok(!line.includes(t), `a token value reached a log line: ${line}`);
  assert.ok(!res.body.includes(TOK_A) && !res.body.includes(TOK_B) && !res.body.includes(TOK_C), "a token value reached the response");
  return { calls, logs, res, sessionStore, resetEpochS };
}

for (const stream of [false, true]) {
  const via = stream ? "streaming" : "non-streaming";

  test(`no pool file: no env option at all, today's request exactly (${via})`, async () => {
    for (const dir of [undefined, cellDir()]) {
      const { calls, res, logs } = await request(dir, {}, { stream });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].hasEnv, false, "a cell without a pool must not get an env option");
      assert.equal(res.statusCode, 200);
      assert.deepEqual(logs.filter((l) => l.includes("token pool")), []);
    }
  });

  test(`no pool file: a limit is today's 502, no cooldown, no state file (${via})`, async () => {
    const dir = cellDir();
    const { calls, res } = await request(dir, { "<credentials.json>": "limit" }, { stream });
    assert.equal(calls.length, 1);
    assert.equal(res.statusCode, 502);
    assert.equal(JSON.parse(res.body).error.type, "server_error");
    assert.equal(existsSync(join(dir, TOKEN_POOL_STATE_FILE)), false);
  });

  test(`a pool: slot 0 limited -> cooldown persisted, ONE retry on slot 1, answered (${via})`, async () => {
    const dir = cellDir(POOL_AB);
    const { calls, res, resetEpochS } = await request(dir, { [TOK_A]: "limit" }, { stream });
    assert.deepEqual(calls.map((c) => c.token), [TOK_A, TOK_B]);
    assert.equal(res.statusCode, 200);
    assert.equal(calls[1].resume, undefined);
    assert.ok(calls[1].sessionId && calls[1].sessionId !== calls[0].sessionId,
      "a new-session rotation must not reuse the limited attempt's session id (the CLI refuses it)");
    const state = loadPoolState(dir, () => {});
    assert.equal(state["secondary-setup-token"].until, resetEpochS * 1000);
    assert.equal(state["secondary-setup-token"].fingerprint, fingerprintOf(TOK_A));
    assert.equal(statSync(join(dir, TOKEN_POOL_STATE_FILE)).mode & 0o777, 0o600);

    // The NEXT request goes straight to slot 1: no request is spent on a
    // token known to be limited.
    const again = await request(dir, { [TOK_A]: "limit" }, { stream });
    assert.deepEqual(again.calls.map((c) => c.token), [TOK_B]);
    assert.equal(again.res.statusCode, 200);
  });
}

test("a pool: every token limited -> typed 429 with the earliest reset, then no SDK call at all", async () => {
  const dir = cellDir(POOL_AB);
  const { calls, res, resetEpochS } = await request(dir, { [TOK_A]: "limit", [TOK_B]: "limit" });
  assert.deepEqual(calls.map((c) => c.token), [TOK_A, TOK_B], "one rotation, never a third attempt");
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers["x-should-retry"], "false");
  const body = JSON.parse(res.body);
  assert.equal(body.error.type, POOL_EXHAUSTED_TYPE);
  assert.equal(body.error.code, POOL_EXHAUSTED_TYPE);
  assert.equal(body.error.reset_at, new Date(resetEpochS * 1000).toISOString());
  assert.equal(
    body.error.message,
    `token_pool_exhausted: every model token of this cell is cooling down; reset at ${body.error.reset_at}.`,
  );

  const again = await request(dir, { [TOK_A]: "limit", [TOK_B]: "limit" });
  assert.equal(again.calls.length, 0, "a cell whose every token is cooling must not call the model (no retry storm)");
  assert.equal(again.res.statusCode, 429);
  assert.equal(JSON.parse(again.res.body).error.reset_at, new Date(resetEpochS * 1000).toISOString());
});

test("a pool: the earliest reset of two different cooldowns is the one reported", async () => {
  const dir = cellDir(POOL_AB);
  const now = Date.now();
  savePoolState(dir, {
    "secondary-setup-token": { until: now + 5 * 3_600_000, fingerprint: fingerprintOf(TOK_A), reason: "seven_day" },
    "cell-pool-setup-token-1": { until: now + 2 * 3_600_000, fingerprint: fingerprintOf(TOK_B), reason: "five_hour" },
  }, now);
  const { calls, res } = await request(dir, {});
  assert.equal(calls.length, 0);
  assert.equal(JSON.parse(res.body).error.reset_at, new Date(now + 2 * 3_600_000).toISOString());
});

test("a pool of three: two limits in one request -> 502, the third slot is left for the next request", async () => {
  const dir = cellDir(POOL_ABC);
  const { calls, res } = await request(dir, { [TOK_A]: "limit", [TOK_B]: "limit" });
  assert.deepEqual(calls.map((c) => c.token), [TOK_A, TOK_B]);
  assert.equal(res.statusCode, 502);
  const next = await request(dir, { [TOK_A]: "limit", [TOK_B]: "limit" });
  assert.deepEqual(next.calls.map((c) => c.token), [TOK_C]);
  assert.equal(next.res.statusCode, 200);
});

test("a pool: a limit AFTER a tool call records the cooldown but is never retried", async () => {
  const dir = cellDir(POOL_AB);
  const { calls, res } = await request(dir, { [TOK_A]: "tool-then-limit" });
  assert.deepEqual(calls.map((c) => c.token), [TOK_A], "the turn called a tool; running it again could write twice (app#318)");
  assert.equal(res.statusCode, 502);
  assert.equal(res.headers["x-should-retry"], "false");
  assert.ok(loadPoolState(dir, () => {})["secondary-setup-token"], "the token is limited regardless; the cooldown must stick");
});

test("a pool: the rotation happens even with maxRetries 0 and is not doubled by maxRetries 2", async () => {
  const dir = cellDir(POOL_ABC);
  const { calls } = await request(dir, { [TOK_A]: "limit", [TOK_B]: "limit", [TOK_C]: "limit" }, { bridgeConfig: { ...config, maxRetries: 2 } });
  assert.deepEqual(calls.map((c) => c.token), [TOK_A, TOK_B], "a limit is not a transient error: one rotation, no backoff retries");
});

test("a pool: a text-only session limit on a resumed turn keeps the session and rotates", async () => {
  const dir = cellDir(POOL_AB);
  const { calls, res, sessionStore } = await request(dir, { [TOK_A]: "limit-text" }, { resume: "sdk-session-7" });
  assert.deepEqual(calls.map((c) => [c.token, c.resume]), [[TOK_A, "sdk-session-7"], [TOK_B, "sdk-session-7"]],
    "the rotation resumes the SAME conversation; a limit is never read as a stale session");
  assert.equal(res.statusCode, 200);
  // The text's reset is parsed against the real clock, so only the property
  // is asserted here; the exact instant is pinned with a fixed clock above.
  const cooled = loadPoolState(dir, () => {})["secondary-setup-token"];
  assert.ok(cooled && cooled.until > Date.now());
  assert.equal(sessionStore.getSessionId("conv-1"), "s-1");
});

test("a pool: an unusable pool file falls back to the cell credential", async () => {
  const dir = cellDir("[]");
  const { calls, res } = await request(dir, {});
  assert.equal(calls[0].hasEnv, false);
  assert.equal(res.statusCode, 200);
});

test("a pool: the rotation runs at once, without the transient backoff", async () => {
  const dir = cellDir(POOL_AB);
  const t0 = Date.now();
  const { calls, res } = await request(dir, { [TOK_A]: "limit" }, { bridgeConfig: { ...config, maxRetries: 2 } });
  assert.deepEqual(calls.map((c) => c.token), [TOK_A, TOK_B]);
  assert.equal(res.statusCode, 200);
  assert.ok(Date.now() - t0 < 800, `the rotation waited ${Date.now() - t0} ms; the transient backoff is 1000 ms`);
});

test("a pool (streaming): a limit AFTER answer text streamed is not retried but still cools the token", async () => {
  const dir = cellDir(POOL_AB);
  const { calls, res } = await request(dir, { [TOK_A]: "text-then-limit" }, { stream: true });
  assert.deepEqual(calls.map((c) => c.token), [TOK_A]);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /"error"/);
  assert.ok(loadPoolState(dir, () => {})["secondary-setup-token"], "the late limit left no cooldown");
  const next = await request(dir, {});
  assert.deepEqual(next.calls.map((c) => c.token), [TOK_B]);
});

test("a pool: a cooldown that cannot be persisted still holds for the rest of the request", async (t) => {
  if (process.getuid?.() === 0) t.skip("root ignores the directory mode; the arm needs an unwritable directory");
  const dir = cellDir(POOL_AB);
  chmodSync(dir, 0o500);
  try {
    const { calls, res, logs } = await request(dir, { [TOK_A]: "limit", [TOK_B]: "limit" });
    assert.deepEqual(calls.map((c) => c.token), [TOK_A, TOK_B]);
    assert.ok(logs.some((l) => l.includes("cannot persist")), "precondition: the save really failed");
    assert.equal(res.statusCode, 429, "slot 0's in-memory cooldown was lost, so the all-cooling answer did not fire");
    assert.equal(JSON.parse(res.body).error.type, POOL_EXHAUSTED_TYPE);
  } finally {
    chmodSync(dir, 0o700);
  }
});

// ── The exhausted message: a cross-repo contract (infra#436 item 5) ──
//
// OpenClaw 2026.7.1-beta.5 (the cell image's pin) drops `type`, `code` and
// `reset_at` from this 429 and forwards only `error.message`, and only
// because it contains the hint word `reset`. The Booqi cell reads the message
// back in booqi-app/app `apps/cell/src/openclaw.ts` (`poolExhaustedFrom`,
// pinned by `apps/cell/test/pool-exhausted.test.ts`, app#896). The literal
// below is byte for byte the runner part of that test's `BETA5_MARKER`
// fixture. Changing it means changing the app parser and its test together.

test("the exhausted body: the exact message the app cell parser reads, with type, code and reset_at unchanged", () => {
  const body = poolExhaustedBody(Date.UTC(2026, 11, 26, 16, 0, 0)) as {
    error: Record<string, unknown>;
  };
  assert.deepEqual(body, {
    error: {
      message: "token_pool_exhausted: every model token of this cell is cooling down; reset at 2026-12-26T16:00:00.000Z.",
      type: "token_pool_exhausted",
      code: "token_pool_exhausted",
      reset_at: "2026-12-26T16:00:00.000Z",
    },
  });
});

test("the exhausted message survives OpenClaw beta.5 and the app cell parser's shape (mirrored regexes)", () => {
  const resetAt = "2027-01-02T03:04:05.000Z";
  const message = String((poolExhaustedBody(Date.parse(resetAt)) as { error: Record<string, unknown> }).error.message);
  // Mirrors of booqi-app/app `apps/cell/src/openclaw.ts` at app#896 (8e19a739).
  // A MIRROR, not the source: the app test is the authority; this catches a
  // runner-side drift without a cross-repo checkout.
  const POOL_EXHAUSTED_PREFIX = /^(?:FailoverError:\s*)?(?:\u26a0\ufe0f?\s*)?token_pool_exhausted:/u;
  const ISO_INSTANT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z/g;
  for (const forwarded of [message, `FailoverError: \u26a0\ufe0f ${message}`]) {
    assert.match(forwarded, POOL_EXHAUSTED_PREFIX);
    assert.deepEqual([...forwarded.matchAll(ISO_INSTANT)].map((m) => m[0]), [resetAt], "exactly one instant, the reset");
  }
  // OpenClaw keeps a provider message only with a hint word (`\breset\b` on
  // both measured releases), and caps it at 240 characters.
  assert.match(message, /\breset\b/i);
  assert.ok(message.length < 240, `message is ${message.length} chars`);
});
