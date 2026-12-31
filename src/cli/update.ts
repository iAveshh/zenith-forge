/**
 * `zforge update ...` (trusted, workflow only; a local run calls the same functions in src/git/branch-update.ts). Item 8:
 * - `plan --git-dir <fresh repo> --tip <sha> --base <sha> --change <id> --stage <stage> --default-branch <b>
 *   --protected-file <file> --repo R [--pr n] [--command <comment id>] [--turn]`: measures the remote tip against the default
 *   branch tip in the workflow's fresh repository and, when an update is due (a person's /zforge update; or protected
 *   paths that differ; or a stage that drafts the plan, builds or verifies while the branch is behind), merges. Prints one
 *   line: `none`, `uptodate`, `merged <commit> <reason> <behind>` (the merge commit is in the fresh repository, not
 *   pushed: the shell pushes it with a lease), `conflicts`, `refused` (`refused posted` when the reason was posted by this call) or `failed`. The conflict, refusal and command
 *   answers are posted here (each once: marker); the shell only pushes.
 *   With --turn, text conflicts the builder may solve print `resolve <commit> turn <behind>` instead: the merge with its
 *   markers, in the fresh repository; --conflicts-out gets the builder's conflicts.md.
 *   With numberedFiles (src/numbers/update.ts), numbered files get free numbers first: the merge stands on that renaming
 *   commit, and --renamed-out gets the names. With nothing to merge the line is `merged <renaming> numbers 0`; `numbers`:
 *   a person is needed (said here). --numbers-only never merges, and prints `none` at once without numberedFiles.
 * - `resolve-check --git-dir <dir> --marker <sha> --tip <sha> --base <sha> --result <sha> --failed yes|no|limit|unread
 *   --change <id> --default-branch <b> --repo R --pr n`: `ok`, or a comment and `back` (put the branch back to --tip) or
 *   `keep`. `unread`: what was pushed could not be read, so `keep`. `limit`: the run stopped at a usage limit; as `yes`,
 *   but with `back` no comment is posted (the limit has its own), only a line on stderr.
 * - `resolve-left --git-dir <dir> --tip <sha> --base <sha> --change <id> --default-branch <b> --repo R --pr n`: a merge
 *   with conflicts that a dead run left on the branch: `none`, or a comment and `keep` (the branch is never moved).
 * - `merged-note --git-dir <dir> --tip <sha> --base <sha> --change <id>`: the sentence about changes merged in, or nothing.
 * - `road-note` (the flags of merged-note and `--road-diff <file>`): the whole note of the AI reviewer on the short road.
 * - `done --repo R --pr n --change <id> --default-branch <b> --commit <sha> --reason <r> --behind <n> --verified yes|no
 *   [--renamed <file>]`: after the push, the "merged" comment (for a command, a protected-paths update or a change that
 *   was verified); when the file holds renamed files, the comment that names them instead.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { GhCliClient, WORKFLOW_BOT, type BranchPush } from '../github/client.js';
import { isGateBody, voiceFromEnv } from '../github/voice.js';
import { identityOf, isGateRecord, isZforge } from '../github/identity.js';
import { stopText } from '../github/layout.js';
import { readAgain } from '../line/step.js';
import {
  autoOffComment, bareGit, conflictComment, conflictsFile, fenced, fileList, markerMerge, mergedChanges, mergedNote, mergedSinceVerified, resolveProblem, solvable, unfinishedMerge, type RunGit, failedUpdateComment, measure, mergeCommit, mergeProblem, refusedComment, touchesWorkflows, updatedComment, updateReason, upToDateComment,
  workflowsComment, type BaseFacts,
} from '../git/branch-update.js';
import { PROTECTED_PATHS } from '../install/install.js';
import { renumberedComment, type Renamed } from '../numbers/comments.js';
import { askedByOf, askedOf, editedYesOf, numbersStep, type NumbersStep } from '../numbers/update.js';
import { ghGit } from './gh-git.js';
import { measureChange } from '../road/road.js';
import { keepTests, type KeptTests } from '../line/keep-tests.js';
import { sliceSafe } from './pr-body.js';
import { shortRoadNote } from '../road/texts.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { readDiff } from './facts.js';
import { COMMON_OPTS, config, parse, parsePr, required, UsageError, commitIdentityFrom } from './context.js';
import { spawnRunner } from './runner.js';

const warn = (m: string): void => {
  process.stderr.write(`::warning::${m}\n`);
};
const SHA = /^[0-9a-f]{40}$/;
const sha = (v: Record<string, unknown>, k: string): string => {
  const s = required(v, k);
  if (!SHA.test(s)) throw new UsageError(`--${k} must be a full commit id`);
  return s;
};
const changeId = (v: Record<string, unknown>): string => {
  const id = required(v, 'change');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new UsageError('--change must be a change id');
  return id;
};
const branchName = (v: Record<string, unknown>): string => {
  const b = required(v, 'default-branch');
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(b) || b.includes('..')) throw new UsageError('invalid --default-branch');
  return b;
};

function client(repo: string): GhCliClient {
  try {
    return new GhCliClient(spawnRunner, repo, voiceFromEnv());
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

/**
 * Posts `text` on the pull request unless a comment there already carries its first line (its marker); an answer to a
 * command is posted once for that command. `counts`: whose comment can carry it. True when posted.
 */
