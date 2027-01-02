import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checksText, parseChecksRecord, type ChecksRecord } from '../src/checks/record.js';
import { spawnRunner } from '../src/cli/runner.js';
import { settleCmd } from '../src/cli/settle.js';
import { RECORD_FUNCTIONS } from '../src/ci/script.js';
import { bareGit } from '../src/git/branch-update.js';
import type { CommandRunner } from '../src/github/client.js';
import { codeSig, type Git } from '../src/local/trusted-facts.js';
import { aiReviewFactsOf } from '../src/gates/facts.js';
import { readReviewRecord } from '../src/review/records.js';
import { heldAfterSettle } from '../src/review/settled.js';
import { parseScanRecord, recordText, type ScanRecord } from '../src/scan/record.js';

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
/** The commits GitHub was asked for. */
let lookups: string[];
let lookupFails: boolean;
/** The git commands settle started. */
let gitCalls: string[][];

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
  if (cmd !== 'gh') {
    gitCalls.push(args);
    return spawnRunner(cmd, args);
  }
  const path = args[1]!;
  if (path.includes('/activity?')) {
    if (activityFails) return { stdout: '', exitCode: 1 };
    const all = pushes.map((p) => ({ ...p, actor: { login: 'x' } }));
    return { stdout: JSON.stringify(args.includes('--paginate') ? [all] : all.slice(0, 100)), exitCode: 0 };
  }
  const sha = /^repos\/o\/r\/git\/commits\/([0-9a-f]{40})$/.exec(path)?.[1];
  if (sha !== undefined) {
    lookups.push(sha);
    return lookupFails ? { stdout: '', exitCode: 1 } : { stdout: JSON.stringify({ sha, message: message(sha) }), exitCode: 0 };
  }
  if (/^repos\/o\/r\/actions\/runs\/7\/attempts\/[12]\/jobs\?per_page=100$/.test(path)) return jobsFail ? { stdout: '', exitCode: 1 } : { stdout: JSON.stringify(jobs), exitCode: 0 };
  return { stdout: '', exitCode: 1 };
};

