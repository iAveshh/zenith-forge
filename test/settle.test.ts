import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnRunner } from '../src/cli/runner.js';
import { settleCmd } from '../src/cli/settle.js';
import { bareGit } from '../src/git/branch-update.js';
import type { CommandRunner } from '../src/github/client.js';
import { codeSig, type Git } from '../src/local/trusted-facts.js';

const ID = 'issue-1';
const EV = `zforge-evidence/${ID}`;
const at = (s: number): string => new Date(Date.UTC(2026, 11, 30, 10, 0, 0) + s * 1000).toISOString().replace('.000Z', 'Z');
/** The job starts 100 seconds in. */
const START = 100;

let work: string;
let base: string;
/** GitHub's activity of zforge/issue-1, newest first. */
let pushes: { after: string; before: string; timestamp: string }[];
let jobs: unknown;
let activityFails: boolean;
let jobsFail: boolean;

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
const git = (...args: string[]): string => execFileSync('git', args, { cwd: work, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function write(files: Record<string, string | null>): void {
  for (const [p, t] of Object.entries(files)) {
    if (t === null) {
      rmSync(join(work, p), { force: true });
      continue;
    }
    mkdirSync(dirname(join(work, p)), { recursive: true });
    writeFileSync(join(work, p), t);
  }
}
function commit(files: Record<string, string | null>, message = 'c'): string {
  write(files);
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}
/** A push of HEAD at second `s`. */
function push(s: number): string {
  const after = git('rev-parse', 'HEAD');
  pushes.unshift({ after, before: pushes[0]?.after ?? '0'.repeat(40), timestamp: at(s) });
  return after;
}
const sig = (c: string): Promise<string> => {
  const g: Git = async (args) => {
    const r = await bareGit(join(work, '.git'))(args);
    if (r.code !== 0) throw new Error('git failed');
    return r.stdout;
  };
  return codeSig(g, c, ID);
};
const trailer = (v: string, subject = `zforge: evidence for ${ID} (verify)`): string => `${subject}\n\nZforge-Verified-Code: ${v}`;

const run: CommandRunner = async (cmd, args) => {
  if (cmd !== 'gh') return spawnRunner(cmd, args);
  const path = args[1]!;
  if (path.includes('/activity?')) {
    if (activityFails) return { stdout: '', exitCode: 1 };
    return { stdout: JSON.stringify([pushes.map((p) => ({ ...p, actor: { login: 'x' } }))]), exitCode: 0 };
  }
  if (path === 'repos/o/r/actions/runs/7/attempts/2/jobs?per_page=100') return jobsFail ? { stdout: '', exitCode: 1 } : { stdout: JSON.stringify(jobs), exitCode: 0 };
  return { stdout: '', exitCode: 1 };
};

/** Runs settle on the branch's tip, in a bare repository as the workflow has, and returns what it printed. */
async function settle(job: 'run' | 'deploy' = 'run'): Promise<string> {
  let out = '';
  const bare = `${work}.git`;
  rmSync(bare, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', '--bare', '--no-local', work, bare], { env, stdio: 'ignore' });
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const rc = await settleCmd(['--change', ID, '--job', job, '--repo', 'o/r', '--run', '7', '--attempt', '2',
      '--git-dir', bare, '--tip', git('rev-parse', 'HEAD'), '--base', base], run, {}, async () => {});
    expect(rc).toBe(0);
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
  if (out.trim() !== '') git('fetch', '-q', bare, out.trim());
  return out.trim();
}
const show = (c: string, file: string): string | null => {
  try {
    return git('show', `${c}:${EV}/${file}`);
  } catch {
    return null;
  }
};
const message = (c: string): string => git('log', '-1', '--format=%B', c);

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'settle-'));
  git('init', '-q', '-b', 'main');
  base = commit({ 'a.txt': 'a' });
  git('checkout', '-q', '-b', `zforge/${ID}`);
  pushes = [];
  activityFails = false;
  jobsFail = false;
  jobs = { jobs: [{ name: 'gate', runner_id: 1, started_at: at(0), steps: [{}] }, { name: 'run', runner_id: 1, started_at: at(START), steps: [{}] }, { name: 'deploy', runner_id: 1, started_at: at(START), steps: [{}] }] };
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(`${work}.git`, { recursive: true, force: true });
});

