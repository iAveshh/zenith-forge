import { readFileSync } from 'node:fs';
import { stateBox } from '../src/cli/pr-state.js';
import { parseConfig } from '../src/config/load.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deployWaitingCmd } from '../src/cli/deploy-waiting.js';
import { main } from '../src/cli/main.js';
import { openDeploy } from '../src/deploy/waiting.js';
import type { CommandRunner } from '../src/github/client.js';

const CODE = 'a'.repeat(64);
type Job = { name: string; status: string; conclusion: string | null };
type Head = { head_branch?: string; head_repository?: { full_name: string } | null };
const check = (change = 'issue-1', code = CODE): Job => ({ name: `deploy-check (${change} ${code})`, status: 'completed', conclusion: 'success' });
const deploy = (status = 'waiting', conclusion: string | null = null): Job => ({ name: 'deploy', status, conclusion });

/** A `gh api` stand-in: the runs by their status, and each run's jobs. Records the paths asked for. */
function fake(runs: Record<string, { id: number; status: string; jobs: Job[]; head?: Head }>, fail?: RegExp): { run: CommandRunner; paths: string[] } {
  const paths: string[] = [];
  const run: CommandRunner = async (cmd, args) => {
    expect(cmd).toBe('gh');
    const path = args[1]!;
    // The pull request and the protected files are looked at first (W73, below): none open, and nothing differs.
    if (path.startsWith('repos/o/r/pulls?')) return { stdout: '[[]]', exitCode: 0 };
    if (path.startsWith('repos/o/r/git/ref/')) return { stdout: JSON.stringify({ object: { sha: 'd'.repeat(40) } }), exitCode: 0 };
    if (path.startsWith('repos/o/r/git/trees/')) return { stdout: JSON.stringify({ truncated: false, tree: [] }), exitCode: 0 };
    paths.push(path);
    if (fail?.test(path)) return { stdout: '', exitCode: 1 };
    const list = /\/actions\/workflows\/zforge\.yml\/runs\?status=(\w+)&per_page=100$/.exec(path);
    if (list !== null) {
      const workflow_runs = Object.values(runs).filter((r) => r.status === list[1]).map((r) => ({ id: r.id, html_url: `https://github.com/o/r/actions/runs/${r.id}`, head_branch: 'main', head_repository: { full_name: 'o/r' }, ...r.head }));
      return { stdout: JSON.stringify({ workflow_runs }), exitCode: 0 };
    }
    const id = /\/actions\/runs\/(\d+)\/jobs\?per_page=100$/.exec(path)![1]!;
    return { stdout: JSON.stringify({ jobs: Object.values(runs).find((r) => String(r.id) === id)!.jobs }), exitCode: 0 };
  };
  return { run, paths };
}
const ask = { repo: 'o/r', ownRun: '9', change: 'issue-1', code: CODE, defaultBranch: 'main' };
const one = (jobs: Job[], status = 'waiting', id = 5, head?: Head) => fake({ a: { id, status, jobs, ...(head ? { head } : {}) } });

