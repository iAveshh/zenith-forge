import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CRITERIA_UNVERIFIED_ID, type CriterionVerdict } from './criteria.js';
import type { LoadSaid } from './load.js';
import { LOAD_UNCHECKED_ID } from './load.js';
import { sliceSafe } from '../github/safe-text.js';
import { CAPS, clean, counts, DROPPED_ID, fingerprint, isGreen, oneLine, PR_DESCRIPTION, type Finding, type validateFindings } from './findings.js';
import { CHANGED_FILES_ID, START_IDS } from './zforge-findings.js';
import { TRUSTED_FINDING_IDS } from './prompt-facts.js';
import { modelId, type ZforgeConfig } from '../config/schema.js';
import type { ReviewLevel } from './level.js';
import type { SecondLookSummary } from './second-look.js';

export const REVIEW_RECORD = 'ai-review.json';
export const REPLIES_RECORD = 'ai-review-replies.json';
export const DECISIONS_RECORD = 'ai-review-decisions.json';
/** The ids (and body hashes) of what zforge posted for the AI review; written only by trusted CI steps. */
export const POSTED_RECORD = 'ai-review-posted.json';

export type Depth = 'balanced' | 'thorough';

export interface ReviewRound {
  round: number;
  codeSig: string;
  at: string;
  /** Fingerprints of the open high, medium and low findings (decisions never count toward the pause). */
  open: string[];
  /** Fingerprints of the open high and medium findings. */
  serious: string[];
  counts: ReturnType<typeof counts>;
}

export interface ReviewRecord {
  round: number;
  codeSig: string;
  at: string;
  depth: Depth;
  /** The review level, written only when aiReview.level or aiReview.levels is set. */
  level?: ReviewLevel | undefined;
  /** The reviewer's model, written only with a level setting. */
  model?: string | undefined;
  restarts: number;
  findings: Finding[];
  bodyOnly: Finding[];
  e2e: { passed: number; failed: number };
  green: boolean;
  history: ReviewRound[];
  /** Set by `review fix-noop`: an ai-fix run on this code changed no code and wrote no replies (`lost`: its commits never reached the branch). A new round drops it. */
  fixNoop?: { codeSig: string; at: string; lost?: boolean | undefined } | undefined;
  /** How many entries of the reviewer's file this round could not be read (computed by trusted code). */
  dropped?: number;
  /** The checked verdict per acceptance criterion of this round (computed by trusted code). */
  criteria?: CriterionVerdict[];
  /** What the reviewer said it did about load; absent when it did not show it (then load-unchecked says why). */
  load?: LoadSaid;
  /** The highest id of a `/dismiss` comment already handled (set by trusted code). */
  dismissReadTo?: number;
  /** The highest issue-comment and review-comment id already answered with a `/decide` note (set by trusted code). */
  decideReadTo?: { issue?: number; review?: number };
  /** sha256 of the pr.md this round reviewed (set by trusted code; absent when there was none). */
  prSha?: string | undefined;
  /** What the second look did in this round; written only when aiReview.secondLook is on. */
  secondLook?: SecondLookSummary | undefined;
  /** sha256 over the other inputs of this round: spec.md, plan.md and the reviewer's configuration (inputsSha). */
  inputsSha?: string | undefined;
  /** The answers to questions that were recorded when this round was made (finding id -> the answer's time). */
  answersSeen?: Record<string, string> | undefined;
  /** An answer round: only the answers were checked; the verdicts are carried from round `from`. */
  answerRound?: { answers: { id: string; verdict: 'settled' | 'change'; reason: string }[]; from: number } | undefined;
  /** An answer round on this code gave no usable result: the next round is a full one. A new round drops it. */
  answersFailed?: { codeSig: string; at: string } | undefined;
}

export type Replies = Record<string, { text: string; at: string }>;
/** A decision answer, bound to the fingerprint of the decision it answered: it counts only while the id still means that. */
export type Decisions = Record<string, { login: string; at: string; text: string; fingerprint: string }>;

