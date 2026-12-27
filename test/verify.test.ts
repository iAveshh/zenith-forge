import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEvidenceFolder, writeEvidence, type EvidenceFolder } from '../src/evidence/folder.js';
import { recordCheckpoint, requiredCheckpointsBefore } from '../src/checkpoints/checkpoints.js';
import { requiredEvidence, verifyEvidence } from '../src/evidence/verify.js';
import type { Gate, Tier } from '../src/config/schema.js';
import { parseCost } from '../src/evidence/cost.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'verify-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fill(tier: Tier, opts: { skip?: string[]; deploy?: boolean } = {}): EvidenceFolder {
  const f = createEvidenceFolder(dir, 'c1', { zforgeVersion: '1', harness: 'claude-code', tier });
  const files = ['spec.md', 'plan.md', 'test-output.txt', 'review.md', ...(tier === 'low' ? [] : ['security.md'])];
  for (const n of files) if (!opts.skip?.includes(n)) writeEvidence(f, n, 'content');
  writeEvidence(f, 'cost.json', JSON.stringify({ costUsd: 1.5 }));
  if (!opts.skip?.includes('test-result.json')) writeEvidence(f, 'test-result.json', JSON.stringify({ exitCode: 0 }));
  for (const id of requiredCheckpointsBefore('done', tier)) {
    if (opts.skip?.includes('checkpoint:' + id)) continue;
    recordCheckpoint(f, { id, source: 'reviewer-subagent', summary: 's', at: 'now' });
  }
  if (opts.deploy) writeEvidence(f, 'deploy.json', JSON.stringify({ success: true }));
  return f;
}

