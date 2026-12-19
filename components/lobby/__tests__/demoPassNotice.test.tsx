// Tests for the lobby's demo-pass notice (task 10d).
//
// Driven through the real useAccessGate against a stubbed /api/access rather than
// through a mock of the hook, because the whole of this component's logic is which
// answer from that endpoint it reacts to: a deployment in password mode must draw
// nothing at all, and one in passes mode must draw the notice with the expiry date
// the visitor's own pass carries. Mocking the hook would test the mock.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import DemoPassNotice from '../DemoPassNotice';
import { resetAccessGateForTests, useAccessGate } from '../../../lib/access/useAccessGate.ts';
import { DEMO_NOTICE_TEXT } from '../../../lib/access/demoPassMessages.ts';

const DISMISSED_KEY = 'vp_demo_notice_dismissed';
const EXPIRES = '2027-01-12T10:00:00.000Z';

/** What GET /api/access answers in each mode. Passes mode adds the visitor's pass. */
const PASSES_MODE = {
  required: true,
  unlocked: true,
  mode: 'passes',
  label: 'Acme, 12 Jan',
  expiresAt: EXPIRES,
  aiMinutesLeft: 105,
};
const PASSWORD_MODE = { required: true, unlocked: true };

function stubGate(body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    ),
  );
}

async function shown(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId('demo-pass-notice')).toBeTruthy());
}

/**
 * Rendered beside the notice so a test that expects NOTHING can tell "the gate
 * answered and it was not passes mode" from "the gate has not answered yet".
 * Without it an assertion about an absent banner passes for a frame in every mode.
 */
const GateProbe: React.FC = () => {
  const { loading } = useAccessGate();
  return <span data-testid="gate-loading">{loading ? 'loading' : 'settled'}</span>;
};

async function settled(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId('gate-loading').textContent).toBe('settled'));
}

async function gone(): Promise<void> {
  await waitFor(() => expect(screen.queryByTestId('demo-pass-notice')).toBeNull());
}

/** The date rendered the same way the component renders it, in this timezone. */
const EXPIRY_TEXT = `Your demo pass expires on ${new Date(Date.parse(EXPIRES)).toLocaleDateString()}.`;

describe('DemoPassNotice', () => {
  beforeEach(() => {
    resetAccessGateForTests();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('draws nothing on a deployment that is not in passes mode', async () => {
    stubGate(PASSWORD_MODE);
    render(
      <>
        <DemoPassNotice />
        <GateProbe />
      </>,
    );

    await settled();
    expect(screen.queryByTestId('demo-pass-notice')).toBeNull();
  });

  it('draws nothing when the gate endpoint cannot be reached', async () => {
    // The hook fails OPEN in that case, to mode 'password' — and a demo notice on
    // an install with no server behind it would be a notice about nothing.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network error'); }));
    render(
      <>
        <DemoPassNotice />
        <GateProbe />
      </>,
    );

    await settled();
    expect(screen.queryByTestId('demo-pass-notice')).toBeNull();
  });

  it('tells a demo visitor whose providers read the meeting, in the words the app uses everywhere', async () => {
    stubGate(PASSES_MODE);
    render(<DemoPassNotice />);
    await shown();

    expect(screen.getByText(DEMO_NOTICE_TEXT)).toBeTruthy();
    expect(screen.getByTestId('demo-pass-notice').textContent).toContain('OpenAI');
    expect(screen.getByTestId('demo-pass-notice').textContent).toContain('Anthropic');
    expect(screen.getByTestId('demo-pass-notice').textContent).toContain(
      'confidential designs',
    );
  });

  it('shows the expiry date of the pass this visitor is actually holding', async () => {
    stubGate(PASSES_MODE);
    render(<DemoPassNotice />);
    await shown();

    expect(screen.getByTestId('demo-pass-expiry').textContent).toBe(EXPIRY_TEXT);
  });

  it('still shows the notice when the answer carried no usable date', async () => {
    // A notice with no expiry in it is worth more than no notice: the privacy half
    // does not depend on the date, and "expires on —" would be worse than either.
    stubGate({ required: true, unlocked: true, mode: 'passes' });
    render(<DemoPassNotice />);
    await shown();

    expect(screen.getByText(DEMO_NOTICE_TEXT)).toBeTruthy();
    expect(screen.queryByTestId('demo-pass-expiry')).toBeNull();
  });

  it('goes away when dismissed, and says so to localStorage', async () => {
    stubGate(PASSES_MODE);
    render(<DemoPassNotice />);
    await shown();

    fireEvent.click(screen.getByTestId('demo-pass-notice-dismiss'));

    await gone();
    expect(localStorage.getItem(DISMISSED_KEY)).toBe('1');
  });

  it('stays away on the next visit, and comes back when the dismissal is forgotten', async () => {
    stubGate(PASSES_MODE);
    localStorage.setItem(DISMISSED_KEY, '1');

    const first = render(
      <>
        <DemoPassNotice />
        <GateProbe />
      </>,
    );
    // The gate has to have said "passes" first, or this would pass for a component
    // that never renders at all.
    await settled();
    expect(screen.queryByTestId('demo-pass-notice')).toBeNull();
    first.unmount();

    localStorage.removeItem(DISMISSED_KEY);
    resetAccessGateForTests();
    render(<DemoPassNotice />);
    await shown();
  });
});
