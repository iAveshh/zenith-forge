/**
 * The criteria a person accepted with the label stay accepted for code zforge made after the first `/zforge merge` that
 * followed the label. When unsure it does not hold: who pushed, and when, comes from GitHub's activity list only, and
 * what was accepted from the record at the commit the branch was on when the label was added.
 */
import { parseCommand } from '../github/command.js';
import { isGateRecord } from '../github/identity.js';
import { APPROVER_ROLES, isBotLogin, unedited, WORKFLOW_BOT, type BranchPush, type IssueComment, type LabelEvent } from '../github/client.js';
import type { RunGit } from '../git/branch-update.js';
import { LOGIN_RE } from '../github/ticket.js';
import { codeSig, type Git } from '../local/trusted-facts.js';
import { CRITERIA_UNVERIFIED_ID } from './criteria.js';
import { isGreen } from './findings.js';
import { parseReviewRecord, REVIEW_RECORD, type ReviewRecord } from './records.js';

/** The label a person adds to go on without the AI reviewer's green. */
export const AI_REVIEW_OVERRIDE = 'zforge:ai-review-override';

/** The activity list can lag behind the run's own push: read again for up to 20 seconds. */
const PAUSE_MS = 2000;
const PAUSES = 10;

const ms = (s: string | undefined): number => (s === undefined ? NaN : Date.parse(s));

/** The newest event of the override label. */
export function newestOverride(events: readonly LabelEvent[]): LabelEvent | undefined {
  return events
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.label === AI_REVIEW_OVERRIDE)
    .sort((a, b) => (ms(a.e.createdAt) || 0) - (ms(b.e.createdAt) || 0) || (a.e.id ?? 0) - (b.e.id ?? 0) || a.i - b.i)
    .pop()?.e;
}

const unchecked = (rec: ReviewRecord): number[] => [...new Set((rec.criteria ?? []).filter((c) => c.verdict === 'unverified').map((c) => c.criterion))].sort((a, b) => a - b);

/** Every criterion of `numbers` is one the reviewer of `rec` explicitly could not check, with its reason. */
const couldNot = (rec: ReviewRecord, numbers: number[]): boolean =>
  numbers.every((n) => {
    const of = (rec.criteria ?? []).filter((c) => c.criterion === n);
    return of.length > 0 && of.every((c) => c.verdict === 'unverified' && c.evidence.trim() !== '' && c.proofFailed !== true);
  });

/** The criteria that are all that keeps `rec` from green, each one the reviewer could not check; else null. */
export function onlyUnchecked(rec: ReviewRecord, answered: ReadonlySet<string>): number[] | null {
  const criteria = unchecked(rec);
  if (rec.green || criteria.length === 0 || !couldNot(rec, criteria) || (rec.criteria ?? []).some((c) => c.verdict === 'not-met')) return null;
  return isGreen([...rec.findings, ...rec.bodyOnly].filter((f) => f.id !== CRITERIA_UNVERIFIED_ID), answered) ? criteria : null;
}

/** What needs no call: the label is on, and `rec` is only unchecked criteria. `labelAt` is the time of the add. */
export function acceptable(rec: ReviewRecord, answered: ReadonlySet<string>, events: readonly LabelEvent[]): { criteria: number[]; login: string; labelAt: number } | null {
  const last = newestOverride(events);
  const labelAt = ms(last?.createdAt);
  // A record newer than the label: the label added after a record counts by itself, without this.
  if (last?.action !== 'labeled' || !(ms(rec.at) > labelAt)) return null;
  const criteria = onlyUnchecked(rec, answered);
  return criteria === null ? null : { criteria, login: last.actor, labelAt };
}

/**
 * The commands after the label: the time of the first unedited `/zforge merge`, or null when there is none or a later
 * `/zforge fix`, `revise`, `update renumber` or `merge off` ended the acceptance. Rejects when `isPerson` cannot tell.
 */
export async function mergeAsked(comments: readonly IssueComment[], labelAt: number, isPerson: (login: string) => Promise<boolean>): Promise<number | null> {
  const commands = comments
    .flatMap((c) => {
      const p = c.bot === true || isBotLogin(c.login) ? null : parseCommand(c.body);
      const kind = p?.renumber === true ? 'fix' : p?.kind;
      return kind === 'merge' || kind === 'merge-off' || kind === 'fix' || kind === 'revise' ? [{ c, kind, t: ms(c.at) }] : [];
    })
    .filter((x) => !(x.t < labelAt))
    .sort((a, b) => a.t - b.t || (a.c.id ?? 0) - (b.c.id ?? 0));
  /** The first merge comment, edited or not: a `merge off` after it counts. */
  let anchor: number | undefined;
  let asked: number | null = null;
  for (const { c, kind, t } of commands) {
    if (Number.isNaN(t)) return null;
    if (kind === 'merge') {
      if (t === labelAt || c.id === undefined || (asked !== null && anchor !== undefined) || !(await isPerson(c.login))) continue;
      anchor ??= c.id;
      if (asked === null && unedited(c)) asked = t;
    } else if ((kind !== 'merge-off' || anchor !== undefined) && (await isPerson(c.login))) return null;
  }
  if (asked === null) return null;
  // zforge's own answer to a `merge off` stands, also when that comment was edited or deleted.
  const answered = comments.some((c) => isGateRecord(c) && Number(/^<!-- zforge:line-off ([0-9]+) -->/.exec(c.body)?.[1] ?? 0) > anchor!);
  return answered ? null : asked;
}

