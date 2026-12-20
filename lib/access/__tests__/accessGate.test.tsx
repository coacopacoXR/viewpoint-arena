// Tests for the access gate: the useAccessGate hook and the AccessGate wrapper.
//
// The hook fetches GET /api/access and exposes { required, unlocked, loading },
// plus — since ACCESS_MODE=passes — the mode itself and the visitor's own pass.
// The wrapper renders children when unlocked and the fallback when not.
// When the endpoint is unreachable or returns HTML (SPA fallback), the hook
// resolves to { required: false, unlocked: true } — fail-open.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, render, screen, cleanup } from '@testing-library/react';
import React from 'react';
import {
  useAccessGate,
  noteAccessRefused,
  resetAccessGateForTests,
} from '../useAccessGate.ts';
import { AccessGate } from '../AccessGate.tsx';
import { PASS_INVALID_MESSAGE } from '../demoPassMessages.ts';

function mockFetchJson(body: unknown, status = 200) {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
}

function mockFetchHtml() {
  return vi.fn(async () =>
    new Response('<!DOCTYPE html><html></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    }),
  );
}

function mockFetchFail() {
  return vi.fn(async () => { throw new Error('network error'); });
}

describe('useAccessGate', () => {
  beforeEach(() => {
    // The gate state is module-level (one per page, shared by the wrapper
    // and the gate screen), so each test starts from a clean slate.
    resetAccessGateForTests();
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves to required=true, unlocked=false when the server says so', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ required: true, unlocked: false }));
    const { result } = renderHook(() => useAccessGate());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.required).toBe(true);
    expect(result.current.unlocked).toBe(false);
  });

  it('resolves to required=false when no password is configured', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ required: false, unlocked: true }));
    const { result } = renderHook(() => useAccessGate());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.required).toBe(false);
    expect(result.current.unlocked).toBe(true);
  });

  it('fails open when the endpoint returns HTML (SPA fallback)', async () => {
    vi.stubGlobal('fetch', mockFetchHtml());
    const { result } = renderHook(() => useAccessGate());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.required).toBe(false);
    expect(result.current.unlocked).toBe(true);
  });

  it('fails open when the endpoint is unreachable', async () => {
    vi.stubGlobal('fetch', mockFetchFail());
    const { result } = renderHook(() => useAccessGate());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.required).toBe(false);
    expect(result.current.unlocked).toBe(true);
  });

  it('submit returns null on success and flips unlocked', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, opts?: RequestInit) => {
      if (opts?.method === 'POST') {
        return new Response(JSON.stringify({ unlocked: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ required: true, unlocked: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const { result } = renderHook(() => useAccessGate());
    await vi.waitFor(() => expect(result.current.loading).toBe(false));

    let err: string | null = null;
    await act(async () => {
      err = await result.current.submit('correct');
    });
    expect(err).toBeNull();
    expect(result.current.unlocked).toBe(true);
  });

  it('submit returns an error string on 401', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, opts?: RequestInit) => {
      if (opts?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'wrong_password' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ required: true, unlocked: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const { result } = renderHook(() => useAccessGate());
    await vi.waitFor(() => expect(result.current.loading).toBe(false));

    let err: string | null = null;
    await act(async () => {
      err = await result.current.submit('wrong');
    });
    expect(err).toBe('Wrong password.');
  });
});

// ─── ACCESS_MODE=passes ─────────────────────────────────────────────────────
//
// api/access.ts answers `mode: 'passes'` plus the visitor's own pass in that mode,
// and neither field in any other. Three things read the snapshot: the gate screen's
// copy, the admin console's Demo passes section, and the lobby's demo notice — so
// the mode and the pass have to be on it, and a refused password has to produce ONE
// sentence whatever the server called the reason.

const PASSES_GET = {
  required: true,
  unlocked: false,
  mode: 'passes',
};

const PASSES_UNLOCKED = {
  required: true,
  unlocked: true,
  mode: 'passes',
  label: 'Acme, 12 Jan',
  expiresAt: '2027-01-12T10:00:00.000Z',
  aiMinutesLeft: 105,
};

describe('useAccessGate in passes mode', () => {
  beforeEach(() => {
    resetAccessGateForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports the mode and the pass the server described', async () => {
    vi.stubGlobal('fetch', mockFetchJson(PASSES_UNLOCKED));
    const { result } = renderHook(() => useAccessGate());

    await vi.waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.mode).toBe('passes');
    expect(result.current.pass).toEqual({
      label: 'Acme, 12 Jan',
      expiresAt: '2027-01-12T10:00:00.000Z',
      aiMinutesLeft: 105,
    });
  });

  it('is password mode, with no pass, on a deployment that does not say', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ required: true, unlocked: false }));
    const { result } = renderHook(() => useAccessGate());

    await vi.waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.mode).toBe('password');
    expect(result.current.pass).toBeNull();
  });

  it('has no pass when the answer is passes mode but carries no usable expiry', async () => {
    // The date is the reason the notice exists, so a half-parsed pass would be a
    // banner with nothing in it. Absent is the honest answer.
    vi.stubGlobal('fetch', mockFetchJson(PASSES_GET));
    const { result } = renderHook(() => useAccessGate());

    await vi.waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.mode).toBe('passes');
    expect(result.current.pass).toBeNull();
  });

  it.each(['wrong_password', 'pass_expired'])(
    'answers one message for a 401 carrying %s',
    async (code) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, opts?: RequestInit) =>
          opts?.method === 'POST'
            ? new Response(JSON.stringify({ error: code }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
              })
            : new Response(JSON.stringify(PASSES_GET), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
        ),
      );

      const { result } = renderHook(() => useAccessGate());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));

      let err: string | null = null;
      await act(async () => {
        err = await result.current.submit('k7pn-2m4q-xj9v');
      });
      expect(err).toBe(PASS_INVALID_MESSAGE);
      expect(result.current.unlocked).toBe(false);
    },
  );

  it('keeps the pass from the answer that unlocked it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, opts?: RequestInit) =>
        opts?.method === 'POST'
          ? new Response(JSON.stringify(PASSES_UNLOCKED), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          : new Response(JSON.stringify(PASSES_GET), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
      ),
    );

    const { result } = renderHook(() => useAccessGate());
    await vi.waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.pass).toBeNull();

    let err: string | null = null;
    await act(async () => {
      err = await result.current.submit('k7pn-2m4q-xj9v');
    });
    expect(err).toBeNull();
    expect(result.current.unlocked).toBe(true);
    // No second request: the lobby notice reads the expiry from this snapshot.
    expect(result.current.pass?.expiresAt).toBe('2027-01-12T10:00:00.000Z');
  });

  it('does not lose the mode when a password-mode answer carries no pass fields', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, opts?: RequestInit) =>
        opts?.method === 'POST'
          ? new Response(JSON.stringify({ unlocked: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          : new Response(JSON.stringify(PASSES_GET), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
      ),
    );

    const { result } = renderHook(() => useAccessGate());
    await vi.waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.submit('k7pn-2m4q-xj9v');
    });
    expect(result.current.mode).toBe('passes');
  });
});