async function once(gh: GhCliClient, pr: number | null, text: string, counts: (c: { login: string; authorId?: number | undefined }) => boolean = () => true): Promise<boolean> {
  if (pr === null) return false;
  try {
    const [marker = '', second = ''] = text.split('\n');
    const command = second.startsWith('<!-- zforge:command-handled ') ? second : '';
    if ((await gh.issueComments(pr)).some((c) => counts(c) && c.body.includes(marker) && c.body.includes(command))) return false;
    await gh.comment(pr, text);
    return true;
  } catch (e) {
    warn(`the update comment could not be posted: ${(e as Error).message.split('\n')[0]}`);
    return false;
  }
}

export async function updatePlan(argv: string[]): Promise<number> {
  const v = parse(argv, {
    'git-dir': { type: 'string' }, tip: { type: 'string' }, base: { type: 'string' }, change: { type: 'string' }, stage: { type: 'string' },
    'default-branch': { type: 'string' }, 'protected-file': { type: 'string' }, repo: { type: 'string' }, pr: { type: 'string' }, command: { type: 'string' },
    config: { type: 'string' }, turn: { type: 'boolean' }, 'conflicts-out': { type: 'string' }, 'numbers-only': { type: 'boolean' }, 'renamed-out': { type: 'string' },
  });
  // c3: branchUpdate.auto from the trusted config (default on when no config is given).
  const cfg = typeof v['config'] === 'string' ? config(v) : null;
  const auto = cfg?.branchUpdate.auto ?? true;
  const numbered = cfg !== null && cfg.numberedFiles.length > 0;
  const numbersOnly = v['numbers-only'] === true;
  const [tip, base, id, defaultBranch] = [sha(v, 'tip'), sha(v, 'base'), changeId(v), branchName(v)];
  const stage = required(v, 'stage');
  const gitDir = required(v, 'git-dir');
  if (!gitDir.startsWith('/')) throw new UsageError('--git-dir must be an absolute path');
  const protectedPaths = readFileSync(required(v, 'protected-file'), 'utf8').split('\0').filter(Boolean);
  if (protectedPaths.length === 0) throw new UsageError('--protected-file lists no path');
  const gh = client(required(v, 'repo'));
  const pr = typeof v['pr'] === 'string' && v['pr'] !== '' ? parsePr(v['pr']) : null;
  let cmd: number | null = null;
  if (typeof v['command'] === 'string' && v['command'] !== '') {
    if (!/^[1-9][0-9]{0,18}$/.test(v['command'])) throw new UsageError('--command must be a comment id');
    cmd = Number(v['command']);
  }
  const say = (line: string): number => {
    process.stdout.write(`${line}\n`);
    return 0;
  };
  if (numbersOnly && !numbered) return say('none');
  const as = commitIdentityFrom(v);
  // Numbered files read the branches of the other changes, from GitHub.
  const git = numbered ? await ghGit(gitDir, required(v, 'repo'), as) : bareGit(gitDir, as.committer, as.author);
  let f: BaseFacts;
  try {
    f = await measure(git, tip, base, protectedPaths);
  } catch (e) {
    warn(`zforge/${id} could not be measured against ${defaultBranch}: ${(e as Error).message}`);
    if (cmd !== null) await once(gh, pr, failedUpdateComment({ changeId: id, defaultBranch, id: cmd }));
    return say('failed');
  }
  const turn = v['turn'] === true;
  let reason: ReturnType<typeof updateReason> | 'numbers' = numbersOnly ? null : updateReason(f, stage, cmd !== null, auto, turn);
  // Where the merge is measured from: the tip, or zforge's renaming of numbered files on top of it.
  let from = tip;
  const atTip = f;
  let renamed: (() => void) | null = null;
  if (numbered) {
    let step: NumbersStep;
    try {
      step = await numbersStep({ git, gh, askedBy: askedByOf(gh, pr), asked: askedOf(gh, pr, isGateRecord), edited: editedYesOf(gh, pr) }, {
        tip, base, changeId: id, stage, config: cfg, protectedPaths, turn, merging: reason !== null, pr, defaultBranch,
        due: cmd !== null || turn || (auto && (stage === 'draft-plan' || stage === 'build' || stage === 'verify')),
        ...(cmd === null ? {} : { handled: cmd, renumber: cmd }),
      });
      if (step.kind === 'go' && step.from !== tip) {
        const names = step.renames;
        const out = v['renamed-out'];
        renamed = () => {
          if (typeof out === 'string') writeFileSync(out, JSON.stringify(names));
        };
        from = step.from;
        if (!numbersOnly) {
          f = await measure(git, from, base, protectedPaths);
          if (f.behind > 0) reason ??= 'numbers';
        }
        if (numbersOnly || f.behind === 0) {
          renamed();
          return say(`merged ${from} numbers 0`);
        }
      }
    } catch (e) {
      warn(`the numbered files of zforge/${id} could not be checked: ${(e as Error).message}`);
      if (cmd !== null) await once(gh, pr, failedUpdateComment({ changeId: id, defaultBranch, id: cmd }));
      return say('failed');
    }
    if (step.kind === 'stop') {
      const who = identityOf(cfg!);
      // The question is a record that a gate reads: a stranger's comment with its marker hides nothing.
      await once(gh, pr, step.text, (c) => (isGateBody(step.text) ? isGateRecord(c) : isZforge(c, who)));
      return say('numbers');
    }
  }
  if (numbersOnly) return say('none');
  if (reason === null && !auto && f.protectedDiffer && f.behind > 0) {
    return say((await once(gh, pr, autoOffComment({ changeId: id, defaultBranch, tip, base, pr }))) ? 'refused posted' : 'refused');
  }
  if (reason === null) {
    if (cmd !== null) {
      await once(gh, pr, upToDateComment({ changeId: id, defaultBranch, id: cmd }));
      return say('uptodate');
    }
    return say('none');
  }
  const command = cmd === null ? {} : { command: { id: cmd } };
  if (f.conflicts.length > 0) {
    // A turn in the merge line: text conflicts go to the builder, when nothing else stands in the merge's way.
    if (v['turn'] === true && typeof v['conflicts-out'] === 'string') {
      try {
        if ((await solvable(git, f, protectedPaths)) && (await mergeProblem(git, { ...f, conflicts: [] }, from, base, protectedPaths)) === null && !(await touchesWorkflows(git, from, f.tree!))) {
          const c = await markerMerge(git, { f, tip: from, base, changeId: id, defaultBranch });
          writeFileSync(v['conflicts-out'], await conflictsFile(git, { tip: from, base, mergeBase: f.mergeBase, files: f.conflicts, changeId: id }));
          renamed?.();
          return say(`resolve ${c} ${reason} ${f.behind}`);
        }
      } catch (e) {
        warn(`the conflicts could not be prepared for the builder: ${(e as Error).message}`);
      }
    }
    // A renaming is dropped with a merge that waits for a person, so the files named are the branch's own.
    await once(gh, pr, conflictComment({ changeId: id, defaultBranch, tip, base, facts: atTip.conflicts.length > 0 ? atTip : f, ...command }));
    return say('conflicts');
  }
  let problem: string | null;
  try {
    problem = await mergeProblem(git, f, from, base, protectedPaths);
  } catch (e) {
    problem = `the merge could not be checked (${(e as Error).message})`;
  }
  if (problem !== null) {
    return say((await once(gh, pr, refusedComment({ changeId: id, defaultBranch, tip, base, why: problem, ...command }))) ? 'refused posted' : 'refused');
  }
  // c1: a merge that changes workflow files cannot be pushed with the job token: no push is tried.
  let workflows: boolean;
  try {
    workflows = await touchesWorkflows(git, from, f.tree!);
  } catch {
    workflows = true;
  }
  if (workflows) {
    return say((await once(gh, pr, workflowsComment({ changeId: id, defaultBranch, base, pr, ...command }))) ? 'refused posted' : 'refused');
  }
  try {
    // A renaming carries the command itself.
    const c = await mergeCommit(git, { tree: f.tree!, tip: from, base, changeId: id, defaultBranch, ...(cmd === null || from !== tip ? {} : { handled: cmd }) });
    renamed?.();
    return say(`merged ${c} ${reason} ${f.behind}`);
  } catch (e) {
    warn(`the update merge could not be committed: ${(e as Error).message}`);
    if (cmd !== null) await once(gh, pr, failedUpdateComment({ changeId: id, defaultBranch, id: cmd }));
    return say('failed');
  }
}

