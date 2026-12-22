/**
 * Token pool rotation for a Booqi cell (booqi-app/infra#436 slice 3b).
 *
 * Fleet (infra#436 slice 3a) writes `token-pool.json` into a cell's
 * `CLAUDE_CONFIG_DIR` when the cell's class has two or more setup tokens: an
 * ordered JSON list of `{label, accessToken}` entries, mode 0600, owned by the
 * cell uid. `.credentials.json` beside it stays slot 0.
 *
 * This module is the runner half:
 *
 *  - before each request the bridge picks the first pool entry that is not
 *    cooling down and hands its token to the SDK's CLI subprocess as
 *    `CLAUDE_CODE_OAUTH_TOKEN` through the SDK's `env` option. That variable
 *    takes precedence over `.credentials.json` in the bundled CLI (measured on
 *    @anthropic-ai/claude-agent-sdk 0.3.263 with fake tokens and a local mock
 *    API: with both present, the request carried the environment token). No
 *    file the CLI reads is rewritten, so Fleet's slot-0 credential is never
 *    touched by the runner;
 *  - on a session or weekly limit the label is put on cooldown until the
 *    reset time, persisted in `token-pool-state.json` beside the pool;
 *  - when every entry is cooling down the bridge answers with a typed error
 *    that carries the earliest reset time.
 *
 * WITHOUT A POOL FILE NOTHING HERE RUNS: `loadTokenPool` answers `null`, the
 * bridge sets no `env` option and the request is exactly today's.
 *
 * Token VALUES never leave this module except as the `env` value handed to the
 * SDK. Log lines and the state file name a token by label and by a sha256
 * prefix only.
 *
 * Dependency-free (node built-ins only), like `bridge-config.ts`, so the
 * hermetic unit suite can load it.
 */

import { closeSync, constants as fsc, fchmodSync, fstatSync, fsyncSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";

export const TOKEN_POOL_FILE = "token-pool.json";
export const TOKEN_POOL_STATE_FILE = "token-pool-state.json";

/** A cooldown whose reset time cannot be read lasts this long. */
export const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;
/**
 * A parsed reset time further out than this is not believed and the default
 * applies. Anthropic's longest window is seven days; the margin absorbs clock
 * skew. A far-future value (a parse error, a hostile state file) must not
 * bench a token for months.
 */
export const MAX_COOLDOWN_MS = 8 * 24 * 60 * 60 * 1000;
/**
 * A pool label must look like a Fleet label (`secondary-setup-token`,
 * `cell-pool-setup-token-1`, ...). Labels are LOGGED, so a pool whose label
 * field holds anything else -- a token pasted into the wrong key, a newline
 * that would forge a log line -- is refused before any label is printed.
 */
const LABEL_SHAPE = /^[A-Za-z0-9._-]{1,64}$/;
/** Files larger than this are refused unread. A pool of ten tokens is ~2 KB. */
const MAX_FILE_BYTES = 64 * 1024;

export interface PoolEntry {
  label: string;
  /** NEVER logged, never written anywhere but the SDK `env` option. */
  accessToken: string;
  /** sha256 prefix of the token, for logs and the state file. */
  fingerprint: string;
}

export interface Cooldown {
  /** Epoch milliseconds. */
  until: number;
  fingerprint: string;
  reason: string;
}

export type PoolState = Record<string, Cooldown>;

export interface TokenPool {
  dir: string;
  entries: PoolEntry[];
}

/** sha256 prefix of a token. Ten hex characters, as infra#436 uses. */
export function fingerprintOf(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 10);
}

/**
 * Read a small file through an `O_NOFOLLOW | O_NONBLOCK` descriptor and check
 * the DESCRIPTOR, not the path: a regular file, one hard link, no group or
 * other permission bits. `O_NONBLOCK` keeps a FIFO planted at the path from
 * hanging the request (infra#440 review, NIT-3); `O_NOFOLLOW` refuses a
 * symlink; checking `fstat` of the open descriptor leaves no window between
 * the check and the read.
 *
 * Answers `null` when the file does not exist; throws a value-free reason
 * otherwise.
 */
function readPrivateFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    if (err?.code === "ELOOP") throw new Error("is a symlink");
    throw new Error(`cannot be opened (${String(err?.code ?? "error")})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("is not a regular file");
    if (st.nlink !== 1) throw new Error(`has ${st.nlink} hard links`);
    if ((st.mode & 0o077) !== 0) throw new Error(`has mode ${(st.mode & 0o777).toString(8)}, not 0600`);
    if (st.size > MAX_FILE_BYTES) throw new Error(`is larger than ${MAX_FILE_BYTES} bytes`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * The cell's token pool, or `null` when there is none.
 *
 * `null` for: no directory configured, no pool file. A pool file that exists
 * but is unusable (a symlink, wrong mode, not a list, a duplicate label, an
 * entry without a token) is ALSO `null`, with one log line naming the reason
 * and no value: the cell then runs on `.credentials.json`, which Fleet keeps
 * as slot 0 -- exactly today's behaviour. A malformed pool never makes the
 * runner pick a token by guesswork.
 */
export function loadTokenPool(dir: string | undefined, log: (m: string) => void): TokenPool | null {
  if (!dir) return null;
  const path = join(dir, TOKEN_POOL_FILE);
  let text: string | null;
  try {
    text = readPrivateFile(path);
  } catch (err: any) {
    log(`Claude Runner token pool: ${path} ${err.message}; ignoring the pool and using the cell credential (infra#436)`);
    return null;
  }
  if (text === null) return null;
  const reason = (r: string) => {
    log(`Claude Runner token pool: ${path} ${r}; ignoring the pool and using the cell credential (infra#436)`);
    return null;
  };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return reason("is not JSON");
  }
  if (!Array.isArray(doc) || doc.length === 0) return reason("is not a non-empty JSON list");
  const entries: PoolEntry[] = [];
  const labels = new Set<string>();
  for (const [i, e] of doc.entries()) {
    const label = (e as any)?.label;
    const token = (e as any)?.accessToken;
    if (typeof label !== "string" || label.trim() === "") return reason(`entry ${i} has no label`);
    // Checked before the label is ever printed (the duplicate message below).
    if (!LABEL_SHAPE.test(label)) return reason(`entry ${i} has a label that is not of the form [A-Za-z0-9._-]{1,64}`);
    if (typeof token !== "string" || token.trim() === "") return reason(`entry ${i} has no accessToken`);
    if (labels.has(label)) return reason(`has the label '${label}' twice`);
    labels.add(label);
    entries.push({ label, accessToken: token.trim(), fingerprint: fingerprintOf(token.trim()) });
  }
  return { dir, entries };
}

/**
 * The persisted cooldowns. A missing, unreadable or malformed state file is an
 * empty state (logged when it is not merely missing): the worst outcome is one
 * request on a limited token, which then records the cooldown again.
 */
export function loadPoolState(dir: string, log: (m: string) => void, now: number = Date.now()): PoolState {
  const path = join(dir, TOKEN_POOL_STATE_FILE);
  let text: string | null;
  try {
    text = readPrivateFile(path);
  } catch (err: any) {
    log(`Claude Runner token pool: ${path} ${err.message}; treating every token as available (infra#436)`);
    return {};
  }
  if (text === null) return {};
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch {
    log(`Claude Runner token pool: ${path} is not JSON; treating every token as available (infra#436)`);
    return {};
  }
  const out: PoolState = {};
  const cooldowns = doc?.cooldowns;
  if (cooldowns && typeof cooldowns === "object" && !Array.isArray(cooldowns)) {
    for (const [label, c] of Object.entries(cooldowns as Record<string, any>)) {
      const until = Date.parse(String(c?.until));
      if (!Number.isFinite(until) || typeof c?.fingerprint !== "string") continue;
      // The same cap as on write, applied on READ too: a state file the cell
      // can write (or a clock jump) must not bench a token for years. A
      // dropped entry costs at most one request on that token, which then
      // records a fresh, capped cooldown.
      if (until - now > MAX_COOLDOWN_MS) continue;
      out[label] = { until, fingerprint: c.fingerprint, reason: typeof c?.reason === "string" ? c.reason : "limit" };
    }
  }
  return out;
}

/**
 * Persist the cooldowns: expired ones are dropped, the rest written to a fresh
 * `O_CREAT | O_EXCL | O_NOFOLLOW` temporary file (mode 0600 from creation,
 * `fchmod` on the descriptor anyway against an odd umask), fsynced, then
 * `rename`d over the state file. `rename` replaces a symlink planted at the
 * destination instead of following it, so no write ever goes through a link,
 * and a reader never sees a half-written file.
 */
