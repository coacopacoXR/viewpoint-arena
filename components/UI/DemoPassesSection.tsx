// The demo-pass section of the admin console (task 10d).
//
// One password per demo recipient, with an expiry, an AI budget and a Revoke
// button — the operator's half of ACCESS_MODE=passes. The server half is
// api/admin/passes.ts and api/_lib/demoPasses.ts; this file is a table of what
// they hold and the three things an operator can do to a row.
//
// Wired in exactly the way AiSettingsSection is: a section component AdminPage
// renders from its sidebar, taking the token-bearing `request` in accounts/sso
// mode and falling back to a plain same-origin fetch in passphrase mode, where
// the admin cookie rides along by itself.
//
// ── THE ONE RULE ────────────────────────────────────────────────────────────
// A PASSWORD IS ON SCREEN ONCE, AND ONLY IN THIS COMPONENT'S STATE. POST-create
// is the only answer that carries one, and it lands in `issued`, which is the
// only state here capable of holding it. Nothing writes it to localStorage,
// nothing puts it in a URL, and the list this section re-reads after every other
// action cannot return one — `AdminPass` has no such field, mirroring the
// server's `DemoPass`. Closing the box, or making another pass, drops it for
// good, which is the point of the sentence under it.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useConnectorConfig } from '../../lib/config/ConfigContext';

// ─── The wire contract ───────────────────────────────────────────────────────
//
// Redeclared rather than imported, for the reason AiSettingsSection gives:
// api/admin/passes.ts exports its shapes but also imports @vercel/node and the
// pass store, and neither belongs in a browser bundle. Exported from here so a
// test can type its fixtures against the contract instead of against a guess.

/** One row of the admin list. No password, and no hash of one — see the rule above. */
export interface AdminPass {
  id: string;
  label: string;
  createdAt: string;
  /** ISO timestamp. */
  expiresAt: string;
  /** ISO timestamp, or null for a pass that has not been revoked. */
  revokedAt: string | null;
  lastUsedAt: string | null;
  aiSecondsCap: number;
  aiSecondsUsed: number;
  /** Whole minutes of budget left, rounded down by the server. */
  aiMinutesLeft: number;
  /** The server's own answer to "is this pass live", so the list cannot disagree with the gate. */
  active: boolean;
}

/**
 * The deployment's defaults for a pass nobody specified.
 *
 * Null when GET did not carry them (a server from before this section existed),
 * and then the two fields are left blank and OMITTED from the submit — which is
 * how the endpoint is told to apply its own defaults. Either way the number the
 * form shows is the number the server will use; nothing here holds a copy of it.
 */
export interface PassDefaults {
  days: number;
  aiMinutes: number;
}

export interface AdminPassesResponse {
  passes: AdminPass[];
  defaults?: PassDefaults;
}

/** Every POST answer. `password` is present on create, and only on create. */
export interface PassWriteResponse {
  ok?: boolean;
  id?: string;
  pass?: AdminPass;
  password?: string;
  error?: string;
  fields?: string[];
}

/**
 * How the section reaches the API. AdminPage passes its token-bearing fetch in
 * accounts/sso mode; in passphrase mode the admin cookie rides along on a plain
 * same-origin request, so the default below is the correct one.
 */
export type PassesRequest = (path: string, init?: RequestInit) => Promise<Response>;

const sameOrigin: PassesRequest = (path, init) => fetch(path, init);

const PASSES_PATH = '/api/admin/passes';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

const INPUT_CLASS =
  'w-full text-xs bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-white placeholder:text-gray-600 focus:outline-none focus:border-white/30 disabled:opacity-50';

const TH_CLASS =
  'px-3 py-2 text-left text-[10px] font-mono text-gray-500 uppercase tracking-wider font-normal';

const TD_CLASS = 'px-3 py-2.5 text-[11px] align-top';

/**
 * How many days Extend adds.
 *
 * A constant here and not the deployment's DEMO_PASS_DEFAULT_DAYS on purpose: the
 * button says "+7 days", and a button whose label means something different on one
 * install than on another is a button nobody trusts. Extending is measured by the
 * server from the later of now and the current expiry, so a pass that already
 * lapsed gets seven days from now rather than a date still in the past.
 */
const EXTEND_DAYS = 7;

