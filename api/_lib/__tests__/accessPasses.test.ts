// @vitest-environment node
//
// Tests for ACCESS_MODE=passes: the vp_pass cookie, resolveAccess, and the two
// front-door handlers (/api/access and /api/access-check) in that mode.
//
// accessControl.test.ts and access.test.ts cover password mode, and nothing here
// repeats them. What is new is that the answer depends on a ROW — so instead of
// stubbing one canned reply, these tests run a small in-memory PostgREST that
// actually applies the filters demoPasses.ts sends. That is what makes "expired",
// "revoked" and "deleted" three different tests rather than three spellings of
// "the stub returned []".
//
// The cookie is the interesting object. `vp_access` is HMAC(hash, label): the same
// value for everyone, with no expiry, so the server cannot tell visitors apart or
// sign one out. `vp_pass` is `<passId>.<expiresAtUnix>.<hmac>`, which is what makes
// revocation, per-pass budgets and a cookie that dies with its pass possible at
// all — and every test below is about one of those three.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { VercelResponse } from '@vercel/node';
import { hashPassword } from '../accessControl.ts';

const JWT_SECRET = 'test-jwt-secret-long-enough-for-hs256'; // gitleaks:allow (fake test value)
const OTHER_SECRET = 'a-completely-different-jwt-secret-value';
const REST_URL = 'http://rest:3000/';

const CONFIG = JSON.stringify({
  plm: { provider: 'none' },
  capture: { provider: 'mock' },
  turn: { provider: 'cloudflare', tokenIdEnv: 'T', apiTokenEnv: 'T' },
  db: { provider: 'supabase', urlEnv: 'U', anonKeyEnv: 'K', serverUrl: REST_URL },
  notifications: [],
  modelImport: { provider: 'genericGltf' },
});

// ─── A small in-memory PostgREST ────────────────────────────────────────────

interface PassRow {
  id: string;
  label: string;
  password_hash: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  ai_seconds_cap: number;
  ai_seconds_used: number;
  last_used_at: string | null;
}

function passRow(id: string, password: string, overrides: Partial<PassRow> = {}): PassRow {
  return {
    id,
    label: `Pass ${id}`,
    password_hash: hashPassword(password),
    created_at: '2026-12-01T10:00:00.000Z',
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    revoked_at: null,
    ai_seconds_cap: 7200,
    ai_seconds_used: 0,
    last_used_at: null,
    ...overrides,
  };
}

/**
 * Answers the four queries api/_lib/demoPasses.ts sends, by URL, and applies the
 * filters for real: `revoked_at=is.null`, `expires_at=gt.<now>` and `id=eq.<id>`.
 * `rpc/demo_pass_use_ai_seconds` performs the increment.
 */
function stubPassDatabase(rows: PassRow[]): { calls: string[] } {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      const reply = (body: unknown, status = 200) =>
        new Response(body === null ? null : JSON.stringify(body), {
          status,
          headers: body === null ? undefined : { 'content-type': 'application/json' },
        });

      if (url.includes('rpc/demo_pass_use_ai_seconds')) {
        const args = JSON.parse(String(init?.body ?? '{}')) as {
          p_id?: string;
          p_seconds?: number;
        };
        const found = rows.find((r) => r.id === args.p_id);
        if (!found) return reply(null);
        found.ai_seconds_used += Math.max(0, args.p_seconds ?? 0);
        found.last_used_at = new Date().toISOString();
        return reply(found.ai_seconds_used);
      }

      const query = url.slice(url.indexOf('?') + 1);
      const params = new URLSearchParams(query);
      let found = [...rows];

      const idFilter = params.get('id');
      if (idFilter?.startsWith('eq.')) found = found.filter((r) => r.id === idFilter.slice(3));
      if (params.get('revoked_at') === 'is.null') {
        found = found.filter((r) => r.revoked_at === null);
      }
      const expiresFilter = params.get('expires_at');
      if (expiresFilter?.startsWith('gt.')) {
        const cutoff = Date.parse(expiresFilter.slice(3));
        found = found.filter((r) => Date.parse(r.expires_at) > cutoff);
      }

      if (init?.method === 'PATCH') {
        const written = JSON.parse(String(init?.body ?? '{}')) as Partial<PassRow>;
        for (const r of found) Object.assign(r, written);
        return reply(null, 204);
      }
      return reply(found);
    }),
  );
  return { calls };
}