describe('openDeploy (T9)', () => {
  it('finds a waiting deploy of the same change and code', async () => {
    for (const status of ['waiting', 'pending', 'queued', 'in_progress']) {
      const g = one([check(), deploy()], status);
      expect(await openDeploy(g.run, ask), status).toEqual({ url: 'https://github.com/o/r/actions/runs/5' });
    }
  });

  it('ignores another change', async () => {
    expect(await openDeploy(one([check('issue-2'), deploy()]).run, ask)).toBeNull();
  });

  it('ignores other code', async () => {
    expect(await openDeploy(one([check('issue-1', 'b'.repeat(64)), deploy()]).run, ask)).toBeNull();
  });

  it('ignores its own run', async () => {
    const g = one([check(), deploy()], 'in_progress', 9);
    expect(await openDeploy(g.run, ask)).toBeNull();
    expect(g.paths.some((p) => p.includes('/jobs'))).toBe(false);
  });

  it('ignores a finished or skipped deploy', async () => {
    for (const c of ['success', 'failure', 'cancelled', 'skipped']) {
      expect(await openDeploy(one([check(), deploy('completed', c)], 'in_progress').run, ask), c).toBeNull();
    }
    expect(await openDeploy(one([check()]).run, ask), 'no deploy job').toBeNull();
    // A deploy-check that did not succeed says nothing about the deploy of that run.
    expect(await openDeploy(one([{ ...check(), conclusion: 'failure' }, deploy()]).run, ask), 'failed check').toBeNull();
  });

  // A pull request can carry its own copy of zforge.yml with any job names.
  it('does not count a run of a foreign repository or of another branch', async () => {
    const at = async (head: Head) => openDeploy(one([check(), deploy()], 'waiting', 5, head).run, ask);
    expect(await at({ head_repository: { full_name: 'evil/r' } }), 'fork').toBeNull();
    expect(await at({ head_repository: null }), 'deleted fork').toBeNull();
    expect(await at({ head_branch: 'feature/x' }), 'other branch').toBeNull();
    expect(await at({ head_branch: 'zforge/issue-12' }), 'another change').toBeNull();
    expect(await at({ head_branch: 'zforge/issue-1' }), 'the change').not.toBeNull();
    expect(await at({ head_repository: { full_name: 'O/R' } }), 'case').not.toBeNull();
  });

  it('matches a job name GitHub cut to 100 characters', async () => {
    const change = 'c'.repeat(30);
    const full = `deploy-check (${change} ${CODE})`;
    const cut = { name: `${full.slice(0, 97)}...`, status: 'completed', conclusion: 'success' };
    expect(cut.name).toHaveLength(100);
    expect(await openDeploy(one([cut, deploy()]).run, { ...ask, change })).not.toBeNull();
    expect(await openDeploy(one([cut, deploy()]).run, { ...ask, change, code: 'b'.repeat(64) })).toBeNull();
  });

  it('an id that is only the start of another id does not match', async () => {
    expect(await openDeploy(one([check('issue-12'), deploy()]).run, ask)).toBeNull();
    expect(await openDeploy(one([check('issue-1'), deploy()]).run, { ...ask, change: 'issue-12' })).toBeNull();
  });
});

describe('zforge deploy-waiting', () => {
  afterEach(() => vi.restoreAllMocks());
  const argv = ['--repo', 'o/r', '--run', '9', '--change', 'issue-1', '--code', CODE, '--default-branch', 'main'];
  const output = async (g: { run: CommandRunner }): Promise<{ out: string; err: string }> => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => { err.push(String(s)); return true; });
    expect(await deployWaitingCmd(argv, g.run)).toBe(0);
    return { out: out.join(''), err: err.join('') };
  };

  it('prints ask=no and a notice with the link', async () => {
    const { out } = await output(one([check(), deploy()]));
    expect(out).toBe('::notice::no second deploy request: this code already has one open: https://github.com/o/r/actions/runs/5\nask=no\n');
  });

  it('prints ask=yes when there is none', async () => {
    expect((await output(fake({}))).out).toBe('ask=yes\n');
  });

  it('an API error gives ask=yes and a warning', async () => {
    for (const fail of [/status=waiting/, /\/jobs/]) {
      const { out } = await output(fake({ a: { id: 5, status: 'waiting', jobs: [check(), deploy()] } }, fail));
      expect(out.endsWith('ask=yes\n')).toBe(true);
      expect(out).toContain('::warning::');
      vi.restoreAllMocks();
    }
  });

  it('refuses bad arguments', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    for (const bad of [['--repo', 'o'], ['--run', 'x'], ['--code', 'abc'], ['--change', '../x']]) {
      expect(await main(['deploy-waiting', ...argv, ...bad]), bad.join(' ')).toBe(2);
    }
  });
});

