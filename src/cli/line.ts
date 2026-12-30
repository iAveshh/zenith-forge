/**
 * `zforge line ...` (trusted, workflow only; docs/superpowers/specs/2026-12-24-merge-line-design.md):
 * - `step --repo R --default-branch B --git-dir <dir> [--protected-file <file>] [--config C] [--change <id> --token <t>
 *   --outcome <success|failure|cancelled> --stage <stage> --tip <sha> --base <sha> --restarted yes|no --command <comment id> --limited yes|no --verified <code sig>[+green|+accepted:n,...]]`:
 *   one step of the merge line after a run (without --change: after a closed pull request, or the daily sweep). Prints
 *   what it did. With `--closed-merged true --closed-pr n --closed-ref zforge/<id> --closed-base <branch> --closed-head <sha>
 *   --closed-merge <sha>` (the pull request that was closed), it also says on it what a merge by hand did not test
 *   (line/by-hand.ts), when its base is the default branch.
 * - `wanted --repo R --pr n --change <id> [--token <t>] --git-dir <dir> [--config C]`: prints `turn <request id>` (this run
 *   has the turn; with ` verify` after it when the code is no longer that of the request), `queue <request id>` (the
 *   request counts) or `no <why>`.
 * - `proof --repo R --pr n --change <id> --tier <low|medium|high> --git-dir <dir> --tip <sha> --base <sha>
 *   [--protected-file <file>] [--config C] [--files] [--accepted]`: prints `proof` when this run should verify and review a small
 *   repair before it finishes (line/proof.ts), with `--files` instead one line of JSON
 *   `{"files":[{"file","lines"}],"compare":<link>}`; else nothing, also when something cannot be read.
 * `--git-dir`: a bare repository of zforge's own, made here when missing, with the repository as `origin`.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GhCliClient, type CommandRunner } from '../github/client.js';
import { dispatchArgs, VERIFIED_RE } from '../review/restart.js';
import type { Tier } from '../config/schema.js';
import { proofNeeded } from '../line/proof.js';
import { PROTECTED_PATHS } from '../install/install.js';
import { byHand, type Closed } from '../line/by-hand.js';
import { codeAsAsked, lineStep, patient, readAgain, readRequest, type RunEnd } from '../line/step.js';
import { gitLineStore } from '../line/store.js';
import { config, parse, parsePr, required, UsageError, commitIdentityFrom } from './context.js';
import { ghGit } from './gh-git.js';
import { spawnRunner } from './runner.js';

const warn = (m: string): void => {
  process.stderr.write(`::warning::${m}\n`);
};
const print = (s: string): void => {
  process.stdout.write(s);
};

const matching = (v: Record<string, unknown>, k: string, re: RegExp, what: string): string => {
  const s = v[k] ?? '';
  if (typeof s !== 'string' || !re.test(s)) throw new UsageError(`--${k} must be ${what}`);
  return s;
};
const changeId = (v: Record<string, unknown>): string => matching(v, 'change', /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'a change id');
const token = (v: Record<string, unknown>): string => matching(v, 'token', /^([0-9a-f]{32})?$/, 'a turn token');
const sha = (v: Record<string, unknown>, k: string): string => matching(v, k, /^([0-9a-f]{40})?$/, 'a full commit id');
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const yes = (v: Record<string, unknown>, k: string): boolean => matching(v, k, /^(yes|no)?$/, 'yes or no') === 'yes';

/** Without the file: zforge's own list, as a local run takes it. */
function protectedOf(v: Record<string, unknown>): string[] {
  const paths = v['protected-file'] === undefined ? [...PROTECTED_PATHS] : readFileSync(required(v, 'protected-file'), 'utf8').split('\0').filter(Boolean);
  if (paths.length === 0) throw new UsageError('--protected-file lists no path');
  return paths;
}

const repoUrl = (repo: string): string => `${process.env['GITHUB_SERVER_URL'] ?? 'https://github.com'}/${repo}`;

