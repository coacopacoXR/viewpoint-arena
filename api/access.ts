// GET  /api/access — { required: boolean, unlocked: boolean }
// POST /api/access — body { password }; sets vp_access cookie on match.
//
// When ACCESS_PASSWORD_HASH is empty, required is false and every request is
// treated as unlocked — the pre-existing open behaviour. The gate only
// activates when the operator sets a password via install.sh or the admin
// screen. See docs/plan/11-accounts-and-admin.md §M.
//
// ACCESS_MODE=passes replaces the shared password with one expiring, revocable,
// AI-budgeted pass per demo recipient, and the whole of that mode is the
// `passesAccess` function at the bottom of this file. The password path above it
// is untouched on purpose: a `main`-style install never sets ACCESS_MODE, so its
// request and response bytes are the same as they were before demo passes existed.

import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  parseStoredHash,
  verifyPassword,
  signToken,
  verifyToken,
  recordAttempt,
  isAllowed,
  clientIp,
  buildCookieString,
  clearCookieString,
  accessMode,
  passCookieSecret,
  signPassCookie,
  PASS_COOKIE_NAME,
  WRONG_PASSWORD_DELAY_MS,
  delay,
} from './_lib/accessControl.ts';
import { resolveAccess, passOf } from './_lib/accessGrant.ts';
import {
  aiSecondsLeft,
  findPassByPassword,
  type DemoPass,
} from './_lib/demoPasses.ts';

const COOKIE_NAME = 'vp_access';
const LABEL = 'vp_access';
// 30 days — long enough that the cookie outlives a work week, short enough
// that a stale token on a shared machine is not permanent. Rotate by changing
// the password.
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

function storedHash(): string {
  return process.env.ACCESS_PASSWORD_HASH ?? '';
}

export async function handler(req: VercelRequest, res: VercelResponse) {
  if (accessMode() === 'passes') {
    await passesAccess(req, res);
    return;
  }

  const hash = storedHash();
  const parsed = parseStoredHash(hash);
  const required = parsed !== null;

  if (req.method === 'GET') {
    const cookie = (req as unknown as { cookies?: Record<string, string> }).cookies?.[COOKIE_NAME];
    const unlocked = required
      ? !!cookie && verifyToken(cookie, hash, LABEL)
      : true;
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ required, unlocked });
    return;
  }

  if (req.method === 'POST') {
    // When no password is configured, every request is unlocked — there is
    // nothing to verify. Return 200 so the UI can proceed.
    if (!required) {
      res.status(200).json({ unlocked: true });
      return;
    }

    const ip = clientIp(req as unknown as Parameters<typeof clientIp>[0]);

    if (!isAllowed(ip)) {
      res.status(429).json({ error: 'too_many_attempts' });
      return;
    }

    recordAttempt(ip);

    const body = req.body as { password?: unknown } | undefined;
    const password = typeof body?.password === 'string' ? body.password : '';

    if (!verifyPassword(password, hash)) {
      await delay(WRONG_PASSWORD_DELAY_MS);
      res.status(401).json({ error: 'wrong_password' });
      return;
    }

    const token = signToken(hash, LABEL);
    res.setHeader('Set-Cookie', buildCookieString(COOKIE_NAME, token, COOKIE_MAX_AGE));
    res.status(200).json({ unlocked: true });
    return;
  }

  // A DELETE clears the cookie (logout).
  if (req.method === 'DELETE') {
    res.setHeader('Set-Cookie', clearCookieString(COOKIE_NAME));
    res.status(200).json({ unlocked: false });
    return;
  }

  res.setHeader('Allow', 'GET, POST, DELETE');
  res.status(405).json({ error: 'method_not_allowed' });
}

