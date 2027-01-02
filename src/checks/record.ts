/**
 * The record of a change's lint and type checks (`checks.json`) and what the stage machine reads from it. It is bound to
 * the CODE SIG of the code the checks ran on.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { sliceSafe } from '../github/safe-text.js';
import { SCAN_REASON_MAX } from '../scan/record.js';
import { CHECKS_WHY_MAX, countKeys, without, type Base, type Kind, type Result } from './compare.js';
import { problemKey, type Problem } from './lint-output.js';
import type { Switched } from './switched-off.js';

export const CHECKS_FIX_ROUNDS = 2;
export const CHECKS_RESTARTS = 4;
export const CHECKS_RECORD_MAX = 1024 * 1024;

const PROBLEMS_MAX = 100;
/** Bytes of the listed problems of each check, which leaves room for the keys and what a person allowed. */
const PROBLEMS_BYTES = 150 * 1024;
/** Distinct keys of one list. */
const KEYS_MAX = 5000;
const RULES_MAX = 200;
const CAP = { file: 500, message: 500, rule: 200, command: 10_000, by: 100 } as const;
/** The end of a failed command's output, kept for the builder. */
export const CHECKS_OUTPUT_MAX = 4000;

export interface CheckPart extends Result {
  command: string;
  exit: number | null;
  /** Of the list of new problems, or of the missing result: what `/zforge allow` names. */
  id?: string;
  /** New problems that are not listed. */
  more?: number;
  /** The keys of the whole list, kept when `more` is set, so that an allow can cover all of it. */
  keys?: Record<string, number>;
  repaired: number;
  allowed?: { by: string; at: string; reason: string; comment: number; id: string; keys: Record<string, number> };
}

export interface ChecksRecord {
  version: 1;
  codeSig: string;
  tip: string;
  base: string;
  fixRounds: number;
  /** The commit the running fix round started on. */
  fixFrom?: string;
  /** New runs for lack of time, for the same code. */
  restarts: number;
  /** The newest `/zforge allow` comment that was handled. */
  readTo: number;
  unfinished?: true;
  /** Beside `unfinished`: the checks are done and nothing is open, and no restart is left for what comes after them. */
  late?: true;
  parts: Partial<Record<Kind, CheckPart>>;
  bases: Partial<Record<Kind, { commit: string; command: string; result: Base }>>;
  switched: Switched;
}

export type ChecksFact = { state: 'clean' | 'fix' | 'person' | 'none' | 'unfinished' | 'unchecked'; rounds: number };
export type ChecksCommands = Partial<Record<Kind, string>>;

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const whole = z.number().int().nonnegative();
const kinds = <T extends z.ZodType>(of: T) => z.strictObject({ lint: of.optional(), types: of.optional() });
const id = z.string().regex(/^(lint|types)-[0-9a-f]{12}$/);
const keys = z.record(z.string().regex(/^[0-9a-f]{16}$/), whole.positive()).refine((k) => Object.keys(k).length <= KEYS_MAX);
const why = z.string().max(CHECKS_WHY_MAX);
const command = z.string().max(CAP.command);
const problem = z.strictObject({
  file: z.string().max(CAP.file),
  line: whole.nullable(),
  level: z.enum(['error', 'warning']),
  message: z.string().max(CAP.message),
  rule: z.string().max(CAP.rule).nullable(),
});
const part = z.strictObject({
  state: z.enum(['passed', 'compared', 'uncompared', 'none']),
  new: z.array(problem).max(PROBLEMS_MAX),
  old: whole.nullable(),
  why: why.optional(),
  fixable: z.literal(true).optional(),
  output: z.string().max(CHECKS_OUTPUT_MAX).optional(),
  command,
  exit: z.number().int().nullable(),
  id: id.optional(),
  more: whole.positive().optional(),
  keys: keys.optional(),
  repaired: whole,
  allowed: z.strictObject({ by: z.string().max(CAP.by), at: z.string().max(40), reason: z.string().min(1).max(SCAN_REASON_MAX), comment: whole, id, keys }).optional(),
});
const baseResult = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('passed'), exit: z.literal(0) }),
  z.strictObject({ state: z.literal('failed'), exit: z.number().int(), count: whole, keys }),
  z.strictObject({ state: z.literal('unreadable'), exit: z.number().int() }),
  z.strictObject({ state: z.literal('broken'), why }),
]);
const record = z.strictObject({
  version: z.literal(1),
  codeSig: z.string().max(200),
  tip: sha,
  base: sha,
  fixRounds: whole.max(99),
  fixFrom: sha.optional(),
  restarts: whole.max(99),
  readTo: whole,
  unfinished: z.literal(true).optional(),
  late: z.literal(true).optional(),
  parts: kinds(part),
  bases: kinds(z.strictObject({ commit: sha, command, result: baseResult })),
  switched: z.strictObject({
    comments: z.array(z.strictObject({ file: z.string().max(CAP.file), line: whole, text: z.string().max(CAP.message) })).max(50),
    more: whole,
    rules: z.array(z.string().max(CAP.file)).max(RULES_MAX),
  }),
});

