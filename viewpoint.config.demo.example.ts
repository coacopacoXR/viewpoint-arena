// viewpoint.config.demo.example.ts — the master config of the HOSTED DEMO.
//
// `.env.demo.example` is the demo's environment template; THIS file is the
// config that goes with it. Copy it to `viewpoint.config.ts`, which is
// git-ignored and is what lib/config/loadConfig.ts actually reads:
//
//     cp viewpoint.config.demo.example.ts viewpoint.config.ts
//
// Then put the real domain where demo.example.com appears below (publicUrl and
// turn.host) and in .env — the two files have to agree. `./install.sh` writes
// both, keeps the demo's docker-compose.demo.yml in COMPOSE_FILE across a
// re-run, and preserves the secrets that must not be rotated.
//
// ⚠️  THIS DEMO SENDS MEETING AUDIO AND TRANSCRIPTS OFF THE MACHINE. The
// self-hosted product's promise is that nothing leaves the box; the demo trades
// that for not needing a GPU. Audio goes to OpenAI's transcription API and the
// transcript goes to Anthropic for the cards and the minutes — both named in the
// `capture` block below. Say so to visitors in the UI, and never point this
// deployment at a customer's real design review. docs/plan/hosted-demo-plan.md.
//
// This file NAMES the variables holding each credential; their VALUES live in
// .env beside it, and a secret pasted here is one careless commit from public.

import { defineConfig } from './lib/config/schema.ts';

export default defineConfig({
  publicUrl: 'https://demo.example.com',
  // No PLM on the demo: nothing to authenticate, and /api/health omits a
  // connector whose provider is 'none' rather than reporting it as failing.
  plm: { provider: 'none' },
  capture: {
    // Anthropic answers the two text jobs: the risk / rationale / action cards
    // and the minutes.
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    // Anthropic has no audio API, so without this override transcription falls
    // through to `builtin` — the Whisper and Ollama containers the demo does not
    // start (docker-compose.demo.yml puts capture-service behind the
    // `capture-local` profile and .env's COMPOSE_PROFILES does not activate it).
    // The override is what makes the demo's transcription reproducible from this
    // file instead of from whatever an administrator typed into the console
    // after the last fresh database. lib/ai/router.ts reads it before the block
    // above, and after anything saved in the admin console.
    jobs: {
      transcription: {
        provider: 'openai',
        model: 'gpt-4o-mini-transcribe',
        apiKeyEnv: 'OPENAI_API_KEY',
      },
    },
  },
  turn: {
    // The bundled coturn, left on because a demo gets shown from behind
    // corporate firewalls and mobile networks more often than not. `host` is
    // what browsers get in their ICE candidates; `probeHost` is the compose
    // service name the api container's own STUN health probe uses, because the
    // public hostname from inside that container is a hairpin it may not make.
    provider: 'selfHostedCoturn',
    host: 'demo.example.com',
    port: 3478,
    sharedSecretEnv: 'COTURN_SHARED_SECRET',
    probeHost: 'coturn',
  },
  db: {
    // The bundled Supabase stack in this same compose project, which is why the
    // URL is the demo's own domain rather than a *.supabase.co project. The
    // VITE_ pair is the one documented exception to the no-VITE_ rule: the
    // browser reads both, and the anon key is client-safe by design with access
    // control enforced by Row Level Security.
    provider: 'supabase',
    urlEnv: 'VITE_SUPABASE_URL',
    anonKeyEnv: 'VITE_SUPABASE_ANON_KEY',
    // How the api container reaches PostgREST: by service name on the backend
    // network, because the public URL from inside that container is the
    // container itself. This is also where the admin console's saved AI settings
    // are written — db.serverUrl is absent, and absent means probeUrl.
    probeUrl: 'http://rest:3000/',
  },
  // Nobody signs in on the demo: names are typed in the lobby, the `identity`
  // profile is off and no auth container runs. The gate is the shared password
  // in .env section 2, which hosted-demo-plan.md step 3 replaces with one
  // revocable pass per demo.
  identity: { mode: 'none' },
  // No notification sink — TEAMS_WEBHOOK_URL is not in the demo's .env.
  notifications: [],
  // A plain file picker: there is no PLM to import from.
  modelImport: { provider: 'genericGltf' },
  // Imported models live in the `models-data` volume docker-compose.yml mounts
  // on the api service, each under its own SHA-256. Absent means exactly this;
  // it is written out because on a demo box the volume is the only copy.
  modelStorage: { provider: 'local', dir: '/data/models' },
});
