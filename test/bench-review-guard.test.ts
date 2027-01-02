// Review 13 (H4, L1, L3, L4) and the CI workflow of the known-bug set: the agent's own account, the probe, the paid guard,
// the result files, the workflow file. Tests marked "(root only ...)" run when this process is root and the account
// `ubuntu` (or REVIEW_BENCH_TEST_AGENT_USER) exists; otherwise their title says they did not run and they pass without a check.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { checkRealClaude, dryCheck, establishIsolation, nodeFor, reviewBinFor } from './bench/review/guard.js';
import { agentAccount, agentSpawn, flagJsonText, handOver, isolationText, openForAgent, ptraceScope, probePaths, runProbe, SAME_USER_NOTE, takeBack } from './bench/review/isolation.js';
import { reviewBinFor as reviewBinForViaRecord } from './bench/review/record.js';
import { readRunResult } from './bench/budget.js';
import { agentPath, keepResult, scrubRepo, trustedEnv } from './bench/review/run-case.js';

const TEST_USER = process.env['REVIEW_BENCH_TEST_AGENT_USER'] ?? 'ubuntu';
const accountThere = spawnSync('getent', ['passwd', TEST_USER]).status === 0;
const CAN = process.getuid?.() === 0 && accountThere;
/** A test that needs root and the account: when it cannot run, the title says so and the body does nothing. */
const rootIt = (title: string, fn: () => void | Promise<void>, ms = 60_000): void => {
  it(CAN ? `(root only) ${title}` : `(root only: NOT RUN, this process is not root or ${TEST_USER} does not exist) ${title}`, async () => {
    if (!CAN) return;
    await fn();
  }, ms);
};

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'guard-test-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) {
    spawnSync('chmod', ['-R', 'u+rwX', d]);
    rmSync(d, { recursive: true, force: true });
  }
});

/** A set folder as the probe sees one: keys, fixtures, cases with one case.json. `open` makes it readable by everyone. */
function fakeSet(open: boolean): string {
  const root = tmp();
  const set = join(root, 'set');
  for (const p of ['keys', 'fixtures', 'cases/c01']) mkdirSync(join(set, p), { recursive: true });
  writeFileSync(join(set, 'keys/c01.json'), '{"note":"the answer"}');
  writeFileSync(join(set, 'fixtures/c01.json'), '{}');
  writeFileSync(join(set, 'cases/c01/case.json'), '{}');
  spawnSync('chmod', ['-R', open ? 'a+rX' : 'go-rwx', root]);
  if (open) chmodSync(root, 0o755);
  return set;
}
const binDir = (): string => tmp();