const fresh = (v: Record<string, unknown>): RunGit => {
  const dir = required(v, 'git-dir');
  if (!dir.startsWith('/')) throw new UsageError('--git-dir must be an absolute path');
  const as = commitIdentityFrom(v);
  return bareGit(dir, as.committer, as.author);
};

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Whether only the workflow's bot pushed since `reached` (read from the newest push back): then the branch may be put
 * back without dropping a person's work. A list that cannot be read, or does not show the tip yet, says no.
 */
async function onlyBotSince(gh: GhCliClient, branch: string, tip: string, reached: (p: BranchPush) => Promise<boolean>): Promise<boolean> {
  try {
    const pushes = await readAgain(pause, () => gh.branchActivity(branch), (p) => p[0]?.after !== tip);
    if (pushes[0]?.after !== tip) return false;
    for (const p of pushes) {
      if (p.actor !== WORKFLOW_BOT) return false;
      if (await reached(p)) return true;
    }
  } catch {
    /* unreadable */
  }
  return false;
}

/** The first side of the marker merge when it is `tip` or zforge's renaming commit directly on it, else null. */
async function mergeStart(git: RunGit, marker: string, tip: string, id: string): Promise<string | null> {
  const read = async (commit: string): Promise<{ parents: string[]; subject: string }> => {
    const r = await git(['log', '-1', '--format=%P%n%s', commit]);
    if (r.code !== 0) throw new Error('git log failed');
    const [parents = '', subject = ''] = r.stdout.split('\n');
    return { parents: parents.split(' ').filter(Boolean), subject };
  };
  const first = (await read(marker)).parents[0];
  if (first === undefined) return null;
  if (first === tip) return tip;
  const c = await read(first);
  return c.subject === `zforge: renumber for ${id}` && c.parents.length === 1 && c.parents[0] === tip ? first : null;
}