const findingSchema = z.object({
  id: z.string(),
  severity: z.enum(['high', 'medium', 'low', 'decision']),
  file: z.string(),
  line: z.number().int().positive().optional(),
  criterion: z.number().int().positive().optional(),
  dependsOn: z.string().optional(),
  title: z.string(),
  body: z.string(),
  suggestion: z.string().optional(),
  suggestionAsText: z.literal(true).optional(),
  status: z.enum(['open', 'fixed', 'accepted']),
  evidence: z.string().optional(),
  outside: z.literal(true).optional(),
  raisedRound: z.number().int().positive().optional(),
  closedRound: z.number().int().positive().optional(),
  closedBy: z.enum(['fix', 'reply', 'left-change', 'trusted', 'dismissed', 'not-confirmed']).optional(),
  closedAt: z.string().optional(),
  secondLook: z.object({ verdict: z.enum(['confirmed', 'rejected']), reason: z.string().optional() }).optional(),
  dismissed: z.object({
    login: z.string(), at: z.string(), reason: z.string(), comment: z.number().int().positive(), url: z.string().optional(),
  }).optional(),
});
const countsSchema = z.object({ high: z.number(), medium: z.number(), low: z.number(), decision: z.number() });
const recordSchema = z.object({
  round: z.number().int().positive(),
  codeSig: z.string(),
  at: z.string(),
  depth: z.enum(['balanced', 'thorough']),
  level: z.enum(['low', 'balanced', 'max']).optional(),
  model: modelId.optional(),
  restarts: z.number().int().nonnegative(),
  findings: z.array(findingSchema),
  bodyOnly: z.array(findingSchema),
  e2e: z.object({ passed: z.number().int().nonnegative(), failed: z.number().int().nonnegative() }),
  green: z.boolean(),
  history: z.array(z.object({
    round: z.number().int().positive(),
    codeSig: z.string(),
    at: z.string(),
    open: z.array(z.string()),
    serious: z.array(z.string()),
    counts: countsSchema,
  })),
  fixNoop: z.object({ codeSig: z.string(), at: z.string(), lost: z.boolean().optional() }).optional(),
  dropped: z.number().int().nonnegative().optional(),
  criteria: z.array(z.object({
    criterion: z.number().int().positive(), verdict: z.enum(['met', 'not-met', 'unverified']), evidence: z.string(),
    by: z.enum(['live', 'test', 'code']).optional(), proofFailed: z.literal(true).optional(),
    answered: z.array(z.number().int()).optional(), why: z.string().optional(),
  })).optional(),
  prSha: z.string().optional(),
  load: z.object({ needed: z.boolean(), why: z.string().optional(), by: z.enum(['burst', 'code']).optional(), evidence: z.string().optional() }).optional(),
  dismissReadTo: z.number().int().positive().optional(),
  decideReadTo: z.object({ issue: z.number().int().positive().optional(), review: z.number().int().positive().optional() }).optional(),
  secondLook: z.object({
    state: z.enum(['done', 'failed', 'skipped']),
    checked: z.number().int().nonnegative(), confirmed: z.number().int().nonnegative(), rejected: z.number().int().nonnegative(),
    model: modelId.optional(),
  }).optional(),
  inputsSha: z.string().optional(),
  answersSeen: z.record(z.string(), z.string()).optional(),
  answerRound: z.object({
    answers: z.array(z.object({ id: z.string(), verdict: z.enum(['settled', 'change']), reason: z.string() })),
    from: z.number().int().positive(),
  }).optional(),
  answersFailed: z.object({ codeSig: z.string(), at: z.string() }).optional(),
});

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** The latest review record of the change in `folder` (its evidence root); null when absent or malformed. */
export function readReviewRecord(folder: string): ReviewRecord | null {
  return parseReviewRecord(readJson(join(folder, REVIEW_RECORD)));
}

/** A review record from its parsed JSON; null when it is not one. */
export function parseReviewRecord(raw: unknown): ReviewRecord | null {
  const p = recordSchema.safeParse(raw);
  return p.success ? (p.data as ReviewRecord) : null;
}

