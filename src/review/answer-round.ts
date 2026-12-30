import type { ZforgeConfig } from '../config/schema.js';
import { criteriaCount } from '../evidence/document.js';
import { clean, oneLine } from './findings.js';
import type { ReviewLevel } from './level.js';
import { readSpecText } from './prompt-facts.js';
import { answeredIds, blockingFindings, inputsSha, prSha, readDecisions, readReplies, readReviewRecord, type Decisions, type Replies, type ReviewRecord } from './records.js';

/** Longest reason of an answer's verdict, after cleaning. */
export const ANSWER_REASON_CAP = 500;
/** A question id that can be named in the run prompt and on a command line (a leading "-" would read as a flag). */
export const ANSWER_ID_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,63}$/;

export interface AnswerRoundInput {
  rec: ReviewRecord | null;
  /** The CODE SIG of the tip. */
  code: string;
  decisions: Decisions;
  replies: Replies;
  prSha: string | undefined;
  /** The present inputsSha. */
  inputsSha: string | undefined;
  /** The number of acceptance criteria of the spec; undefined when it cannot be read. */
  criteria: number | undefined;
  /** The present review level. */
  level: ReviewLevel | undefined;
}

/**
 * Whether the next AI review is an answer round (the reviewer checks only the answers): the ids of the newly answered
 * questions, else null for a full round. Trusted code only, from trusted records: anything that does not fit is a full
 * round (design 2026-12-27, "Second step").
 */
export function answerRound(o: AnswerRoundInput): string[] | null {
  const rec = o.rec;
  if (rec === null || rec.green || rec.codeSig !== o.code) return null;
  const since = Date.parse(rec.at);
  const all = [...rec.findings, ...rec.bodyOnly];
  const answered = answeredIds(o.decisions, all);
  const fresh: string[] = [];
  for (const f of all) {
    if (f.severity !== 'decision' || f.status !== 'open' || !answered.has(f.id)) continue;
    const at = o.decisions[f.id]!.at;
    if (Date.parse(at) > since) {
      if (!ANSWER_ID_RE.test(f.id)) return null;
      fresh.push(f.id);
    } else if (rec.answersSeen === undefined || !Object.hasOwn(rec.answersSeen, f.id) || rec.answersSeen[f.id] !== at) {
      // An answer given while the last round ran: no round has seen it, so the whole change is reviewed.
      return null;
    }
  }
  if (fresh.length === 0) return null;
  if (blockingFindings(rec).length > 0) return null;
  if (Object.values(o.replies).some((r) => !(Date.parse(r.at) <= since))) return null;
  if (rec.prSha !== o.prSha) return null;
  if (rec.inputsSha === undefined || rec.inputsSha !== o.inputsSha) return null;
  const n = o.criteria;
  const criteria = rec.criteria ?? [];
  if (n === undefined || n < 1 || criteria.length !== n || criteria.some((c) => c.verdict !== 'met')) return null;
  if (new Set(criteria.map((c) => c.criterion).filter((c) => c >= 1 && c <= n)).size !== n) return null;
  if (rec.load === undefined || (rec.dropped ?? 0) !== 0) return null;
  if (o.level === undefined || o.level === 'max' || (rec.level !== undefined && rec.level !== o.level)) return null;
  if (rec.answersFailed?.codeSig === o.code) return null;
  return fresh;
}

/** `answerRound` of the change whose evidence is in `root`; null when a record cannot be read. */
export function answerRoundIn(root: string, code: string, level: ReviewLevel, cfg: ZforgeConfig): string[] | null {
  const decisions = readDecisions(root);
  const replies = readReplies(root);
  if (decisions === null || replies === null) return null;
  const spec = readSpecText(root);
  return answerRound({
    rec: readReviewRecord(root), code, decisions, replies, prSha: prSha(root), inputsSha: inputsSha(root, cfg),
    criteria: spec === undefined ? undefined : criteriaCount(spec), level,
  });
}

export interface AnswerVerdict { verdict: 'settled' | 'change'; reason: string }

/**
 * The reviewer's `answers` list: one entry for every id of `ids` and for no other, each with a verdict and a reason
 * that is not blank after cleaning; anything else is null.
 */
export function parseAnswers(raw: unknown, ids: string[], secrets: string[]): Map<string, AnswerVerdict> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const list = (raw as { answers?: unknown }).answers;
  if (!Array.isArray(list) || list.length !== ids.length) return null;
  const out = new Map<string, AnswerVerdict>();
  for (const item of list) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const { id, verdict, reason } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !ids.includes(id) || out.has(id)) return null;
    if (verdict !== 'settled' && verdict !== 'change') return null;
    const why = typeof reason === 'string' ? oneLine(clean(reason, ANSWER_REASON_CAP, secrets)) : '';
    if (why.trim() === '') return null;
    out.set(id, { verdict, reason: why });
  }
  return out;
}
