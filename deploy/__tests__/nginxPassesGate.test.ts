// The demo-pass gate in deploy/nginx/proxy.conf (task 10e).
//
// ACCESS_MODE=passes puts the front door in the pass table, and until this gate
// existed the pass guarded two things only: the capture endpoints and model bytes,
// both of which the api checks for itself. Everything else a visitor with no pass
// could still reach, because nginx-proxy — the only published port in the stack —
// handed it straight over:
//
//   /rest/v1/       every tracker row, every saved review, with the anon key that
//                   ships in the bundle and is therefore not a secret;
//   /realtime/v1/   the same tables, live, plus who else is in the room;
//   :8443           the room socket, i.e. any meeting by URL — its scene, pins,
//                   chat and transcript;
//   /api/reviews/   the review itself, and the one /api/ route whose handlers ask
//                   nobody (unlike capture and models, which gate themselves).
//
// A config mistake here fails in the one place nobody is looking: inside a
// container, at request time, on a machine in another datacentre. Three mistakes
// are worth a red test because each is silent until it isn't — a gate that is not
// applied where it was meant to be, a gate applied where it must NOT be (the SPA
// has to load for anybody to be able to type a password), and a gate that changes
// the behaviour of every password-mode install that ever shipped.
//
// What cannot be tested here, and is said plainly in the report instead: nginx
// itself. Nothing in this repo starts it, so no test proves `nginx -t` accepts the
// file or that a real 401 comes back. What is pinned is the text nginx will read.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { buildCookieString } from '../../api/_lib/accessControl.ts';

const REPO_ROOT = join(__dirname, '..', '..');

function read(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), 'utf8');
}

/**
 * nginx has no `#` escapes and nothing in either config puts a `#` inside a
 * string, so stripping comments is a line-prefix operation. Same helper, and the
 * same assumption, as deploy/__tests__/nginxCaptureTemplate.test.ts.
 */
function withoutComments(source: string): string {
  return source
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, ''))
    .join('\n');
}

/** Collapses runs of whitespace so directive assertions read naturally. */
function flat(text: string): string {
  return text.replace(/\s+/g, ' ');
}

