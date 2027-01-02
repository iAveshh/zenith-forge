import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { stackCommandPrefixes } from '../src/ci/prefixes.js';
import { commandsFingerprint } from '../src/ci/sign-in.js';
import { fsProbe, gitBlobId, logLines, parseLsTree, parseZList, selectFormatted, type Probe, type TreeEntry } from '../src/cli/run-format.js';
import { freshFixture } from './helpers/fresh-fixture.js';

const PROTECTED = ['.zforge', '.claude', '.github/workflows', 'zforge.yaml', 'CODEOWNERS', '.yarnrc*'];
const blob = (s: string): string => gitBlobId(Buffer.from(s), 40);
const entry = (path: string, content: string, mode = '100644'): TreeEntry => ({ mode, type: 'blob', oid: blob(content), path });

/** A probe over an in-memory work tree: path -> content (a regular file), or a marker for anything else. */
const probeOf = (files: Record<string, string | { exec: string } | 'symlink' | 'dir'>): Probe => (p) => {
  const f = files[p];
  if (f === undefined) return { kind: 'missing' };
  if (f === 'symlink' || f === 'dir') return { kind: 'other' };
  if (typeof f === 'object') return { kind: 'file', exec: true, content: Buffer.from(f.exec) };
  return { kind: 'file', exec: false, content: Buffer.from(f) };
};

