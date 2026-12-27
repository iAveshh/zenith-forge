import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Tier } from '../config/schema.js';
import { writeEvidence, type EvidenceFolder } from '../evidence/folder.js';
import { scrubSecrets } from '../evidence/scrub.js';
import type { Road } from '../road/road.js';

export const CHECKPOINT_IDS = ['pre-design', 'post-plan', 'stuck', 'pre-done', 'pre-deploy'] as const;
export type CheckpointId = (typeof CHECKPOINT_IDS)[number];

export const VERDICTS = ['approve', 'concerns', 'stop'] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface CheckpointRecord {
  id: CheckpointId;
  source: 'advisor' | 'reviewer-subagent';
  advisorError?: string;
  summary: string;
  at: string;
  verdict?: Verdict;
  // Written by trusted code only (`checkpoint confirm` and `checkpoint stops` drop them from a record the agent wrote).
  /** zforge saw no answer behind this record: it never satisfies. */
  unconfirmed?: string;
  /** What a STOP was given for: `code:<CODE SIG>`, `spec:<sha256>` or `plan:<sha256>`. */
  subject?: string;
  /** A code STOP whose code is not the present code. */
  ended?: boolean;
  /** A person's `/dismiss stop`. */
  overruled?: { login: string; at: string; reason: string; comment: number };
  /** The reviewer's own words, when zforge saw them. */
  reason?: string;
}

const FILE = 'checkpoints.json';

export function requiredCheckpointsBefore(
  stage: 'plan' | 'build' | 'done' | 'deploy',
  tier: Tier,
  road: Road = 'normal',
): CheckpointId[] {
  const out: CheckpointId[] = ['pre-design'];
  // The short road has no plan and no own check of the builder: tests and the independent review stand in.
  if (stage === 'plan' || road === 'short') return out;
  // full: the change was accepted as built, without a plan.
  if (tier !== 'low' && road !== 'full') out.push('post-plan');
  if (stage === 'build') return out;
  out.push('pre-done');
  if (stage === 'done') return out;
  out.push('pre-deploy');
  return out;
}

export function loadCheckpoints(folder: EvidenceFolder): CheckpointRecord[] {
  const path = join(folder.root, FILE);
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`Corrupt ${FILE} at ${path}: ${(e as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${FILE} at ${path} is not an array`);
  return parsed as CheckpointRecord[];
}

// Read-modify-write: assumes checkpoints are recorded sequentially (one CI job at a time).
export function recordCheckpoint(folder: EvidenceFolder, rec: CheckpointRecord): void {
  const records = loadCheckpoints(folder);
  records.push({ ...rec, summary: scrubSecrets(rec.summary) });
  saveCheckpoints(folder, records);
}

export function saveCheckpoints(folder: EvidenceFolder, records: CheckpointRecord[]): void {
  writeEvidence(folder, FILE, JSON.stringify(records, null, 2));
}

/** Removes every record of `id` (trusted: before a verify run, see `checkpoint drop`). True when there was one. */
export function dropCheckpoint(folder: EvidenceFolder, id: CheckpointId): boolean {
  const records = loadCheckpoints(folder);
  const kept = records.filter((r) => r?.id !== id || r.verdict === 'stop');
  if (kept.length === records.length) return false;
  writeEvidence(folder, FILE, JSON.stringify(kept, null, 2));
  return true;
}

/** An advisor error or a record zforge saw no answer for is never a satisfaction, a STOP only once a person overruled it. */
function satisfies(r: CheckpointRecord): boolean {
  if (r.unconfirmed !== undefined) return false;
  if (r.verdict === 'stop') return r.overruled !== undefined;
  return r.advisorError === undefined && (r.source === 'reviewer-subagent' || r.source === 'advisor');
}

/** The document a STOP at this checkpoint is about; the others are about the code. */
export const STOP_DOCS: Partial<Record<CheckpointId, 'spec' | 'plan'>> = { 'pre-design': 'spec', 'post-plan': 'plan' };

export function docSubject(folder: EvidenceFolder, doc: 'spec' | 'plan'): string {
  const path = join(folder.root, `${doc}.md`);
  return `${doc}:${existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'none'}`;
}

/** STOP records that still hold: not overruled, and given for the present spec, plan or code. */
export function stopsInForce(folder: EvidenceFolder, records: CheckpointRecord[] = loadCheckpoints(folder)): CheckpointRecord[] {
  return records.filter((r) => {
    if (r.verdict !== 'stop' || r.overruled !== undefined) return false;
    const doc = STOP_DOCS[r.id];
    if (doc !== undefined) return r.subject === undefined || r.subject === docSubject(folder, doc);
    return r.ended !== true;
  });
}

/**
 * The STOPs that hold back a step that needs `required`: a STOP about the spec or plan where that checkpoint is needed,
 * and a STOP about the code wherever finished code is (`finished`; on the short road `pre-done` is never needed, so the
 * caller says it there).
 */
export function blockingStops(folder: EvidenceFolder, required: CheckpointId[], records?: CheckpointRecord[], finished = required.includes('pre-done')): CheckpointRecord[] {
  return stopsInForce(folder, records).filter((r) => required.includes(r.id) || (STOP_DOCS[r.id] === undefined && finished));
}

export function missingCheckpoints(folder: EvidenceFolder, required: CheckpointId[], finished?: boolean): CheckpointId[] {
  const records = loadCheckpoints(folder);
  const done = new Set(records.filter(satisfies).map((r) => r.id));
  const missing = required.filter((id) => !done.has(id));
  return [...new Set([...missing, ...blockingStops(folder, required, records, finished).map((r) => r.id)])];
}

/** Required checkpoints with no answer at all: what the Stop hook asks the agent for. A STOP is an answer. */
export function unaskedCheckpoints(folder: EvidenceFolder, required: CheckpointId[]): CheckpointId[] {
  const records = loadCheckpoints(folder);
  const answered = new Set([...records.filter(satisfies), ...stopsInForce(folder, records)].map((r) => r.id));
  return required.filter((id) => !answered.has(id));
}

export function fallbackNeeded(rec: CheckpointRecord): boolean {
  return rec.source === 'advisor' && rec.advisorError !== undefined;
}
