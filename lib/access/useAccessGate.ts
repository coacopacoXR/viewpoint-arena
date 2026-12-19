// Client-side state for the front-door access gate.
//
// Learns from GET /api/access whether the deployment requires a password and
// whether this browser is already unlocked. The gate screen
// (pages/AccessGatePage.tsx) is shown by App.tsx when required && !unlocked.
//
// The state lives in THIS MODULE, not in each component, and is read through
// useSyncExternalStore. That matters: the wrapper that decides whether to show
// the gate and the gate screen that submits the password are different
// components, so per-component useState gave them separate copies — entering
// the right password flipped the screen's own copy and the wrapper never heard,
// leaving the user staring at the gate after a successful unlock (found live
// 2026-09-23).
//
// When the endpoint is unreachable (local dev without the server, or the SPA
// fallback returning HTML) the state resolves to
// { required: false, unlocked: true } — the open behaviour — so a missing
// server never locks the UI.
//
// Since ACCESS_MODE=passes the snapshot also carries WHICH mode the deployment
// is in and what it told us about the visitor's own pass. Both come from the
// same GET the gate already makes — api/access.ts answers `mode: 'passes'` plus
// { label, expiresAt, aiMinutesLeft } in that mode and neither field in password
// mode — so nothing here is a second request, and the three things that need to
// know (the gate screen's copy, the admin console's Demo passes section, the
// lobby's demo notice) read one snapshot instead of asking the server three
// times. `mode` defaults to 'password', which is what a deployment that has
// never heard of ACCESS_MODE is.

import { useCallback, useSyncExternalStore } from 'react';
import { PASS_INVALID_MESSAGE } from './demoPassMessages.ts';

/** What a visitor is told about their own pass. Mirrors passView in api/access.ts. */
export interface VisitorPass {
  label: string;
  /** ISO timestamp. The pass stops working at this moment. */
  expiresAt: string;
  aiMinutesLeft: number;
}

interface AccessState {
  required: boolean;
  unlocked: boolean;
  loading: boolean;
  error: string | null;
  /** The front-door mode. 'password' is every deployment without ACCESS_MODE=passes. */
  mode: 'password' | 'passes';
  /** The visitor's own pass, or null outside passes mode / before unlocking. */
  pass: VisitorPass | null;
}

const OPEN: AccessState = {
  required: false,
  unlocked: true,
  loading: false,
  error: null,
  mode: 'password',
  pass: null,
};

let state: AccessState = { ...OPEN, loading: true };
const listeners = new Set<() => void>();
let started = false;

function setState(next: AccessState): void {
  state = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!started) {
    started = true;
    void refresh();
  }
  return () => { listeners.delete(listener); };
}

function getSnapshot(): AccessState {
  return state;
}

/** The body of either verb, as loosely as the endpoint actually sends it. */
interface AccessResponse {
  required?: unknown;
  unlocked?: unknown;
  mode?: unknown;
  label?: unknown;
  expiresAt?: unknown;
  aiMinutesLeft?: unknown;
}

/**
 * The visitor's own pass out of a passes-mode answer, or null when it carries none.
 *
 * `expiresAt` is the field the lobby notice exists to show, so an answer without a
 * usable one is treated as "no pass" rather than half-parsed into a notice with no
 * date in it. Password mode never sends any of these fields and gets null, which is
 * the same answer — the two are indistinguishable to every reader, and should be.
 */
function passOf(data: AccessResponse): VisitorPass | null {
  if (typeof data.expiresAt !== 'string' || data.expiresAt === '') return null;
  return {
    label: typeof data.label === 'string' ? data.label : '',
    expiresAt: data.expiresAt,
    aiMinutesLeft: typeof data.aiMinutesLeft === 'number' ? data.aiMinutesLeft : 0,
  };
}

function modeOf(data: AccessResponse, fallback: AccessState['mode']): AccessState['mode'] {
  return data.mode === 'passes' ? 'passes' : fallback;
}

async function refresh(): Promise<void> {
  try {
    const res = await fetch('/api/access');
    if (!res.ok) throw new Error(`status ${res.status}`);
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('application/json')) {
      setState(OPEN); // SPA fallback served index.html — treat as open.
      return;
    }
    const data = (await res.json()) as AccessResponse;
    setState({
      required: !!data.required,
      unlocked: !!data.unlocked,
      loading: false,
      error: null,
      mode: modeOf(data, 'password'),
      pass: passOf(data),
    });
  } catch {
    setState(OPEN); // Endpoint unreachable — fall back to open.
  }
}

/** Exported for tests: forget everything and re-read on the next subscribe. */
export function resetAccessGateForTests(): void {
  state = { ...OPEN, loading: true };
  started = false;
  listeners.clear();
}

export function useAccessGate() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const submit = useCallback(async (password: string): Promise<string | null> => {
    try {
      const res = await fetch('/api/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (res.status === 429) return 'Too many attempts. Wait a minute.';
      if (res.status === 401) {
        // Passes mode gets ONE message for a wrong, a revoked, an expired and a
        // never-issued password, and it is the same one whatever the server's
        // `error` field said — see PASS_INVALID_MESSAGE for why the four are not
        // told apart. Password mode keeps the sentence it has always shown.
        return state.mode === 'passes' ? PASS_INVALID_MESSAGE : 'Wrong password.';
      }
      if (!res.ok) return 'Something went wrong. Try again.';
      const data = (await res.json().catch(() => ({}))) as AccessResponse;
      // Module-level, so every consumer — including the wrapper that decides
      // whether the gate is shown at all — sees the unlock.
      //
      // The POST answer carries the pass in passes mode, so the lobby notice has
      // the expiry date without a second round trip; `?? state.pass` keeps the GET's
      // copy when a password-mode answer (which has no pass fields) comes back.
      setState({
        ...state,
        unlocked: true,
        loading: false,
        error: null,
        mode: modeOf(data, state.mode),
        pass: passOf(data) ?? state.pass,
      });
      return null;
    } catch {
      return 'Could not reach the server.';
    }
  }, []);

  return { ...snapshot, submit };
}
