/** Part 1 of the changes that meet, the look before a deploy: `zforge numbers deploy` and `deploy-waiting` against real repositories and a fake gh. */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEPLOY_CHECK_SCRIPT, deployStepScript, PRELUDE_CORE } from '../src/ci/script.js';
import { deployWaitingCmd } from '../src/cli/deploy-waiting.js';
import { numbersDeployCommand } from '../src/cli/numbers.js';
import { freshFixture } from './helpers/fresh-fixture.js';

const RULE = `numberedFiles:\n  - files: ['migrations/*.sql']\n`;
const CODE = 'c'.repeat(64);
let dir: string;
let origin: string;
let work: string;
let fr: string;
let saved: NodeJS.ProcessEnv;

const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
const run = (args: string[], cwd = work): string => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function commit(files: Record<string, string | null>, message = 'x'): string {
  for (const [path, content] of Object.entries(files)) {
    const file = join(work, path);
    if (content === null) rmSync(file);
    else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
  run(['add', '-A']);
  run(['commit', '-q', '--allow-empty', '-m', message]);
  return run(['rev-parse', 'HEAD']);
}
const on = (branch: string, from = 'main'): void => void run(['switch', '-q', '-C', branch, from]);
const tip = (branch = 'zforge/issue-1'): string => run(['rev-parse', `refs/heads/${branch}`]);
const sync = (): void => void run(['push', '-q', '--force', origin, 'refs/heads/*:refs/heads/*']);
const there = (args: string[]): string => run(args, origin);
const remoteTip = (): string => there(['rev-parse', 'refs/heads/zforge/issue-1']);
const began = (): void => void commit({}, `zforge: deploy for issue-1\n\nZforge-Deploy-Began: ${run(['rev-parse', 'HEAD'])}`);

const gh = (name: string, value: unknown): void => writeFileSync(join(dir, name), JSON.stringify(value));
const said = (): string[] => (existsSync(join(dir, 'comments.json')) ? (JSON.parse(readFileSync(join(dir, 'comments.json'), 'utf8')) as { body: string }[]).map((c) => c.body) : []);
const calls = (): string => (existsSync(join(dir, 'gh.log')) ? readFileSync(join(dir, 'gh.log'), 'utf8') : '');
const otherPr = (branch: string): object => ({ number: 8, head: { ref: branch, sha: 'a'.repeat(40), repo: { full_name: 'o/r' } } });

const FAKE_GH = `#!/usr/bin/env node
const fs = require('fs');
const D = process.env.FAKE_GH_DIR;
const a = process.argv.slice(2);
fs.appendFileSync(D + '/gh.log', a.join(' ').split('\\n')[0] + '\\n');
const read = (f, d) => (fs.existsSync(D + '/' + f) ? fs.readFileSync(D + '/' + f, 'utf8') : d);
const out = (v) => process.stdout.write(JSON.stringify(v));
if (a[0] === 'api' && a[1].startsWith('repos/o/r/pulls?state=open')) {
  if (fs.existsSync(D + '/pulls-fail')) process.exit(1);
  process.stdout.write('[' + read('pulls.json', '[]') + ']');
} else if (a[0] === 'api' && a[1].startsWith('repos/o/r/pulls?head=')) out([[{ number: 7, state: 'open', merged_at: null, head: { sha: 'a'.repeat(40), repo: { full_name: 'o/r' } }, base: { ref: 'main' } }]]);
else if (a[0] === 'api' && a[1] === 'repos/o/r/pulls/7') out({ body: '' });
else if (a[0] === 'api' && a[1].startsWith('repos/o/r/git/ref/')) out({ object: { sha: 'd'.repeat(40) } });
else if (a[0] === 'api' && a[1].startsWith('repos/o/r/git/trees/')) out({ truncated: false, tree: [] });
else if (a[0] === 'api' && a[1].includes('/actions/')) out({ workflow_runs: [] });
else if (a[0] === 'api' && a[1] === 'repos/o/r/issues/7/comments') process.stdout.write('[' + read('comments.json', '[]') + ']');
else if (a[0] === 'pr' && a[1] === 'comment') {
  const all = JSON.parse(read('comments.json', '[]'));
  all.push({ id: 1000 + all.length, body: a[a.indexOf('--body') + 1], user: { login: 'github-actions[bot]', type: 'Bot' }, created_at: '2026-01-03T00:00:00Z' });
  fs.writeFileSync(D + '/comments.json', JSON.stringify(all));
} else process.exit(1);
`;

async function cli(command: (argv: string[]) => Promise<number>, argv: string[]): Promise<string> {
  let out = '';
  const real = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  try {
    expect(await command(argv)).toBe(0);
  } finally {
    process.stdout.write = real;
  }
  return out.trim();
}

const config = (extra = RULE): string => {
  const file = freshFixture(dir);
  writeFileSync(file, `${readFileSync(file, 'utf8')}${extra}`);
  return file;
};
const argv = (o: { rules?: string; tip?: string } = {}): string[] => [
  '--git-dir', fr, '--tip', o.tip ?? remoteTip(), '--change', 'issue-1', '--default-branch', 'main', '--repo', 'o/r', '--pr', '7', '--config', config(o.rules),
];
/** The workflow's fresh repository, anew as fetch_tip makes it. */
function fresh(): void {
  rmSync(fr, { recursive: true, force: true });
  run(['init', '-q', '--bare', fr], dir);
}
async function deploy(o: { rules?: string } = {}): Promise<string> {
  sync();
  fresh();
  return cli(numbersDeployCommand, argv(o));
}
const waiting = async (rules = RULE): Promise<string> => {
  sync();
  return cli(deployWaitingCmd, ['--repo', 'o/r', '--run', '9', '--change', 'issue-1', '--code', CODE, '--default-branch', 'main', '--config', config(rules)]);
};

/** issue-1 adds 017; `main` gets `file` afterwards. */
function meet(file = 'migrations/016_z.txt'): void {
  on('zforge/issue-1');
  commit({ 'migrations/017_b.sql': 'b\n' });
  run(['switch', '-q', 'main']);
  commit({ [file]: 'm\n' });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zf-numbers-deploy-'));
  origin = join(dir, 'o', 'r.git');
  work = join(dir, 'work');
  fr = join(dir, 'fr.git');
  run(['init', '-q', '--bare', '-b', 'main', origin], dir);
  run(['init', '-q', '-b', 'main', work], dir);
  commit({ 'migrations/016_a.sql': 'a\n', 'readme.md': 'hello\n' });
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'gh'), FAKE_GH);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  saved = { ...process.env };
  process.env['FAKE_GH_DIR'] = dir;
  process.env['PATH'] = `${join(dir, 'bin')}${delimiter}${process.env['PATH']}`;
  process.env['GITHUB_SERVER_URL'] = `file://${dir}`;
  delete process.env['ZFORGE_GH'];
});
afterEach(() => {
  process.env = saved;
  rmSync(dir, { recursive: true, force: true });
});

