/**
 * The road of a change: the short one for a small ticket, or the normal one
 * (docs/superpowers/specs/2026-12-27-small-tickets-design.md). Nothing here reads a file of the branch or a text of the
 * agent to decide. A read that fails is an error of the caller, never a road; what cannot be judged is never small.
 */
import picomatch from 'picomatch';
import type { Gate, Tier, ZforgeConfig } from '../config/schema.js';
import { RECORD_NAMES, RECORD_PATTERNS } from '../evidence/record-names.js';
import type { Approval } from '../gates/gates.js';
import { authorisedApprovals, isBotLogin, orderedEvents, type LabelEvent } from '../github/client.js';
import { isGateRecord } from '../github/identity.js';

export const SMALL_LABEL = 'zforge:small';
/** For the reviewer of a change accepted as built: without it the missing plan reads as a finding that nobody can repair. */
export const FULL_REVIEW_NOTE = ' Road: full. A person accepted this change as built: plan.md is missing on purpose, and that is no finding.';
/** The record that zforge accepted a change as built, after it saw that who added the label may approve. */
export const roadAcceptedMarker = (code: string): string => `<!-- zforge:road-accepted ${code} -->`;
/**
 * A comment that records an acceptance, of `code` when given. The marker counts on the first line only: further down, a
 * workflow of the repository that repeats a title with its job token would write one.
 */
export const isRoadAccepted = (body: string, code = '[0-9a-f]{64}'): boolean =>
  new RegExp(`^<!-- zforge:road-accepted ${code} -->\\r?(?:\\n|$)`).test(body);
export const ROADS = ['normal', 'short', 'over', 'full'] as const;
export type Road = (typeof ROADS)[number];
export type RoadWhy =
  | 'disabled' | 'ai-review-off' | 'high-risk' | 'no-spec-gate' | 'no-label' | 'not-allowed' | 'late' | 'plan-exists' | 'size'
  | 'never-path' | 'unreadable';

export interface RoadFacts {
  road: Road;
  why?: RoadWhy;
  /** Who added the label that counts. */
  by?: string;
  /** The label is on, though the change is not on the short road. */
  asked?: boolean;
  lines?: number;
  files?: number;
  maxLines: number;
  maxFiles: number;
  /** The file that alone makes the change not small. */
  path?: string;
  /** road 'short': a verify agent ran and left its review.md. */
  checked?: boolean;
  /** road 'over': an approval of the plan later than the record of this stop. */
  accepted?: boolean;
}

/** Why a change stopped, in words for the status page and Jira. */
export const ROAD_REASONS: Record<RoadWhy, string> = {
  size: 'it is larger than a small change',
  'never-path': 'it touches a file that a small change may not touch',
  unreadable: 'zforge cannot measure it',
  'no-label': `the label ${SMALL_LABEL} was taken off`,
  'ai-review-off': 'the AI review is switched off',
  'high-risk': 'it is high risk now',
  disabled: 'the short road is switched off',
  'not-allowed': `a person who may approve did not add the label ${SMALL_LABEL}`,
  late: `the label ${SMALL_LABEL} was added after the spec was approved`,
  'no-spec-gate': 'the settings ask for no approval of the spec',
  'plan-exists': 'a plan was already written',
};
/** A smaller change would help against these, so `/zforge fix` is offered. */
export const bySize = (r: Pick<RoadFacts, 'why'>): boolean => r.why === 'size' || r.why === 'never-path' || r.why === 'unreadable';

export interface ChangeSize {
  lines: number;
  files: number;
  /** A file of `never`. */
  never?: string;
  /** A file that is too large by itself. */
  big?: string;
  /** Too many files to measure: the diff is whole and over the size limit. */
  huge?: true;
}

const RECORD_RE = new RegExp(`^(?:${RECORD_PATTERNS.join('|')})$`);
const isRecord = (name: string): boolean => RECORD_NAMES.includes(name) || RECORD_RE.test(name);

/**
 * The diff that measureChange reads: `git <these> <merge base> <tip>`. The attributes come from the empty tree and no
 * submodule is left out, so that .gitattributes and .gitmodules of the branch cannot make a change look smaller.
 */
export const ROAD_DIFF_ARGS: readonly string[] = [
  '--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'diff', '--raw', '--numstat', '-z', '--no-renames', '--no-ext-diff',
  '--no-textconv', '--ignore-submodules=none',
];

/** In place of a diff that is whole but over the size limit for reading it (no diff is a text without a NUL). */
export const DIFF_TOO_LARGE = 'too large';

const cutDiff = (): Error => new Error('the diff of the change cannot be read: missing, empty or cut off');

