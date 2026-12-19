// @vitest-environment node
//
// Tests for GET/POST /api/admin/passes — the demo-pass admin endpoint.
//
// PostgREST is mocked through global fetch and the admin identity through a real
// HS256 JWT, both exactly as api/admin/__tests__/reviews.test.ts does.
//
// The property this file exists to pin is the one the endpoint's header states:
// A PASSWORD COMES OUT ONCE, AND A HASH NEVER COMES OUT AT ALL. So most of the
// assertions below are not about the happy path's shape — they are
// `expect(JSON.stringify(res.body)).not.toContain(<the hash>)` on every response
// the endpoint can produce, including the error ones. A hash in an error body is
// as good as a hash in a list.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { hashPassword } from '../../_lib/accessControl.ts';

const JWT_SECRET = 'test-jwt-secret-long-enough-for-hs256'; // gitleaks:allow (fake test value)
const REST_URL = 'http://rest:3000/';

/** The hash a leaked response would be recognised by. */
const STORED_HASH = hashPassword('k7pn-2m4q-xj9v');

function base64Url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function makeAdminJwt(sub: string, role = 'admin'): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({
      aud: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      sub,
      email: 'admin@example.com',
      app_metadata: { role },
      user_metadata: { full_name: 'Admin User' },
    }),
  );
  const signature = createHmac('sha256', JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${signature}`;
}

const ADMIN_TOKEN = makeAdminJwt('admin-1');

const CONFIG = JSON.stringify({
  plm: { provider: 'none' },
  capture: { provider: 'mock' },
  turn: { provider: 'cloudflare', tokenIdEnv: 'T', apiTokenEnv: 'T' },
  db: { provider: 'supabase', urlEnv: 'U', anonKeyEnv: 'K', serverUrl: REST_URL },
  identity: { mode: 'accounts', methods: ['password'], allowGuests: false, adminUrl: 'http://auth:9999' },
  notifications: [],
  modelImport: { provider: 'genericGltf' },
});

interface MockRes {
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
  status(code: number): MockRes;
  json(data: unknown): MockRes;
  setHeader(name: string, value: string): MockRes;
}

function createMockRes(): MockRes {
  const res: MockRes = {
    statusCode: 200,
    body: null,
    headers: {},
    status(code: number) { res.statusCode = code; return res; },
    json(data: unknown) { res.body = data; return res; },
    setHeader(name: string, value: string) { res.headers[name] = value; return res; },
  };
  return res;
}

function adminReq(overrides: {
  method?: string;
  token?: string | null;
  body?: unknown;
} = {}) {
  const headers: Record<string, string> = {};
  if (overrides.token !== null) {
    headers.authorization = `Bearer ${overrides.token ?? ADMIN_TOKEN}`;
  }
  return {
    method: overrides.method ?? 'GET',
    headers,
    body: overrides.body,
    query: {},
    cookies: {},
  } as never;
}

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

function passRow(id: string, overrides: Partial<PassRow> = {}): PassRow {
  return {
    id,
    label: `Pass ${id}`,
    password_hash: STORED_HASH,
    created_at: '2026-12-01T10:00:00.000Z',
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    revoked_at: null,
    ai_seconds_cap: 7200,
    ai_seconds_used: 900,
    last_used_at: '2026-12-02T09:00:00.000Z',
    ...overrides,
  };
}

/**
 * A PostgREST double over an in-memory row list. Answers the reads demoPasses.ts
 * makes and applies the writes, so a create-then-list test reads what it wrote.
 */
function stubDatabase(rows: PassRow[], options: { status?: number } = {}) {
  const calls: Array<{ method: string; url: string; body: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ method, url, body });

      const reply = (payload: unknown, status = options.status ?? 200) =>
        new Response(payload === null ? null : JSON.stringify(payload), {
          status,
          headers: payload === null ? undefined : { 'content-type': 'application/json' },
        });
      if (options.status !== undefined && options.status >= 400) {
        return reply({ message: 'refused' }, options.status);
      }

      if (url.includes('rpc/demo_pass_use_ai_seconds')) return reply(0);

      if (method === 'POST' && url.includes('demo_passes')) {
        const written = JSON.parse(body) as Record<string, unknown>;
        const created = passRow(`pass-${rows.length + 1}`, {
          label: String(written.label ?? ''),
          password_hash: String(written.password_hash ?? ''),
          expires_at: String(written.expires_at ?? ''),
          ai_seconds_cap: Number(written.ai_seconds_cap ?? 0),
          ai_seconds_used: 0,
        });
        rows.push(created);
        return reply([created]);
      }

      const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
      const params = new URLSearchParams(query);
      let found = [...rows];
      const idFilter = params.get('id');
      if (idFilter?.startsWith('eq.')) found = found.filter((r) => r.id === idFilter.slice(3));

      if (method === 'PATCH') {
        const written = JSON.parse(body) as Partial<PassRow>;
        for (const r of found) Object.assign(r, written);
        return reply(null, 204);
      }
      return reply(found);
    }),
  );
  return calls;
}

describe('/api/admin/passes', () => {
  const originalEnv = process.env;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    process.env = {
      ...originalEnv,
      VIEWPOINT_CONFIG: CONFIG,
      JWT_SECRET,
      T: 'x',
      U: 'x',
      K: 'x',
    };
    delete process.env.ACCESS_MODE;
    delete process.env.DEMO_PASS_DEFAULT_DAYS;
    delete process.env.DEMO_PASS_DEFAULT_AI_MINUTES;
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function call(req: unknown): Promise<MockRes> {
    const { handler } = await import('../passes.ts');
    const res = createMockRes();
    await handler(req as never, res as never);
    return res;
  }

  // ─── The door ─────────────────────────────────────────────────────────────

  it('requires an admin, for every verb', async () => {
    stubDatabase([passRow('pass-1')]);

    expect((await call(adminReq({ token: null }))).statusCode).toBe(401);
    expect((await call(adminReq({ token: 'not-a-token' }))).statusCode).toBe(401);
    expect(
      (await call(adminReq({ method: 'POST', token: null, body: { label: 'Acme' } })))
        .statusCode,
    ).toBe(401);
    // A signed-in non-admin is 403, not 401: they are known, they are just not
    // an administrator.
    expect(
      (await call(adminReq({ token: makeAdminJwt('user-2', 'member') }))).statusCode,
    ).toBe(403);
  });

  it('rejects anything but GET and POST', async () => {
    stubDatabase([passRow('pass-1')]);
    const res = await call(adminReq({ method: 'DELETE' }));
    expect(res.statusCode).toBe(405);
    expect(res.headers.Allow).toBe('GET, POST');
  });

  it('never lets any response be cached', async () => {
    stubDatabase([passRow('pass-1')]);
    // Set before the auth check, so a 401 is not cacheable either.
    expect((await call(adminReq({ token: null }))).headers['Cache-Control']).toBe('no-store');
    expect((await call(adminReq())).headers['Cache-Control']).toBe('no-store');
    expect(
      (await call(adminReq({ method: 'POST', body: { label: 'Acme' } }))).headers['Cache-Control'],
    ).toBe('no-store');
  });

  // ─── GET ──────────────────────────────────────────────────────────────────

  describe('GET', () => {
    it('lists the passes with what the admin screen needs, and no hash', async () => {
      stubDatabase([
        passRow('pass-1', { label: 'Acme, Jan 12' }),
        passRow('pass-2', { revoked_at: new Date().toISOString() }),
      ]);

      const res = await call(adminReq());

      expect(res.statusCode).toBe(200);
      const body = res.body as { passes: Array<Record<string, unknown>> };
      expect(body.passes).toHaveLength(2);
      expect(body.passes[0]).toEqual({
        id: 'pass-1',
        label: 'Acme, Jan 12',
        createdAt: '2026-12-01T10:00:00.000Z',
        expiresAt: expect.any(String),
        revokedAt: null,
        lastUsedAt: '2026-12-02T09:00:00.000Z',
        aiSecondsCap: 7200,
        aiSecondsUsed: 900,
        aiMinutesLeft: 105,
        active: true,
      });
      expect(body.passes[1].active).toBe(false);
      expect(JSON.stringify(res.body)).not.toContain(STORED_HASH);
      expect(JSON.stringify(res.body)).not.toContain('password_hash');
    });

    it('carries the deployment’s defaults, so the form does not have to guess them', async () => {
      stubDatabase([passRow('pass-1')]);

      // With neither variable set (beforeEach deletes both) the answer is the
      // built-in pair. The screen pre-fills its two number fields from THIS, so a
      // deployment that sets them shows the number the server would apply — one
      // bundle is served to every install and cannot hold the difference.
      expect(((await call(adminReq())).body as { defaults: unknown }).defaults).toEqual({
        days: 7,
        aiMinutes: 120,
      });
    });

    it('carries the defaults the deployment actually set', async () => {
      stubDatabase([passRow('pass-1')]);
      process.env.DEMO_PASS_DEFAULT_DAYS = '3';
      process.env.DEMO_PASS_DEFAULT_AI_MINUTES = '45';

      expect(((await call(adminReq())).body as { defaults: unknown }).defaults).toEqual({
        days: 3,
        aiMinutes: 45,
      });
    });

    it('says the store is unavailable rather than showing an empty list', async () => {
      stubDatabase([passRow('pass-1')], { status: 503 });

      const res = await call(adminReq());

      // [] means "no passes yet" and 503 means "this deployment has no database
      // to keep them in". Conflating them shows an operator an empty table on a
      // deployment that has rows.
      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual({ error: 'passes_unavailable' });
    });
  });

  // ─── POST create ──────────────────────────────────────────────────────────

  describe('POST (create)', () => {
    it('returns the plaintext password, once, and no hash', async () => {
      const calls = stubDatabase([]);

      const res = await call(adminReq({ method: 'POST', body: { label: 'Acme, Jan 12' } }));

      expect(res.statusCode).toBe(200);
      const body = res.body as {
        ok: boolean;
        password: string;
        pass: Record<string, unknown>;
      };
      expect(body.ok).toBe(true);
      expect(body.password).toMatch(/^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
      expect(body.pass.id).toBe('pass-1');
      // The password appears in the body exactly once, as `password`, and the
      // stored hash appears nowhere in it.
      expect(JSON.stringify(res.body).split(body.password)).toHaveLength(2);
      expect(JSON.stringify(res.body)).not.toContain(STORED_HASH);
      expect(res.headers['Cache-Control']).toBe('no-store');

      // What was written is a hash of that password, not the password.
      const written = JSON.parse(calls[0].body) as Record<string, unknown>;
      expect(written.password_hash).not.toBe(body.password);
      expect(String(written.password_hash)).toMatch(/^[0-9a-f]{16}:[0-9a-f]{64}$/);
      // And the password never reaches the log either.
      expect(logSpy.mock.calls.flat().join(' ')).not.toContain(body.password);
    });

    it('uses the deployment defaults when days and aiMinutes are omitted', async () => {
      const calls = stubDatabase([]);
      process.env.DEMO_PASS_DEFAULT_DAYS = '3';
      process.env.DEMO_PASS_DEFAULT_AI_MINUTES = '45';
      const before = Date.now();

      await call(adminReq({ method: 'POST', body: { label: 'Acme' } }));

      const written = JSON.parse(calls[0].body) as Record<string, unknown>;
      expect(written.ai_seconds_cap).toBe(45 * 60);
      const expiresAt = Date.parse(String(written.expires_at));
      expect(expiresAt - before).toBeGreaterThan(2.99 * 24 * 60 * 60 * 1000);
      expect(expiresAt - before).toBeLessThanOrEqual(3 * 24 * 60 * 60 * 1000 + 1000);
    });

    it('falls back to 7 days and 120 minutes with nothing configured', async () => {
      const calls = stubDatabase([]);

      await call(adminReq({ method: 'POST', body: { label: 'Acme' } }));

      const written = JSON.parse(calls[0].body) as Record<string, unknown>;
      expect(written.ai_seconds_cap).toBe(120 * 60);
      const expiresAt = Date.parse(String(written.expires_at));
      expect(expiresAt - Date.now()).toBeGreaterThan(6.99 * 24 * 60 * 60 * 1000);
    });

    it('lets the request override the defaults', async () => {
      const calls = stubDatabase([]);
      process.env.DEMO_PASS_DEFAULT_DAYS = '3';

      await call(adminReq({ method: 'POST', body: { label: 'Acme', days: 30, aiMinutes: 15 } }));

      const written = JSON.parse(calls[0].body) as Record<string, unknown>;
      expect(written.ai_seconds_cap).toBe(15 * 60);
      expect(Date.parse(String(written.expires_at)) - Date.now()).toBeGreaterThan(
        29 * 24 * 60 * 60 * 1000,
      );
    });

    it('requires a label, because an unnamed pass is one nobody dares revoke', async () => {
      const calls = stubDatabase([]);

      for (const label of [undefined, null, '', '   ', 42, 'x'.repeat(201)]) {
        const res = await call(adminReq({ method: 'POST', body: { label } }));
        expect(res.statusCode, JSON.stringify(label)).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_body', fields: ['label'] });
      }
      expect(calls).toHaveLength(0);
    });

    it('refuses a count that is present and unusable, rather than defaulting it', async () => {
      const calls = stubDatabase([]);

      const res = await call(adminReq({ method: 'POST', body: { label: 'Acme', days: -3 } }));
      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_body', fields: ['days'] });

      const res2 = await call(adminReq({ method: 'POST', body: { label: 'Acme', aiMinutes: 0 } }));
      expect(res2.statusCode).toBe(400);
      expect(res2.body).toEqual({ error: 'invalid_body', fields: ['aiMinutes'] });

      expect(calls).toHaveLength(0);
    });

    it('answers 503 when the pass could not be stored, and gives no password', async () => {
      stubDatabase([], { status: 500 });

      const res = await call(adminReq({ method: 'POST', body: { label: 'Acme' } }));

      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual({ error: 'passes_unavailable' });
      // No password for a pass that does not exist: handing one over would leave
      // an admin reading out a credential that admits nobody.
      expect(JSON.stringify(res.body)).not.toContain('password');
    });
  });

  // ─── POST revoke / extend ─────────────────────────────────────────────────

  describe('POST (revoke)', () => {
    it('revokes by id and answers with no hash', async () => {
      const rows = [passRow('pass-1')];
      const calls = stubDatabase(rows);

      const res = await call(
        adminReq({ method: 'POST', body: { action: 'revoke', id: 'pass-1' } }),
      );

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ ok: true, id: 'pass-1' });
      expect(rows[0].revoked_at).not.toBeNull();
      expect(calls.some((call) => call.method === 'PATCH')).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain(STORED_HASH);
    });

    it('requires an id', async () => {
      const calls = stubDatabase([passRow('pass-1')]);

      const res = await call(adminReq({ method: 'POST', body: { action: 'revoke' } }));

      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_body', fields: ['id'] });
      expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);
    });

    it('does not confirm which ids exist when the write fails', async () => {
      stubDatabase([passRow('pass-1')], { status: 500 });

      const missing = await call(
        adminReq({ method: 'POST', body: { action: 'revoke', id: 'no-such-pass' } }),
      );

      // One code for "no such pass" and "the database refused": telling them
      // apart would confirm which ids exist.
      expect(missing.statusCode).toBe(503);
      expect(missing.body).toEqual({ error: 'passes_unavailable' });
    });
  });

  describe('POST (extend)', () => {
    it('extends by the given number of days', async () => {
      const rows = [passRow('pass-1')];
      stubDatabase(rows);

      const res = await call(
        adminReq({ method: 'POST', body: { action: 'extend', id: 'pass-1', days: 14 } }),
      );

      expect(res.statusCode).toBe(200);
      const body = res.body as { ok: boolean; pass: Record<string, unknown> };
      expect(body.ok).toBe(true);
      expect(body.pass.id).toBe('pass-1');
      expect(JSON.stringify(res.body)).not.toContain(STORED_HASH);
      // No password comes back: extending a pass does not make a new one.
      expect(JSON.stringify(res.body)).not.toContain('"password"');
    });

    it('answers 503 for a pass that is not there', async () => {
      stubDatabase([passRow('pass-1')]);

      const res = await call(
        adminReq({ method: 'POST', body: { action: 'extend', id: 'no-such-pass', days: 14 } }),
      );

      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual({ error: 'passes_unavailable' });
    });
  });

  it('refuses an action it does not have', async () => {
    const calls = stubDatabase([passRow('pass-1')]);

    const res = await call(
      adminReq({ method: 'POST', body: { action: 'delete', id: 'pass-1' } }),
    );

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_body', fields: ['action'] });
    // In particular, an unknown action is not a delete: the row is the record of
    // what a demo spent, and nothing in this endpoint removes one.
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
  });
});