/** The body of the block whose opening brace is at `open`, matched by depth. */
function blockFrom(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1;
    else if (code[i] === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced braces');
}

const PROXY_CONF = read('deploy/nginx/proxy.conf');
const APP_CONF = read('deploy/nginx/app.conf');
const PROXY_CODE = withoutComments(PROXY_CONF);
const APP_CODE = withoutComments(APP_CONF);

/**
 * Every top-level `server { … }` body, in file order.
 *
 * Anchored at column 0 because nginx-proxy's config has three of them — the port-80
 * redirect, the 443 app server and the 8443 room socket — and every `location`
 * inside them is indented. Which server a location is in is the whole question
 * here: `auth_request` can only name a location in its own server, and a room
 * socket on 8443 is not covered by anything written in the 443 one.
 */
function serverBodies(code: string): string[] {
  const bodies: string[] = [];
  for (const match of code.matchAll(/^server\s*\{/gm)) {
    bodies.push(blockFrom(code, (match.index ?? 0) + match[0].length - 1));
  }
  return bodies;
}

const SERVERS = serverBodies(PROXY_CODE);

function serverOn(port: number): string {
  const found = SERVERS.find((body) => new RegExp(`listen\\s+${port}(\\s|;)`).test(body));
  expect(found, `proxy.conf has no server listening on ${port}`).toBeDefined();
  return found as string;
}

const APP_SERVER = serverOn(443);
const ROOM_SERVER = serverOn(8443);
const REDIRECT_SERVER = serverOn(80);

/** A location's body inside one server body, flattened. */
function locationOf(server: string, header: string): string {
  const at = server.indexOf(header);
  expect(at, `no "${header}" in this server`).toBeGreaterThanOrEqual(0);
  return flat(blockFrom(server, server.indexOf('{', at)));
}

const GATE = 'location = /_passes_check {';

// ─── The gate itself ────────────────────────────────────────────────────────

describe('deploy/nginx/proxy.conf — /_passes_check', () => {
  it('exists in BOTH servers that gate something, because a location belongs to one server', () => {
    expect(APP_SERVER).toContain(GATE);
    expect(ROOM_SERVER).toContain(GATE);
  });

  it.each([
    ['the 443 app server', APP_SERVER],
    ['the 8443 room-socket server', ROOM_SERVER],
  ])('answers 204 itself in %s unless ACCESS_MODE is passes', (_name, server) => {
    // THE password-mode guarantee. Not "the api is asked and says yes": nginx
    // answers locally, with no subrequest and no upstream, so an install that has
    // never heard of ACCESS_MODE gets byte-for-byte the behaviour it had before
    // this location existed. `if` + `return` is one of the two uses of `if` nginx's
    // own documentation calls safe, and it is why there is one gate location rather
    // than a gated and an ungated copy of every block below.
    const gate = locationOf(server, GATE);
    expect(gate).toContain('set $vp_access_mode "${ACCESS_MODE}";');
    expect(gate).toContain('if ($vp_access_mode != passes) { return 204; }');
  });

  it.each([
    ['the 443 app server', APP_SERVER],
    ['the 8443 room-socket server', ROOM_SERVER],
  ])('asks /api/access-check in %s, and fails closed doing it', (_name, server) => {
    const gate = locationOf(server, GATE);
    expect(gate).toContain('internal;');
    // The endpoint that already answers nginx's yes-or-no question for capture
    // (api/access-check.ts): 204 or 401 by status alone, and in passes mode it
    // verifies the vp_pass cookie AND the pass row behind it.
    expect(gate).toContain('set $passes_check_upstream http://api:8787;');
    expect(gate).toMatch(/proxy_pass \$passes_check_upstream\/api\/access-check;/);
    // A subrequest that carried the parent's body would send a tracker write or a
    // review POST to a handler that reads one cookie.
    expect(gate).toContain('proxy_pass_request_body off;');
    // The 413-on-a-subrequest trap app.conf documents at length: the PARENT's
    // declared size is checked against THIS location's limit.
    expect(gate).toContain('client_max_body_size 0;');
    // Which request is being judged — the same header app.conf's gate sends.
    expect(gate).toContain('X-Original-URI');
  });

  it('resolves the api per request, like every other upstream in the file', () => {
    // A literal host is resolved when nginx parses the config, so nginx-proxy would
    // refuse to start while `api` is still building — and deploy/__tests__/
    // proxyUpstreams.test.ts fails the whole file on a literal proxy_pass anyway.
    const gate = locationOf(APP_SERVER, GATE);
    expect(gate).toContain('resolver 127.0.0.11');
    expect(gate).not.toMatch(/proxy_pass\s+http:\/\//);
  });
});

// ─── What the gate covers ───────────────────────────────────────────────────

describe('deploy/nginx/proxy.conf — gated', () => {
  it.each([
    ['/rest/v1/', 'PostgREST: every tracker row and every saved review'],
    ['/realtime/v1/', 'Realtime: the same tables live, plus presence'],
    ['/api/reviews/', 'the review itself — lines, members, delete'],
  ])('guards %s in the 443 server (%s)', (path) => {
    expect(locationOf(APP_SERVER, `location ${path} {`)).toContain(
      'auth_request /_passes_check;',
    );
  });

  it('guards the room socket on 8443, which is the door to a room', () => {
    // auth_request is an access-phase handler, so it runs BEFORE the upgrade is
    // proxied: a visitor with no pass is refused the handshake rather than being
    // upgraded into a room the server then has to police.
    expect(locationOf(ROOM_SERVER, 'location / {')).toContain(
      'auth_request /_passes_check;',
    );
  });

  it('still upgrades the room socket it lets through', () => {
    const socket = locationOf(ROOM_SERVER, 'location / {');
    expect(socket).toContain('proxy_set_header Upgrade $http_upgrade;');
    expect(socket).toContain('proxy_set_header Connection $connection_upgrade;');
    expect(socket).toContain('set $partykit_upstream http://partykit:1999;');
  });

  it('routes /api/reviews/ to the app container, where the handlers live', () => {
    // This location exists only to put the gate in front of the route; the hop to
    // `api` is still made by app.conf's generic /api/ block, exactly as it is for
    // every other /api/ path. A longer prefix wins nginx's matching rules, so
    // `location /` never sees these.
    const reviews = locationOf(APP_SERVER, 'location /api/reviews/ {');
    expect(reviews).toContain('set $app_upstream http://app:80;');
    expect(reviews).not.toContain('http://api:8787');
  });
});

// ─── What the gate deliberately leaves open ─────────────────────────────────

describe('deploy/nginx/proxy.conf — deliberately open', () => {
  it('leaves the SPA open, or there is no page to type a password into', () => {
    // index.html, /assets/* and the model files all come through here. Gating this
    // location would answer a public demo's front page with a bare 401.
    expect(locationOf(APP_SERVER, 'location / {')).not.toContain('auth_request');
  });

  it('names no location for the endpoints a locked-out visitor still needs', () => {
    // They fall through `location /` to the app container and its generic /api/
    // block. A location appearing here for any of them would be a gate nobody
    // asked for — /api/access above all, since it is the endpoint
    // noteAccessRefused re-reads to find out whether the pass really died.
    for (const open of [
      '/api/access',
      '/api/public-config',
      '/api/health',
      '/api/admin-unlock',
      '/api/admin/',
    ]) {
      expect(PROXY_CODE, `${open} must stay open`).not.toContain(`location ${open}`);
    }
  });

  it('leaves the generic /api/ block in app.conf ungated, so those endpoints stay open one hop in', () => {
    const apiAt = APP_CODE.indexOf('location /api/ {');
    expect(apiAt, 'no generic /api/ block in app.conf').toBeGreaterThan(0);
    expect(flat(blockFrom(APP_CODE, APP_CODE.indexOf('{', apiAt)))).not.toContain(
      'auth_request',
    );
  });

  it('leaves capture to the gate app.conf already has, which works in both modes', () => {
    // /_access_check asks the api unconditionally, and that is correct for capture:
    // the shared password has guarded it since it existed. Pointing capture at the
    // passes gate instead would open the GPU to everybody in password mode.
    expect(locationOf(APP_SERVER, 'location /api/capture/ {')).not.toContain('auth_request');
    expect(APP_CODE).toContain('location = /_access_check {');
  });

  it('leaves sign-in open, which is how a deployment with accounts gets in at all', () => {
    expect(locationOf(APP_SERVER, 'location /auth/v1/ {')).not.toContain('auth_request');
  });

  it('leaves the ACME challenge alone on port 80', () => {
    // A certificate cannot be issued to a server that answers the challenge with
    // 401, and certbot has no cookie.
    expect(
      locationOf(REDIRECT_SERVER, 'location /.well-known/acme-challenge/ {'),
    ).not.toContain('auth_request');
    expect(REDIRECT_SERVER).not.toContain(GATE);
  });
});

// ─── Substitution ───────────────────────────────────────────────────────────

describe('deploy/nginx/proxy.conf — envsubst surface', () => {
  it('has one placeholder, in each of the two gate locations and nowhere else', () => {
    // Against the RAW file, comments included: envsubst does not know what a
    // comment is, so a ${…} in prose is substituted from an environment variable
    // nobody set and renders as an empty string inside a directive. The header
    // comment spells ACCESS_MODE out in words for exactly that reason.
    expect(PROXY_CONF.match(/\$\{[^}]*\}/g) ?? []).toEqual([
      '${ACCESS_MODE}',
      '${ACCESS_MODE}',
    ]);
  });

  it('keeps using nginx runtime variables, which the ^ACCESS_ filter must not eat', () => {
    for (const variable of [
      '$host',
      '$scheme',
      '$remote_addr',
      '$proxy_add_x_forwarded_for',
      '$http_upgrade',
      '$connection_upgrade',
      '$request_uri',
      '$binary_remote_addr',
    ]) {
      expect(PROXY_CODE, `${variable} must survive substitution`).toContain(variable);
    }
  });
});

interface ComposeService {
  volumes?: string[];
  environment?: Record<string, string>;
  env_file?: unknown;
}

const COMPOSE = loadYaml(read('docker-compose.yml')) as {
  services: Record<string, ComposeService>;
};
const NGINX_PROXY = COMPOSE.services['nginx-proxy'];

describe('docker-compose.yml — nginx-proxy renders the gate', () => {
  it('mounts proxy.conf as a TEMPLATE, not as a finished conf.d file', () => {
    // The stock nginx entrypoint runs envsubst over /etc/nginx/templates/*.template
    // at CONTAINER START — the mechanism deploy/nginx/app.conf already uses. A
    // conf.d mount would leave ${ACCESS_MODE} in the config nginx tries to parse.
    expect(NGINX_PROXY.volumes).toContain(
      './deploy/nginx/proxy.conf:/etc/nginx/templates/default.conf.template:ro',
    );
    expect(
      NGINX_PROXY.volumes?.some((volume) => volume.includes('/etc/nginx/conf.d/')),
    ).toBe(false);
  });

  it('gives it ACCESS_MODE, defaulted to the mode in which the gate answers 204 to everything', () => {
    // The SAME variable the api reads, not a second one an operator has to keep in
    // step with it. `password` is what accessMode() in api/_lib/accessControl.ts
    // falls back to for an unset or unrecognised value, so the two containers can
    // never disagree about which mode they are in.
    expect(NGINX_PROXY.environment?.ACCESS_MODE).toBe('${ACCESS_MODE:-password}');
  });

  it('limits substitution to ACCESS_*, so nginx variables survive', () => {
    expect(NGINX_PROXY.environment?.NGINX_ENVSUBST_FILTER).toBe('^ACCESS_');
  });

  it('gives it no env_file, because ACCESS_* includes the password hash', () => {
    // One non-secret value is all this container needs. An env_file here would put
    // ACCESS_PASSWORD_HASH, JWT_SECRET and every AI key into a container whose job
    // is forwarding, one `docker compose exec nginx-proxy env` away.
    expect(NGINX_PROXY.env_file).toBeUndefined();
  });
});

// ─── The cookie the gate judges ─────────────────────────────────────────────
//
// A config test asserting a TypeScript function, because the two halves are one
// mechanism: /_passes_check can only work if the browser actually SENDS vp_pass on
// the requests nginx asks about, and what the browser sends is decided by
// buildCookieString rather than by anything in the config. Changing a Path or
// adding a Domain there would silently ungated every path this file just gated —
// the subrequest would simply arrive with no cookie and answer 401 to everybody,
// demo visitors included.

describe('the vp_pass cookie reaches every path the gate covers', () => {
  const cookie = buildCookieString('vp_pass', 'pass-id.1893456000.mac', 60);

  it('is scoped to the whole origin, so /rest/v1/, /realtime/v1/ and /api/reviews/ carry it', () => {
    expect(cookie).toContain('Path=/');
  });

  it('is host-only, so the room socket on :8443 carries it too', () => {
    // RFC 6265 scopes a cookie by host and path and never by port, so what :443 set
    // is sent to :8443 — but only while there is no Domain attribute widening it to
    // a parent domain, which is also the attribute that would let a sibling host
    // read it.
    expect(cookie).not.toMatch(/Domain=/i);
  });

  it('is Lax and Secure, which a same-site wss:// handshake satisfies', () => {
    // wss://<host>:8443 is the same SITE as the https:// page that opened it (a
    // ws/wss URL's origin carries the http/https scheme, and a port is not part of a
    // site), so Lax does not withhold it — and Secure is satisfied by the TLS
    // listener the gate sits behind. Strict would work here too but would break the
    // shared-password flow's same-site navigations, so it is not what this needs.
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Secure');
  });
});
