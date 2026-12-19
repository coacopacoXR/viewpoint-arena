// @vitest-environment node
//
// Tests for api/_lib/demoPasses.ts — the only door into the demo_passes table.
//
// The database is mocked the way lib/ai/__tests__/settingsStore.test.ts mocks it
// and the way api/admin/__tests__/reviews.test.ts does: globalThis.fetch is
// stubbed, VIEWPOINT_CONFIG points db.serverUrl at a fake PostgREST root, and
// JWT_SECRET is set so the service-role minter produces a token. Every call is
// recorded, because for this module the URL and the body ARE the contract —
// "did it ask for password_hash" and "did it increment in one statement" are
// questions about the request, not about the answer.
//
// What is under test that nothing else covers:
//   * the plaintext password exists exactly once, and no returned type can carry
//     a hash;
//   * only ACTIVE passes can be found by password or by cookie;
//   * getActivePass caches, and the cache cannot keep an expired pass alive;
//   * recordAiUse is one RPC call, so the increment happens in the database.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { hashPassword, verifyPassword } from '../accessControl.ts';
import type { DemoPass } from '../demoPasses.ts';

const JWT_SECRET = 'test-jwt-secret-long-enough-for-hs256'; // gitleaks:allow (fake test value)
const REST_URL = 'http://rest:3000/';

const CONFIG = JSON.stringify({
  plm: { provider: 'none' },
  capture: { provider: 'mock' },
  turn: { provider: 'cloudflare', tokenIdEnv: 'T', apiTokenEnv: 'T' },
  db: { provider: 'supabase', urlEnv: 'U', anonKeyEnv: 'K', serverUrl: REST_URL },
  notifications: [],
  modelImport: { provider: 'genericGltf' },
});

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * A PostgREST double. `handler` decides every answer from the URL and the init,
 * and every call is recorded for the assertions that are really about the
 * request.
 */
function stubRest(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers as HeadersInit).forEach((value, name) => {
        headers[name] = value;
      });
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return handler(String(input), init);
    }),
  );
  return calls;
}

function jsonReply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A row as PostgREST would return one, hash included. */
function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  return {
    id: '11111111-1111-4111-8111-111111111111',
    label: 'Acme, Jan 12',
    password_hash: hashPassword('k7pn-2m4q-xj9v'),
    created_at: '2026-12-01T10:00:00.000Z',
    expires_at: expiresAt,
    revoked_at: null,
    ai_seconds_cap: 7200,
    ai_seconds_used: 0,
    last_used_at: null,
    ...overrides,
  };
}