/**
 * The size of a change from the output of ROAD_DIFF_ARGS. Throws when that is not a whole diff (a failed read must not
 * pick a road); null when it is whole but cannot be judged (a name that is not UTF-8). `left` gets the files not counted.
 */
export function measureChange(diff: string | null, config: ZforgeConfig['smallTickets'], changeId: string, left?: string[]): ChangeSize | null {
  if (diff === DIFF_TOO_LARGE) return { lines: 0, files: 0, huge: true };
  // A change that was built always differs from its base, so an empty diff is a failed one.
  if (diff === null || !diff.endsWith('\0')) throw cutDiff();
  const tokens = diff.slice(0, -1).split('\0');
  const modes = new Map<string, string[]>();
  const counts = new Map<string, number | null>();
  for (let i = 0; i < tokens.length; i++) {
    const raw = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ [AMDT]$/.exec(tokens[i]!);
    if (raw !== null) {
      const path = tokens[++i];
      if (path === undefined || path === '') throw cutDiff();
      modes.set(path, [raw[1]!, raw[2]!]);
      continue;
    }
    const num = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(tokens[i]!);
    if (num === null) throw cutDiff();
    // '-': a binary file.
    counts.set(num[3]!, num[1] === '-' || num[2] === '-' ? null : Number(num[1]) + Number(num[2]));
  }
  if (modes.size !== counts.size || [...modes.keys()].some((p) => !counts.has(p))) throw cutDiff();
  if (diff.includes('\uFFFD')) return null;
  const own = `zforge-evidence/${changeId}/`;
  // Without regard to case: frameworks write `Migrations/` and `migrations/`, and a file system may not tell them apart.
  // A line break is a legal character of a name, and no pattern would match across it.
  const matches = (path: string, patterns: string[]): boolean =>
    patterns.length > 0 && picomatch.isMatch(path.replace(/[\n\r\u2028\u2029]/g, '_'), patterns, { dot: true, nocase: true });
  const out: ChangeSize = { lines: 0, files: 0 };
  for (const [path, both] of modes) {
    // Only what the CODE SIG leaves out: a regular, not executable record directly in this change's folder.
    if (path.startsWith(own) && isRecord(path.slice(own.length)) && both.every((m) => m === '100644' || m === '000000')) continue;
    const count = counts.get(path)!;
    const odd = path.startsWith('zforge-evidence/') || count === null || both.some((m) => m === '120000' || m === '160000');
    const never = matches(path, config.never);
    if (never) out.never ??= path;
    if (odd) out.big ??= path;
    // A deleted file always counts, so that deleted tests or documents are not left out of the size (an emptied one
    // still is). A moved test counts with its old path too (no renames in the diff); that is accepted.
    const deleted = both[1] === '000000';
    if (!deleted && !never && !odd && matches(path, config.notCounted)) {
      left?.push(path);
      continue;
    }
    out.files += 1;
    out.lines += count ?? 0;
  }
  return out;
}

export interface SmallLabel {
  /** The label is on, on the pull request or on the ticket, whoever added it. */
  on: boolean;
  /** The adds that are on and were made by a person who may approve. */
  adds: { by: string; at?: string }[];
}

/**
 * authorisedApprovals for the road: `permission` throws when it cannot look a login up, and that error comes out instead
 * of counting as "no access". A road picked without it would be a guess.
 */
export async function authorisedOrThrow(
  approvals: Approval[],
  permission: (login: string) => Promise<string | null>,
  approvers: readonly string[] | undefined,
): Promise<Approval[]> {
  const failed: unknown[] = [];
  const out = await authorisedApprovals(approvals, (login) => permission(login).catch((e: unknown) => { failed.push(e); throw e; }), [], approvers);
  if (failed.length > 0) throw failed[0];
  return out;
}

/**
 * The label on each of `places` (the events of the pull request, and of the ticket): it is on where its last event is an
 * add, and counts where a person added it who may approve a spec (the same check as for the approval labels).
 */
export async function smallLabel(
  places: readonly LabelEvent[][],
  permission: (login: string) => Promise<string | null>,
  approvers: readonly string[] | undefined,
): Promise<SmallLabel> {
  const out: SmallLabel = { on: false, adds: [] };
  for (const events of places) {
    const last = orderedEvents(events).filter((e) => e.label === SMALL_LABEL).pop();
    if (last?.action !== 'labeled') continue;
    out.on = true;
    const at = last.createdAt === undefined ? {} : { at: last.createdAt };
    const allowed = await authorisedOrThrow([{ gate: 'spec', actor: last.actor, ...at }], permission, approvers);
    if (allowed.length > 0) out.adds.push({ by: last.actor, ...at });
  }
  return out;
}