/**
 * An id-keyed record read into a null-prototype map: {} when the file is absent, null when it exists but is not an
 * object of valid entries (a corrupt record is never read as empty).
 */
function readIdMap<T>(path: string, entry: z.ZodType<T>): Record<string, T> | null {
  if (!existsSync(path)) return Object.create(null) as Record<string, T>;
  return parseIdMap(readJson(path), entry);
}

/** An id-keyed record from its parsed JSON, as a null-prototype map; null when it is not an object of valid entries. */
export function parseIdMap<T>(raw: unknown, entry: z.ZodType<T>): Record<string, T> | null {
  const out = Object.create(null) as Record<string, T>;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  for (const [id, v] of Object.entries(raw)) {
    const p = entry.safeParse(v);
    if (!p.success) return null;
    out[id] = p.data;
  }
  return out;
}

export const replyEntry = z.object({ text: z.string(), at: z.string() });
export const decisionEntry = z.object({ login: z.string(), at: z.string(), text: z.string(), fingerprint: z.string() });

/**
 * What zforge posted: review ids, review comment ids (file comments, replies), issue comment ids, and the sha256
 * of every posted body (line endings normalised). Only these count as zforge's posts: the CI builder holds the job
 * token and can post or edit as the same bot login.
 */
export interface PostedIds { reviews: number[]; comments: number[]; issueComments: number[]; bodies: string[] }

const postedId = z.number().int().positive();
const postedSchema = z.object({
  reviews: z.array(postedId), comments: z.array(postedId), issueComments: z.array(postedId), bodies: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
}).strict();

export const emptyPosted = (): PostedIds => ({ reviews: [], comments: [], issueComments: [], bodies: [] });

/** The posted record: empty when absent, null when it exists but is not one (never read as empty). */
export function readPosted(folder: string): PostedIds | null {
  const path = join(folder, POSTED_RECORD);
  if (!existsSync(path)) return emptyPosted();
  const p = postedSchema.safeParse(readJson(path));
  return p.success ? p.data : null;
}

/** The builder's replies; null when the record is corrupt. */
export function readReplies(folder: string): Replies | null {
  return readIdMap(join(folder, REPLIES_RECORD), replyEntry);
}

/** The decision answers; null when the record is corrupt. */
export function readDecisions(folder: string): Decisions | null {
  return readIdMap(join(folder, DECISIONS_RECORD), decisionEntry);
}

/** A decisions record from its parsed JSON; null when it is not one. */
export const parseDecisions = (raw: unknown): Decisions | null => parseIdMap(raw, decisionEntry);

/**
 * The ids of the decisions answered in `decisions`: an answer counts only when its fingerprint is the current one of
 * its id (`current`, the round's findings), so an id reused for a different decision is unanswered.
 */
export function answeredIds(decisions: Decisions, current: Finding[]): Set<string> {
  const out = new Set<string>();
  for (const f of current) {
    if (f.severity === 'decision' && Object.hasOwn(decisions, f.id) && decisions[f.id]!.fingerprint === fingerprint(f)) out.add(f.id);
  }
  return out;
}

/**
 * The findings that wait for a person's answer: not a decision, naming in `dependsOn` a decision of `current` that is
 * open and not answered. The builder cannot fix them yet, so they start no fix and count toward no pause.
 */
export function waitingFindings(current: Finding[], answered: ReadonlySet<string>): Set<Finding> {
  const asked = new Set(current.filter((f) => f.severity === 'decision' && f.status === 'open' && !answered.has(f.id)).map((f) => f.id));
  return new Set(current.filter((f) => f.severity !== 'decision' && f.dependsOn !== undefined && asked.has(f.dependsOn)));
}

