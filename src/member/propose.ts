// One change to a project: a clean temporary clone of the default branch, one commit, one push, one pull request, all
// with the member's own login. The member's checkout is only asked for a name and an e-mail. No hook runs.
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toolPath, type FullRunner } from '../cli/runner.js';
import { plain, shellArg } from '../cli/settings.js';
import { ProjectError, type Project } from './project.js';
import { tempFolder } from './temp.js';

export interface Clone { dir: string; sha: string; remove(): void }

const GITHUB = 'https://github.com';
export const WORKFLOW_ADVICE = 'your GitHub login may not change workflow files: run `gh auth refresh -s workflow`, then run this again';
/** Variables that would point git at another repository than the one named. */
const OTHER_REPOSITORY = Object.fromEntries(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE'].map((n) => [n, undefined]));
/**
 * Over the project's .gitattributes: files are checked out and committed byte for byte as git stores them. Line endings
 * turned into CRLF would look like an edit by hand to the installer, and a filter (git-lfs) would commit a pointer
 * whose object no hook uploads.
 */
const AS_STORED = '* -text -ident !filter !working-tree-encoding\n';

const lastLine = (s: string): string => plain(s.trim().split('\n').filter((l) => !l.startsWith('hint:')).pop() ?? '');

/** git in a clone: no hook, no line ending conversion, and no question on the terminal. */
export function git(run: FullRunner, dir: string, args: string[], env: Record<string, string | undefined> = {}): ReturnType<FullRunner> {
  return run('git', ['-C', dir, '-c', `core.hooksPath=${join(dir, '..', 'hooks')}`, '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', ...args], { ...OTHER_REPOSITORY, GIT_TERMINAL_PROMPT: '0', ...env });
}

/** For clone, fetch and push only: git signs in through gh. git runs the helper with a shell, so the path is quoted. */
export const signIn = (): string[] => ['-c', 'credential.helper=', '-c', `credential.helper=!${shellArg(toolPath('gh'))} auth git-credential`];

const changedAddress = (url: string): ProjectError => new ProjectError(`your git settings change the address ${url} (url.<base>.insteadOf or pushInsteadOf): remove that setting and run again`);

/** A shallow clone of the default branch in a folder of its own, removed by `remove` and when the program is stopped. */
export async function cloneDefault(p: Project, run: FullRunner, host: string = GITHUB): Promise<Clone> {
  const { dir: temp, remove } = tempFolder();
  try {
    mkdirSync(join(temp, 'hooks'));
    // Copied to .git/info before the files are checked out.
    mkdirSync(join(temp, 'template', 'info'), { recursive: true });
    writeFileSync(join(temp, 'template', 'info', 'attributes'), AS_STORED);
    const dir = join(temp, 'repo');
    mkdirSync(dir);
    const url = `${host}/${p.repo}.git`;
    if ((await git(run, dir, ['ls-remote', '--get-url', url])).stdout.trim() !== url) throw changedAddress(url);
    const cloned = await git(run, dir, [...signIn(), 'clone', '-q', '-o', 'origin', `--template=${join(temp, 'template')}`, '--depth', '1', '--branch', p.defaultBranch, '--no-tags', url, '.']);
    if (cloned.exitCode !== 0) throw new ProjectError(`could not clone ${p.repo}: ${lastLine(cloned.stderr)}`);
    for (const [key, value] of [['core.autocrlf', 'false'], ['core.eol', 'lf'], ['core.hooksPath', join(temp, 'hooks')]]) await git(run, dir, ['config', key!, value!]);
    if ((await git(run, dir, ['remote', 'get-url', '--push', 'origin'])).stdout.trim() !== url) throw changedAddress(url);
    const head = await git(run, dir, ['rev-parse', 'HEAD']);
    return { dir, sha: head.stdout.trim(), remove };
  } catch (e) {
    remove();
    throw e;
  }
}

const there = (c: Clone, file: string): boolean => lstatSync(join(c.dir, file), { throwIfNoEntry: false }) !== undefined;

/** The files that are on disk: git refuses to add a deleted one whose deletion is staged already. */
export const present = (c: Clone, files: string[]): string[] => files.filter((f) => there(c, f));

/** Stages these files as they are on disk, a deletion too. */
export async function stage(c: Clone, files: string[], run: FullRunner): ReturnType<FullRunner> {
  const gone = files.filter((f) => !there(c, f));
  const added = await git(run, c.dir, ['add', '-f', '--', ...present(c, files)]);
  return added.exitCode !== 0 || gone.length === 0 ? added : git(run, c.dir, ['rm', '-q', '--cached', '--ignore-unmatch', '--', ...gone]);
}

/** Fails with one plain line when the login is known not to have the `workflow` permission. */
export async function needWorkflowScope(run: FullRunner): Promise<void> {
  const { stdout, exitCode } = await run('gh', ['api', '-i', 'user']);
  // Only the classic tokens list what they may. A GitHub App user token sends the header with nothing in it, which says
  // nothing either, like no header: for those the push tells.
  const scopes = exitCode === 0 ? /^x-oauth-scopes:(.*)$/im.exec(stdout.split(/\r?\n\r?\n/)[0]!)?.[1] : undefined;
  if (scopes?.trim() && !scopes.split(',').some((s) => s.trim() === 'workflow')) throw new ProjectError(WORKFLOW_ADVICE);
}

/** The open pull request of this branch, if there is one. */
export async function openPull(p: Project, branch: string, run: FullRunner): Promise<{ number: number; url: string } | undefined> {
  const r = await run('gh', ['api', `repos/${p.repo}/pulls?state=open&head=${p.repo.split('/')[0]}:${branch}`]);
  if (r.exitCode !== 0) throw new ProjectError(`could not read the pull requests of ${p.repo}`);
  const [pull] = JSON.parse(r.stdout) as { number: number; html_url: string }[];
  return pull === undefined ? undefined : { number: pull.number, url: plain(pull.html_url) };
}

/** The name and e-mail of the member's checkout, for the commit. */
async function identity(p: Project, run: FullRunner): Promise<{ config: string[]; env: Record<string, undefined> }> {
  const config: string[] = [];
  const env: Record<string, undefined> = {};
  for (const [key, variable] of [['user.name', 'NAME'], ['user.email', 'EMAIL']] as const) {
    const r = await run('git', ['-C', p.root, 'config', key]);
    const value = r.stdout.replace(/\n$/, '');
    if (r.exitCode !== 0 || value === '') continue;
    config.push('-c', `${key}=${value}`);
    for (const who of ['AUTHOR', 'COMMITTER']) env[`GIT_${who}_${variable}`] = undefined;
  }
  return { config, env };
}

/**
 * One commit of every change in the clone. `note` is the text of the commit. GitHub reads a commit's text as it is
 * (`Fixes #1`, `[skip ci]`), so it holds only words of this program: no release note, no value and not the pull
 * request's body.
 */
export async function commit(p: Project, c: Clone, o: { title: string; note: string; files: string[] }, run: FullRunner): Promise<void> {
  const added = await stage(c, o.files, run);
  if (added.exitCode !== 0) throw new ProjectError(`could not add the files: ${lastLine(added.stderr)}`);
  const who = await identity(p, run);
  const made = await git(run, c.dir, [...who.config, 'commit', '-q', '--cleanup=verbatim', '-m', o.title, '-m', o.note], who.env);
  if (made.exitCode !== 0) throw new ProjectError(`could not commit, so nothing was pushed: ${lastLine(made.stderr)}`);
  const held = (await git(run, c.dir, ['diff-tree', '-r', '-z', '--name-only', '--no-commit-id', c.sha, 'HEAD'])).stdout.split('\0').filter((f) => f !== '');
  if (JSON.stringify(held.sort()) !== JSON.stringify([...o.files].sort())) throw new ProjectError('the commit does not hold exactly the files that were written, so nothing was pushed');
}

/** The commit, one push, one pull request; its address. Never a force push. */
export async function propose(p: Project, c: Clone, o: { branch: string; title: string; note: string; body: string; files: string[]; again?: string; pushed?: () => void }, run: FullRunner): Promise<string> {
  await commit(p, c, o, run);
  const pushed = await git(run, c.dir, [...signIn(), 'push', '--porcelain', 'origin', `HEAD:refs/heads/${o.branch}`]);
  const open = `gh pr create --repo ${p.repo} --base ${shellArg(p.defaultBranch)} --head ${o.branch} --fill`;
  if (pushed.exitCode !== 0) {
    // With --porcelain the reason is on the line that starts with `!`.
    const reason = pushed.stdout.split('\n').find((l) => l.startsWith('!'))?.split('\t').pop() ?? lastLine(pushed.stderr);
    const unsigned = pushed.stderr.split('\n').find((l) => /signed push|sign the push certificate/i.test(l));
    if (unsigned !== undefined) throw new ProjectError(`could not push to ${p.repo}: your git setting push.gpgSign asks for a signed push, and it failed: ${plain(unsigned)}`);
    if (/workflow.*(scope|permission)/i.test(`${reason}\n${pushed.stderr}`)) throw new ProjectError(WORKFLOW_ADVICE);
    if (/^\[rejected\]/.test(reason)) throw new ProjectError(`the branch ${o.branch} is already on GitHub with other commits: open its pull request with \`${open}\`, or delete the branch and run this again`);
    throw new ProjectError(`could not push to ${p.repo}: ${reason}`);
  }
  o.pushed?.();
  return openRequest(p, o, run);
}

/** The pull request of a branch that is on GitHub. `again`: how to open it when this fails, else the gh command. */
export async function openRequest(p: Project, o: { branch: string; title: string; body: string; again?: string }, run: FullRunner): Promise<string> {
  const r = await run('gh', ['api', `repos/${p.repo}/pulls`, '-f', `title=${o.title}`, '-f', `head=${o.branch}`, '-f', `base=${p.defaultBranch}`, '-f', `body=${o.body}`]);
  type Answer = { html_url?: unknown; message?: unknown } | null;
  let answer = null as Answer;
  try {
    answer = JSON.parse(r.stdout) as Answer;
  } catch {
    /* no JSON: handled below */
  }
  if (r.exitCode === 0 && typeof answer?.html_url === 'string') return plain(answer.html_url);
  const why = typeof answer?.message === 'string' ? ` (${answer.message.slice(0, 200)})` : '';
  const open = `open it with \`gh pr create --repo ${p.repo} --base ${shellArg(p.defaultBranch)} --head ${o.branch} --fill\``;
  throw new ProjectError(`the branch ${o.branch} is on GitHub, but the pull request was not opened${why}: ${o.again ?? open}`);
}