// ─── ACCESS_MODE=passes ─────────────────────────────────────────────────────
//
// The same three verbs, against the pass table instead of ACCESS_PASSWORD_HASH.
// Three things differ, and each is the reason this mode exists:
//
//   * the gate is ALWAYS REQUIRED. There is no "empty hash means open" here: a
//     deployment that turned passes on did so because it is public, and a pass
//     table that happens to be empty or unreachable must lock the door rather
//     than fall open. `required: true` is unconditional.
//   * the cookie names a pass and expires with it, so revoking a pass or letting
//     it lapse signs its holders out (api/_lib/accessGrant.ts).
//   * the answer carries what the gate screen and the admin console need to show
//     a visitor WHOSE demo they are in and how much AI is left in it.

/** The pass fields a visitor is allowed to see about their own pass. */
function passView(pass: DemoPass): Record<string, unknown> {
  return {
    label: pass.label,
    expiresAt: pass.expiresAt,
    // Rounded DOWN: the number is "you have at least this much left", and
    // showing 0.4 of a minute as 1 would promise an AI call the cap then refuses.
    aiMinutesLeft: Math.floor(aiSecondsLeft(pass) / 60),
  };
}

async function passesAccess(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'GET') {
    const grant = await resolveAccess(req as unknown as { cookies?: Record<string, string> });
    const pass = passOf(grant);
    res.status(200).json({
      required: true,
      unlocked: grant !== null,
      mode: 'passes',
      ...(pass === null ? {} : passView(pass)),
    });
    return;
  }

  if (req.method === 'POST') {
    const ip = clientIp(req as unknown as Parameters<typeof clientIp>[0]);

    // The SAME per-IP limit and the SAME wrong-password delay as password mode.
    // A generated 60-bit password is not guessable, but the rate limit is not
    // here for guessing: it is what stops a pass being brute-forced by somebody
    // who has bought a list of them, and the delay is what stops an attacker
    // using response time to tell "no such pass" from "pass expired".
    if (!isAllowed(ip)) {
      res.status(429).json({ error: 'too_many_attempts' });
      return;
    }
    recordAttempt(ip);

    const body = req.body as { password?: unknown } | undefined;
    const password = typeof body?.password === 'string' ? body.password.trim() : '';

    const pass = await findPassByPassword(password);
    if (pass === null) {
      await delay(WRONG_PASSWORD_DELAY_MS);
      res.status(401).json({ error: 'wrong_password' });
      return;
    }

    const expiresAtUnix = Math.floor(Date.parse(pass.expiresAt) / 1000);
    const maxAge = expiresAtUnix - Math.floor(Date.now() / 1000);
    if (!Number.isFinite(maxAge) || maxAge <= 0) {
      // findPassByPassword only returns unexpired passes, so this is the pass
      // lapsing between the query and here. Said plainly rather than answered
      // with a cookie that its own expiry check would refuse a moment later.
      res.status(401).json({ error: 'pass_expired' });
      return;
    }

    const secret = passCookieSecret();
    if (secret === '') {
      // No JWT_SECRET, so nothing can sign a cookie — and passes mode cannot work
      // at all without one, because the pass table is reached with a service-role
      // token minted from the same secret. A 503 an operator can act on, rather
      // than a 200 that admits nobody.
      console.error('[access] passes mode needs JWT_SECRET to sign the pass cookie');
      res.status(503).json({ error: 'access_unavailable' });
      return;
    }

    res.setHeader(
      'Set-Cookie',
      buildCookieString(PASS_COOKIE_NAME, signPassCookie(pass.id, expiresAtUnix, secret), maxAge),
    );
    res.status(200).json({ unlocked: true, mode: 'passes', ...passView(pass) });
    return;
  }

  if (req.method === 'DELETE') {
    res.setHeader('Set-Cookie', clearCookieString(PASS_COOKIE_NAME));
    res.status(200).json({ unlocked: false });
    return;
  }

  res.setHeader('Allow', 'GET, POST, DELETE');
  res.status(405).json({ error: 'method_not_allowed' });
}

export default handler;

