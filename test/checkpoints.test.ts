import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEvidenceFolder, type EvidenceFolder } from '../src/evidence/folder.js';
import {
  requiredCheckpointsBefore,
  recordCheckpoint,
  missingCheckpoints,
  fallbackNeeded,
  blockingStops,
  loadCheckpoints,
  recordSmallDeploy,
  saveCheckpoints,
  unaskedCheckpoints,
  type CheckpointRecord,
} from '../src/checkpoints/checkpoints.js';
import { refreshStops } from '../src/checkpoints/confirm.js';

let dir: string;
let folder: EvidenceFolder;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cp-'));
  folder = createEvidenceFolder(dir, 'c1', { zforgeVersion: '1', harness: 'claude-code', tier: 'medium' } as never);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const rec = (o: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
  id: 'pre-design', source: 'advisor', summary: 's', at: '2026-01-01T00:00:00Z', ...o,
});

describe('requiredCheckpointsBefore', () => {
  it('low', () => {
    expect(requiredCheckpointsBefore('plan', 'low')).toEqual(['pre-design']);
    expect(requiredCheckpointsBefore('build', 'low')).toEqual(['pre-design']);
    expect(requiredCheckpointsBefore('done', 'low')).toEqual(['pre-design', 'pre-done']);
    expect(requiredCheckpointsBefore('deploy', 'low')).toEqual(['pre-design', 'pre-done', 'pre-deploy']);
  });
  it('medium and high add post-plan', () => {
    for (const t of ['medium', 'high'] as const) {
      expect(requiredCheckpointsBefore('plan', t)).toEqual(['pre-design']);
      expect(requiredCheckpointsBefore('build', t)).toEqual(['pre-design', 'post-plan']);
      expect(requiredCheckpointsBefore('done', t)).toEqual(['pre-design', 'post-plan', 'pre-done']);
      expect(requiredCheckpointsBefore('deploy', t)).toEqual(['pre-design', 'post-plan', 'pre-done', 'pre-deploy']);
    }
  });
  it('never requires stuck', () => {
    expect(requiredCheckpointsBefore('deploy', 'high')).not.toContain('stuck');
  });
});

