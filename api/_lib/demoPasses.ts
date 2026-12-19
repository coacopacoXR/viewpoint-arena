// Demo passes — one expiring, revocable, budgeted password per demo recipient
// (docs/plan/hosted-demo-plan.md "Demo passes").
//
// This is the store behind ACCESS_MODE=passes. It is the only reader and writer
// of the `demo_passes` table, and it reaches that table exactly the way
// lib/ai/settingsStore.ts reaches app_settings: through PostgREST with a
// service-role JWT, because demo_passes has Row Level Security on with no
// policies and no grant to anon or authenticated (docs/supabase-schema.sql). The
// key a browser carries gets NOTHING from it — not a row, not a count.
//
// THREE RULES THIS MODULE EXISTS TO KEEP:
//
//   1. THE PLAINTEXT EXISTS ONCE. `createPass` generates a password, stores its
//      hash and returns the plaintext in the same answer, and there is no second
//      function that can produce it. `DemoPass` — the type every other function
//      here returns — has no field capable of holding either a password or a
//      hash, so a handler cannot serialise one by accident. The one function that
//      does select `password_hash` is `findPassByPassword`, whose whole job is to
//      compare against it, and it returns a `DemoPass` too.
//   2. FAIL CLOSED. Every read answers null when the database is unreachable
//      rather than throwing, and every caller treats null as "not admitted". A
//      demo whose database is down locks people out; it does not let them in.
//      That is the opposite of lib/ai/settingsStore.ts, which falls back to a
//      config default — because that store holds a convenience and this one holds
//      the front door.
//   3. THE BUDGET IS SPENT IN THE DATABASE. `recordAiUse` is one RPC call to
//      demo_pass_use_ai_seconds(), which does `ai_seconds_used = ai_seconds_used
//      + n` in a single UPDATE. PostgREST cannot express that in a PATCH, and a
//      read-modify-write here would lose one of two live-transcript chunks that
//      arrive together — which is how a pass overruns the cap it exists to hold.
//
// SERVER ONLY: imports the service-role minter, whose own guard throws outside
// Node, and lib/ai/__tests__/bundleIsolation.test.ts asserts the browser's
// import graph never reaches this file.

import { randomBytes } from 'node:crypto';
import { postgrestFetch } from './postgrest.ts';
import { hashPassword, verifyPassword } from './accessControl.ts';
import type { TranscriptChunk } from '../../lib/connectors/capture/types.ts';

/** The table this module reads and writes. One row per demo recipient. */
const TABLE = 'demo_passes';

/**
 * The columns every query asks for.
 *
 * Spelled out rather than `select=*` on purpose: `password_hash` is absent from
 * this list, so the only way a hash can arrive in this process is through
 * findPassByPassword, which names it explicitly and is the one function whose
 * job is to compare against it. A column list is a smaller thing to keep honest
 * than a projection on the way out.
 */
const COLUMNS =
  'id,label,created_at,expires_at,revoked_at,ai_seconds_cap,ai_seconds_used,last_used_at';

/**
 * How long `getActivePass` may answer from memory.
 *
 * Every request that reaches a gated endpoint calls it, and a request-per-query
 * against the database would make the room's model downloads and the capture
 * routes depend on postgres being up and fast. 30 s is short enough that
 * revoking a pass still feels immediate to an admin and long enough that a busy
 * demo makes a handful of queries a minute instead of a handful a second.
 *
 * THE COST, STATED BECAUSE IT IS A REAL ONE: revoking or expiring a pass takes
 * up to 30 s to bite on an api instance that has the pass cached, and each api
 * instance has its own cache. `revokePass` and `extendPass` drop the entry from
 * THIS instance's cache, so an admin's own revoke is immediate here and delayed
 * only on siblings. Nothing else in the app depends on that window being zero.
 */
const PASS_CACHE_TTL_MS = 30_000;

