import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAdmin } from '../_lib/adminAuth.ts';
import {
  aiSecondsLeft,
  createPass,
  extendPass,
  listPasses,
  revokePass,
  type DemoPass,
} from '../_lib/demoPasses.ts';

/**
 * GET/POST /api/admin/passes — the demo-pass list, and the buttons beside it.
 *
 * Behind requireAdmin, which in identity.mode 'none' is the passphrase cookie and
 * in 'accounts'/'sso' is an app_metadata.role of 'admin' — the same door every
 * other admin endpoint uses, so a deployment does not get a second idea of who an
 * administrator is.
 *
 * NOT GATED ON ACCESS_MODE. Passes only guard the front door when ACCESS_MODE=
 * passes, but making a pass is harmless in any mode and an operator flipping a
 * demo over has to be able to create them first. What this endpoint touches is a
 * table the browser cannot read at all (docs/supabase-schema.sql locks
 * demo_passes exactly like app_settings), so the only thing standing between a
 * visitor and it is requireAdmin.
 *
 * ── THE ONE RULE THIS ENDPOINT EXISTS TO KEEP ────────────────────────────────
 * A PASSWORD COMES OUT ONCE, AND A HASH NEVER COMES OUT AT ALL. POST-create is
 * the only response in the file that carries a plaintext password, and it is the
 * only moment one exists — demoPasses.createPass generates it, stores the hash and
 * hands it back. GET and the revoke/extend answers are built from `DemoPass`, a
 * type with no field that can hold a password or a hash, so there is no code path
 * by which the list can leak one. The plaintext response is `no-store`, so it is
 * not written to a proxy cache or a browser's disk cache on its way out.
 */

/** Defaults for a pass an admin creates without saying. Both in .env.demo.example. */
const DEFAULT_DAYS = 7;
const DEFAULT_AI_MINUTES = 120;

/**
 * Bounds on what an admin may ask for.
 *
 * Not validation for its own sake: `days` becomes a timestamp and `aiMinutes`
 * becomes a cap that is only ever compared against, so an absurd value is not
 * dangerous — but a pass that expires in the year 2300, or one with a budget of
 * zero minutes that 429s on its first request, is a mistake worth refusing at the
 * point it is made rather than discovering during a demo.
 */
const MIN_DAYS = 1;
const MAX_DAYS = 365;
const MIN_AI_MINUTES = 1;
const MAX_AI_MINUTES = 100_000;

/** A label is a note to whoever reads the admin list, not a document. */
const MAX_LABEL_CHARS = 200;

interface PassRequestBody {
  /** Absent means "create". 'revoke' and 'extend' are the only other actions. */
  action?: unknown;
  label?: unknown;
  days?: unknown;
  aiMinutes?: unknown;
  id?: unknown;
}

/**
 * A whole positive number in range, the default when the field is absent, or null
 * when the field is present and unusable. The three-way answer matters: an admin
 * who omits `days` gets the deployment's default, and one who types `-3` gets a
 * 400 rather than silently getting 7.
 */
function boundedCount(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const whole = Math.trunc(raw);
  return whole >= min && whole <= max ? whole : null;
}