/** Runs settle on the branch's tip, in a bare repository as the workflow has, and returns what it printed. */
async function settle(job: 'run' | 'deploy' = 'run', attempt = '2'): Promise<string> {
  let out = '';
  const bare = `${work}.git`;
  rmSync(bare, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', '--bare', '--no-local', work, bare], { env, stdio: 'ignore' });
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const rc = await settleCmd(['--change', ID, '--job', job, '--repo', 'o/r', '--run', '7', '--attempt', attempt,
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
  lookups = [];
  lookupFails = false;
  gitCalls = [];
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

  it('puts the key scan record back as it was, and removes one that was not there', async () => {
    before({ [`${EV}/security-scan.json`]: 'old scan' });
    commit({ [`${EV}/security-scan.json`]: 'forged' });
    push(150);
    expect(show(await settle(), 'security-scan.json')).toBe('old scan');
  });

  it('removes a key scan record that the dead job brought', async () => {
    before();
    commit({ [`${EV}/security-scan.json`]: 'forged' });
    push(150);
    expect(show(await settle(), 'security-scan.json')).toBeNull();
  });

  const scanRecord = (o: Partial<ScanRecord>): string => recordText({
    version: 1, scannedTip: 'b'.repeat(40), base: 'a'.repeat(40), commits: 2, failed: null, fixRounds: 0, readTo: 7,
    keys: [{ id: 'leak-111111', kind: 'k', title: 't', confidence: 'high', commit: '1'.repeat(40), file: 'a', line: 1, inTip: true, state: 'open' }], ...o,
  });
  const after = async (): Promise<ScanRecord | null> => {
    const text = show(await settle(), 'security-scan.json');
    return text === null ? null : parseScanRecord(text);
  };

  it('keeps the round a job spent that died during scan-fix', async () => {
    before({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 1 }) });
    commit({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 2, keys: [], readTo: 99 }) }, `zforge: evidence for ${ID} (scan)`);
    push(150);
    expect(await after()).toEqual(JSON.parse(scanRecord({ fixRounds: 2 })));
  });

  it('a cancelled fix run keeps its second round: the count stays, and no commit is noted to compare with', async () => {
    before({ [`${EV}/security-scan.json`]: scanRecord({}) });
    commit({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 1, fixFrom: 'b'.repeat(40) }) }, `zforge: evidence for ${ID} (scan)`);
    push(150);
    const r = await after();
    expect(r).toEqual(JSON.parse(scanRecord({ fixRounds: 1 })));
    expect(r).not.toHaveProperty('fixFrom');
  });

  it('does not lower the rounds to what the dead job left', async () => {
    before({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 2 }) });
    commit({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 0 }) });
    push(150);
    expect((await after())?.fixRounds).toBe(2);
  });

  it('keeps an empty record with the rounds when there was none before', async () => {
    before();
    commit({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 1 }) });
    push(150);
    const r = await after();
    expect(r).toEqual({ version: 1, scannedTip: 'a'.repeat(40), base: 'a'.repeat(40), commits: 0, failed: 'not finished', fixRounds: 1, keys: [], readTo: 0 });
  });

  it('takes the highest count of all versions since the old tip, not only the newest', async () => {
    before({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 1 }) });
    commit({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 2 }) }, `zforge: evidence for ${ID} (scan)`);
    commit({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 0 }) });
    push(150);
    expect((await after())?.fixRounds).toBe(2);
  });

  it('a record held by a job during a settle commit: the allow that was taken back is open, and it is scanned again', () => {
    const allowed = { by: 'a', at: 'x', reason: 'r', comment: 9 };
    const key = JSON.parse(scanRecord({})).keys[0] as ScanRecord['keys'][number];
    const ok = { ...key, state: 'allowed' as const, allowed };
    const held = scanRecord({ fixRounds: 2, keys: [ok, { ...ok, id: 'leak-222222' }] });
    const next = (was: string, left: string | null): ScanRecord => parseScanRecord(heldAfterSettle(`x/security-scan.json`, held, was, left)!)!;
    // The first allow stood when the job began and settle did not leave it; the second one is this job's own.
    const r = next(scanRecord({ keys: [ok] }), scanRecord({}));
    expect(r.keys.map((k) => k.state)).toEqual(['open', 'allowed']);
    expect(r).toMatchObject({ readTo: 0, fixRounds: 2, scannedTip: '0'.repeat(40) });
    for (const left of [null, held]) expect(next('{}', left)).toMatchObject({ readTo: 7, scannedTip: '0'.repeat(40) });
    expect(next(held, null).keys.map((k) => k.state)).toEqual(['open', 'open']);
    expect(heldAfterSettle('x/security-scan.json', held, held, 'x')).not.toBeNull();
  });

  it('the same for a package allow, and the packages are looked at again', () => {
    const found = {
      id: 'pkg-111111', kind: 'problem', level: 'stop', ecosystem: 'npm', name: 'a', version: '1', file: 'package-lock.json', problem: 'GHSA-x', title: 't', severity: 9, fixed: [],
      state: 'allowed', allowed: { by: 'a', at: 'x', reason: 'r', comment: 9 },
    };
    const part = (state: string) => ({
      state: 'checked', of: 'f'.repeat(64), failed: null, files: 1, existing: 0,
      found: [state === 'allowed' ? found : { ...found, state, allowed: undefined }],
    }) as NonNullable<ScanRecord['packages']>;
    const held = scanRecord({ packages: part('allowed') });
    const r = parseScanRecord(heldAfterSettle('x/security-scan.json', held, held, scanRecord({ packages: part('open') }))!)!;
    expect(r.packages).toMatchObject({ of: '', found: [{ state: 'open' }] });
    expect(r.readTo).toBe(0);
    const kept = parseScanRecord(heldAfterSettle('x/security-scan.json', held, '{}', null)!)!;
    expect(kept.packages).toMatchObject({ of: '', found: [{ state: 'allowed' }] });
  });

  it('puts a record with packages back as it was', async () => {
    const old = scanRecord({ packages: { state: 'unchanged', of: 'f'.repeat(64), failed: null, files: 0, existing: 0, found: [] } });
    before({ [`${EV}/security-scan.json`]: old });
    commit({ [`${EV}/security-scan.json`]: 'forged' });
    push(150);
    expect(show(await settle(), 'security-scan.json')).toBe(old.trimEnd());
  });

  it('removes a record with no rounds when there was none before', async () => {
    before();
    commit({ [`${EV}/security-scan.json`]: scanRecord({ fixRounds: 0 }) });
    push(150);
    expect(await after()).toBeNull();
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
    ['the job was cancelled before a runner took it', async () => { jobs = { jobs: [{ name: 'run', runner_id: 0, started_at: at(START), steps: [], conclusion: 'cancelled' }] }; commit({}, trailer(await sig('HEAD'))); push(150); }],
  ])('prints nothing when %s', async (_name, more) => {
    before();
    await more();
    expect(await settle()).toBe('');
  });
});