// ─── req/res doubles (the shape api/_lib/__tests__/access.test.ts uses) ─────

interface FakeRes {
  statusCode: number;
  body: unknown;
  ended: boolean;
  headers: Record<string, string>;
  status(code: number): FakeRes;
  json(body: unknown): FakeRes;
  end(): FakeRes;
  setHeader(name: string, value: string): FakeRes;
}

function makeRes(): FakeRes {
  const r: FakeRes = {
    statusCode: 200,
    body: null,
    ended: false,
    headers: {},
    status(code: number) { r.statusCode = code; return r; },
    json(body: unknown) { r.body = body; r.ended = true; return r; },
    end() { r.ended = true; return r; },
    setHeader(name: string, value: string) { r.headers[name] = value; return r; },
  };
  return r;
}

function makeReq(overrides: {
  method?: string;
  body?: unknown;
  cookies?: Record<string, string>;
  ip?: string;
} = {}) {
  const headers: Record<string, string> = {};
  if (overrides.ip) headers['x-forwarded-for'] = overrides.ip;
  return {
    method: overrides.method ?? 'GET',
    headers,
    body: overrides.body,
    socket: { remoteAddress: overrides.ip ?? '127.0.0.1' },
    cookies: overrides.cookies ?? {},
  } as never;
}

/** The cookie value a Set-Cookie header carries, without its attributes. */
function cookieValue(setCookie: string | undefined, name: string): string | null {
  if (!setCookie) return null;
  const match = new RegExp(`(?:^|; )${name}=([^;]*)`).exec(setCookie);
  return match ? decodeURIComponent(match[1]) : null;
}