/** An env-var default: a positive whole number, or the built-in one. */
function envCount(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * What a pass costs when an admin does not say — the same two environment reads
 * POST has always used, now also answered by GET.
 *
 * GET carries them so the "New pass" form can be pre-filled with THIS deployment's
 * defaults instead of a copy of them hardcoded in the bundle. One build is served to
 * every install, and .env.demo.example sets both, so a form that guessed would show
 * a different number from the one the server would have applied to the same submit.
 */
function defaults(): { days: number; aiMinutes: number } {
  return {
    days: envCount('DEMO_PASS_DEFAULT_DAYS', DEFAULT_DAYS),
    aiMinutes: envCount('DEMO_PASS_DEFAULT_AI_MINUTES', DEFAULT_AI_MINUTES),
  };
}

/** One row of the admin list. Everything here is already the admin's own input. */
function passView(pass: DemoPass): Record<string, unknown> {
  const now = Date.now();
  const expiresAt = Date.parse(pass.expiresAt);
  return {
    id: pass.id,
    label: pass.label,
    createdAt: pass.createdAt,
    expiresAt: pass.expiresAt,
    revokedAt: pass.revokedAt,
    lastUsedAt: pass.lastUsedAt,
    aiSecondsCap: pass.aiSecondsCap,
    aiSecondsUsed: pass.aiSecondsUsed,
    aiMinutesLeft: Math.floor(aiSecondsLeft(pass) / 60),
    // Computed here rather than left to the screen: "is this pass live" is a
    // question with one right answer, and three places computing it is three
    // chances for the list and the gate to disagree about the same row.
    active: pass.revokedAt === null && Number.isFinite(expiresAt) && expiresAt > now,
  };
}

export async function handler(req: VercelRequest, res: VercelResponse) {
  // Every answer from this endpoint is either a credential or the list of them.
  // Set before the auth check so a 401 is not cacheable either.
  res.setHeader('Cache-Control', 'no-store');

  const admin = await requireAdmin(req, res);
  if (!admin) return;

  if (req.method === 'GET') {
    const passes = await listPasses();
    if (passes === null) {
      // Null and not []: an empty list is "no passes yet", which is a thing the
      // screen says differently from "this deployment has no database to keep
      // them in". Conflating them would show an operator an empty table on a
      // deployment that has one with rows in it.
      res.status(503).json({ error: 'passes_unavailable' });
      return;
    }
    res.status(200).json({ passes: passes.map(passView), defaults: defaults() });
    return;
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  const body = (req.body ?? {}) as PassRequestBody;
  const action = typeof body.action === 'string' ? body.action : 'create';

  if (action === 'revoke') {
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (id === '') {
      res.status(400).json({ error: 'invalid_body', fields: ['id'] });
      return;
    }
    if (!(await revokePass(id))) {
      // revokePass answers false both for "no such pass" and for "the database
      // refused". One code for both, because telling them apart would mean
      // confirming which ids exist to whoever is asking — and the admin screen
      // lists the ids it can act on anyway.
      res.status(503).json({ error: 'passes_unavailable' });
      return;
    }
    console.log(`[admin/passes] ${admin.sub} revoked a demo pass`);
    res.status(200).json({ ok: true, id });
    return;
  }

  if (action === 'extend') {
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (id === '') {
      res.status(400).json({ error: 'invalid_body', fields: ['id'] });
      return;
    }
    const days = boundedCount(body.days, envCount('DEMO_PASS_DEFAULT_DAYS', DEFAULT_DAYS), MIN_DAYS, MAX_DAYS);
    if (days === null) {
      res.status(400).json({ error: 'invalid_body', fields: ['days'] });
      return;
    }
    const pass = await extendPass(id, days);
    if (pass === null) {
      res.status(503).json({ error: 'passes_unavailable' });
      return;
    }
    console.log(`[admin/passes] ${admin.sub} extended a demo pass by ${days} day(s)`);
    res.status(200).json({ ok: true, pass: passView(pass) });
    return;
  }

  if (action !== 'create') {
    res.status(400).json({ error: 'invalid_body', fields: ['action'] });
    return;
  }

  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (label === '' || label.length > MAX_LABEL_CHARS) {
    // Required, and not defaulted: the label is the ONLY thing that tells one
    // company's demo from another in the list, and an unnamed pass is one nobody
    // dares revoke.
    res.status(400).json({ error: 'invalid_body', fields: ['label'] });
    return;
  }

  const days = boundedCount(body.days, envCount('DEMO_PASS_DEFAULT_DAYS', DEFAULT_DAYS), MIN_DAYS, MAX_DAYS);
  const aiMinutes = boundedCount(
    body.aiMinutes,
    envCount('DEMO_PASS_DEFAULT_AI_MINUTES', DEFAULT_AI_MINUTES),
    MIN_AI_MINUTES,
    MAX_AI_MINUTES,
  );
  if (days === null || aiMinutes === null) {
    res.status(400).json({
      error: 'invalid_body',
      fields: [days === null ? 'days' : 'aiMinutes'],
    });
    return;
  }

  const created = await createPass({ label, days, aiMinutes });
  if (created === null) {
    res.status(503).json({ error: 'passes_unavailable' });
    return;
  }

  // The ONLY response in this file that carries a plaintext password, and the only
  // time one exists. Logged without it: a pass in the server log is a pass in
  // every log aggregator the deployment ships to.
  console.log(`[admin/passes] ${admin.sub} created a demo pass (${label})`);
  res.status(200).json({ ok: true, pass: passView(created.pass), password: created.password });
}

export default handler;
