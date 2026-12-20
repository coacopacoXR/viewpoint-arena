// The two ways a visitor learns their demo pass is gone (task 10e).
//
// In ACCESS_MODE=passes the proxy refuses requests at the door rather than
// answering them (deploy/nginx/proxy.conf): PostgREST, Realtime, /api/reviews/ and
// the room socket on 8443 all sit behind auth_request. So a pass revoked or lapsed
// MID-MEETING shows up in the browser as two different things, and neither one is
// a message anybody can read:
//
//   * a 401 from /rest/v1/, which supabase-js hands to its caller as an ordinary
//     `{ error }` — indistinguishable from a database problem, so every caller
//     would take its usual "unavailable" branch and the room would carry on empty;
//   * a room socket that closes, because the WebSocket API hides the HTTP status of
//     a failed handshake. PartySocket then reconnects on a backoff forever, which
//     is right for a dropped network and wrong for a revoked pass.
//
// Both are reported to the front-door gate, which asks /api/access and locks this
// browser out only if the server agrees. That handover — not the gate's own state
// machine, which lib/access/__tests__/accessGate.test.ts pins — is what is tested
// here: which refusals are reported, and which are not.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, screen, cleanup, act, waitFor } from '@testing-library/react';

interface Listener { (event: unknown): void }

class FakeSocket {
  static last: FakeSocket | null = null;
  readyState = 1; // WebSocket.OPEN
  sent: string[] = [];
  listeners = new Map<string, Set<Listener>>();

  constructor(_opts: unknown) {
    FakeSocket.last = this;
  }

  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn);
  }

  send(data: string) {
    this.sent.push(data);
  }

  /**
   * What a real socket does when it closes, for any reason: it tells its
   * listeners. A refused handshake (nginx answering 401 before the upgrade) and a
   * room the visitor walked out of both arrive as this, with no status attached —
   * which is the whole reason the gate has to ask the server which one it was.
   */
  close() {
    this.readyState = 3; // WebSocket.CLOSED
    for (const fn of this.listeners.get('close') ?? []) fn({ code: 1006 });
  }
}

vi.mock('partysocket', () => ({ default: FakeSocket }));

// Imported after the mock is registered, as lib/__tests__/joinKnock.test.tsx does.
const { usePartyPresence } = await import('../usePartyPresence');
const { accessGuardedFetch } = await import('../supabase');
const { useAccessGate, resetAccessGateForTests } = await import(
  '../access/useAccessGate.ts'
);
const { PASS_INVALID_MESSAGE } = await import('../access/demoPassMessages.ts');

/** Admitted, with a pass in hand: what a working meeting looks like. */
const PASSES_UNLOCKED = {
  required: true,
  unlocked: true,
  mode: 'passes',
  label: 'Acme, 12 Jan',
  expiresAt: '2027-01-12T10:00:00.000Z',
  aiMinutesLeft: 105,
};

/** The same endpoint once the pass has been revoked. */
const PASSES_LOCKED = { required: true, unlocked: false, mode: 'passes' };

/** What /api/access answers now, and what everything else answers. */
let gateAnswer: unknown = PASSES_UNLOCKED;
let otherStatus = 200;
let asked: string[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function stubFetch(): void {
  asked = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      if (url.includes('/api/access')) {
        asked.push(url);
        return json(gateAnswer);
      }
      return json({ message: 'refused before it reached the service' }, otherStatus);
    }),
  );
}

/** The gate in the state a working meeting is in, with the hook to read it by. */
async function inAMeeting() {
  gateAnswer = PASSES_UNLOCKED;
  otherStatus = 200;
  stubFetch();
  const { result } = renderHook(() => useAccessGate());
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.mode).toBe('passes');
  expect(result.current.unlocked).toBe(true);
  return result;
}

function socket(): FakeSocket {
  const s = FakeSocket.last;
  if (!s) throw new Error('no socket was created');
  return s;
}