describe('checkpoint records', () => {
  it('reports missing when none recorded', () => {
    expect(missingCheckpoints(folder, ['pre-design'])).toEqual(['pre-design']);
  });
  it('recording removes from missing', () => {
    recordCheckpoint(folder, rec());
    expect(missingCheckpoints(folder, ['pre-design', 'post-plan'])).toEqual(['post-plan']);
  });
  it('appends and scrubs summary', () => {
    recordCheckpoint(folder, rec({ summary: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' }));
    recordCheckpoint(folder, rec({ id: 'post-plan' }));
    const arr = JSON.parse(readFileSync(join(folder.root, 'checkpoints.json'), 'utf8'));
    expect(arr).toHaveLength(2);
    expect(arr[0].summary).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });
  it('advisor error does not satisfy; fallbackNeeded true; reviewer-subagent satisfies', () => {
    const bad = rec({ advisorError: 'timeout' });
    expect(fallbackNeeded(bad)).toBe(true);
    recordCheckpoint(folder, bad);
    expect(missingCheckpoints(folder, ['pre-design'])).toEqual(['pre-design']);
    recordCheckpoint(folder, rec({ source: 'reviewer-subagent', advisorError: 'timeout' }));
    expect(missingCheckpoints(folder, ['pre-design'])).toEqual(['pre-design']);
    const fb = rec({ source: 'reviewer-subagent' });
    expect(fallbackNeeded(fb)).toBe(false);
    recordCheckpoint(folder, fb);
    expect(missingCheckpoints(folder, ['pre-design'])).toEqual([]);
  });
  it('advisor success without error satisfies', () => {
    expect(fallbackNeeded(rec())).toBe(false);
  });
  it('error record for another id does not satisfy this id', () => {
    recordCheckpoint(folder, rec({ id: 'post-plan', source: 'reviewer-subagent' }));
    recordCheckpoint(folder, rec({ advisorError: 'x' }));
    expect(missingCheckpoints(folder, ['pre-design'])).toEqual(['pre-design']);
  });
  it('throws on corrupt or non-array file without overwriting', () => {
    const p = join(folder.root, 'checkpoints.json');
    writeFileSync(p, '{not json');
    expect(() => recordCheckpoint(folder, rec())).toThrow(/checkpoints\.json/);
    expect(readFileSync(p, 'utf8')).toBe('{not json');
    writeFileSync(p, '{"a":1}');
    expect(() => recordCheckpoint(folder, rec())).toThrow(/array/);
    expect(() => missingCheckpoints(folder, ['pre-design'])).toThrow(/array/);
    expect(readFileSync(p, 'utf8')).toBe('{"a":1}');
  });
  it("empty-string advisorError counts as an error", () => {
    const bad = rec({ advisorError: '' });
    expect(fallbackNeeded(bad)).toBe(true);
    recordCheckpoint(folder, bad);
    expect(missingCheckpoints(folder, ['pre-design'])).toEqual(['pre-design']);
  });
  it('fallback then error ordering is still satisfied', () => {
    recordCheckpoint(folder, rec({ source: 'reviewer-subagent' }));
    recordCheckpoint(folder, rec({ advisorError: 'late' }));
    expect(missingCheckpoints(folder, ['pre-design'])).toEqual([]);
  });
});

describe('checkpoints on the roads', () => {
  const stages = ['plan', 'build', 'done', 'deploy'] as const;
  it('short asks for pre-design, and for pre-deploy at the deploy only', () => {
    for (const t of ['low', 'medium', 'high'] as const) {
      for (const s of ['plan', 'build', 'done'] as const) expect(requiredCheckpointsBefore(s, t, 'short')).toEqual(['pre-design']);
      expect(requiredCheckpointsBefore('deploy', t, 'short')).toEqual(['pre-design', 'pre-deploy']);
    }
  });
  const byZforge = rec({ id: 'pre-deploy', source: 'zforge' });
  it('pre-deploy counts on short only with the record of zforge', () => {
    const need = requiredCheckpointsBefore('deploy', 'medium', 'short');
    recordCheckpoint(folder, rec({ source: 'reviewer-subagent' }));
    recordCheckpoint(folder, rec({ id: 'pre-deploy', source: 'reviewer-subagent' }));
    expect(missingCheckpoints(folder, need, true, 'short')).toEqual(['pre-deploy']);
    recordCheckpoint(folder, byZforge);
    expect(missingCheckpoints(folder, need, true, 'short')).toEqual([]);
  });
  it.each(['normal', 'over', 'full'] as const)('the record of zforge counts for nothing on %s', (road) => {
    recordCheckpoint(folder, byZforge);
    recordCheckpoint(folder, rec({ source: 'zforge' }));
    expect(missingCheckpoints(folder, ['pre-design', 'pre-deploy'], true, road)).toEqual(['pre-design', 'pre-deploy']);
    expect(unaskedCheckpoints(folder, ['pre-design', 'pre-deploy'], road)).toEqual(['pre-design', 'pre-deploy']);
  });
  it('the record of zforge is for pre-deploy only', () => {
    recordCheckpoint(folder, rec({ source: 'zforge' }));
    expect(missingCheckpoints(folder, ['pre-design'], false, 'short')).toEqual(['pre-design']);
  });
  it('recordSmallDeploy replaces an older pre-deploy record and keeps a STOP', () => {
    recordCheckpoint(folder, rec({ id: 'pre-deploy', source: 'reviewer-subagent' }));
    recordCheckpoint(folder, rec({ id: 'pre-deploy', source: 'reviewer-subagent', verdict: 'stop' }));
    recordSmallDeploy(folder, 'a'.repeat(64), new Date('2026-01-01T00:00:00Z'));
    recordSmallDeploy(folder, 'b'.repeat(64), new Date('2026-01-02T00:00:00Z'));
    const list = loadCheckpoints(folder);
    expect(list.map((r) => [r.source, r.verdict])).toEqual([['reviewer-subagent', 'stop'], ['zforge', undefined]]);
    expect(list[1]).toMatchObject({ id: 'pre-deploy', at: '2026-01-02T00:00:00.000Z' });
    expect(list[1]!.reason).toMatch(/tests and the independent AI review .*green/);
    expect(list[1]!.reason).toContain('b'.repeat(64));
    expect(missingCheckpoints(folder, ['pre-deploy'], true, 'short')).toEqual(['pre-deploy']);
  });
  it.each(['short', 'full', 'over'] as const)('%s: a STOP at post-plan holds back finished code until the code changes', (road) => {
    const need = requiredCheckpointsBefore('done', 'medium', road);
    const held = (): string[] => blockingStops(folder, need, undefined, true, road).map((r) => r.id);
    recordCheckpoint(folder, rec({ id: 'post-plan', source: 'reviewer-subagent', verdict: 'stop' }));
    // Before zforge has said what it is about, and after.
    expect(held()).toEqual(['post-plan']);
    const list = loadCheckpoints(folder);
    refreshStops(folder, list, 'a'.repeat(64), road);
    saveCheckpoints(folder, list);
    // A plan written later does not end it: on these roads no one approves a plan.
    writeFileSync(join(folder.root, 'plan.md'), 'new');
    expect(held()).toEqual(['post-plan']);
    // While the change is over, post-plan is a checkpoint it needs, so the STOP holds everywhere anyway.
    if (road !== 'over') expect(blockingStops(folder, need, undefined, false, road)).toEqual([]);
    refreshStops(folder, list, 'b'.repeat(64), road);
    saveCheckpoints(folder, list);
    expect(held()).toEqual([]);
  });
  it('normal: a STOP at post-plan is about the plan, as before', () => {
    recordCheckpoint(folder, rec({ id: 'post-plan', source: 'reviewer-subagent', verdict: 'stop' }));
    const list = loadCheckpoints(folder);
    refreshStops(folder, list, 'a'.repeat(64));
    expect(list[0]!.subject).toBe('plan:none');
    expect(blockingStops(folder, requiredCheckpointsBefore('done', 'low'), list)).toEqual([]);
  });
  it('full leaves post-plan out', () => {
    expect(requiredCheckpointsBefore('build', 'medium', 'full')).toEqual(['pre-design']);
    expect(requiredCheckpointsBefore('deploy', 'medium', 'full')).toEqual(['pre-design', 'pre-done', 'pre-deploy']);
  });
  it('over and normal are as before', () => {
    for (const s of stages) {
      expect(requiredCheckpointsBefore(s, 'medium', 'over')).toEqual(requiredCheckpointsBefore(s, 'medium'));
      expect(requiredCheckpointsBefore(s, 'medium', 'normal')).toEqual(requiredCheckpointsBefore(s, 'medium'));
    }
  });
  it('a STOP about the code holds back finished code on short, and nothing before it', () => {
    recordCheckpoint(folder, rec({ id: 'stuck', source: 'reviewer-subagent', verdict: 'stop' }));
    const need = requiredCheckpointsBefore('done', 'medium', 'short');
    expect(blockingStops(folder, need, undefined, true).map((r) => r.id)).toEqual(['stuck']);
    expect(blockingStops(folder, need, undefined, false)).toEqual([]);
    expect(missingCheckpoints(folder, need, true)).toEqual(['pre-design', 'stuck']);
  });
});