/** A demo pass as every caller may see it. No password, and no hash of one. */
export interface DemoPass {
  id: string;
  label: string;
  createdAt: string;
  /** ISO timestamp. Always in the future for a pass `getActivePass` returns. */
  expiresAt: string;
  /** ISO timestamp, or null for a pass that has not been revoked. */
  revokedAt: string | null;
  aiSecondsCap: number;
  aiSecondsUsed: number;
  lastUsedAt: string | null;
}

/** The one answer that carries a plaintext password. See rule 1 above. */
export interface CreatedPass {
  pass: DemoPass;
  /**
   * The generated password, in the clear. Shown to the admin ONCE, by
   * api/admin/passes.ts, under `Cache-Control: no-store`, and never again —
   * only its hash is stored, so nobody can read it back later.
   */
  password: string;
}

interface CacheEntry {
  pass: DemoPass | null;
  /** Date.now() when the entry was written. */
  at: number;
}

const cache = new Map<string, CacheEntry>();

/** Drop every cached pass. Tests, and only tests. */
export function _resetPassCache(): void {
  cache.clear();
}

// ─── Password generation ────────────────────────────────────────────────────
//
// Twelve characters from an alphabet with no ambiguous member, shown as three
// groups of four so it can be read aloud down a phone call without spelling:
// "k7pn-2m4q-xj9v".
//
// The alphabet drops `l` and `o` (indistinguishable from 1 and 0 in most UI
// fonts) and `0` and `1` themselves, leaving exactly 32 symbols — a power of
// two, so `byte & 31` maps a uniform random byte to a uniform random symbol with
// no modulo bias and no rejection sampling. 12 characters of 5 bits is 60 bits of
// entropy: the guessing game is not what protects a pass, but a password this
// strong means it cannot be won at all, and the per-IP rate limit in
// accessControl.ts only has to stop the attempt from being cheap.

const PASSWORD_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const PASSWORD_GROUPS = 3;
const PASSWORD_GROUP_LENGTH = 4;

/** A fresh password. Never logged, never stored, returned once by createPass. */
export function generatePassPassword(): string {
  const bytes = randomBytes(PASSWORD_GROUPS * PASSWORD_GROUP_LENGTH);
  const chars = [...bytes].map((byte) => PASSWORD_ALPHABET[byte & 31] as string);
  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += PASSWORD_GROUP_LENGTH) {
    groups.push(chars.slice(i, i + PASSWORD_GROUP_LENGTH).join(''));
  }
  return groups.join('-');
}

// ─── Row mapping ────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/**
 * A row to a `DemoPass`, or null when the row is not one.
 *
 * Deliberately does not look at `password_hash` even when a query returned it:
 * the destination type has nowhere to put it, which is the point. A row with no
 * usable id is refused rather than half-mapped, because an id-less pass cannot
 * be revoked, extended or billed.
 */
function passOf(row: unknown): DemoPass | null {
  if (!isRecord(row)) return null;
  const id = text(row.id);
  if (id === '') return null;
  return {
    id,
    label: text(row.label),
    createdAt: text(row.created_at),
    expiresAt: text(row.expires_at),
    revokedAt: textOrNull(row.revoked_at),
    aiSecondsCap: count(row.ai_seconds_cap),
    aiSecondsUsed: count(row.ai_seconds_used),
    lastUsedAt: textOrNull(row.last_used_at),
  };
}