beforeEach(() => {
  FakeSocket.last = null;
  resetAccessGateForTests();
  localStorage.setItem('vp_user', JSON.stringify({ name: 'Maria', color: '#fff' }));
  sessionStorage.setItem('vp_userId', 'user-maria');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// ─── PostgREST, through the fetch supabase-js is built with ─────────────────

describe('lib/supabase.ts — a 401 from /rest/v1/', () => {
  it('is reported, and the visitor ends up back at the gate', async () => {
    const result = await inAMeeting();

    // The pass is revoked while the room is open: from here on nginx answers 401
    // and PostgREST never sees the query.
    gateAnswer = PASSES_LOCKED;
    otherStatus = 401;

    await act(async () => {
      const res = await accessGuardedFetch('https://demo.example.com/rest/v1/tracker_items?select=*');
      // The caller still gets its answer: this is a report, not a rewrite, and
      // every repo in the app already has a branch for an error result.
      expect(res.status).toBe(401);
    });

    await waitFor(() => expect(result.current.unlocked).toBe(false));
    expect(result.current.error).toBe(PASS_INVALID_MESSAGE);
  });

  it('is not reported when the front door still admits this visitor', async () => {
    const result = await inAMeeting();
    otherStatus = 401;

    await act(async () => {
      await accessGuardedFetch('https://demo.example.com/rest/v1/tracker_items?select=*');
    });

    // A 401 has causes that are not a lost pass — a row-level rule, a rotated key.
    // The gate asked, the server said "still admitted", and the meeting carries on.
    expect(result.current.unlocked).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('ignores a 401 from GoTrue, which is a wrong password on the SIGN-IN screen', async () => {
    const result = await inAMeeting();
    gateAnswer = PASSES_LOCKED;
    otherStatus = 401;
    const askedBefore = asked.length;

    await act(async () => {
      await accessGuardedFetch('https://demo.example.com/auth/v1/token?grant_type=password');
    });

    expect(result.current.unlocked).toBe(true);
    // Not one question asked. supabase-js uses the same fetch for /auth/v1/, and
    // reporting a failed sign-in would tell somebody who has not got in yet that
    // their demo pass expired.
    expect(asked).toHaveLength(askedBefore);
  });

  it('ignores an answer that is not a refusal', async () => {
    const result = await inAMeeting();
    gateAnswer = PASSES_LOCKED;
    otherStatus = 200;
    const askedBefore = asked.length;

    await act(async () => {
      await accessGuardedFetch('https://demo.example.com/rest/v1/tracker_items?select=*');
    });

    expect(result.current.unlocked).toBe(true);
    expect(asked).toHaveLength(askedBefore);
  });
});

// ─── The room socket ────────────────────────────────────────────────────────

/** The room, plus a read-out of the gate that decides whether it stays on screen. */
function Harness() {
  usePartyPresence('room-1');
  const gate = useAccessGate();
  return (
    <div>
      <div data-testid="gate">{gate.unlocked ? 'in' : 'out'}</div>
      {gate.error && <div data-testid="why">{gate.error}</div>}
    </div>
  );
}

describe('lib/usePartyPresence.ts — a room socket that closes', () => {
  async function inARoom() {
    gateAnswer = PASSES_UNLOCKED;
    otherStatus = 200;
    stubFetch();
    const view = render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('gate').textContent).toBe('in'));
    return view;
  }

  it('is reported, because a refused handshake is invisible as a 401', async () => {
    await inARoom();
    gateAnswer = PASSES_LOCKED;

    // nginx answered the handshake with 401. All JavaScript ever sees is a close,
    // and PartySocket's reconnect would otherwise keep a visitor in a room that can
    // never open.
    act(() => { socket().close(); });

    await waitFor(() => expect(screen.getByTestId('gate').textContent).toBe('out'));
    // And the reason is on the snapshot the gate screen reads, so what the visitor
    // gets is the password form with an explanation, not a room that went quiet.
    expect(screen.getByTestId('why').textContent).toBe(PASS_INVALID_MESSAGE);
  });

  it('changes nothing when the socket closes for any other reason', async () => {
    await inARoom();
    const askedBefore = asked.length;

    act(() => { socket().close(); });
    await waitFor(() => expect(asked.length).toBeGreaterThan(askedBefore));

    // Asked, and the front door said the pass is fine: a network blip costs one
    // small GET and the reconnect carries on.
    expect(screen.getByTestId('gate').textContent).toBe('in');
  });

  it('is NOT reported when this hook closes the socket itself on leaving the room', async () => {
    const view = await inARoom();
    const askedBefore = asked.length;

    view.unmount();
    await act(async () => {
      await Promise.resolve();
    });

    // Walking out of a room is not a refusal, and the listener comes off before the
    // close it would otherwise hear.
    expect(asked).toHaveLength(askedBefore);
  });
});
