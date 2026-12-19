// Tests for the admin console's demo-pass section (task 10d).
//
// Two properties are checked that a fixture-driven test would otherwise miss, and
// both are the reason the screen exists:
//
//   * a plaintext password is rendered ONCE, in the box the create answer opens,
//     and is gone from the document the moment that box is closed. The list this
//     section re-reads cannot carry one, and the fixture below smuggles a
//     `password_hash` into the create answer so a component that echoed what it
//     was handed would fail rather than pass vacuously.
//   * revoking asks in the row. window.confirm is spied on and asserted never
//     called: a modal dialog is the one interaction this console does not use
//     anywhere else, and it cannot be styled, tested or translated.
//
// The dates are compared against the same toLocaleDateString() the component
// calls, so the assertions hold in whatever timezone the suite runs in.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import DemoPassesSection, {
  pasteMessage,
  SEND_ONCE_LINE,
  type AdminPass,
} from '../DemoPassesSection';

const GET_PATH = '/api/admin/passes';

/** A hash the API never returns. Present in the fixture on purpose. */
const LEAKED_HASH = 'argon2id$v=19$m=65536$leaked-hash-that-must-never-render';

/** The password a create answer carries, and the only one that may ever render. */
const PASSWORD = 'k7pn-2m4q-xj9v';

const EXPIRES = '2027-01-12T10:00:00.000Z';

/** The link the paste message is built from, whatever host jsdom is pretending to be. */
const LINK = window.location.origin;

function pass(id: string, overrides: Partial<AdminPass> = {}): AdminPass {
  return {
    id,
    label: id === 'pass-2' ? 'Beta Ltd' : 'Acme, 12 Jan',
    createdAt: '2026-12-01T10:00:00.000Z',
    expiresAt: EXPIRES,
    revokedAt: null,
    lastUsedAt: '2026-12-02T09:00:00.000Z',
    aiSecondsCap: 7200,
    aiSecondsUsed: 900,
    aiMinutesLeft: 105,
    active: true,
    ...overrides,
  };
}

function listBody(
  passes: AdminPass[] = [pass('pass-1'), pass('pass-2')],
  defaults: unknown = { days: 7, aiMinutes: 120 },
) {
  return defaults === null ? { passes } : { passes, defaults };
}

interface StubOptions {
  getStatus?: number;
  getBody?: unknown;
  postStatus?: number;
  /** Overrides the answer for one action. Keyed by the body's `action`, or 'create'. */
  postBody?: Record<string, unknown>;
}

interface RecordedCall {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The answer a POST gets when no override names its action. */
function defaultPostAnswer(action: string, body: Record<string, unknown>): unknown {
  const id = typeof body.id === 'string' ? body.id : 'pass-1';
  if (action === 'revoke') return { ok: true, id };
  if (action === 'extend') {
    return {
      ok: true,
      pass: pass(id, { expiresAt: '2027-01-19T10:00:00.000Z', active: true }),
    };
  }
  return {
    ok: true,
    pass: pass('pass-new', { label: String(body.label ?? ''), createdAt: '2026-12-03T10:00:00.000Z' }),
    password: PASSWORD,
    // Smuggled in. No response from this endpoint carries a hash, and a component
    // that rendered one it was handed would be the leak this file exists to catch.
    password_hash: LEAKED_HASH,
  };
}

function stubFetch(options: StubOptions = {}): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
      calls.push({ url, method, body });
      if (method === 'GET') {
        return jsonResponse(options.getBody ?? listBody(), options.getStatus ?? 200);
      }
      const action = body !== null && typeof body.action === 'string' ? body.action : 'create';
      const override = options.postBody?.[action];
      return jsonResponse(
        override ?? defaultPostAnswer(action, body ?? {}),
        options.postStatus ?? 200,
      );
    }),
  );
  return calls;
}

function posts(calls: RecordedCall[], action: string): RecordedCall[] {
  return calls.filter(
    (c) => c.method === 'POST' && (c.body?.action ?? 'create') === action,
  );
}

/** The rows only exist once the load has settled. */
async function loaded(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId('demo-passes-section')).toBeTruthy());
  await waitFor(() =>
    expect(
      screen.queryByTestId('passes-table') ?? screen.queryByTestId('passes-empty'),
    ).not.toBeNull(),
  );
}

function row(id: string): HTMLElement {
  return screen.getByTestId(`pass-row-${id}`);
}

/** A date rendered exactly the way the component renders one. */
function date(iso: string): string {
  return new Date(Date.parse(iso)).toLocaleDateString();
}