/**
 * A low that is open and has a builder reply (a text that is not blank) is closed by the reply: `accepted`, closed in
 * this record's round by `reply`; green is computed again with no decision answered. Only a recorded low counts, and
 * never a zforge-computed finding. A reply counts only when it was written after the record (`reply.at` parses and is
 * later than `rec.at`): the builder answers the latest record, so an older reply is a leftover from an earlier round.
 * `now` (ISO time, from trusted code) is stamped as `closedAt` on each low closed. `rec` is not mutated; with nothing
 * to close the given object comes back.
 */
export function closeRepliedLows(rec: ReviewRecord, replies: Replies, now?: string): { rec: ReviewRecord; closed: string[] } {
  const closed: string[] = [];
  const close = (f: Finding): Finding => {
    if (f.severity !== 'low' || f.status !== 'open' || TRUSTED_FINDING_IDS.includes(f.id)) return f;
    if (!Object.hasOwn(replies, f.id) || replies[f.id]!.text.trim() === '') return f;
    const written = Date.parse(replies[f.id]!.at);
    if (Number.isNaN(written) || !(written > Date.parse(rec.at))) return f;
    closed.push(f.id);
    return { ...f, status: 'accepted', closedRound: rec.round, closedBy: 'reply', ...(now === undefined ? {} : { closedAt: now }) };
  };
  const findings = rec.findings.map(close);
  const bodyOnly = rec.bodyOnly.map(close);
  if (closed.length === 0) return { rec, closed };
  return { rec: { ...rec, findings, bodyOnly, green: isGreen([...findings, ...bodyOnly], new Set()) }, closed };
}

/**
 * zforge's findings that only another reviewer round clears: the reviewer's own omissions, and a round spoiled by
 * files that changed during the review run. The start findings are not here: the builder can fix a failed start.
 */
export const REVIEWER_OWED_IDS: readonly string[] = [DROPPED_ID, CRITERIA_UNVERIFIED_ID, CHANGED_FILES_ID, LOAD_UNCHECKED_ID];

/** sha256 of the pull request description (pr.md) in the evidence folder `root`; undefined when there is none. */
export function prSha(root: string): string | undefined {
  return fileSha(join(root, 'pr.md'));
}

/**
 * One sha256 over what a review reads besides the code and pr.md: spec.md, plan.md, and of zforge.yaml the `aiReview`
 * part and the reviewer's agent entry (names only, never a secret's value). The parts are a JSON list, so no two sets of
 * parts give the same text; an absent file is null. Undefined when a file is there but cannot be read.
 */
export function inputsSha(root: string, cfg: Pick<ZforgeConfig, 'aiReview' | 'agents'>): string | undefined {
  const files: (string | null)[] = [];
  for (const name of ['spec.md', 'plan.md']) {
    const path = join(root, name);
    const sha = fileSha(path);
    if (sha === undefined && existsSync(path)) return undefined;
    files.push(sha ?? null);
  }
  const config = sortedJson({ aiReview: cfg.aiReview, agent: cfg.agents?.[0] ?? null });
  return createHash('sha256').update(JSON.stringify([...files, config])).digest('hex');
}

/** JSON with the keys of every object sorted, so that the order in zforge.yaml does not count. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v !== null && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
}

function fileSha(path: string): string | undefined {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return undefined;
  }
}

/**
 * A finding about the description itself is open and pr.md is not the one the round reviewed (W29): no code changed,
 * yet there is something new to review. A finding moved there from a file outside the change is about code: not this.
 */
export function descriptionRepaired(root: string, rec: ReviewRecord): boolean {
  const now = prSha(root);
  return rec.prSha !== undefined && now !== undefined && now !== rec.prSha
    && blockingFindings(rec).some((f) => f.file === PR_DESCRIPTION && f.outside !== true && !TRUSTED_FINDING_IDS.includes(f.id));
}

/** The findings that block green, decisions aside, as in isGreen: a low that is open, a high or medium not fixed. */
export const blockingFindings = (rec: ReviewRecord): Finding[] =>
  [...rec.findings, ...rec.bodyOnly].filter((f) => f.severity !== 'decision' && (f.severity === 'low' ? f.status === 'open' : f.status !== 'fixed'));

