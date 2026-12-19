// What the browser says to a VISITOR about a demo pass.
//
// ACCESS_MODE=passes (api/_lib/accessControl.ts) puts one expiring, revocable,
// AI-budgeted password in each demo recipient's hands, and three screens then have
// to talk to that person about it: the front door, the lobby notice, and the
// capture error row. The sentences live here rather than in those three files
// because they are one voice — a visitor told "ask the person who invited you" at
// the gate and "contact the operator" in the transcript panel is being told two
// different stories about the same demo, and only one of them is actionable.
//
// They are deliberately NOT the sentences the capture connectors build. Those
// (lib/connectors/capture/local.ts, lib/connectors/capture/extractClient.ts) are
// written for whoever operates the deployment: they name endpoints, HTTP statuses
// and budget mechanics, none of which a demo visitor can do anything with. Same
// error code, two audiences, and this module is the visitor's half.
//
// NOTHING HERE IS SECRET, and nothing here reads the environment: every module
// reachable from index.tsx is walked by lib/ai/__tests__/bundleIsolation.test.ts,
// which fails the build on a `process.env` in one.

/** The code api/capture/_request.ts answers 429 with when a pass is out of AI minutes. */
export const PASS_QUOTA_CODE = 'pass_quota_exceeded';

/**
 * Whether a thrown capture error is a demo pass out of AI minutes.
 *
 * Read off `code` structurally rather than with `instanceof LocalCaptureError`
 * because two connector classes carry the code — LocalCaptureError from the
 * browser's own recording path and CaptureEndpointError from the cloud extraction
 * path — and a caller that wanted the class would have to import both. Both set
 * `code` to the upstream's own string, so the duck-typed check covers every
 * spelling without this module depending on a connector.
 */
export function isPassQuotaError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === PASS_QUOTA_CODE
  );
}

/** What the front door asks for when the deployment is in passes mode. */
export const PASS_GATE_PROMPT = 'Enter the password you received for this demo.';

/**
 * The ONE message for a password the gate refuses.
 *
 * Wrong, revoked, expired and never-issued all answer it, because api/access.ts
 * answers 401 for all four and the visitor cannot do anything different with the
 * difference. Saying "no such pass" for one and "that pass expired" for another
 * would also confirm which passwords this deployment has issued, to anybody
 * holding a list of candidates — the same reason findPassByPassword compares
 * every row instead of stopping at the first match.
 */
export const PASS_INVALID_MESSAGE =
  "This password isn't valid. It may have expired; ask the person who invited you for a new one.";

/**
 * What the room says once the pass has spent its AI minutes.
 *
 * "The room still works" is the load-bearing half: everything that is not an AI
 * call — the 3D scene, the models, the pins, the transcript already taken — keeps
 * going, and a visitor who believes the demo has broken ends the meeting.
 */
export const PASS_QUOTA_MESSAGE =
  'This demo has used its meeting AI allowance. The room still works; ask the person who invited you for more.';

/**
 * The lobby's standing notice in passes mode.
 *
 * Naming the two providers is the whole point of it: a hosted demo sends a design
 * review's audio and transcript outside the visitor's own company, and that is a
 * fact they are told before the meeting rather than after it.
 */
export const DEMO_NOTICE_TEXT =
  "This is a demo. Meeting audio and transcripts are processed by OpenAI and Anthropic. Please don't discuss confidential designs.";