describe('ACCESS_MODE=passes', () => {
  const originalEnv = process.env;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    process.env = {
      ...originalEnv,
      JWT_SECRET,
      VIEWPOINT_CONFIG: CONFIG,
      ACCESS_MODE: 'passes',
      T: 'x',
      U: 'x',
      K: 'x',
    };
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function access() {
    return import('../accessControl.ts');
  }

  async function grant() {
    return import('../accessGrant.ts');
  }

  async function accessHandler() {
    const { default: handler } = await import('../../access.ts');
    return handler;
  }

  async function accessCheckHandler() {
    const { default: handler } = await import('../../access-check.ts');
    return handler;
  }

  // ─── The cookie itself ────────────────────────────────────────────────────

  describe('the vp_pass cookie', () => {
    it('is <passId>.<expiresAtUnix>.<hmac>, and round-trips', async () => {
      const { signPassCookie, parsePassCookie } = await access();
      const expiresAtUnix = Math.floor(Date.now() / 1000) + 3600;

      const cookie = signPassCookie('pass-1', expiresAtUnix, JWT_SECRET);

      expect(cookie.split('.')).toHaveLength(3);
      expect(parsePassCookie(cookie, JWT_SECRET)).toEqual({
        passId: 'pass-1',
        expiresAtUnix,
      });
    });

    it('gives two passes two different cookies — the server can tell them apart', async () => {
      const { signPassCookie } = await access();
      const expiresAtUnix = Math.floor(Date.now() / 1000) + 3600;

      // This is the whole point of the format: `vp_access` is the SAME value for
      // everyone who knows the shared password, so nothing could ever be charged
      // to, or revoked for, one visitor in particular.
      expect(signPassCookie('pass-1', expiresAtUnix, JWT_SECRET)).not.toBe(
        signPassCookie('pass-2', expiresAtUnix, JWT_SECRET),
      );
    });

    it('refuses a tampered MAC', async () => {
      const { signPassCookie, parsePassCookie } = await access();
      const expiresAtUnix = Math.floor(Date.now() / 1000) + 3600;
      const cookie = signPassCookie('pass-1', expiresAtUnix, JWT_SECRET);

      const [passId, expiry, mac] = cookie.split('.');
      const flipped = mac.replace(/^./, mac[0] === 'a' ? 'b' : 'a');
      expect(parsePassCookie(`${passId}.${expiry}.${flipped}`, JWT_SECRET)).toBeNull();
    });

    it('refuses a cookie signed with a different secret', async () => {
      const { signPassCookie, parsePassCookie } = await access();
      const expiresAtUnix = Math.floor(Date.now() / 1000) + 3600;
      const cookie = signPassCookie('pass-1', expiresAtUnix, OTHER_SECRET);
      expect(parsePassCookie(cookie, JWT_SECRET)).toBeNull();
    });

    it('refuses one whose expiry has passed, without consulting anything', async () => {
      const { signPassCookie, parsePassCookie } = await access();
      const lapsed = Math.floor(Date.now() / 1000) - 1;
      const cookie = signPassCookie('pass-1', lapsed, JWT_SECRET);
      expect(parsePassCookie(cookie, JWT_SECRET)).toBeNull();
    });

    it('cannot be confused with a JWT signed with the same secret', async () => {
      const { signPassCookie, parsePassCookie } = await access();
      const expiresAtUnix = Math.floor(Date.now() / 1000) + 3600;
      const cookie = signPassCookie('pass-1', expiresAtUnix, JWT_SECRET);

      // Reusing JWT_SECRET is safe only because the MAC covers a labelled input
      // that is not a JWT signing input. A JWT is <b64url>.<b64url>.<b64url>:
      // three base64url parts. This cookie's middle part is a decimal integer, so
      // no JWT can satisfy the parser and no cookie can be presented as a JWT.
      const [, middle] = cookie.split('.');
      expect(middle).toMatch(/^\d+$/);
      expect(parsePassCookie(cookie, JWT_SECRET)).not.toBeNull();
    });

    it('refuses malformed values rather than throwing', async () => {
      const { parsePassCookie } = await access();
      for (const bad of [
        undefined,
        '',
        'noperiods',
        'one.two',
        'a.b.c.d',
        'pass-1.notanumber.abcd',
        'pass-1.-5.abcd',
        '.1234.abcd',
        'pass-1..abcd',
      ]) {
        expect(parsePassCookie(bad, JWT_SECRET), String(bad)).toBeNull();
      }
    });

    it('refuses everything when there is no signing key', async () => {
      const { signPassCookie, parsePassCookie } = await access();
      const cookie = signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 3600, JWT_SECRET);
      // A deployment that cannot sign a cookie must not honour one either.
      expect(parsePassCookie(cookie, '')).toBeNull();
    });
  });

  // ─── resolveAccess ────────────────────────────────────────────────────────

  describe('resolveAccess', () => {
    it('answers the pass a valid cookie names', async () => {
      stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const { signPassCookie } = await access();
      const { resolveAccess } = await grant();
      const expiresAtUnix = Math.floor(Date.now() / 1000) + 3600;

      const result = await resolveAccess({
        cookies: { vp_pass: signPassCookie('pass-1', expiresAtUnix, JWT_SECRET) },
      });

      expect(result).not.toBeNull();
      expect(result!.mode).toBe('passes');
      expect(result!.mode === 'passes' && result!.pass.id).toBe('pass-1');
    });

    it('answers null with no cookie', async () => {
      const db = stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const { resolveAccess } = await grant();

      expect(await resolveAccess({ cookies: {} })).toBeNull();
      // And it did not go near the database to find that out.
      expect(db.calls).toHaveLength(0);
    });

    it('answers null for a tampered cookie, without a query', async () => {
      const db = stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const { resolveAccess } = await grant();

      const result = await resolveAccess({ cookies: { vp_pass: 'pass-1.9999999999.deadbeef' } });

      expect(result).toBeNull();
      expect(db.calls).toHaveLength(0);
    });

    it('answers null for a cookie whose expiry has passed', async () => {
      stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const { signPassCookie } = await access();
      const { resolveAccess } = await grant();

      const result = await resolveAccess({
        cookies: {
          vp_pass: signPassCookie('pass-1', Math.floor(Date.now() / 1000) - 60, JWT_SECRET),
        },
      });

      expect(result).toBeNull();
    });

    it('answers null for a cookie naming a pass that has been deleted', async () => {
      stubPassDatabase([]);
      const { signPassCookie } = await access();
      const { resolveAccess } = await grant();

      const result = await resolveAccess({
        cookies: {
          vp_pass: signPassCookie(
            'no-such-pass',
            Math.floor(Date.now() / 1000) + 3600,
            JWT_SECRET,
          ),
        },
      });

      expect(result).toBeNull();
    });

    it('answers null for a cookie naming a revoked pass', async () => {
      stubPassDatabase([
        passRow('pass-1', 'k7pn-2m4q-xj9v', { revoked_at: new Date().toISOString() }),
      ]);
      const { signPassCookie } = await access();
      const { resolveAccess } = await grant();

      const result = await resolveAccess({
        cookies: {
          vp_pass: signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 3600, JWT_SECRET),
        },
      });

      expect(result).toBeNull();
    });

    it('answers null for a cookie naming an expired pass, even with a valid MAC', async () => {
      // The cookie's own expiry is what the admin chose when the pass was made;
      // the ROW is the truth. A cookie minted for a long pass and a row shortened
      // since must be refused by the row.
      stubPassDatabase([
        passRow('pass-1', 'k7pn-2m4q-xj9v', {
          expires_at: new Date(Date.now() - 60_000).toISOString(),
        }),
      ]);
      const { signPassCookie } = await access();
      const { resolveAccess } = await grant();

      const result = await resolveAccess({
        cookies: {
          // MAC valid, cookie expiry a day away — and still refused.
          vp_pass: signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 86_400, JWT_SECRET),
        },
      });

      expect(result).toBeNull();
    });

    it('ignores a vp_access cookie entirely', async () => {
      // A shared-password token must not buy entry to a passes deployment: that
      // is the door passes mode exists to close.
      stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const { signToken } = await access();
      const { resolveAccess } = await grant();

      const result = await resolveAccess({
        cookies: { vp_access: signToken(hashPassword('anything'), 'vp_access') },
      });

      expect(result).toBeNull();
    });

    it('fails closed when the database cannot be reached', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
      const { signPassCookie } = await access();
      const { resolveAccess } = await grant();

      const result = await resolveAccess({
        cookies: {
          vp_pass: signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 3600, JWT_SECRET),
        },
      });

      // Not "let them in": the front door of a public demo does not fall open
      // because postgres blipped.
      expect(result).toBeNull();
    });
  });

  // ─── POST /api/access ─────────────────────────────────────────────────────

  describe('POST /api/access', () => {
    it('sets vp_pass on the right password, with the pass as its subject', async () => {
      stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const handler = await accessHandler();
      const res = makeRes();

      await handler(
        makeReq({ method: 'POST', body: { password: 'k7pn-2m4q-xj9v' } }),
        res as unknown as VercelResponse,
      );

      expect(res.statusCode).toBe(200);
      const cookie = cookieValue(res.headers['Set-Cookie'], 'vp_pass');
      expect(cookie).not.toBeNull();
      expect(cookie!.split('.')[0]).toBe('pass-1');
      expect(res.headers['Set-Cookie']).toContain('HttpOnly');
      expect(res.headers['Set-Cookie']).toContain('SameSite=Lax');
      expect(res.headers['Set-Cookie']).toContain('Secure');
      // What the gate screen renders (task 10d).
      expect(res.body).toMatchObject({ unlocked: true, mode: 'passes', label: 'Pass pass-1' });
      expect(res.body).toMatchObject({ aiMinutesLeft: 120 });
      // The password is never echoed back.
      expect(JSON.stringify(res.body)).not.toContain('k7pn-2m4q-xj9v');
    });

    it('sets Max-Age to the time until the pass expires, not to 30 days', async () => {
      const expiresAt = Date.now() + 2 * 24 * 60 * 60 * 1000;
      stubPassDatabase([
        passRow('pass-1', 'k7pn-2m4q-xj9v', { expires_at: new Date(expiresAt).toISOString() }),
      ]);
      const handler = await accessHandler();
      const res = makeRes();

      await handler(
        makeReq({ method: 'POST', body: { password: 'k7pn-2m4q-xj9v' } }),
        res as unknown as VercelResponse,
      );

      const maxAge = Number(/Max-Age=(\d+)/.exec(res.headers['Set-Cookie'])?.[1]);
      // A cookie that outlived its pass would be a token the server then has to
      // keep refusing on every request.
      expect(maxAge).toBeGreaterThan(2 * 24 * 60 * 60 - 60);
      expect(maxAge).toBeLessThanOrEqual(2 * 24 * 60 * 60);
      // And the expiry inside the cookie is the pass's own.
      const cookie = cookieValue(res.headers['Set-Cookie'], 'vp_pass')!;
      expect(Number(cookie.split('.')[1])).toBe(Math.floor(expiresAt / 1000));
    });

    it('gives two passes two different cookies', async () => {
      stubPassDatabase([
        passRow('pass-1', 'aaaa-bbbb-cccc'),
        passRow('pass-2', 'dddd-eeee-ffff'),
      ]);
      const handler = await accessHandler();

      const first = makeRes();
      const second = makeRes();
      await handler(
        makeReq({ method: 'POST', body: { password: 'aaaa-bbbb-cccc' } }),
        first as unknown as VercelResponse,
      );
      await handler(
        makeReq({ method: 'POST', body: { password: 'dddd-eeee-ffff' }, ip: '10.0.0.2' }),
        second as unknown as VercelResponse,
      );

      const a = cookieValue(first.headers['Set-Cookie'], 'vp_pass');
      const b = cookieValue(second.headers['Set-Cookie'], 'vp_pass');
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      expect(a).not.toBe(b);
      // Revoking one must not sign out the other, which is only possible because
      // the two cookies are different values naming different rows.
      expect(a!.split('.')[0]).toBe('pass-1');
      expect(b!.split('.')[0]).toBe('pass-2');
    });

    it('answers 401 on a wrong password, and only after the delay', async () => {
      stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const handler = await accessHandler();
      const res = makeRes();
      const started = Date.now();

      await handler(
        makeReq({ method: 'POST', body: { password: 'wrong-one' } }),
        res as unknown as VercelResponse,
      );

      expect(res.statusCode).toBe(401);
      expect(res.body).toEqual({ error: 'wrong_password' });
      expect(res.headers['Set-Cookie']).toBeUndefined();
      // The same fixed delay password mode uses: without it, "no such pass" and
      // "pass expired" are distinguishable by how long the server took.
      expect(Date.now() - started).toBeGreaterThanOrEqual(380);
    });

    it('answers 401 for a revoked pass and for an expired one', async () => {
      stubPassDatabase([
        passRow('revoked', 'aaaa-bbbb-cccc', { revoked_at: new Date().toISOString() }),
        passRow('expired', 'dddd-eeee-ffff', {
          expires_at: new Date(Date.now() - 1000).toISOString(),
        }),
      ]);
      const handler = await accessHandler();

      for (const [password, ip] of [
        ['aaaa-bbbb-cccc', '10.0.0.3'],
        ['dddd-eeee-ffff', '10.0.0.4'],
      ] as const) {
        const res = makeRes();
        await handler(
          makeReq({ method: 'POST', body: { password }, ip }),
          res as unknown as VercelResponse,
        );
        expect(res.statusCode, password).toBe(401);
        expect(res.headers['Set-Cookie']).toBeUndefined();
      }
    });

    it('is required even when nothing is configured: no pass, no entry', async () => {
      // Password mode treats an empty ACCESS_PASSWORD_HASH as "open". Passes mode
      // must not inherit that: it is the mode a PUBLIC demo runs.
      stubPassDatabase([]);
      const handler = await accessHandler();
      const res = makeRes();

      await handler(makeReq(), res as unknown as VercelResponse);

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ required: true, unlocked: false, mode: 'passes' });
    });

    it('keeps the per-IP rate limit', async () => {
      stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const { _resetRateLimit } = await access();
      _resetRateLimit();
      const handler = await accessHandler();

      for (let i = 0; i < 10; i++) {
        const res = makeRes();
        await handler(
          makeReq({ method: 'POST', body: { password: 'wrong' }, ip: '10.0.0.9' }),
          res as unknown as VercelResponse,
        );
        expect(res.statusCode).toBe(401);
      }

      const res = makeRes();
      await handler(
        makeReq({ method: 'POST', body: { password: 'wrong' }, ip: '10.0.0.9' }),
        res as unknown as VercelResponse,
      );
      expect(res.statusCode).toBe(429);
      expect(res.body).toEqual({ error: 'too_many_attempts' });
    });
  });

  // ─── GET and DELETE /api/access ───────────────────────────────────────────

  describe('GET /api/access', () => {
    it('reports the pass a visitor is holding', async () => {
      stubPassDatabase([
        passRow('pass-1', 'k7pn-2m4q-xj9v', {
          label: 'Acme, Jan 12',
          ai_seconds_cap: 7200,
          ai_seconds_used: 1800,
        }),
      ]);
      const { signPassCookie } = await access();
      const handler = await accessHandler();
      const res = makeRes();

      await handler(
        makeReq({
          cookies: {
            vp_pass: signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 3600, JWT_SECRET),
          },
        }),
        res as unknown as VercelResponse,
      );

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({
        required: true,
        unlocked: true,
        mode: 'passes',
        label: 'Acme, Jan 12',
        expiresAt: expect.any(String),
        // 7200 - 1800 = 5400 s = 90 minutes.
        aiMinutesLeft: 90,
      });
      expect(res.headers['Cache-Control']).toBe('no-store');
    });

    it('says only that the door is locked when there is no valid pass', async () => {
      stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const handler = await accessHandler();
      const res = makeRes();

      await handler(makeReq(), res as unknown as VercelResponse);

      // No label, no expiry, no budget: nothing about any pass is disclosed to a
      // caller who has not been admitted.
      expect(res.body).toEqual({ required: true, unlocked: false, mode: 'passes' });
    });
  });

  describe('DELETE /api/access', () => {
    it('clears vp_pass', async () => {
      const handler = await accessHandler();
      const res = makeRes();

      await handler(makeReq({ method: 'DELETE' }), res as unknown as VercelResponse);

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ unlocked: false });
      expect(res.headers['Set-Cookie']).toContain('vp_pass=;');
      expect(res.headers['Set-Cookie']).toContain('Max-Age=0');
    });
  });

  // ─── /api/access-check ────────────────────────────────────────────────────

  describe('GET /api/access-check', () => {
    it('answers 204 for a valid pass and 401 for everything else', async () => {
      stubPassDatabase([passRow('pass-1', 'k7pn-2m4q-xj9v')]);
      const { signPassCookie } = await access();
      const handler = await accessCheckHandler();
      const good = signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 3600, JWT_SECRET);

      const ok = makeRes();
      await handler(
        makeReq({ cookies: { vp_pass: good } }),
        ok as unknown as VercelResponse,
      );
      expect(ok.statusCode).toBe(204);

      const noCookie = makeRes();
      await handler(makeReq(), noCookie as unknown as VercelResponse);
      expect(noCookie.statusCode).toBe(401);

      const forged = makeRes();
      await handler(
        makeReq({ cookies: { vp_pass: 'pass-1.9999999999.deadbeef' } }),
        forged as unknown as VercelResponse,
      );
      expect(forged.statusCode).toBe(401);
    });
  });

  // ─── Revocation ───────────────────────────────────────────────────────────

  describe('revoking a pass', () => {
    it('takes effect once the cache is cleared', async () => {
      const rows = [passRow('pass-1', 'k7pn-2m4q-xj9v')];
      stubPassDatabase(rows);
      const { signPassCookie } = await access();
      const { resolveAccess } = await grant();
      const { revokePass, _resetPassCache } = await import('../demoPasses.ts');
      const cookie = {
        vp_pass: signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 3600, JWT_SECRET),
      };

      expect((await resolveAccess({ cookies: cookie }))!.mode).toBe('passes');

      expect(await revokePass('pass-1')).toBe(true);
      expect(rows[0].revoked_at).not.toBeNull();

      // revokePass dropped this instance's cache entry, so the very next request
      // is refused — the 30 s window in demoPasses.PASS_CACHE_TTL_MS is what other
      // instances take, and _resetPassCache is how a test stands in for it.
      expect(await resolveAccess({ cookies: cookie })).toBeNull();
      _resetPassCache();
      expect(await resolveAccess({ cookies: cookie })).toBeNull();
    });

    it('leaves the other pass working', async () => {
      stubPassDatabase([
        passRow('pass-1', 'aaaa-bbbb-cccc'),
        passRow('pass-2', 'dddd-eeee-ffff'),
      ]);
      const { signPassCookie } = await access();
      const { resolveAccess } = await grant();
      const { revokePass } = await import('../demoPasses.ts');
      const expiry = Math.floor(Date.now() / 1000) + 3600;

      await revokePass('pass-1');

      expect(
        await resolveAccess({ cookies: { vp_pass: signPassCookie('pass-1', expiry, JWT_SECRET) } }),
      ).toBeNull();
      const other = await resolveAccess({
        cookies: { vp_pass: signPassCookie('pass-2', expiry, JWT_SECRET) },
      });
      expect(other!.mode === 'passes' && other.pass.id).toBe('pass-2');
    });
  });

  // ─── What the budget does and does not stop ───────────────────────────────

  describe('the AI budget', () => {
    it('stops the capture endpoints', async () => {
      stubPassDatabase([
        passRow('pass-1', 'k7pn-2m4q-xj9v', { ai_seconds_cap: 60, ai_seconds_used: 60 }),
      ]);
      const { signPassCookie } = await access();
      const { enforceCaptureAccess } = await import('../../capture/_request.ts');
      const res = makeRes();

      const access_ = await enforceCaptureAccess(
        makeReq({
          cookies: {
            vp_pass: signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 3600, JWT_SECRET),
          },
        }),
        res as unknown as VercelResponse,
      );

      expect(access_).toBeNull();
      expect(res.statusCode).toBe(429);
      expect(res.body).toEqual({ error: 'pass_quota_exceeded' });
    });

    it('does NOT stop the model routes — only AI capture does', async () => {
      // The room, the models and everything else keep working when the cap is
      // reached. requestIsAllowed asks whether the pass is ACTIVE, and a spent
      // pass is still active; only enforceCaptureAccess reads the budget.
      stubPassDatabase([
        passRow('pass-1', 'k7pn-2m4q-xj9v', { ai_seconds_cap: 60, ai_seconds_used: 60 }),
      ]);
      const { signPassCookie } = await access();
      const { requestIsAllowed } = await import('../models.ts');

      const allowed = await requestIsAllowed(
        makeReq({
          cookies: {
            vp_pass: signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 3600, JWT_SECRET),
          },
        }),
      );

      expect(allowed).toBe(true);
    });

    it('still stops the model routes once the pass is revoked', async () => {
      stubPassDatabase([
        passRow('pass-1', 'k7pn-2m4q-xj9v', { revoked_at: new Date().toISOString() }),
      ]);
      const { signPassCookie } = await access();
      const { requestIsAllowed } = await import('../models.ts');

      const allowed = await requestIsAllowed(
        makeReq({
          cookies: {
            vp_pass: signPassCookie('pass-1', Math.floor(Date.now() / 1000) + 3600, JWT_SECRET),
          },
        }),
      );

      expect(allowed).toBe(false);
    });
  });
});