/** The pull request, the two branches' trees and the pull request's comments, for the checks before the runs are read (W73). */
function live(o: {
  pulls?: { number: number; state: string; merged_at?: string | null }[];
  main?: Record<string, string>; branch?: Record<string, string>; truncated?: boolean; fail?: RegExp;
  comments?: { body: string; user: { login: string } }[];
} = {}): { run: CommandRunner; posted: string[] } {
  const posted: string[] = [];
  const BASE = 'b'.repeat(40);
  const TIP = 'c'.repeat(40);
  const tree = (files: Record<string, string>) => ({ truncated: o.truncated === true, tree: Object.entries(files).map(([path, sha]) => ({ path, sha, mode: '100644', type: 'blob' })) });
  const run: CommandRunner = async (cmd, args) => {
    expect(cmd).toBe('gh');
    const ok = (x: unknown) => ({ stdout: JSON.stringify(x), exitCode: 0 });
    const path = args[1]!;
    if (o.fail?.test(args.join(' '))) return { stdout: '', exitCode: 1 };
    if (args[0] === 'pr') { posted.push(args[args.indexOf('--body') + 1]!); return { stdout: '', exitCode: 0 }; }
    if (path.startsWith('repos/o/r/pulls?')) return ok([(o.pulls ?? [{ number: 4, state: 'open' }]).map((p) => ({ merged_at: null, ...p, head: { sha: TIP, repo: { full_name: 'o/r' } }, base: { ref: 'main' } }))]);
    if (path === 'repos/o/r/git/ref/heads/main') return ok({ object: { sha: BASE } });
    if (path === 'repos/o/r/git/ref/heads/zforge/issue-1') return ok({ object: { sha: TIP } });
    if (path === `repos/o/r/git/trees/${BASE}?recursive=1`) return ok(tree(o.main ?? { 'AGENTS.md': '1', 'src/a.ts': '1' }));
    if (path === `repos/o/r/git/trees/${TIP}?recursive=1`) return ok(tree(o.branch ?? { 'AGENTS.md': '1', 'src/a.ts': '2' }));
    if (path === 'repos/o/r/issues/4/comments') return ok([(o.comments ?? []).map((c) => ({ ...c, created_at: '2026-12-26T00:00:00Z' }))]);
    return ok({ workflow_runs: [] });
  };
  return { run, posted };
}

