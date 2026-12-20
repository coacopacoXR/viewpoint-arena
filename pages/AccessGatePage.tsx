// The front-door gate: a full-page password form shown before any route renders
// when the deployment has ACCESS_PASSWORD_HASH set and this browser has not yet
// unlocked. One input, one button, an error line, and a note that the password
// comes from whoever runs the deployment. Nothing is stored in localStorage —
// the HttpOnly cookie is the state.
//
// This is a shared password, not per-person access control. Anyone with the
// password gets in; the app cannot tell one person from another. That is the
// design decision in docs/plan/11-accounts-and-admin.md §M.
//
// ACCESS_MODE=passes is the exception to that paragraph, and the only thing this
// file does about it is ask differently: in passes mode the password belongs to
// one person, expires, and can be revoked, so the copy says where it came from
// instead of describing a deployment-wide secret. Both the mode and the single
// message a refused password gets come from useAccessGate — see
// lib/access/demoPassMessages.ts for why the four ways a pass can fail are not
// told apart here.
//
// One more thing it does in that mode, and it is not a submit at all: a pass that
// is revoked or lapses WHILE the visitor is in a meeting puts this page back on
// screen with its message already filled in, because the room they were in just
// stopped answering (noteAccessRefused in lib/access/useAccessGate.ts). A form
// that says only "Password required" to somebody who was in a meeting ten seconds
// ago reads as a crash.

import React, { useState } from 'react';
import { useAccessGate } from '../lib/access/useAccessGate.ts';
import { PASS_GATE_PROMPT } from '../lib/access/demoPassMessages.ts';

const AccessGatePage: React.FC = () => {
  const { submit, mode, error: lockout, dismissError } = useAccessGate();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const passes = mode === 'passes';

  // Two error lines, one at a time. The form's own is a password THIS form
  // submitted and was refused for; the hook's arrived before the form existed —
  // a pass revoked or lapsed mid-meeting, which is what put this page back on
  // screen (noteAccessRefused in lib/access/useAccessGate.ts). The form's wins
  // while it has something to say, and typing clears both, so a visitor entering a
  // new password is never arguing with a sentence about the last one.
  const shown = error || lockout || '';

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError('');
    const err = await submit(password);
    if (err) {
      setError(err);
      setSubmitting(false);
    }
    // On success the parent re-renders (unlocked flips to true) and this
    // component unmounts. No need to clear state here.
  }

  return (
    <div
      className="min-h-screen bg-[#0A0A0A] flex items-center justify-center px-6"
      style={{ fontFamily: 'Inter, system-ui, sans-serif' }}
    >
      <div className="w-full max-w-sm space-y-6">
        <div className="flex items-center gap-2 mb-2">
          <div className="w-8 h-8 bg-white rounded-lg flex items-center justify-center">
            <span className="text-black font-black text-sm">VA</span>
          </div>
          <span className="font-mono text-white text-sm font-bold tracking-widest uppercase">
            Viewpoint Arena
          </span>
        </div>

        <div>
          <h1 className="text-white text-2xl font-bold">Password required</h1>
          <p className="text-gray-500 text-sm mt-2" data-testid="gate-prompt">
            {passes
              ? PASS_GATE_PROMPT
              : 'This deployment is password protected. Enter the password to continue.'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-[10px] font-mono font-bold text-gray-600 uppercase tracking-widest mb-2">
              Password
            </label>
            <input
              type="password"
              value={password}
              onChange={(e) => { setPassword(e.target.value); setError(''); dismissError(); }}
              placeholder="Enter password"
              autoFocus
              disabled={submitting}
              className="w-full bg-white/5 border border-white/10 text-white rounded-xl px-4 py-3 text-sm outline-none focus:border-white/30 placeholder:text-gray-700 transition-colors disabled:opacity-50"
            />
          </div>

          {shown && (
            <p className="text-red-400 text-xs font-mono">{shown}</p>
          )}

          <button
            type="submit"
            disabled={submitting || !password}
            className="w-full text-sm font-bold py-3 rounded-xl bg-white hover:bg-gray-100 text-gray-900 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting ? 'Checking…' : 'Enter'}
          </button>
        </form>

        <p className="text-gray-700 text-[11px] font-mono leading-relaxed">
          The password is set by whoever runs this deployment. If you do not
          have it, ask the person who shared the link.
        </p>
      </div>
    </div>
  );
};

export default AccessGatePage;