describe('DemoPassesSection', () => {
  let confirmSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    confirmSpy.mockRestore();
    // A test that defined one has to take it away again: `copyText` answers false
    // when the clipboard is missing, and that is the behaviour the last test asserts.
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  // ─── The table ────────────────────────────────────────────────────────────

  it('lists the passes in the order the server sent them, newest first', async () => {
    stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    const ids = Array.from(screen.getByTestId('passes-table').querySelectorAll('tbody tr')).map(
      (tr) => tr.getAttribute('data-testid'),
    );
    expect(ids).toEqual(['pass-row-pass-1', 'pass-row-pass-2']);
    expect(within(row('pass-1')).getByText('Acme, 12 Jan')).toBeTruthy();
    expect(within(row('pass-2')).getByText('Beta Ltd')).toBeTruthy();
  });

  it('shows the expiry, the minutes used of the cap, and when it was last used', async () => {
    stubFetch({
      getBody: listBody([
        pass('pass-1', { aiSecondsUsed: 900, aiSecondsCap: 7200 }),
        pass('pass-2', { lastUsedAt: null, aiSecondsUsed: 0, aiSecondsCap: 3600 }),
      ]),
    });
    render(<DemoPassesSection />);
    await loaded();

    expect(within(row('pass-1')).getByText(date(EXPIRES))).toBeTruthy();
    // 900 s of a 7200 s cap, in the minutes an admin set it in.
    expect(within(row('pass-1')).getByText('15 / 120 min')).toBeTruthy();
    expect(within(row('pass-2')).getByText('0 / 60 min')).toBeTruthy();
    expect(within(row('pass-2')).getByText('Never')).toBeTruthy();
  });

  const STATUSES: Array<[string, Partial<AdminPass>]> = [
    ['active', { active: true, revokedAt: null }],
    ['expired', { active: false, revokedAt: null }],
    ['revoked', { active: false, revokedAt: '2026-12-05T10:00:00.000Z' }],
  ];

  it.each(STATUSES)(
    'says %s from the server’s own answer, not from a second clock',
    async (word, fields) => {
      stubFetch({ getBody: listBody([pass('pass-1', fields)]) });
      render(<DemoPassesSection />);
      await loaded();

      expect(screen.getByTestId('pass-status-pass-1').textContent).toBe(word);
    },
  );

  it('offers neither button for a revoked pass, because neither would do anything', async () => {
    stubFetch({
      getBody: listBody([pass('pass-1', { active: false, revokedAt: '2026-12-05T10:00:00.000Z' })]),
    });
    render(<DemoPassesSection />);
    await loaded();

    expect(screen.getByTestId('extend-pass-1')).toBeDisabled();
    expect(screen.getByTestId('revoke-pass-1')).toBeDisabled();
  });

  it('says an empty list is empty', async () => {
    stubFetch({ getBody: listBody([]) });
    render(<DemoPassesSection />);
    await loaded();

    expect(screen.getByTestId('passes-empty')).toBeTruthy();
    expect(screen.queryByTestId('passes-table')).toBeNull();
  });

  it('says the store is missing rather than showing an empty table', async () => {
    stubFetch({ getStatus: 503, getBody: { error: 'passes_unavailable' } });
    render(<DemoPassesSection />);

    await waitFor(() => expect(screen.getByTestId('passes-load-error')).toBeTruthy());
    // [] would mean "no passes yet" on a deployment that has a table full of them.
    expect(screen.getByTestId('passes-load-error').textContent).toContain(
      'no reachable database to keep them in',
    );
    expect(screen.queryByTestId('passes-table')).toBeNull();
    expect(screen.queryByTestId('passes-empty')).toBeNull();
  });

  // ─── The form ─────────────────────────────────────────────────────────────

  it('pre-fills days and AI minutes from the deployment’s own defaults', async () => {
    stubFetch({ getBody: listBody([], { days: 3, aiMinutes: 45 }) });
    render(<DemoPassesSection />);
    await loaded();

    expect(screen.getByTestId('pass-days')).toHaveValue(3);
    expect(screen.getByTestId('pass-ai-minutes')).toHaveValue(45);
  });

  it('leaves them blank when the server sent none, and omits them so the server decides', async () => {
    const calls = stubFetch({ getBody: listBody([], null) });
    render(<DemoPassesSection />);
    await loaded();

    expect(screen.getByTestId('pass-days')).toHaveValue(null);
    fireEvent.change(screen.getByTestId('pass-label'), { target: { value: 'Acme' } });
    fireEvent.submit(screen.getByTestId('pass-form'));

    await waitFor(() => expect(screen.getByTestId('pass-password')).toBeTruthy());
    // Blank is omitted rather than sent as null or as a number copied from here:
    // an install that set DEMO_PASS_DEFAULT_DAYS gets its own value applied.
    expect(posts(calls, 'create')[0].body).toEqual({ label: 'Acme' });
  });

  it('refuses to make an unnamed pass, and asks nothing of the server', async () => {
    const calls = stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.submit(screen.getByTestId('pass-form'));

    await waitFor(() => expect(screen.getByTestId('passes-form-error')).toBeTruthy());
    expect(screen.getByTestId('passes-form-error').textContent).toContain('label');
    expect(posts(calls, 'create')).toHaveLength(0);
  });

  it('refuses a number that is not a whole one of at least 1, before spending a round trip', async () => {
    const calls = stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.change(screen.getByTestId('pass-label'), { target: { value: 'Acme' } });
    fireEvent.change(screen.getByTestId('pass-days'), { target: { value: '-3' } });
    fireEvent.submit(screen.getByTestId('pass-form'));

    await waitFor(() => expect(screen.getByTestId('passes-form-error')).toBeTruthy());
    expect(posts(calls, 'create')).toHaveLength(0);
  });

  it('names the field the server refused', async () => {
    stubFetch({
      postStatus: 400,
      postBody: { create: { error: 'invalid_body', fields: ['aiMinutes'] } },
    });
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.change(screen.getByTestId('pass-label'), { target: { value: 'Acme' } });
    fireEvent.change(screen.getByTestId('pass-ai-minutes'), { target: { value: '999999999' } });
    fireEvent.submit(screen.getByTestId('pass-form'));

    await waitFor(() => expect(screen.getByTestId('passes-form-error')).toBeTruthy());
    expect(screen.getByTestId('passes-form-error').textContent).toContain('aiMinutes');
  });

  // ─── The password, once ───────────────────────────────────────────────────

  it('shows the new password once, with the line that says it will not come back', async () => {
    stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.change(screen.getByTestId('pass-label'), { target: { value: 'Acme, 12 Jan' } });
    fireEvent.submit(screen.getByTestId('pass-form'));

    await waitFor(() => expect(screen.getByTestId('pass-issued')).toBeTruthy());
    expect(screen.getByTestId('pass-password').textContent).toBe(PASSWORD);
    // Verbatim, apostrophe and all: this is the sentence that tells an operator the
    // box they are looking at is the only one they will get.
    expect(screen.getByText(SEND_ONCE_LINE)).toBeTruthy();
  });

  it('offers a message that is ready to paste: the link, the password and the expiry', async () => {
    stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.change(screen.getByTestId('pass-label'), { target: { value: 'Acme, 12 Jan' } });
    fireEvent.submit(screen.getByTestId('pass-form'));

    await waitFor(() => expect(screen.getByTestId('pass-message')).toBeTruthy());
    const message = (screen.getByTestId('pass-message') as HTMLTextAreaElement).value;
    expect(message).toBe(pasteMessage(LINK, PASSWORD, EXPIRES));
    expect(message).toContain(LINK);
    expect(message).toContain(PASSWORD);
    expect(message).toContain(date(EXPIRES));
  });

  it('copies the whole message when that is the button pressed', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.change(screen.getByTestId('pass-label'), { target: { value: 'Acme, 12 Jan' } });
    fireEvent.submit(screen.getByTestId('pass-form'));
    await waitFor(() => expect(screen.getByTestId('copy-message')).toBeTruthy());

    fireEvent.click(screen.getByTestId('copy-message'));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toBe(pasteMessage(LINK, PASSWORD, EXPIRES));
    expect(screen.getByTestId('copy-message').textContent).toBe('Copied');

    fireEvent.click(screen.getByTestId('copy-password'));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText.mock.calls[1][0]).toBe(PASSWORD);
    expect(screen.getByTestId('copy-password').textContent).toBe('Copied');
  });

  it('says so when the browser will not hand over its clipboard', async () => {
    // An admin console opened over plain http on a LAN has no clipboard API at all.
    // Reporting a copy that did not happen is how a password gets emailed without
    // the password in it.
    stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.change(screen.getByTestId('pass-label'), { target: { value: 'Acme, 12 Jan' } });
    fireEvent.submit(screen.getByTestId('pass-form'));
    await waitFor(() => expect(screen.getByTestId('copy-message')).toBeTruthy());

    fireEvent.click(screen.getByTestId('copy-message'));
    await waitFor(() => expect(screen.getByTestId('copy-failed')).toBeTruthy());
    expect(screen.getByTestId('copy-message').textContent).toBe('Copy message');
  });

  it('drops the password from the page when the box is closed, and keeps the row', async () => {
    stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.change(screen.getByTestId('pass-label'), { target: { value: 'Acme, 12 Jan' } });
    fireEvent.submit(screen.getByTestId('pass-form'));
    await waitFor(() => expect(screen.getByTestId('pass-issued')).toBeTruthy());
    // The new row is in the table already, so closing the box loses nothing but
    // the one thing that cannot be read back.
    expect(row('pass-new')).toBeTruthy();

    fireEvent.click(screen.getByTestId('pass-issued-close'));

    await waitFor(() => expect(screen.queryByTestId('pass-issued')).toBeNull());
    expect(document.body.textContent).not.toContain(PASSWORD);
    expect(row('pass-new')).toBeTruthy();
  });

  it('renders no hash, even one smuggled into the create answer', async () => {
    stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.change(screen.getByTestId('pass-label'), { target: { value: 'Acme, 12 Jan' } });
    fireEvent.submit(screen.getByTestId('pass-form'));
    await waitFor(() => expect(screen.getByTestId('pass-issued')).toBeTruthy());

    expect(document.body.textContent).not.toContain(LEAKED_HASH);
    expect(document.body.innerHTML).not.toContain(LEAKED_HASH);
    expect(document.body.textContent).not.toContain('password_hash');
  });

  // ─── Revoke and extend ────────────────────────────────────────────────────

  it('asks before revoking, in the row, and never opens a dialog', async () => {
    const calls = stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.click(screen.getByTestId('revoke-pass-1'));
    expect(posts(calls, 'revoke')).toHaveLength(0);
    expect(confirmSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('revoke-cancel-pass-1'));
    expect(posts(calls, 'revoke')).toHaveLength(0);
    expect(screen.queryByTestId('revoke-confirm-pass-1')).toBeNull();

    fireEvent.click(screen.getByTestId('revoke-pass-1'));
    fireEvent.click(screen.getByTestId('revoke-confirm-pass-1'));

    await waitFor(() => expect(posts(calls, 'revoke')).toHaveLength(1));
    expect(posts(calls, 'revoke')[0].body).toEqual({ action: 'revoke', id: 'pass-1' });
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('re-reads the list after a revoke, because the answer carries no row', async () => {
    const calls = stubFetch();
    render(<DemoPassesSection />);
    await loaded();
    const getsBefore = calls.filter((c) => c.method === 'GET').length;

    fireEvent.click(screen.getByTestId('revoke-pass-1'));
    fireEvent.click(screen.getByTestId('revoke-confirm-pass-1'));

    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'GET').length).toBe(getsBefore + 1),
    );
  });

  it('extends by seven days and takes the new date from the server’s answer', async () => {
    const calls = stubFetch();
    render(<DemoPassesSection />);
    await loaded();

    expect(within(row('pass-1')).getByText(date(EXPIRES))).toBeTruthy();
    fireEvent.click(screen.getByTestId('extend-pass-1'));

    await waitFor(() => expect(posts(calls, 'extend')).toHaveLength(1));
    expect(posts(calls, 'extend')[0].body).toEqual({
      action: 'extend',
      id: 'pass-1',
      days: 7,
    });
    await waitFor(() =>
      expect(within(row('pass-1')).getByText(date('2027-01-19T10:00:00.000Z'))).toBeTruthy(),
    );
    // Patched from the answer rather than re-read: no second GET for one row.
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('says what the server refused, in words an operator can act on', async () => {
    stubFetch({ postStatus: 503, postBody: { extend: { error: 'passes_unavailable' } } });
    render(<DemoPassesSection />);
    await loaded();

    fireEvent.click(screen.getByTestId('extend-pass-1'));

    await waitFor(() => expect(screen.getByTestId('passes-action-error')).toBeTruthy());
    expect(screen.getByTestId('passes-action-error').textContent).toContain(
      'no reachable database to keep them in',
    );
  });

  it('uses the token-bearing request it was given', async () => {
    const calls = stubFetch();
    const request = vi.fn((path: string, init?: RequestInit) => fetch(path, init));
    render(<DemoPassesSection request={request} />);
    await loaded();

    expect(request).toHaveBeenCalled();
    expect(request.mock.calls.every((c) => c[0] === GET_PATH)).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
  });
});
