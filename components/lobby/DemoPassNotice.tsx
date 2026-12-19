// The lobby's standing notice to somebody here on a demo pass (task 10d).
//
// ACCESS_MODE=passes means this deployment is the hosted demo: a visitor's meeting
// audio and transcript leave their own company and are read by two providers, and
// their access ends on a date somebody else chose. Both are things the visitor is
// told in the lobby, before the meeting, rather than in a terms page nobody opens
// or after the fact.
//
// Rendered by pages/LobbyPage.tsx in the slot its other page-level notices use, and
// it renders NOTHING on any other deployment: `mode` comes from the same GET
// /api/access the front door already made (lib/access/useAccessGate.ts), so a
// password-mode install pays one already-paid request and draws no banner.
//
// The expiry date is the pass's own, from the same answer — which is why this shows
// a date rather than "ask your host": the visitor can plan a meeting around it, and
// "your demo ends on Thursday" is the sentence that stops a demo dying mid-review.

import React, { useState } from 'react';
import { X } from 'lucide-react';
import { useAccessGate } from '../../lib/access/useAccessGate.ts';
import { DEMO_NOTICE_TEXT } from '../../lib/access/demoPassMessages.ts';

/**
 * Where the dismissal is kept. `vp_`-prefixed and '1'-valued like every other
 * remembered dismissal in the app (see vp_headphones_hint_dismissed in
 * components/UI/Interface.tsx).
 *
 * localStorage rather than sessionStorage on purpose: the notice is about the demo
 * this browser was invited to, and a visitor who reads it on Monday and comes back
 * on Tuesday has already been told. It is not a per-meeting warning.
 */
const DISMISSED_KEY = 'vp_demo_notice_dismissed';

function wasDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    // localStorage throws in the private modes that block it. Answered "not
    // dismissed", which shows the notice again — the safe answer for a line whose
    // whole job is to be read.
    return false;
  }
}

function rememberDismissal(): void {
  try {
    localStorage.setItem(DISMISSED_KEY, '1');
  } catch {
    // The same private modes. The notice still goes away for this page load and
    // comes back on the next one, which is the failure lib/reviews/openLine.ts
    // already accepts for its room-entered mark.
  }
}

/** The visitor's own date for the pass's expiry, or null for a timestamp that is not one. */
function expiryDate(iso: string): string | null {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toLocaleDateString() : null;
}

const DemoPassNotice: React.FC = () => {
  const { mode, pass } = useAccessGate();
  // Read lazily at mount, and the only state here: the notice is either up or it
  // has been dismissed, and there is nothing else about it that changes.
  const [hidden, setHidden] = useState(wasDismissed);

  if (mode !== 'passes' || hidden) return null;

  const date = pass === null ? null : expiryDate(pass.expiresAt);

  return (
    <div
      data-testid="demo-pass-notice"
      className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 mb-3"
    >
      <div className="flex-1 min-w-0 space-y-1">
        <p className="text-[11px] leading-relaxed text-amber-900">{DEMO_NOTICE_TEXT}</p>
        {/* Only when the answer carried a usable date. A notice that said "expires
            on —" would be worse than one that does not mention the expiry at all. */}
        {date !== null && (
          <p data-testid="demo-pass-expiry" className="text-[11px] font-mono text-amber-700">
            Your demo pass expires on {date}.
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={() => {
          setHidden(true);
          rememberDismissal();
        }}
        data-testid="demo-pass-notice-dismiss"
        aria-label="Dismiss this notice"
        title="Dismiss"
        className="w-[22px] h-[22px] shrink-0 grid place-items-center rounded border border-amber-200 bg-white text-amber-700 hover:border-amber-400 hover:text-amber-900 transition-colors"
      >
        <X size={12} />
      </button>
    </div>
  );
};

export default DemoPassNotice;