/** A tree of \`n\` files, made without writing them: the agent's cheap way to a huge folder. */
function folderCommit(path: string, n: number, message = 'f'): void {
  const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: work, env, input: 'x', encoding: 'utf8' }).trim();
  const list = Array.from({ length: n }, (_, i) => `100644 blob ${blobSha}\tf${i}`).join('\n') + '\n';
  const tree = execFileSync('git', ['mktree'], { cwd: work, env, input: list, encoding: 'utf8' }).trim();
  git('rm', '-r', '-q', '--cached', '--ignore-unmatch', path);
  git('read-tree', `--prefix=${path}/`, tree);
  git('commit', '-q', '-m', message);
}

describe('zforge settle: what an agent makes large or hides', () => {
  it('a record that is a folder of thousands of files takes as many git calls as one of one file', async () => {
    const calls: number[] = [];
    for (const n of [1, 3000]) {
      pushes = [];
      git('checkout', '-q', '-B', `zforge/${ID}`, 'main');
      git('clean', '-qfdx');
      before();
      folderCommit(`${EV}/baseline.json`, n);
      push(150);
      gitCalls = [];
      const out = await settle();
      expect(git('ls-tree', '-r', '--name-only', out, '--', `${EV}/baseline.json`)).toBe('');
      calls.push(gitCalls.length);
    }
    expect(calls[1]).toBe(calls[0]);
    expect(calls[1]).toBeLessThan(60);
  });

  it('reads one page of the activity log: more pushes than that since the job began is doubt', async () => {
    before({ [`${EV}/ai-review.json`]: 'green' });
    commit({ 'src.js': 'two' });
    for (let i = 0; i <= 100; i++) push(150);
    const out = await settle();
    expect(show(out, 'ai-review.json')).toBeNull();
    expect(message(out)).toContain('Zforge-Evidence-Changed: spec.md plan.md ticket.md\n');
  });

  it('does not read a checkpoints.json of the tip that is larger than 5 MiB', async () => {
    const approve = { id: 'pre-design', verdict: 'approve' };
    before({ [`${EV}/checkpoints.json`]: JSON.stringify([approve]) });
    commit({ [`${EV}/checkpoints.json`]: JSON.stringify([{ id: 'post-plan', verdict: 'stop', summary: 'x'.repeat(6 * 1024 * 1024) }]) });
    push(150);
    expect(JSON.parse(show(await settle(), 'checkpoints.json')!)).toEqual([approve]);
  });

  it('a run job: a forged deploy.json goes, back to the one before the job', async () => {
    before({ [`${EV}/deploy.json`]: 'true record' });
    commit({ [`${EV}/deploy.json`]: '{"success":true}' });
    push(150);
    expect(show(await settle(), 'deploy.json')).toBe('true record');
  });

  it('a run job in doubt: deploy.json is removed, so that a deploy is asked for again', async () => {
    before({ [`${EV}/deploy.json`]: '{"success":true}' });
    push(150);
    jobsFail = true;
    expect(show(await settle(), 'deploy.json')).toBeNull();
  });

  it('a deploy job: its deploy.json stays', async () => {
    before();
    commit({ [`${EV}/deploy.json`]: 'written by the deploy job', [`${EV}/baseline.json`]: 'f' });
    push(150);
    expect(show(await settle('deploy'), 'deploy.json')).toBe('written by the deploy job');
  });

  const noRunner = (name: string, conclusion: string): void => {
    jobs = { jobs: [{ name, runner_id: 0, steps: [], conclusion, started_at: at(200) }] };
  };
  const forgedBefore = async (): Promise<void> => {
    before();
    commit({ 'src.js': 'two' });
    commit({}, trailer(await sig('HEAD')));
    push(150);
  };

  it.each([
    ['failed run job', 'run'],
    ['deploy job that failed, as when its environment is rejected', 'deploy'],
  ] as const)('a job with no runner that was not cancelled is doubt (%s)', async (_n, job) => {
    await forgedBefore();
    noRunner(job, 'failure');
    expect(message(await settle(job, '1'))).toContain('Zforge-Verified-Code: none');
  });
});