export function savePoolState(dir: string, state: PoolState, now: number): void {
  const path = join(dir, TOKEN_POOL_STATE_FILE);
  const tmp = join(dir, `.${TOKEN_POOL_STATE_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const cooldowns: Record<string, { until: string; fingerprint: string; reason: string }> = {};
  for (const [label, c] of Object.entries(state)) {
    if (c.until > now) cooldowns[label] = { until: new Date(c.until).toISOString(), fingerprint: c.fingerprint, reason: c.reason };
  }
  const body = `${JSON.stringify({ version: 1, cooldowns }, null, 2)}\n`;
  const fd = openSync(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
  try {
    try {
      // fchmod on the descriptor: never a path, so never a link target.
      fchmodSync(fd, 0o600);
      writeSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

/** Whether `entry` is cooling down at `now`. A cooldown of an older token under the same label does not count. */
export function isCooling(entry: PoolEntry, state: PoolState, now: number): boolean {
  const c = state[entry.label];
  return !!c && c.fingerprint === entry.fingerprint && c.until > now;
}

export type Selection =
  | { kind: "token"; entry: PoolEntry; index: number }
  | { kind: "exhausted"; earliestReset: number };

/**
 * The first entry, in pool order, that is not cooling down -- skipping any
 * label in `exclude` -- or, when there is none, the earliest reset time among
 * the cooling entries.
 */
export function selectToken(pool: TokenPool, state: PoolState, now: number, exclude: ReadonlySet<string> = new Set()): Selection {
  let earliest = Number.POSITIVE_INFINITY;
  for (const [index, entry] of pool.entries.entries()) {
    if (exclude.has(entry.label)) continue;
    if (!isCooling(entry, state, now)) return { kind: "token", entry, index };
  }
  for (const entry of pool.entries) {
    const c = state[entry.label];
    if (c && c.fingerprint === entry.fingerprint && c.until > now) earliest = Math.min(earliest, c.until);
  }
  // Every entry excluded but none cooling (cannot happen with one retry over a
  // pool of >= 2, kept total anyway): the default cooldown from now.
  if (!Number.isFinite(earliest)) earliest = now + DEFAULT_COOLDOWN_MS;
  return { kind: "exhausted", earliestReset: earliest };
}

// ── Recognising a limit ─────────────────────────────────────────────

/**
 * What the SDK said about limits during one attempt. Filled from the message
 * STRUCTURE by `observeLimitSignal`; the error text is only a fallback.
 */
export interface LimitSignals {
  /** A `rate_limit_event` with `status: "rejected"`. */
  rejected: boolean;
  /** `rate_limit_info.resetsAt` of that event, epoch SECONDS. */
  resetsAt?: number;
  rateLimitType?: string;
  /** An assistant message with `error: "rate_limit"`. */
  assistantRateLimit: boolean;
}

export function newLimitSignals(): LimitSignals {
  return { rejected: false, assistantRateLimit: false };
}

/**
 * Record what an SDK message says about limits. Measured on SDK 0.3.263
 * against a mock API answering 429 with `anthropic-ratelimit-unified-status:
 * rejected`: the stream carries `{type: "rate_limit_event", rate_limit_info:
 * {status: "rejected", resetsAt: <epoch s>, rateLimitType: "seven_day"}}`, then
 * an assistant message with `error: "rate_limit"` and the text
 * `You've hit your limit · resets Dec 25, 4pm (Europe/Brussels)`, then a
 * `result` with `is_error: true` and that text.
 */
export function observeLimitSignal(msg: unknown, s: LimitSignals): void {
  const m = msg as any;
  if (m?.type === "rate_limit_event" && m.rate_limit_info?.status === "rejected") {
    s.rejected = true;
    if (typeof m.rate_limit_info.resetsAt === "number" && Number.isFinite(m.rate_limit_info.resetsAt)) {
      s.resetsAt = m.rate_limit_info.resetsAt;
    }
    if (typeof m.rate_limit_info.rateLimitType === "string") s.rateLimitType = m.rate_limit_info.rateLimitType;
  }
  if (m?.type === "assistant" && m.error === "rate_limit") s.assistantRateLimit = true;
}

/** The limit wording of the CLI ("You've hit your limit", "... your weekly limit", "... session limit"). */
const LIMIT_TEXT = /\bhit your (?:[a-z0-9-]+ )?limit\b|\busage limit reached\b|\bAPI Error: 429\b/i;

export interface LimitVerdict {
  /** Epoch milliseconds the token may be used again. */
  resetAt: number;
  /** `true` when `resetAt` came from the SDK or the text, `false` when it is the default. */
  parsed: boolean;
  reason: string;
}

/**
 * Whether a failed attempt was a session or weekly limit, and until when.
 * `null` when it was not a limit at all (the existing error handling then
 * applies unchanged).
 *
 * The structured signal wins. The text is read only when the SDK sent no
 * structured one, and a reset time is believed only when it lies in the
 * future and within `MAX_COOLDOWN_MS`; otherwise `DEFAULT_COOLDOWN_MS` from
 * now.
 */
export function classifyLimit(signals: LimitSignals, errorText: string, now: number): LimitVerdict | null {
  const textHit = LIMIT_TEXT.test(errorText);
  if (!signals.rejected && !signals.assistantRateLimit && !textHit) return null;
  const reason = signals.rateLimitType ?? (signals.rejected || signals.assistantRateLimit ? "rate_limit" : "limit_text");
  const plausible = (t: number | undefined): t is number =>
    t !== undefined && Number.isFinite(t) && t > now && t - now <= MAX_COOLDOWN_MS;
  const fromEvent = signals.resetsAt !== undefined ? signals.resetsAt * 1000 : undefined;
  if (plausible(fromEvent)) return { resetAt: fromEvent, parsed: true, reason };
  const fromText = parseResetText(errorText, now);
  if (plausible(fromText)) return { resetAt: fromText, parsed: true, reason };
  return { resetAt: now + DEFAULT_COOLDOWN_MS, parsed: false, reason };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Parse the CLI's reset wording: `resets Dec 25, 4pm (Europe/Brussels)`,
 * `resets 4:30pm (Europe/Brussels)`. The zone in parentheses is required (an
 * IANA name the runtime knows); without it the wall-clock time is ambiguous and
 * `undefined` is returned, so the default cooldown applies. A date without a
 * year is the next such date: this year's, or next year's if this year's is
 * more than a day in the past. A time without a date is the next such time.
 */
export function parseResetText(text: string, now: number): number | undefined {
  const m = /\bresets\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\)/i.exec(text);
  if (!m) return undefined;
  const [, mon, day, hh, mm, ampm, zone] = m;
  let hour = Number(hh) % 12;
  if (ampm.toLowerCase() === "pm") hour += 12;
  const minute = mm ? Number(mm) : 0;
  if (minute > 59 || Number(hh) < 1 || Number(hh) > 12) return undefined;
  let parts: { y: number; mo: number; d: number };
  try {
    parts = zonedParts(now, zone);
  } catch {
    return undefined;
  }
  if (mon) {
    const mo = MONTHS.indexOf(mon.toLowerCase());
    const d = Number(day);
    if (mo < 0 || d < 1 || d > 31) return undefined;
    let t = zonedToUtc(parts.y, mo, d, hour, minute, zone);
    if (t < now - 24 * 3600 * 1000) t = zonedToUtc(parts.y + 1, mo, d, hour, minute, zone);
    return t;
  }
  let t = zonedToUtc(parts.y, parts.mo, parts.d, hour, minute, zone);
  if (t <= now) t = zonedToUtc(parts.y, parts.mo, parts.d + 1, hour, minute, zone);
  return t;
}

/** Calendar date of `t` in `zone`. Throws on an unknown zone. */
function zonedParts(t: number, zone: string): { y: number; mo: number; d: number } {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month) - 1, d: Number(p.day) };
}