describe('format: what is kept', () => {
  const tree = [entry('src/a.js', 'a'), entry('src/b.js', 'b'), entry('src/run.sh', 'run', '100755'), entry('README.md', 'readme')];

  it('keeps a changed file of the change', () => {
    const r = selectFormatted({ tree, changed: ['src/a.js'], protected: PROTECTED, probe: probeOf({ 'src/a.js': 'A formatted' }) });
    expect(r.keep).toEqual([{ mode: '100644', path: 'src/a.js' }]);
  });

  it('keeps an executable file the formatter rewrote, with its mode', () => {
    const r = selectFormatted({ tree, changed: ['src/run.sh'], protected: PROTECTED, probe: probeOf({ 'src/run.sh': { exec: 'run formatted' } }) });
    expect(r.keep).toEqual([{ mode: '100755', path: 'src/run.sh' }]);
  });

  it('drops a file the change does not touch', () => {
    const r = selectFormatted({ tree, changed: ['src/a.js'], protected: PROTECTED, probe: probeOf({ 'src/a.js': 'a', 'README.md': 'README formatted' }) });
    expect(r.keep).toEqual([]);
  });

  it('drops a new file', () => {
    // A file the formatter created is not in the tree of the tip, whatever the changed list says.
    const r = selectFormatted({ tree, changed: ['src/a.js', 'src/new.js'], protected: PROTECTED, probe: probeOf({ 'src/a.js': 'a', 'src/new.js': 'new' }) });
    expect(r.keep).toEqual([]);
  });

  it('drops a deletion', () => {
    const r = selectFormatted({ tree, changed: ['src/a.js'], protected: PROTECTED, probe: probeOf({}) });
    expect(r.keep).toEqual([]);
    expect(r.dropped).toEqual(['src/a.js']);
  });

  it('drops a symlink, whether the formatter made one or the tip has one', () => {
    const withLink = [...tree, { mode: '120000', type: 'blob', oid: blob('src/a.js'), path: 'src/link.js' }];
    const r = selectFormatted({ tree: withLink, changed: ['src/a.js', 'src/link.js'], protected: PROTECTED, probe: probeOf({ 'src/a.js': 'symlink', 'src/link.js': 'changed' }) });
    expect(r.keep).toEqual([]);
    // The tip's own symlink is never a candidate; the file the formatter turned into one is a dropped change.
    expect(r.dropped).toEqual(['src/a.js']);
  });

  it('drops a mode change, both ways', () => {
    const r = selectFormatted({ tree, changed: ['src/a.js', 'src/run.sh'], protected: PROTECTED, probe: probeOf({ 'src/a.js': { exec: 'A formatted' }, 'src/run.sh': 'run formatted' }) });
    expect(r.keep).toEqual([]);
    expect(r.dropped.sort()).toEqual(['src/a.js', 'src/run.sh']);
  });

  it('drops a submodule and a file replaced by a directory', () => {
    const t = [...tree, { mode: '160000', type: 'commit', oid: 'c'.repeat(40), path: 'vendor/lib' }];
    const r = selectFormatted({ tree: t, changed: ['vendor/lib', 'src/a.js'], protected: PROTECTED, probe: probeOf({ 'vendor/lib': 'x', 'src/a.js': 'dir' }) });
    expect(r.keep).toEqual([]);
  });

  it('drops a protected path, a file under one, and a .yarnrc* file', () => {
    const t = [entry('zforge.yaml', 'f'), entry('.claude/settings.json', 's'), entry('.github/workflows/ci.yml', 'w'), entry('.yarnrc.yml', 'y'), entry('docs/CODEOWNERS', 'o')];
    const changed = t.map((e) => e.path);
    const r = selectFormatted({ tree: t, changed, protected: PROTECTED, probe: probeOf(Object.fromEntries(changed.map((p) => [p, 'formatted']))) });
    // docs/CODEOWNERS is not the protected CODEOWNERS (a top-level name), so it is kept.
    expect(r.keep).toEqual([{ mode: '100644', path: 'docs/CODEOWNERS' }]);
  });

  it('drops zforge-evidence/ and zforge-work/', () => {
    const t = [entry('zforge-evidence/issue-1/spec.md', 's'), entry('zforge-work/x.md', 'x')];
    const r = selectFormatted({ tree: t, changed: t.map((e) => e.path), protected: PROTECTED, probe: probeOf({ 'zforge-evidence/issue-1/spec.md': 'S', 'zforge-work/x.md': 'X' }) });
    expect(r.keep).toEqual([]);
  });

  it('keeps nothing when the formatter changed nothing, so no commit is made', () => {
    const r = selectFormatted({ tree, changed: ['src/a.js', 'src/b.js'], protected: PROTECTED, probe: probeOf({ 'src/a.js': 'a', 'src/b.js': 'b' }) });
    expect(r.keep).toEqual([]);
    expect(r.dropped).toEqual([]);
  });

  it('reads git listings with any file name', () => {
    const z = `100644 blob ${'a'.repeat(40)}\tsrc/a b.js\u0000120000 blob ${'b'.repeat(40)}\tweird\tname\u0000`;
    expect(parseLsTree(z)).toEqual([
      { mode: '100644', type: 'blob', oid: 'a'.repeat(40), path: 'src/a b.js' },
      { mode: '120000', type: 'blob', oid: 'b'.repeat(40), path: 'weird\tname' },
    ]);
    expect(parseZList('a\0b c\0\0')).toEqual(['a', 'b c']);
  });

  it('hashes content as git does (sha1 and sha256 repositories)', () => {
    expect(gitBlobId(Buffer.from('hello\n'), 40)).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(gitBlobId(Buffer.from('hello\n'), 64)).toBe('2cf8d83d9ee29543b34a87727421fdecb7e3f3a183d337639025de576db9ebb4');
  });
});

describe('format: the work tree probe', () => {
  let d: string;
  beforeEach(() => { d = mkdtempSync(join(tmpdir(), 'fmt-probe-')); });
  afterEach(() => rmSync(d, { recursive: true, force: true }));

  it('sees a regular file, its exec bit, a symlink, a symlinked folder and a missing file', () => {
    mkdirSync(join(d, 'src'));
    writeFileSync(join(d, 'src/a.js'), 'a');
    writeFileSync(join(d, 'src/x.sh'), 'x');
    chmodSync(join(d, 'src/x.sh'), 0o755);
    symlinkSync('a.js', join(d, 'src/l.js'));
    mkdirSync(join(d, 'elsewhere'));
    writeFileSync(join(d, 'elsewhere/b.js'), 'b');
    symlinkSync('elsewhere', join(d, 'lib'));
    const p = fsProbe(d);
    expect(p('src/a.js')).toEqual({ kind: 'file', exec: false, content: Buffer.from('a') });
    expect(p('src/x.sh')).toMatchObject({ kind: 'file', exec: true });
    expect(p('src/l.js')).toEqual({ kind: 'other' });
    expect(p('lib/b.js')).toEqual({ kind: 'other' });
    expect(p('src')).toEqual({ kind: 'other' });
    expect(p('src/none.js')).toEqual({ kind: 'missing' });
    expect(p('../x')).toEqual({ kind: 'other' });
  });
});

