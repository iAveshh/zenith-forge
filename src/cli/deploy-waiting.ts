import { openDeploy, protectedDiffer } from '../deploy/waiting.js';
import { fenced } from '../git/branch-update.js';
import { GhCliClient, type CommandRunner } from '../github/client.js';
import { isGateRecord } from '../github/identity.js';
import { box } from '../github/layout.js';
import { postOnce } from '../github/relations.js';
import { spawnRunner } from './runner.js';
import { parse, parseChangeId, required, UsageError } from './context.js';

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

/**
 * `zforge deploy-waiting --repo o/r --run id --change id --code sig --default-branch b` (the job `deploy-check`):
 * prints `ask=no` when the pull request is closed or merged, when the protected files differ from the default branch
 * (with one comment on the pull request, W73), or when an earlier run already has a deploy of this change and code
 * open; else `ask=yes`, also when GitHub cannot be read or the comment cannot be posted (with a warning): the deploy is
 * then asked for as always. `run` is for tests.
 */
export async function deployWaitingCmd(argv: string[], run: CommandRunner = spawnRunner): Promise<number> {
  const v = parse(argv, { repo: { type: 'string' }, run: { type: 'string' }, change: { type: 'string' }, code: { type: 'string' }, 'default-branch': { type: 'string' } });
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
  try {
    const pull = await gh.branchPull(`zforge/${change}`);
    if (pull !== null && !pull.open) return no(`no deploy request: pull request #${pull.number} is closed or merged`);
    const moved = await protectedDiffer(run, { repo, change, defaultBranch });
    if (pull !== null && moved.paths.length > 0) {
      // Only zforge's own comment counts as said already: anyone can write the marker.
      await postOnce({ issueComments: async (n) => (await gh.issueComments(n)).filter(isGateRecord), comment: (n, b) => gh.comment(n, b) },
        pull.number, notAsked({ change, code, base: moved.base, defaultBranch, pr: pull.number, paths: moved.paths }));
      await unask(gh, run, repo, pull.number).catch((e: unknown) => out(`::warning::the description still asks for the deploy: ${(e as Error).message.split('\n', 1)[0]}`));
      return no(`no deploy request: the protected files differ from ${defaultBranch}; pull request #${pull.number} says what to do`);
    }
  } catch (e) {
    warn('the pull request and its protected files could not be checked', e);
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