describe('numbers deploy', { timeout: 60_000 }, () => {
  it('a free number: the record is pushed on the tip with the same code; a second job says began again', async () => {
    meet();
    const first = tip();
    const r = await deploy();
    const c = remoteTip();
    expect(r).toBe(`began ${c}`);
    expect(there(['log', '-1', '--format=%P', c])).toBe(first);
    expect(there(['rev-parse', `${c}^{tree}`])).toBe(there(['rev-parse', `${first}^{tree}`]));
    expect(there(['log', '-1', '--format=%B', c])).toContain(`Zforge-Deploy-Began: ${first}`);
    expect(said()).toEqual([]);
    run(['switch', '-q', 'zforge/issue-1']);
    run(['fetch', '-q', origin, 'zforge/issue-1']);
    run(['merge', '-q', '--ff-only', 'FETCH_HEAD']);
    expect(await deploy()).toBe(`began ${remoteTip()}`);
    expect(there(['log', '-1', '--format=%P', remoteTip()])).toBe(c);
    expect(said()).toEqual([]);
  });

  it('without the setting or without a numbered file of its own: none, and no call to GitHub', async () => {
    meet();
    expect(await deploy({ rules: '' })).toBe('none');
    on('zforge/issue-1');
    commit({ 'src/x.js': 'x\n' });
    expect(await deploy()).toBe('none');
    expect(calls()).toBe('');
    expect(remoteTip()).toBe(tip());
  });

  it.each([
    ['a number that main has by now', (): void => meet('migrations/017_m.sql')],
    ['a number lower than what main has by now', (): void => meet('migrations/018_m.sql')],
    ['a number of a begun deploy of another change', (): void => {
      on('zforge/issue-2');
      commit({ 'migrations/017_o.sql': 'o\n' });
      began();
      meet();
      gh('pulls.json', [otherPr('zforge/issue-2')]);
    }],
  ])('%s: stop, nothing pushed, one comment that asks for an update', async (_name, make) => {
    make();
    expect(await deploy()).toBe('stop');
    expect(await deploy()).toBe('stop');
    expect(remoteTip()).toBe(tip());
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain(`<!-- zforge:numbers-update ${tip()} -->`);
  });

  it('a stranger who wrote the marker first does not hide the reason', async () => {
    meet('migrations/017_m.sql');
    gh('comments.json', [{ id: 5, body: `<!-- zforge:numbers-update ${tip()} -->`, user: { login: 'mallory' }, created_at: '2026-01-01T00:00:00Z' }]);
    expect(await deploy()).toBe('stop');
    expect(said()).toHaveLength(2);
    expect(await deploy()).toBe('stop');
    expect(said()).toHaveLength(2);
  });

  it('a deployed file that an agent renamed: the question', async () => {
    on('zforge/issue-1');
    commit({ 'migrations/017_b.sql': 'b\n' });
    began();
    run(['mv', 'migrations/017_b.sql', 'migrations/019_b.sql']);
    commit({}, 'moved');
    expect(await deploy()).toBe('stop');
    expect(remoteTip()).toBe(tip());
    expect(said()[0]).toContain('<!-- zforge:numbers-ask ');
    expect(said()[0]).toContain('migrations/017_b.sql is gone');
  });

  it('a refused push fails: nothing is deployed', async () => {
    meet();
    sync();
    const old = remoteTip();
    run(['switch', '-q', 'zforge/issue-1']);
    commit({ 'src/more.js': 'x\n' });
    sync();
    fresh();
    await expect(numbersDeployCommand(argv({ tip: old }))).rejects.toThrow();
    writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fresh();
    await expect(numbersDeployCommand(argv())).rejects.toThrow('push');
    expect(remoteTip()).toBe(tip());
  });

  it('an unreadable list of pull requests fails', async () => {
    meet();
    sync();
    fresh();
    writeFileSync(join(dir, 'pulls-fail'), '');
    await expect(numbersDeployCommand(argv())).rejects.toThrow();
    expect(remoteTip()).toBe(tip());
  });

  it('a deploy of another change with the same number that began between the two looks: stop', async () => {
    on('zforge/issue-2');
    commit({ 'migrations/017_o.sql': 'o\n' });
    sync();
    began();
    const theirs = tip('zforge/issue-2');
    run(['push', '-q', origin, `${theirs}:refs/heads/held`]);
    run(['reset', '-q', '--hard', 'HEAD~1']);
    meet();
    gh('pulls.json', [otherPr('zforge/issue-2')]);
    sync();
    // The other job pushes its record right after this one's.
    writeFileSync(join(origin, 'hooks', 'post-receive'), `#!/bin/sh\ngit update-ref refs/heads/zforge/issue-2 ${theirs}\n`, { mode: 0o755 });
    fresh();
    expect(await cli(numbersDeployCommand, argv())).toBe('stop');
    expect(there(['log', '-1', '--format=%s', remoteTip()])).toBe('zforge: deploy for issue-1');
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain('<!-- zforge:numbers-ask ');
  });
});