/** The criteria that nobody checked again and that a person had accepted; null: the acceptance does not hold. Never rejects: what cannot be read is null, with a warning. */
export async function stillAccepted(d: {
  git: RunGit; labelEvents: LabelEvent[]; comments: IssueComment[]; pushes: () => Promise<BranchPush[]>;
  isPerson: (login: string) => Promise<boolean>; sleep: (ms: number) => Promise<void>; warn: (m: string) => void;
}, o: { rec: ReviewRecord; answered: ReadonlySet<string>; tip: string; changeId: string }): Promise<number[] | null> {
  const unread = (why: string): null => {
    d.warn(`what a person accepted could not be checked (${why}); it does not count`);
    return null;
  };
  try {
    const found = acceptable(o.rec, o.answered, d.labelEvents);
    if (found === null || !(await d.isPerson(found.login))) return null;
    const { labelAt, criteria } = found;
    const asked = await mergeAsked(d.comments, labelAt, d.isPerson);
    if (asked === null) return null;

    const git: Git = async (args) => {
      const r = await d.git(args);
      if (r.code !== 0) throw new Error(`git ${args[0] ?? ''} failed (exit ${r.code})`);
      return r.stdout;
    };
    const tip = (await git(['rev-parse', '--verify', `${o.tip}^{commit}`])).trim();
    if ((await codeSig(git, tip, o.changeId)) !== o.rec.codeSig) return null;
    let pushes: BranchPush[] | undefined;
    for (let i = 0; pushes === undefined; i++) {
      try {
        const list = await d.pushes();
        if (list[0]?.after === tip) pushes = list;
        else if (i === PAUSES) return unread("GitHub's activity list does not show the newest push");
      } catch (e) {
        if (i === PAUSES) throw e;
      }
      if (pushes === undefined) await d.sleep(PAUSE_MS);
    }
    const times = pushes.map((p) => ms(p.at));
    // Both have whole seconds: a push in the same second may be before or after.
    if (times.some((t) => Number.isNaN(t) || t === labelAt || t === asked)) return unread('a push has no time that can be told apart');
    const at = (when: number): string | undefined => pushes.find((_, i) => times[i]! < when)?.after;
    const [seen, merged] = [at(labelAt), at(asked)];
    if (seen === undefined || merged === undefined) return unread('the activity list does not reach back to the label');
    const tree = async (c: string): Promise<string> => (await git(['rev-parse', '--verify', `${c}^{tree}`])).trim();
    for (const [i, p] of pushes.entries()) {
      if (times[i]! < asked || p.actor === WORKFLOW_BOT) continue;
      // A branch made or deleted has no files to compare with.
      if (/^0+$/.test(p.before) || /^0+$/.test(p.after) || (await tree(p.before)) !== (await tree(p.after))) return null;
    }
    const sig = await codeSig(git, seen, o.changeId);
    if ((await codeSig(git, merged, o.changeId)) !== sig) return null;
    const own = `zforge-evidence/${o.changeId}`;
    const blob = await d.git(['cat-file', 'blob', `${seen}:${own}/${REVIEW_RECORD}`]);
    const old = blob.code === 0 ? parseReviewRecord(JSON.parse(blob.stdout) as unknown) : null;
    if (old === null || old.green || old.codeSig !== sig || !(ms(old.at) < labelAt) || !couldNot(old, criteria)) return null;
    const spec = async (c: string): Promise<string> => (await git(['rev-parse', '--verify', `${c}:${own}/spec.md`])).trim();
    return (await spec(seen)) === (await spec(tip)) ? criteria : null;
  } catch (e) {
    return unread((e as Error).message.split('\n', 1)[0]!);
  }
}

/** stillAccepted with the comments, the pushes and the roles read from GitHub. */
export async function acceptedOnGitHub(d: {
  git: RunGit; labelEvents: LabelEvent[]; comments: () => Promise<IssueComment[]>; pushes: () => Promise<BranchPush[]>;
  role: (login: string) => Promise<string | null>; sleep: (ms: number) => Promise<void>; warn: (m: string) => void;
}, o: Parameters<typeof stillAccepted>[1]): Promise<number[] | null> {
  let comments: IssueComment[];
  try {
    comments = await d.comments();
  } catch (e) {
    d.warn(`what a person accepted could not be checked (${(e as Error).message.split('\n', 1)[0]}); it does not count`);
    return null;
  }
  const roles = new Map<string, Promise<boolean>>();
  const isPerson = (login: string): Promise<boolean> => {
    if (!LOGIN_RE.test(login) || isBotLogin(login)) return Promise.resolve(false);
    const key = login.toLowerCase();
    if (!roles.has(key)) roles.set(key, d.role(login).then((r) => r !== null && APPROVER_ROLES.has(r)));
    return roles.get(key)!;
  };
  return stillAccepted({ git: d.git, labelEvents: d.labelEvents, comments, pushes: d.pushes, isPerson, sleep: d.sleep, warn: d.warn }, o);
}

/** For a tip whose record is not green and that goes on because of the label given before it: what nobody checked again. */
export const acceptedCriteria = (rec: ReviewRecord, events: readonly LabelEvent[]): number[] => {
  const last = newestOverride(events);
  return !rec.green && last?.action === 'labeled' && ms(last.createdAt) < ms(rec.at) ? unchecked(rec) : [];
};

export function acceptedText(criteria: readonly number[]): string {
  const what = criteria.length === 1 ? `criterion ${criteria[0]}` : `criteria ${criteria.slice(0, -1).join(', ')} and ${criteria[criteria.length - 1]}`;
  return `Nobody checked again: ${what}. A person had accepted that with the label \`${AI_REVIEW_OVERRIDE}\`.`;
}
