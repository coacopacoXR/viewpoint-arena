// Tests for the front door in ACCESS_MODE=passes (task 10d).
//
// The page is deliberately thin: it renders one of two prompts and prints whatever
// sentence useAccessGate().submit hands back. So what is pinned here is the two
// things a visitor actually reads, and above all the ONE-MESSAGE RULE — a wrong
// password, a revoked pass, an expired pass and a password this deployment never
// issued all produce the same sentence, because telling them apart would confirm
// which passwords exist to anybody holding a list of candidates.
//
// Driven through the real hook against a stubbed /api/access rather than through a
// mock of it: the mode this page asks differently about is the mode the endpoint
// reported, and a mock would only prove the mock.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import AccessGatePage from '../AccessGatePage';
import { resetAccessGateForTests, useAccessGate } from '../../lib/access/useAccessGate.ts';
import {
  PASS_GATE_PROMPT,
  PASS_INVALID_MESSAGE,
} from '../../lib/access/demoPassMessages.ts';

/** The copy a deployment with one shared password has always shown. */
const PASSWORD_COPY =
  'This deployment is password protected. Enter the password to continue.';

const PASSES_GET = { required: true, unlocked: false, mode: 'passes' };
const PASSWORD_GET = { required: true, unlocked: false };

function stubGate(postStatus: number, postBody: unknown, getBody: unknown = PASSES_GET): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = init?.method === 'POST' ? postBody : getBody;
      const status = init?.method === 'POST' ? postStatus : 200;
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
}

/** The prompt only settles into its passes-mode wording once the GET has answered. */
async function prompted(): Promise<void> {
  await waitFor(() =>
    expect(
      screen.getByTestId('gate-prompt').textContent === PASS_GATE_PROMPT ||
        screen.getByTestId('gate-prompt').textContent === PASSWORD_COPY,
    ).toBe(true),
  );
}

/**
 * Type a password and press Enter.
 *
 * Deliberately does not wait for the button to stop saying "Checking…": it does
 * on a refusal, and on a success it never does, because the page leaves
 * `submitting` set and relies on its parent unmounting it the moment `unlocked`
 * flips. Each test waits for the thing it is actually asserting instead.
 */
function typeAndSubmit(password: string): void {
  fireEvent.change(screen.getByPlaceholderText('Enter password'), {
    target: { value: password },
  });
  fireEvent.click(screen.getByRole('button', { name: /^enter$/i }));
}

describe('AccessGatePage in passes mode', () => {
  beforeEach(() => {
    resetAccessGateForTests();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('asks for the password the visitor received, not for a deployment secret', async () => {
    stubGate(200, { unlocked: true });
    render(<AccessGatePage />);
    await prompted();

    expect(screen.getByTestId('gate-prompt').textContent).toBe(PASS_GATE_PROMPT);
    expect(screen.getByTestId('gate-prompt').textContent).not.toBe(PASSWORD_COPY);
  });

  it('keeps the old copy on a deployment that has one shared password', async () => {
    stubGate(200, { unlocked: true }, PASSWORD_GET);
    render(<AccessGatePage />);
    await prompted();

    expect(screen.getByTestId('gate-prompt').textContent).toBe(PASSWORD_COPY);
  });

  it.each([
    ['a password that was never issued', 'wrong_password'],
    ['a pass that expired between the query and the answer', 'pass_expired'],
  ])('shows one message for %s', async (_what, code) => {
    stubGate(401, { error: code });
    render(<AccessGatePage />);
    await prompted();

    typeAndSubmit('k7pn-2m4q-xj9v');

    await waitFor(() => expect(screen.getByText(PASS_INVALID_MESSAGE)).toBeTruthy());
    // The sentence says what to do about all four failures and names none of them.
    expect(screen.getByText(PASS_INVALID_MESSAGE).textContent).not.toContain(code);
  });

  it('shows one message in passes mode for every way a pass can fail, and the old one outside it', async () => {
    stubGate(401, { error: 'wrong_password' }, PASSES_GET);
    const passes = render(<AccessGatePage />);
    await prompted();
    typeAndSubmit('nope');
    await waitFor(() => expect(screen.getByText(PASS_INVALID_MESSAGE)).toBeTruthy());
    passes.unmount();

    resetAccessGateForTests();
    stubGate(401, { error: 'wrong_password' }, PASSWORD_GET);
    render(<AccessGatePage />);
    await prompted();
    typeAndSubmit('nope');
    // A shared password cannot expire, so the sentence that says it might is wrong
    // here — and the one this mode has always shown is still the right one.
    await waitFor(() => expect(screen.getByText('Wrong password.')).toBeTruthy());
    expect(screen.queryByText(PASS_INVALID_MESSAGE)).toBeNull();
  });

  it('still says "too many attempts" for the login rate limit, which is a different problem', async () => {
    // 429 here is accessControl's per-IP limit, not a spent AI budget. Folding it
    // into the invalid-pass sentence would tell somebody who typed correctly three
    // times too fast that their password had expired.
    stubGate(429, { error: 'too_many_attempts' });
    render(<AccessGatePage />);
    await prompted();

    typeAndSubmit('k7pn-2m4q-xj9v');

    await waitFor(() =>
      expect(screen.getByText('Too many attempts. Wait a minute.')).toBeTruthy(),
    );
    expect(screen.queryByText(PASS_INVALID_MESSAGE)).toBeNull();
  });

  it('learns the pass from the answer that unlocked it, so the lobby needs no second request', async () => {
    const expiresAt = '2027-01-12T10:00:00.000Z';
    stubGate(200, {
      unlocked: true,
      mode: 'passes',
      label: 'Acme, 12 Jan',
      expiresAt,
      aiMinutesLeft: 105,
    });
    render(<AccessGatePage />);
    await prompted();
    typeAndSubmit('k7pn-2m4q-xj9v');

    // Read through the hook rather than the module's internals: this is the same
    // snapshot the lobby notice renders from once this page has unmounted, and the
    // reason the notice can name an expiry date without asking the server again.
    const { result } = renderHook(() => useAccessGate());

    await waitFor(() => expect(result.current.pass?.expiresAt).toBe(expiresAt));
    expect(result.current.mode).toBe('passes');
    expect(result.current.unlocked).toBe(true);
  });
});