export async function updateResolveCheck(argv: string[]): Promise<number> {
  const v = parse(argv, {
    'git-dir': { type: 'string' }, marker: { type: 'string' }, tip: { type: 'string' }, base: { type: 'string' }, result: { type: 'string' }, failed: { type: 'string' },
    change: { type: 'string' }, 'default-branch': { type: 'string' }, repo: { type: 'string' }, pr: { type: 'string' }, 'kept-out': { type: 'string' },
  });
  const [marker, tip, base, result, id, defaultBranch] = [sha(v, 'marker'), sha(v, 'tip'), sha(v, 'base'), sha(v, 'result'), changeId(v), branchName(v)];
  const gh = client(required(v, 'repo'));
  const pr = parsePr(required(v, 'pr'));
  const git = fresh(v);
  let facts: BaseFacts | null = null;
  let why: string | null;
  const failed = required(v, 'failed');
  let keptTests: KeptTests | null = null;
  /** The builder's solution, measured from the merge's own first side: --tip, or zforge's renaming directly on it. */
  const solutionProblem = async (at: BaseFacts): Promise<string | null> => {
    if (result === tip) return 'the builder pushed no solution';
    const from = await mergeStart(git, marker, tip, id);
    if (from === null) return 'the merge that the builder was given does not start at this change';
    const given = from === tip ? at : await measure(git, from, base, []);
    // What to tell a person when the change alone merges cleanly: the files the builder was given.
    if (at.conflicts.length === 0) facts = { ...at, conflicts: given.conflicts };
    const problem = await resolveProblem(git, { marker, tip: from, base, result, files: given.conflicts, changeId: id, protectedPaths: PROTECTED_PATHS });
    if (problem !== null) return problem;
    keptTests = await keepTests(git, { marker, tip: from, base, result, files: given.conflicts, changeId: id });
    const gone = keptTests.lost[0];
    return gone === undefined ? null : `a test is gone from ${fileList([gone.file], 1)}: ${sliceSafe(gone.test, 100)}`;
  };
  try {
    facts = await measure(git, tip, base, []);
    why = failed === 'unread' ? 'the branch could not be read after the builder ran'
      : failed === 'limit' ? 'the builder run stopped at a usage limit'
      : failed === 'yes' ? 'the builder run failed' : await solutionProblem(facts);
  } catch (e) {
    warn(`what the builder pushed could not be checked: ${(e as Error).message}`);
    why = 'what the builder pushed could not be checked';
  }
  if (why === null) {
    // The type is not narrowed by what a function assigns.
    const tests = keptTests as KeptTests | null;
    if (tests === null || tests.commit === null) {
      process.stdout.write('ok\n');
      return 0;
    }
    if (typeof v['kept-out'] === 'string') writeFileSync(v['kept-out'], JSON.stringify(tests.files));
    process.stdout.write(`kept ${tests.commit}\n`);
    return 0;
  }
  const back = failed !== 'unread' && (result === tip || (await onlyBotSince(gh, `zforge/${id}`, result, async (p) => p.before === tip)));
  const kept = back ? '' : failed === 'unread' ? ` The branch was not put back: look at zforge/${id}.` : ` The branch was not put back, because somebody else pushed meanwhile or GitHub did not show who pushed: look at zforge/${id}.`;
  // A branch that is as it was needs nobody: the limit's comment says what to do. One that is not is always said.
  if (failed === 'limit' && back) {
    process.stderr.write(`zforge: not posted, the run stopped at a usage limit: ${why}.\n`);
    process.stdout.write('back\n');
    return 0;
  }
  await once(gh, pr, facts !== null
    ? conflictComment({ changeId: id, defaultBranch, tip, base, facts, why: `${why}.${kept}` })
    // Git could not even measure the merge, so there are no files to name.
    : `<!-- zforge:resolve-help ${tip} ${base} -->\n${stopText({
      why: `merging ${defaultBranch} into this change needs a person`,
      todo: `merge ${defaultBranch} into \`zforge/${id}\`, solve the conflicts and push (a merge, never a rebase). The next run goes on from there.`,
      more: `Why: ${why}.${kept}`,
    })}`);
  process.stdout.write(`${back ? 'back' : 'keep'}\n`);
  return 0;
}

export async function updateResolveLeft(argv: string[]): Promise<number> {
  const v = parse(argv, {
    'git-dir': { type: 'string' }, tip: { type: 'string' }, base: { type: 'string' }, change: { type: 'string' }, 'default-branch': { type: 'string' },
    repo: { type: 'string' }, pr: { type: 'string' },
  });
  const [tip, base, id, defaultBranch] = [sha(v, 'tip'), sha(v, 'base'), changeId(v), branchName(v)];
  const gh = client(required(v, 'repo'));
  const pr = parsePr(required(v, 'pr'));
  const git = fresh(v);
  const say = (line: string): number => {
    process.stdout.write(`${line}\n`);
    return 0;
  };
  const left = await unfinishedMerge(git, { tip, base, changeId: id });
  if (left === null) return say('none');
  await once(gh, pr, [
    `<!-- zforge:resolve-left ${left.marker} -->`,
    stopText({
      why: `the branch holds a merge of ${defaultBranch} with conflict markers still in it`,
      todo: `solve the markers on \`zforge/${id}\`, commit and push. Then comment \`/zforge\`.`,
      more: `The files with markers:\n\n${fenced(left.files)}\n\nNo agent was run, and zforge does not move the branch back.`,
    }),
  ].join('\n'));
  return say('keep');
}

