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
 * - `resolve-check --git-dir <dir> --marker <sha> --tip <sha> --base <sha> --result <sha> --failed yes|no|limit|unread
 *   --change <id> --default-branch <b> --repo R --pr n`: `ok`, or a comment and `back` (put the branch back to --tip) or
 *   `keep`. `unread`: what was pushed could not be read, so `keep`. `limit`: the run stopped at a usage limit; as `yes`,
 *   but with `back` no comment is posted (the limit has its own), only a line on stderr.
 * - `resolve-left --git-dir <dir> --tip <sha> --base <sha> --change <id> --default-branch <b> --repo R --pr n`: a merge
 *   with conflicts that a dead run left on the branch: `none`, or a comment and `keep` (the branch is never moved).
 * - `merged-note --git-dir <dir> --tip <sha> --base <sha> --change <id>`: the sentence about changes merged in, or nothing.
 * - `road-note` (the flags of merged-note and `--road-diff <file>`): the whole note of the AI reviewer on the short road.
 * - `done --repo R --pr n --change <id> --default-branch <b> --commit <sha> --reason <r> --behind <n> --verified yes|no`:
 *   after the push, the "merged" comment (for a command, a protected-paths update or a change that was verified).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { GhCliClient, WORKFLOW_BOT, type BranchPush } from '../github/client.js';
import { voiceFromEnv } from '../github/voice.js';
import { stopText } from '../github/layout.js';
import { readAgain } from '../line/step.js';
import {
  autoOffComment, bareGit, conflictComment, conflictsFile, fenced, markerMerge, mergedChanges, mergedNote, resolveProblem, solvable, unfinishedMerge, type RunGit, failedUpdateComment, measure, mergeCommit, mergeProblem, refusedComment, touchesWorkflows, updatedComment, updateReason, upToDateComment,
  workflowsComment, type BaseFacts,
} from '../git/branch-update.js';
import { PROTECTED_PATHS } from '../install/install.js';
import { measureChange } from '../road/road.js';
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