const bytes = (s: string): number => new TextEncoder().encode(s).length;

/** Null for anything that is not a record of at most 1 MB. */
export function parseChecksRecord(text: string): ChecksRecord | null {
  if (bytes(text) > CHECKS_RECORD_MAX) return null;
  try {
    const parsed = record.safeParse(JSON.parse(text));
    return parsed.success ? (parsed.data as ChecksRecord) : null;
  } catch {
    return null;
  }
}

const json = (r: ChecksRecord): string => `${JSON.stringify(r, null, 2)}\n`;

/** A text that cannot be read back would lose the rounds, the restarts and the allows: it is never saved. */
function readable(text: string): string {
  if (parseChecksRecord(text) === null) throw new Error('the record of the checks would not be readable');
  return text;
}

/**
 * The record as it is saved, always one that `parseChecksRecord` reads; it throws else. A base with very many problems
 * is not stored, so
 * it is run again; so are all bases when the record would be too long, and then the keys of long lists go too.
 */
export function checksText(r: ChecksRecord): string {
  const bases = Object.fromEntries(
    Object.entries(r.bases)
      .filter(([, b]) => b.result.state !== 'failed' || Object.keys(b.result.keys).length <= KEYS_MAX)
      .map(([kind, b]) => [kind, b.result.state === 'broken' ? { ...b, result: { ...b.result, why: sliceSafe(b.result.why, CHECKS_WHY_MAX) } } : b]),
  );
  const switched: Switched = {
    comments: r.switched.comments.map((c) => ({ ...c, file: sliceSafe(c.file, CAP.file) })),
    more: r.switched.more,
    rules: r.switched.rules.slice(0, RULES_MAX).map((f) => sliceSafe(f, CAP.file)),
  };
  const full = { ...r, bases, switched };
  let text = json(full);
  if (bytes(text) <= CHECKS_RECORD_MAX) return readable(text);
  text = json({ ...full, bases: {} });
  if (bytes(text) <= CHECKS_RECORD_MAX) return readable(text);
  const parts = Object.fromEntries(Object.entries(r.parts).map(([kind, { keys: _, ...p }]) => [kind, p]));
  return readable(json({ ...full, bases: {}, parts }));
}

const keyCounts = (list: readonly Problem[]): Record<string, number> => countKeys(list.map((p) => problemKey(p)));

/** The keys of the whole list of new problems, as far as the record has them: what an allow of this list keeps. */
export const listKeys = (p: CheckPart): Record<string, number> => p.keys ?? keyCounts(p.new);

/** The person allowed exactly this list, or this missing result. */
const allowedById = (p: CheckPart): boolean => p.allowed !== undefined && p.allowed.id === p.id;

/**
 * What is open: the new problems less the allowed ones (counted), or the missing result when it is not allowed. An allow
 * holds by the file's name: an allowed problem in a file that is renamed later opens again.
 */
export function openProblems(p: CheckPart): Problem[] {
  if (allowedById(p)) return [];
  if (p.state === 'none') return [{ file: '', line: null, level: 'error', message: p.why ?? 'the check gave no result', rule: null }];
  return without(p.new, p.allowed?.keys ?? {}, (q) => problemKey(q));
}

/** A list with unlisted problems is open unless an allow is known to cover all of it. */
export function isOpen(p: CheckPart): boolean {
  if (openProblems(p).length > 0) return true;
  if (p.more === undefined || allowedById(p)) return false;
  const allowed = p.allowed?.keys ?? {};
  return p.keys === undefined || Object.entries(p.keys).some(([k, n]) => n > (allowed[k] ?? 0));
}