/**
 * The line under the password, verbatim.
 *
 * A string rather than JSX text so the apostrophe survives as typed: the sentence
 * is the whole reason the box has a Copy button on it, and it is the one thing an
 * operator reads before they close the only view of a password that will ever exist.
 */
export const SEND_ONCE_LINE = "Send this to the person directly. It won't be shown again.";

// ─── Words ───────────────────────────────────────────────────────────────────

/** Each answer the endpoint can give, as one sentence an operator can act on. */
function describeApiError(status: number, body: PassWriteResponse): string {
  if (status === 401 || status === 403) return 'You do not have admin access.';
  if (status === 503 || body.error === 'passes_unavailable') {
    return 'Demo passes cannot be used on this deployment: it has no reachable database to keep them in. Passes need the demo_passes table and a server secret — check that both are configured, then reload this page.';
  }
  if (body.error === 'invalid_body') {
    const fields = Array.isArray(body.fields) ? body.fields.filter((f) => f !== '').join(', ') : '';
    return fields === ''
      ? 'The server refused those values. Check the fields and try again.'
      : `The server refused ${fields}. Check the field and try again.`;
  }
  return `The server refused the request (HTTP ${status}).`;
}

/**
 * The three things a row can be, from the server's own `active` plus `revokedAt`.
 *
 * Not recomputed from the clock: api/admin/passes.ts already decided whether the
 * pass is live, and a second decision here is a second chance for the table and the
 * gate to disagree about the same row.
 */
function statusOf(pass: AdminPass): 'active' | 'revoked' | 'expired' {
  if (pass.revokedAt !== null) return 'revoked';
  return pass.active ? 'active' : 'expired';
}

const STATUS_CLASS: Record<'active' | 'revoked' | 'expired', string> = {
  active: 'text-emerald-400',
  expired: 'text-gray-500',
  revoked: 'text-red-400',
};

/** A whole number of minutes off a whole number of seconds. Never negative. */
function minutes(seconds: number): number {
  return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds / 60) : 0;
}

/** A date an operator reads, or an em dash for a timestamp that is not one. */
function formatDate(iso: string | null): string {
  if (iso === null) return '—';
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toLocaleDateString() : '—';
}

/**
 * The link that goes in the message an operator pastes into an email.
 *
 * `publicUrl` is the origin the deployment says browsers reach it at, which is the
 * one to send when the console is open on an internal name or behind a proxy that
 * rewrites the host; window.location.origin is the fallback for an install that
 * has not set it (and for a test harness, which has no ConfigProvider).
 */
function demoLink(publicUrl: string | undefined): string {
  const origin = typeof publicUrl === 'string' && publicUrl !== ''
    ? publicUrl
    : window.location.origin;
  return origin.replace(/\/+$/, '');
}

/**
 * The whole of what an operator sends somebody.
 *
 * Written out in full rather than left to be assembled by hand from three places
 * on the screen: the failure this exists to prevent is a password pasted without
 * the link, or a link sent without the expiry, and a recipient who cannot get in.
 */
export function pasteMessage(link: string, password: string, expiresAt: string): string {
  return [
    `Here is your Viewpoint Arena demo: ${link}`,
    `Password: ${password}`,
    `It expires on ${formatDate(expiresAt)}.`,
  ].join('\n');
}

/**
 * Put text on the clipboard. Answers whether it got there.
 *
 * `navigator.clipboard` is undefined outside a secure context, so the check is not
 * a belt-and-braces guard — an admin console opened over plain http on a LAN has no
 * clipboard API at all, and reporting a copy that did not happen is worse than
 * reporting one that failed.
 */
async function copyText(text: string): Promise<boolean> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (!clipboard) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ─── Load state ──────────────────────────────────────────────────────────────

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; passes: AdminPass[]; defaults: PassDefaults | null };

const Heading: React.FC = () => (
  <h2 className="text-sm font-bold font-mono text-gray-400 uppercase tracking-widest mb-4">
    Demo passes
  </h2>
);

// ─── The password box ────────────────────────────────────────────────────────

