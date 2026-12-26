import type { CommandRunner } from '../github/client.js';
import { isProtected } from '../install/install.js';

/*
 * T9: whether an earlier run already has a deploy of the same change and code open. Read from the live state of GitHub
 * (no marker, which would go stale when a run is cancelled). The job `deploy-check` carries the change and the CODE SIG
 * in its name; a run counts when that job succeeded and its `deploy` job is not over.
 */

/** The statuses a run with an open deploy job can have. */
const OPEN = ['waiting', 'pending', 'queued', 'in_progress'] as const;

interface Run { id: number; html_url: string; head_branch: string | null; head_repository: { full_name: string } | null }
interface Job { name: string; status: string; conclusion: string | null }

async function get<T>(run: CommandRunner, path: string): Promise<T> {
  const r = await run('gh', ['api', path]);
  if (r.exitCode !== 0) throw new Error(`gh api ${path} failed`);
  return JSON.parse(r.stdout) as T;
}

/** A job name as GitHub lists it: over 100 characters it is cut to 97 plus `...`. */
const asListed = (name: string): string => (name.length > 100 ? `${name.slice(0, 97)}...` : name);

/**
 * The first such run other than `ownRun`, or null. Throws when GitHub cannot be read. Only a run of this repository on
 * the default branch or the change's branch counts: a pull request with its own copy of the workflow chooses its job names.
 */
export async function openDeploy(run: CommandRunner, o: { repo: string; ownRun: string; change: string; code: string; defaultBranch: string }): Promise<{ url: string } | null> {
  const name = asListed(`deploy-check (${o.change} ${o.code})`);
  const seen = new Set<string>([o.ownRun]);
  for (const status of OPEN) {
    const { workflow_runs } = await get<{ workflow_runs: Run[] }>(run, `repos/${o.repo}/actions/workflows/zforge.yml/runs?status=${status}&per_page=100`);
    for (const r of workflow_runs) {
      if (seen.has(String(r.id))) continue;
      seen.add(String(r.id));
      if (r.head_repository?.full_name.toLowerCase() !== o.repo.toLowerCase()) continue;
      if (r.head_branch !== o.defaultBranch && r.head_branch !== `zforge/${o.change}`) continue;
      const { jobs } = await get<{ jobs: Job[] }>(run, `repos/${o.repo}/actions/runs/${r.id}/jobs?per_page=100`);
      if (jobs.some((j) => j.name === name && j.conclusion === 'success') && jobs.some((j) => j.name === 'deploy' && j.status !== 'completed')) {
        return { url: r.html_url };
      }
    }
  }
  return null;
}

/*
 * W73: the deploy job stops right after its approval when the protected files of the branch differ from the default
 * branch. The same is compared here just before the approval is asked for: the blobs of the two trees through the API.
 */

async function protectedFiles(run: CommandRunner, repo: string, commit: string): Promise<Map<string, string>> {
  const t = await get<{ truncated?: boolean; tree: { path: string; mode: string; type: string; sha: string }[] }>(run, `repos/${repo}/git/trees/${commit}?recursive=1`);
  if (t.truncated !== false) throw new Error('GitHub cut the list of files');
  return new Map(t.tree.filter((e) => e.type !== 'tree' && isProtected(e.path)).map((e) => [e.path, `${e.mode} ${e.sha}`]));
}

/** The protected paths that differ between zforge/<change> and the default branch now, and that branch's commit. */
export async function protectedDiffer(run: CommandRunner, o: { repo: string; change: string; defaultBranch: string }): Promise<{ paths: string[]; base: string }> {
  const head = async (branch: string): Promise<string> => {
    const sha = (await get<{ object?: { sha?: string } }>(run, `repos/${o.repo}/git/ref/heads/${branch}`)).object?.sha ?? '';
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`the branch ${branch} could not be read`);
    return sha;
  };
  const base = await head(o.defaultBranch);
  const [ours, theirs] = [await protectedFiles(run, o.repo, await head(`zforge/${o.change}`)), await protectedFiles(run, o.repo, base)];
  return { paths: [...new Set([...ours.keys(), ...theirs.keys()])].filter((p) => ours.get(p) !== theirs.get(p)).sort(), base };
}
