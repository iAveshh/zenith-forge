import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDeploy, protectedDiffer } from '../deploy/waiting.js';
import { fenced } from '../git/branch-update.js';
import { GhCliClient, type CommandRunner } from '../github/client.js';
import { isGateRecord } from '../github/identity.js';
import { box } from '../github/layout.js';
import { postOnce } from '../github/relations.js';
import { deployNumbers } from '../numbers/deploy.js';
import { ghGit } from './gh-git.js';
import { spawnRunner } from './runner.js';
import { commitIdentityFrom, config, parse, parseChangeId, required, UsageError } from './context.js';

/** The one comment of a deploy that is not asked for; its first line is the marker (once per code and default-branch commit). */
function notAsked(o: { change: string; code: string; base: string; defaultBranch: string; pr: number; paths: string[] }): string {
  const branch = `zforge/${o.change}`;
  const next = o.paths.some((p) => p.startsWith('.github/workflows/'))
    ? `a person with write access runs \`gh pr update-branch ${o.pr}\` (a merge), or merges \`${o.defaultBranch}\` into \`${branch}\` and pushes. \`/zforge update\` cannot push workflow files.`
    : `comment \`/zforge update\` to merge \`${o.defaultBranch}\` in.`;
  return [
    `<!-- zforge:deploy-not-asked ${o.code} ${o.base} -->\n**zforge did not ask for the deploy, so there is nothing to approve.**`,
    box('IMPORTANT', `**Your turn:** ${next}`),
    `zforge's protected files (workflows, \`zforge.yaml\` and the like) on \`${branch}\` differ from \`${o.defaultBranch}\` as it is now, so the deploy could only stop. Do not approve an older request for this code. These differ:`,
    fenced(o.paths),
    `The merged code is verified again, then the deploy is asked for again. A change that \`${branch}\` itself made to these files must be undone on the branch.`,
  ].join('\n\n');
}

/**
 * The description was written before this job and may still ask for the deploy's approval in the Actions tab: that box
 * is replaced. Only zforge's own box text is matched; anything else stays.
 */
async function unask(gh: GhCliClient, run: CommandRunner, repo: string, pr: number): Promise<void> {
  const r = await run('gh', ['api', `repos/${repo}/pulls/${pr}`]);
  if (r.exitCode !== 0) throw new Error('the pull request description could not be read');
  const body = String((JSON.parse(r.stdout) as { body?: unknown }).body ?? '');
  const asked = /^> \[!IMPORTANT\]\r?\n> \*\*Your turn: approve the deploy\.\*\* Open the waiting workflow run[^\n]*(?:\n>[^\n]*)*/m;
  if (!asked.test(body)) return;
  const edited = await run('gh', ['pr', 'edit', String(pr), '--repo', repo, '--body', body.replace(asked, () => box('IMPORTANT', '**zforge did not ask for the deploy, so there is nothing to approve yet.** The newest zforge comment below says what to do.'))]);
  if (edited.exitCode !== 0) throw new Error('the pull request description could not be written');
}