describe('demoPasses', () => {
  const originalEnv = process.env;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv, JWT_SECRET, VIEWPOINT_CONFIG: CONFIG, T: 'x', U: 'x', K: 'x' };
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function store() {
    return import('../demoPasses.ts');
  }

  // ─── The password ─────────────────────────────────────────────────────────

  describe('generatePassPassword', () => {
    it('is twelve characters from an alphabet with nothing ambiguous in it', async () => {
      const { generatePassPassword } = await store();
      for (let i = 0; i < 200; i++) {
        const password = generatePassPassword();
        expect(password.replace(/-/g, '')).toMatch(/^[abcdefghijkmnpqrstuvwxyz23456789]{12}$/);
        // Read aloud down a phone call, so it is grouped.
        expect(password).toMatch(/^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
      }
    });

    it('is different every time', async () => {
      const { generatePassPassword } = await store();
      const seen = new Set(Array.from({ length: 100 }, () => generatePassPassword()));
      expect(seen.size).toBe(100);
    });
  });

  describe('createPass', () => {
    it('stores a hash of the password it returns, and returns the pass without one', async () => {
      const created = row();
      const calls = stubRest(() => jsonReply([created]));
      const { createPass } = await store();

      const result = await createPass({ label: 'Acme, Jan 12', days: 7, aiMinutes: 120 });

      expect(result).not.toBeNull();
      // The plaintext is here and nowhere else.
      expect(result!.password).toMatch(/^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
      // The pass it answers with cannot carry a hash: the type has no field for
      // one, and this is the assertion that the mapping really drops it even
      // though PostgREST echoed the row back.
      expect(Object.keys(result!.pass).sort()).toEqual([
        'aiSecondsCap',
        'aiSecondsUsed',
        'createdAt',
        'expiresAt',
        'id',
        'label',
        'lastUsedAt',
        'revokedAt',
      ]);
      expect(JSON.stringify(result!.pass)).not.toContain(String(created.password_hash));

      // What was written is a hash OF the returned password, in accessControl's
      // own salted format — so one verifier covers a pass and the shared password.
      expect(calls).toHaveLength(1);
      const written = JSON.parse(calls[0].body) as Record<string, unknown>;
      expect(typeof written.password_hash).toBe('string');
      expect(written.password_hash).not.toBe(result!.password);
      expect(verifyPassword(result!.password, String(written.password_hash))).toBe(true);
    });

    it('stores the budget in seconds and the expiry in days', async () => {
      const calls = stubRest(() => jsonReply([row()]));
      const { createPass } = await store();
      const before = Date.now();

      await createPass({ label: 'Acme', days: 7, aiMinutes: 120 });

      const written = JSON.parse(calls[0].body) as Record<string, unknown>;
      expect(written.ai_seconds_cap).toBe(120 * 60);
      const expiresAt = Date.parse(String(written.expires_at));
      expect(expiresAt - before).toBeGreaterThan(6.99 * 24 * 60 * 60 * 1000);
      expect(expiresAt - before).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000 + 1000);
    });

    it('answers null when the database refuses, rather than a password for no pass', async () => {
      stubRest(() => new Response('nope', { status: 500 }));
      const { createPass } = await store();
      expect(await createPass({ label: 'Acme', days: 7, aiMinutes: 120 })).toBeNull();
    });

    it('answers null when the database cannot be reached at all', async () => {
      stubRest(() => {
        throw new Error('ECONNREFUSED');
      });
      const { createPass } = await store();
      expect(await createPass({ label: 'Acme', days: 7, aiMinutes: 120 })).toBeNull();
    });
  });

  // ─── Reads ────────────────────────────────────────────────────────────────

  describe('listPasses', () => {
    it('never asks for the hash column', async () => {
      const calls = stubRest(() => jsonReply([row(), row({ id: 'pass-2' })]));
      const { listPasses } = await store();

      const passes = await listPasses();

      expect(passes).toHaveLength(2);
      expect(calls[0].url).toContain('demo_passes?select=');
      expect(calls[0].url).not.toContain('password_hash');
      // The admin list is newest first, and bounded so a long-lived demo cannot
      // turn one GET into a full table scan.
      expect(calls[0].url).toContain('order=created_at.desc');
      expect(calls[0].url).toContain('limit=');
    });

    it('answers null, not an empty list, when the store is unreachable', async () => {
      stubRest(() => new Response('nope', { status: 503 }));
      const { listPasses } = await store();
      // The difference matters: api/admin/passes.ts says "no passes yet" for []
      // and "this deployment has no database" for null.
      expect(await listPasses()).toBeNull();
    });
  });

  describe('findPassByPassword', () => {
    it('only looks at passes that are neither revoked nor expired', async () => {
      const calls = stubRest(() => jsonReply([]));
      const { findPassByPassword } = await store();

      await findPassByPassword('k7pn-2m4q-xj9v');

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain('revoked_at=is.null');
      expect(calls[0].url).toMatch(/expires_at=gt\.\d{4}-/);
    });

    it('finds the pass whose hash matches, wherever it sits in the list', async () => {
      const wanted = 'aaaa-bbbb-cccc';
      stubRest(() =>
        jsonReply([
          row({ id: 'pass-1', password_hash: hashPassword('one-one-one-one') }),
          row({ id: 'pass-2', password_hash: hashPassword('two-two-two-two') }),
          row({ id: 'pass-3', password_hash: hashPassword(wanted) }),
        ]),
      );
      const { findPassByPassword } = await store();

      const found = await findPassByPassword(wanted);

      expect(found?.id).toBe('pass-3');
      expect(found).not.toHaveProperty('password_hash');
    });

    it('answers null for a password no active pass has', async () => {
      stubRest(() => jsonReply([row({ password_hash: hashPassword('right-one') })]));
      const { findPassByPassword } = await store();
      expect(await findPassByPassword('wrong-one')).toBeNull();
    });

    it('does not query at all for an empty password', async () => {
      const calls = stubRest(() => jsonReply([row({ password_hash: hashPassword('') })]));
      const { findPassByPassword } = await store();
      expect(await findPassByPassword('')).toBeNull();
      expect(calls).toHaveLength(0);
    });

    it('fails closed when the database is unreachable', async () => {
      stubRest(() => new Response('nope', { status: 500 }));
      const { findPassByPassword } = await store();
      // Not "let them in": a public demo whose database is down locks the door.
      expect(await findPassByPassword('k7pn-2m4q-xj9v')).toBeNull();
    });
  });

  describe('getActivePass', () => {
    it('answers the second call from memory, so a request does not hit the database', async () => {
      const calls = stubRest(() => jsonReply([row({ id: 'pass-1' })]));
      const { getActivePass } = await store();

      const first = await getActivePass('pass-1');
      const second = await getActivePass('pass-1');

      expect(first?.id).toBe('pass-1');
      expect(second?.id).toBe('pass-1');
      expect(calls).toHaveLength(1);
    });

    it('re-reads once the cache is cleared, which is how revocation bites', async () => {
      let revoked = false;
      const calls = stubRest(() =>
        jsonReply(revoked ? [] : [row({ id: 'pass-1' })]),
      );
      const { getActivePass, _resetPassCache } = await store();

      expect((await getActivePass('pass-1'))?.id).toBe('pass-1');
      revoked = true;
      // Still cached: this is the documented window revocation takes to bite.
      expect((await getActivePass('pass-1'))?.id).toBe('pass-1');
      expect(calls).toHaveLength(1);

      _resetPassCache();
      expect(await getActivePass('pass-1')).toBeNull();
      expect(calls).toHaveLength(2);
    });

    it('caches a miss too, so a cookie for a deleted pass is not one query per request', async () => {
      const calls = stubRest(() => jsonReply([]));
      const { getActivePass } = await store();

      expect(await getActivePass('gone')).toBeNull();
      expect(await getActivePass('gone')).toBeNull();
      expect(calls).toHaveLength(1);
    });

    it('does NOT cache a database failure, so one blip is not a 30-second lockout', async () => {
      let failing = true;
      const calls = stubRest(() =>
        failing ? new Response('nope', { status: 500 }) : jsonReply([row({ id: 'pass-1' })]),
      );
      const { getActivePass } = await store();

      expect(await getActivePass('pass-1')).toBeNull();
      failing = false;
      expect((await getActivePass('pass-1'))?.id).toBe('pass-1');
      expect(calls).toHaveLength(2);
    });

    it('stops honouring a cached pass at its own expiry, not at the end of the window', async () => {
      // Expires in 10 s, inside the 30 s cache window: the entry is still fresh
      // when the pass stops being valid, which is the case this pins.
      stubRest(() =>
        jsonReply([row({ id: 'pass-1', expires_at: new Date(Date.now() + 10_000).toISOString() })]),
      );
      const passes = await store();

      expect((await passes.getActivePass('pass-1'))?.id).toBe('pass-1');

      const realNow = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(realNow + 20_000);
      expect(await passes.getActivePass('pass-1')).toBeNull();
      vi.mocked(Date.now).mockRestore();
    });

    it('answers null for an empty id without querying', async () => {
      const calls = stubRest(() => jsonReply([row()]));
      const { getActivePass } = await store();
      expect(await getActivePass('')).toBeNull();
      expect(calls).toHaveLength(0);
    });
  });

  // ─── Writes ───────────────────────────────────────────────────────────────

  describe('revokePass', () => {
    it('sets revoked_at rather than deleting the row', async () => {
      const calls = stubRest(() => new Response(null, { status: 204 }));
      const { revokePass } = await store();

      expect(await revokePass('pass-1')).toBe(true);

      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe('PATCH');
      expect(calls[0].url).toContain('demo_passes?id=eq.pass-1');
      const written = JSON.parse(calls[0].body) as Record<string, unknown>;
      // The row is the record of what the demo spent; ai_seconds_used is the bill.
      expect(Object.keys(written)).toEqual(['revoked_at']);
      // Headers arrive normalised to lower case by the Headers constructor.
      expect(calls[0].headers.prefer).toContain('return=minimal');
    });

    it('drops the pass from the cache, so this instance stops honouring it at once', async () => {
      let revoked = false;
      const calls = stubRest(() => (revoked ? jsonReply([]) : jsonReply([row({ id: 'pass-1' })])));
      const { getActivePass, revokePass } = await store();

      expect((await getActivePass('pass-1'))?.id).toBe('pass-1');
      revoked = true;
      expect(await revokePass('pass-1')).toBe(true);
      expect(await getActivePass('pass-1')).toBeNull();
      expect(calls).toHaveLength(3);
    });

    it('answers false when the database refuses', async () => {
      stubRest(() => new Response('nope', { status: 500 }));
      const { revokePass } = await store();
      expect(await revokePass('pass-1')).toBe(false);
    });
  });

  describe('extendPass', () => {
    it('adds to what a live pass has left', async () => {
      const inThreeDays = Date.now() + 3 * 24 * 60 * 60 * 1000;
      const calls = stubRest((_url, init) =>
        init?.method === 'PATCH'
          ? new Response(null, { status: 204 })
          : jsonReply([row({ id: 'pass-1', expires_at: new Date(inThreeDays).toISOString() })]),
      );
      const { extendPass } = await store();

      const extended = await extendPass('pass-1', 7);

      expect(extended).not.toBeNull();
      // 3 days left + 7 more, not 7 from now.
      expect(Date.parse(extended!.expiresAt) - inThreeDays).toBeLessThanOrEqual(
        7 * 24 * 60 * 60 * 1000,
      );
      expect(Date.parse(extended!.expiresAt) - inThreeDays).toBeGreaterThan(
        6.99 * 24 * 60 * 60 * 1000,
      );
      const patch = calls.find((call) => call.method === 'PATCH');
      expect(JSON.parse(patch!.body)).toEqual({
        expires_at: extended!.expiresAt,
      });
    });

    it('extends a lapsed pass from now, so it does not stay in the past', async () => {
      const lapsed = Date.now() - 24 * 60 * 60 * 1000;
      stubRest((_url, init) =>
        init?.method === 'PATCH'
          ? new Response(null, { status: 204 })
          : jsonReply([row({ id: 'pass-1', expires_at: new Date(lapsed).toISOString() })]),
      );
      const { extendPass } = await store();

      const extended = await extendPass('pass-1', 7);

      expect(extended).not.toBeNull();
      expect(Date.parse(extended!.expiresAt)).toBeGreaterThan(Date.now());
    });

    it('answers null for a pass that is not there', async () => {
      stubRest(() => jsonReply([]));
      const { extendPass } = await store();
      expect(await extendPass('gone', 7)).toBeNull();
    });
  });

  describe('recordAiUse', () => {
    it('is ONE rpc call, so the increment happens in the database', async () => {
      const calls = stubRest(() => jsonReply(45));
      const { recordAiUse } = await store();

      expect(await recordAiUse('pass-1', 15)).toBe(45);

      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe('POST');
      expect(calls[0].url).toBe(`${REST_URL}rpc/demo_pass_use_ai_seconds`);
      expect(JSON.parse(calls[0].body)).toEqual({ p_id: 'pass-1', p_seconds: 15 });
    });

    it('never PATCHes ai_seconds_used, which would be a read-modify-write', async () => {
      const calls = stubRest(() => jsonReply(45));
      const { recordAiUse } = await store();

      await recordAiUse('pass-1', 15);

      expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
      expect(calls.some((call) => call.url.includes('ai_seconds_used='))).toBe(false);
    });

    it('makes no call for a duration that is not positive', async () => {
      const calls = stubRest(() => jsonReply(0));
      const { recordAiUse } = await store();

      expect(await recordAiUse('pass-1', 0)).toBeNull();
      expect(await recordAiUse('pass-1', -5)).toBeNull();
      expect(await recordAiUse('pass-1', Number.NaN)).toBeNull();
      expect(calls).toHaveLength(0);
    });

    it('answers null, and never throws, when the write does not land', async () => {
      stubRest(() => new Response('nope', { status: 500 }));
      const { recordAiUse } = await store();
      // The AI call has already been paid for; failing the user's transcription
      // over the bookkeeping would charge the operator twice.
      expect(await recordAiUse('pass-1', 15)).toBeNull();
    });
  });

  // ─── What a job costs ─────────────────────────────────────────────────────

  describe('transcribedSeconds', () => {
    it('takes the duration from the transcript the provider returned', async () => {
      const { transcribedSeconds } = await store();
      const transcript = [
        { speakerId: 's1', text: 'hold on', startMs: 0, endMs: 2600 },
        { speakerId: 's1', text: 'the weld', startMs: 2600, endMs: 4100 },
      ];
      // max endMs, rounded up. The upload's size is irrelevant when the provider
      // answered with timings.
      expect(transcribedSeconds(transcript, 1)).toBe(5);
    });

    it('falls back to the upload size when the provider gave no timings', async () => {
      const { transcribedSeconds } = await store();
      // A provider that answers `{ text }` produces chunks whose timings are all
      // zero, and then the bytes are the only evidence left.
      expect(transcribedSeconds([{ speakerId: 's1', text: 'hi', startMs: 0, endMs: 0 }], 40_000)).toBe(10);
    });

    it('is zero when there is neither timing nor bytes', async () => {
      const { transcribedSeconds } = await store();
      expect(transcribedSeconds([], 0)).toBe(0);
    });
  });

  describe('the budget arithmetic', () => {
    /** Only the two budget fields matter here, so only those are filled in. */
    function passWith(cap: number, used: number): DemoPass {
      return { aiSecondsCap: cap, aiSecondsUsed: used } as DemoPass;
    }

    it('is spent at the cap, not after it', async () => {
      const { isAiBudgetSpent, aiSecondsLeft } = await store();

      // `>=`: waiting until it has overrun would bill the provider for the call
      // that put it over.
      expect(isAiBudgetSpent(passWith(100, 100))).toBe(true);
      expect(isAiBudgetSpent(passWith(100, 99))).toBe(false);
      expect(aiSecondsLeft(passWith(100, 100))).toBe(0);
      expect(aiSecondsLeft(passWith(100, 99))).toBe(1);
    });

    it('never reports negative seconds left on a pass that overran', async () => {
      const { aiSecondsLeft } = await store();
      expect(aiSecondsLeft(passWith(100, 250))).toBe(0);
    });
  });
});