// ─── A pass that dies mid-session ───────────────────────────────────────────
//
// The proxy holds /rest/v1/, /realtime/v1/, /api/reviews/ and the room socket
// behind auth_request in passes mode (deploy/nginx/proxy.conf), so a revoked or
// lapsed pass starts refusing requests while the visitor is in a meeting. Both
// refusals call noteAccessRefused, which re-asks the front door and locks this
// browser out ONLY if the server agrees — a 401 has other causes, and a dropped
// socket has none that JavaScript can read (the WebSocket API hides the status of
// a failed handshake).

describe('noteAccessRefused', () => {
  beforeEach(() => {
    resetAccessGateForTests();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  /** The snapshot a working meeting is in: passes mode, admitted, pass in hand. */
  async function unlockedInPassesMode(body: unknown = PASSES_UNLOCKED) {
    vi.stubGlobal('fetch', mockFetchJson(body));
    const { result } = renderHook(() => useAccessGate());
    await vi.waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.unlocked).toBe(true);
    return result;
  }

  it('locks the visitor out and says why, when the front door agrees the pass is gone', async () => {
    const result = await unlockedInPassesMode();

    // The pass is revoked: the same GET now answers "required, not unlocked".
    vi.stubGlobal('fetch', mockFetchJson(PASSES_GET));
    await act(async () => {
      noteAccessRefused();
    });

    await vi.waitFor(() => expect(result.current.unlocked).toBe(false));
    expect(result.current.required).toBe(true);
    expect(result.current.mode).toBe('passes');
    // The message a refused pass always gets, and the reason the gate screen is
    // not a bare "Password required" to somebody who was in a meeting ten seconds
    // ago. The pass itself is dropped: the lobby notice would otherwise keep
    // promising an expiry date that no longer admits anybody.
    expect(result.current.error).toBe(PASS_INVALID_MESSAGE);
    expect(result.current.pass).toBeNull();
  });

  it('renders the fallback, i.e. the password screen, once it has locked out', async () => {
    vi.stubGlobal('fetch', mockFetchJson(PASSES_UNLOCKED));
    render(
      <AccessGate fallback={<div data-testid="gate-d">GATE</div>}>
        <div data-testid="content-d">CONTENT</div>
      </AccessGate>,
    );
    await vi.waitFor(() => expect(screen.getByTestId('content-d')).toBeTruthy());

    vi.stubGlobal('fetch', mockFetchJson(PASSES_GET));
    await act(async () => {
      noteAccessRefused();
    });

    await vi.waitFor(() => expect(screen.getByTestId('gate-d')).toBeTruthy());
    expect(screen.queryByTestId('content-d')).toBeNull();
  });

  it('does nothing in password mode, where a 401 has never meant the password stopped working', async () => {
    const result = await unlockedInPassesMode({ required: true, unlocked: true });
    expect(result.current.mode).toBe('password');

    const fetchMock = mockFetchJson({ required: true, unlocked: false });
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => {
      noteAccessRefused();
    });

    // Not one request: a PostgREST 401 or a dropped room socket in an ordinary
    // install is a database or a network problem, and throwing somebody who typed
    // the shared password correctly back to the gate would be a regression in
    // every deployment rather than just the demo.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.unlocked).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('stays unlocked when the front door still admits this visitor', async () => {
    const result = await unlockedInPassesMode();

    vi.stubGlobal('fetch', mockFetchJson(PASSES_UNLOCKED));
    await act(async () => {
      noteAccessRefused();
    });

    expect(result.current.unlocked).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('stays unlocked when the front door cannot be reached', async () => {
    const result = await unlockedInPassesMode();

    vi.stubGlobal('fetch', mockFetchFail());
    await act(async () => {
      noteAccessRefused();
    });

    // An unreachable api is not a revoked pass. Locking would end a meeting over a
    // blip; staying costs one more GET on the next refusal.
    expect(result.current.unlocked).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('ignores an answer that is HTML rather than the gate', async () => {
    const result = await unlockedInPassesMode();

    vi.stubGlobal('fetch', mockFetchHtml());
    await act(async () => {
      noteAccessRefused();
    });

    expect(result.current.unlocked).toBe(true);
  });

  it('asks once for a burst of refusals', async () => {
    const result = await unlockedInPassesMode();

    const fetchMock = mockFetchJson(PASSES_UNLOCKED);
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => {
      // A revoked pass is refused by every call in flight at once: one socket and
      // whatever the room's queries were doing. Forty refusals are one question.
      for (let i = 0; i < 40; i += 1) noteAccessRefused();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.unlocked).toBe(true);
  });
});

describe('AccessGate', () => {
  beforeEach(() => {
    // Without this the module-level state (and the "already fetched" flag)
    // survives from the hook tests above, so the wrapper renders last test's
    // answer and never asks the server again.
    resetAccessGateForTests();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders children when not required', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ required: false, unlocked: true }));

    render(
      <AccessGate fallback={<div data-testid="gate-a">GATE</div>}>
        <div data-testid="content-a">CONTENT</div>
      </AccessGate>,
    );

    await vi.waitFor(() => {
      expect(screen.getByTestId('content-a')).toBeTruthy();
      expect(screen.queryByTestId('gate-a')).toBeNull();
    });
  });

  it('renders the fallback when required and not unlocked', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ required: true, unlocked: false }));

    render(
      <AccessGate fallback={<div data-testid="gate-b">GATE</div>}>
        <div data-testid="content-b">CONTENT</div>
      </AccessGate>,
    );

    await vi.waitFor(() => {
      expect(screen.getByTestId('gate-b')).toBeTruthy();
      expect(screen.queryByTestId('content-b')).toBeNull();
    });
  });

  it('renders children when required and unlocked', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ required: true, unlocked: true }));

    render(
      <AccessGate fallback={<div data-testid="gate-c">GATE</div>}>
        <div data-testid="content-c">CONTENT</div>
      </AccessGate>,
    );

    await vi.waitFor(() => {
      expect(screen.getByTestId('content-c')).toBeTruthy();
      expect(screen.queryByTestId('gate-c')).toBeNull();
    });
  });
});

describe('AccessGate on the admin route in passes mode', () => {
  it('shows the admin page instead of the visitor screen', async () => {
    resetAccessGateForTests();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ required: true, unlocked: false, mode: 'passes' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    render(
      <AccessGate adminRoute fallback={<div data-testid="gate-admin">GATE</div>}>
        <div data-testid="admin-page">ADMIN</div>
      </AccessGate>,
    );
    expect(await screen.findByTestId('admin-page')).toBeTruthy();
    expect(screen.queryByTestId('gate-admin')).toBeNull();
    vi.unstubAllGlobals();
  });
});