/** Pushes made after \`from\` and taken off the branch again; the branch ends at \`from\`, as after a rewind. */
function dropped(from: string, subjects: string[], s = 150): string[] {
  const shas = subjects.map((m) => {
    commit({}, m);
    return push(s);
  });
  git('reset', '-q', '--hard', from);
  push(s + 1);
  return shas;
}

describe('zforge settle: a settle commit that is dropped again', () => {
  /** A job that started on the records of a dead job, which nothing has settled yet. */
  async function forgedTip(): Promise<string> {
    before({ [`${EV}/ai-review.json`]: 'forged green', [`${EV}/checkpoints.json`]: '[]' });
    commit({}, trailer(await sig('HEAD')));
    return push(20);
  }
  const SETTLE = `zforge: settle for ${ID}\n\nZforge-Verified-Code: none`;
  const doubted = (out: string): void => {
    expect(message(out)).toContain('Zforge-Evidence-Changed: spec.md plan.md ticket.md\n');
    expect(message(out)).toContain('Zforge-Verified-Code: none');
    expect(show(out, 'ai-review.json')).toBeNull();
  };

  it('rewound away, so that the tip is what the job began on: doubt', async () => {
    const f = await forgedTip();
    dropped(f, [SETTLE]);
    doubted(await settle());
  });

  it('dropped, and the branch went on from there: doubt', async () => {
    const f = await forgedTip();
    dropped(f, [SETTLE, 'agent']);
    commit({ 'note.txt': 'x' });
    push(170);
    doubted(await settle());
  });

  it('an ordinary failed run whose pushes were rewound keeps the trust it had, with one lookup for each', async () => {
    const f = await forgedTip();
    dropped(f, ['one', 'two', `zforge: settle for ${ID} and more`]);
    expect(await settle()).toBe('');
    expect(lookups).toHaveLength(3);
  });

  it('pushes that are still on the branch cost no lookup', async () => {
    await forgedTip();
    commit({ [`${EV}/review.md`]: 'x' });
    push(150);
    commit({ [`${EV}/review.md`]: 'y' });
    push(151);
    expect(await settle()).toBe('');
    expect(lookups).toEqual([]);
  });

  it('a commit that cannot be read is doubt', async () => {
    const f = await forgedTip();
    dropped(f, ['one']);
    lookupFails = true;
    doubted(await settle());
  });

  it('looks up at most 30 dropped commits, newest first; more is doubt', async () => {
    const f = await forgedTip();
    dropped(f, Array.from({ length: 30 }, (_, i) => `c${i}`));
    expect(await settle()).toBe('');
    expect(lookups).toHaveLength(30);
    lookups = [];
    const newest = dropped(f, ['more']);
    doubted(await settle());
    expect(lookups).toHaveLength(30);
    expect(lookups[0]).toBe(newest[0]);
  });

  it('pushes from before the job are not looked at', async () => {
    const f = await forgedTip();
    dropped(f, [SETTLE], 40);
    expect(await settle()).toBe('');
    expect(lookups).toEqual([]);
  });
});