async function rows(path: string): Promise<unknown[] | null> {
  const response = await postgrestFetch(path, { method: 'GET' });
  if (response === null || !response.ok) {
    if (response !== null) {
      // The status only. PostgREST's body describes the query and the row, and
      // for findPassByPassword that row carries a hash.
      console.error(`[demoPasses] the database refused the read: ${response.status}`);
    }
    return null;
  }
  try {
    const parsed = (await response.json()) as unknown;
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** `expires_at=gt.<now>` — PostgREST's own comparison against the server clock. */
function notExpiredFilter(now: Date): string {
  return `expires_at=gt.${encodeURIComponent(now.toISOString())}`;
}

/** A pass is active when it has not been revoked and has not expired. */
function isActive(pass: DemoPass, now: number = Date.now()): boolean {
  if (pass.revokedAt !== null) return false;
  const expiresAt = Date.parse(pass.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > now;
}

/** Whole seconds of AI budget this pass has left. Never negative. */
export function aiSecondsLeft(pass: DemoPass): number {
  return Math.max(0, pass.aiSecondsCap - pass.aiSecondsUsed);
}

/**
 * Whether this pass has spent its whole AI budget.
 *
 * The check is `>=`, not `>`: a pass at exactly its cap has no room for the next
 * call, and waiting until it has overrun would bill the provider for the call
 * that put it over.
 */
export function isAiBudgetSpent(pass: DemoPass): boolean {
  return pass.aiSecondsUsed >= pass.aiSecondsCap;
}

// ─── Admin operations ───────────────────────────────────────────────────────

export interface CreatePassInput {
  /** Who this is for — "Acme, Jan 12". Shown in the admin list, never secret. */
  label: string;
  days: number;
  /** The AI budget in MINUTES, as an admin thinks about it. Stored as seconds. */
  aiMinutes: number;
}

/**
 * Make a pass. Returns the pass and its plaintext password, or null when nothing
 * could be stored.
 *
 * The password is generated HERE rather than accepted from the caller: a
 * generated one is 60 bits from the OS CSPRNG and is never in an admin's browser
 * history, a request log or a chat message. Only its hash is written, in the same
 * salted format accessControl.hashPassword produces for the shared front-door
 * password, so one verifier covers both.
 */
export async function createPass(input: CreatePassInput): Promise<CreatedPass | null> {
  const password = generatePassPassword();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + input.days * 24 * 60 * 60 * 1000);

  const response = await postgrestFetch(TABLE, {
    method: 'POST',
    // representation, not minimal: the row's id and created_at are database
    // defaults, and the admin list needs both. The hash this echoes back is
    // dropped by passOf on the way into a DemoPass.
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      label: input.label,
      password_hash: hashPassword(password),
      expires_at: expiresAt.toISOString(),
      ai_seconds_cap: Math.round(input.aiMinutes * 60),
    }),
  });
  if (response === null || !response.ok) {
    if (response !== null) {
      console.error(`[demoPasses] the database refused the new pass: ${response.status}`);
    }
    return null;
  }

  let created: unknown;
  try {
    created = await response.json();
  } catch {
    return null;
  }
  const row = Array.isArray(created) ? created[0] : created;
  const pass = passOf(row);
  if (pass === null) {
    // Stored but unreadable. Reported as a failure rather than answered with a
    // password for a pass the admin cannot see in the list and cannot revoke.
    console.error('[demoPasses] the stored pass could not be read back');
    return null;
  }
  return { pass, password };
}

/** Every pass, newest first, including revoked and expired ones. Null on failure. */
export async function listPasses(): Promise<DemoPass[] | null> {
  const found = await rows(`${TABLE}?select=${COLUMNS}&order=created_at.desc&limit=500`);
  if (found === null) return null;
  const passes: DemoPass[] = [];
  for (const row of found) {
    const pass = passOf(row);
    if (pass !== null) passes.push(pass);
  }
  return passes;
}

/**
 * Revoke a pass: everyone holding its cookie is signed out, within
 * PASS_CACHE_TTL_MS on any api instance that had it cached.
 *
 * Sets `revoked_at` rather than deleting the row, because the row is the record
 * of what a demo was allowed to spend — `ai_seconds_used` is the bill, and
 * deleting it would erase the number the cap exists to keep.
 *
 * True when the row was written. A pass that does not exist answers false.
 */