/** The comment that says why the numbers of its files stop this deploy, or null. Reads in a repository of its own. */
async function numbersStop(gh: GhCliClient, o: { repo: string; change: string; defaultBranch: string; pr: number }, v: Record<string, unknown>): Promise<string | null> {
  const cfg = config(v);
  if (cfg.numberedFiles.length === 0) return null;
  const dir = mkdtempSync(join(tmpdir(), 'zforge-numbers-'));
  try {
    const git = await ghGit(join(dir, 'repo.git'), o.repo, commitIdentityFrom(v));
    if ((await git(['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${o.defaultBranch}:refs/zforge-deploy/base`, `+refs/heads/zforge/${o.change}:refs/zforge-deploy/tip`])).code !== 0) {
      throw new Error('the branches could not be fetched');
    }
    const at = async (ref: string): Promise<string> => (await git(['rev-parse', `refs/zforge-deploy/${ref}`])).stdout.trim();
    const found = await deployNumbers({ git, gh }, { tip: await at('tip'), base: await at('base'), changeId: o.change, config: cfg, pr: o.pr, defaultBranch: o.defaultBranch });
    return found.kind === 'stop' ? found.text : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `zforge deploy-waiting --repo o/r --run id --change id --code sig --default-branch b [--config file]` (the job `deploy-check`):
 * prints `ask=no` when the pull request is closed or merged, when the protected files differ from the default branch
 * (with one comment on the pull request, W73), when a numbered file has no free number (numberedFiles, one comment), or when an earlier run already has a deploy of this change and code
 * open; else `ask=yes`, also when GitHub cannot be read or the comment cannot be posted (with a warning): the deploy is
 * then asked for as always. `run` is for tests.
 */
export async function deployWaitingCmd(argv: string[], run: CommandRunner = spawnRunner): Promise<number> {
  const v = parse(argv, { repo: { type: 'string' }, run: { type: 'string' }, change: { type: 'string' }, code: { type: 'string' }, 'default-branch': { type: 'string' }, config: { type: 'string' } });
  const repo = required(v, 'repo');
  const ownRun = required(v, 'run');
  const code = required(v, 'code');
  const defaultBranch = required(v, 'default-branch');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new UsageError('--repo must be owner/name');
  if (!/^[0-9]+$/.test(ownRun)) throw new UsageError('--run must be a run id');
  if (!/^[0-9a-f]{64}$/.test(code)) throw new UsageError('--code must be a CODE SIG (64 lowercase hex characters)');
  const change = parseChangeId(required(v, 'change'));
  const out = (line: string): void => void process.stdout.write(`${line}\n`);
  const warn = (what: string, e: unknown): void => out(`::warning::${what}, so the deploy is asked for: ${(e as Error).message.split('\n', 1)[0]}`);
  const no = (why: string): number => {
    out(`::notice::${why}\nask=no`);
    return 0;
  };
  const gh = new GhCliClient(run, repo);
  // Only zforge's own comment counts as said already: anyone can write the marker.
  const say = async (pr: number, text: string): Promise<void> => {
    await postOnce({ issueComments: async (n) => (await gh.issueComments(n)).filter(isGateRecord), comment: (n, b) => gh.comment(n, b) }, pr, text);
    await unask(gh, run, repo, pr).catch((e: unknown) => out(`::warning::the description still asks for the deploy: ${(e as Error).message.split('\n', 1)[0]}`));
  };
  let number: number | null = null;
  try {
    const pull = await gh.branchPull(`zforge/${change}`);
    number = pull?.number ?? null;
    if (pull !== null && !pull.open) return no(`no deploy request: pull request #${pull.number} is closed or merged`);
    const moved = await protectedDiffer(run, { repo, change, defaultBranch });
    if (pull !== null && moved.paths.length > 0) {
      await say(pull.number, notAsked({ change, code, base: moved.base, defaultBranch, pr: pull.number, paths: moved.paths }));
      return no(`no deploy request: the protected files differ from ${defaultBranch}; pull request #${pull.number} says what to do`);
    }
  } catch (e) {
    warn('the pull request and its protected files could not be checked', e);
  }
  if (number !== null && typeof v['config'] === 'string') {
    try {
      const text = await numbersStop(gh, { repo, change, defaultBranch, pr: number }, v);
      if (text !== null) {
        await say(number, text);
        return no(`no deploy request: a numbered file needs a new number; pull request #${number} says what to do`);
      }
    } catch (e) {
      warn('the numbers of its files could not be checked', e);
    }
  }
  let open: { url: string } | null = null;
  try {
    open = await openDeploy(run, { repo, ownRun, change, code, defaultBranch });
  } catch (e) {
    warn('open deploy requests could not be read', e);
  }
  if (open !== null) return no(`no second deploy request: this code already has one open: ${open.url}`);
  out('ask=yes');
  return 0;
}