/**
 * The one place a plaintext pass password is rendered, and it is rendered until
 * somebody closes it or makes another pass.
 *
 * `copied` names which of the two buttons last succeeded, so "Copied" appears
 * beside the thing that was copied rather than on both. A failure is said rather
 * than swallowed: the alternative is an operator who believes a password is on the
 * clipboard, pastes into an email, and sends a message with no password in it.
 */
const IssuedPass: React.FC<{
  password: string;
  pass: AdminPass;
  link: string;
  onClose: () => void;
}> = ({ password, pass, link, onClose }) => {
  const [copied, setCopied] = useState<'password' | 'message' | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const message = pasteMessage(link, password, pass.expiresAt);

  const copy = async (which: 'password' | 'message') => {
    const ok = await copyText(which === 'password' ? password : message);
    setCopied(ok ? which : null);
    setCopyFailed(!ok);
  };

  return (
    <div
      data-testid="pass-issued"
      className="mb-4 bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-4 py-4 space-y-3"
    >
      <p className="text-xs font-bold text-white">
        Pass created for {pass.label === '' ? 'this demo' : pass.label}
      </p>

      <div className="flex items-center gap-2">
        <code
          data-testid="pass-password"
          className="flex-1 min-w-0 text-sm font-mono text-emerald-300 bg-black/30 border border-white/10 rounded-lg px-3 py-2 break-all select-all"
        >
          {password}
        </code>
        <button
          type="button"
          onClick={() => void copy('password')}
          data-testid="copy-password"
          className="text-[10px] font-mono px-2 py-1 rounded border border-white/10 hover:border-white/30 transition-colors text-gray-300 shrink-0"
        >
          {copied === 'password' ? 'Copied' : 'Copy'}
        </button>
      </div>

      <p className="text-[11px] text-emerald-300/90 leading-relaxed">{SEND_ONCE_LINE}</p>

      <div className="space-y-1">
        <label
          htmlFor="pass-message"
          className="block text-[10px] font-mono text-gray-500 uppercase tracking-wider"
        >
          Ready to paste
        </label>
        <textarea
          id="pass-message"
          data-testid="pass-message"
          readOnly
          rows={3}
          value={message}
          onFocus={(e) => e.target.select()}
          className="w-full text-[11px] font-mono bg-black/30 border border-white/10 rounded-lg px-3 py-2 text-gray-300 focus:outline-none focus:border-white/30 resize-y"
        />
        <button
          type="button"
          onClick={() => void copy('message')}
          data-testid="copy-message"
          className="text-[10px] font-mono px-2 py-1 rounded border border-white/10 hover:border-white/30 transition-colors text-gray-300"
        >
          {copied === 'message' ? 'Copied' : 'Copy message'}
        </button>
        {copyFailed && (
          <p className="text-[11px] text-amber-400" data-testid="copy-failed">
            This browser will not hand over its clipboard (an admin console opened
            over plain http has none to give). Select the text and copy it yourself
            — it is all still on this page.
          </p>
        )}
      </div>

      <button
        type="button"
        onClick={onClose}
        data-testid="pass-issued-close"
        className="text-[10px] font-mono px-2 py-1 rounded text-gray-400 hover:text-white transition-colors"
      >
        Done
      </button>
    </div>
  );
};

// ─── One row ─────────────────────────────────────────────────────────────────