/** Posts `text` on the pull request unless a comment there already carries its first line (its marker). True when posted. */
async function once(gh: GhCliClient, pr: number | null, text: string): Promise<boolean> {
  if (pr === null) return false;
  try {
    const marker = text.split('\n')[0]!;
    if ((await gh.issueComments(pr)).some((c) => c.body.includes(marker))) return false;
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
    config: { type: 'string' }, turn: { type: 'boolean' }, 'conflicts-out': { type: 'string' },
  });
  // c3: branchUpdate.auto from the trusted config (default on when no config is given).
  const auto = typeof v['config'] === 'string' ? config(v).branchUpdate.auto : true;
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
  const as = commitIdentityFrom(v);
  const git = bareGit(gitDir, as.committer, as.author);
  const say = (line: string): number => {
    process.stdout.write(`${line}\n`);
    return 0;
  };
  let f: BaseFacts;
  try {
    f = await measure(git, tip, base, protectedPaths);
  } catch (e) {
    warn(`zforge/${id} could not be measured against ${defaultBranch}: ${(e as Error).message}`);
    if (cmd !== null) await once(gh, pr, failedUpdateComment({ changeId: id, defaultBranch, id: cmd }));
    return say('failed');
  }
  const reason = updateReason(f, stage, cmd !== null, auto, v['turn'] === true);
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
        if ((await solvable(git, f, protectedPaths)) && (await mergeProblem(git, { ...f, conflicts: [] }, tip, base, protectedPaths)) === null && !(await touchesWorkflows(git, tip, f.tree!))) {
          const c = await markerMerge(git, { f, tip, base, changeId: id, defaultBranch });
          writeFileSync(v['conflicts-out'], await conflictsFile(git, { tip, base, mergeBase: f.mergeBase, files: f.conflicts, changeId: id }));
          return say(`resolve ${c} ${reason} ${f.behind}`);
        }
      } catch (e) {
        warn(`the conflicts could not be prepared for the builder: ${(e as Error).message}`);
      }
    }
    await once(gh, pr, conflictComment({ changeId: id, defaultBranch, tip, base, facts: f, ...command }));
    return say('conflicts');
  }
  let problem: string | null;
  try {
    problem = await mergeProblem(git, f, tip, base, protectedPaths);
  } catch (e) {
    problem = `the merge could not be checked (${(e as Error).message})`;
  }
  if (problem !== null) {
    return say((await once(gh, pr, refusedComment({ changeId: id, defaultBranch, tip, base, why: problem, ...command }))) ? 'refused posted' : 'refused');
  }
  // c1: a merge that changes workflow files cannot be pushed with the job token: no push is tried.
  let workflows: boolean;
  try {
    workflows = await touchesWorkflows(git, tip, f.tree!);
  } catch {
    workflows = true;
  }
  if (workflows) {
    return say((await once(gh, pr, workflowsComment({ changeId: id, defaultBranch, base, pr, ...command }))) ? 'refused posted' : 'refused');
  }
  try {
    const c = await mergeCommit(git, { tree: f.tree!, tip, base, changeId: id, defaultBranch, ...(cmd === null ? {} : { handled: cmd }) });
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

export async function updateResolveCheck(argv: string[]): Promise<number> {
  const v = parse(argv, {
    'git-dir': { type: 'string' }, marker: { type: 'string' }, tip: { type: 'string' }, base: { type: 'string' }, result: { type: 'string' }, failed: { type: 'string' },
    change: { type: 'string' }, 'default-branch': { type: 'string' }, repo: { type: 'string' }, pr: { type: 'string' },
  });
  const [marker, tip, base, result, id, defaultBranch] = [sha(v, 'marker'), sha(v, 'tip'), sha(v, 'base'), sha(v, 'result'), changeId(v), branchName(v)];
  const gh = client(required(v, 'repo'));
  const pr = parsePr(required(v, 'pr'));
  const git = fresh(v);
  let facts: BaseFacts | null = null;
  let why: string | null;
  const failed = required(v, 'failed');
  try {
    facts = await measure(git, tip, base, []);
    why = failed === 'unread' ? 'the branch could not be read after the builder ran'
      : failed === 'limit' ? 'the builder run stopped at a usage limit'
      : failed === 'yes' ? 'the builder run failed' : await resolveProblem(git, { marker, tip, base, result, files: facts.conflicts, changeId: id, protectedPaths: PROTECTED_PATHS });
  } catch (e) {
    warn(`what the builder pushed could not be checked: ${(e as Error).message}`);
    why = 'what the builder pushed could not be checked';
  }
  if (why === null) {
    process.stdout.write('ok\n');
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
  const v = parse(argv, NOTE_OPTS);
  const note = mergedNote(await mergedChanges(fresh(v), { tip: sha(v, 'tip'), base: sha(v, 'base'), changeId: changeId(v) }));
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

export async function updateDone(argv: string[]): Promise<number> {
  const v = parse(argv, {
    repo: { type: 'string' }, pr: { type: 'string' }, change: { type: 'string' }, 'default-branch': { type: 'string' }, commit: { type: 'string' },
    reason: { type: 'string' }, behind: { type: 'string' }, verified: { type: 'string' },
  });
  const [commit, id, defaultBranch] = [sha(v, 'commit'), changeId(v), branchName(v)];
  const reason = required(v, 'reason');
  if (reason !== 'command' && reason !== 'turn' && reason !== 'protected' && reason !== 'behind') throw new UsageError('--reason must be command, turn, protected or behind');
  const behind = required(v, 'behind');
  if (!/^[1-9][0-9]{0,8}$/.test(behind)) throw new UsageError('--behind must be a count');
  const verified = required(v, 'verified') === 'yes';
  if (reason === 'behind' && !verified) return 0;
  const pr = parsePr(required(v, 'pr'));
  await once(client(required(v, 'repo')), pr, updatedComment({ changeId: id, defaultBranch, commit, reason, behind: Number(behind), verified }));
  return 0;
}