describe('deploy-waiting with numbered files', { timeout: 60_000 }, () => {
  it('a late number: ask=no and one comment', async () => {
    meet('migrations/018_m.sql');
    expect(await waiting()).toContain('ask=no');
    expect(await waiting()).toContain('ask=no');
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain('<!-- zforge:numbers-update ');
    expect(remoteTip()).toBe(tip());
  });

  it('a free number: ask=yes, nothing pushed', async () => {
    meet();
    expect(await waiting()).toBe('ask=yes');
    expect(remoteTip()).toBe(tip());
    expect(said()).toEqual([]);
  });

  it('a read that fails: ask=yes with a warning', async () => {
    meet('migrations/018_m.sql');
    writeFileSync(join(dir, 'pulls-fail'), '');
    const r = await waiting();
    expect(r).toContain('::warning::the numbers of its files could not be checked');
    expect(r).toMatch(/ask=yes$/);
    rmSync(join(dir, 'pulls-fail'));
    process.env['GITHUB_SERVER_URL'] = `file://${dir}/nowhere`;
    expect(await waiting()).toMatch(/ask=yes$/);
  });

  it('without the setting no new call', async () => {
    meet('migrations/018_m.sql');
    process.env['GITHUB_SERVER_URL'] = `file://${dir}/nowhere`;
    expect(await waiting('')).toBe('ask=yes');
    expect(calls()).not.toContain('pulls?state=open');
  });
});

describe('the workflow before a deploy', () => {
  it.each([false, true])('checks the deploy, then the numbers, then opens the network (network %s)', (net) => {
    const script = deployStepScript([], null, false, net);
    const at = ['tcli deploy --change "$ID" --check-only', '\nnumbers_begin || exit 1\n', ...(net ? ['\nnet_open_for_deploy\n'] : []), 'tcli deploy --change "$ID" --checked']
      .map((s) => script.indexOf(s));
    expect(at.every((i) => i > 0), String(at)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it('the prelude has numbers_begin, and the check before a person is asked gets the config', () => {
    expect(PRELUDE_CORE).toContain('tcli numbers deploy --git-dir "$FR" --tip "$DEPLOY_TIP"');
    expect(DEPLOY_CHECK_SCRIPT).toContain('--config "$RUNNER_TEMP/zforge.yaml"');
  });
});