/** Runs shell functions of the run job's script on the test repository; \`body\` comes after their definitions. */
function sh(body: string, env_: Record<string, string> = {}): { status: number | null; stderr: string } {
  const script = `set -euo pipefail\nfgit() { git "$@"; }\nID=${ID}\nBASE_SHA=${base}\n${RECORD_FUNCTIONS}\n${body}\n`;
  const r = spawnSync('bash', ['-c', script], { cwd: work, env: { ...env, ...env_ }, encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr };
}

describe('settle_only, the run job\'s reading of a settle commit', () => {
  const only = (lines: string[]): boolean => {
    const from = git('rev-parse', 'HEAD');
    write({});
    execFileSync('git', ['commit', '-q', '--allow-empty', '-F', '-'], { cwd: work, env, input: `zforge: settle for ${ID}\n\n${lines.join('\n')}\n` });
    return sh(`settle_only ${from} HEAD`).status === 0;
  };
  const real = `Zforge-Verified-Code: ${'a'.repeat(64)}`;

  it('accepts only lines that take trust away', () => {
    before();
    expect(only(['Zforge-Verified-Code: none'])).toBe(true);
    expect(only([real])).toBe(false);
  });

  it.each([1, 5000])('refuses %d forged lines', (n) => {
    before();
    expect(only(Array<string>(n).fill(real))).toBe(false);
    expect(only(['Zforge-Verified-Code: none', ...Array<string>(n).fill(real)])).toBe(false);
  });

  it('leaves out what is under a commit it is told to leave out (the marker merge of a solved conflict)', () => {
    before();
    const from = git('rev-parse', 'HEAD');
    expect(only([real])).toBe(false);
    const marker = git('rev-parse', 'HEAD');
    expect(only(['Zforge-Verified-Code: none'])).toBe(true);
    expect(sh(`settle_only ${from} HEAD`).status).not.toBe(0);
    expect(sh(`settle_only ${from} HEAD ${marker}`).status).toBe(0);
  });
});

describe('settled_record, the run job\'s side of the race', () => {
  /** Runs it with a stub for \`settle --held\` that notes what it was given; returns the status and those notes. */
  function record(since: string, more = ''): { status: number | null; given: string[] } {
    const dir = mkdtempSync(join(tmpdir(), 'rec-'));
    writeFileSync(join(dir, 'ai-review.json'), 'held');
    const r = sh(`EV="${dir}" RUNS="${dir}"
tcli() { local was="" left=""; while [ $# -gt 0 ]; do case "$1" in --was) was="$2" ;; --left) left="$2" ;; esac; shift; done
  printf '%s|%s\\n' "$(cat "$was")" "$(cat "$left" 2> /dev/null || echo -)" >> "${dir}/log"; }
${more}
mkdir -p "${EV}" && printf held > "${EV}/ai-review.json" && EV="${EV}"
settled_record HEAD || exit 1`, { ZFORGE_CHANGE_START_TIP: since });
    const log = existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').split('\n').filter(Boolean) : [];
    rmSync(dir, { recursive: true, force: true });
    return { status: r.status, given: log };
  }
  const at_ = (v: string, m = 'c'): string => commit({ [`${EV}/ai-review.json`]: v }, m);

  it('compares with the record at the commit the job started on, not with the parent of the settle commit', () => {
    const start = at_('at start');
    at_('put there by the agent');
    at_('left', `zforge: settle for ${ID}`);
    expect(record(start)).toEqual({ status: 0, given: ['at start|left'] });
  });

  it.each(['', 'f'.repeat(40)])('a start tip that is not known (\'%s\'): the held record counts as removed by it', (since) => {
    at_('at start');
    at_('left', `zforge: settle for ${ID}`);
    expect(record(since)).toEqual({ status: 0, given: ['held|-'] });
  });

  it('no settle commit since the start: nothing is done', () => {
    at_('left', `zforge: settle for ${ID}`);
    expect(record(at_('at start'))).toEqual({ status: 0, given: [] });
  });

  it('a git log that fails fails the persist', () => {
    const start = at_('at start');
    expect(record(start, 'fgit() { [ "$1" != log ] || return 128; git "$@"; }').status).toBe(1);
  });
});

describe('zforge settle --held: the records a job holds from before a settle commit', () => {
  /** Runs it on three files; returns what is left of the held one (null: removed). */
  async function held(name: string, mine: unknown, was: unknown, left: unknown): Promise<unknown> {
    const dir = mkdtempSync(join(tmpdir(), 'held-'));
    const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));
    writeFileSync(join(dir, name), text(mine));
    writeFileSync(join(dir, 'was'), text(was));
    if (left !== null) writeFileSync(join(dir, 'left'), text(left));
    expect(await settleCmd(['--held', join(dir, name), '--was', join(dir, 'was'), '--left', join(dir, 'left')], run, {})).toBe(0);
    const out = existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : null;
    rmSync(dir, { recursive: true, force: true });
    if (out === null) return null;
    try {
      return JSON.parse(out) as unknown;
    } catch {
      return out;
    }
  }
  const answer = (text: string): unknown => ({ login: 'a', at: at(1), text, fingerprint: 'f' });

  it('takes an entry that stood under the settle commit and that settle did not leave; its own stay; none is added', async () => {
    const forged = { q1: answer('forged'), q2: answer('same') };
    expect(await held('ai-review-decisions.json', { ...forged, q3: answer('mine') }, forged, { q2: answer('same'), q4: answer('not mine to add') }))
      .toEqual({ q2: answer('same'), q3: answer('mine') });
    expect(await held('ai-review-replies.json', forged, forged, null)).toEqual({});
  });

  it('a settle commit of the agent\'s own gives it nothing', async () => {
    const mine = { q1: answer('true') };
    // It holds what the job holds, and leaves what the agent likes.
    expect(await held('ai-review-decisions.json', mine, mine, { q1: answer('forged'), q9: answer('forged') })).toEqual({});
    expect(await held('baseline.json', 'held', 'held', 'forged')).toBeNull();
    expect(await held('network.json', 'held', 'held', 'held')).toBe('held');
  });

  it('posts: only ids and hashes go', async () => {
    const posts = (r: number[]): unknown => ({ reviews: r, comments: [], issueComments: [], bodies: [] });
    expect(await held('ai-review-posted.json', posts([1, 2, 3]), posts([1, 2]), posts([1, 7]))).toEqual(posts([1, 3]));
  });

  it('checkpoints: an approval of the dead job goes, a STOP never', async () => {
    const approve = { id: 'pre-done', verdict: 'approve', at: at(1) };
    const stop = { id: 'post-plan', verdict: 'stop', at: at(2) };
    const own = { id: 'pre-design', verdict: 'approve', at: at(3) };
    expect(await held('checkpoints.json', [approve, stop, own], [approve, stop], [])).toEqual([stop, own]);
  });

  it('the review record: not green, for no code; history and open findings stay, closings by word of someone are undone', async () => {
    const open = { id: 'a', status: 'open' };
    const fixed = { id: 'b', status: 'fixed', closedBy: 'fix' };
    const dismissed = { id: 'c', status: 'accepted', closedBy: 'dismissed', closedRound: 2, dismissed: { login: 'x' } };
    const rejected = { id: 'd', status: 'fixed', closedBy: 'not-confirmed', secondLook: { verdict: 'rejected' } };
    const trusted = { id: 'e', status: 'accepted', closedBy: 'reply' };
    const rec = { at: at(1), codeSig: 's', green: true, restarts: 0, history: [1, 2], findings: [open, fixed, dismissed], bodyOnly: [rejected, trusted], dismissReadTo: 9 };
    const left = { at: at(0), restarts: 2, findings: [], bodyOnly: [trusted], dismissReadTo: 4 };
    const { dismissReadTo: _read, ...unread } = rec;
    // Nothing is taken from what was left (restarts, the mark of the comments read): anyone can write such a commit.
    expect(await held('ai-review.json', rec, rec, left)).toStrictEqual({
      ...unread, codeSig: 'none', green: false,
      findings: [open, fixed, { id: 'c', status: 'open' }], bodyOnly: [{ id: 'd', status: 'open' }, trusted],
    });
    // Nothing opened again: the comments that were read stay read.
    expect(await held('ai-review.json', { ...rec, findings: [open], bodyOnly: [] }, rec, left)).toMatchObject({ dismissReadTo: 9, restarts: 0 });
    // Removed by the settle commit: the same, with nothing to lean on.
    const gone = (await held('ai-review.json', rec, rec, null)) as Record<string, unknown>;
    expect(gone).toMatchObject({ green: false, codeSig: 'none', history: [1, 2], restarts: 0 });
    expect(gone).not.toHaveProperty('dismissReadTo');
    // A round this job made itself stays as it is.
    const own = { ...rec, at: at(5) };
    expect(await held('ai-review.json', own, rec, null)).toEqual(own);
  });
});