describe('verifyEvidence', () => {
  it('complete low folder', () => {
    expect(verifyEvidence(fill('low'), 'low', [])).toEqual({ complete: true, missing: [] });
  });
  it('lists missing security.md for medium', () => {
    const r = verifyEvidence(fill('medium', { skip: ['security.md'] }), 'medium', []);
    expect(r.complete).toBe(false);
    expect(r.missing).toEqual(['security.md']);
  });
  it('lists missing checkpoint', () => {
    const r = verifyEvidence(fill('medium', { skip: ['checkpoint:post-plan'] }), 'medium', []);
    expect(r.missing).toEqual(['checkpoint:post-plan']);
  });
  it('failed deploy', () => {
    const f = fill('low');
    writeEvidence(f, 'deploy.json', JSON.stringify({ success: false }));
    expect(verifyEvidence(f, 'low', ['deploy']).missing).toEqual(['deploy.json (failed)']);
  });
  it('corrupt deploy.json is unreadable, does not throw', () => {
    const f = fill('low');
    writeFileSync(join(f.root, 'deploy.json'), '{nope');
    expect(verifyEvidence(f, 'low', ['deploy']).missing).toEqual(['deploy.json (unreadable)']);
  });
  it('missing deploy.json when deploy gate', () => {
    expect(verifyEvidence(fill('low'), 'low', ['deploy']).missing).toEqual(['deploy.json']);
  });
  it('successful deploy passes', () => {
    expect(verifyEvidence(fill('low', { deploy: true }), 'low', ['deploy']).complete).toBe(true);
  });
  it('exclude skips deploy.json', () => {
    const r = verifyEvidence(fill('low'), 'low', ['deploy'], { exclude: ['deploy.json'] });
    expect(r).toEqual({ complete: true, missing: [] });
  });
  it('empty file counts as missing', () => {
    const f = fill('low');
    writeFileSync(join(f.root, 'spec.md'), '');
    expect(verifyEvidence(f, 'low', []).missing).toEqual(['spec.md']);
  });
  it('cost.json with or without a list of runs verifies', () => {
    for (const body of ['{"costUsd":1}', '{"costUsd":1,"runs":[{"stage":"build","model":null,"costUsd":1}]}']) {
      const f = fill('low');
      writeFileSync(join(f.root, 'cost.json'), body);
      expect(verifyEvidence(f, 'low', []).missing, body).toEqual([]);
      expect(parseCost(body).costUsd).toBe(1);
    }
  });
  it('cost.json null or non-numeric is incomplete', () => {
    for (const body of ['{"costUsd":null}', '{"costUsd":"x"}', '{}', '{bad']) {
      const f = fill('low');
      writeFileSync(join(f.root, 'cost.json'), body);
      expect(verifyEvidence(f, 'low', []).missing).toEqual(['cost.json']);
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it('cost.json with a broken runs list is incomplete', () => {
    for (const body of ['{"costUsd":1,"runs":{}}', '{"costUsd":1,"runs":[{"stage":"","model":null,"costUsd":1}]}', '{"costUsd":1,"runs":[{"stage":"build","model":null,"costUsd":-1}]}']) {
      const f = fill('low');
      writeFileSync(join(f.root, 'cost.json'), body);
      expect(verifyEvidence(f, 'low', []).missing, body).toEqual(['cost.json']);
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it('corrupt checkpoints.json does not throw', () => {
    const f = fill('low');
    writeFileSync(join(f.root, 'checkpoints.json'), '{bad');
    expect(verifyEvidence(f, 'low', []).missing).toEqual(['checkpoints.json (unreadable)']);
  });
  it('error-only advisor record does not satisfy', () => {
    const f = fill('low', { skip: ['checkpoint:pre-design'] });
    recordCheckpoint(f, { id: 'pre-design', source: 'advisor', advisorError: 'boom', summary: 's', at: 'now' });
    expect(verifyEvidence(f, 'low', []).missing).toEqual(['checkpoint:pre-design']);
  });
  it('reports sorted, once each', () => {
    const f = createEvidenceFolder(dir, 'c2', { zforgeVersion: '1', harness: 'claude-code', tier: 'high' });
    const r = verifyEvidence(f, 'high', ['deploy']);
    expect(r.missing).toEqual([...new Set(r.missing)].sort());
    expect(r.missing).toContain('security.md');
  });
});

describe('requiredEvidence', () => {
  it('by tier and gates', () => {
    expect(requiredEvidence('low', [])).not.toContain('security.md');
    expect(requiredEvidence('high', [])).toContain('security.md');
    expect(requiredEvidence('low', ['deploy'])).toContain('deploy.json');
  });
});

describe('fix round 1', () => {
  it('exclude only allows deploy.json', () => {
    expect(() => verifyEvidence(fill('low'), 'low', [], { exclude: ['checkpoints.json'] })).toThrow(/deploy\.json/);
    expect(() => verifyEvidence(fill('medium'), 'medium', [], { exclude: ['security.md'] })).toThrow(/deploy\.json/);
  });
  it('tier downgrade cannot pass', () => {
    const f = fill('high', { skip: ['security.md'] });
    const r = verifyEvidence(f, 'low', []);
    expect(r.complete).toBe(false);
    expect(r.missing).toEqual(['meta.json (tier mismatch)', 'security.md']);
  });
  it('arg stricter than meta also verified strictly', () => {
    const r = verifyEvidence(fill('low'), 'high', []);
    expect(r.missing).toContain('meta.json (tier mismatch)');
    expect(r.missing).toContain('security.md');
  });
  it('corrupt meta.json is unreadable, no throw', () => {
    const f = fill('low');
    writeFileSync(join(f.root, 'meta.json'), '{bad');
    expect(verifyEvidence(f, 'low', []).missing).toEqual(['meta.json (unreadable)']);
    writeFileSync(join(f.root, 'meta.json'), '{"tier":"bogus"}');
    expect(verifyEvidence(f, 'low', []).missing).toEqual(['meta.json (unreadable)']);
  });
  it('whitespace-only file is missing', () => {
    const f = fill('low');
    writeFileSync(join(f.root, 'plan.md'), ' \n\t ');
    expect(verifyEvidence(f, 'low', []).missing).toEqual(['plan.md']);
  });
  it('negative costUsd is incomplete', () => {
    const f = fill('low');
    writeFileSync(join(f.root, 'cost.json'), '{"costUsd":-1}');
    expect(verifyEvidence(f, 'low', []).missing).toEqual(['cost.json']);
  });
});

describe('meta gates', () => {
  function fillGates(metaGates: Gate[], tier: Tier = 'low'): EvidenceFolder {
    const f = createEvidenceFolder(dir, 'cg', { zforgeVersion: '1', harness: 'claude-code', tier, gates: metaGates });
    for (const n of ['spec.md', 'plan.md', 'test-output.txt', 'review.md']) writeEvidence(f, n, 'content');
    writeEvidence(f, 'cost.json', JSON.stringify({ costUsd: 1 }));
    writeEvidence(f, 'test-result.json', JSON.stringify({ exitCode: 0 }));
    for (const id of requiredCheckpointsBefore('done', tier)) {
      recordCheckpoint(f, { id, source: 'reviewer-subagent', summary: 's', at: 'now' });
    }
    return f;
  }
  it('argument cannot drop a gate recorded at init (downgrade)', () => {
    const f = fillGates(['spec', 'plan', 'deploy']);
    const r = verifyEvidence(f, 'low', ['spec']);
    expect(r.complete).toBe(false);
    expect(r.missing).toEqual(['deploy.json', 'meta.json (gates mismatch)']);
  });
  it('extra gate in argument is not an error and is still required', () => {
    const f = fillGates(['spec']);
    expect(verifyEvidence(f, 'low', ['spec', 'deploy']).missing).toEqual(['deploy.json']);
  });
  it('matching gates are complete', () => {
    const f = fillGates(['spec', 'deploy']);
    writeEvidence(f, 'deploy.json', JSON.stringify({ success: true }));
    expect(verifyEvidence(f, 'low', ['spec', 'deploy'])).toEqual({ complete: true, missing: [] });
  });
  it.each([['"spec"'], ['["spec","bogus"]'], ['{"a":1}'], ['[1]']])('malformed meta.gates %s is unreadable', (g) => {
    const f = fillGates(['spec']);
    writeFileSync(join(f.root, 'meta.json'), `{"tier":"low","gates":${g}}`);
    const r = verifyEvidence(f, 'low', ['spec']);
    expect(r.complete).toBe(false);
    expect(r.missing).toContain('meta.json (unreadable)');
  });
});

describe('verifyEvidence on the roads', () => {
  const gates: Gate[] = ['spec', 'plan', 'deploy'];
  const shortFolder = () => fill('medium', { skip: ['plan.md', 'review.md', 'security.md', 'checkpoint:post-plan', 'checkpoint:pre-done'] });
  it('short asks for no plan, review, security review, post-plan or pre-done', () => {
    expect(verifyEvidence(shortFolder(), 'medium', gates, { exclude: ['deploy.json'], road: 'short' })).toEqual({ complete: true, missing: [] });
  });
  it.each(['normal', 'over', undefined] as const)('%s asks for all of them', (road) => {
    expect(verifyEvidence(shortFolder(), 'medium', gates, { exclude: ['deploy.json'], ...(road === undefined ? {} : { road }) }).missing)
      .toEqual(['checkpoint:post-plan', 'checkpoint:pre-done', 'plan.md', 'review.md', 'security.md']);
  });
  it('full asks for all but the plan and post-plan', () => {
    expect(verifyEvidence(shortFolder(), 'medium', gates, { exclude: ['deploy.json'], road: 'full' }).missing)
      .toEqual(['checkpoint:pre-done', 'review.md', 'security.md']);
  });
  it('a plan gate recorded in meta.json is no mismatch without a plan', () => {
    const f = shortFolder();
    writeFileSync(join(f.root, 'meta.json'), JSON.stringify({ tier: 'medium', gates }));
    expect(verifyEvidence(f, 'medium', gates, { exclude: ['deploy.json'], road: 'short' })).toEqual({ complete: true, missing: [] });
  });
  it('short still asks for the tests and pre-design', () => {
    const f = fill('medium', { skip: ['test-result.json', 'checkpoint:pre-design'] });
    expect(verifyEvidence(f, 'medium', [], { road: 'short' }).missing).toEqual(['checkpoint:pre-design', 'test-result.json']);
  });
  it.each(['short', 'full'] as const)('%s: a STOP at post-plan holds', (road) => {
    const f = fill('medium');
    recordCheckpoint(f, { id: 'post-plan', source: 'reviewer-subagent', summary: 's', at: 'now', verdict: 'stop' });
    expect(verifyEvidence(f, 'medium', [], { road }).missing).toEqual(['checkpoint:post-plan']);
  });
  it.each(['short', 'full'] as const)('%s: a STOP about the code holds', (road) => {
    const f = fill('medium');
    recordCheckpoint(f, { id: 'stuck', source: 'reviewer-subagent', summary: 's', at: 'now', verdict: 'stop' });
    expect(verifyEvidence(f, 'medium', [], { road }).missing).toEqual(['checkpoint:stuck']);
  });
});