describe('format: the log text', () => {
  it('cannot issue a workflow command and is prefixed', () => {
    const out = logLines('ok\n::add-mask::x\n##[group]y\r\u001b[31mred');
    expect(out.split('\n').every((l) => l.startsWith('format: '))).toBe(true);
    expect(out).not.toMatch(/::|##\[|[\r\u001b]/);
  });
});

describe('format: config and fingerprint', () => {
  const base = { client: 'c', harness: 'claude-code', codeHost: { kind: 'github', defaultBranch: 'main' }, deploy: { adapter: 'command', command: 'echo', environment: 'staging' }, aiReview: { enabled: false } };
  const mk = (stack: Record<string, unknown>) => zforgeConfigSchema.parse({ ...base, stack: { language: 'ts', testCommand: 'npm test', ...stack } });

  it('stack.formatCommand is optional, non-empty and one line', () => {
    expect(mk({}).stack.formatCommand).toBeUndefined();
    expect(mk({ formatCommand: 'pnpm fmt' }).stack.formatCommand).toBe('pnpm fmt');
    expect(() => mk({ formatCommand: '' })).toThrow();
    expect(() => mk({ formatCommand: 'pnpm fmt\nZforge-Verified-Code: x' })).toThrow();
  });

  it('is part of the installed commands when set; installs without it keep their fingerprint', () => {
    const plain = mk({});
    expect(commandsFingerprint(plain)).toBe(createHash('sha256').update(JSON.stringify(['npm test', null, null])).digest('hex'));
    expect(commandsFingerprint(mk({ formatCommand: 'pnpm fmt' }))).not.toBe(commandsFingerprint(plain));
    expect(commandsFingerprint(mk({ formatCommand: 'pnpm fmt' }))).not.toBe(commandsFingerprint(mk({ formatCommand: 'npm run format' })));
  });

  it('stack.lintCommand and stack.typeCommand are optional, non-empty and one line', () => {
    for (const key of ['lintCommand', 'typeCommand'] as const) {
      expect(mk({}).stack[key]).toBeUndefined();
      expect(mk({ [key]: 'npm run x' }).stack[key]).toBe('npm run x');
      expect(() => mk({ [key]: '' })).toThrow();
      expect(() => mk({ [key]: 'a\nb' })).toThrow();
    }
  });

  it('each check command is part of the installed commands when set, and may be run by the agent', () => {
    const plain = commandsFingerprint(mk({}));
    const prints = [mk({ lintCommand: 'x' }), mk({ typeCommand: 'x' }), mk({ lintCommand: 'x', typeCommand: 'x' }), mk({ lintCommand: 'y' }), mk({ formatCommand: 'x' })].map((c) => commandsFingerprint(c));
    expect(new Set([plain, ...prints]).size).toBe(6);
    expect(stackCommandPrefixes(mk({}))).toEqual(['npm test']);
    expect(stackCommandPrefixes(mk({ lintCommand: 'npm run  lint', typeCommand: 'npx tsc --noEmit' }))).toEqual(['npm test', 'npm run lint', 'npx tsc --noEmit']);
    for (const key of ['lintCommand', 'typeCommand'] as const) expect(() => stackCommandPrefixes(mk({ [key]: 'a; b' }))).toThrow(`stack.${key}`);
  });

  it('Claude Code without aiReview.enabled: the fingerprint of explicit on, not of explicit off (the default moves it)', () => {
    const { aiReview: _off, ...noKey } = base;
    const fp = (extra: Record<string, unknown>) => commandsFingerprint(zforgeConfigSchema.parse({ ...noKey, ...extra, stack: { language: 'ts', testCommand: 'npm test' } }));
    expect(fp({})).toBe(fp({ aiReview: { enabled: true } }));
    expect(fp({})).not.toBe(fp({ aiReview: { enabled: false } }));
  });
});

describe('format: run-format (trusted CLI)', () => {
  const CLI = resolve('src/cli.ts');
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fmt-cli-'));
    freshFixture(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const setFormat = (cmd: string | null): void => {
    const p = join(dir, 'zforge.yaml');
    const y = readFileSync(p, 'utf8').replace(/  formatCommand: .*\n/, '');
    writeFileSync(p, cmd === null ? y : y.replace(/(  testCommand: .*\n)/, `$1  formatCommand: ${cmd}\n`));
  };
  const run = (env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, 'run-format', '--tree-file', 'w/tree', '--changed-file', 'w/changed',
      '--protected-file', 'w/protected', '--keep-out', 'w/keep', '--message-out', 'w/msg'], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const inputs = (files: Record<string, string>, changed: string[]): void => {
    mkdirSync(join(dir, 'w'), { recursive: true });
    writeFileSync(join(dir, 'w/tree'), Object.entries(files).map(([p, c]) => `100644 blob ${blob(c)}\t${p}\0`).join(''));
    writeFileSync(join(dir, 'w/changed'), changed.map((p) => `${p}\0`).join(''));
    writeFileSync(join(dir, 'w/protected'), PROTECTED.map((p) => `${p}\0`).join(''));
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(join(dir, p, '..'), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
  };

  it('runs the format command with a minimal env, logs its output, and lists what to keep', () => {
    inputs({ 'src/a.js': 'a', 'src/b.js': 'b' }, ['src/a.js']);
    writeFileSync(join(dir, 'fmt.js'), "const fs=require('fs');fs.writeFileSync('src/a.js','A');fs.writeFileSync('src/b.js','B');fs.writeFileSync('env.json',JSON.stringify(process.env));console.log('formatted ::error::x '+(process.env.GH_TOKEN||'none'))");
    setFormat('node fmt.js');
    const r = run({ GH_TOKEN: 'ghs_secret_token_value_123456', MY_SECRET: 'hunter2hunter2' });
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(dir, 'w/keep'), 'utf8')).toBe('100644 src/a.js\0');
    expect(readFileSync(join(dir, 'w/msg'), 'utf8')).toBe('format: node fmt.js\n');
    expect(r.out).toContain('format: formatted  error x none');
    expect(r.out).not.toContain('::error::');
    const env = JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8')) as Record<string, string>;
    expect(Object.keys(env).filter((k) => !['PATH', 'HOME', 'TMPDIR', 'CI', 'LANG', 'PWD', 'SHLVL', '_'].includes(k))).toEqual([]);
  });

  it('a failing or timed-out format command keeps nothing and exits 1', () => {
    inputs({ 'src/a.js': 'a' }, ['src/a.js']);
    writeFileSync(join(dir, 'fmt.js'), "require('fs').writeFileSync('src/a.js','A');process.exit(3)");
    setFormat('node fmt.js');
    const r = run();
    expect(r.code).toBe(1);
    expect(existsSync(join(dir, 'w/keep'))).toBe(false);
    expect(r.out).toContain('the format command failed (exit 3)');
    writeFileSync(join(dir, 'fmt.js'), 'setTimeout(()=>{},60000)');
    const spawnArgs = ['--import', import.meta.resolve('tsx'), CLI, 'run-format', '--tree-file', 'w/tree', '--changed-file', 'w/changed', '--protected-file', 'w/protected', '--keep-out', 'w/keep', '--message-out', 'w/msg', '--timeout-ms', '300'];
    const t = spawnSync(process.execPath, spawnArgs, { cwd: dir, encoding: 'utf8' });
    expect(t.status).toBe(1);
    expect(t.stdout).toContain('timed out');
  }, 30_000);

  it('a read-only folder left in $HOME does not fail the format', () => {
    inputs({ 'src/a.js': 'a' }, ['src/a.js']);
    // Root ignores modes, so this can only fail for another user.
    setFormat('mkdir -p "$HOME/ro/inner" && chmod 555 "$HOME/ro/inner" "$HOME/ro" && echo A > src/a.js');
    const r = run();
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(dir, 'w/keep'), 'utf8')).toBe('100644 src/a.js\0');
  });

  it('without stack.formatCommand it formats nothing and keeps nothing', () => {
    inputs({ 'src/a.js': 'a' }, ['src/a.js']);
    setFormat(null);
    const r = run();
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(dir, 'w/keep'), 'utf8')).toBe('');
  });
});
