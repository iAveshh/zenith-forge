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
  /** 'zforge': written by trusted code only, for the deploy on the short road (recordSmallDeploy). */
  source: 'advisor' | 'reviewer-subagent' | 'zforge';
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
  // The short road has no plan and no own check of the builder: tests and the independent review stand in. The deploy
  // still asks for pre-deploy, which zforge writes there.
  if (road === 'short') return stage === 'deploy' ? [...out, 'pre-deploy'] : out;
  if (stage === 'plan') return out;
  // full: the change was accepted as built, without a plan.
  if (tier !== 'low' && road !== 'full') out.push('post-plan');
  if (stage === 'build') return out;
  out.push('pre-done');
  if (stage === 'done') return out;
  out.push('pre-deploy');
  return out;
}

/** The checkpoints an agent can be asked for: on the short road no agent runs for the deploy. */
export function agentCheckpointsBefore(stage: 'plan' | 'build' | 'done' | 'deploy', tier: Tier, road: Road = 'normal'): CheckpointId[] {
  const out = requiredCheckpointsBefore(stage, tier, road);
  return road === 'short' ? out.filter((id) => id !== 'pre-deploy') : out;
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

/**
 * An advisor error or a record zforge saw no answer for is never a satisfaction, a STOP only once a person overruled it.
 * The deploy on the short road counts only zforge's own record, and that record counts nowhere else.
 */
function satisfies(r: CheckpointRecord, road: Road): boolean {
  if (r.unconfirmed !== undefined) return false;
  const small = road === 'short' && r.id === 'pre-deploy';
  if (r.source === 'zforge') return small && r.verdict !== 'stop';
  if (small) return false;
  if (r.verdict === 'stop') return r.overruled !== undefined;
  return r.advisorError === undefined && (r.source === 'reviewer-subagent' || r.source === 'advisor');
}

/** The document a STOP at this checkpoint is about; the others are about the code. */
export const STOP_DOCS: Partial<Record<CheckpointId, 'spec' | 'plan'>> = { 'pre-design': 'spec', 'post-plan': 'plan' };

export function docSubject(folder: EvidenceFolder, doc: 'spec' | 'plan'): string {
  const path = join(folder.root, `${doc}.md`);
  return `${doc}:${existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'none'}`;
}

/** The document a STOP record is about; a STOP that was given for the code is about none. */
export function stopDoc(r: CheckpointRecord): 'spec' | 'plan' | undefined {
  return r.subject?.startsWith('code:') === true ? undefined : STOP_DOCS[r.id];
}

/** STOP records that still hold: not overruled, and given for the present spec, plan or code. */
export function stopsInForce(folder: EvidenceFolder, records: CheckpointRecord[] = loadCheckpoints(folder)): CheckpointRecord[] {
  return records.filter((r) => {
    if (r.verdict !== 'stop' || r.overruled !== undefined) return false;
    const doc = stopDoc(r);
    if (doc !== undefined) return r.subject === undefined || r.subject === docSubject(folder, doc);
    return r.ended !== true;
  });
}

/**
 * The STOPs that hold back a step that needs `required`: a STOP about the spec or plan where that checkpoint is needed,
 * and a STOP about the code wherever finished code is (`finished`; on the short road `pre-done` is never needed, so the
 * caller says it there). A road without a plan never needs `post-plan`, so a STOP there holds finished code as well.
 */
export function blockingStops(folder: EvidenceFolder, required: CheckpointId[], records?: CheckpointRecord[], finished = required.includes('pre-done'), road: Road = 'normal'): CheckpointRecord[] {
  return stopsInForce(folder, records).filter((r) => required.includes(r.id) || (finished && (stopDoc(r) === undefined || (r.id === 'post-plan' && road !== 'normal'))));
}

export function missingCheckpoints(folder: EvidenceFolder, required: CheckpointId[], finished?: boolean, road: Road = 'normal'): CheckpointId[] {
  const records = loadCheckpoints(folder);
  const done = new Set(records.filter((r) => satisfies(r, road)).map((r) => r.id));
  const missing = required.filter((id) => !done.has(id));
  return [...new Set([...missing, ...blockingStops(folder, required, records, finished, road).map((r) => r.id)])];
}

/** Required checkpoints with no answer at all: what the Stop hook asks the agent for. A STOP is an answer. */
export function unaskedCheckpoints(folder: EvidenceFolder, required: CheckpointId[], road: Road = 'normal'): CheckpointId[] {
  const records = loadCheckpoints(folder);
  const answered = new Set([...records.filter((r) => satisfies(r, road)), ...stopsInForce(folder, records)].map((r) => r.id));
  return required.filter((id) => !answered.has(id));
}

/**
 * Trusted (`checkpoint small-deploy`): the pre-deploy record of the short road, in place of an older one. A STOP stays.
 */
export function recordSmallDeploy(folder: EvidenceFolder, code: string, now: Date): void {
  const reason = `Short road: the tests and the independent AI review of code ${code} are green.`;
  // A record that already says this stays as it is: the deploy step must not change the verified tree.
  const own = loadCheckpoints(folder).filter((r) => r.id === 'pre-deploy' && r.verdict !== 'stop');
  if (own.length === 1 && own[0]!.source === 'zforge' && own[0]!.reason === reason) return;
  dropCheckpoint(folder, 'pre-deploy');
  recordCheckpoint(folder, { id: 'pre-deploy', source: 'zforge', summary: reason, reason, at: now.toISOString() });
}

export function fallbackNeeded(rec: CheckpointRecord): boolean {
  return rec.source === 'advisor' && rec.advisorError !== undefined;
}
