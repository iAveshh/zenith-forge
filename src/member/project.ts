// Which project the member is in, and its default branch's files, read through the member's gh. Nothing here runs
// a file of the checkout, and zforge.yaml there is only compared with what GitHub says.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { repoFromUrl } from '../cli/run.js';
import { plain } from '../cli/settings.js';
import { isNotFound, type CommandRunner } from '../github/client.js';

export type Runner = CommandRunner;

export interface Project { root: string; repo: string; defaultBranch: string; sha: string; fork?: boolean }

/** Its message is one plain line for the member. */
export class ProjectError extends Error {
  constructor(message: string) {
    super(plain(message));
  }
}

/** Wrong use of a command: exit 2. */
export class WrongUse extends ProjectError {}

const REPO = /^[\w.-]+\/[\w.-]+$/;
export const validRepo = (s: string): boolean => REPO.test(s) && !s.split('/').some((p) => p === '.' || p === '..');
const OBJECT_ID = /^[0-9a-f]{40,64}$/;
/** spawnRunner's answer for a command that is not there. */
const notInstalled = (stdout: string): boolean => stdout.startsWith('spawn failed') && stdout.includes('ENOENT');

/** The top folder of the checkout that holds `cwd`, or undefined. */
export async function checkoutRoot(cwd: string, run: Runner): Promise<string | undefined> {
  const r = await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel']);
  if (notInstalled(r.stdout)) throw new ProjectError('git is not installed: https://git-scm.com');
  return r.exitCode === 0 ? r.stdout.trim() : undefined;
}

/** The GitHub repository of `origin` of the checkout at `top`. */
export async function originRepo(top: string, run: Runner): Promise<string> {
  // The address itself is never printed: it may hold a token.
  const origin = await run('git', ['-C', top, 'remote', 'get-url', 'origin']);
  if (origin.exitCode !== 0) throw new ProjectError('this project is not on GitHub yet (it has no `origin`): commit it, put it there with `gh repo create --source . --private --push`, then run this again. If it is there already, pass --repo <owner>/<name>');
  const repo = repoFromUrl(origin.stdout);
  if (repo === null) throw new ProjectError('origin is not a GitHub repository, and zforge works only with github.com: pass --repo <owner>/<name>');
  return repo;
}

/** `gh api <path>` as JSON; undefined for a 404. */
export async function api(path: string, repo: string, run: Runner): Promise<unknown> {
  const { stdout, exitCode } = await run('gh', ['api', path]);
  type Body = { status?: unknown; message?: unknown } | null;
  let body: Body = null;
  try {
    body = JSON.parse(stdout) as Body;
  } catch {
    /* no JSON: handled below */
  }
  if (exitCode === 0 && body !== null) return body;
  if (notInstalled(stdout)) throw new ProjectError('the GitHub command line (gh) is not installed: https://cli.github.com');
  // gh exits 4 when it has no login, and GitHub answers 401 to a login that no longer works.
  if (exitCode === 4 || String(body?.status) === '401') throw new ProjectError('sign in first: gh auth login');
  if (isNotFound(stdout)) return undefined;
  const silent = stdout.trim() === '' ? ': no answer from GitHub, check your network' : '';
  const why = typeof body?.message === 'string' ? `: ${body.message.slice(0, 200)}` : silent;
  throw new ProjectError(`could not read ${repo} with gh${why}`);
}

/** From the folder (or a parent) and `git remote get-url origin`, or --repo. Throws ProjectError with one plain line. */
export async function findProject(o: { cwd: string; repo?: string; run: Runner }): Promise<Project> {
  if (o.repo !== undefined && !validRepo(o.repo)) throw new ProjectError('--repo must be owner/name');
  const top = await checkoutRoot(o.cwd, o.run);
  let repo = o.repo;
  if (repo === undefined) {
    if (top === undefined) throw new ProjectError('this folder is not in a git repository: go to your project, clone it with `gh repo clone <owner>/<name>`, or pass --repo <owner>/<name>');
    repo = await originRepo(top, o.run);
  }
  const missing = new ProjectError(`${repo} does not exist or your login cannot read it`);
  const info = await api(`repos/${repo}`, repo, o.run) as { default_branch?: unknown; fork?: unknown } | undefined;
  if (info === undefined) throw missing;
  const defaultBranch = info.default_branch;
  if (typeof defaultBranch !== 'string' || defaultBranch === '') throw new ProjectError(`could not read the default branch of ${repo}`);
  const branch = await api(`repos/${repo}/branches/${encodeURIComponent(defaultBranch)}`, repo, o.run) as { commit?: { sha?: unknown } } | undefined;
  if (branch === undefined) throw new ProjectError(`${repo} has no commit on ${defaultBranch} yet: push a first commit, then run this again`);
  const sha = branch.commit?.sha;
  if (typeof sha !== 'string' || !OBJECT_ID.test(sha)) throw new ProjectError(`could not read the branch ${defaultBranch} of ${repo}`);
  return { root: top ?? o.cwd, repo, defaultBranch, sha, fork: info.fork === true };
}