describe('the paid guard moved to guard.ts (L4)', () => {
  it('record.ts still exports the same reviewBinFor', () => {
    expect(reviewBinForViaRecord).toBe(reviewBinFor);
    expect(reviewBinFor({ BENCH_STUB: '1' })).toEqual({ kind: 'stub' });
  });
  it('REVIEW_BENCH_REAL_CLAUDE must be an existing executable regular file, links resolved', () => {
    const d = tmp();
    const exe = join(d, 'claude');
    writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
    const plain = join(d, 'plain');
    writeFileSync(plain, 'x', { mode: 0o644 });
    mkdirSync(join(d, 'folder'));
    symlinkSync(exe, join(d, 'link'));
    symlinkSync(join(d, 'folder'), join(d, 'linkdir'));
    symlinkSync(join(d, 'nowhere'), join(d, 'dangling'));
    expect(checkRealClaude(join(d, 'link'))).toBe(realpathSync(exe)); // the resolved path
    expect(() => checkRealClaude('claude')).toThrow(/absolute path/);
    expect(() => checkRealClaude(join(d, 'missing'))).toThrow(/does not exist/);
    expect(() => checkRealClaude(join(d, 'dangling'))).toThrow(/does not exist/);
    expect(() => checkRealClaude(join(d, 'folder'))).toThrow(/not a regular file/);
    expect(() => checkRealClaude(join(d, 'linkdir'))).toThrow(/not a regular file/);
    // A file with no execute bit at all.
    expect(() => checkRealClaude(plain)).toThrow(/not executable/); // access(X_OK) is false for root too when no bit is set
  });
  rootIt('the agent account must be able to execute it: a file in a folder only the runner can enter is refused', () => {
    const d = tmp(); // mode 0700, owned by root: the account cannot get in
    const exe = join(d, 'claude');
    writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
    const acct = agentAccount(TEST_USER);
    expect(() => checkRealClaude(exe, acct)).toThrow(new RegExp(`${TEST_USER} cannot execute`));
    chmodSync(d, 0o755);
    expect(checkRealClaude(exe, acct)).toBe(exe);
  });
  it('a paid pass without REVIEW_BENCH_AGENT_USER is refused unless REVIEW_BENCH_SAME_USER_OK=1; a stub pass is not', () => {
    const real = { kind: 'real', bin: '/x', credential: 'ANTHROPIC_API_KEY', ceilingUsd: 3, model: 'm' } as const;
    const o = { binDir: binDir(), paths: [], control: '/nonexistent' };
    expect(() => establishIsolation({}, real, o)).toThrow(/REVIEW_BENCH_AGENT_USER/);
    expect(() => establishIsolation({ REVIEW_BENCH_SAME_USER_OK: '0' }, real, o)).toThrow(/REVIEW_BENCH_AGENT_USER/);
    expect(establishIsolation({ REVIEW_BENCH_SAME_USER_OK: '1' }, real, o)).toEqual({ account: null, probe: null, sameUser: true, dedicated: false });
    expect(establishIsolation({}, { kind: 'stub' }, o)).toEqual({ account: null, probe: null, sameUser: false, dedicated: false });
  });
  it('(M4) a paid pass with an agent account needs REVIEW_BENCH_AGENT_USER_DEDICATED=1 (or no account and SAME_USER_OK); a stub pass does not', () => {
    const real = { kind: 'real', bin: '/x', credential: 'ANTHROPIC_API_KEY', ceilingUsd: 3, model: 'm' } as const;
    const o = { binDir: binDir(), paths: [], control: '/nonexistent' };
    expect(() => establishIsolation({ REVIEW_BENCH_AGENT_USER: TEST_USER }, real, o)).toThrow(/REVIEW_BENCH_AGENT_USER_DEDICATED=1/);
    expect(() => establishIsolation({ REVIEW_BENCH_AGENT_USER: TEST_USER, REVIEW_BENCH_AGENT_USER_DEDICATED: '0' }, real, o)).toThrow(/REVIEW_BENCH_AGENT_USER_DEDICATED=1/);
    expect(establishIsolation({}, { kind: 'stub' }, o).dedicated).toBe(false);
    // The dry check reports instead of refusing: with an account it can switch to (root, or a runner with passwordless sudo,
    // such as a hosted runner) it prints "a paid pass would be refused"; a runner that is not root and has no passwordless
    // sudo is refused earlier by agentAccount (its own message). Either is right, so the test accepts exactly these two.
    const dry = (): string => dryCheck({ REVIEW_BENCH_AGENT_USER: 'nobody' }, { binDir: binDir(), paths: [], control: '' }).join('\n');
    let text: string;
    try { text = dry(); } catch (e) { text = (e as Error).message; }
    expect(text).toMatch(/a paid pass would be refused|sudo -n -u nobody/);
  });
  it('the same-user note and the files that carry it', () => {
    expect(SAME_USER_NOTE).toContain("keys were readable by the agent's account");
    expect(isolationText({ account: null, probe: null })).toContain("keys were readable by the agent's account");
    const flagged = JSON.parse(flagJsonText('{"case":"c01"}\n', SAME_USER_NOTE)) as Record<string, string>;
    expect(Object.keys(flagged)).toEqual(['isolation', 'case']);
    expect(flagged['isolation']).toContain("keys were readable by the agent's account");
  });
  it('an account that is not one, root, or the runner\'s own is refused', () => {
    expect(() => agentAccount('no such user')).toThrow(/not an account name/);
    expect(() => agentAccount('nosuchuser-zz9')).toThrow(/not an account on this machine/);
    expect(() => agentAccount('root')).toThrow(/must not be root/);
    const me = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
    if (process.getuid?.() !== 0) expect(() => agentAccount(me)).toThrow(/runner's own account/);
  });
  it('the dry check without an account says what a paid pass would do', () => {
    expect(dryCheck({}, { binDir: binDir(), paths: [], control: '' }).join('\n')).toContain('a paid pass would be refused');
    expect(dryCheck({ REVIEW_BENCH_SAME_USER_OK: '1' }, { binDir: binDir(), paths: [], control: '' }).join('\n')).toContain('keys were readable');
  });
});

describe('the probe and the account (H4)', () => {
  rootIt('the probe passes for a set the account cannot enter, and names the path when it can read one', () => {
    const acct = agentAccount(TEST_USER);
    const bin = binDir();
    const closed = fakeSet(false);
    const control = join(bin, 'probe-agent.mjs');
    const ok = runProbe(acct, { binDir: bin, paths: probePaths(closed, [join(closed, '..')]), control });
    expect(ok, JSON.stringify(ok)).toMatchObject({ ok: true, uid: acct.uid, readable: [] });
    const open = fakeSet(true);
    const bad = runProbe(acct, { binDir: bin, paths: probePaths(open, []), control });
    expect(bad.ok).toBe(false);
    expect(bad.problem).toContain(join(open, 'keys'));
    expect(bad.readable.join(' ')).toContain(join(open, 'cases/c01/case.json'));
    // The refusal of a pass: establishIsolation throws with the path, before any run.
    expect(() => establishIsolation({ REVIEW_BENCH_AGENT_USER: TEST_USER, BENCH_STUB: '1' }, { kind: 'stub' }, { binDir: bin, paths: probePaths(open, []), control })).toThrow(new RegExp(`no run started.*${join(open, 'keys').replace(/[/.]/g, '.')}`));
    // A folder that can be entered but not listed still gives up a file of a known name.
    const half = fakeSet(true);
    chmodSync(join(half, 'keys'), 0o711);
    expect(runProbe(acct, { binDir: bin, paths: [join(half, 'keys')], control }).readable.join(' ')).toContain('c01.json');
  });
  rootIt('(M-C) the probe tries to write the tools: node, the real claude and every folder above them; a writable parent (or file, or link target) refuses the pass and names the path; /tmp itself (sticky) does not count', () => {
    const acct = agentAccount(TEST_USER);
    const bin = binDir();
    const control = join(bin, 'probe-agent.mjs');
    const base = tmp();
    chmodSync(base, 0o755);
    const mk = (rel: string): string => { const p = join(base, rel); mkdirSync(p, { recursive: true }); chmodSync(p, 0o755); return p; };
    const tool = (dir: string, name: string): string => { const f = join(dir, name); writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 }); return f; };
    const set = fakeSet(false);
    const paths = probePaths(set, []);
    // The probe also tries this process's own node. A pass starts the runner with the safe copy (ci.sh), but this test runs
    // wherever its node lives (on a hosted runner: the tool cache under the world-writable /opt), so the safe case would
    // fail there for a reason that has nothing to do with the probe. Its own safe copy stands in for it (`node: self`).
    const self = join(mk('safe/self'), 'node');
    copyFileSync(process.execPath, self);
    chmodSync(self, 0o755);
    // Closed: root-owned, 755 all the way up (the sticky /tmp above does not let the account replace what root owns).
    const nodeDir = mk('safe/node');
    const node = tool(nodeDir, 'node');
    const cli = tool(mk('safe/lib'), 'claude');
    const ok = runProbe(acct, { binDir: bin, paths, control, node: self, tools: [node, cli] });
    expect(ok, JSON.stringify(ok)).toMatchObject({ ok: true, writable: [] });
    expect(ok.tools).toEqual(expect.arrayContaining([self, node, cli]));
    // A writable parent of the node.
    chmodSync(nodeDir, 0o777);
    const bad = runProbe(acct, { binDir: bin, paths, control, node: self, tools: [node, cli] });
    expect(bad.ok).toBe(false);
    expect(bad.writable).toEqual([nodeDir]);
    expect(bad.problem).toContain(`can write ${nodeDir}`);
    chmodSync(nodeDir, 0o755);
    // The tool file itself writable.
    chmodSync(cli, 0o666);
    expect(runProbe(acct, { binDir: bin, paths, control, node: self, tools: [node, cli] }).writable).toEqual([cli]);
    chmodSync(cli, 0o755);
    // A link: the target's folder counts (the link path is resolved), and so does the folder the link is in.
    const elsewhere = mk('elsewhere');
    const target = tool(elsewhere, 'claude-real');
    const linkDir = mk('links');
    symlinkSync(target, join(linkDir, 'claude'));
    expect(runProbe(acct, { binDir: bin, paths, control, node: self, tools: [join(linkDir, 'claude')] }).ok).toBe(true);
    chmodSync(elsewhere, 0o777);
    expect(runProbe(acct, { binDir: bin, paths, control, node: self, tools: [join(linkDir, 'claude')] }).writable).toEqual([elsewhere]);
    chmodSync(elsewhere, 0o755);
    chmodSync(linkDir, 0o777);
    expect(runProbe(acct, { binDir: bin, paths, control, node: self, tools: [join(linkDir, 'claude')] }).writable).toEqual([linkDir]);
    chmodSync(linkDir, 0o755);
    // A folder many levels up.
    chmodSync(base, 0o777);
    expect(runProbe(acct, { binDir: bin, paths, control, node: self, tools: [node] }).writable).toEqual([base]);
    chmodSync(base, 0o755);
    // Without `tools` nothing is tried (the older callers).
    expect(runProbe(acct, { binDir: bin, paths, control, node: self }).tools).toEqual([]);
    // The refusal of a pass: before any run, naming the path; the dry check says the same.
    chmodSync(nodeDir, 0o777);
    expect(() => establishIsolation({ REVIEW_BENCH_AGENT_USER: TEST_USER, BENCH_STUB: '1' }, { kind: 'stub' }, { binDir: bin, paths, control, tools: [node], node: self })).toThrow(new RegExp(`no run started.*can write ${nodeDir.replace(/[/.]/g, '.')}`));
    const dry = dryCheck({ REVIEW_BENCH_AGENT_USER: TEST_USER, REVIEW_BENCH_AGENT_USER_DEDICATED: '1' }, { binDir: bin, paths, control, tools: [node], node: self }).join('\n');
    expect(dry).toMatch(new RegExp(`FAILED: .*can write ${nodeDir.replace(/[/.]/g, '.')}`));
  });
  rootIt('(M-A) in the sudo way the account changes into the working folder itself: a folder handed over to it (which a runner that is not root cannot enter) works, and so does one with a space', () => {
    const acct = agentAccount(TEST_USER, 'sudo');
    const dir = join(tmp(), 'a folder');
    mkdirSync(dir);
    chmodSync(join(dir, '..'), 0o755);
    handOver(acct, [dir]);
    chmodSync(dir, 0o700);
    try {
      const r = agentSpawn(acct, '/bin/pwd', [], { cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: dir, KEPT: 'yes' }, encoding: 'utf8' });
      expect([r.status, String(r.stdout).trim()]).toEqual([0, dir]);
    } finally {
      takeBack(acct, [dir]);
    }
  });
  it('(M-C) REVIEW_BENCH_NODE: not set is this process\'s node; a relative path, a missing file or a folder is refused', () => {
    expect(nodeFor({})).toBe(process.execPath);
    expect(nodeFor({ REVIEW_BENCH_NODE: process.execPath })).toBe(process.execPath);
    expect(() => nodeFor({ REVIEW_BENCH_NODE: 'node' })).toThrow(/absolute/);
    expect(() => nodeFor({ REVIEW_BENCH_NODE: '/nonexistent/node' })).toThrow(/does not exist/);
    expect(() => nodeFor({ REVIEW_BENCH_NODE: tmp() })).toThrow(/not a regular file/);
    expect(agentPath('/var/agent', '/opt/tools/node/node').split(':').slice(0, 2)).toEqual(['/var/agent', '/opt/tools/node']);
  });

  it('(M5) the probe also tries the checkout root, .git, docs and test, then the set', () => {
    const set = fakeSet(false);
    const checkout = join(set, '..');
    expect(probePaths(set, [], checkout).slice(0, 4)).toEqual([checkout, join(checkout, '.git'), join(checkout, 'docs'), join(checkout, 'test')]);
    expect(probePaths(set, []).some((p) => p === join(checkout, 'docs'))).toBe(false);
  });
  rootIt('(M5) an account that can list the checkout root, or only .docs/test of it, refuses the pass naming the path', () => {
    const acct = agentAccount(TEST_USER);
    const bin = binDir();
    const control = join(bin, 'probe-agent.mjs');
    // A checkout whose set is closed but whose root and docs are open: the keys are readable through the other copies.
    const open = tmp();
    mkdirSync(join(open, 'docs'));
    writeFileSync(join(open, 'docs/a.md'), 'x');
    writeFileSync(join(open, 'package.json'), '{}');
    spawnSync('chmod', ['-R', 'a+rX', open]);
    chmodSync(open, 0o755);
    const closedSet = fakeSet(false);
    const bad = runProbe(acct, { binDir: bin, paths: probePaths(closedSet, [], open), control });
    expect(bad.ok).toBe(false);
    expect(bad.problem).toContain(`${open} (listed)`);
    expect(bad.problem).toContain(join(open, 'docs'));
    // A root that cannot be entered passes (the folders below it are then out of reach too).
    chmodSync(open, 0o700);
    expect(runProbe(acct, { binDir: bin, paths: probePaths(closedSet, [], open), control }).ok).toBe(true);
  });
  rootIt('a probe that cannot read its own control file proves nothing', () => {
    const acct = agentAccount(TEST_USER);
    const bin = binDir();
    const r = runProbe(acct, { binDir: bin, paths: [], control: join(tmp(), 'not-there') });
    expect(r.ok).toBe(false);
    expect(r.problem).toMatch(/proves nothing/);
  });
  rootIt('agentSpawn as root (uid and gid) and through sudo -n -u: the account, the env passed by name, nothing else', () => {
    const bin = binDir();
    openForAgent(bin);
    for (const mode of ['root', 'sudo'] as const) {
      const acct = agentAccount(TEST_USER, mode);
      const r = agentSpawn(acct, '/usr/bin/env', [], { cwd: bin, env: { PATH: '/usr/bin:/bin', HOME: bin, KEPT_NAME: 'kept-value' }, encoding: 'utf8' });
      const env = Object.fromEntries(String(r.stdout).split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      expect(env['KEPT_NAME'], mode).toBe('kept-value');
      expect(env['HOME'], mode).toBe(bin);
      expect(env['PATH'], mode).toBe('/usr/bin:/bin');
      expect(Object.keys(env).filter((k) => /SUDO_|ANTHROPIC|^REVIEW/.test(k)), mode).toEqual(mode === 'sudo' ? expect.arrayContaining(['SUDO_COMMAND', 'SUDO_USER', 'SUDO_UID', 'SUDO_GID']) : []);
      const id = agentSpawn(acct, '/usr/bin/id', ['-u'], { cwd: bin, env: { PATH: '/usr/bin:/bin', HOME: bin }, encoding: 'utf8' });
      expect(String(id.stdout).trim(), mode).toBe(String(acct.uid));
    }
  });
  rootIt('the credential value is not on any command line of the sudo form', () => {
    const bin = binDir();
    openForAgent(bin);
    const acct = agentAccount(TEST_USER, 'sudo');
    // The command line of the sudo process, read while it runs: a value passed by --preserve-env never appears in it.
    const r = agentSpawn(acct, '/bin/sh', ['-c', 'cat /proc/$PPID/cmdline | tr "\\0" " "'], { cwd: bin, env: { PATH: '/usr/bin:/bin', HOME: bin, SECRET_NAME: 'very-secret-value' }, encoding: 'utf8' });
    expect(String(r.stdout)).not.toContain('very-secret-value');
    expect(String(r.stdout)).toContain('--preserve-env=SECRET_NAME');
  });
  rootIt('handOver and takeBack: the account owns a folder during the run, the runner after it; a link inside is not followed', () => {
    const d = tmp();
    const sub = join(d, 'repo');
    mkdirSync(sub);
    writeFileSync(join(sub, 'f'), 'x');
    const outside = join(d, 'outside');
    writeFileSync(outside, 'y');
    symlinkSync(outside, join(sub, 'link'));
    const acct = agentAccount(TEST_USER);
    handOver(acct, [sub]);
    expect([lstatSync(sub).uid, lstatSync(join(sub, 'f')).uid, lstatSync(outside).uid]).toEqual([acct.uid, acct.uid, 0]);
    takeBack(acct, [sub]);
    expect([lstatSync(sub).uid, lstatSync(join(sub, 'f')).uid]).toEqual([0, 0]);
  });
});

