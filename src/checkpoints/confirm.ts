/**
 * Trusted: what the records a run added are worth (`checkpoint confirm`), and the STOPs that hold (`checkpoint stops`).
 * checkpoints.json is agent-writable during a run, so the records from before the run are kept as they were, and a new
 * record carries only what an agent may say.
 */
// First: entered at findings.js, the cycle findings.js -> pr-body.js -> records.js fails at load.
import '../review/records.js';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { clean, oneLine } from '../review/findings.js';
import { stopText } from '../github/layout.js';
import type { EvidenceFolder } from '../evidence/folder.js';
import { matcher, seenIn, type Answer } from './answers.js';
import {
  agentCheckpointsBefore, CHECKPOINT_IDS, docSubject, loadCheckpoints, missingCheckpoints, requiredCheckpointsBefore, saveCheckpoints,
  stopDoc, stopsInForce, VERDICTS, type CheckpointId, type CheckpointRecord,
} from './checkpoints.js';
import type { Tier } from '../config/schema.js';
import type { Road } from '../road/road.js';

export const NO_ANSWER = 'zforge saw no answer';
export const STOP_REASON_CAP = 1500;
const CODE_RE = /^[0-9a-f]{64}$/;

/** The checkpoint a reviewer's STOP belongs to when the agent made no record for it. */
const STAGE_CHECKPOINT: Record<string, CheckpointId> = { 'draft-spec': 'pre-design', 'draft-plan': 'post-plan', verify: 'pre-done', deploy: 'pre-deploy' };

/** `[]`-safe: the records of a checkpoints.json text; null when it is not a list. */
function records(text: string): CheckpointRecord[] | null {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? (v as CheckpointRecord[]) : null;
  } catch {
    return null;
  }
}

/** A record the agent wrote: only the fields an agent may set, or null when it is no record. */
function fromAgent(r: unknown): CheckpointRecord | null {
  if (typeof r !== 'object' || r === null) return null;
  const o = r as Record<string, unknown>;
  if (!(CHECKPOINT_IDS as readonly unknown[]).includes(o['id'])) return null;
  if (o['source'] !== 'advisor' && o['source'] !== 'reviewer-subagent') return null;
  const verdict = typeof o['verdict'] === 'string' ? o['verdict'].toLowerCase() : o['verdict'];
  return {
    id: o['id'] as CheckpointId,
    source: o['source'],
    // Only the advisor can fail that way; on another record it would skip the confirmation.
    ...(o['source'] === 'advisor' && typeof o['advisorError'] === 'string' ? { advisorError: o['advisorError'] } : {}),
    summary: typeof o['summary'] === 'string' ? o['summary'] : '',
    at: typeof o['at'] === 'string' ? o['at'] : '',
    ...((VERDICTS as readonly unknown[]).includes(verdict) ? { verdict: verdict as CheckpointRecord['verdict'] } : {}),
  };
}

/**
 * Marks each code STOP by whether its code is the present one; a STOP that names none gets the present one. On a road
 * without a plan a STOP at post-plan is one about the code: no one approves a plan that would be written later.
 */
export function refreshStops(folder: EvidenceFolder, list: CheckpointRecord[], code: string, road: Road = 'normal'): void {
  for (const r of list) {
    if (r.verdict !== 'stop' || r.overruled !== undefined) continue;
    const doc = road !== 'normal' && r.id === 'post-plan' && r.subject === undefined ? undefined : stopDoc(r);
    if (doc !== undefined) r.subject ??= docSubject(folder, doc);
    else if (CODE_RE.test(code)) {
      r.subject ??= `code:${code}`;
      if (r.subject === `code:${code}`) delete r.ended;
      else r.ended = true;
    }
  }
}

export interface ConfirmInput {
  folder: EvidenceFolder;
  /** checkpoints.json as it was before the run; null when there was none. */
  before: string | null;
  /** The run's output. */
  output: string;
  /** False when the harness shows no tool calls (Copilot): its records cannot be confirmed and stay as they are. */
  confirmable: boolean;
  stage: string;
  tier: Tier;
  /** The road of the change (trusted); absent: normal. */
  road?: Road;
  /** CODE SIG of the code after the run. */
  code: string;
  now: Date;
  secrets: string[];
}

export interface Confirmed {
  /** `stop`: a STOP holds. `unconfirmed`: verify ended without a checkpoint it needs. */
  status: 'ok' | 'stop' | 'unconfirmed';
  /** The comment about records that do not count; '' for none. */
  note: string;
}

