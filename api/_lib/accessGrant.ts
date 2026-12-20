// One answer to "may this request through the front door", for both gate modes.
//
// Until ACCESS_MODE existed there was one question and one function:
// accessControl.requestIsUnlocked looked at the `vp_access` cookie and answered
// yes or no. Demo passes break that shape in two ways — the answer needs a
// DATABASE READ (is the pass the cookie names still active?), so it cannot be
// synchronous, and the answer has to say WHICH pass admitted the request, because
// that is what the AI budget is charged to.
//
// So this module wraps the old question in a new one. Every gated endpoint calls
// `resolveAccess` and gets either a grant or null:
//
//   null                     not admitted — the caller sends its 401;
//   { mode: 'password' }     admitted by the shared password, or by an install
//                            that configured no gate at all. IDENTICAL to what
//                            requestIsUnlocked answered before this file existed,
//                            because that is literally what it delegates to;
//   { mode: 'passes', pass } admitted by a demo pass, and here is the pass.
//
// It lives in its own file rather than in accessControl.ts because of the import
// direction: demoPasses.ts needs accessControl's hashing primitives, so
// accessControl importing demoPasses back would be a cycle. This module sits above
// both — primitives in accessControl, the store in demoPasses, the decision here —
// and nothing points sideways.
//
// SERVER ONLY, like everything under api/.

import {
  accessMode,
  parsePassCookie,
  passCookieSecret,
  requestIsUnlocked,
  PASS_COOKIE_NAME,
  verifyToken,
} from './accessControl.ts';
import { getActivePass, type DemoPass } from './demoPasses.ts';

/**
 * A request that has been admitted, and what admitted it.
 *
 * A discriminated union on purpose: the AI budget code in api/capture/_request.ts
 * has to know whether there is a pass to charge, and narrowing on `mode` is how it
 * finds out. A `pass?: DemoPass` field on one interface would let a caller read
 * it in password mode and get undefined, which is the same answer as "no budget"
 * and therefore a bug that spends nothing and looks like it worked.
 */
export type AccessGrant =
  | { mode: 'password' }
  | { mode: 'passes'; pass: DemoPass }
  // The operator, unlocked at /admin with the admin passphrase. In passes mode
  // the operator holds no pass of their own (they are the one who hands passes
  // out), so their admin cookie is what lets them host a demo room. No pass means
  // no AI budget to charge: passOf returns null for this grant.
  | { mode: 'admin' };

export interface AccessRequest {
  cookies?: Record<string, string>;
}

/**
 * The grant for this request, or null when it is not admitted.
 *
 * FAILS CLOSED in passes mode. A `vp_pass` cookie is only half an answer — the
 * other half is the row in demo_passes, and when the database cannot be reached
 * `getActivePass` says null, so the request is refused. That is deliberate and is
 * the opposite of how lib/ai/settingsStore.ts treats an unreachable database:
 * losing the AI settings falls back to a config default, while losing the front
 * door of a PUBLIC demo must not fall back to "everybody in".
 */
export async function resolveAccess(req: AccessRequest): Promise<AccessGrant | null> {
  if (accessMode() === 'passes') return resolvePassAccess(req);
  return requestIsUnlocked(req) ? { mode: 'password' } : null;
}

/**
 * The passes-mode half: verify the cookie, then confirm the pass behind it.
 *
 * The cookie's own expiry is checked by parsePassCookie before any query, so a
 * cookie that has outlived its pass costs an HMAC. The database read that follows
 * is what makes revocation work at all, and it is served from demoPasses' short
 * in-memory cache — see PASS_CACHE_TTL_MS there for the window revocation takes
 * to bite.
 */
async function resolvePassAccess(req: AccessRequest): Promise<AccessGrant | null> {
  const cookie = parsePassCookie(req.cookies?.[PASS_COOKIE_NAME], passCookieSecret());
  if (cookie !== null) {
    const pass = await getActivePass(cookie.passId);
    if (pass !== null) return { mode: 'passes', pass };
  }
  return hasAdminCookie(req) ? { mode: 'admin' } : null;
}

// Same cookie and label as requirePassphraseAdmin in adminAuth.ts.
const ADMIN_COOKIE = 'vp_admin';
const ADMIN_LABEL = 'vp_admin';

function hasAdminCookie(req: AccessRequest): boolean {
  const hash = process.env.ADMIN_PASSPHRASE_HASH ?? '';
  const cookie = req.cookies?.[ADMIN_COOKIE];
  return hash !== '' && !!cookie && verifyToken(cookie, hash, ADMIN_LABEL);
}

/** The pass this request is admitted under, or null when there is not one. */
export function passOf(grant: AccessGrant | null): DemoPass | null {
  return grant !== null && grant.mode === 'passes' ? grant.pass : null;
}