/** How many problems are open, the unlisted ones too: exact while the record has the keys of the whole list. */
export function openCount(p: CheckPart): number {
  if (!isOpen(p)) return 0;
  if (p.keys === undefined) return openProblems(p).length + (p.more ?? 0);
  const allowed = p.allowed?.keys ?? {};
  return Object.entries(p.keys).reduce((sum, [k, n]) => sum + Math.max(0, n - (allowed[k] ?? 0)), 0);
}

/** Undefined: no command is set. */
export function checksFact(r: ChecksRecord | null, o: { commands: ChecksCommands; codeSig: string }): ChecksFact | undefined {
  const set = (['lint', 'types'] as const).filter((kind) => o.commands[kind] !== undefined);
  if (set.length === 0) return undefined;
  const rounds = r?.fixRounds ?? 0;
  if (r === null || r.codeSig !== o.codeSig) return { state: 'unchecked', rounds };
  if (r.unfinished) return { state: 'unfinished', rounds };
  const parts: CheckPart[] = [];
  for (const kind of set) {
    const p = r.parts[kind];
    if (p === undefined || p.command !== o.commands[kind]) return { state: 'unchecked', rounds };
    parts.push(p);
  }
  const open = parts.filter(isOpen);
  if (open.length === 0) return { state: 'clean', rounds };
  if (open.some((p) => p.state === 'none' && !p.fixable)) return { state: 'none', rounds };
  return { state: rounds < CHECKS_FIX_ROUNDS ? 'fix' : 'person', rounds };
}

const capped = (p: Problem): Problem => ({
  // A number too large to be exact is no line; the record could not be read back with it.
  file: sliceSafe(p.file, CAP.file), line: p.line !== null && Number.isSafeInteger(p.line) && p.line >= 0 ? p.line : null, level: p.level,
  message: sliceSafe(p.message, CAP.message), rule: p.rule === null ? null : sliceSafe(p.rule, CAP.rule),
});

/** The same for the same problems in any order, on any lines. `of`: what else tells two lists apart. */
const listId = (kind: Kind, of: unknown): string => `${kind}-${createHash('sha256').update(JSON.stringify([kind, of])).digest('hex').slice(0, 12)}`;

/** The first that fit, in their order. */
function fitting(list: Problem[]): Problem[] {
  let size = 0;
  const end = list.findIndex((p, i) => i >= PROBLEMS_MAX || (size += bytes(JSON.stringify(p, null, 2))) > PROBLEMS_BYTES);
  return end < 0 ? list : list.slice(0, end);
}

/** Open problems of the last result that this one no longer has. */
function gone(prev: CheckPart, now: Record<string, number>): number {
  const allowed = prev.allowed?.keys ?? {};
  if (allowedById(prev)) return 0;
  return Object.entries(listKeys(prev)).reduce((sum, [k, n]) => {
    const open = (count: number): number => Math.max(0, count - (allowed[k] ?? 0));
    return sum + Math.max(0, open(n) - open(now[k] ?? 0));
  }, 0);
}

/** Adds the new result of one check: repaired count, id, and an earlier allow that still covers it. */
export function mergePart(prev: CheckPart | undefined, kind: Kind, command: string, exit: number | null, r: Result, codeSig: string): CheckPart {
  const all = r.new.map(capped);
  const counts = keyCounts(all);
  const allowed = prev?.allowed;
  // The open ones first, so that what does not fit is what a person allowed, as far as that is possible.
  const open = without(all, allowed?.keys ?? {}, (p) => problemKey(p));
  const isListedOpen = new Set(open);
  const kept = fitting([...open, ...all.filter((p) => !isListedOpen.has(p))]);
  const more = all.length - kept.length;
  const distinct = Object.keys(counts).sort();
  const id =
    r.state === 'none' ? listId(kind, [codeSig, command])
    : distinct.length > 0 ? listId(kind, distinct.map((k) => [k, counts[k]]))
    : undefined;
  // Without a result nothing is known to be repaired.
  const looked = r.state === 'passed' || r.state === 'compared';
  return {
    ...r,
    ...(r.why === undefined ? {} : { why: sliceSafe(r.why, CHECKS_WHY_MAX) }),
    new: kept,
    command,
    exit,
    ...(id === undefined ? {} : { id }),
    ...(more === 0 ? {} : { more, ...(distinct.length <= KEYS_MAX ? { keys: counts } : {}) }),
    repaired: (prev?.repaired ?? 0) + (prev !== undefined && looked ? gone(prev, counts) : 0),
    ...(allowed === undefined ? {} : { allowed }),
  };
}