const PassRow: React.FC<{
  pass: AdminPass;
  busy: boolean;
  confirming: boolean;
  onExtend: () => void;
  onRevoke: () => void;
  onAskRevoke: () => void;
  onCancelRevoke: () => void;
}> = ({ pass, busy, confirming, onExtend, onRevoke, onAskRevoke, onCancelRevoke }) => {
  const status = statusOf(pass);
  return (
    <tr data-testid={`pass-row-${pass.id}`} className="border-b border-white/5 last:border-b-0">
      <td className={`${TD_CLASS} text-white`}>
        <span className="break-words">{pass.label === '' ? '(no label)' : pass.label}</span>
      </td>
      <td className={TD_CLASS}>
        <span
          data-testid={`pass-status-${pass.id}`}
          className={`${STATUS_CLASS[status]} font-mono uppercase tracking-wider text-[10px]`}
        >
          {status}
        </span>
      </td>
      <td className={`${TD_CLASS} text-gray-400 whitespace-nowrap`}>{formatDate(pass.expiresAt)}</td>
      <td className={`${TD_CLASS} text-gray-400 font-mono whitespace-nowrap`}>
        {minutes(pass.aiSecondsUsed)} / {minutes(pass.aiSecondsCap)} min
      </td>
      <td className={`${TD_CLASS} text-gray-500 whitespace-nowrap`}>
        {pass.lastUsedAt === null ? 'Never' : formatDate(pass.lastUsedAt)}
      </td>
      <td className={`${TD_CLASS} whitespace-nowrap`}>
        <div className="flex items-center gap-1">
          {confirming ? (
            <>
              <button
                type="button"
                onClick={onRevoke}
                disabled={busy}
                data-testid={`revoke-confirm-${pass.id}`}
                className="text-[10px] font-mono px-2 py-1 rounded bg-red-500/20 text-red-400 border border-red-500/30 hover:bg-red-500/30 transition-colors disabled:opacity-50"
              >
                Confirm revoke
              </button>
              <button
                type="button"
                onClick={onCancelRevoke}
                disabled={busy}
                data-testid={`revoke-cancel-${pass.id}`}
                className="text-[10px] font-mono px-2 py-1 rounded text-gray-500 hover:text-white transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onExtend}
                disabled={busy || status === 'revoked'}
                data-testid={`extend-${pass.id}`}
                title={
                  status === 'revoked'
                    ? 'A revoked pass cannot be extended — make a new one'
                    : `Push the expiry out by ${EXTEND_DAYS} days`
                }
                className="text-[10px] font-mono px-2 py-1 rounded border border-white/10 hover:border-white/30 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                +{EXTEND_DAYS} days
              </button>
              <button
                type="button"
                onClick={onAskRevoke}
                disabled={busy || status === 'revoked'}
                data-testid={`revoke-${pass.id}`}
                className="text-[10px] font-mono px-2 py-1 rounded text-gray-500 hover:text-red-400 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Revoke
              </button>
            </>
          )}
        </div>
      </td>
    </tr>
  );
};

// ─── The section ─────────────────────────────────────────────────────────────