describe('what the runner starts itself gets a small environment (L3)', () => {
  it('trustedEnv holds PATH, HOME, the locale and the fixed git values; not the credential, not the rest of this environment', () => {
    const before = { a: process.env['ANTHROPIC_API_KEY'], t: process.env['CLAUDE_CODE_OAUTH_TOKEN'], o: process.env['SOME_OTHER_NAME'] };
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-value-1';
    process.env['CLAUDE_CODE_OAUTH_TOKEN'] = 'oauth-value-2';
    process.env['SOME_OTHER_NAME'] = 'other-value-3';
    try {
      const e = trustedEnv();
      expect(Object.keys(e).filter((k) => !k.startsWith('GIT_')).sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH'].filter((k) => k in e || ['HOME', 'PATH'].includes(k)));
      expect(JSON.stringify(e)).not.toMatch(/value-[123]/);
      expect(e['HOME']).not.toBe(process.env['HOME']);
    } finally {
      for (const [k, v] of [['ANTHROPIC_API_KEY', before.a], ['CLAUDE_CODE_OAUTH_TOKEN', before.t], ['SOME_OTHER_NAME', before.o]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('the results kept for the ceiling (L1)', () => {
  it('keepResult keeps total_cost_usd and num_turns and nothing of the run\'s text', () => {
    const d = tmp();
    const kept = tmp();
    const file = join(d, 'run-1.json');
    writeFileSync(file, JSON.stringify({ type: 'result', result: 'the reviewer wrote: the bug is at src/a.ts:3 (final text)', total_cost_usd: 0.42, num_turns: 7, session_id: 's', usage: { input_tokens: 5 } }));
    const out = keepResult(file, kept);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ total_cost_usd: 0.42, num_turns: 7 });
    expect(readFileSync(out, 'utf8')).not.toMatch(/reviewer wrote|src\/a\.ts|session/);
    // The run's stdout of a local run is stream-json: the last result line counts, the rest of the stream is not kept.
    writeFileSync(file, [{ type: 'system', subtype: 'init' }, { type: 'assistant', message: { content: [{ type: 'text', text: 'secret text' }] } }, { type: 'result', subtype: 'success', is_error: false, num_turns: 4, total_cost_usd: 0.17, result: 'final words' }].map((o) => JSON.stringify(o)).join('\n') + '\n');
    expect(readFileSync(keepResult(file, kept), 'utf8')).toBe(JSON.stringify({ total_cost_usd: 0.17, num_turns: 4 }));
    // The models that answered and their token counts are kept; nothing else of the run is.
    const usage = { 'claude-haiku-5-5': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 7, costUSD: 0.01, contextWindow: 200000, webSearchRequests: 3 }, 'a b': { inputTokens: 1 } };
    writeFileSync(file, JSON.stringify({ type: 'result', result: 'the reviewer wrote: final text', total_cost_usd: 0.42, num_turns: 7, modelUsage: usage }));
    const withModels = keepResult(file, kept);
    expect(JSON.parse(readFileSync(withModels, 'utf8'))).toEqual({
      total_cost_usd: 0.42,
      num_turns: 7,
      modelUsage: { 'claude-haiku-5-5': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 7, costUSD: 0.01 } },
    });
    expect(readFileSync(withModels, 'utf8')).not.toMatch(/reviewer wrote|contextWindow|webSearch|a b/);
    expect(readRunResult(readFileSync(withModels, 'utf8')).models).toEqual(readRunResult(readFileSync(file, 'utf8')).models?.filter((m) => m.model === 'claude-haiku-5-5'));
    // An unreadable result keeps nothing, and the pass loop then counts the run's whole share (spentSoFar).
    writeFileSync(file, 'not json at all: the final text');
    expect(readFileSync(keepResult(file, kept), 'utf8')).toBe('{}');
    expect(readFileSync(keepResult(join(d, 'missing.json'), kept), 'utf8')).toBe('{}');
  });
});

describe('the repository after the agent ran (H4)', () => {
  const gitIn = (cwd: string, ...a: string[]): string => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).stdout;
  it('scrubRepo removes what makes git run a program of the agent\'s choosing and does not follow a link', () => {
    const d = tmp();
    const repo = join(d, 'repo');
    mkdirSync(repo);
    gitIn(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x');
    const marker = join(d, 'ran-fsmonitor');
    const hook = join(d, 'hook.sh');
    writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    // What a hostile agent leaves: a config that runs a program on `git status`, a filter, attributes, a hook, an exclude that hides a file.
    writeFileSync(join(repo, '.git/config'), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ${hook}\n[filter "x"]\n\tclean = ${hook}\n`);
    writeFileSync(join(repo, '.git/info/attributes'), 'a.txt filter=x\n');
    writeFileSync(join(repo, '.git/info/exclude'), 'hidden.txt\n');
    writeFileSync(join(repo, '.git/hooks/pre-commit'), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    gitIn(repo, 'update-index', '--assume-unchanged', 'a.txt');
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    writeFileSync(join(repo, 'hidden.txt'), 'h\n');
    rmSync(marker, { force: true }); // the setup's own git calls ran the program once
    scrubRepo(repo);
    const status = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', HOME: d, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).stdout;
    expect(status.split('\n').filter(Boolean).sort()).toEqual([' M a.txt', '?? hidden.txt']); // assume-unchanged and the exclude hid nothing
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(repo, '.git/hooks'))).toBe(false);
    // A link at one of the names is replaced, not written through.
    const target = join(d, 'victim');
    writeFileSync(target, 'precious');
    rmSync(join(repo, '.git/config'));
    symlinkSync(target, join(repo, '.git/config'));
    rmSync(join(repo, '.git/info'), { recursive: true });
    symlinkSync(d, join(repo, '.git/info'));
    scrubRepo(repo);
    expect(readFileSync(target, 'utf8')).toBe('precious');
    expect(existsSync(join(d, 'exclude'))).toBe(false);
    expect(lstatSync(join(repo, '.git/config')).isFile()).toBe(true);
    // A repository whose .git is a link is refused.
    const odd = join(d, 'odd');
    mkdirSync(odd);
    symlinkSync(join(repo, '.git'), join(odd, '.git'));
    expect(() => scrubRepo(odd)).toThrow(/not a folder/);
  });
});

// ---- the workflow file ----
const WF = resolve('.github/workflows/review-bench.yml');
interface Step { id?: string; name?: string; if?: string; uses?: string; run?: string; shell?: string; env?: Record<string, string>; with?: Record<string, string> }
interface Job { if?: string; concurrency?: unknown; needs?: string; permissions?: unknown; 'timeout-minutes'?: number; steps: Step[]; env?: Record<string, string> }
const wf = parse(readFileSync(WF, 'utf8')) as { on: Record<string, any>; permissions: Record<string, string>; concurrency: { group: string; 'cancel-in-progress': boolean }; jobs: Record<string, Job> };
const allSteps = (): { job: string; step: Step }[] => Object.entries(wf.jobs).flatMap(([job, j]) => j.steps.map((step) => ({ job, step })));
const SECRETS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
const secretsIn = (v: unknown): string[] => SECRETS.filter((s) => JSON.stringify(v).includes(`secrets.${s}`));

describe('review-bench CI hardening', () => {
  const ci = readFileSync('.github/review-bench/ci.sh', 'utf8');
  it('the world-writable find uses sudo -n, ptrace_scope is set to 2 only on CI, and the PR head SHA reaches the runner', () => {
    expect(ci).not.toMatch(/\bsudo find /);
    expect(ci).toContain('sudo -n find "$root"');
    expect(ci).toMatch(/GITHUB_ACTIONS:-\}" = true \]; then\n\s+sudo -n sysctl -w kernel\.yama\.ptrace_scope=2/);
    expect(ci).toContain('REVIEW_BENCH_HEAD_SHA');
    for (const j of Object.values(wf.jobs)) expect(j.env?.['HEAD_SHA']).toBe('${{ github.event.pull_request.head.sha }}');
  });
  it('ISOLATION.txt names the ptrace_scope value, and run-group refuses a terminal', () => {
    expect(ptraceScope('/nonexistent/x')).toBe('not readable');
    expect(isolationText({ account: { name: 'a', mode: 'root' } as never, probe: { uid: 5, checked: [], tools: [], unreachable: [], pathDirs: [] } as never, ptrace: '2' })).toContain('kernel.yama.ptrace_scope: 2');
    expect(readFileSync('test/bench/review/run-group.mjs', 'utf8')).toMatch(/if \(process\.stdout\.isTTY\)[\s\S]*process\.exit\(1\)/);
  });
});

describe('.github/workflows/review-bench.yml', () => {
  it('starts only by hand or by one of three labels on a pull request of this repository', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['pull_request', 'workflow_dispatch']);
    expect(wf.on['pull_request'].types).toEqual(['labeled']);
    const inputs = wf.on['workflow_dispatch'].inputs as Record<string, { required?: boolean; default?: string; type?: string; options?: string[] }>;
    expect(Object.keys(inputs).sort()).toEqual(['cases', 'ceiling_usd', 'credential', 'level', 'model', 'trials']);
    expect([inputs['model']!.required, inputs['ceiling_usd']!.required]).toEqual([true, true]);
    expect([inputs['cases']!.default, inputs['trials']!.default, inputs['level']!.default]).toEqual(['all', '1', 'balanced']);
    expect(inputs['credential']).toMatchObject({ type: 'choice', options: ['api-key', 'licence'] });
    // The fork guard is on every job that a pull request starts, and the labels are exact.
    const guard = "github.event.pull_request.head.repo.full_name == github.repository";
    for (const [name, j] of Object.entries(wf.jobs)) {
      const cond = j.if ?? '';
      if (cond.includes('pull_request')) expect(cond, name).toContain(guard);
      expect(cond.includes('workflow_dispatch') || cond.includes(guard), name).toBe(true);
    }
    const labels = Object.values(wf.jobs).flatMap((j) => [...(j.if ?? '').matchAll(/label\.name == '([^']+)'/g)].map((m) => m[1]));
    expect([...new Set(labels)].sort()).toEqual(['review-bench-full', 'review-bench-hard', 'review-bench-pilot']);
  });
  it('the pilot runs 3 cases once, with the API key and then with the licence token; the full pass runs all cases 3 times', () => {
    const j = wf.jobs;
    expect(j['pilot-api-key']!.env).toMatchObject({ CASES: 'c01,c02,c05', TRIALS: '1', MODEL: 'claude-sonnet-5-6', CEILING: '3' });
    expect(j['pilot-licence']!.env).toMatchObject({ CASES: 'c01,c02,c05', TRIALS: '1', MODEL: 'claude-sonnet-5-6', CEILING: '3' });
    expect(j['pilot-licence']!.needs).toBe('pilot-api-key');
    expect(j['pilot-licence']!.if).toMatch(/^!cancelled\(\)/); // after the first, also when it was skipped or failed, never when the run was cancelled (M2)
    for (const j2 of Object.values(wf.jobs)) expect(j2.if ?? '').not.toMatch(/always\(\)/);
    expect(secretsIn(j['pilot-api-key'])).toEqual(['ANTHROPIC_API_KEY']);
    expect(secretsIn(j['pilot-licence'])).toEqual(['CLAUDE_CODE_OAUTH_TOKEN']);
    expect(j['api-key']!.if).toContain("label.name == 'review-bench-full'");
    expect(j['api-key']!.env).toMatchObject({ CASES: expect.stringContaining("'hard'"), CEILING: expect.stringContaining("'78'") });
    expect(j['api-key']!.env).toMatchObject({ CASES: expect.stringContaining("'all'"), TRIALS: expect.stringContaining("'3'"), CEILING: expect.stringContaining("'155'"), MODEL: expect.stringContaining("'claude-sonnet-5-6'") });
    expect(secretsIn(j['api-key'])).toEqual(['ANTHROPIC_API_KEY']);
    expect(secretsIn(j['licence'])).toEqual(['CLAUDE_CODE_OAUTH_TOKEN']);
    expect(j['licence']!.if).toContain("inputs.credential == 'licence'");
  });
  it('the hard label runs only the hard tier with the API key and a ceiling of 78', () => {
    const j = wf.jobs;
    const guard = 'github.event.pull_request.head.repo.full_name == github.repository';
    expect(j['api-key']!.if).toContain("label.name == 'review-bench-hard'");
    expect(j['api-key']!.if).toContain(guard);
    expect(String(j['api-key']!.env?.['CASES'])).toContain("github.event.label.name == 'review-bench-hard' && 'hard'");
    expect(String(j['api-key']!.env?.['CEILING'])).toContain("github.event.label.name == 'review-bench-hard' && '78'");
    for (const [name, job] of Object.entries(j)) if (name !== 'api-key') expect(job.if ?? '', name).not.toContain('review-bench-hard');
    expect(secretsIn(j['api-key'])).toEqual(['ANTHROPIC_API_KEY']);
  });
  it('every run step after the pass step uses the absolute shell (no PATH lookup of what the agent may have written to)', () => {
    for (const [name, j] of Object.entries(wf.jobs)) {
      const at = j.steps.findIndex((s) => s.id === 'pass');
      expect(at, name).toBeGreaterThan(-1);
      const later = j.steps.slice(at + 1).filter((s) => s.run !== undefined);
      expect(later.length, name).toBeGreaterThan(0);
      for (const s of later) expect(s.shell, `${name}: ${s.run}`).toBe('/usr/bin/bash -e {0}');
      // (L3) and every command in them is an absolute path, never looked up on PATH.
      for (const s of later) expect(s.run, `${name}: ${s.run}`).not.toMatch(/(^|[;|&(]\s*|\$\(|\bthen\s+)(cat|tar|base64|wc|head|tail|grep|sed|awk|ls)\s/m);
    }
  });
  it('every job prints the results folder into the log after the summary step and before the upload, with the size cap', () => {
    for (const [name, j] of Object.entries(wf.jobs)) {
      const at = j.steps.findIndex((s) => s.name === 'results in the log');
      const summary = j.steps.findIndex((s) => s.run?.includes('GITHUB_STEP_SUMMARY') && s.run.includes('summary.md'));
      const upload = j.steps.findIndex((s) => s.uses?.startsWith('actions/upload-artifact'));
      expect(at, name).toBe(summary + 1);
      expect(at, name).toBeLessThan(upload);
      const s = j.steps[at]!;
      expect(s.if, name).toBe(j.steps[summary]!.if);
      expect(s.shell, name).toBe('/usr/bin/bash -e {0}');
      expect(s.run, name).toContain('echo "-----BEGIN BENCH-OUT TAR.GZ BASE64-----"; /usr/bin/tar -C "$RUNNER_TEMP" -czf - bench-out | /usr/bin/base64 -w 100; echo "-----END BENCH-OUT TAR.GZ BASE64-----"');
      expect(s.run, name).toContain('3145728');
      expect(s.run, name).toContain('set -o pipefail');
      expect(s.run, name).toContain('[ -d "$RUNNER_TEMP/bench-out" ]');
      // Every command is an absolute path, never looked up on PATH.
      expect(s.run, name).not.toMatch(/(^|[;|&(]\s*|\$\()(cat|tar|base64|wc)\s/m);
    }
  });
  it('a job whose secret is empty says "secret <name> is not set" and every later step is skipped', () => {
    for (const [name, j] of Object.entries(wf.jobs)) {
      const secret = secretsIn(j)[0]!;
      const check = j.steps.find((s) => s.id === 'secret')!;
      expect(check.run, name).toContain(`secret ${secret} is not set`);
      expect(secretsIn(check), name).toEqual([secret]);
      for (const s of j.steps) if (s !== check && s.uses?.startsWith('actions/checkout') !== true) expect(s.if, `${name}: ${s.run ?? s.uses}`).toContain("steps.secret.outputs.have == 'true'");
    }
  });
  it('no ${{ }} inside a run block: settings reach the shell through env: and are checked there', () => {
    for (const { job, step } of allSteps()) if (step.run !== undefined) expect(step.run, job).not.toContain('${{');
    const ci = readFileSync('.github/review-bench/ci.sh', 'utf8');
    expect(ci).toContain("re='^[A-Za-z0-9.,_-]+$'");
    expect(ci).not.toMatch(/set -x|printenv|\benv\s*\||declare -x/);
  });
  it('every action is pinned by a 40-hex commit SHA, the same lines as ci.yml', () => {
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    const uses = allSteps().map(({ step }) => step.uses).filter((u): u is string => u !== undefined);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u, u).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
    for (const u of uses.filter((x) => /checkout|setup-node/.test(x))) expect(ci).toContain(u);
    expect(readFileSync(WF, 'utf8')).toMatch(/upload-artifact@[0-9a-f]{40} # v7/);
    for (const { step } of allSteps().filter((s) => s.step.uses?.includes('checkout'))) expect(step.with).toMatchObject({ 'persist-credentials': false });
  });
  it('permissions are read-only, one pass at a time, with a timeout', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    for (const [name, j] of Object.entries(wf.jobs)) {
      expect(j.permissions, name).toBeUndefined();
      expect(j['timeout-minutes'], name).toBeGreaterThan(0);
      expect(j['timeout-minutes'], name).toBeLessThanOrEqual(360);
    }
    // (M3) No workflow-level concurrency (an unrelated label event would take the slot): every job has its own, never cancelling a running pass.
    expect(wf.concurrency).toBeUndefined();
    for (const [name, j] of Object.entries(wf.jobs)) {
      expect(j.concurrency, name).toEqual({ group: 'review-bench', 'cancel-in-progress': false });
      expect(j.if, `${name}: the job-level if skips an unrelated event before a slot is taken`).toBeTruthy();
    }
  });
  it('(M1, L-4) every job sets a time limit for the pass (300 for a full pass, 35 for a pilot) with the job timeout above it (345 and 75)', () => {
    for (const [name, j] of Object.entries(wf.jobs)) {
      const wall = Number((j.env as Record<string, string>)['WALL_MINUTES']);
      expect(wall, name).toBe(name.startsWith('pilot') ? 35 : 300);
      expect(j['timeout-minutes'], name).toBe(name.startsWith('pilot') ? 75 : 345);
      expect(j['timeout-minutes'], name).toBeGreaterThanOrEqual(wall + 20);
    }
    const ci = readFileSync('.github/review-bench/ci.sh', 'utf8');
    expect(ci).toContain('REVIEW_BENCH_WALL_MINUTES="$WALL_MINUTES"');
    expect(ci).toContain('REVIEW_BENCH_AGENT_USER_DEDICATED=1');
  });
  it('(L2) ci.sh says what is wrong when the version cannot be read or claude is not installed', () => {
    const ci = readFileSync('.github/review-bench/ci.sh', 'utf8');
    expect(ci).toMatch(/version="\$\(grep.*\|\| true\)"/);
    expect(ci).toContain('claude is not on the PATH: it is not installed in');
    expect(ci).not.toContain('REVIEW_BENCH_REAL_CLAUDE="$(command -v claude)"');
    const dir = tmp();
    mkdirSync(join(dir, 'src/harness'), { recursive: true });
    writeFileSync(join(dir, 'src/harness/claude-code.ts'), '// no version here\n');
    const r = spawnSync('bash', [resolve('.github/review-bench/ci.sh'), 'setup'], { cwd: dir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', BENCH_SWEEP_ROOT: dir } }); // setup sweeps the disk before it reads the version: a hosted runner's disk takes over a minute, so the sweep is pointed at the throwaway folder
    expect([r.status, r.stdout]).toEqual([1, expect.stringContaining('could not read CLAUDE_CODE_VERSION')]);
    const tools = tmp();
    mkdirSync(join(tools, 'node'));
    symlinkSync(process.execPath, join(tools, 'node', 'node'));
    const p = spawnSync('/bin/bash', [resolve('.github/review-bench/ci.sh'), 'probe'], { cwd: dir, encoding: 'utf8', env: { PATH: '/nonexistent', RUNNER_TEMP: dir, BENCH_TOOLS: tools } });
    expect([p.status, p.stdout]).toEqual([1, expect.stringContaining('claude is not on the PATH')]);
    const q = spawnSync('/bin/bash', [resolve('.github/review-bench/ci.sh'), 'stubpass'], { cwd: dir, encoding: 'utf8', env: { PATH: '/nonexistent', RUNNER_TEMP: dir, BENCH_TOOLS: join(dir, 'none') } });
    expect([q.status, q.stdout]).toEqual([1, expect.stringContaining('node is not installed')]);
  });
  it('(M-A) every job runs `ci.sh stubpass` right after the probe and before the paid step, with no secret and only when the secret exists', () => {
    for (const [name, j] of Object.entries(wf.jobs)) {
      const runs = j.steps.map((s) => s.run ?? '');
      const at = (cmd: string): number => runs.indexOf(`bash .github/review-bench/ci.sh ${cmd}`);
      expect([at('setup'), at('probe'), at('stubpass'), at('pass')].every((i) => i >= 0), name).toBe(true);
      expect(at('stubpass'), name).toBe(at('probe') + 1);
      expect(at('pass'), name).toBe(at('stubpass') + 1);
      const stub = j.steps[at('stubpass')]!;
      expect(stub.if, name).toContain("steps.secret.outputs.have == 'true'");
      expect(stub.env, name).toBeUndefined();
      expect(secretsIn(stub), name).toEqual([]);
      expect(stub.id, name).toBeUndefined(); // the paid step is skipped by a failure of this one: no `continue-on-error`
      expect((stub as Record<string, unknown>)['continue-on-error'], name).toBeUndefined();
    }
  });
  it('ci.sh setup and stubsetup both check that the tools folder and every folder above it are not writable by others, before copying anything', () => {
    const ci = readFileSync('.github/review-bench/ci.sh', 'utf8');
    expect(ci).toContain('TOOLS="${BENCH_TOOLS:-/usr/local/bench-tools}"');
    for (const name of ['setup', 'stubsetup']) {
      const part = ci.slice(ci.indexOf(`  ${name})`));
      const body = part.slice(0, part.indexOf(';;'));
      expect(body.indexOf('check_tools_path'), name).toBeGreaterThanOrEqual(0);
      expect(body.indexOf('check_tools_path'), name).toBeLessThan(body.indexOf('install_node'));
    }
  });
  it('(M-A, M-C) ci.sh stubpass: the fake reviewer, c01, one trial, the dedicated account, the node copy, no credential, an own folder deleted afterwards, and a check of the result', () => {
    const ci = readFileSync('.github/review-bench/ci.sh', 'utf8');
    const stub = ci.slice(ci.indexOf('  stubpass)'), ci.indexOf('  pass)'));
    for (const want of ['BENCH_STUB=1', 'REVIEW_BENCH_AGENT_USER="$AGENT_USER"', 'REVIEW_BENCH_AGENT_USER_DEDICATED=1', 'REVIEW_BENCH_CASES=c01', 'REVIEW_BENCH_TRIALS=1', 'unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN', "install -d -m 700 \"$out\"", "trap 'rm -rf \"$out\" \"$fake\"; final_account_sweep' EXIT", 'cases/c01/change.patch', 'summary.incomplete', 'trial.grade === null', 'the paid step is skipped']) expect(stub, want).toContain(want);
    expect(stub).not.toMatch(/REVIEW_BENCH_PAID=|REVIEW_BENCH_REAL_CLAUDE=/);
    // The pass and the probe run the safe node's vitest directly (not npm), and the tools are copied into a root-owned folder.
    expect(ci).toContain('"$REVIEW_BENCH_NODE" node_modules/vitest/vitest.mjs run --config vitest.bench.config.ts test/bench/review/run.bench.ts');
    expect(ci).not.toMatch(/npm run bench:review/);
    expect(ci).toContain('REVIEW_BENCH_REAL_CLAUDE="$TOOLS/bin/claude"');
    expect(ci).toMatch(/sudo chmod -R go-w,a\+rX "\$TOOLS"/);
    expect(ci).toMatch(/npm install -g --prefix "\$stage"/);
    expect(ci).not.toMatch(/npm install -g "@anthropic/);
  });
  it('(L5) upload-artifact is pinned to the commit of the tag v7.0.1 (git ls-remote refs/tags/v7.0.1), named in the comment', () => {
    expect(readFileSync(WF, 'utf8')).toContain('actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7.0.1');
  });
  it('each paid step sets exactly one of the two secrets, and only the step that runs the pass', () => {
    for (const [name, j] of Object.entries(wf.jobs)) {
      const paid = j.steps.filter((s) => s.env !== undefined && SECRETS.some((k) => k in s.env!));
      expect(paid, name).toHaveLength(1);
      expect(Object.keys(paid[0]!.env!).filter((k) => SECRETS.includes(k)), name).toHaveLength(1);
      expect(paid[0]!.run, name).toBe('bash .github/review-bench/ci.sh pass');
      expect(secretsIn(paid[0]!.env), name).toHaveLength(1);
      expect(paid[0]!.env![Object.keys(paid[0]!.env!).find((k) => SECRETS.includes(k))!], name).toBe(`\${{ secrets.${Object.keys(paid[0]!.env!).find((k) => SECRETS.includes(k))} }}`);
      // No other step, no job-level env, names the other secret.
      expect(secretsIn(j.env ?? {}), name).toEqual([]);
      for (const s of j.steps) if (s !== paid[0]) expect(secretsIn(s.env ?? {}).length === 0 || s.id === 'secret', name).toBe(true);
    }
    const ci = readFileSync('.github/review-bench/ci.sh', 'utf8');
    expect(ci).toMatch(/both model credentials are set/);
  });
  it('the Claude Code version is zforge\'s own, read from its source; the pass folder is uploaded without an environment dump', () => {
    const ci = readFileSync('.github/review-bench/ci.sh', 'utf8');
    const src = readFileSync('src/harness/claude-code.ts', 'utf8');
    expect(src).toMatch(/CLAUDE_CODE_VERSION = '\d+\.\d+\.\d+'/);
    expect(ci).toContain("CLAUDE_CODE_VERSION = '[0-9]+\\.[0-9]+\\.[0-9]+'");
    expect(ci).toContain('src/harness/claude-code.ts');
    expect(ci).toContain('@anthropic-ai/claude-code@${version}');
    expect(src).toContain('@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}');
    const upload = allSteps().find(({ step }) => step.uses?.includes('upload-artifact'))!.step;
    expect(upload.with!['path']).toBe('${{ runner.temp }}/bench-out');
    expect(readdirSync('.github/review-bench')).toEqual(['ci.sh']);
  });
});

describe('.github/workflows/ci.yml: the bench job (M-A)', () => {
  const ciYml = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as { jobs: Record<string, Job & { needs?: string }> };
  it('one cheap job runs the root-only tests as root through sudo with a real account, then the stub pass as the runner; only when the bench files changed or on the full-tests label', () => {
    const j = ciYml.jobs['bench']!;
    expect(j.needs).toBe('changes');
    expect(j.if).toBe("needs.changes.outputs.bench == 'true'");
    expect(j['timeout-minutes']).toBeLessThanOrEqual(40);
    const runs = j.steps.map((s) => s.run ?? '');
    const account = readFileSync('.github/review-bench/ci.sh', 'utf8').match(/BENCH_AGENT_USER:-([a-z]+)\}/)![1]!;
    expect(runs.findIndex((r) => r === 'bash .github/review-bench/ci.sh stubsetup')).toBeGreaterThan(-1);
    const rootStep = runs.findIndex((r) => r.includes('sudo -E env "PATH=$PATH"'));
    expect(runs[rootStep]).toContain(`REVIEW_BENCH_TEST_AGENT_USER=${account} npx vitest run test/bench-review-guard.test.ts test/bench-review-run.test.ts test/bench-review-path.test.ts`);
    expect(runs[rootStep]).toContain('sudo chown -R'); // root's files in the checkout go back to the runner
    expect(runs.indexOf('bash .github/review-bench/ci.sh stubsetup')).toBeLessThan(rootStep);
    expect(runs.indexOf('bash .github/review-bench/ci.sh stubpass')).toBeGreaterThan(rootStep);
    expect(runs.indexOf('bash .github/review-bench/ci.sh stubpass')).toBe(runs.length - 1);
    // No secret, the same pins as the other jobs.
    expect(JSON.stringify(j)).not.toContain('secrets.');
    for (const s of j.steps) if (s.uses !== undefined) expect(s.uses).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
    const decide = (ciYml.jobs['changes']!.steps.find((s) => s.id === 'decide')!).run!;
    expect(decide).toContain('bench=true');
    expect(decide).toContain('bench=false');
    expect(decide).toMatch(/test\/bench\/\|test\/bench-\|\\\.github\/review-bench\/\|\\\.github\/workflows\/\(ci\|review-bench\)\\\.yml\$/);
    // On a push, a schedule, a dispatch or the full-tests label the first branch sets both to true.
    expect(decide.slice(0, decide.indexOf('exit 0'))).toMatch(/pipeline=true[\s\S]*bench=true/);
    expect((ciYml.jobs['changes'] as unknown as { outputs: Record<string, string> }).outputs['bench']).toBe('${{ steps.decide.outputs.bench }}');
  });
  it('the decision script, run on a pull request that changes only a bench file, turns the bench on and the pipeline off (and the reverse)', () => {
    const decide = (ciYml.jobs['changes']!.steps.find((s) => s.id === 'decide')!).run!;
    const run = (files: string[], env: Record<string, string>): string => {
      const d = tmp();
      const out = join(d, 'out');
      writeFileSync(out, '');
      const git = (...a: string[]): void => { spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: d, encoding: 'utf8' }); };
      git('init', '-q', '-b', 'main');
      writeFileSync(join(d, 'README.md'), 'x');
      git('add', '.');
      git('commit', '-q', '-m', 'base');
      for (const f of files) { mkdirSync(join(d, f, '..'), { recursive: true }); writeFileSync(join(d, f), 'y'); }
      git('add', '.');
      git('commit', '-q', '-m', 'change');
      // HEAD^1 is the base, as in GitHub's merge checkout.
      const r = spawnSync('bash', ['-c', decide], { cwd: d, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', GITHUB_OUTPUT: out, ...env } });
      expect(r.status, r.stderr).toBe(0);
      return readFileSync(out, 'utf8').trim().split('\n').sort().join(' ');
    };
    const pr = { EVENT: 'pull_request', FULL_TESTS: 'false' };
    expect(run(['test/bench/review/run-case.ts'], pr)).toBe('bench=true pipeline=false');
    expect(run(['.github/review-bench/ci.sh'], pr)).toBe('bench=true pipeline=false');
    expect(run(['docs/onboarding.md'], pr)).toBe('bench=false pipeline=false');
    expect(run(['src/cli/x.ts'], pr)).toBe('bench=false pipeline=true');
    expect(run(['docs/onboarding.md'], { ...pr, FULL_TESTS: 'true' })).toBe('bench=true pipeline=true');
    expect(run(['docs/onboarding.md'], { EVENT: 'schedule', FULL_TESTS: 'false' })).toBe('bench=true pipeline=true');
  });
});