const NOTE_OPTS = { 'git-dir': { type: 'string' }, tip: { type: 'string' }, base: { type: 'string' }, change: { type: 'string' } } as const;

export async function updateMergedNote(argv: string[]): Promise<number> {
  const v = parse(argv, { ...NOTE_OPTS, own: { type: 'string' } });
  const git = fresh(v);
  const o = { tip: sha(v, 'tip'), base: sha(v, 'base'), changeId: changeId(v) };
  const ids = await mergedChanges(git, o);
  const own = typeof v['own'] === 'string' ? v['own'] : '';
  const note = ids.length > 0 || (await mergedSinceVerified(git, { ...o, own })) ? mergedNote(ids) : '';
  process.stdout.write(note === '' ? '' : `${note}\n`);
  return 0;
}

export async function updateRoadNote(argv: string[]): Promise<number> {
  const v = parse(argv, { ...COMMON_OPTS, ...NOTE_OPTS, 'road-diff': { type: 'string' } });
  const merged = await mergedChanges(fresh(v), { tip: sha(v, 'tip'), base: sha(v, 'base'), changeId: changeId(v), built: true });
  const cfg = config(v).smallTickets;
  const left: string[] = [];
  measureChange(readDiff(required(v, 'road-diff')), cfg, changeId(v), left);
  process.stdout.write(`${shortRoadNote({ config: cfg, left, merged, secrets: secretValuesFrom() })}\n`);
  return 0;
}

