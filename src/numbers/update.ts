/**
 * What to do about numbers before a merge of the default branch (part 1 of
 * docs/superpowers/specs/2026-12-27-changes-that-meet-design.md), for CI (`zforge update plan`) and a local run
 * (localUpdate) alike, and what the agents are told of numbers.
 */
import type { ZforgeConfig } from '../config/schema.js';
import type { RunGit } from '../git/branch-update.js';
import { APPROVER_ROLES, type GhCliClient } from '../github/client.js';
import { askedByComment } from '../github/command.js';
import { ASKED, askNumbersComment, hintNote, OWN_NOTE, problemNumbersComment, renamedNote, shownHash, updateNumbersComment, type Renamed } from './comments.js';
import { noNumbers, numberFacts, otherChanges, planInput, planOf, presentFiles, renamedOf, renumberCommit, yesChanges, type NumberFacts } from './git.js';
import { readNumbered, type AskedBy, type NumberPlan, type Numbered } from './names.js';

/** Whether a comment allowed a renaming. Rejects when GitHub cannot say; false without a pull request. */
export function askedByOf(gh: Pick<GhCliClient, 'issueComments' | 'permissionStrict'>, pr: number | null): AskedBy {
  let comments: ReturnType<typeof gh.issueComments> | undefined;
  const isPerson = async (login: string): Promise<boolean> => {
    const role = await gh.permissionStrict(login);
    return role !== null && APPROVER_ROLES.has(role);
  };
  return async (id) => (pr === null ? false : askedByComment(await (comments ??= gh.issueComments(pr)), isPerson)(id));
}

/** Whether the comment is a person's `/zforge update renumber` that does not count because it was edited. */
export function editedYesOf(gh: Pick<GhCliClient, 'issueComments' | 'permissionStrict'>, pr: number | null): AskedBy {
  return async (id) => {
    if (pr === null) return false;
    const comments = await gh.issueComments(pr);
    const c = comments.find((x) => x.id === id);
    if (c === undefined || c.updatedAt === undefined || c.updatedAt === c.at) return false;
    return askedByOf({ issueComments: async () => [{ ...c, updatedAt: c.at }], permissionStrict: (login) => gh.permissionStrict(login) }, pr)(id);
  };
}

/**
 * The newest question zforge posted before a comment: its hash, and whether none of `yeses` (the comments whose yes
 * renamed something on the branch) was written after it.
 */
export type Asked = (commentId: number, yeses: readonly number[]) => Promise<{ hash: string; open: boolean } | null>;

type Comment = Awaited<ReturnType<GhCliClient['issueComments']>>[number];

/** `question`: whether zforge wrote a comment as its question (in CI the job token only). Rejects when GitHub cannot say. */
export function askedOf(gh: Pick<GhCliClient, 'issueComments'>, pr: number | null, question: (c: Comment) => boolean | Promise<boolean>): Asked {
  const after = (a: Comment, b: Comment): number => Date.parse(a.at) - Date.parse(b.at) || (a.id ?? 0) - (b.id ?? 0);
  return async (commentId, yeses) => {
    if (pr === null) return null;
    const comments = await gh.issueComments(pr);
    const command = comments.find((c) => c.id === commentId);
    if (command === undefined) return null;
    const before = comments.filter((c) => after(c, command) < 0).sort((a, b) => after(b, a));
    for (const c of before) {
      const hash = ASKED.exec(c.body)?.[1];
      if (hash === undefined || !(await question(c))) continue;
      return { hash, open: !comments.some((y) => y.id !== undefined && yeses.includes(y.id) && after(y, c) > 0) };
    }
    return null;
  };
}

/** `from`: where the merge is measured from (the renaming commit, or the tip). */
export type NumbersStep = { kind: 'go'; from: string; renames: Renamed[] } | { kind: 'stop'; text: string };

