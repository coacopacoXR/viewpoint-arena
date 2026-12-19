// @vitest-environment node
//
// viewpoint.config.demo.example.ts is the tracked template for the hosted demo's
// own viewpoint.config.ts (docs/plan/hosted-demo-plan.md step 2). The demo server
// copies it and the copy is git-ignored, so this file is the only thing on the
// branch that says how the demo's meeting AI is routed — and nothing else would
// notice if it drifted from the schema or from the plan's table.
//
// The same coupling lib/config/__tests__/installerOutput.test.ts guards for the
// config install.sh generates: it must PARSE with the real schema, and it must
// name variables the demo's .env template actually holds.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { configSchema } from '../schema.ts';
import demoConfig from '../../../viewpoint.config.demo.example.ts';

const REPO_ROOT = resolve(__dirname, '../../..');

// Importing the module already ran defineConfig — i.e. configSchema.parse — on
// it, so an invalid template fails at import rather than at an assertion.
// Parsing again here is what turns that into a named test failure, and what
// gives the assertions below the parsed (and narrowed) value.
const parsed = configSchema.parse(demoConfig);

/**
 * Every *Env field name in a config, however deeply nested.
 *
 * The same walk lib/config/loadConfig.ts's checkEnvVars does, repeated here
 * rather than exported: the assertion is that the walk finds the per-job
 * override's apiKeyEnv too, which is the field this batch added.
 */
function envNames(node: unknown, out: string[] = []): string[] {
  if (node === null || typeof node !== 'object') return out;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key.endsWith('Env') && typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) for (const item of value) envNames(item, out);
    else if (typeof value === 'object' && value !== null) envNames(value, out);
  }
  return out;
}

describe('viewpoint.config.demo.example.ts', () => {
  it('parses with the real schema', () => {
    expect(() => configSchema.parse(demoConfig)).not.toThrow();
  });

  it('routes the three jobs the way the hosted-demo plan says', () => {
    const { capture } = parsed;
    expect(capture.provider).toBe('anthropic');
    if (capture.provider !== 'anthropic') {
      throw new Error('the demo capture block stopped naming anthropic');
    }
    // Anthropic answers the cards and the minutes…
    expect(capture.model).toBe('claude-sonnet-5-5');
    expect(capture.apiKeyEnv).toBe('ANTHROPIC_API_KEY');
    // …and OpenAI the audio, because Anthropic has no audio API and the demo
    // starts no capture-service for `builtin` to fall back to. This override is
    // the whole reason capture.jobs exists.
    expect(capture.jobs?.transcription).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini-transcribe',
      apiKeyEnv: 'OPENAI_API_KEY',
    });
    // The two text jobs have no override: they are the block's own anthropic.
    expect(capture.jobs?.cards).toBeUndefined();
    expect(capture.jobs?.summary).toBeUndefined();
  });

  it('names only variables .env.demo.example also holds', () => {
    // The failure this catches is a template that names a variable the demo
    // server never sets: loadConfig's checkEnvVars would refuse to start the api
    // container, and its message would be the only clue.
    const template = readFileSync(join(REPO_ROOT, '.env.demo.example'), 'utf8');
    const names = envNames(parsed);
    // Guard against the walk finding nothing, which would pass vacuously: the
    // per-job override's apiKeyEnv is nested two levels below the capture block.
    expect(names).toContain('OPENAI_API_KEY');
    expect(names).toContain('ANTHROPIC_API_KEY');
    for (const name of names) {
      expect(template, `${name} is not defined in .env.demo.example`).toMatch(
        new RegExp(`^${name}=`, 'm'),
      );
    }
  });

  it('runs the demo stack: bundled coturn and database, a file picker, no local AI', () => {
    expect(parsed.publicUrl).toBe('https://demo.example.com');
    expect(parsed.plm).toEqual({ provider: 'none' });
    expect(parsed.turn).toEqual({
      provider: 'selfHostedCoturn',
      host: 'demo.example.com',
      port: 3478,
      sharedSecretEnv: 'COTURN_SHARED_SECRET',
      probeHost: 'coturn',
    });
    expect(parsed.db).toEqual({
      provider: 'supabase',
      urlEnv: 'VITE_SUPABASE_URL',
      anonKeyEnv: 'VITE_SUPABASE_ANON_KEY',
      probeUrl: 'http://rest:3000/',
    });
    expect(parsed.identity).toEqual({ mode: 'none' });
    expect(parsed.notifications).toEqual([]);
    expect(parsed.modelImport).toEqual({ provider: 'genericGltf' });
    expect(parsed.modelStorage).toEqual({ provider: 'local', dir: '/data/models' });
  });

  it('holds no secret value: every credential it mentions is a variable NAME', () => {
    // This file is TRACKED; viewpoint.config.ts is git-ignored precisely because
    // it is per-deployment. A key pasted here would be committed.
    const source = readFileSync(join(REPO_ROOT, 'viewpoint.config.demo.example.ts'), 'utf8');
    expect(source).not.toMatch(/sk-[A-Za-z0-9]/);
    // The schema does the rest: every *Env field is an UPPER_SNAKE_CASE name, so
    // a value that looks like a credential cannot be one.
    for (const name of envNames(parsed)) {
      expect(name).toMatch(/^[A-Z][A-Z0-9_]*$/);
    }
  });
});
