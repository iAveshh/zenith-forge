// zforge's files in a clean clone, and the comparison with a branch that an earlier run left.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shellArg, shownProblem } from '../../cli/settings.js';
import type { ZforgeConfig } from '../../config/schema.js';
import { installZforge, type InstallResult } from '../../install/install.js';
import { ownCli, SETUP_BRANCH as BRANCH } from '../check.js';
import { api, ProjectError } from '../project.js';
import { cloneDefault, commit, git, type Clone } from '../propose.js';
import { GUARDED, judge } from '../rewrite.js';
import { NOTE, TITLE, type Answers, type Context } from './context.js';

// ---------- the files ----------

interface Prepared { clone: Clone; cfg: ZforgeConfig; yaml: string; installed: InstallResult }

/** Writes zforge's files into the clone and checks them as zforge checks them. */
export function installInto(x: Context, clone: Clone, owner: string, answers: Answers): Prepared {
  // The installer's own words for this say that a name git takes is no name.
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(x.p.defaultBranch)) {
    throw new ProjectError(`zforge cannot work with a default branch named ${x.p.defaultBranch}: it takes only letters, digits and . _ / - in that name; nothing was changed`);
  }
  const cli = x.deps.cli ?? ownCli();
  let installed: InstallResult;
  try {
    installed = installZforge({
      target: clone.dir, harness: 'claude-code', client: x.flags.client ?? x.p.repo.split('/')[1]!, owner, defaultBranch: x.p.defaultBranch, answers,
      ...(cli === undefined ? {} : { cliPath: cli }), ...(x.deps.registry === undefined ? {} : { registryPath: x.deps.registry }),
    });
  } catch (e) {
    throw new ProjectError(`${(e as Error).message.split('\n').map((l) => l.trim()).join(' ')}; nothing was changed`);
  }
  const taken = installed.skipped.filter((f) => GUARDED.includes(f));
  if (taken.length > 0) throw new ProjectError(`${x.p.repo} has its own ${taken.join(', ')}, which zforge needs: move it away on ${x.p.defaultBranch}, then run this again. Nothing was changed`);
  const file = join(clone.dir, 'zforge.yaml');
  if (!lstatSync(file).isFile()) throw new ProjectError('zforge.yaml is a link, which is not followed');
  const yaml = readFileSync(file, 'utf8');
  const { cfg, problems } = judge(yaml, new Date());
  if (cfg === undefined || problems.length > 0) throw new ProjectError(`the set-up would not work, so nothing was changed: ${problems.map(shownProblem).join('; ')}`);
  return { clone, cfg, yaml, installed };
}

/** A new clone with zforge's files in it. */
export async function prepare(x: Context, owner: string, answers: Answers): Promise<Prepared> {
  const clone = await cloneDefault(x.p, x.run, x.deps.host);
  try {
    return installInto(x, clone, owner, answers);
  } catch (e) {
    clone.remove();
    throw e;
  }
}

// ---------- a branch that setup left ----------

/** The commit the branch is at; undefined when there is no branch. */
export async function branchHead(x: Context): Promise<string | undefined> {
  const answer = await api(`repos/${x.p.repo}/branches/${encodeURIComponent(BRANCH)}`, x.p.repo, x.run) as { commit?: { sha?: unknown } } | undefined;
  if (answer === undefined) return undefined;
  if (typeof answer.commit?.sha !== 'string') throw new ProjectError(`could not read the branch ${BRANCH} of ${x.p.repo}`);
  return answer.commit.sha;
}

export interface Left { sha: string; tree: string; parents: string[] }

export async function leftCommit(x: Context, sha: string): Promise<Left> {
  const answer = await api(`repos/${x.p.repo}/git/commits/${sha}`, x.p.repo, x.run) as { tree?: { sha?: unknown }; parents?: { sha?: unknown }[] } | undefined;
  if (typeof answer?.tree?.sha !== 'string' || !Array.isArray(answer.parents)) throw new ProjectError(`could not read the branch ${BRANCH} of ${x.p.repo}`);
  return { sha, tree: answer.tree.sha, parents: answer.parents.map((c) => String(c.sha)) };
}

/** `so`: what did not happen. */
export function otherContent(x: Context, so: 'nothing was changed' | 'no pull request was opened'): ProjectError {
  const { repo, defaultBranch } = x.p;
  return new ProjectError(`the branch ${BRANCH} is on GitHub with other content than setup would push now, so ${so}: https://github.com/${repo}/tree/${BRANCH} . `
    + `Delete it with \`gh api -X DELETE repos/${repo}/git/refs/heads/${BRANCH}\` and run this again, or open its pull request by hand with \`gh pr create --repo ${repo} --base ${shellArg(defaultBranch)} --head ${BRANCH} --fill\`. `
    + 'The same answers can be given by flag: --client, --test, --install, --build, --agents, --deploy, --environment, --deploy-approval label (when a label approves the deploys) or environment (when a reviewer does), --deploy-secret, --owner, --reviewer, --high-risk, --numbered-files');
}

export const onTop = (left: Left, sha: string): boolean => left.parents.length === 1 && left.parents[0] === sha;

/** Makes the commit that would be pushed, and refuses a branch whose commit has another parent or other files. */
export async function sameAsBranch(x: Context, left: Left, prepared: Prepared, so: Parameters<typeof otherContent>[1]): Promise<void> {
  const { clone } = prepared;
  await commit(x.p, clone, { title: TITLE, note: NOTE, files: prepared.installed.written }, x.run);
  const tree = (await git(x.run, clone.dir, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
  if (!onTop(left, clone.sha) || left.tree !== tree) throw otherContent(x, so);
}