export async function revokePass(id: string): Promise<boolean> {
  const response = await postgrestFetch(`${TABLE}?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ revoked_at: new Date().toISOString() }),
  });
  if (response === null) return false;
  if (!response.ok) {
    console.error(`[demoPasses] the database refused the revoke: ${response.status}`);
    return false;
  }
  cache.delete(id);
  return true;
}

/**
 * Push a pass's expiry out by `days`.
 *
 * Measured from the LATER of now and the current expiry, so extending a live
 * pass adds to what it has left and extending one that already lapsed gives it
 * `days` from now rather than a date still in the past. Two round trips, and that
 * is fine: this is an admin clicking a button, not a hot path, and the worst case
 * if two admins extend the same pass at once is that the second one's date wins.
 *
 * Returns the pass as it now stands, or null.
 */
export async function extendPass(id: string, days: number): Promise<DemoPass | null> {
  const existing = await rows(`${TABLE}?id=eq.${encodeURIComponent(id)}&select=${COLUMNS}&limit=1`);
  const current = existing === null ? null : passOf(existing[0]);
  if (current === null) return null;

  const now = Date.now();
  const currentExpiry = Date.parse(current.expiresAt);
  const from = Number.isFinite(currentExpiry) && currentExpiry > now ? currentExpiry : now;
  const expiresAt = new Date(from + days * 24 * 60 * 60 * 1000);

  const response = await postgrestFetch(`${TABLE}?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ expires_at: expiresAt.toISOString() }),
  });
  if (response === null || !response.ok) {
    if (response !== null) {
      console.error(`[demoPasses] the database refused the extension: ${response.status}`);
    }
    return null;
  }
  cache.delete(id);
  return { ...current, expiresAt: expiresAt.toISOString() };
}

// ─── The two reads the gate itself makes ────────────────────────────────────

/**
 * The active pass this password belongs to, or null.
 *
 * THE WHOLE LOGIN. It asks the database for every pass that is neither revoked
 * nor expired and compares the candidate against each one with accessControl's
 * timingSafeEqual verifier — a hash cannot be looked up by value because its salt
 * is per-row and random, which is the property that makes two passes with the
 * same password store different hashes.
 *
 * That is a scan, and it is the right cost here: a demo has tens of live passes,
 * the query returns only those, and accessControl's per-IP rate limit plus its
 * wrong-password delay already bound how often anyone can run it.
 *
 * The loop does not stop at the first match. Short-circuiting would make the
 * time taken depend on where in the list the pass sits, which is a (small, and
 * over a network useless) oracle for how many passes exist. Comparing every row
 * costs one HMAC over a handful of rows and tells an attacker nothing at all.
 */
export async function findPassByPassword(password: string): Promise<DemoPass | null> {
  if (password === '') return null;
  const now = new Date();
  // The ONE query in this module that asks for password_hash. See rule 1.
  const found = await rows(
    `${TABLE}?revoked_at=is.null&${notExpiredFilter(now)}` +
      `&select=id,password_hash,${COLUMNS}&limit=500`,
  );
  if (found === null) return null;

  let match: DemoPass | null = null;
  for (const row of found) {
    if (!isRecord(row)) continue;
    const stored = text(row.password_hash);
    if (stored === '') continue;
    if (verifyPassword(password, stored)) {
      match = passOf(row);
    }
  }
  return match;
}

/**
 * The active pass with this id, or null — from a cache no older than
 * PASS_CACHE_TTL_MS.
 *
 * This is what turns a `vp_pass` cookie back into a pass on every gated request,
 * so it is the reason revocation is not instant: see the comment on
 * PASS_CACHE_TTL_MS. A miss is cached too, because a cookie for a deleted pass
 * would otherwise be one database query per request for as long as the browser
 * keeps sending it.
 */
export async function getActivePass(id: string): Promise<DemoPass | null> {
  if (id === '') return null;
  const now = Date.now();

  const cached = cache.get(id);
  if (cached !== undefined && now - cached.at < PASS_CACHE_TTL_MS) {
    // Re-checked against the clock rather than trusted: a cached pass that
    // expires while it sits in the map must stop being honoured at its own
    // expiry, not at the end of the cache window.
    return cached.pass !== null && isActive(cached.pass, now) ? cached.pass : null;
  }

  const found = await rows(
    `${TABLE}?id=eq.${encodeURIComponent(id)}&revoked_at=is.null` +
      `&${notExpiredFilter(new Date(now))}&select=${COLUMNS}&limit=1`,
  );
  const pass = found === null ? null : passOf(found[0]);
  // A database failure is NOT cached: it would pin every visitor out for 30 s
  // after one blip, and a retry on the next request costs one query.
  if (found !== null) cache.set(id, { pass, at: now });
  return pass;
}