export async function numbersStep(
  d: {
    git: RunGit; gh: Pick<GhCliClient, 'openPullRequests'>; askedBy: AskedBy; asked: Asked; edited: AskedBy;
    /** Where the renaming commit is made, when not in `git` (a local run keeps the member's index). */
    commitIn?: RunGit;
  },
  o: {
    tip: string; base: string; changeId: string; stage: string; config: ZforgeConfig; protectedPaths: readonly string[];
    /** A renaming may be made now: a command, a turn, or a stage that plans, builds or verifies with automatic updates. */
    due: boolean;
    /** The default branch will be merged in now. */
    merging: boolean;
    turn?: boolean;
    /** The comment of the `/zforge update` this answers. */
    handled?: number;
    /** The comment that may be a `/zforge update renumber`. */
    renumber?: number;
    localRun?: boolean; pr: number | null; defaultBranch: string;
  },
): Promise<NumbersStep> {
  const go: NumbersStep = { kind: 'go', from: o.tip, renames: [] };
  const rules = o.config.numberedFiles;
  if (rules.length === 0) return go;
  const facts = await numberFacts(d.git, { tip: o.tip, base: o.base, changeId: o.changeId, rules, others: [], askedBy: d.askedBy });
  // A change without a numbered file costs no call to GitHub.
  if (noNumbers(facts)) return go;
  facts.others = await otherChanges(d.git, d.gh, { self: o.changeId, base: o.base, rules });
  const yes = o.renumber !== undefined && (await d.askedBy(o.renumber));
  const atDeploy = o.stage === 'await-deploy-approval' || o.stage === 'deploy';
  const command = o.handled === undefined ? {} : { command: o.handled };
  const question = {
    changeId: o.changeId, tip: o.tip, defaultBranch: o.defaultBranch, environment: o.config.deploy.environment,
    inTurn: o.turn === true, mergeLine: o.config.mergeLine.enabled, ...command,
  };
  // The yes is for the names zforge showed. Other names, or none shown yet: nothing is renamed, and zforge asks.
  const changes = yes ? yesChanges(facts) : null;
  if (changes !== null && !('problem' in changes)) {
    const shown = await d.asked(o.renumber!, facts.yeses);
    // With nothing left to ask about, the question that answers an open one lists no file: the next yes is for that.
    const differs = changes.asks ? shown?.hash !== shownHash(changes.changes) : shown !== null && shown.open && shown.hash !== shownHash([]);
    if (differs) {
      const again = shown === null ? 'first' : 'changed';
      return { kind: 'stop', text: askNumbersComment({ ...question, files: changes.asks ? changes.changes : [], again }) };
    }
  }
  let plan: NumberPlan = planOf(facts, { yes });
  const gone = yes ? presentFiles(facts) : [];
  if (plan.kind === 'free' && gone.length === 0) return go;

  if (plan.kind === 'rename' || plan.kind === 'free') {
    const renames = plan.kind === 'rename' ? plan.renames : [];
    if (!o.due) {
      return atDeploy && renames.length > 0
        ? { kind: 'stop', text: updateNumbersComment({ changeId: o.changeId, tip: o.tip, defaultBranch: o.defaultBranch, files: renames.map((r) => r.from) }) }
        : go;
    }
    // A record of a deployed file that moved goes to its newest name in one line: a commit renames each file once.
    const next = new Map(renames.map((r) => [r.from, r.to]));
    const records = gone.map((r) => ({ from: r.from, to: r.to === null ? null : (next.get(r.to) ?? r.to) }));
    const made = await renumberCommit(d.commitIn ?? d.git, {
      tip: o.tip, base: o.base, changeId: o.changeId, renames, records,
      deployed: planInput(facts, yes).deployed, protectedPaths: o.protectedPaths,
      ...(yes ? { by: o.renumber! } : {}), ...(o.handled === undefined ? {} : { handled: o.handled }), ...(o.localRun ? { localRun: true } : {}),
    });
    if ('commit' in made) {
      const moved = new Set(gone.map((r) => r.to));
      // Deployed files that moved with a yes, whose rule asks: their entries are corrected by hand.
      const toCorrect = new Set(changes !== null && !('problem' in changes) ? changes.changes.filter((c) => readNumbered(c.from, rules)?.afterDeploy !== 'renumber').map((c) => c.from) : []);
      const said = (r: Renamed): Renamed => (toCorrect.has(r.from) ? { ...r, entry: o.config.deploy.environment } : r);
      return { kind: 'go', from: made.commit, renames: [...renames.filter((r) => !moved.has(r.from)), ...records].map(said) };
    }
    plan = { kind: 'problem', why: made.problem };
  }
  if (!(o.turn === true || o.handled !== undefined || o.merging || atDeploy)) return go;
  const edited = plan.kind === 'ask' && o.renumber !== undefined && !yes && (await d.edited(o.renumber));
  const text = plan.kind === 'ask'
    ? askNumbersComment({ ...question, files: plan.files.map(({ path, ...f }) => ({ from: path, ...f })), ...(edited ? { again: 'edited' as const } : {}) })
    : problemNumbersComment({ changeId: o.changeId, tip: o.tip, defaultBranch: o.defaultBranch, why: plan.why, replaced: facts.replaced.length > 0, ...command });
  return { kind: 'stop', text };
}

const MAX_FOLDERS = 10;

/** The next free number of each folder that the default branch or this change has numbered files in. */
function nextNumbers(f: NumberFacts): Record<string, string> {
  const here = [...f.main, ...f.own];
  const all = [...here, ...f.others.flatMap((c) => [...c.files, ...c.deployed.map((d) => d.file)])];
  const highest = (files: readonly Numbered[]): Numbered => files.reduce((a, b) => (b.number > a.number ? b : a));
  return Object.fromEntries([...new Set(here.map((x) => x.folder))].sort().slice(0, MAX_FOLDERS).map((folder) => {
    // Written as the folder's own files write it.
    const own = highest(here.filter((x) => x.folder === folder));
    const next = highest(all.filter((x) => x.folder === folder)).number + 1;
    return [folder, `${own.prefix}${String(next).padStart(own.digits.length, '0')}`];
  }));
}

/** What the agent of `stage` is told of numbered files; '' when nothing. */
export async function numbersNote(
  d: { git: RunGit; gh: Pick<GhCliClient, 'openPullRequests'> },
  o: { tip: string; base: string; changeId: string; stage: string; config: ZforgeConfig },
): Promise<string> {
  const rules = o.config.numberedFiles;
  if (rules.length === 0) return '';
  const facts = (others: NumberFacts['others']): Promise<NumberFacts> =>
    numberFacts(d.git, { tip: o.tip, base: o.base, changeId: o.changeId, rules, others, askedBy: async () => false });
  if (o.stage === 'draft-plan' || o.stage === 'build') {
    return hintNote({ next: nextNumbers(await facts(await otherChanges(d.git, d.gh, { self: o.changeId, base: o.base, rules }))) });
  }
  if (o.stage !== 'verify' && o.stage !== 'ai-review') return '';
  const own = (await facts([])).own.length > 0 ? OWN_NOTE : '';
  return own + renamedNote(await renamedOf(d.git, { tip: o.tip, base: o.base, changeId: o.changeId }));
}
