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
  type CheckpointRecord,
} from '../src/checkpoints/checkpoints.js';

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
  it('short asks for pre-design only, at every stage', () => {
    for (const t of ['low', 'medium', 'high'] as const) for (const s of stages) expect(requiredCheckpointsBefore(s, t, 'short')).toEqual(['pre-design']);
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