/**
 * Spend `seconds` of a pass's AI budget. Answers the new total, or null when the
 * write did not land.
 *
 * One RPC call, so the increment happens inside the database in a single UPDATE
 * (see rule 3). Returns null — never throws — for a pass that has gone or a
 * database that has: the AI call this is accounting for has already been made and
 * already cost the money, so failing the user's transcription over a bookkeeping
 * write would charge them twice.
 */
export async function recordAiUse(id: string, seconds: number): Promise<number | null> {
  const whole = Math.round(seconds);
  if (!Number.isFinite(whole) || whole <= 0) return null;

  const response = await postgrestFetch('rpc/demo_pass_use_ai_seconds', {
    method: 'POST',
    body: JSON.stringify({ p_id: id, p_seconds: whole }),
  });
  if (response === null || !response.ok) {
    if (response !== null) {
      console.error(`[demoPasses] the AI usage write was refused: ${response.status}`);
    }
    return null;
  }
  try {
    const parsed = (await response.json()) as unknown;
    return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// ─── What a transcription costs ─────────────────────────────────────────────

/**
 * Bytes-per-second assumed when a provider returns no usable timings.
 *
 * Chrome's MediaRecorder encodes audio-only webm/opus at roughly 32 kbit/s, so
 * about 4 000 bytes is a second of speech. Used ONLY as a fallback: the
 * transcript's own `endMs` is the provider's answer about the audio it was given
 * and wins whenever it is non-zero. A wrong constant mis-bills a pass by seconds,
 * which is acceptable because the cap is a budget guard — "this demo has had its
 * two hours" — and not a meter anybody is invoiced from.
 */
const AUDIO_BYTES_PER_SECOND = 4_000;

/**
 * How many seconds of AI budget a transcription just used.
 *
 * lib/ai/router.ts's transcription answer is `{ transcript }` and carries no
 * duration field, so the duration is read off the transcript itself: the largest
 * `endMs` is how far into the audio the last recognised word ended, which is the
 * provider's own measure of the stretch it was asked about. A provider that
 * answers `{ text }` with no segments produces chunks whose timings are all zero
 * (the router's parseBuiltinTranscript defaults them), and then the upload's byte
 * size is the only evidence left — see AUDIO_BYTES_PER_SECOND.
 *
 * Rounded up, and never negative: a half-second of speech is still a call that
 * was billed, and a pass should not be able to accumulate free fractions.
 */
export function transcribedSeconds(transcript: TranscriptChunk[], audioBytes: number): number {
  let endMs = 0;
  for (const chunk of transcript) {
    if (typeof chunk?.endMs === 'number' && Number.isFinite(chunk.endMs)) {
      endMs = Math.max(endMs, chunk.endMs);
    }
  }
  if (endMs > 0) return Math.ceil(endMs / 1000);

  const bytes = typeof audioBytes === 'number' && Number.isFinite(audioBytes) ? audioBytes : 0;
  return bytes > 0 ? Math.ceil(bytes / AUDIO_BYTES_PER_SECOND) : 0;
}

/**
 * What one LLM call costs a pass, in seconds of AI budget.
 *
 * Extraction and summary carry no audio, so there is nothing to measure — but
 * they are the expensive half of the bill, and charging them nothing would let a
 * client that has typed its own transcript run unlimited model calls against a
 * pass whose cap only ever counted microphone seconds. A fixed number is the
 * honest answer: 15 s is about what a card extraction or a set of minutes takes
 * on the providers the demo is configured with, so a pass's "120 minutes" reads
 * as roughly what it buys.
 */
export const LLM_CALL_SECONDS = 15;