/** The renamed files that `update plan` wrote; none without the file. */
function renamedIn(file: string | boolean | undefined): Renamed[] {
  if (typeof file !== 'string' || !existsSync(file)) return [];
  const list = JSON.parse(readFileSync(file, 'utf8')) as Renamed[];
  if (!Array.isArray(list) || !list.every((r) => typeof r?.from === 'string' && (typeof r.to === 'string' || r.to === null))) throw new UsageError('--renamed holds no list of renamed files');
  return list;
}

/** The tests that `update resolve-check` put back; none without the file. */
function keptIn(file: string | boolean | undefined): string[] {
  if (typeof file !== 'string' || !existsSync(file)) return [];
  const list = JSON.parse(readFileSync(file, 'utf8')) as string[];
  if (!Array.isArray(list) || !list.every((f) => typeof f === 'string')) throw new UsageError('--kept holds no list of files');
  return list;
}

export async function updateDone(argv: string[]): Promise<number> {
  const v = parse(argv, {
    repo: { type: 'string' }, pr: { type: 'string' }, change: { type: 'string' }, 'default-branch': { type: 'string' }, commit: { type: 'string' },
    reason: { type: 'string' }, behind: { type: 'string' }, verified: { type: 'string' }, renamed: { type: 'string' }, kept: { type: 'string' },
  });
  const [commit, id, defaultBranch] = [sha(v, 'commit'), changeId(v), branchName(v)];
  const reason = required(v, 'reason');
  if (reason !== 'command' && reason !== 'turn' && reason !== 'protected' && reason !== 'behind' && reason !== 'numbers') throw new UsageError('--reason must be command, turn, protected, behind or numbers');
  const behind = required(v, 'behind');
  const renames = renamedIn(v['renamed']);
  const tests = keptIn(v['kept']);
  // Nothing was merged: a renaming alone.
  if (!/^[1-9][0-9]{0,8}$/.test(behind) && !(behind === '0' && renames.length > 0)) throw new UsageError('--behind must be a count');
  const verified = required(v, 'verified') === 'yes';
  let text: string;
  if (renames.length > 0) {
    text = renumberedComment({ changeId: id, commit, renames, verified, ...(behind === '0' ? {} : { merge: { defaultBranch, behind: Number(behind) } }) });
  } else {
    if (reason === 'numbers' || (reason === 'behind' && !verified)) return 0;
    text = updatedComment({ changeId: id, defaultBranch, commit, reason, behind: Number(behind), verified });
  }
  if (tests.length > 0) {
    text += `\n\nWhile it solved the conflicts, zforge's agent had also changed existing tests. zforge put them back:\n\n${fenced(tests)}\n\nIf one of them fails now, the next check decides by the approved spec whether the code or the test has to change.`;
  }
  const pr = parsePr(required(v, 'pr'));
  await once(client(required(v, 'repo')), pr, text);
  return 0;
}