describe('what src/review makes of a record settle --held changed', () => {
  it('it is still a record, and a full review of the code is due', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'held-'));
    const rec = { round: 2, codeSig: 'abc', at: at(1), depth: 'balanced', restarts: 1, findings: [], bodyOnly: [], e2e: { passed: 0, failed: 0 }, green: true, history: [] };
    writeFileSync(join(dir, 'ai-review.json'), JSON.stringify(rec));
    writeFileSync(join(dir, 'was'), JSON.stringify(rec));
    await settleCmd(['--held', join(dir, 'ai-review.json'), '--was', join(dir, 'was'), '--left', join(dir, 'none')], run, {});
    const now = readReviewRecord(dir)!;
    rmSync(dir, { recursive: true, force: true });
    expect(now).toMatchObject({ round: 2, restarts: 1 });
    expect(aiReviewFactsOf(now, {}, {}, 'abc')).toMatchObject({ reviewedCode: false, green: false, paused: false });
  });
});

describe('zforge settle and the record of the checks', () => {
  const record = (o: Partial<ChecksRecord>): string => checksText({
    version: 1, codeSig: 'c', tip: 'b'.repeat(40), base: 'a'.repeat(40), fixRounds: 0, restarts: 0, readTo: 7, parts: {}, bases: {}, switched: { comments: [], more: 0, rules: [] }, ...o,
  });
  const after = async (): Promise<ChecksRecord | null> => {
    const text = show(await settle(), 'checks.json');
    return text === null ? null : parseChecksRecord(text);
  };

  it('puts it back as it was, and removes one that spent nothing', async () => {
    before({ [`${EV}/checks.json`]: 'old checks' });
    commit({ [`${EV}/checks.json`]: 'forged' });
    push(150);
    expect(show(await settle(), 'checks.json')).toBe('old checks');
  });

  it('keeps the higher count of fix rounds and of restarts', async () => {
    before({ [`${EV}/checks.json`]: record({ fixRounds: 1 }) });
    commit({ [`${EV}/checks.json`]: record({ fixRounds: 2, readTo: 99 }) });
    commit({ [`${EV}/checks.json`]: record({ restarts: 2 }) });
    push(150);
    expect(await after()).toEqual(JSON.parse(record({ fixRounds: 2, restarts: 2 })));
  });

  it('with no record before, leaves one that is for no code and holds the counts', async () => {
    before();
    commit({ [`${EV}/checks.json`]: record({ fixRounds: 1, restarts: 1 }) });
    push(150);
    expect(await after()).toMatchObject({ codeSig: '', fixRounds: 1, restarts: 1, readTo: 0, parts: {} });
  });
});