const DemoPassesSection: React.FC<{ request?: PassesRequest }> = ({ request }) => {
  const send = request ?? sameOrigin;
  const { publicUrl } = useConnectorConfig();
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [label, setLabel] = useState('');
  const [days, setDays] = useState('');
  const [aiMinutes, setAiMinutes] = useState('');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** The row an operator has asked to revoke but not yet confirmed. */
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  /** The pass just created, with its plaintext password. See the rule at the top. */
  const [issued, setIssued] = useState<{ password: string; pass: AdminPass } | null>(null);

  // Set false when the section unmounts, so a GET still in flight after an
  // operator switched sidebar section cannot land on a component that is gone.
  // A ref rather than a `cancelled` flag inside one effect because `load` is also
  // called from a button handler, and both callers need the same guard.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** Replace the list, keeping the order the server sent it in. */
  const setPasses = useCallback((update: (passes: AdminPass[]) => AdminPass[]): void => {
    setState((current) =>
      current.status === 'ready' ? { ...current, passes: update(current.passes) } : current,
    );
  }, []);

  /** Read the list. Also how the two number fields learn this deployment's defaults. */
  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await send(PASSES_PATH);
      const data = (await res.json().catch(() => ({}))) as Partial<AdminPassesResponse> &
        PassWriteResponse;
      if (!mountedRef.current) return;
      if (!res.ok) {
        setState({ status: 'error', message: describeApiError(res.status, data) });
        return;
      }
      const loaded =
        typeof data.defaults === 'object' && data.defaults !== null ? data.defaults : null;
      setState({
        status: 'ready',
        passes: Array.isArray(data.passes) ? data.passes : [],
        defaults: loaded,
      });
      // Seeded from the deployment's own defaults rather than a copy of them here,
      // and only into a blank field: a re-read after a revoke must not throw away
      // the numbers an operator was halfway through typing. Blank means the submit
      // omits them, which is how the endpoint is told to apply its own.
      if (loaded !== null) {
        setDays((d) => (d === '' ? String(loaded.days) : d));
        setAiMinutes((m) => (m === '' ? String(loaded.aiMinutes) : m));
      }
    } catch {
      if (mountedRef.current) setState({ status: 'error', message: 'Could not reach the server.' });
    }
  }, [send]);

  useEffect(() => {
    // One read when the section opens. Nothing here is worth polling for:
    // `aiSecondsUsed` and `lastUsedAt` move while a demo is running, but an
    // operator watching them tick is not a thing this screen is for.
    void load();
  }, [load]);

  /**
   * A whole positive number, or null when the field is present and unusable, or
   * undefined when it is blank and the server should apply its own default.
   *
   * The three-way answer is the server's own (see boundedCount in
   * api/admin/passes.ts), copied here only so that typing "-3" is refused before a
   * round trip rather than after one. The upper bounds are deliberately NOT
   * duplicated: those are the server's call, and a second copy is a second place
   * for them to go stale.
   */
  const count = (raw: string): number | null | undefined => {
    const trimmed = raw.trim();
    if (trimmed === '') return undefined;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setFormError(null);
    setActionError(null);

    const wanted = label.trim();
    if (wanted === '') {
      // Refused here rather than left for the 400: the label is the only thing
      // that tells one company's demo from another in the list below, and an
      // unnamed pass is one nobody dares revoke.
      setFormError('Give the pass a label — it is how you will recognise it in the list.');
      return;
    }
    const wantedDays = count(days);
    const wantedMinutes = count(aiMinutes);
    if (wantedDays === null || wantedMinutes === null) {
      setFormError('Days and AI minutes must be whole numbers of 1 or more, or left blank.');
      return;
    }

    const body: Record<string, unknown> = { label: wanted };
    // Omitted rather than sent as null when blank, which is how the endpoint is
    // told to apply this deployment's default.
    if (wantedDays !== undefined) body.days = wantedDays;
    if (wantedMinutes !== undefined) body.aiMinutes = wantedMinutes;

    setCreating(true);
    try {
      const res = await send(PASSES_PATH, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as PassWriteResponse;
      if (!res.ok || data.ok !== true || data.pass === undefined) {
        setFormError(describeApiError(res.status, data));
        return;
      }
      const created = data.pass;
      // The password exists in this browser from here until the box is closed, and
      // nowhere else at all — the server stored a hash and cannot produce it again.
      // A create answer with no password in it is shown as an ordinary new row
      // rather than as an empty box, because there is then nothing to send.
      setIssued(
        typeof data.password === 'string' && data.password !== ''
          ? { password: data.password, pass: created }
          : null,
      );
      setPasses((passes) => [created, ...passes.filter((p) => p.id !== created.id)]);
      setLabel('');
    } catch {
      setFormError('Could not reach the server.');
    } finally {
      setCreating(false);
    }
  };

  const handleExtend = async (id: string) => {
    setBusyId(id);
    setActionError(null);
    try {
      const res = await send(PASSES_PATH, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ action: 'extend', id, days: EXTEND_DAYS }),
      });
      const data = (await res.json().catch(() => ({}))) as PassWriteResponse;
      if (!res.ok || data.ok !== true || data.pass === undefined) {
        setActionError(describeApiError(res.status, data));
        return;
      }
      // Extend answers with the row as it now stands, so the table is patched from
      // the server's own answer rather than re-read.
      const extended = data.pass;
      setPasses((passes) => passes.map((p) => (p.id === extended.id ? extended : p)));
    } catch {
      setActionError('Could not reach the server.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRevoke = async (id: string) => {
    setBusyId(id);
    setActionError(null);
    try {
      const res = await send(PASSES_PATH, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ action: 'revoke', id }),
      });
      const data = (await res.json().catch(() => ({}))) as PassWriteResponse;
      if (!res.ok || data.ok !== true) {
        setActionError(describeApiError(res.status, data));
        return;
      }
      setConfirmRevokeId(null);
      // Revoke answers with only { ok, id } — no row — so the list is read again.
      // One extra GET on the rarest action on the screen, in exchange for a table
      // that shows what the server holds rather than what this file guessed at.
      await load();
    } catch {
      setActionError('Could not reach the server.');
    } finally {
      setBusyId(null);
    }
  };

  if (state.status === 'loading') {
    return (
      <section data-testid="demo-passes-section">
        <Heading />
        <p className="text-gray-600 text-xs">Loading…</p>
      </section>
    );
  }

  if (state.status === 'error') {
    return (
      <section data-testid="demo-passes-section">
        <Heading />
        <p className="text-red-400 text-xs" data-testid="passes-load-error">
          {state.message}
        </p>
      </section>
    );
  }

  const link = demoLink(publicUrl);

  return (
    <section data-testid="demo-passes-section">
      <Heading />
      <p className="text-gray-500 text-xs leading-relaxed mb-4">
        This deployment lets people in with a pass rather than one shared password.
        Each pass has its own expiry and its own allowance of meeting AI, and
        revoking one signs its holder out within about half a minute. A password is
        shown once, when the pass is made, and cannot be read back later.
      </p>

      <form
        onSubmit={(e) => void handleCreate(e)}
        data-testid="pass-form"
        className="bg-white/5 border border-white/10 rounded-xl px-4 py-4 space-y-3 mb-4"
      >
        <h3 className="text-xs font-bold text-white">New pass</h3>

        <div className="space-y-1">
          <label
            htmlFor="pass-label"
            className="block text-[10px] font-mono text-gray-500 uppercase tracking-wider"
          >
            Label
          </label>
          <input
            id="pass-label"
            data-testid="pass-label"
            type="text"
            value={label}
            disabled={creating}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Who this is for — e.g. Acme, 12 Jan"
            className={INPUT_CLASS}
          />
        </div>

        <div className="flex gap-3">
          <div className="space-y-1 flex-1">
            <label
              htmlFor="pass-days"
              className="block text-[10px] font-mono text-gray-500 uppercase tracking-wider"
            >
              Days
            </label>
            <input
              id="pass-days"
              data-testid="pass-days"
              type="number"
              min={1}
              step={1}
              value={days}
              disabled={creating}
              onChange={(e) => setDays(e.target.value)}
              placeholder="Server default"
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1 flex-1">
            <label
              htmlFor="pass-ai-minutes"
              className="block text-[10px] font-mono text-gray-500 uppercase tracking-wider"
            >
              AI minutes
            </label>
            <input
              id="pass-ai-minutes"
              data-testid="pass-ai-minutes"
              type="number"
              min={1}
              step={1}
              value={aiMinutes}
              disabled={creating}
              onChange={(e) => setAiMinutes(e.target.value)}
              placeholder="Server default"
              className={INPUT_CLASS}
            />
          </div>
        </div>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="submit"
            disabled={creating}
            data-testid="pass-create"
            className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-white text-gray-900 hover:bg-gray-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {creating ? 'Creating…' : 'Create pass'}
          </button>
        </div>

        {formError && (
          <p className="text-red-400 text-[11px]" data-testid="passes-form-error">
            {formError}
          </p>
        )}
      </form>

      {issued !== null && (
        <IssuedPass
          password={issued.password}
          pass={issued.pass}
          link={link}
          onClose={() => setIssued(null)}
        />
      )}

      {actionError && (
        <p className="text-red-400 text-[11px] mb-3" data-testid="passes-action-error">
          {actionError}
        </p>
      )}

      {state.passes.length === 0 ? (
        <p className="text-gray-600 text-xs" data-testid="passes-empty">
          No passes yet. Make one above.
        </p>
      ) : (
        <div
          data-testid="passes-table"
          className="bg-white/5 border border-white/10 rounded-xl overflow-hidden"
        >
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-white/10">
                <th className={TH_CLASS}>Pass</th>
                <th className={TH_CLASS}>Status</th>
                <th className={TH_CLASS}>Expires</th>
                <th className={TH_CLASS}>AI used</th>
                <th className={TH_CLASS}>Last used</th>
                <th className={TH_CLASS} aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {/* The server sent them newest first (created_at desc) and a newly
                  created pass is prepended, so the order on screen is the order
                  the table was asked for. */}
              {state.passes.map((pass) => (
                <PassRow
                  key={pass.id}
                  pass={pass}
                  busy={busyId === pass.id}
                  confirming={confirmRevokeId === pass.id}
                  onExtend={() => void handleExtend(pass.id)}
                  onAskRevoke={() => setConfirmRevokeId(pass.id)}
                  onCancelRevoke={() => setConfirmRevokeId(null)}
                  onRevoke={() => void handleRevoke(pass.id)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};

export default DemoPassesSection;
