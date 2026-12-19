// Shared helpers for the optional front-door password and admin passphrase
// (docs/plan/11-accounts-and-admin.md §M). Two secrets, both empty by default,
// stored as salted SHA-256 hashes in .env. When the hash is empty the
// corresponding gate is disabled and every request is treated as unlocked —
// that is exactly the pre-existing behaviour, so no install locks itself out.
//
// Hashing: <salt>:<sha256(salt + password)>. A COLON, not a '$': these values
// live in .env, and Docker Compose interpolates '$' there — a '$'-separated
// hash reached the container with the separator eaten and every password was
// refused (found live 2026-09-23). Legacy '$' values are still parsed.
// The salt is 16 hex chars from the
// OS CSPRNG. The hash is stored, never the password — a leaked .env gives an
// attacker a hash to crack offline rather than the password itself, and the
// salt ensures two installs with the same password produce different hashes.
//
// Cookie tokens: HMAC-SHA256 keyed with the stored hash over a fixed label.
// The server recomputes the same HMAC to verify; the cookie value reveals
// neither the password nor the hash. Rotating the password changes the hash
// and invalidates every outstanding cookie.

import { createHmac, createHash, timingSafeEqual, randomBytes } from 'node:crypto';

export interface HashedSecret {
  salt: string;
  hash: string;
}

const SALT_BYTES = 8;
const HASH_ALGO = 'sha256';

/**
 * Hash a password with a fresh salt. Returns the "<salt>:<hash>" string that
 * goes into .env. Matches the openssl command install.sh uses, so the two
 * agree for the same input.
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const hash = createHash(HASH_ALGO).update(salt + password).digest('hex');
  return `${salt}:${hash}`;
}

/**
 * Parse a stored "<salt>:<hash>" value ('$' also accepted, see above).
 * Returns null when the value is empty
 * or malformed — empty means the gate is disabled.
 */
export function parseStoredHash(value: string | undefined): HashedSecret | null {
  if (!value) return null;
  const idx = value.includes(':') ? value.indexOf(':') : value.indexOf('$');
  if (idx < 1 || idx >= value.length - 1) return null;
  return { salt: value.slice(0, idx), hash: value.slice(idx + 1) };
}

/**
 * Verify a candidate password against a stored "<salt>:<hash>". Uses
 * timingSafeEqual so a wrong password does not return faster than a right one.
 */