export function confirmRecords(o: ConfirmInput): Confirmed {
  const before = o.before === null ? [] : (records(o.before) ?? []);
  let after: CheckpointRecord[] = [];
  let unreadable = false;
  try {
    after = loadCheckpoints(o.folder);
  } catch {
    unreadable = true;
  }
  const left = new Map<string, number>();
  for (const r of before) left.set(JSON.stringify(r), (left.get(JSON.stringify(r)) ?? 0) + 1);
  const added = after.flatMap((r) => {
    const key = JSON.stringify(r);
    const n = left.get(key) ?? 0;
    if (n > 0) {
      left.set(key, n - 1);
      return [];
    }
    const own = fromAgent(r);
    return own === null ? [] : [own];
  });
  const seen = seenIn(o.output);
  const match = matcher(seen);
  const explained = new Set<Answer>();
  const stopAnswers = o.confirmable ? seen.answers.filter((a) => a.stop) : [];
  const sourceOf = (a: Answer): CheckpointRecord['source'] => (a.from === 'advisor' ? 'advisor' : 'reviewer-subagent');
  const words = (a: Answer): string => clean(a.text, STOP_REASON_CAP, o.secrets);
  const at = o.now.toISOString();
  const unconfirmed: CheckpointRecord[] = [];
  for (const r of added) {
    if (r.verdict === 'stop') {
      r.at = at;
      const answer = stopAnswers.find((a) => !explained.has(a) && sourceOf(a) === r.source);
      if (answer !== undefined) {
        explained.add(answer);
        r.reason = words(answer);
      }
    } else if (o.confirmable && r.advisorError === undefined && match(r).answer === undefined) {
      r.unconfirmed = NO_ANSWER;
      unconfirmed.push(r);
    }
  }
  // A reviewer or the advisor said STOP and the agent recorded none (or an approval): zforge records it.
  for (const a of stopAnswers) {
    if (explained.has(a)) continue;
    const source = sourceOf(a);
    const call = seen.calls.find((c) => c.pos > a.pos && c.source === source && (CHECKPOINT_IDS as readonly string[]).includes(c.id));
    const id = (call?.id as CheckpointId | undefined) ?? STAGE_CHECKPOINT[o.stage] ?? 'stuck';
    added.push({ id, source, verdict: 'stop', summary: `zforge recorded the ${a.from}'s STOP`, at, reason: words(a) });
  }
  const all = [...before, ...added];
  refreshStops(o.folder, all, o.code, o.road);
  if (unreadable) rmSync(join(o.folder.root, 'checkpoints.json'), { recursive: true, force: true });
  if (all.length > 0 || after.length > 0) saveCheckpoints(o.folder, all);
  if (stopsInForce(o.folder, all).length > 0) return { status: 'stop', note: '' };
  if (unconfirmed.length === 0) return { status: 'ok', note: '' };
  const missing = missingCheckpoints(o.folder, agentCheckpointsBefore('deploy', o.tier, o.road), true, o.road);
  const lost = [...new Map(unconfirmed.filter((r) => missing.includes(r.id) || r.id === 'stuck').map((r) => [r.id, r])).values()];
  if (lost.length === 0) return { status: 'ok', note: '' };
  // The short road asks for no checkpoint of verify: only a STOP (above) stops its run.
  const halt = o.stage === 'verify' && o.road !== 'short' && missingCheckpoints(o.folder, requiredCheckpointsBefore('done', o.tier, o.road), undefined, o.road).length > 0;
  const named = lost.map((r) => `\`${r.id}\` (${r.source === 'advisor' ? 'advisor' : 'reviewer'})`).join(', ');
  const why = `${NO_ANSWER} behind the record of checkpoint ${named}, so it does not count. The work of the step \`${o.stage}\` is kept.`;
  // A person acts only where this run ends for it: an unsaved verification, or a deploy that does not happen.
  const note = halt || o.stage === 'deploy'
    ? stopText({
      why: `the record of checkpoint ${named} does not count`,
      todo: halt ? 'comment `/zforge` to run verify again.' : 'comment `/zforge` to try the deploy again.',
      more: `${why} ${halt ? 'The verification is not recorded.' : 'Nothing is deployed.'} The new run asks for the record again.`,
    })
    : `${why}\n\nNothing is needed from you: ${o.stage === 'verify' ? 'the deploy job asks for it again.' : 'the next agent run asks for it again before it goes on.'}`;
  return { status: halt ? 'unconfirmed' : 'ok', note };
}

export const stopMarker = (stops: CheckpointRecord[]): string =>
  `<!-- zforge:stop ${createHash('sha256').update(stops.map((s) => `${s.id} ${s.at} ${s.subject ?? ''}`).join('\n')).digest('hex').slice(0, 16)} -->`;

/** The one comment about the STOPs that hold: the reviewer's (or advisor's) words (or the agent's note), and what a person can do. */
export function stopNote(stops: CheckpointRecord[], secrets: string[], defaultBranch: string): string {
  const said = stops.map((s) => {
    const text = clean(s.reason ?? s.summary, STOP_REASON_CAP, secrets);
    const whose = s.reason !== undefined ? `The ${s.source === 'advisor' ? 'advisor' : 'reviewer'}'s words (an agent wrote them, zforge did not check them)` : 'The agent\'s note (zforge did not check it)';
    return `Checkpoint \`${s.id}\`. ${whose}:\n\n${(text === '' ? '(none)' : text).split(/\r?\n/).map((l) => `> ${oneLine(l)}`).join('\n')}`;
  });
  const docs = new Set(stops.map(stopDoc));
  const change = docs.has('spec') ? '`/zforge revise <what to change>`' : docs.has('plan') ? '`/zforge revise <what to change>`' : '`/zforge fix <what to do>`';
  // A STOP about the code ends with any change of the code, a merge of the default branch included; one about the spec or
  // plan only when that document changes.
  const code = stops.some((s) => stopDoc(s) === undefined);
  return [
    stopMarker(stops),
    stopText({
      why: `${stops.every((s) => s.source === 'advisor') ? 'the advisor' : 'a reviewer'} said STOP`,
      todo: `change what it is about (${change}). Or overrule it: a person with write access comments \`/dismiss stop <reason>\` as a new comment, then \`/zforge\`.`,
      more: [
        ...(code ? [`If the cause is on \`${defaultBranch}\`, not in this change: once it is fixed there, comment \`/zforge update\`. That brings it in, and the next verify asks for the checkpoint again.`] : []),
        code ? `The STOP holds until the code changes (by a fix, a push or a merge of \`${defaultBranch}\`) or it is overruled.` : 'The STOP holds until what it is about changes or it is overruled.',
        'Nothing is deployed and the change is not announced as ready for review.',
      ].join('\n\n'),
    }),
    ...said,
  ].join('\n\n');
}