describe('ACCESS_MODE unset or unrecognised', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv, ACCESS_PASSWORD_HASH: hashPassword('shared') };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([undefined, '', 'password', 'PASSES', 'something-else'])(
    'is password mode for ACCESS_MODE=%s',
    async (value) => {
      if (value === undefined) delete process.env.ACCESS_MODE;
      else process.env.ACCESS_MODE = value;
      const { accessMode } = await import('../accessControl.ts');
      // A `main`-style install never sets the variable, so the default has to be
      // today's behaviour and an unrecognised value must not turn passes on.
      expect(accessMode()).toBe('password');
    },
  );

  it('never reads the pass table', async () => {
    delete process.env.ACCESS_MODE;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return new Response('[]', { status: 200 });
      }),
    );
    const { signToken } = await import('../accessControl.ts');
    const { resolveAccess } = await import('../accessGrant.ts');

    const stored = process.env.ACCESS_PASSWORD_HASH!;
    const result = await resolveAccess({
      cookies: { vp_access: signToken(stored, 'vp_access') },
    });

    expect(result).toEqual({ mode: 'password' });
    expect(calls).toHaveLength(0);
  });

  it('answers null for a caller with no vp_access cookie, exactly as requestIsUnlocked did', async () => {
    delete process.env.ACCESS_MODE;
    const { resolveAccess } = await import('../accessGrant.ts');
    const { requestIsUnlocked } = await import('../accessControl.ts');

    for (const cookies of [
      {},
      { vp_access: 'deadbeef' },
      { vp_pass: 'pass-1.9999999999.deadbeef' },
    ]) {
      expect(await resolveAccess({ cookies })).toBeNull();
      expect(requestIsUnlocked({ cookies })).toBe(false);
    }
  });
});