/**
 * A start finding blocks green and nothing else does but reviewer-owed ones: at a pause the app could not be tried, so
 * once a person has removed the cause only another review round can close the finding.
 */
export function startBlocked(rec: ReviewRecord): boolean {
  const blocking = blockingFindings(rec);
  return blocking.some((f) => START_IDS.includes(f.id)) && blocking.every((f) => START_IDS.includes(f.id) || REVIEWER_OWED_IDS.includes(f.id));
}

/**
 * At least one finding blocks green and every blocking one, decisions aside, is in REVIEWER_OWED_IDS: only another
 * review round can clear it, not a builder run.
 */
export function reviewerOwed(rec: ReviewRecord): boolean {
  const blocking = blockingFindings(rec);
  return blocking.length > 0 && blocking.every((f) => REVIEWER_OWED_IDS.includes(f.id));
}

/**
 * A previous finding the new round left out, checked against the current change: a line outside the file's current hunks
 * moves it to the review body without its line. A file that is no longer among the changed files closes a low or a
 * decision only. A file this change added and then renamed leaves that list too, and the list cannot tell that from a
 * removed one, so an open high or medium stays open on the PR description until the reviewer says it is fixed.
 */
function recheck(f: Finding, current: { changedFiles: ReadonlySet<string>; hunks: Record<string, [number, number][]> }): { f: Finding; inline: boolean } {
  const { line, ...rest } = f;
  let out: Finding = { ...rest };
  if (f.file !== PR_DESCRIPTION && !current.changedFiles.has(f.file)) {
    if ((f.severity === 'high' || f.severity === 'medium') && f.status === 'open') {
      const header = `On ${clean(oneLine(f.file), 300, [])} (no longer among the changed files; the reviewer has not said it is fixed):\n\n`;
      // `outside`: the reviewer's "fixed" still counts only once the code changed, as for a finding about a file.
      out = { ...rest, file: PR_DESCRIPTION, outside: true, body: sliceSafe(header + f.body, CAPS.body) };
    } else out = { ...rest, status: 'fixed' };
  }
  const hunks = Object.hasOwn(current.hunks, f.file) ? current.hunks[f.file] : undefined;
  if (line !== undefined && Array.isArray(hunks) && hunks.some(([a, b]) => line >= a && line <= b)) return { f: { ...out, line }, inline: true };
  return { f: out, inline: false };
}

/**
 * The findings of the next round: the validated ones, plus every previous finding whose id is missing from them,
 * carried with its status (silence never makes a round green) but re-checked against the current change.
 */
export function roundFindings(prev: ReviewRecord | null, validated: { findings: Finding[]; bodyOnly: Finding[] },
  current: { changedFiles: string[]; hunks: Record<string, [number, number][]> }): { findings: Finding[]; bodyOnly: Finding[] } {
  const seen = new Set([...validated.findings, ...validated.bodyOnly].map((f) => f.id));
  const findings = [...validated.findings];
  const bodyOnly = [...validated.bodyOnly];
  const cur = { changedFiles: new Set(current.changedFiles), hunks: current.hunks };
  for (const p of [...(prev?.findings ?? []), ...(prev?.bodyOnly ?? [])]) {
    if (seen.has(p.id)) continue;
    const { f, inline } = recheck(p, cur);
    (inline ? findings : bodyOnly).push(f);
  }
  return { findings, bodyOnly };
}

/**
 * The record of the next round. The round number counts up from the previous record and history keeps every round
 * (for the no-progress pause); green is computed here from the round's findings (see `roundFindings`) and the
 * answered decisions, never taken from the agent. Restarts carry over: they are counted by the self-restart step.
 */