/**
 * Whether a `Zforge-Road: full` of the branch is one that zforge wrote. The line alone is not believed: a commit of an
 * agent can carry it and outlive a run that was killed. It needs a change built short, a stop before it, a plan approval
 * that a person gave on GitHub after that stop (it need not be on now), and zforge's own comment of the acceptance. The
 * comment also stands for "may approve": a person who leaves the repository later does not undo what they accepted.
 */
export function acceptedAsBuilt(o: {
  lines: readonly ('short' | 'full')[];
  /** The time of the stop record that the line followed. */
  stopAt: string | undefined;
  /** The label events of the pull request. */
  events: readonly LabelEvent[];
  comments: readonly { login: string; body: string }[];
}): boolean {
  const stop = Date.parse(o.stopAt ?? '');
  return o.lines.includes('full') && o.lines.includes('short')
    && o.events.some((e) => e.label === 'zforge:plan-approved' && e.action === 'labeled' && e.actor !== '' && !isBotLogin(e.actor) && Date.parse(e.createdAt ?? '') > stop)
    && o.comments.some((c) => isGateRecord(c) && isRoadAccepted(c.body));
}

export function decideRoad(o: {
  config: ZforgeConfig['smallTickets'];
  aiReview: boolean;
  tier: Tier;
  gates: Gate[];
  /** The `Zforge-Road:` lines of the change's own trusted commits. */
  lines: readonly ('short' | 'full')[];
  label: SmallLabel;
  /** The spec approval that counts now; absent: none does yet. */
  approval?: { at?: string | undefined } | undefined;
  /** A plan was ever written for this change. */
  planDrafted: boolean;
  /** The measured change (measureChange); only looked at once the change was built on the short road. */
  change: ChangeSize | null;
  /** The times of the plan approvals that count now. */
  planApprovedAt: readonly (string | undefined)[];
  /** The time of the record of the stop for the present code. */
  stopAt?: string | undefined;
}): RoadFacts {
  const max = { maxLines: o.config.maxLines, maxFiles: o.config.maxFiles };
  if (o.lines.includes('full')) return { road: 'full', ...max };
  const built = o.lines.includes('short');
  const approval = o.approval;
  // Older than the approval, so that the approver knew which steps are dropped. Without an approval that counts the
  // stage waits for one anyway.
  const counting = approval === undefined
    ? o.label.adds[0]
    : o.label.adds.find((a) => Date.parse(a.at ?? '') < Date.parse(approval.at ?? ''));
  const closed: RoadWhy | undefined = !o.config.enabled ? 'disabled'
    : !o.aiReview ? 'ai-review-off'
      : o.tier === 'high' ? 'high-risk'
        : !o.gates.includes('spec') ? 'no-spec-gate'
          : !o.label.on ? 'no-label'
            : o.label.adds.length === 0 ? 'not-allowed'
              : counting === undefined ? 'late' : undefined;
  const who = counting === undefined ? {} : { by: counting.by };
  const asked = o.label.on ? { asked: true } : {};
  if (!built) {
    if (closed === undefined && !o.planDrafted) return { road: 'short', ...who, ...max };
    return { road: 'normal', why: closed ?? 'plan-exists', ...who, ...asked, ...max };
  }
  const size = o.change;
  const measured = size === null || size.huge ? {} : { lines: size.lines, files: size.files };
  const why: RoadWhy | undefined = closed ?? (size === null ? 'unreadable'
    : size.never !== undefined ? 'never-path'
      : size.huge || size.big !== undefined || size.lines > o.config.maxLines || size.files > o.config.maxFiles ? 'size' : undefined);
  if (why === undefined) return { road: 'short', ...who, ...measured, ...max };
  const path = why === 'never-path' ? size!.never : why === 'size' ? size!.big : undefined;
  const stop = Date.parse(o.stopAt ?? '');
  return {
    road: 'over', why, ...who, ...(closed === undefined ? {} : asked), ...measured, ...(path === undefined ? {} : { path }), ...max,
    // An approval given before the stop was not given for this code.
    accepted: o.planApprovedAt.some((at) => Date.parse(at ?? '') > stop),
  };
}

/** For the STOPs: a STOP given while a change waits as too large is about its code, as on any road without a plan. */
export function stopRoadFromEnv(env: NodeJS.ProcessEnv = process.env): Road {
  return env['ZFORGE_ROAD'] === 'over' ? 'over' : roadFromEnv(env);
}

/** From the environment, for the trusted commands: anything but short or full is normal. */
export function roadFromEnv(env: NodeJS.ProcessEnv = process.env): 'normal' | 'short' | 'full' {
  const v = env['ZFORGE_ROAD'];
  return v === 'short' || v === 'full' ? v : 'normal';
}