/** Offset of `zone` from UTC at instant `t`, in milliseconds. */
function zoneOffset(t: number, zone: string): number {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** The UTC instant of a wall-clock time in `zone` (two passes settle a DST edge). */
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, zone: string): number {
  const wall = Date.UTC(y, mo, d, h, mi);
  let t = wall - zoneOffset(wall, zone);
  t = wall - zoneOffset(t, zone);
  return t;
}

// ── The typed error ────────────────────────────────────────────────

/** `error.type` and `error.code` of the all-tokens-cooling answer. Machine-readable; infra#436 item 5 reads it. */
export const POOL_EXHAUSTED_TYPE = "token_pool_exhausted";

/**
 * `error.message` of the all-tokens-cooling answer, for the earliest reset
 * `resetAt` (a `Date.prototype.toISOString()` value).
 *
 * CROSS-REPO CONTRACT (infra#436 item 5). The exact wording is load-bearing,
 * not cosmetic. OpenClaw 2026.7.1-beta.5 (the Booqi cell image's pin) turns
 * this 429 into a `FailoverError` WITHOUT a code and without `reset_at`; the
 * provider message survives only when it contains one of OpenClaw's hint
 * words, and `reset` is one. The cell then reads the message back in
 * booqi-app/app `apps/cell/src/openclaw.ts` (`poolExhaustedFrom`, the
 * `POOL_EXHAUSTED_PREFIX` and `ISO_INSTANT` regexes, pinned by
 * `apps/cell/test/pool-exhausted.test.ts`, merged in app#896). That parser
 * needs:
 *  - the message to START with `token_pool_exhausted:` (the marker; OpenClaw
 *    may prepend `FailoverError: ` and `⚠️ `, nothing else);
 *  - exactly ONE ISO 8601 UTC instant, seconds required, `Z` required;
 *  - the word `reset`, so OpenClaw keeps the message at all.
 * Changing a byte here means changing that parser and its test in the same
 * breath. `test/token-pool.test.ts` pins the literal.
 */
export function poolExhaustedMessage(resetAt: string): string {
  return `${POOL_EXHAUSTED_TYPE}: every model token of this cell is cooling down; reset at ${resetAt}.`;
}

/** The JSON body of the all-tokens-cooling answer. No token, no label. */
export function poolExhaustedBody(earliestReset: number): Record<string, unknown> {
  const resetAt = new Date(earliestReset).toISOString();
  return {
    error: {
      message: poolExhaustedMessage(resetAt),
      type: POOL_EXHAUSTED_TYPE,
      code: POOL_EXHAUSTED_TYPE,
      reset_at: resetAt,
    },
  };
}