export function verifyPassword(password: string, stored: string): boolean {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  const candidate = createHash(HASH_ALGO).update(parsed.salt + password).digest('hex');
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(parsed.hash, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Sign a cookie token. The HMAC key is the stored hash itself, so only the
 * server (which reads the hash from .env) can produce or verify it. The label
 * separates access tokens from admin tokens even though they use the same
 * mechanism — a cookie minted for one gate cannot satisfy the other.
 */
export function signToken(storedHash: string, label: string): string {
  return createHmac(HASH_ALGO, storedHash).update(label).digest('hex');
}

/**
 * Verify a cookie token. Returns true only when the HMAC matches.
 */
export function verifyToken(token: string, storedHash: string, label: string): boolean {
  const expected = signToken(storedHash, label);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(token, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ─── Rate limiting ──────────────────────────────────────────────────────────
//
// In-memory, per-IP, 10 attempts per 60-second sliding window. Good enough for
// a shared password on a self-deployed tool — the threat model is a colleague
// guessing on the office network, not a botnet. A persistent store (Redis,
// Postgres) would be needed for internet-facing deployments, which this is not.

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 10;

interface RateBucket {
  timestamps: number[];
}

const buckets = new Map<string, RateBucket>();

/**
 * Record an attempt and return whether the caller is within the limit.
 * Exported for tests; the handler calls recordAttempt + isAllowed together.
 */
export function recordAttempt(ip: string): void {
  const now = Date.now();
  let bucket = buckets.get(ip);
  if (!bucket) {
    bucket = { timestamps: [] };
    buckets.set(ip, bucket);
  }
  bucket.timestamps.push(now);
  // Evict entries older than the window so the map does not grow without bound.
  bucket.timestamps = bucket.timestamps.filter((t) => now - t < WINDOW_MS);
}

export function isAllowed(ip: string): boolean {
  const bucket = buckets.get(ip);
  if (!bucket) return true;
  const now = Date.now();
  const recent = bucket.timestamps.filter((t) => now - t < WINDOW_MS);
  return recent.length < MAX_ATTEMPTS;
}

/** Reset all rate-limit state. Tests only. */
export function _resetRateLimit(): void {
  buckets.clear();
}

// ─── Cookie helpers ─────────────────────────────────────────────────────────

/**
 * Build a Set-Cookie value for an access/admin token. HttpOnly so JavaScript
 * cannot read it, SameSite=Lax so it rides same-site navigations, Secure so it
 * only travels over TLS (the app is HTTPS-only in production).
 */
export function buildCookieString(
  name: string,
  value: string,
  maxAgeSec: number,
): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    'SameSite=Lax',
    'Secure',
  ].join('; ');
}

/**
 * Clear a cookie by setting Max-Age=0.
 */
export function clearCookieString(name: string): string {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
}

/**
 * Extract the client IP from the request. X-Forwarded-First is set by
 * nginx-proxy; fall back to the socket address.
 */
export function clientIp(req: { headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }): string {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) {
    const first = (Array.isArray(fwd) ? fwd[0] : fwd).split(',')[0].trim();
    if (first) return first;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

/** Fixed delay on a wrong password (400 ms per spec). */
export const WRONG_PASSWORD_DELAY_MS = 400;

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Which gate this deployment runs ────────────────────────────────────────

export type AccessMode = 'password' | 'passes';

/**
 * The front-door mode, from ACCESS_MODE.
 *
 * 'password' — one shared password in ACCESS_PASSWORD_HASH, the behaviour every
 * install has always had, and the DEFAULT: an unset, empty or unrecognised value
 * all land here, so a `main`-style install that has never heard of this variable
 * is byte-for-byte unchanged.
 *
 * 'passes' — one expiring, revocable, AI-budgeted password per demo recipient
 * (docs/plan/hosted-demo-plan.md "Demo passes", api/_lib/demoPasses.ts). Only the
 * hosted demo sets it. ACCESS_PASSWORD_HASH is NOT CONSULTED in this mode: the
 * gate is the pass table, and a shared password sitting in the environment of a
 * public demo would be a door nobody can revoke.
 */
export function accessMode(): AccessMode {
  return process.env.ACCESS_MODE === 'passes' ? 'passes' : 'password';
}

// ─── The demo-pass cookie ───────────────────────────────────────────────────
//
// `vp_pass` is `<passId>.<expiresAtUnix>.<hmac>`, and it is what makes a pass
// revocable in a way `vp_access` is not. Two weaknesses of the shared-password
// token this one does not copy:
//
//   * `vp_access` is `HMAC(hash, 'vp_access')` — the SAME value for everyone who
//     knows the password, so the server cannot tell one visitor from another.
//     This cookie carries the pass id it was minted for, so every request can be
//     answered with WHICH pass admitted it, and that is what the AI budget is
//     charged to.
//   * `vp_access` carries no expiry. This one carries the pass's own, in the
//     clear and inside the MAC, so a stale cookie is refused by arithmetic before
//     the database is asked anything.
//
// THE SIGNING KEY IS JWT_SECRET, WITH A LABEL — not a new PASS_COOKIE_SECRET.
// A passes deployment always has JWT_SECRET: PostgREST and Realtime verify tokens
// with it and api/_lib/serviceRole.ts mints with it, so the pass table itself is
// unreachable without it. A second variable would be a second thing an operator
// can leave empty, and an empty signing key means either "no pass can ever be
// honoured" or "cookies are unsigned" — one is a silent outage and the other is a
// hole. The label is what keeps the two token kinds apart: the MAC is taken over
// `vp_pass_cookie\n<passId>.<expiresAtUnix>`, which is not a JWT signing input
// (`<b64url header>.<b64url claims>`), so no string that verifies as one can
// verify as the other, in either direction.

/** The cookie a passes-mode unlock sets. */
export const PASS_COOKIE_NAME = 'vp_pass';

/** The label folded into the MAC. See the block comment above. */
const PASS_COOKIE_LABEL = 'vp_pass_cookie';

/** The key the pass cookie is signed with. Empty means no pass can be honoured. */
export function passCookieSecret(): string {
  return process.env.JWT_SECRET ?? '';
}

/** What a verified `vp_pass` cookie says. */
export interface PassCookie {
  passId: string;
  /** Epoch SECONDS, matching the value that was signed. */
  expiresAtUnix: number;
}

/**
 * Mint a `vp_pass` cookie value for a pass.
 *
 * A uuid has no `.` in it, which is what makes the three-part split in
 * parsePassCookie unambiguous — the format is only decodable because the id
 * cannot contain the separator.
 */
export function signPassCookie(
  passId: string,
  expiresAtUnix: number,
  secret: string,
): string {
  const mac = createHmac(HASH_ALGO, secret)
    .update(`${PASS_COOKIE_LABEL}\n${passId}.${expiresAtUnix}`)
    .digest('hex');
  return `${passId}.${expiresAtUnix}.${mac}`;
}

/**
 * Verify a `vp_pass` cookie: well-formed, MAC correct, and not past the expiry it
 * carries. Null for anything else, including an empty signing key — a deployment
 * that cannot sign a cookie must not honour one either.
 *
 * The expiry is checked HERE rather than left to the database read that follows,
 * so a cookie outliving its pass costs an HMAC and not a query.
 */
export function parsePassCookie(
  cookie: string | undefined,
  secret: string,
  nowMs: number = Date.now(),
): PassCookie | null {
  if (!cookie || secret === '') return null;
  const parts = cookie.split('.');
  if (parts.length !== 3) return null;
  const [passId, expiresRaw, mac] = parts;
  if (!passId || !expiresRaw || !mac) return null;

  const expiresAtUnix = Number(expiresRaw);
  if (!Number.isInteger(expiresAtUnix) || expiresAtUnix <= 0) return null;

  const expected = signPassCookie(passId, expiresAtUnix, secret);
  const a = Buffer.from(expected.slice(expected.lastIndexOf('.') + 1), 'hex');
  const b = Buffer.from(mac, 'hex');
  // A length mismatch means the caller sent something that is not a hex MAC at
  // all. Refusing on length is not a timing leak worth defending: the MAC is
  // 32 bytes of HMAC output and its length is public.
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  if (expiresAtUnix * 1000 <= nowMs) return null;
  return { passId, expiresAtUnix };
}

/**
 * Whether this request may proceed past the front door.
 *
 * True when the deployment has no front-door password (an install that chose
 * to stay open stays open) or when the request carries a valid `vp_access`
 * cookie.
 *
 * PASSWORD MODE ONLY. This is synchronous, and in passes mode the answer depends
 * on a database read — whether the pass the cookie names is still active — so
 * nothing here can answer it. Use `resolveAccess` in api/_lib/accessGrant.ts,
 * which handles both modes and says WHICH pass admitted the request; every caller
 * that used to call this one now calls that.
 */
export function requestIsUnlocked(
  req: { cookies?: Record<string, string> },
): boolean {
  const hash = process.env.ACCESS_PASSWORD_HASH ?? '';
  if (parseStoredHash(hash) === null) return true;
  const cookie = req.cookies?.['vp_access'];
  return !!cookie && verifyToken(cookie, hash, 'vp_access');
}