describe('zforge deploy-waiting asks only for a deploy that can happen (W73)', () => {
  afterEach(() => vi.restoreAllMocks());
  const argv = ['--repo', 'o/r', '--run', '9', '--change', 'issue-1', '--code', CODE, '--default-branch', 'main'];
  const out = async (g: { run: CommandRunner }): Promise<string> => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => { lines.push(String(s)); return true; });
    expect(await deployWaitingCmd(argv, g.run)).toBe(0);
    vi.restoreAllMocks();
    return lines.join('');
  };

  it('asks as before when the protected files are the same', async () => {
    const g = live();
    expect(await out(g)).toBe('ask=yes\n');
    expect(g.posted).toEqual([]);
  });

  it('does not ask for a closed or merged pull request, and says nothing on it', async () => {
    for (const merged_at of [null, '2026-12-26T00:00:00Z']) {
      const g = live({ pulls: [{ number: 4, state: 'closed', merged_at }], branch: { 'AGENTS.md': '2' } });
      const o = await out(g);
      expect(o).toContain('ask=no\n');
      expect(o).toContain('closed or merged');
      expect(g.posted).toEqual([]);
    }
    expect(await out(live({ pulls: [{ number: 3, state: 'closed' }, { number: 4, state: 'open' }] }))).toBe('ask=yes\n');
  });

  it('does not ask when the default branch changed protected files, and tells the pull request once', async () => {
    const g = live({ main: { 'AGENTS.md': '2' } });
    expect(await out(g)).toContain('ask=no\n');
    expect(g.posted).toHaveLength(1);
    expect(g.posted[0]!.split('\n')[0]).toBe(`<!-- zforge:deploy-not-asked ${CODE} ${'b'.repeat(40)} -->`);
    expect(g.posted[0]).toContain('nothing to approve');
    expect(g.posted[0]).toContain('AGENTS.md');
    expect(g.posted[0]).toContain('comment `/zforge update`');
    expect(g.posted[0]).not.toContain('update-branch');
    const again = live({ main: { 'AGENTS.md': '2' }, comments: [{ body: g.posted[0]!, user: { login: 'github-actions[bot]' } }] });
    expect(await out(again)).toContain('ask=no\n');
    expect(again.posted).toEqual([]);
    // Only zforge's own comment counts: anyone can write the marker.
    const forged = live({ main: { 'AGENTS.md': '2' }, comments: [{ body: g.posted[0]!, user: { login: 'someone' } }] });
    await out(forged);
    expect(forged.posted).toHaveLength(1);
  });

  it('names the step for a person when workflow files differ, and counts added and removed files', async () => {
    const g = live({ branch: { 'AGENTS.md': '1' }, main: { 'AGENTS.md': '1', '.github/workflows/ci.yml': '1' } });
    expect(await out(g)).toContain('ask=no\n');
    expect(g.posted[0]).toContain('gh pr update-branch 4');
    expect(g.posted[0]).not.toContain('comment `/zforge update`');
  });

  it('a tree that is cut or cannot be read, or a comment that cannot be posted, gives ask=yes with a warning', async () => {
    for (const o of [{ truncated: true }, { fail: /git\/trees/ }, { fail: /git\/ref/ }, { fail: /pulls\?/ }, { fail: /^pr comment/ }]) {
      const g = live({ main: { 'AGENTS.md': '2' }, ...o });
      const text = await out(g);
      expect(text.endsWith('ask=yes\n'), String(o.fail ?? 'truncated')).toBe(true);
      expect(text).toContain('::warning::');
      expect(g.posted).toEqual([]);
    }
  });
});

describe('the description of a deploy that is not asked for', () => {
  afterEach(() => vi.restoreAllMocks());
  const argv = ['--repo', 'o/r', '--run', '9', '--change', 'issue-1', '--code', CODE, '--default-branch', 'main'];
  const config = parseConfig(readFileSync("test/fixtures/zforge.valid.yaml", "utf8"), "zforge.yaml");
  it('loses the box that asks for the approval, and keeps the rest', async () => {
    const box = stateBox({ stage: 'deploy', failed: false }, { ...config, deploy: { ...config.deploy, approval: 'environment' } }, { id: 'issue-1', tested: true, reviewed: false, deployed: 'no', link: () => null });
    expect(box).toContain('**Your turn: approve the deploy.**');
    const g = live({ main: { 'AGENTS.md': '2' } });
    const edits: string[] = [];
    const run: CommandRunner = async (cmd, args) => {
      if (args[0] === 'api' && args[1] === 'repos/o/r/pulls/4') return { stdout: JSON.stringify({ body: `logo\n\n${box}\n\n| a table |` }), exitCode: 0 };
      if (args[0] === 'pr' && args[1] === 'edit') { edits.push(args[args.indexOf('--body') + 1]!); return { stdout: '', exitCode: 0 }; }
      return g.run(cmd, args);
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await deployWaitingCmd(argv, run)).toBe(0);
    expect(edits).toHaveLength(1);
    expect(edits[0]).not.toContain('approve the deploy');
    expect(edits[0]).toContain('**zforge did not ask for the deploy, so there is nothing to approve yet.**');
    expect(edits[0]!.startsWith('logo\n\n> [!IMPORTANT]')).toBe(true);
    expect(edits[0]!.endsWith('\n\n| a table |')).toBe(true);
  });
});