/** `codeHost.defaultBranch` of a zforge.yaml text; undefined when it has none or is not YAML. */
function namedBranch(text: string): unknown {
  try {
    return (parseYaml(text) as { codeHost?: { defaultBranch?: unknown } } | null)?.codeHost?.defaultBranch;
  } catch {
    return undefined;
  }
}

/**
 * The project's zforge compares the checkout with `origin/<default branch>`, from the zforge.yaml of the checkout.
 * Refuses a checkout that names another branch, or where a tag or branch of that name stands before the remote one (an
 * older installed zforge would read it).
 */
export async function checkDefaultBranch(p: Project, run: Runner): Promise<void> {
  let named: unknown;
  try {
    named = namedBranch(readFileSync(join(p.root, 'zforge.yaml'), 'utf8'));
  } catch {
    named = undefined;
  }
  const branch = p.defaultBranch;
  if (named !== branch) {
    const trusted = await trustedFile(p, 'zforge.yaml', run);
    if (trusted !== undefined && namedBranch(trusted.toString('utf8')) !== branch) {
      throw new ProjectError(`zforge.yaml on ${branch}, the default branch of ${p.repo} on GitHub, does not name ${branch} as codeHost.defaultBranch: correct codeHost.defaultBranch there and run again`);
    }
    throw new ProjectError(`zforge.yaml in this checkout does not name ${branch}, the default branch of ${p.repo} on GitHub, as codeHost.defaultBranch: check out ${branch}, update it and run again`);
  }
  const tag = `refs/tags/origin/${branch}`;
  const local = await run('git', ['-C', p.root, 'for-each-ref', '--format=%(refname)', tag, `refs/heads/origin/${branch}`]);
  if (local.exitCode !== 0) throw new ProjectError('could not read the tags of this checkout');
  // zforge's fetch also brings the project's tags.
  const remote = await api(`repos/${p.repo}/git/matching-refs/tags/origin/${branch.split('/').map(encodeURIComponent).join('/')}`, p.repo, run);
  if (!Array.isArray(remote)) throw new ProjectError(`could not read the tags of ${p.repo}`);
  const found = local.stdout.split('\n')[0] || ((remote as { ref?: unknown }[]).some((r) => r.ref === tag) ? tag : '');
  if (found !== '') {
    const where = local.stdout === '' ? p.repo : 'this checkout';
    throw new ProjectError(`${found} in ${where} has the name of the remote default branch, so it cannot be told apart from it: delete it and run again`);
  }
}

/** A file of the default branch at `sha`, read through gh; undefined when it does not exist. */
export async function trustedFile(p: Project, path: string, run: Runner): Promise<Buffer | undefined> {
  // Through the trees, to the blob: the contents API stops at 1 MB.
  const parts = path.split('/');
  let id = p.sha;
  for (const [i, part] of parts.entries()) {
    const tree = await api(`repos/${p.repo}/git/trees/${id}`, p.repo, run) as { tree?: { path?: unknown; type?: unknown; mode?: unknown; sha?: unknown }[]; truncated?: unknown } | undefined;
    if (!Array.isArray(tree?.tree)) throw new ProjectError(`could not read ${path} of ${p.repo}`);
    const last = i === parts.length - 1;
    // A link (mode 120000) is no file.
    const entry = tree.tree.find((e) => e.path === part && (last ? e.type === 'blob' && e.mode !== '120000' : e.type === 'tree'));
    if (entry === undefined && tree.truncated === true) throw new ProjectError(`could not read ${path} of ${p.repo}: GitHub cut its list of files`);
    if (entry === undefined || typeof entry.sha !== 'string' || !OBJECT_ID.test(entry.sha)) return undefined;
    id = entry.sha;
  }
  const blob = await api(`repos/${p.repo}/git/blobs/${id}`, p.repo, run) as { content?: unknown; encoding?: unknown } | undefined;
  if (typeof blob?.content !== 'string' || blob.encoding !== 'base64') throw new ProjectError(`could not read ${path} of ${p.repo}`);
  return Buffer.from(blob.content, 'base64');
}