export function nextRecord(prev: ReviewRecord | null, input: {
  codeSig: string; at: string; depth: Depth; level?: ReviewLevel | undefined; model?: string | undefined; validated: ReturnType<typeof validateFindings>;
  current: { changedFiles: string[]; hunks: Record<string, [number, number][]> };
  e2e: { passed: number; failed: number }; answered: ReadonlySet<string>;
  dropped?: number | undefined; criteria?: CriterionVerdict[] | undefined; load?: LoadSaid | undefined; secondLook?: SecondLookSummary | undefined; prSha?: string | undefined;
  inputsSha?: string | undefined; answersSeen?: Record<string, string> | undefined; answerRound?: ReviewRecord['answerRound'];
}): ReviewRecord {
  const round = (prev?.round ?? 0) + 1;
  const rf = roundFindings(prev, input.validated, input.current);
  const was = new Map([...(prev?.findings ?? []), ...(prev?.bodyOnly ?? [])].map((f) => [f.id, f]));
  const validatedIds = new Set([...input.validated.findings, ...input.validated.bodyOnly].map((f) => f.id));
  const stamp = (f: Finding): Finding => {
    const w = was.get(f.id);
    const { raisedRound: _r, closedRound: _c, closedBy: _b, ...rest } = f;
    const out: Finding = { ...rest };
    const raised = w === undefined ? round : w.raisedRound;
    if (raised !== undefined) out.raisedRound = raised;
    if (f.status === 'open') return out;
    if (w !== undefined && w.status !== 'open') {
      if (w.closedRound !== undefined) out.closedRound = w.closedRound;
      if (w.closedBy !== undefined) out.closedBy = w.closedBy;
      return out;
    }
    out.closedRound = round;
    if (w === undefined && f.secondLook?.verdict === 'rejected') {
      out.closedBy = 'not-confirmed';
      return out;
    }
    out.closedBy = TRUSTED_FINDING_IDS.includes(f.id) ? 'trusted' : f.status === 'accepted' ? 'reply' : !validatedIds.has(f.id) ? 'left-change' : 'fix';
    return out;
  };
  const stamped = [...rf.findings, ...rf.bodyOnly].map(stamp);
  // dependsOn stays only where it names an open, unanswered decision of this round.
  const waiting = waitingFindings(stamped, input.answered);
  for (const f of stamped) if (!waiting.has(f)) delete f.dependsOn;
  const findings = stamped.slice(0, rf.findings.length);
  const bodyOnly = stamped.slice(rf.findings.length);
  const all = stamped;
  const open = all.filter((f) => f.status === 'open' && f.severity !== 'decision' && !waiting.has(f));
  const entry: ReviewRound = {
    round,
    codeSig: input.codeSig,
    at: input.at,
    open: [...new Set(open.map(fingerprint))],
    serious: [...new Set(open.filter((f) => f.severity === 'high' || f.severity === 'medium').map(fingerprint))],
    counts: counts(all),
  };
  return {
    round,
    codeSig: input.codeSig,
    at: input.at,
    depth: input.depth,
    ...(input.level !== undefined ? { level: input.level } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    restarts: prev?.restarts ?? 0,
    findings,
    bodyOnly,
    e2e: { passed: input.e2e.passed, failed: input.e2e.failed },
    green: isGreen(all, input.answered),
    history: [...(prev?.history ?? []), entry],
    ...(input.dropped !== undefined && input.dropped > 0 ? { dropped: input.dropped } : {}),
    ...(input.criteria !== undefined ? { criteria: input.criteria } : {}),
    ...(input.load !== undefined ? { load: input.load } : {}),
    ...(prev?.dismissReadTo !== undefined ? { dismissReadTo: prev.dismissReadTo } : {}),
    ...(prev?.decideReadTo !== undefined ? { decideReadTo: prev.decideReadTo } : {}),
    ...(input.secondLook !== undefined ? { secondLook: input.secondLook } : {}),
    ...(input.prSha !== undefined ? { prSha: input.prSha } : {}),
    ...(input.inputsSha !== undefined ? { inputsSha: input.inputsSha } : {}),
    ...(input.answersSeen !== undefined && Object.keys(input.answersSeen).length > 0 ? { answersSeen: input.answersSeen } : {}),
    ...(input.answerRound !== undefined ? { answerRound: input.answerRound } : {}),
  };
}