/** A branch before the job: code, spec, plan. */
function before(extra: Record<string, string> = {}): string {
  commit({ 'src.js': 'one', [`${EV}/spec.md`]: 'spec', [`${EV}/plan.md`]: 'plan', ...extra });
  return push(10);
}

describe('zforge settle', () => {
  it('takes back a forged trailer', async () => {
    before();
    commit({ 'src.js': 'two' });
    commit({}, trailer(await sig('HEAD')));
    const tip = push(150);
    const out = await settle();
    expect(git('rev-parse', `${out}^`)).toBe(tip);
    expect(git('rev-parse', `${out}^{tree}`)).toBe(git('rev-parse', `${tip}^{tree}`));
    expect(message(out)).toContain('Zforge-Verified-Code: none');
    expect(message(out).split('\n')[0]).toBe(`zforge: settle for ${ID}`);
    expect(message(out)).not.toContain('Zforge-Evidence-Changed');
    expect(git('log', '-1', '--format=%cn %ce', out)).toBe('zforge-bot zforge-bot@zforge.invalid');
  });

  it('takes back a forged green record, with replies, answers, posts and baseline', async () => {
    before({ [`${EV}/ai-review.json`]: 'old review', [`${EV}/cost.json`]: '1' });
    commit({ [`${EV}/ai-review.json`]: 'forged', [`${EV}/ai-review-replies.json`]: 'f', [`${EV}/ai-review-decisions.json`]: 'f', [`${EV}/ai-review-posted.json`]: 'f', [`${EV}/baseline.json`]: 'f', [`${EV}/network.json`]: 'f', [`${EV}/cost.json`]: '2', [`${EV}/review.md`]: 'kept' });
    push(150);
    const out = await settle();
    expect(show(out, 'ai-review.json')).toBe('old review');
    for (const f of ['ai-review-replies.json', 'ai-review-decisions.json', 'ai-review-posted.json', 'baseline.json', 'network.json']) expect(show(out, f), f).toBeNull();
    expect(show(out, 'cost.json')).toBe('2');
    expect(show(out, 'review.md')).toBe('kept');
    expect(show(out, 'spec.md')).toBe('spec');
  });

  it('takes back both, and removes a record that is a folder', async () => {
    before();
    commit({ [`${EV}/ai-review.json/x`]: 'f' });
    commit({}, trailer(await sig('HEAD')));
    push(150);
    const out = await settle();
    expect(show(out, 'ai-review.json')).toBeNull();
    expect(message(out)).toContain('Zforge-Verified-Code: none');
  });

  it('carries a trailer that was true before the job, and keeps a review from before it', async () => {
    commit({ 'src.js': 'one', [`${EV}/ai-review.json`]: 'green' });
    const code = await sig('HEAD');
    commit({}, trailer(code));
    push(10);
    commit({ [`${EV}/ai-review.json`]: 'forged' }, trailer('none'));
    push(150);
    const out = await settle();
    expect(message(out)).toContain(`Zforge-Verified-Code: ${code}`);
    expect(show(out, 'ai-review.json')).toBe('green');
  });

  it('a person\'s push during the job: the code is not verified, and a changed text is named', async () => {
    commit({ 'src.js': 'one', [`${EV}/spec.md`]: 'spec', [`${EV}/plan.md`]: 'plan' });
    commit({}, trailer(await sig('HEAD')));
    push(10);
    commit({ 'src.js': 'by a person', [`${EV}/plan.md`]: 'their plan' });
    push(150);
    const out = await settle();
    expect(message(out)).toContain('Zforge-Evidence-Changed: plan.md\n');
    expect(message(out)).toContain('Zforge-Verified-Code: none');
    expect(show(out, 'plan.md')).toBe('their plan');
    expect(git('show', `${out}:src.js`)).toBe('by a person');
  });

  it('keeps a STOP of the dead job and takes back its approvals', async () => {
    const approve = { id: 'pre-design', verdict: 'approve', at: at(1) };
    const stop = { id: 'post-plan', verdict: 'stop', at: at(2) };
    before({ [`${EV}/checkpoints.json`]: JSON.stringify([approve]) });
    commit({ [`${EV}/checkpoints.json`]: JSON.stringify([{ ...stop, overruled: { login: 'x' } }, { id: 'pre-done', verdict: 'approve', at: at(3) }]) });
    push(150);
    const out = await settle();
    expect(JSON.parse(show(out, 'checkpoints.json')!)).toEqual([approve, stop]);
  });

  it.each([
    ['the activity log cannot be read', () => (activityFails = true)],
    ['the jobs cannot be read', () => (jobsFail = true)],
    ['the job is not listed', () => (jobs = { jobs: [] })],
    ['the job has no start', () => (jobs = { jobs: [{ name: 'run', runner_id: 1, steps: [{}] }] })],
    ['the branch began in this job', () => pushes.splice(0, pushes.length, ...pushes.filter((p) => p.timestamp >= at(START)))],
    ['the old tip is no ancestor', () => (pushes[pushes.length - 1]!.after = 'f'.repeat(40))],
  ])('in doubt (%s): not verified, not reviewed, every text named', async (_name, spoil) => {
    before({ [`${EV}/ai-review.json`]: 'green', [`${EV}/baseline.json`]: 'b', [`${EV}/checkpoints.json`]: JSON.stringify([{ id: 'pre-design', verdict: 'approve' }]) });
    commit({ 'src.js': 'two' });
    commit({}, trailer(await sig('HEAD')));
    push(150);
    spoil();
    const out = await settle();
    expect(message(out)).toContain('Zforge-Evidence-Changed: spec.md plan.md ticket.md\n');
    expect(message(out)).toContain('Zforge-Verified-Code: none');
    for (const f of ['ai-review.json', 'baseline.json', 'checkpoints.json']) expect(show(out, f), f).toBeNull();
  });

  it('a push in the same second as the job start counts as later', async () => {
    before();
    commit({ 'src.js': 'two' });
    commit({}, trailer(await sig('HEAD')));
    push(START);
    expect(message(await settle())).toContain('Zforge-Verified-Code: none');
  });

  it('a settle commit that came during the job: what stood at its start is not trusted', async () => {
    before();
    // The job before died: its forged records are what this job started on.
    commit({ [`${EV}/ai-review.json`]: 'forged' });
    commit({}, trailer(await sig('HEAD')));
    push(50);
    commit({ [`${EV}/ai-review.json`]: null }, `zforge: settle for ${ID}\n\nZforge-Verified-Code: none`);
    push(150);
    // This job changed nothing that differs: the forged records must not come back.
    expect(await settle()).toBe('');
    commit({ 'note.txt': 'x', [`${EV}/ai-review.json`]: 'again' });
    push(160);
    const out = await settle();
    expect(show(out, 'ai-review.json')).toBeNull();
    expect(message(out)).toContain('Zforge-Verified-Code: none');
  });

  it('a deploy job: its own start is read', async () => {
    jobs = { jobs: [{ name: 'run', runner_id: 1, started_at: at(5), steps: [{}] }, { name: 'deploy', runner_id: 1, started_at: at(200), steps: [{}] }] };
    before();
    commit({ [`${EV}/ai-review.json`]: 'from the run job' });
    push(150);
    expect(await settle('deploy')).toBe('');
  });

  it.each([
    ['nothing was pushed since the job began', async () => {}],
    ['the pushes change nothing that zforge trusts', async () => { commit({ 'src.js': 'two' }); push(150); }],
    ['the job never ran', async () => { jobs = { jobs: [{ name: 'run', runner_id: 0, started_at: at(START), steps: [] }] }; commit({}, trailer(await sig('HEAD'))); push(150); }],
  ])('prints nothing when %s', async (_name, more) => {
    before();
    await more();
    expect(await settle()).toBe('');
  });
});