/**
 * The merged pull request of a close event; null when the event is none, `elsewhere` when its base is not the default
 * branch, `unreadable` when a value is not what GitHub gives.
 */
function closedPull(v: Record<string, unknown>, defaultBranch: string): Closed | null | 'elsewhere' | 'unreadable' {
  if (v['closed-merged'] !== 'true') return null;
  if (v['closed-base'] !== defaultBranch) return 'elsewhere';
  const read = (k: string, re: RegExp): string | undefined => re.exec(String(v[k] ?? ''))?.[1];
  const [pr, change, head, merge] = [
    read('closed-pr', /^([1-9][0-9]{0,9})$/), read('closed-ref', /^zforge\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/),
    read('closed-head', /^([0-9a-f]{40})$/), read('closed-merge', /^([0-9a-f]{40})$/),
  ];
  return pr === undefined || change === undefined || head === undefined || merge === undefined ? 'unreadable' : { pr: Number(pr), change, head, merge, merged: true };
}

function client(run: CommandRunner, repo: string): GhCliClient {
  try {
    return new GhCliClient(run, repo);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

export async function lineStepCmd(argv: string[], exec: CommandRunner = spawnRunner, write: (s: string) => void = print, sleep = pause): Promise<number> {
  const v = parse(argv, {
    repo: { type: 'string' }, 'default-branch': { type: 'string' }, 'git-dir': { type: 'string' }, 'protected-file': { type: 'string' },
    change: { type: 'string' }, token: { type: 'string' }, outcome: { type: 'string' }, stage: { type: 'string' }, tip: { type: 'string' },
    base: { type: 'string' }, restarted: { type: 'string' }, command: { type: 'string' }, limited: { type: 'string' }, verified: { type: 'string' },
    'closed-merged': { type: 'string' }, 'closed-pr': { type: 'string' }, 'closed-ref': { type: 'string' }, 'closed-base': { type: 'string' }, 'closed-head': { type: 'string' }, 'closed-merge': { type: 'string' },
  });
  const repo = required(v, 'repo');
  const gh = client(exec, repo);
  const defaultBranch = required(v, 'default-branch');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(defaultBranch) || defaultBranch.includes('..')) throw new UsageError('invalid --default-branch');
  let run: RunEnd | null = null;
  if (v['change'] !== undefined && v['change'] !== '') {
    const outcome = required(v, 'outcome');
    const signature = matching(v, 'verified', new RegExp(`^$|${VERIFIED_RE.source}`), 'a code signature, with `+green` or `+accepted:<n,...>` for the AI review');
    if (outcome !== 'success' && outcome !== 'failure' && outcome !== 'cancelled') throw new UsageError('--outcome must be success, failure or cancelled');
    run = {
      change: changeId(v), token: token(v), outcome, stage: matching(v, 'stage', /^[a-z-]{0,40}$/, 'a stage'), tip: sha(v, 'tip'), base: sha(v, 'base'),
      restarted: yes(v, 'restarted'), // Anything but yes is no.
      // The trusted shell passes the signature only when it is that of --tip.
      verified: signature !== '', green: signature.endsWith('+green'),
      accepted: [...new Set(signature.split('+accepted:')[1]?.split(',').map(Number) ?? [])].sort((a, b) => a - b),
      limited: v['limited'] === 'yes', command: Number(matching(v, 'command', /^([1-9][0-9]{0,18})?$/, 'a comment id')) || null,
    };
  }
  const cfg = config(v);
  if (!cfg.mergeLine.enabled) {
    write('the merge line is off (mergeLine.enabled: false)\n');
    return 0;
  }
  const protectedPaths = protectedOf(v);
  const git = await ghGit(required(v, 'git-dir'), repo, commitIdentityFrom(v));
  const done = await lineStep(
    {
      gh, git, store: gitLineStore(git, warn, sleep),
      // The workflow of the default branch runs the turn, as for a restarted AI review.
      dispatch: async (change, t) => (await exec('gh', [...dispatchArgs(change, defaultBranch, t), '--repo', repo])).exitCode === 0,
      token: () => randomBytes(16).toString('hex'),
      now: () => new Date(),
      sleep,
    },
    { run, defaultBranch, protectedPaths, config: cfg, url: repoUrl(repo) },
  );
  write(done.map((l) => `merge line: ${l}\n`).join(''));
  // After the line's own work, which it cannot stop: `byHand` does not reject.
  const closed = closedPull(v, defaultBranch);
  if (closed !== null) {
    const said = closed === 'unreadable' ? 'the closed pull request could not be read; nothing is written about it'
      : closed === 'elsewhere' ? `the closed pull request was not into ${defaultBranch}; nothing is written about it`
      : await byHand({ gh, git: patient(git, sleep), sleep }, { closed, defaultBranch });
    write(`merge line: ${said}\n`);
  }
  return 0;
}

export async function lineWantedCmd(argv: string[], exec: CommandRunner = spawnRunner, write: (s: string) => void = print, sleep = pause): Promise<number> {
  const v = parse(argv, { repo: { type: 'string' }, pr: { type: 'string' }, change: { type: 'string' }, token: { type: 'string' }, 'git-dir': { type: 'string' } });
  const repo = required(v, 'repo');
  const gh = client(exec, repo);
  const [change, pr, t] = [changeId(v), parsePr(required(v, 'pr')), token(v)];
  const say = (line: string): number => {
    write(`${line}\n`);
    return 0;
  };
  if (!config(v).mergeLine.enabled) return say('no disabled');
  try {
    const git = patient(await ghGit(required(v, 'git-dir'), repo, commitIdentityFrom(v)), sleep);
    const { request, tip } = await readAgain(sleep, () => readRequest({ gh, git }, change, pr), (x) => !x.request.counts && x.request.why === 'unreadable');
    if (!request.counts) return say(`no ${request.why}`);
    const { turn } = (await gitLineStore(git, warn, sleep).load()).state;
    if (t === '' || turn?.change !== change || turn.token !== t) return say(`queue ${request.id}`);
    return say(`turn ${request.id}${(await codeAsAsked(git, { codeAt: request.codeAt, tip, change })) ? '' : ' verify'}`);
  } catch (e) {
    warn(`the merge request could not be read: ${(e as Error).message.split('\n')[0]}`);
    return say('no unreadable');
  }
}

export async function lineProofCmd(argv: string[], exec: CommandRunner = spawnRunner, write: (s: string) => void = print, sleep = pause): Promise<number> {
  const v = parse(argv, {
    repo: { type: 'string' }, pr: { type: 'string' }, change: { type: 'string' }, tier: { type: 'string' }, 'git-dir': { type: 'string' },
    tip: { type: 'string' }, base: { type: 'string' }, 'protected-file': { type: 'string' }, files: { type: 'boolean' }, accepted: { type: 'boolean' },
  });
  const repo = required(v, 'repo');
  const gh = client(exec, repo);
  const tier = matching(v, 'tier', /^(low|medium|high)$/, 'low, medium or high') as Tier;
  const full = (k: string): string => matching(v, k, /^[0-9a-f]{40}$/, 'a full commit id');
  const [change, pr, tip, base] = [changeId(v), parsePr(required(v, 'pr')), full('tip'), full('base')];
  const cfg = config(v);
  const protectedPaths = protectedOf(v);
  const dir = required(v, 'git-dir');
  try {
    const git = await ghGit(dir, repo, commitIdentityFrom(v));
    const found = await proofNeeded({ gh, git, sleep, warn }, { change, pr, tier, tip, base, protectedPaths, config: cfg, url: repoUrl(repo), accepted: v['accepted'] === true });
    if (found !== null) write(v['files'] === true ? `${JSON.stringify(found)}\n` : 'proof\n');
  } catch (e) {
    warn(`whether the repair needs a proof could not be told: ${(e as Error).message.split('\n')[0]}`);
  }
  return 0;
}
