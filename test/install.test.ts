import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../src/harness/claude-code.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { PRELUDE_CORE, PRELUDE_SHA256 } from '../src/ci/script.js';
import { createHash } from 'node:crypto';
import { ConfigError, loadConfig } from '../src/config/load.js';
import { validateConfigProblems } from '../src/cli/stage.js';
import { getAdapter } from '../src/harness/index.js';
import { addProfile, installZforge, keptShaPins } from '../src/install/install.js';
import { freshRegistry } from './helpers/fresh-fixture.js';

// One invented model that no Claude Code pin reaches, so install's model problem can be seen; every other id as is.
vi.mock('../src/harness/model-needs.js', async (original) => {
  const real = await original<typeof import('../src/harness/model-needs.js')>();
  return { modelNeeds: (m: string | undefined) => (m === 'claude-test-too-new' ? '99.0.0' : real.modelNeeds(m)) };
});

const CORE = resolve('core');
let tmp: string;
let cli: string;
let registry: string;

function repo(name: string): string {
  const d = mkdtempSync(join(tmp, `${name}-`));
  spawnSync('git', ['init', '-q', d]);
  return d;
}
const read = (d: string, p: string): string => readFileSync(join(d, p), 'utf8');
/** The reviewed SHAs zforge ships: what an install renders when nobody chose others. */
const SHIPPED = (JSON.parse(readFileSync(resolve('core/action-pins.json'), 'utf8')) as { pins: Record<string, string> }).pins;
const [CO, NODE, UPLOAD] = [SHIPPED['actions/checkout@v7']!, SHIPPED['actions/setup-node@v7']!, SHIPPED['actions/upload-artifact@v7']!];
const base = (target: string) => ({ target, harness: 'claude-code' as const, client: 'acme', cliPath: cli, registryPath: registry });

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'zforge-install-'));
  cli = join(tmp, 'zforge.mjs');
  const r = spawnSync(process.execPath, ['scripts/bundle.mjs', cli], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`bundle failed: ${r.stderr}`);
  registry = freshRegistry(tmp);
}, 120_000);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('installZforge: fresh repo', () => {
  it('writes the expected files, a valid zforge.yaml, workflow, executable CLI copy', () => {
    const d = repo('fresh');
    const r = installZforge({ ...base(d), owner: '@acme/security' });
    const files = [
      'zforge.yaml', '.claude/settings.json', 'CLAUDE.md', 'AGENTS.md', '.github/workflows/zforge.yml',
      '.zforge/zforge.mjs', '.zforge/prelude.sh', '.zforge/MANIFEST.json', '.github/CODEOWNERS',
      '.claude/agents/reviewer.md', '.github/ISSUE_TEMPLATE/zforge-change.yml', ...readdirSync(join(CORE, 'skills')).map((s) => `.claude/skills/${s}/SKILL.md`),
    ];
    expect([...r.written].sort()).toEqual([...files].sort());
    expect(r.written).toContain('.claude/skills/zforge-review/SKILL.md');
    expect(r.unchanged).toEqual([]);
    const cfg = loadConfig(join(d, 'zforge.yaml'));
    expect(cfg.client).toBe('acme');
    expect(cfg.deploy.command).toContain('TODO');
    // B5: superpowers is referenced by the skills, never installed, so it is not part of the shipped bill of materials.
    expect(cfg.thirdParty.map((e) => e.name)).toEqual(['zod', 'yaml', 'picomatch']);
    expect(JSON.parse(read(d, '.zforge/MANIFEST.json')).thirdParty.map((e: { name: string }) => e.name)).toEqual(['zod', 'yaml', 'picomatch']);
    expect(read(d, 'zforge.yaml')).toContain('# TODO');
    // The format command is offered commented out: without it zforge formats nothing.
    expect(read(d, 'zforge.yaml')).toContain("  # formatCommand: <your command>   # optional: zforge formats the agent's changes with it\n");
    expect(cfg.stack.formatCommand).toBeUndefined();
    expect(readFileSync(join(d, '.zforge/zforge.mjs')).equals(readFileSync(cli))).toBe(true);
    expect(statSync(join(d, '.zforge/zforge.mjs')).mode & 0o111).not.toBe(0);
    expect(read(d, '.github/workflows/zforge.yml')).toBe(renderWorkflow(cfg, getAdapter('claude-code'), { pins: SHIPPED }));
    // The trusted steps' shared prelude: the file the workflow loads, with the sha256 rendered into it.
    expect(read(d, '.zforge/prelude.sh')).toBe(PRELUDE_CORE);
    expect(read(d, '.github/workflows/zforge.yml')).toContain(PRELUDE_SHA256);
    expect(createHash('sha256').update(read(d, '.zforge/prelude.sh').replace(/\n+$/, '')).digest('hex')).toBe(PRELUDE_SHA256);
    expect(JSON.parse(read(d, '.zforge/MANIFEST.json')).files['.zforge/prelude.sh']).toBe(createHash('sha256').update(PRELUDE_CORE).digest('hex'));
    expect(parse(read(d, '.github/workflows/zforge.yml')).name).toBe('zforge');
    expect(read(d, 'AGENTS.md')).toContain('<!-- BEGIN zforge -->');
    expect(read(d, '.github/CODEOWNERS')).toContain('/.zforge/ @acme/security');
    expect(r.warnings.join('\n')).not.toContain('pinned by tag');
    expect(r.warnings.join('\n')).not.toContain('CODEOWNERS');
  });

  it('MANIFEST is deterministic across two installs and has no timestamps', () => {
    const a = repo('m1');
    const b = repo('m2');
    installZforge(base(a));
    installZforge(base(b));
    const m = read(a, '.zforge/MANIFEST.json');
    expect(m).toBe(read(b, '.zforge/MANIFEST.json'));
    const j = JSON.parse(m);
    expect(Object.keys(j)).toEqual(['cliSha256', 'files', 'harness', 'pins', 'thirdParty', 'workflowActions', 'writtenPins', 'zforgeVersion']);
    expect(Object.keys(j.files)).toContain('.github/workflows/zforge.yml');
    expect(m).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it('warns without CODEOWNERS owner', () => {
    const d = repo('noowner');
    const r = installZforge(base(d));
    expect(r.warnings.join('\n')).toContain('CODEOWNERS');
    expect(existsSync(join(d, '.github/CODEOWNERS'))).toBe(false);
  });

  it('is idempotent: second run reports everything unchanged, identical bytes, no duplicates', () => {
    const d = repo('idem');
    const o = { ...base(d), owner: '@acme/security' };
    const first = installZforge(o);
    const snap = (): Record<string, string> => Object.fromEntries(first.written.map((p) => [p, read(d, p)]));
    const before = snap();
    const second = installZforge(o);
    expect(second.written).toEqual([]);
    expect(second.skipped).toEqual([]);
    expect([...second.unchanged].sort()).toEqual([...first.written].sort());
    expect(snap()).toEqual(before);
    const s = JSON.parse(read(d, '.claude/settings.json'));
    expect(JSON.stringify(s).match(/hook stop/g)).toHaveLength(1);
    expect(read(d, '.github/CODEOWNERS').match(/BEGIN zforge/g)).toHaveLength(1);
    expect(read(d, 'AGENTS.md').match(/BEGIN zforge/g)).toHaveLength(1);
    expect(read(d, 'CLAUDE.md').match(/@AGENTS.md/g)).toHaveLength(1);
  });
});

describe('installZforge: existing client files', () => {
  it('never overwrites an existing zforge.yaml (and uses it)', () => {
    const d = repo('cfg');
    installZforge(base(d));
    const edited = read(d, 'zforge.yaml').replace('client: "acme"', 'client: "edited"');
    writeFileSync(join(d, 'zforge.yaml'), edited);
    const r = installZforge({ ...base(d), client: 'edited' });
    expect(read(d, 'zforge.yaml')).toBe(edited);
    expect(r.unchanged).toContain('zforge.yaml');
  });

  it('rejects an invalid existing zforge.yaml', () => {
    const d = repo('badcfg');
    writeFileSync(join(d, 'zforge.yaml'), 'client: 1\n');
    expect(() => installZforge(base(d))).toThrow(/Invalid config/);
  });

  it('merges settings.json preserving the client keys and hooks', () => {
    const d = repo('settings');
    mkdirSync(join(d, '.claude'));
    const mine = {
      permissions: { allow: ['Bash(ls)'] },
      env: { A: '1' },
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }],
        PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt' }] }],
      },
      advisorModel: 'client-model',
    };
    writeFileSync(join(d, '.claude/settings.json'), JSON.stringify(mine));
    installZforge(base(d));
    installZforge(base(d));
    const s = JSON.parse(read(d, '.claude/settings.json'));
    expect(s.permissions).toEqual(mine.permissions);
    expect(s.env).toEqual(mine.env);
    expect(s.advisorModel).toBe('client-model');
    expect(s.hooks.PostToolUse).toEqual(mine.hooks.PostToolUse);
    expect(s.hooks.Stop[0]).toEqual(mine.hooks.Stop[0]);
    expect(s.hooks.Stop).toHaveLength(2);
    expect(s.hooks.Stop[1].hooks[0].command).toBe('node .zforge/zforge.mjs hook stop');
    expect(s.hooks.PreToolUse).toHaveLength(1);
  });

  it('advisor.model in zforge.yaml replaces the one in settings.json, and the change is listed', () => {
    const d = repo('advisor-model');
    installZforge(base(d));
    const setModel = (model: string): void => {
      const cfg = read(d, 'zforge.yaml').replace(/^advisor:\n  enabled: true\n(  model: .*\n)?/m, `advisor:\n  enabled: true\n  model: ${model}\n`);
      writeFileSync(join(d, 'zforge.yaml'), cfg);
    };
    const settings = () => JSON.parse(read(d, '.claude/settings.json'));
    const warning = '.claude/settings.json: advisorModel changed from "opus" to "sonnet" (advisor.model in zforge.yaml)';
    setModel('opus');
    installZforge(base(d));
    expect(settings().advisorModel).toBe('opus');
    setModel('sonnet');
    const changed = installZforge(base(d));
    expect(settings().advisorModel).toBe('sonnet');
    expect(changed.warnings).toContain(warning);
    expect(changed.written).toContain('.claude/settings.json');
    const again = installZforge(base(d));
    expect(again.unchanged).toContain('.claude/settings.json');
    expect(again.warnings.join('\n')).not.toContain('advisorModel');
  });

  it('refuses corrupt settings.json and touches nothing', () => {
    const d = repo('corrupt');
    mkdirSync(join(d, '.claude'));
    writeFileSync(join(d, '.claude/settings.json'), '{ nope');
    expect(() => installZforge(base(d))).toThrow(/not valid JSON/);
    expect(read(d, '.claude/settings.json')).toBe('{ nope');
    expect(existsSync(join(d, 'zforge.yaml'))).toBe(false);
    expect(existsSync(join(d, '.zforge'))).toBe(false);
  });

  it('preserves existing CLAUDE.md, AGENTS.md and CODEOWNERS around managed blocks', () => {
    const d = repo('docs');
    mkdirSync(join(d, '.github'));
    writeFileSync(join(d, 'CLAUDE.md'), '# Mine\nrules\n');
    writeFileSync(join(d, 'AGENTS.md'), '# Client agents\n\nkeep me\n');
    writeFileSync(join(d, '.github/CODEOWNERS'), '* @acme/all\n');
    const o = { ...base(d), owner: '@acme/security' };
    installZforge(o);
    expect(read(d, 'CLAUDE.md')).toBe('# Mine\nrules\n@AGENTS.md\n');
    expect(read(d, 'AGENTS.md').startsWith('# Client agents\n\nkeep me\n')).toBe(true);
    expect(read(d, '.github/CODEOWNERS').startsWith('* @acme/all\n')).toBe(true);
    // refresh in place: change the block, add trailing client text, re-run
    writeFileSync(join(d, 'AGENTS.md'), read(d, 'AGENTS.md').replace(/(<!-- BEGIN zforge -->\n)[\s\S]*?(<!-- END)/, '$1stale\n$2') + '\ntail\n');
    installZforge(o);
    const a = read(d, 'AGENTS.md');
    expect(a).not.toContain('stale');
    expect(a.endsWith('\ntail\n')).toBe(true);
    expect(a.match(/BEGIN zforge/g)).toHaveLength(1);
  });
});

describe('installZforge: managed files', () => {
  it('skips a locally edited managed skill with a warning, overwrites with force', () => {
    const d = repo('edit');
    installZforge(base(d));
    const p = '.claude/skills/zforge-build/SKILL.md';
    writeFileSync(join(d, p), 'local edit\n');
    const r = installZforge(base(d));
    expect(r.skipped).toEqual([p]);
    expect(r.warnings.join('\n')).toContain(p);
    expect(read(d, p)).toBe('local edit\n');
    const f = installZforge({ ...base(d), force: true });
    expect(f.written).toContain(p);
    expect(read(d, p)).not.toBe('local edit\n');
  });

  it('updates an unedited managed file when the core changes', () => {
    const d = repo('upd');
    const core = join(tmp, 'core-copy');
    spawnSync('cp', ['-r', CORE, core]);
    installZforge({ ...base(d), coreDir: core });
    writeFileSync(join(core, 'agents/reviewer.md'), readFileSync(join(core, 'agents/reviewer.md'), 'utf8') + '\nmore\n');
    const r = installZforge({ ...base(d), coreDir: core });
    expect(r.written).toContain('.claude/agents/reviewer.md');
    expect(r.skipped).toEqual([]);
  });
});

describe('installZforge: a checkout with CRLF line endings (git on Windows)', () => {
  const managed = ['.zforge/zforge.mjs', '.zforge/prelude.sh', '.github/workflows/zforge.yml'];
  const installed = (name: string, autocrlf: boolean): { d: string; skipped: string[]; unchanged: string[] } => {
    const d = repo(name);
    installZforge(base(d));
    if (autocrlf) spawnSync('git', ['-C', d, 'config', 'core.autocrlf', 'true']);
    for (const p of managed) writeFileSync(join(d, p), read(d, p).replaceAll('\n', '\r\n'));
    return { d, ...installZforge(base(d)) };
  };

  it('is not a local edit when git converts them (core.autocrlf)', () => {
    const r = installed('crlf', true);
    expect(r.skipped).toEqual([]);
    expect(r.unchanged).toEqual(expect.arrayContaining(managed));
  });

  it.each([['true', true], ['yes', true], ['on', true], ['1', true], ['false', false], ['input', false]])('core.autocrlf=%s', (value, converts) => {
    const d = repo(`crlf-${value}`);
    installZforge(base(d));
    spawnSync('git', ['-C', d, 'config', 'core.autocrlf', value]);
    for (const p of managed) writeFileSync(join(d, p), read(d, p).replaceAll('\n', '\r\n'));
    expect(installZforge(base(d)).skipped.length === 0).toBe(converts);
  });

  it('stays a local edit when git would keep them', () => {
    expect(installed('crlf-kept', false).skipped).toEqual(expect.arrayContaining(managed));
  });
});

describe('installZforge: refusals', () => {
  it('refuses cursor', () => {
    expect(() => installZforge({ ...base(repo('cursor')), harness: 'cursor' })).toThrow(/adapter not implemented/);
  });

  it('refuses a stale registry', () => {
    expect(() => installZforge({ ...base(repo('stale')), now: new Date('2030-01-01T00:00:00Z') })).toThrow(/registry check failed[\s\S]*older than 180 days/);
  });

  it('refuses a missing CLI bundle', () => {
    expect(() => installZforge({ ...base(repo('nocli')), cliPath: join(tmp, 'nope.mjs') })).toThrow(/npm run bundle/);
  });

  it('refuses a missing target and a file target; only warns for a non-git dir', () => {
    expect(() => installZforge({ ...base(join(tmp, 'absent')) })).toThrow(/does not exist/);
    writeFileSync(join(tmp, 'afile'), 'x');
    expect(() => installZforge({ ...base(join(tmp, 'afile')) })).toThrow(/not a directory/);
    const plain = mkdtempSync(join(tmp, 'plain-'));
    expect(installZforge(base(plain)).warnings.join('\n')).toContain('not a git work tree');
  });

  it('refuses a symlink escape and writes nothing', () => {
    const d = repo('sym');
    const outside = mkdtempSync(join(tmp, 'outside-'));
    symlinkSync(outside, join(d, '.claude'));
    expect(() => installZforge(base(d))).toThrow(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(d, 'zforge.yaml'))).toBe(false);
  });

  it('refuses a symlinked file', () => {
    const d = repo('symfile');
    const outside = join(tmp, 'outfile');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, join(d, 'AGENTS.md'));
    expect(() => installZforge(base(d))).toThrow(/symlink/);
    expect(readFileSync(outside, 'utf8')).toBe('secret');
  });

  it('validates owner', () => {
    for (const o of ['acme', '@', '@a b', '@-x', '@a;b']) {
      expect(() => installZforge({ ...base(repo('own')), owner: o })).toThrow(/invalid owner/);
    }
    expect(() => installZforge({ ...base(repo('own2')), owner: '@acme/security-team' })).not.toThrow();
  });

  it('refuses a malformed managed block', () => {
    const d = repo('badblock');
    writeFileSync(join(d, 'AGENTS.md'), '<!-- BEGIN zforge -->\nno end\n');
    expect(() => installZforge(base(d))).toThrow(/malformed/);
  });
});

describe('installZforge: review round 1', () => {
  const PRE = 'node .zforge/zforge.mjs hook pre-deploy';
  const sha = (c: string): string => c.repeat(40);

  it('adds our hook when the client has the same command under another matcher, with a warning', () => {
    const d = repo('hk1');
    mkdirSync(join(d, '.claude'));
    const mine = { hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: PRE }] }] } };
    writeFileSync(join(d, '.claude/settings.json'), JSON.stringify(mine));
    const r = installZforge(base(d));
    const s = JSON.parse(read(d, '.claude/settings.json'));
    expect(s.hooks.PreToolUse).toHaveLength(2);
    expect(s.hooks.PreToolUse[0]).toEqual(mine.hooks.PreToolUse[0]);
    expect(s.hooks.PreToolUse[1].matcher).toBe('Bash');
    expect(r.warnings.join('\n')).toContain(PRE);
    const again = installZforge(base(d));
    expect(again.written).toEqual([]);
    expect(JSON.parse(read(d, '.claude/settings.json')).hooks.PreToolUse).toHaveLength(2);
  });

  it('does not duplicate an exact (matcher, command, if) duplicate', () => {
    const d = repo('hk2');
    installZforge(base(d));
    const before = read(d, '.claude/settings.json');
    const r = installZforge(base(d));
    expect(read(d, '.claude/settings.json')).toBe(before);
    expect(r.warnings.join('\n')).not.toContain(PRE);
  });

  it('unions arrays, merges objects recursively, client scalars win', () => {
    const d = repo('arr');
    mkdirSync(join(d, '.claude'));
    writeFileSync(join(d, '.claude/settings.json'), JSON.stringify({ permissions: { deny: ['Read(.env)', 'X'], mode: 'client' }, model: 'm' }));
    const spy = vi.spyOn(claudeCodeAdapter, 'installFiles').mockImplementation((core, cfg) => {
      return [{ path: '.claude/settings.json', content: JSON.stringify({ permissions: { deny: ['X', 'Edit(./.zforge/**)'], mode: 'ours', extra: { a: 1 } }, model: 'ours', hooks: {} }) }];
    });
    try {
      installZforge(base(d));
      installZforge(base(d));
    } finally {
      spy.mockRestore();
    }
    const s = JSON.parse(read(d, '.claude/settings.json'));
    expect(s.permissions.deny).toEqual(['Read(.env)', 'X', 'Edit(./.zforge/**)']);
    expect(s.permissions.mode).toBe('client');
    expect(s.permissions.extra).toEqual({ a: 1 });
    expect(s.model).toBe('m');
  });

  it('moves the CODEOWNERS block to the end, warns, keeps the rest', () => {
    const d = repo('co');
    mkdirSync(join(d, '.github'));
    const o = { ...base(d), owner: '@acme/security' };
    installZforge(o);
    const blk = read(d, '.github/CODEOWNERS');
    writeFileSync(join(d, '.github/CODEOWNERS'), `* @acme/all\n\n${blk}\n/zforge.yaml @someone\n`);
    const r = installZforge(o);
    const t = read(d, '.github/CODEOWNERS');
    expect(t.startsWith('* @acme/all\n')).toBe(true);
    expect(t.endsWith(blk)).toBe(true);
    expect(t.indexOf('/zforge.yaml @someone')).toBeLessThan(t.indexOf('# BEGIN zforge'));
    expect(t.match(/BEGIN zforge/g)).toHaveLength(1);
    expect(r.warnings.join('\n')).toContain('moved above it');
    expect(installZforge(o).unchanged).toContain('.github/CODEOWNERS');
  });

  it('preserves CRLF in CODEOWNERS and AGENTS.md', () => {
    const d = repo('crlf');
    mkdirSync(join(d, '.github'));
    writeFileSync(join(d, '.github/CODEOWNERS'), '* @a\r\n/x @b\r\n');
    writeFileSync(join(d, 'AGENTS.md'), '# A\r\ntext\r\n');
    writeFileSync(join(d, 'CLAUDE.md'), '# C\r\n');
    const o = { ...base(d), owner: '@acme/security' };
    installZforge(o);
    for (const f of ['.github/CODEOWNERS', 'AGENTS.md', 'CLAUDE.md']) expect(read(d, f).replace(/\r\n/g, '').includes('\n'), f).toBe(false);
    expect(installZforge(o).written).toEqual([]);
  });

  it('installs with pins, idempotently, with no local-edit skip', () => {
    const d = repo('pins');
    const pins = { 'actions/checkout@v7': sha('a'), 'actions/setup-node@v7': sha('b'), 'actions/upload-artifact@v7': sha('c') };
    const r = installZforge({ ...base(d), pins });
    expect(read(d, '.github/workflows/zforge.yml')).toContain(`actions/checkout@${sha('a')}`);
    expect(r.warnings.join('\n')).not.toContain('pinned by tag');
    const again = installZforge({ ...base(d), pins });
    expect(again.skipped).toEqual([]);
    expect(again.written).toEqual([]);
    const two = repo('pins2');
    const partial = installZforge({ ...base(two), pins: { 'actions/checkout@v7': sha('a') } });
    expect(partial.warnings.join('\n')).not.toContain('pinned by tag');
    expect(read(two, '.github/workflows/zforge.yml')).toContain(`actions/checkout@${sha('a')}`);
    expect(read(two, '.github/workflows/zforge.yml')).toContain(`actions/setup-node@${NODE}`);
  });

  it('warns about the tag-pinned actions of this workflow only: a tool action when its tool is declared', () => {
    const d = repo('pins3');
    const WF = '.github/workflows/zforge.yml';
    const plain = installZforge(base(d)).warnings.join('\n');
    expect(plain).not.toContain('actions/setup-python');
    const p = join(d, 'zforge.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace(/^stack:\n/m, 'stack:\n  tools:\n    python: "3.12"\n'));
    const r = installZforge(base(d));
    expect(r.warnings.join('\n')).not.toContain('pinned by tag');
    expect(read(d, WF)).toContain(`actions/setup-python@${SHIPPED['actions/setup-python@v7']}`);
    // A locally edited workflow that names the actions by tag is kept: the warning names those it uses.
    writeFileSync(join(d, WF), `${read(d, WF).replace(/@[0-9a-f]{40}/g, (_m) => '@v0')}# mine\n`);
    const kept = installZforge(base(d));
    expect(kept.skipped).toEqual([WF]);
    const tags = kept.warnings.find((w) => w.includes('pinned by tag'))!;
    expect(tags).toContain('actions/setup-python@v0');
    expect(tags).not.toContain('actions/setup-java');
  });

  it('stack.tools: every setup action is pinned to its reviewed SHA by default, and a re-install keeps the SHAs', () => {
    const d = repo('pins-tools');
    const WF = '.github/workflows/zforge.yml';
    installZforge(base(d));
    const p = join(d, 'zforge.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace(/^stack:\n/m, 'stack:\n  tools:\n    node: "24"\n    python: "3.12"\n    java: "21"\n    go: "1.24"\n    dotnet: "8.0.x"\n'));
    const bare = { target: d, cliPath: cli, registryPath: registry };
    const r = installZforge(bare);
    const uses = (): string[] => [...read(d, WF).matchAll(/^\s*(?:- )?uses:\s+(\S+)/gm)].map((m) => m[1]!);
    // The token action is in a workflow of a project with github.app only.
    const reviewed = Object.entries(SHIPPED).filter(([ref]) => !ref.startsWith('actions/create-github-app-token@')).map(([ref, sha]) => `${ref.slice(0, ref.indexOf('@'))}@${sha}`);
    expect([...new Set(uses())].sort()).toEqual([...reviewed].sort());
    expect(r.warnings.join('\n')).not.toContain('pinned by tag');
    const rendered = read(d, WF);
    expect(installZforge(bare).written).toEqual([]);
    expect(read(d, WF)).toBe(rendered);
    // A bumped SHA of a setup action stays, as for the others.
    const bumped = 'd'.repeat(40);
    writeFileSync(join(d, WF), rendered.replaceAll(SHIPPED['actions/setup-python@v7']!, bumped));
    const again = installZforge(bare);
    expect(uses()).toContain(`actions/setup-python@${bumped}`);
    expect(again.warnings.join('\n')).toContain(`the pinned version of actions/setup-python (${bumped}) was kept`);
  });

  it('refuses malformed pins', () => {
    expect(() => installZforge({ ...base(repo('pins3')), pins: { 'actions/checkout@v7': 'nope' } })).toThrow(/40/);
  });

  it('refuses when a parent component is a file, before writing anything', () => {
    const d = repo('parentfile');
    mkdirSync(join(d, '.github'));
    writeFileSync(join(d, '.github/workflows'), 'x');
    expect(() => installZforge(base(d))).toThrow(/not a directory/);
    expect(existsSync(join(d, 'zforge.yaml'))).toBe(false);
    expect(existsSync(join(d, '.zforge'))).toBe(false);
  });

  it('validates defaultBranch and client', () => {
    for (const b of ['a..b', 'a//b', '/a', 'a/', '.a', 'a.', 'a@{b', 'x.lock', 'a b']) {
      expect(() => installZforge({ ...base(repo('br')), defaultBranch: b }), b).toThrow(/default branch/);
    }
    expect(() => installZforge({ ...base(repo('cl')), client: 'a\nb' })).toThrow(/client/);
    expect(() => installZforge({ ...base(repo('cl2')), client: 'x'.repeat(101) })).toThrow(/client/);
    expect(() => installZforge({ ...base(repo('ok')), defaultBranch: 'release/1.x' })).not.toThrow();
  });

  it('removes stale temp files for the files it writes', () => {
    const d = repo('tmpclean');
    writeFileSync(join(d, '.AGENTS.md.zforge-tmp-999'), 'junk');
    installZforge(base(d));
    expect(existsSync(join(d, '.AGENTS.md.zforge-tmp-999'))).toBe(false);
  });

  it('CLI --pins reads a JSON file', () => {
    const d = repo('clipins');
    const f = join(tmp, 'pins.json');
    writeFileSync(f, JSON.stringify({ 'actions/checkout@v7': sha('c') }));
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'install', '--harness', 'claude-code', '--target', d, '--client', 'a', '--cli', cli, '--registry', registry, '--pins', f], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(read(d, '.github/workflows/zforge.yml')).toContain(`actions/checkout@${sha('c')}`);
  });
});

describe('zforge install CLI', () => {
  const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'install', ...args], { encoding: 'utf8' });

  it('exits 0 and prints a line per path; warnings on stderr', () => {
    const d = repo('cli');
    chmodSync(cli, 0o755);
    const r = run(['--harness', 'claude-code', '--target', d, '--client', 'acme', '--cli', cli, '--registry', registry, '--core', CORE]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('written zforge.yaml\n');
    expect(r.stdout).toContain('written .github/workflows/zforge.yml\n');
    expect(r.stderr).toContain('warning:');
    const again = run(['--harness', 'claude-code', '--target', d, '--client', 'acme', '--cli', cli, '--registry', registry]);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('unchanged zforge.yaml\n');
    expect(again.stdout).not.toContain('written');
  });

  it('exits 1 on refusal and 2 on usage errors', () => {
    const d = repo('cli2');
    const r = run(['--harness', 'cursor', '--target', d, '--client', 'acme', '--cli', cli, '--registry', registry]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('adapter not implemented');
    expect(run(['--harness', 'claude-code', '--client', 'acme']).status).toBe(2);
    expect(run(['--harness', 'nope', '--target', d, '--client', 'a']).status).toBe(2);
    expect(run(['--harness', 'claude-code', '--auth', 'nope', '--target', d, '--client', 'a']).status).toBe(2);
  });

  it('--harness opencode is a usage error that names the removal; --harness nope no longer offers opencode', () => {
    const d = repo('cli-opencode');
    const r = run(['--harness', 'opencode', '--target', d, '--client', 'acme', '--cli', cli, '--registry', registry]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('OpenCode support was removed (2026-12-16); use claude-code or copilot');
    expect(existsSync(join(d, 'zforge.yaml'))).toBe(false);
    const bad = run(['--harness', 'nope', '--target', d, '--client', 'a']);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain('--harness must be claude-code, copilot or cursor');
    expect(bad.stderr).not.toMatch(/opencode/i);
  });

  it('--auth and --model reach the scaffold; the next step names the secret on stdout', () => {
    const d = repo('cli-auth');
    const r = run(['--harness', 'claude-code', '--auth', 'claude-licence', '--target', d, '--client', 'acme', '--cli', cli, '--registry', registry, '--core', CORE]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("one person's licence pays for every run on this repository");
    expect(r.stdout).toMatch(/^next: .*CLAUDE_CODE_OAUTH_TOKEN/m);
    expect(loadConfig(join(d, 'zforge.yaml')).agents[0]!.auth).toBe('claude-licence');
    const m = repo('cli-model');
    const r2 = run(['--harness', 'claude-code', '--auth', 'openrouter-key', '--model', 'anthropic/claude-sonnet-4.5', '--target', m, '--client', 'acme', '--cli', cli, '--registry', registry, '--core', CORE]);
    expect(r2.status, r2.stderr).toBe(0);
    expect(loadConfig(join(m, 'zforge.yaml')).agents[0]!.model).toBe('anthropic/claude-sonnet-4.5');
  });
});

describe('installZforge: sign-in (--auth, --model)', () => {
  const LICENCE = "one person's licence pays for every run on this repository";
  it('default claude-code install scaffolds an agents block with anthropic-key and names the secret to set', () => {
    const d = repo('auth-default');
    const r = installZforge(base(d));
    const text = read(d, 'zforge.yaml');
    expect(parse(text).agents).toEqual([{ harness: 'claude-code', auth: 'anthropic-key' }]);
    expect(parse(text).harness).toBeUndefined();
    expect(loadConfig(join(d, 'zforge.yaml')).agents).toEqual([{ harness: 'claude-code', auth: 'anthropic-key' }]);
    expect(r.next.join('\n')).toContain('ANTHROPIC_API_KEY');
    expect(r.warnings.join('\n')).not.toContain(LICENCE);
  });
  it('--auth claude-licence scaffolds an agents block that validates, warns about the licence and names its secret', () => {
    const d = repo('auth-licence');
    const r = installZforge({ ...base(d), auth: 'claude-licence' });
    const cfg = loadConfig(join(d, 'zforge.yaml'));
    expect(cfg.agents).toEqual([{ harness: 'claude-code', auth: 'claude-licence' }]);
    expect(r.warnings.join('\n')).toContain(LICENCE);
    expect(r.next.join('\n')).toContain('gh secret set CLAUDE_CODE_OAUTH_TOKEN');
    expect(r.next.join('\n')).not.toContain('ANTHROPIC_API_KEY');
    expect(read(d, '.github/workflows/zforge.yml')).toBe(renderWorkflow(cfg, getAdapter('claude-code'), { pins: SHIPPED }));
    expect(read(d, '.github/workflows/zforge.yml')).toContain('CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}');
  });
  it('--model reaches the agents entry; the workflow reads it when a run starts (claude-code)', () => {
    const d = repo('auth-model');
    const r = installZforge({ ...base(d), auth: 'openrouter-key', model: 'anthropic/claude-sonnet-4.5' });
    expect(loadConfig(join(d, 'zforge.yaml')).agents).toEqual([{ harness: 'claude-code', auth: 'openrouter-key', model: 'anthropic/claude-sonnet-4.5' }]);
    expect(read(d, '.github/workflows/zforge.yml')).toContain('${AGENT_MODEL:+--model "$AGENT_MODEL"}');
    expect(read(d, '.github/workflows/zforge.yml')).not.toContain('anthropic/claude-sonnet-4.5');
    expect(r.next.join('\n')).toContain('gh secret set OPENROUTER_API_KEY');
  });
  it('copilot-org needs no secret: the next step names none', () => {
    const d = repo('auth-org');
    const r = installZforge({ ...base(d), harness: 'copilot', auth: 'copilot-org' });
    expect(parse(read(d, 'zforge.yaml')).agents[0]).toMatchObject({ harness: 'copilot', auth: 'copilot-org' });
    expect(r.next.join('\n')).not.toMatch(/secret set|COPILOT_GITHUB_TOKEN/);
    expect(r.next.join('\n')).toMatch(/no secret/);
    expect(read(d, '.github/workflows/zforge.yml')).toContain('copilot-requests: write');
  });
  it('--model writes the top-level model, which reaches the agent and local runs', () => {
    const d = repo('top-model');
    installZforge({ ...base(d), model: 'claude-sonnet-5-6' });
    const text = read(d, 'zforge.yaml');
    expect(text).toMatch(/^model: "claude-sonnet-5-6"/m);
    expect(text).not.toMatch(/^ {4}model:/m);
    const c = loadConfig(join(d, 'zforge.yaml'));
    expect(c.agents[0]!.model).toBe('claude-sonnet-5-6');
    expect(c.localModel).toBe('claude-sonnet-5-6');
    // The workflow reads the model when a run starts; no id is written into it.
    const workflow = read(d, '.github/workflows/zforge.yml');
    expect(workflow).toContain('${AGENT_MODEL:+--model "$AGENT_MODEL"}');
    expect(workflow).not.toContain('claude-sonnet-5-6');
    // Re-installing with the same flag is accepted.
    expect(() => installZforge({ ...base(d), model: 'claude-sonnet-5-6' })).not.toThrow();
  });

  it('without --model the scaffold shows model as a commented line', () => {
    const d = repo('no-model');
    installZforge(base(d));
    expect(read(d, 'zforge.yaml')).toMatch(/^# model: <model id> /m);
    expect(loadConfig(join(d, 'zforge.yaml')).agents[0]!.model).toBeUndefined();
  });

  it('a re-install of a project with agents[].model moves nothing', () => {
    const d = repo('old-model');
    installZforge(base(d));
    const yaml = read(d, 'zforge.yaml').replace('    auth: anthropic-key\n', '    auth: anthropic-key\n    model: claude-opus-5-5\n');
    writeFileSync(join(d, 'zforge.yaml'), yaml);
    installZforge(base(d));
    const workflow = read(d, '.github/workflows/zforge.yml');
    const again = installZforge({ ...base(d), model: 'claude-opus-5-5' });
    expect(again.written).toEqual([]);
    expect(read(d, 'zforge.yaml')).toBe(yaml);
    expect(read(d, '.github/workflows/zforge.yml')).toBe(workflow);
    expect(workflow).toContain('${AGENT_MODEL:+--model "$AGENT_MODEL"}');
    expect(loadConfig(join(d, 'zforge.yaml')).agents[0]!.model).toBe('claude-opus-5-5');
  });

  it('warns, and does not fail, about a model setting that keeps model out or needs a newer Claude Code', () => {
    const d = repo('model-warnings');
    installZforge(base(d));
    const yaml = read(d, 'zforge.yaml')
      .replace(/^# model: .*$/m, 'model: claude-test-too-new\nlocalModel: claude-haiku-5-5')
      .replace('    auth: anthropic-key\n', '    auth: anthropic-key\n    model: claude-opus-5-5\n');
    writeFileSync(join(d, 'zforge.yaml'), yaml);
    const w = installZforge(base(d)).warnings.join('\n');
    expect(w).toContain('zforge.yaml: model: claude-test-too-new does not reach CI: agents[0].model is claude-opus-5-5');
    expect(w).toContain('does not reach local runs: localModel is claude-haiku-5-5');
    const fresh = repo('model-too-new');
    expect(installZforge({ ...base(fresh), model: 'claude-test-too-new' }).warnings.join('\n')).toMatch(/^zforge\.yaml: model: claude-test-too-new needs Claude Code 99\.0\.0 or later.*validate-config fails/m);
  });

  it('refuses a pair the harness does not support, a missing model, and openai-compatible (written by hand)', () => {
    expect(() => installZforge({ ...base(repo('auth-bad')), auth: 'copilot-org' })).toThrow(/auth copilot-org is not supported for harness claude-code/);
    expect(() => installZforge({ ...base(repo('auth-nomodel')), auth: 'openrouter-key' })).toThrow(/Claude models/);
    expect(() => installZforge({ ...base(repo('auth-oc')), harness: 'copilot', auth: 'openai-compatible', model: 'm' })).toThrow(/openai-compatible.*by hand/);
  });
  it('an existing harness: file is left alone; an --auth that differs from it is refused', () => {
    const d = repo('auth-legacy');
    installZforge(base(d));
    const legacy = read(d, 'zforge.yaml').replace(/agents:\n  - harness: claude-code\n    auth: anthropic-key\n/, 'harness: claude-code\n');
    expect(legacy).toContain('\nharness: claude-code\n');
    writeFileSync(join(d, 'zforge.yaml'), legacy);
    const r = installZforge(base(d));
    expect(r.unchanged).toContain('zforge.yaml');
    expect(read(d, 'zforge.yaml')).toBe(legacy);
    expect(r.next.join('\n')).toContain('ANTHROPIC_API_KEY');
    expect(installZforge({ ...base(d), auth: 'anthropic-key' }).unchanged).toContain('zforge.yaml');
    expect(() => installZforge({ ...base(d), auth: 'claude-licence' })).toThrow(/existing zforge.yaml has auth anthropic-key but --auth is claude-licence/);
    expect(() => installZforge({ ...base(d), model: 'claude-x' })).toThrow(/--model/);
  });
});

describe('installZforge: instruction files are protected', () => {
  it('idempotent claude install with CODEOWNERS keeps AGENTS.md/CLAUDE.md owned and is stable', () => {
    const d = repo('policy');
    installZforge({ ...base(d), owner: '@acme/security' });
    expect(read(d, '.github/CODEOWNERS')).toContain('/AGENTS.md @acme/security');
    expect(read(d, '.github/CODEOWNERS')).toContain('/CLAUDE.md @acme/security');
    const r = installZforge({ ...base(d), owner: '@acme/security' });
    expect(r.written).toEqual([]);
    expect(r.skipped).toEqual([]);
  });
});

describe('installZforge: the AI reviewer switch in a new zforge.yaml (2026-12-19)', () => {
  it('claude-code: written on, with a one-line comment; the workflow has the reviewer', async () => {
    const { validateConfigProblems } = await import('../src/cli/stage.js');
    const d = repo('ai-on');
    installZforge(base(d));
    const text = read(d, 'zforge.yaml');
    expect(text).toMatch(/\n# The AI reviewer reviews each change after verify[^\n]*false turns it off\.\naiReview:\n  enabled: true\n/);
    expect(parse(text).aiReview).toEqual({ enabled: true });
    const cfg = loadConfig(join(d, 'zforge.yaml'));
    expect(cfg.aiReview.enabled).toBe(true);
    expect(validateConfigProblems(cfg).filter((p) => p.startsWith('aiReview'))).toEqual([]);
    expect(read(d, '.github/workflows/zforge.yml')).toContain('workflow_dispatch');
  });
  it('copilot: written off, with a one-line comment saying why', () => {
    const d = repo('ai-off');
    installZforge({ ...base(d), harness: 'copilot' });
    const text = read(d, 'zforge.yaml');
    expect(text).toMatch(/\n# The AI reviewer needs claude-code; copilot cannot run it, so it is off\.\naiReview:\n  enabled: false\n/);
    expect(parse(text).aiReview).toEqual({ enabled: false });
    expect(read(d, '.github/workflows/zforge.yml')).not.toContain('harness-args');
  });
});

describe('installZforge: the network section of a new zforge.yaml (Task 14, 2026-12-21)', () => {
  it('a new Claude Code install gets network: { mode: report }, with a comment that says what report does', async () => {
    const { validateConfigProblems } = await import('../src/cli/stage.js');
    const d = repo('net-on');
    writeFileSync(join(d, 'package.json'), '{}');
    installZforge(base(d));
    const text = read(d, 'zforge.yaml');
    expect(parse(text).network).toEqual({ mode: 'report' });
    expect(text).toMatch(/\n# Network limits[^\n]*report[^\n]*\nnetwork:\n  mode: report\n/);
    // report still runs the agent and the tests as other accounts: the comment must say what can break.
    expect(text).toMatch(/\n# Network limits[^\n]*without sudo or Docker[^\n]*Docker-based tests[^\n]*\n/);
    const cfg = loadConfig(join(d, 'zforge.yaml'));
    expect(cfg.network?.mode).toBe('report');
    expect(validateConfigProblems(cfg).filter((p) => p.includes('network'))).toEqual([]);
    // The workflow has the set-up step: the mode is a literal of the render.
    expect(read(d, '.github/workflows/zforge.yml')).toContain('ZFORGE_NET_MODE: report');
  });
  it('a stack with no default package registry gets no network key (validate-config would refuse it), and a comment says how to add it', async () => {
    const { validateConfigProblems } = await import('../src/cli/stage.js');
    for (const [name, marker] of [['net-none', undefined], ['net-go', 'go.mod']] as const) {
      const d = repo(name);
      if (marker !== undefined) writeFileSync(join(d, marker), 'module x\n');
      installZforge(base(d));
      const text = read(d, 'zforge.yaml');
      expect(parse(text).network, name).toBeUndefined();
      expect(text).toMatch(/\n# Network limits[^\n]*network\.deps[^\n]*\n/);
      expect(validateConfigProblems(loadConfig(join(d, 'zforge.yaml'))).filter((p) => p.startsWith('network'))).toEqual([]);
      expect(read(d, '.github/workflows/zforge.yml')).not.toContain('net_setup');
    }
  });
  it('a new Copilot install has no network key (validate-config would refuse it)', () => {
    const d = repo('net-copilot');
    installZforge({ ...base(d), harness: 'copilot' });
    const text = read(d, 'zforge.yaml');
    expect(parse(text).network).toBeUndefined();
    expect(text).not.toMatch(/^network:/m);
    expect(read(d, '.github/workflows/zforge.yml')).not.toContain('net_setup');
  });
  it('a re-install never adds, changes or removes the key (Review Focus 1)', () => {
    const d = repo('net-reinstall');
    writeFileSync(join(d, 'package.json'), '{}');
    installZforge(base(d));
    // An existing install without the section: the file is left byte for byte, and the workflow has no limit.
    const without = read(d, 'zforge.yaml').replace(/\n# Network limits[^\n]*\nnetwork:\n  mode: report\n/, '\n');
    expect(without).not.toMatch(/^network:/m);
    writeFileSync(join(d, 'zforge.yaml'), without);
    const r = installZforge(base(d));
    expect(read(d, 'zforge.yaml')).toBe(without);
    expect(r.unchanged).toContain('zforge.yaml');
    expect(read(d, '.github/workflows/zforge.yml')).not.toContain('net_setup');
    // The same with mode: enforce chosen by hand: it stays.
    const enforce = without.replace('telemetry:', 'network:\n  mode: enforce\ntelemetry:');
    writeFileSync(join(d, 'zforge.yaml'), enforce);
    installZforge(base(d));
    expect(read(d, 'zforge.yaml')).toBe(enforce);
    expect(read(d, '.github/workflows/zforge.yml')).toContain('ZFORGE_NET_MODE: enforce');
  });
});

describe('installZforge: a re-install says when the AI reviewer default applies (2026-12-19)', () => {
  const dropKey = (d: string): string => {
    const text = read(d, 'zforge.yaml').replace(/\n# The AI reviewer[^\n]*\naiReview:\n  enabled: (true|false)\n/, '\n');
    expect(parse(text).aiReview).toBeUndefined();
    return text;
  };
  const onWarning = (w: string[]) => w.filter((x) => x.includes('AI reviewer is now on by default'));
  const offWarning = (w: string[]) => w.filter((x) => x.includes('AI reviewer is off by default'));
  it('a new scaffold writes the key and warns about neither', () => {
    const d = repo('ai-warn-new');
    const r = installZforge(base(d));
    expect(onWarning(r.warnings)).toEqual([]);
    expect(offWarning(r.warnings)).toEqual([]);
  });
  it('no key, Claude Code alone: one warning that the reviewer is now on, with what it adds and how to keep it off', () => {
    const d = repo('ai-warn-absent');
    installZforge(base(d));
    writeFileSync(join(d, 'zforge.yaml'), dropKey(d));
    const r = installZforge(base(d));
    expect(onWarning(r.warnings)).toEqual([
      'zforge.yaml: the AI reviewer is now on by default for claude-code (aiReview.enabled is not set); it adds agent runs for every change, a workflow_dispatch trigger and the restart job; set aiReview.enabled: false in zforge.yaml to keep it off',
    ]);
    expect(offWarning(r.warnings)).toEqual([]);
  });
  it('the key present (true or false): no warning', () => {
    for (const v of ['true', 'false']) {
      const d = repo(`ai-warn-${v}`);
      installZforge(base(d));
      writeFileSync(join(d, 'zforge.yaml'), dropKey(d) + `aiReview:\n  enabled: ${v}\n`);
      const r = installZforge(base(d));
      expect(onWarning(r.warnings), v).toEqual([]);
      expect(offWarning(r.warnings), v).toEqual([]);
    }
  });
  it('no key, Claude Code CI agent with copilot in localHarnesses: one notice naming the harness that keeps it off', () => {
    const d = repo('ai-warn-off');
    installZforge(base(d));
    writeFileSync(join(d, 'zforge.yaml'), dropKey(d) + 'localHarnesses: [copilot]\n');
    const r = installZforge(base(d));
    expect(onWarning(r.warnings)).toEqual([]);
    expect(offWarning(r.warnings)).toEqual([
      'zforge.yaml: the AI reviewer is off by default although the CI agent (claude-code) could run it: copilot in localHarnesses cannot (aiReview.enabled is not set); a change in the middle of an AI review goes on without it; set aiReview.enabled in zforge.yaml to choose',
    ]);
  });
});

describe('installZforge: copilot', () => {
  const cp = (d: string) => ({ ...base(d), harness: 'copilot' as const });
  it('succeeds with an unpinned placeholder that fails validation loudly, and warns', () => {
    const d = repo('cp');
    const r = installZforge({ ...cp(d), owner: '@acme/security' });
    const text = read(d, 'zforge.yaml');
    expect(text).toContain('# TODO: pin the Copilot CLI version you tested');
    expect(text).toContain('version: "TODO-pin-the-version"');
    expect(parse(text).agents).toEqual([{ harness: 'copilot', auth: 'copilot-licence', version: 'TODO-pin-the-version' }]);
    expect(() => loadConfig(join(d, 'zforge.yaml'))).toThrow(ConfigError);
    expect(() => loadConfig(join(d, 'zforge.yaml'))).toThrow(/agents\.0\.version/);
    expect(r.warnings.join('\n')).toMatch(/agents\[0\]\.version is a placeholder; validate-config fails/);
    const expected = ['.github/agents/reviewer.agent.md', '.github/copilot-instructions.md', 'AGENTS.md', ...readdirSync(join(CORE, 'skills')).map((s) => `.github/skills/${s}/SKILL.md`)];
    for (const f of expected) expect(r.written, f).toContain(f);
    expect(r.written).toContain('.github/skills/zforge-review/SKILL.md');
    expect(existsSync(join(d, '.claude'))).toBe(false);
    expect(existsSync(join(d, '.github/hooks'))).toBe(false);
    expect(existsSync(join(d, '.github/copilot'))).toBe(false);
    const wf = read(d, '.github/workflows/zforge.yml');
    expect(wf).toContain('npm install -g @github/copilot@0.0.0');
    expect(wf).toContain('COPILOT_GITHUB_TOKEN');
  });
  it('re-install after pinning renders the pinned version', () => {
    const d = repo('cp2');
    installZforge(cp(d));
    writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml').replace('"TODO-pin-the-version"', '"1.2.3"'));
    expect(loadConfig(join(d, 'zforge.yaml')).harnessVersion).toBe('1.2.3');
    const r = installZforge(cp(d));
    expect(read(d, '.github/workflows/zforge.yml')).toContain('npm install -g @github/copilot@1.2.3\n');
    expect(r.warnings.join('\n')).not.toMatch(/placeholder/);
  });
  it('keeps a client copilot-instructions.md and appends the pointer once', () => {
    const d = repo('cp3');
    mkdirSync(join(d, '.github'), { recursive: true });
    writeFileSync(join(d, '.github/copilot-instructions.md'), 'Client rules.\n');
    installZforge(cp(d));
    writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml').replace('"TODO-pin-the-version"', '"1.2.3"'));
    installZforge(cp(d));
    const t = read(d, '.github/copilot-instructions.md');
    expect(t.startsWith('Client rules.\n')).toBe(true);
    expect(t.match(/AGENTS\.md/g)).toHaveLength(1);
  });
  it('CODEOWNERS covers the copilot customisation paths for every harness; claude install writes none of them', () => {
    const paths = ['/.github/skills/', '/.github/agents/', '/.github/hooks/', '/.github/copilot/', '/.github/copilot-instructions.md', '/.github/instructions/', '/.github/mcp.json', '/.mcp.json', '/.agents/', '/AGENTS.md', '/CLAUDE.md'];
    for (const h of ['copilot', 'claude-code'] as const) {
      const d = repo(`co-${h}`);
      installZforge({ ...base(d), harness: h, owner: '@acme/security' });
      for (const p of paths) expect(read(d, '.github/CODEOWNERS'), p).toContain(`${p} @acme/security`);
    }
    const d = repo('co-claude');
    installZforge(base(d));
    expect(existsSync(join(d, '.github/skills'))).toBe(false);
    expect(existsSync(join(d, '.github/agents'))).toBe(false);
  });
});

describe('installZforge: an earlier OpenCode install (support removed 2026-12-16)', () => {
  const REMOVED = 'OpenCode support was removed (2026-12-16); use claude-code or copilot';
  it('refuses a zforge.yaml that still names opencode, and writes nothing', () => {
    for (const [name, yaml] of [
      ['oc-agents', 'agents:\n  - harness: opencode\n    auth: anthropic-key\n    model: anthropic/x\n    version: 2.5.1\n'],
      ['oc-local', 'agents: []\nlocalHarnesses: [opencode]\n'],
    ] as const) {
      const d = repo(name);
      installZforge(base(d));
      const before = read(d, '.github/workflows/zforge.yml');
      writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml').replace(/agents:\n  - harness: claude-code\n    auth: anthropic-key\n/, yaml));
      expect(() => installZforge(base(d)), name).toThrow(ConfigError);
      expect(() => installZforge(base(d)), name).toThrow(REMOVED);
      expect(read(d, '.github/workflows/zforge.yml')).toBe(before);
    }
  });
  it('the API refuses harness opencode with the same message', () => {
    expect(() => installZforge({ ...base(repo('oc-api')), harness: 'opencode' as never })).toThrow(REMOVED);
  });
  it('leaves opencode.json and .opencode/ in place, warns that nothing uses them, and keeps them protected', () => {
    const d = repo('oc-leftover');
    installZforge(base(d));
    writeFileSync(join(d, 'opencode.json'), '{"permissions":[]}\n');
    mkdirSync(join(d, '.opencode/agents'), { recursive: true });
    writeFileSync(join(d, '.opencode/agents/reviewer.md'), 'old\n');
    const r = installZforge(base(d));
    expect(read(d, 'opencode.json')).toBe('{"permissions":[]}\n');
    expect(read(d, '.opencode/agents/reviewer.md')).toBe('old\n');
    const w = r.warnings.join('\n');
    expect(w).toMatch(/opencode\.json, \.opencode\/: .*OpenCode support was removed \(2026-12-16\).*no longer installs, updates or uses them.*delete them in a reviewed commit/);
    expect(r.written.concat(r.unchanged).some((f) => /opencode/.test(f))).toBe(false);
    expect(Object.keys(JSON.parse(read(d, '.zforge/MANIFEST.json')).files).some((f) => /opencode/.test(f))).toBe(false);
    // The protected-path list is in the trusted steps' shared prelude.
    expect(read(d, '.zforge/prelude.sh')).toContain(' .opencode opencode.json opencode.jsonc ');
    expect(installZforge(base(repo('oc-none'))).warnings.join('\n')).not.toMatch(/opencode/i);
  });
});

describe("installZforge: the client's own tools (trial findings)", () => {
  it('a client that uses Prettier gets the zforge files ignored, once', () => {
    // Seen on a real app: `prettier -c .` in its CI failed on zforge's files and blocked the install.
    const d = repo('prettier');
    writeFileSync(join(d, '.prettierignore'), 'pnpm-lock.yaml\n');
    installZforge(base(d));
    const ignore = read(d, '.prettierignore');
    expect(ignore.startsWith('pnpm-lock.yaml\n')).toBe(true);
    for (const e of ['.zforge/', 'zforge-evidence/', 'AGENTS.md', '.claude/agents/reviewer.md', '.claude/skills/zforge-plan/SKILL.md']) {
      expect(ignore.split('\n'), e).toContain(e);
    }
    expect(ignore).not.toContain('CLAUDE.md');
    installZforge(base(d));
    expect(read(d, '.prettierignore')).toBe(ignore);
  });

  it('Prettier named only in package.json still counts; without Prettier no file is added', () => {
    const d = repo('prettier-dep');
    writeFileSync(join(d, 'package.json'), '{"devDependencies":{"prettier":"3.0.0"}}');
    installZforge(base(d));
    expect(read(d, '.prettierignore')).toContain('.zforge/');
    const none = repo('no-prettier');
    installZforge(base(none));
    expect(existsSync(join(none, '.prettierignore'))).toBe(false);
  });

  it('a client that uses ESLint is told to ignore .zforge/', () => {
    const d = repo('eslint');
    writeFileSync(join(d, 'eslint.config.js'), 'export default [];\n');
    expect(installZforge(base(d)).warnings.join('\n')).toContain('.zforge/**');
    expect(installZforge(base(repo('no-eslint'))).warnings.join('\n')).not.toContain('.zforge/**');
  });

  it('a client whose build runs the nohttp check is told to leave the zforge folders out of it', () => {
    for (const [i, f] of ['pom.xml', 'build.gradle', 'build.gradle.kts'].entries()) {
      const d = repo(`nohttp-${i}`);
      writeFileSync(join(d, f), 'io.spring.nohttp:nohttp-checkstyle\n');
      const said = installZforge(base(d)).warnings.join('\n');
      expect(said, f).toContain('nohttp');
      for (const folder of ['.zforge', '.claude', 'zforge-evidence', 'zforge-work']) expect(said, f).toContain(folder);
    }
    const plain = repo('no-nohttp');
    writeFileSync(join(plain, 'pom.xml'), '<project/>\n');
    expect(installZforge(base(plain)).warnings.join('\n')).not.toContain('nohttp');
  });

  it("writes the repository's own default branch into a new zforge.yaml", () => {
    const d = repo('branch');
    spawnSync('git', ['-C', d, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/goshujin']);
    installZforge(base(d));
    expect(loadConfig(join(d, 'zforge.yaml')).codeHost.defaultBranch).toBe('goshujin');
  });

  it('says so when the default branch cannot be found', () => {
    const r = installZforge(base(repo('no-remote')));
    expect(r.warnings.join('\n')).toContain('could not find the default branch');
  });
});

describe('installZforge: local harnesses', () => {
  it('installs files for local harnesses too', () => {
    const d = repo('local-h');
    installZforge(base(d));
    writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml') + 'localHarnesses: [copilot, claude-code]\n');
    const r = installZforge(base(d));
    for (const f of ['.github/copilot-instructions.md', '.github/agents/reviewer.agent.md', 'AGENTS.md', '.claude/settings.json']) expect(r.written.concat(r.unchanged), f).toContain(f);
    expect(r.next.join('\n')).toContain('ANTHROPIC_API_KEY');
  });
  it('agents: [] installs every local harness, an agent-less workflow and names no secret', () => {
    const d = repo('local-only');
    installZforge(base(d));
    const text = read(d, 'zforge.yaml').replace(/agents:\n  - harness: claude-code\n    auth: anthropic-key\n/, 'agents: []\nlocalHarnesses: [claude-code, copilot]\n');
    expect(text).toContain('agents: []');
    writeFileSync(join(d, 'zforge.yaml'), text);
    const r = installZforge(base(d));
    expect(read(d, '.github/copilot-instructions.md')).toContain('AGENTS.md');
    expect(read(d, '.github/workflows/zforge.yml')).not.toMatch(/secrets\.|harness-setup/);
    expect(r.next.join('\n')).not.toMatch(/secret set/);
    expect(r.next.join('\n')).toMatch(/no CI agent/);
    expect(r.next).toContainEqual(expect.stringContaining('create the label for local runs: gh label create zforge:local --repo <owner>/<repo>'));
    expect(r.next).toContainEqual(expect.stringContaining('validate-config --remote --repo <owner>/<repo>'));
    expect(installZforge(base(d)).written).toEqual([]);
  });
  it('agents: [] accepts --harness for any harness in localHarnesses, and refuses others', () => {
    const d = repo('local-only-harness');
    installZforge(base(d));
    writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml').replace(/agents:\n  - harness: claude-code\n    auth: anthropic-key\n/, 'agents: []\nlocalHarnesses: [claude-code, copilot]\n'));
    expect(() => installZforge({ ...base(d), harness: 'copilot' })).not.toThrow();
    writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml').replace('localHarnesses: [claude-code, copilot]', 'localHarnesses: [copilot]'));
    expect(() => installZforge(base(d))).toThrow(/localHarnesses/);
  });
});

describe('installZforge: ticket form', () => {
  const FORM = '.github/ISSUE_TEMPLATE/zforge-change.yml';

  it('installs the ticket form without labels, with the Jira field only when configured', () => {
    const d = repo('form');
    const r = installZforge({ ...base(d), owner: '@acme/security' });
    expect(r.written).toContain(FORM);
    const form = parse(read(d, FORM));
    expect(form.labels).toBeUndefined();
    const labels = form.body.map((b: { attributes?: { label?: string } }) => b.attributes?.label);
    expect(labels).toEqual(['Problem', 'Desired outcome', 'Acceptance criteria', 'Links and context', 'Out of scope']);
    expect(read(d, '.github/CODEOWNERS')).not.toContain('ISSUE_TEMPLATE');
    expect(JSON.parse(read(d, '.zforge/MANIFEST.json')).files[FORM]).toBeDefined();
    expect(read(d, 'zforge.yaml')).toContain('# jira:\n#   projectKey: ABC');

    writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml') + 'jira:\n  projectKey: ABC\n');
    installZforge({ ...base(d), owner: '@acme/security' });
    const withJira = parse(read(d, FORM));
    expect(withJira.body[0].attributes.label).toBe('Jira ticket');
    expect(withJira.body[0].validations.required).toBe(true);
    expect(withJira.labels).toBeUndefined();
  });

  it('with jira.tickets, writes the Jira description template (same sections as the form) and names the token; off, nothing', () => {
    const d = repo('jira-tickets');
    const off = installZforge({ ...base(d), owner: '@acme/security' });
    expect(existsSync(join(d, '.zforge/jira-ticket-template.md'))).toBe(false);
    expect(off.next.join('\n')).not.toMatch(/jira/i);
    writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml') + 'jira:\n  projectKey: ABC\n  tickets: true\n  email: f@acme.example\n  site: acme.atlassian.net\n');
    const on = installZforge({ ...base(d), owner: '@acme/security' });
    const t = read(d, '.zforge/jira-ticket-template.md');
    const form = parse(read(d, FORM));
    const formLabels = form.body.map((b: { attributes?: { label?: string } }) => b.attributes?.label).filter((l: string) => l !== 'Jira ticket');
    expect([...t.matchAll(/^## (.+)$/gm)].map((m) => m[1])).toEqual(formLabels);
    expect(t).toContain('gh workflow run zforge.yml -f change=ABC-123');
    expect(JSON.parse(read(d, '.zforge/MANIFEST.json')).files['.zforge/jira-ticket-template.md']).toBeDefined();
    expect(on.next.join('\n')).toContain('gh secret set JIRA_API_TOKEN --repo <owner>/<repo>');
    expect(on.next.join('\n')).not.toContain('JIRA_EMAIL');
    writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml').replace('  email: f@acme.example\n', ''));
    const noMail = installZforge({ ...base(d), owner: '@acme/security' }).next.join('\n');
    expect(noMail).toContain('gh secret set JIRA_EMAIL --repo <owner>/<repo>');
    expect(noMail).not.toMatch(/undefined|jira\.email\)/);
  });

  it('keeps a client form of the same name and warns', () => {
    const d = repo('form-own');
    mkdirSync(join(d, '.github/ISSUE_TEMPLATE'), { recursive: true });
    writeFileSync(join(d, FORM), 'name: mine\n');
    const r = installZforge(base(d));
    expect(read(d, FORM)).toBe('name: mine\n');
    expect(r.skipped).toContain(FORM);
    expect(r.warnings.join('\n')).toContain(`${FORM}: local edits detected`);
  });
});

describe('installZforge: the workflow and .zforge/prelude.sh are a pair', () => {
  it('warns when one of them keeps local edits and the other does not', () => {
    const d = repo('pair');
    installZforge(base(d));
    writeFileSync(join(d, '.zforge/prelude.sh'), read(d, '.zforge/prelude.sh') + 'echo local\n');
    const r = installZforge(base(d));
    expect(r.skipped).toEqual(['.zforge/prelude.sh']);
    expect(r.warnings.join('\n')).toContain('.zforge/prelude.sh was left as is (local edits) but .github/workflows/zforge.yml was not');
    // --force writes both again, and nothing is left to warn about.
    const f = installZforge({ ...base(d), force: true });
    expect(read(d, '.zforge/prelude.sh')).toBe(PRELUDE_CORE);
    expect(f.warnings.join('\n')).not.toContain('was left as is (local edits) but');
  });
});


describe('installZforge: local resources (environments)', () => {
  const D = `sha256:${'a'.repeat(64)}`;
  const PG = `postgres:16.4@${D}`;
  const today = (): string => new Date().toISOString().slice(0, 10);
  const pgEntry = (): Record<string, unknown> => ({ name: 'image:postgres', version: D, license: 'PostgreSQL', reviewedAt: today(), source: 'https://hub.docker.com/_/postgres' });
  const dbResource = { db: { local: { pack: 'container@1', image: PG, port: 5432, env: { POSTGRES_PASSWORD: 'postgres' }, outputs: { url: 'postgres://postgres:postgres@localhost:{port}/postgres' } } } };
  /** Installs once (scaffolds zforge.yaml), then edits the file as a person would: environments and thirdParty. */
  function configured(name: string, environments: unknown, extraThirdParty: Record<string, unknown>[] = []): string {
    const d = repo(name);
    installZforge(base(d));
    const cfg = parse(read(d, 'zforge.yaml')) as Record<string, unknown>;
    cfg['environments'] = environments;
    cfg['thirdParty'] = [...(cfg['thirdParty'] as unknown[]), ...extraThirdParty];
    writeFileSync(join(d, 'zforge.yaml'), JSON.stringify(cfg));
    return d;
  }

  it('without environments the catalog packs are not copied', () => {
    const d = repo('noenv');
    installZforge(base(d));
    expect(existsSync(join(d, '.zforge/packs'))).toBe(false);
  });

  it('writes the catalog packs under .zforge/packs and tracks them in the manifest', () => {
    const d = configured('packs', { resources: dbResource }, [pgEntry()]);
    const r = installZforge(base(d));
    for (const f of ['pack.yaml', 'README.md']) {
      expect(read(d, `.zforge/packs/container/${f}`)).toBe(readFileSync(join(CORE, 'packs/container', f), 'utf8'));
      expect(JSON.parse(read(d, '.zforge/MANIFEST.json')).files).toHaveProperty([`.zforge/packs/container/${f}`]);
    }
    expect(r.written).toContain('.zforge/packs/azurite/pack.yaml');
  });

  it('renders the services of a container resource and tells the person to commit the workflow', () => {
    const d = configured('render', { resources: dbResource }, [pgEntry()]);
    const r = installZforge(base(d));
    const w = parse(read(d, '.github/workflows/zforge.yml'));
    expect(w.jobs.run.services['fx-db'].image).toBe(PG);
    expect(JSON.stringify(w.jobs.run.steps)).toContain('ZFORGE_DB_URL');
    expect(r.next.join('\n')).toContain('local resources changed: commit .github/workflows/zforge.yml with zforge.yaml');
  });

  it('a catalog pack image comes from the zforge registry and is recorded in the manifest', () => {
    const d = configured('azurite', { resources: { files: { local: { pack: 'azurite@1' } } } });
    installZforge(base(d));
    expect(JSON.parse(read(d, '.zforge/MANIFEST.json')).thirdParty.map((e: { name: string }) => e.name)).toContain('image:mcr.microsoft.com/azure-storage/azurite');
    expect(parse(read(d, '.github/workflows/zforge.yml')).jobs.run.services['fx-files']).toBeDefined();
  });

  it('refuses an image without a thirdParty entry, before writing anything', () => {
    const d = configured('noentry', { resources: dbResource });
    const before = read(d, '.github/workflows/zforge.yml');
    expect(() => installZforge(base(d))).toThrow(/image postgres:16\.4@sha256:a+: add a reviewed thirdParty entry/);
    expect(read(d, '.github/workflows/zforge.yml')).toBe(before);
    expect(existsSync(join(d, '.zforge/packs'))).toBe(false);
  });

  it('refuses a stale thirdParty entry for an image', () => {
    const d = configured('stale', { resources: dbResource }, [{ ...pgEntry(), reviewedAt: '2020-01-01' }]);
    expect(() => installZforge(base(d))).toThrow(/image:postgres.*reviewedAt is older/);
  });

  it('a client pack needs its hash, and the hash is checked', () => {
    const unit = `id: mine\nversion: 1.0.0\nlevels: [local]\nunits:\n  - name: main\n    image: postgres:16.4@${D}\n    start: service\n    ports: [5432]\ninputs: {}\noutputs:\n  host: localhost\n`;
    const d = configured('client', { resources: { thing: { local: { pack: 'mine@1' } } }, packs: {} }, [pgEntry()]);
    mkdirSync(join(d, 'zforge-packs/mine'), { recursive: true });
    writeFileSync(join(d, 'zforge-packs/mine/pack.yaml'), unit);
    expect(() => installZforge(base(d))).toThrow(/environments\.packs\.mine/);
    const hash = spawnSync(process.execPath, [cli, 'validate-config', '--pack-hash', join(d, 'zforge-packs/mine')], { encoding: 'utf8' }).stdout.trim();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const cfg = parse(read(d, 'zforge.yaml')) as Record<string, any>;
    cfg['environments'].packs = { mine: hash };
    writeFileSync(join(d, 'zforge.yaml'), JSON.stringify(cfg));
    const r = installZforge(base(d));
    expect(r.warnings.join('\n')).toMatch(/CODEOWNERS rule for \/zforge-packs\//);
    expect(installZforge({ ...base(d), owner: '@acme/sec' }).warnings.join('\n')).not.toMatch(/CODEOWNERS rule for \/zforge-packs\//);
    writeFileSync(join(d, 'zforge-packs/mine/pack.yaml'), unit + '# changed\n');
    expect(() => installZforge(base(d))).toThrow(/zforge-packs\/mine does not match environments\.packs\.mine/);
  });

  it('a second install after a change to environments rewrites the workflow', () => {
    const d = configured('again', { resources: dbResource }, [pgEntry()]);
    installZforge(base(d));
    const cfg = parse(read(d, 'zforge.yaml')) as Record<string, any>;
    cfg['environments'].resources.cache = { local: { pack: 'container@1', image: PG, port: 6379 } };
    writeFileSync(join(d, 'zforge.yaml'), JSON.stringify(cfg));
    const r = installZforge(base(d));
    expect(r.written).toContain('.github/workflows/zforge.yml');
    expect(Object.keys(parse(read(d, '.github/workflows/zforge.yml')).jobs.run.services).sort()).toEqual(['fx-cache', 'fx-db']);
  });
});

describe('profiles: needs through a shipped profile', () => {
  const CORE_DIR = resolve('core');
  const shaOf = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex');
  function withProfile(name: string, profile: string, needs: Record<string, unknown>): { d: string; sha: string } {
    const d = repo(name);
    installZforge(base(d));
    const added = addProfile({ target: d, name: profile, coreDir: CORE_DIR });
    const cfg = parse(read(d, 'zforge.yaml')) as Record<string, unknown>;
    cfg['environments'] = { profile, profileSha256: added.sha256, needs };
    writeFileSync(join(d, 'zforge.yaml'), JSON.stringify(cfg));
    return { d, sha: added.sha256 };
  }

  it('profile add copies the file and prints the hash; a second call keeps it; an edited file is kept without force', () => {
    const d = repo('padd');
    const a = addProfile({ target: d, name: 'local-only', coreDir: CORE_DIR });
    expect(a.written).toBe(true);
    expect(a.path).toBe(join(d, 'zforge-packs/profiles/local-only.yaml'));
    expect(a.sha256).toBe(shaOf(join(CORE_DIR, 'profiles/local-only.yaml')));
    expect(addProfile({ target: d, name: 'local-only', coreDir: CORE_DIR }).written).toBe(false);
    writeFileSync(a.path, 'edited\n');
    const kept = addProfile({ target: d, name: 'local-only', coreDir: CORE_DIR });
    expect(kept.written).toBe(false);
    expect(readFileSync(a.path, 'utf8')).toBe('edited\n');
    expect(addProfile({ target: d, name: 'local-only', coreDir: CORE_DIR, force: true }).written).toBe(true);
    expect(() => addProfile({ target: d, name: 'nope', coreDir: CORE_DIR })).toThrow(/no shipped profile nope/);
    expect(() => addProfile({ target: d, name: '../x', coreDir: CORE_DIR })).toThrow(/profile name/);
  });

  it('the install resolves needs through the copied profile', () => {
    const { d } = withProfile('pneeds', 'local-only', { db: { type: 'postgres' } });
    installZforge(base(d));
    const w = read(d, '.github/workflows/zforge.yml');
    expect(parse(w).jobs.run.services['fx-db'].image).toMatch(/^postgres:16\.16@sha256:/);
    expect(w).toContain('ZFORGE_DB_URL');
  });

  it('aws-standard resolves an s3 need to LocalStack', () => {
    const { d } = withProfile('paws', 'aws-standard', { files: { type: 's3' } });
    installZforge(base(d));
    expect(parse(read(d, '.github/workflows/zforge.yml')).jobs.run.services['fx-files'].image).toMatch(/^localstack\/localstack:/);
  });

  it('an edited profile fails the hash check', () => {
    const { d } = withProfile('pedit', 'local-only', { db: { type: 'postgres' } });
    writeFileSync(join(d, 'zforge-packs/profiles/local-only.yaml'), read(d, 'zforge-packs/profiles/local-only.yaml') + '# x\n');
    expect(() => installZforge(base(d))).toThrow(/zforge-packs\/profiles\/local-only\.yaml does not match environments\.profileSha256/);
  });

  it('an edited profile needs the client\'s own entries for its images', () => {
    const { d } = withProfile('pown', 'local-only', { db: { type: 'postgres' } });
    const p = join(d, 'zforge-packs/profiles/local-only.yaml');
    writeFileSync(p, read(d, 'zforge-packs/profiles/local-only.yaml') + '# mine\n');
    const cfg = parse(read(d, 'zforge.yaml')) as Record<string, any>;
    cfg['environments'].profileSha256 = shaOf(p);
    writeFileSync(join(d, 'zforge.yaml'), JSON.stringify(cfg));
    expect(() => installZforge(base(d))).toThrow(/image postgres:16\.16@sha256:[0-9a-f]+: add a reviewed thirdParty entry/);
  });

  it('the CODEOWNERS block names /zforge-packs/; without --owner the warning names zforge-packs/', () => {
    const { d } = withProfile('pco', 'local-only', { db: { type: 'postgres' } });
    const w = installZforge(base(d));
    expect(w.warnings.join('\n')).toContain('zforge-packs/ holds the profile that decides what every project\'s needs become');
    installZforge({ ...base(d), owner: '@acme/security' });
    expect(read(d, '.github/CODEOWNERS')).toContain('/zforge-packs/ @acme/security');
  });

  it('a need with no profile file is refused with a pointer to profile add', () => {
    const d = repo('pmiss');
    installZforge(base(d));
    const cfg = parse(read(d, 'zforge.yaml')) as Record<string, unknown>;
    cfg['environments'] = { profile: 'local-only', profileSha256: 'a'.repeat(64), needs: { db: { type: 'postgres' } } };
    writeFileSync(join(d, 'zforge.yaml'), JSON.stringify(cfg));
    expect(() => installZforge(base(d))).toThrow(/zforge profile add local-only/);
  });
});

describe('installZforge: the project keeps its own CODEOWNERS', () => {
  const owner = '@acme/security';
  const put = (d: string, p: string, text: string): void => {
    mkdirSync(join(d, p, '..'), { recursive: true });
    writeFileSync(join(d, p), text);
  };
  const BLOCK_END = '# END zforge';

  it('root file only: the block is appended there, after the client rules; no .github/CODEOWNERS', () => {
    const d = repo('co-root');
    put(d, 'CODEOWNERS', '* @acme/all\n/src/ @acme/dev\n');
    const r = installZforge({ ...base(d), owner });
    const t = read(d, 'CODEOWNERS');
    expect(t.startsWith('* @acme/all\n/src/ @acme/dev\n\n# BEGIN zforge\n')).toBe(true);
    expect(t.endsWith(`${BLOCK_END}\n`)).toBe(true);
    expect(t).toContain(`/.zforge/ ${owner}`);
    expect(existsSync(join(d, '.github/CODEOWNERS'))).toBe(false);
    expect(r.written).toContain('CODEOWNERS');
    expect(r.warnings.join('\n')).not.toContain('ignored by GitHub');
    expect(installZforge({ ...base(d), owner }).written).toEqual([]);
  });

  it('docs file only, CRLF: the block goes there and the file stays CRLF, block last', () => {
    const d = repo('co-docs');
    put(d, 'docs/CODEOWNERS', '* @acme/all\r\n');
    installZforge({ ...base(d), owner });
    const t = read(d, 'docs/CODEOWNERS');
    expect(t.startsWith('* @acme/all\r\n')).toBe(true);
    expect(t.endsWith(`${BLOCK_END}\r\n`)).toBe(true);
    expect(t.replace(/\r\n/g, '')).not.toContain('\n');
    expect(existsSync(join(d, '.github/CODEOWNERS'))).toBe(false);
    expect(existsSync(join(d, 'CODEOWNERS'))).toBe(false);
  });

  it('.github and root both present: .github gets the block and a warning says the root file is ignored', () => {
    const d = repo('co-both');
    put(d, '.github/CODEOWNERS', '* @acme/gh\n');
    put(d, 'CODEOWNERS', '* @acme/root\n');
    const r = installZforge({ ...base(d), owner });
    expect(read(d, '.github/CODEOWNERS')).toContain('# BEGIN zforge');
    expect(read(d, 'CODEOWNERS')).toBe('* @acme/root\n');
    expect(r.warnings).toContainEqual(expect.stringMatching(/^CODEOWNERS: ignored by GitHub.*\.github\/CODEOWNERS/));
    expect(r.warnings.join('\n')).not.toContain('not in force');
  });

  it('a block-only .github/CODEOWNERS that hides the project file: the repair hint, and the repair works', () => {
    const d = repo('co-repair');
    installZforge({ ...base(d), owner });
    put(d, 'CODEOWNERS', '* @acme/all\n');
    const r = installZforge({ ...base(d), owner });
    const w = r.warnings.join('\n');
    expect(w).toContain("the project's rules in CODEOWNERS are not in force since an earlier install");
    expect(w).toContain('delete .github/CODEOWNERS and re-run the install with --owner');
    expect(w).not.toContain('ignored by GitHub');
    rmSync(join(d, '.github/CODEOWNERS'));
    installZforge({ ...base(d), owner });
    expect(read(d, 'CODEOWNERS').startsWith('* @acme/all\n')).toBe(true);
    expect(read(d, 'CODEOWNERS')).toContain('# BEGIN zforge');
    expect(existsSync(join(d, '.github/CODEOWNERS'))).toBe(false);
  });

  it.each([
    ['a symlinked root CODEOWNERS', (d: string) => {
      put(d, 'docs/CODEOWNERS', '* @a\n');
      symlinkSync('docs/CODEOWNERS', join(d, 'CODEOWNERS'));
    }, 'CODEOWNERS', 'docs/CODEOWNERS', 'replace the link with a regular file'],
    ['a symlinked docs folder', (d: string) => {
      put(d, 'site/CODEOWNERS', '* @a\n');
      symlinkSync('site', join(d, 'docs'));
    }, 'docs', 'site/CODEOWNERS', 'replace the linked folder with a real folder'],
  ])('%s: installs, writes no CODEOWNERS through it and says what to do', (_name, setup, link, real, repair) => {
    const d = repo('co-link');
    setup(d);
    const r = installZforge({ ...base(d), owner });
    expect(r.written).toContain('.zforge/zforge.mjs');
    expect(read(d, real)).toBe('* @a\n');
    expect(existsSync(join(d, '.github/CODEOWNERS'))).toBe(false);
    const w = r.warnings.find((x) => x.startsWith(`${link} is a symlink`));
    expect(w).toContain('no zforge rules were added');
    expect(w).toContain(`${repair} and re-run the install with --owner`);
    expect(w).toContain('/.zforge/');
  });

  it('an earlier regular file gets the block even when a later candidate is a link', () => {
    const d = repo('co-link-later');
    put(d, 'CODEOWNERS', '* @a\n');
    put(d, 'site/CODEOWNERS', '* @b\n');
    symlinkSync('site', join(d, 'docs'));
    const r = installZforge({ ...base(d), owner });
    expect(read(d, 'CODEOWNERS')).toContain('# BEGIN zforge');
    expect(read(d, 'site/CODEOWNERS')).toBe('* @b\n');
    expect(r.warnings.join('\n')).not.toContain('is a symlink');
  });

  it.each([
    ['.github/CODEOWNERS', (d: string) => { mkdirSync(join(d, '.github')); symlinkSync('../owners', join(d, '.github/CODEOWNERS')); }],
    ['.github', (d: string) => { mkdirSync(join(d, 'gh')); symlinkSync('gh', join(d, '.github')); }],
  ])('a symlinked %s is still refused', (_name, setup) => {
    const d = repo('co-gh-link');
    writeFileSync(join(d, 'owners'), '* @a\n');
    setup(d);
    expect(() => installZforge({ ...base(d), owner })).toThrow(/symlink/);
    expect(read(d, 'owners')).toBe('* @a\n');
  });

  it('root and docs both hidden by a block-only .github/CODEOWNERS: only the root file gets the repair hint', () => {
    const d = repo('co-repair2');
    installZforge({ ...base(d), owner });
    put(d, 'CODEOWNERS', '* @acme/all\n');
    put(d, 'docs/CODEOWNERS', '* @acme/docs\n');
    const r = installZforge({ ...base(d), owner });
    expect(r.warnings.filter((w) => w.includes('not in force'))).toEqual([expect.stringContaining('rules in CODEOWNERS are')]);
    expect(r.warnings).toContainEqual(expect.stringMatching(/^docs\/CODEOWNERS: ignored by GitHub/));
  });

  it('a symlink or a folder further down the list never stops the install', () => {
    const d = repo('co-later');
    put(d, '.github/CODEOWNERS', '* @a\n');
    symlinkSync('nowhere', join(d, 'CODEOWNERS'));
    mkdirSync(join(d, 'docs/CODEOWNERS'), { recursive: true });
    expect(() => installZforge({ ...base(d), owner })).not.toThrow();
  });
});

describe('installZforge: action version bumps in zforge.yml', () => {
  const WF = '.github/workflows/zforge.yml';
  const MAN = '.zforge/MANIFEST.json';
  const sha = (c: string): string => c.repeat(40);
  const pins = { 'actions/checkout@v7': sha('a'), 'actions/setup-node@v7': sha('b'), 'actions/upload-artifact@v7': sha('c') };
  const edit = (d: string, f: (t: string) => string): string => {
    const before = read(d, WF);
    const after = f(before);
    expect(after).not.toBe(before);
    writeFileSync(join(d, WF), after);
    return after;
  };
  const manifest = (d: string): { files: Record<string, string>; workflowActions?: Record<string, string> } => JSON.parse(read(d, MAN));

  it('the manifest records the rendered refs', () => {
    const d = repo('bump-man');
    installZforge(base(d));
    expect(manifest(d).workflowActions).toEqual({ 'actions/checkout': CO, 'actions/setup-node': NODE, 'actions/upload-artifact': UPLOAD });
    installZforge({ ...base(d), pins });
    expect(manifest(d).workflowActions).toEqual({ 'actions/checkout': sha('a'), 'actions/setup-node': sha('b'), 'actions/upload-artifact': sha('c') });
  });

  const PYTHON = SHIPPED['actions/setup-python@v7']!;
  const TOOL = "stack:\n  tools: { python: '3.12' }\n";
  const tool = (d: string, on: boolean): void => {
    const p = join(d, 'zforge.yaml');
    writeFileSync(p, on ? read(d, 'zforge.yaml').replace(/^stack:\n/m, TOOL) : read(d, 'zforge.yaml').replace(TOOL, 'stack:\n'));
  };

  it('the manifest records a tool action only with stack.tools', () => {
    const d = repo('bump-tools');
    installZforge(base(d));
    tool(d, true);
    installZforge(base(d));
    expect(manifest(d).workflowActions).toMatchObject({ 'actions/setup-python': PYTHON });
    expect(manifest(d).workflowActions).not.toHaveProperty('actions/setup-go');
  });

  it('a tool added between two installs: zforge.yml still counts as unedited and a bumped pin stays', () => {
    const d = repo('tool-add');
    installZforge(base(d));
    edit(d, (t) => t.replaceAll(CO, sha('d')));
    tool(d, true);
    const r = installZforge(base(d));
    expect(r.skipped).toEqual([]);
    expect(read(d, WF)).toContain(`actions/setup-python@${PYTHON}`);
    expect(read(d, WF)).toContain(`actions/checkout@${sha('d')}`);
    expect(manifest(d).workflowActions).toEqual({ 'actions/checkout': sha('d'), 'actions/setup-node': NODE, 'actions/upload-artifact': UPLOAD, 'actions/setup-python': PYTHON });
    const w = r.warnings.join('\n');
    expect(w).toContain(`the pinned version of actions/checkout (${sha('d')}) was kept`);
    for (const wrong of ['local edits', 'was replaced by', 'pinned by tag', 'actions/setup-python']) expect(w).not.toContain(wrong);
  });

  it.each([
    ['the shipped pin', (t: string) => t],
    ['a bumped SHA with a comment', (t: string) => t.replaceAll(PYTHON, `${sha('e')} # v7.0.9`)],
    ['a bumped tag', (t: string) => t.replaceAll(PYTHON, 'v8')],
  ])('a tool removed between two installs, its step with %s: unedited, and nothing is said about the step that is gone', (name, bump) => {
    const d = repo('tool-remove');
    installZforge(base(d));
    tool(d, true);
    installZforge(base(d));
    writeFileSync(join(d, WF), bump(read(d, WF)).replaceAll(CO, sha('d')));
    tool(d, false);
    const own = name === 'a bumped SHA with a comment';
    for (let i = 0; i < 2; i++) {
      const r = installZforge(base(d));
      expect(r.skipped).toEqual([]);
      expect(read(d, WF)).not.toContain('actions/setup-python');
      expect(read(d, WF)).toContain(`actions/checkout@${sha('d')}`);
      expect(manifest(d).workflowActions).toEqual({ 'actions/checkout': sha('d'), 'actions/setup-node': NODE, 'actions/upload-artifact': UPLOAD });
      const w = r.warnings.join('\n');
      for (const wrong of ['local edits', 'was replaced by', 'pinned by tag', 'actions/setup-python']) expect(w).not.toContain(wrong);
    }
    // The team's own pin of the tool action is remembered for when the tool is back.
    tool(d, true);
    installZforge(base(d));
    expect(read(d, WF)).toContain(`actions/setup-python@${own ? sha('e') : PYTHON}`);
  });

  it('a tag bump counts as unedited: the new render is written, with a warning naming the ref', () => {
    const d = repo('bump-tag');
    installZforge(base(d));
    const rendered = read(d, WF);
    edit(d, (t) => t.replaceAll(`actions/checkout@${CO}`, 'actions/checkout@v8'));
    const r = installZforge(base(d));
    expect(r.skipped).toEqual([]);
    expect(r.written).toContain(WF);
    expect(read(d, WF)).toBe(rendered);
    expect(r.warnings).toContainEqual(expect.stringContaining(`actions/checkout@v8 was replaced by actions/checkout@${CO}`));
  });

  it('a SHA bump with a "# v7.0.1" comment counts as unedited', () => {
    const d = repo('bump-sha');
    installZforge({ ...base(d), pins });
    const rendered = read(d, WF);
    edit(d, (t) => t.replaceAll(`actions/setup-node@${sha('b')}`, `actions/setup-node@${sha('d')} # v7.0.1`));
    const r = installZforge({ ...base(d), pins });
    expect(r.skipped).toEqual([]);
    expect(read(d, WF)).toBe(rendered);
    expect(r.warnings).toContainEqual(expect.stringContaining(`actions/setup-node@${sha('d')} was replaced by actions/setup-node@${sha('b')}`));
  });

  it('mixed refs for one action in several steps', () => {
    const d = repo('bump-mixed');
    installZforge(base(d));
    const rendered = read(d, WF);
    let n = 0;
    edit(d, (t) => t.replaceAll(`actions/checkout@${CO}`, () => `actions/checkout@v${8 + (n++ % 2)}`));
    expect(n).toBeGreaterThan(1);
    const r = installZforge(base(d));
    expect(r.skipped).toEqual([]);
    expect(read(d, WF)).toBe(rendered);
    expect(r.warnings.join('\n')).toContain('actions/checkout@v8');
    expect(r.warnings.join('\n')).toContain('actions/checkout@v9');
  });

  it('an old manifest without workflowActions falls back to the tags', () => {
    const d = repo('bump-old');
    installZforge(base(d));
    const rendered = read(d, WF);
    // As an install made before this left it: tags in the file, its hash in the manifest, no record of refs or pins.
    const tagged = rendered.replaceAll(`@${CO}`, '@v7').replaceAll(`@${NODE}`, '@v7').replaceAll(`@${UPLOAD}`, '@v7');
    writeFileSync(join(d, WF), tagged);
    const m = manifest(d) as Record<string, unknown> & { files: Record<string, string> };
    m.files[WF] = createHash('sha256').update(tagged).digest('hex');
    for (const k of ['workflowActions', 'pins', 'writtenPins']) delete m[k];
    writeFileSync(join(d, MAN), JSON.stringify(m));
    edit(d, (t) => t.replaceAll('actions/checkout@v7', 'actions/checkout@v8'));
    const r = installZforge(base(d));
    expect(r.skipped).toEqual([]);
    expect(read(d, WF)).toBe(rendered);
  });

  const PINNED_BY_TAG = 'pinned by tag';

  it('an old manifest from a --pins install: the same --pins puts the SHAs back', () => {
    const d = repo('bump-old-pins');
    installZforge({ ...base(d), pins });
    const rendered = read(d, WF);
    const m = manifest(d);
    delete m.workflowActions;
    writeFileSync(join(d, MAN), JSON.stringify(m));
    edit(d, (t) => t.replaceAll(sha('a'), sha('e')));
    const r = installZforge({ ...base(d), pins });
    expect(r.skipped).toEqual([]);
    expect(read(d, WF)).toBe(rendered);
  });

  it('a re-install without --pins keeps the pinned SHAs and says so', () => {
    const d = repo('keep-plain');
    installZforge({ ...base(d), pins });
    const rendered = read(d, WF);
    const r = installZforge(base(d));
    expect(r.skipped).toEqual([]);
    expect(read(d, WF)).toBe(rendered);
    expect(r.warnings).toContainEqual(expect.stringContaining(`the pinned version of actions/checkout (${sha('a')}) was kept; --pins`));
    expect(r.warnings.join('\n')).not.toContain(PINNED_BY_TAG);
    expect(manifest(d).workflowActions!['actions/checkout']).toBe(sha('a'));
  });

  it('a SHA bump without --pins is kept, not turned back into a tag', () => {
    const d = repo('keep-bump');
    installZforge(base(d));
    edit(d, (t) => t.replaceAll(`actions/checkout@${CO}`, `actions/checkout@${sha('d')} # v7.0.1`));
    const r = installZforge(base(d));
    expect(r.skipped).toEqual([]);
    expect(read(d, WF)).toContain(`actions/checkout@${sha('d')}\n`);
    expect(read(d, WF)).not.toContain('actions/checkout@v7');
    expect(read(d, WF)).not.toContain(CO);
    expect(manifest(d).workflowActions!['actions/checkout']).toBe(sha('d'));
    const w = r.warnings.join('\n');
    expect(w).toContain('the pinned version of actions/checkout');
    expect(w).toContain(`the comment on actions/checkout@${sha('d')} was dropped`);
    expect(w).not.toContain('was replaced by');
    expect(w).not.toContain(PINNED_BY_TAG);
    expect(read(d, WF)).toContain(`actions/setup-node@${NODE}`);
    expect(installZforge(base(d)).written).toEqual([]);
  });

  it('--pins wins over the SHA in the file; an action it does not cover keeps its SHA', () => {
    const d = repo('keep-pins-win');
    installZforge({ ...base(d), pins });
    const r = installZforge({ ...base(d), pins: { 'actions/checkout@v7': sha('f') } });
    expect(read(d, WF)).toContain(`actions/checkout@${sha('f')}`);
    expect(read(d, WF)).toContain(`actions/setup-node@${sha('b')}`);
    expect(r.warnings.join('\n')).not.toContain('pinned version of actions/checkout');
    expect(r.warnings.join('\n')).toContain('pinned version of actions/setup-node');
  });

  it('different SHAs for one action: the normal render, with the replaced warning', () => {
    const d = repo('keep-mixed');
    installZforge(base(d));
    const rendered = read(d, WF);
    let n = 0;
    edit(d, (t) => t.replaceAll(`actions/checkout@${CO}`, () => `actions/checkout@${sha(n++ % 2 ? 'd' : 'e')}`));
    const r = installZforge(base(d));
    expect(read(d, WF)).toBe(rendered);
    expect(r.warnings.join('\n')).toContain(`actions/checkout@${sha('d')} was replaced by actions/checkout@${CO}`);
    expect(r.warnings.join('\n')).not.toContain('pinned version of');
  });

  it('a comment alone on a uses: line is dropped with a warning', () => {
    const d = repo('bump-comment');
    installZforge(base(d));
    const rendered = read(d, WF);
    edit(d, (t) => t.replace(`actions/checkout@${CO}`, `actions/checkout@${CO} # keep me`));
    const r = installZforge(base(d));
    expect(read(d, WF)).toBe(rendered);
    expect(r.warnings).toContainEqual(expect.stringContaining(`the comment on actions/checkout@${CO} was dropped`));
  });

  it.each([
    ['a bump plus one other changed line', (t: string) => t.replaceAll(`actions/checkout@${CO}`, 'actions/checkout@v8').replace('node-version: 22', 'node-version: 24')],
    ['an unknown action', (t: string) => t.replace(`actions/checkout@${CO}`, `someone/checkout@${CO}`)],
  ])('%s is still a local edit: kept and reported', (_name, change) => {
    const d = repo('bump-edit');
    installZforge(base(d));
    const recorded = manifest(d);
    const edited = edit(d, change);
    for (let i = 0; i < 2; i++) {
      const r = installZforge(base(d));
      expect(r.skipped).toEqual([WF]);
      expect(r.warnings.join('\n')).toContain(`${WF}: local edits detected`);
      expect(r.warnings.join('\n')).not.toContain('was replaced by');
      expect(read(d, WF)).toBe(edited);
      expect(manifest(d).workflowActions).toEqual(recorded.workflowActions);
      expect(manifest(d).files[WF]).toBe(recorded.files[WF]);
    }
  });

  it('a kept file keeps the refs recorded with its hash, so a later bump of it is still recognised', () => {
    const d = repo('bump-keep');
    installZforge({ ...base(d), pins });
    const rendered = read(d, WF);
    writeFileSync(join(d, WF), `${rendered}# mine\n`);
    installZforge(base(d)); // other refs, skipped: the manifest must keep the pinned ones
    expect(manifest(d).workflowActions!['actions/checkout']).toBe(sha('a'));
    writeFileSync(join(d, WF), rendered.replaceAll(sha('a'), sha('e')));
    expect(installZforge(base(d)).skipped).toEqual([]);
  });
});

describe('keptShaPins', () => {
  it('reads the commit SHAs an existing workflow pins the zforge actions to', () => {
    const sha = 'a'.repeat(40);
    const text = `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@${sha} # v7\n      - uses: actions/setup-node@v7\n      - uses: other/action@${sha}\n`;
    expect(keptShaPins(text)).toEqual({ 'actions/checkout@v7': sha });
  });
});

describe('installZforge: the install remembers its answers', () => {
  const WF = '.github/workflows/zforge.yml';
  const MAN = '.zforge/MANIFEST.json';
  const CO = '.github/CODEOWNERS';
  const sha = (c: string): string => c.repeat(40);
  const shipped = (): Record<string, string> => (JSON.parse(readFileSync(join(CORE, 'action-pins.json'), 'utf8')) as { pins: Record<string, string> }).pins;
  const CHECKOUT = 'actions/checkout@v7';
  const manifest = (d: string): { harness: string; owner?: string; pins: Record<string, string>; writtenPins: Record<string, string> } => JSON.parse(read(d, MAN));
  const setManifest = (d: string, f: (m: Record<string, unknown>) => void): void => {
    const m = JSON.parse(read(d, MAN)) as Record<string, unknown>;
    f(m);
    writeFileSync(join(d, MAN), JSON.stringify(m));
  };
  /** A re-install that gives only --target. */
  const bare = (target: string) => ({ target, cliPath: cli, registryPath: registry });
  const first = (d: string) => installZforge({ ...base(d), owner: '@acme/security' });
  const checkoutRefs = (d: string): string[] => [...new Set([...read(d, WF).matchAll(/actions\/checkout@([^\s#]+)/g)].map((m) => m[1]!))];
  const tree = (d: string): Record<string, string> => Object.fromEntries((readdirSync(d, { recursive: true }) as string[])
    .filter((p) => p !== '.git' && !p.startsWith('.git/') && statSync(join(d, p)).isFile()).sort().map((p) => [p, read(d, p)]));
  /** A copy of core/ whose shipped pins differ: a later release. */
  const release = (pins: Record<string, string>): string => {
    const c = mkdtempSync(join(tmp, 'core-'));
    cpSync(CORE, c, { recursive: true });
    writeFileSync(join(c, 'action-pins.json'), JSON.stringify({ reviewedAt: '2026-12-22', pins }));
    return c;
  };

  it('a re-install with only --target keeps the owner, the client and the harness', () => {
    const d = repo('rem');
    first(d);
    const before = tree(d);
    const r = installZforge(bare(d));
    expect(r.skipped).toEqual([]);
    expect(r.written).toEqual([]);
    expect(r.warnings.join('\n')).not.toContain('no --owner given');
    expect(tree(d)).toEqual(before);
    expect(manifest(d)).toMatchObject({ owner: '@acme/security', harness: 'claude-code', pins: {}, writtenPins: shipped() });
  });

  it('the first install without --harness or --client is refused', () => {
    const d = repo('rem-first');
    expect(() => installZforge({ ...bare(d), client: 'acme' })).toThrow('--harness is required for a first install');
    expect(() => installZforge({ ...bare(d), harness: 'claude-code' })).toThrow('--client is required for a first install');
    expect(tree(d)).toEqual({});
  });

  it('--harness or --client that differs from zforge.yaml is refused', () => {
    const d = repo('rem-differs');
    first(d);
    const before = tree(d);
    expect(() => installZforge({ ...bare(d), harness: 'copilot' })).toThrow('existing zforge.yaml has harness claude-code but --harness is copilot');
    expect(() => installZforge({ ...bare(d), client: 'other' })).toThrow('existing zforge.yaml has client acme but --client is other; edit zforge.yaml instead');
    expect(tree(d)).toEqual(before);
  });

  it('with agents: [], the harness is the manifest\'s, else the first of localHarnesses', () => {
    const d = repo('rem-local');
    first(d);
    writeFileSync(join(d, 'zforge.yaml'), read(d, 'zforge.yaml').replace(/agents:\n  - harness: claude-code\n    auth: anthropic-key\n/, 'agents: []\nlocalHarnesses: [copilot, claude-code]\n'));
    installZforge(bare(d));
    expect(manifest(d).harness).toBe('claude-code');
    rmSync(join(d, MAN));
    installZforge(bare(d));
    expect(manifest(d).harness).toBe('copilot');
  });

  it('an install made before this keeps its owner', () => {
    const d = repo('rem-old-owner');
    installZforge({ ...base(d), owner: '@acme/leads' });
    setManifest(d, (m) => { delete m['owner']; delete m['pins']; delete m['writtenPins']; });
    const block = read(d, CO);
    const r = installZforge(bare(d));
    expect(manifest(d).owner).toBe('@acme/leads');
    expect(read(d, CO)).toBe(block);
    expect(r.warnings.join('\n')).not.toContain('no --owner given');
  });

  it.each([
    ['two owners', (t: string) => t.replace('/.zforge/ @acme/security', '/.zforge/ @acme/other')],
    ['a BEGIN without END', (t: string) => t.replace('# END zforge\n', '')],
  ])('a block with %s stops the install and changes no file', (_name, change) => {
    const d = repo('rem-broken');
    first(d);
    writeFileSync(join(d, CO), change(read(d, CO)));
    rmSync(join(d, 'AGENTS.md')); // a file the install would write
    const before = tree(d);
    expect(() => installZforge(bare(d))).toThrow(/^\.github\/CODEOWNERS: .*--owner/);
    expect(tree(d)).toEqual(before);
  });

  it.each([
    ['a BEGIN without END', (t: string) => t.replace('# END zforge\n', '')],
    ['two END markers', (t: string) => `${t}# END zforge\n`],
  ])('a block with %s: the message names a way out that works, and --owner alone stops without a change', (_name, change) => {
    const d = repo('rem-markers');
    first(d);
    const good = read(d, CO);
    writeFileSync(join(d, CO), change(good));
    rmSync(join(d, 'AGENTS.md')); // a file the install would write
    const before = tree(d);
    expect(() => installZforge(bare(d))).toThrow('fix the markers by hand (or remove the block), then re-run with --owner');
    expect(() => installZforge({ ...bare(d), owner: '@acme/security' })).toThrow(/^\.github\/CODEOWNERS: malformed .*fix it by hand/);
    expect(tree(d)).toEqual(before);
    writeFileSync(join(d, CO), ''); // the block removed
    installZforge({ ...bare(d), owner: '@acme/security' });
    expect(read(d, CO)).toBe(good);
  });

  it('no owner found, but a CODEOWNERS file GitHub no longer reads has the block: the warning names it, and its owner is not taken', () => {
    const d = repo('rem-ignored');
    writeFileSync(join(d, 'CODEOWNERS'), '* @acme/all\n');
    first(d);
    setManifest(d, (m) => { delete m['owner']; });
    mkdirSync(join(d, '.github'), { recursive: true });
    writeFileSync(join(d, CO), '* @acme/all\n');
    const r = installZforge(bare(d));
    const w = r.warnings.find((x) => x.startsWith('CODEOWNERS: ') && x.includes('@acme/security'));
    expect(w).toContain('GitHub reads only .github/CODEOWNERS');
    expect(w).toContain('--owner @acme/security');
    expect(r.warnings.join('\n')).toContain('no --owner given');
    expect(manifest(d)).not.toHaveProperty('owner');
    expect(read(d, CO)).toBe('* @acme/all\n');
  });

  it('a block that names another owner than the manifest stops; --owner goes on', () => {
    const d = repo('rem-other');
    installZforge({ ...base(d), owner: '@a' });
    writeFileSync(join(d, CO), read(d, CO).replaceAll(' @a\n', ' @b\n'));
    const before = tree(d);
    expect(() => installZforge(bare(d))).toThrow(/@b.*@a.*--owner/);
    expect(tree(d)).toEqual(before);
    installZforge({ ...bare(d), owner: '@b' });
    expect(manifest(d).owner).toBe('@b');
  });

  it('the owner is read from the CODEOWNERS file the install writes to', () => {
    const d = repo('rem-root');
    writeFileSync(join(d, 'CODEOWNERS'), '* @acme/all\n');
    first(d);
    setManifest(d, (m) => { delete m['owner']; });
    installZforge(bare(d));
    expect(manifest(d).owner).toBe('@acme/security');
    expect(existsSync(join(d, CO))).toBe(false);
  });

  it('a linked CODEOWNERS with a remembered owner: warns and goes on', () => {
    const d = repo('rem-link');
    first(d);
    rmSync(join(d, CO));
    writeFileSync(join(d, 'owners'), '* @a\n');
    symlinkSync('owners', join(d, 'CODEOWNERS'));
    const r = installZforge(bare(d));
    expect(r.warnings.find((w) => w.startsWith('CODEOWNERS is a symlink'))).toContain('@acme/security');
    expect(read(d, 'owners')).toBe('* @a\n');
  });

  it('no owner anywhere: today\'s warning and no CODEOWNERS', () => {
    const d = repo('rem-none');
    installZforge(base(d));
    const r = installZforge(bare(d));
    expect(r.warnings.join('\n')).toContain('no --owner given: no CODEOWNERS written');
    expect(existsSync(join(d, CO))).toBe(false);
    expect(manifest(d)).not.toHaveProperty('owner');
  });

  it('with a remembered owner, the profile and client-pack warnings about a missing --owner do not appear', () => {
    const d = repo('rem-profile');
    first(d);
    const { sha256 } = addProfile({ target: d, name: 'local-only', coreDir: CORE });
    writeFileSync(join(d, 'zforge.yaml'), `${read(d, 'zforge.yaml')}environments:\n  profile: local-only\n  profileSha256: ${sha256}\n`);
    const r = installZforge(bare(d));
    expect(r.warnings.join('\n')).not.toContain('CODEOWNERS rule');
  });

  it('the workflow is pinned without --pins', () => {
    const d = repo('rem-pinned');
    const r = first(d);
    const uses = [...read(d, WF).matchAll(/^\s*(?:- )?uses:\s+(\S+)/gm)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    const reviewed = Object.entries(shipped()).map(([ref, s]) => `${ref.slice(0, ref.indexOf('@'))}@${s}`);
    for (const u of uses) expect(reviewed).toContain(u);
    expect(r.warnings.join('\n')).not.toContain('pinned by tag');
    expect(r.warnings.join('\n')).not.toContain('was kept');
  });

  it('a new shipped SHA is taken', () => {
    const d = repo('rem-release');
    const a = { ...shipped(), [CHECKOUT]: sha('a') };
    installZforge({ ...base(d), coreDir: release(a) });
    expect(checkoutRefs(d)).toEqual([sha('a')]);
    const r = installZforge({ ...bare(d), coreDir: release({ ...a, [CHECKOUT]: sha('b') }) });
    expect(checkoutRefs(d)).toEqual([sha('b')]);
    expect(r.skipped).toEqual([]);
    expect(manifest(d).pins).toEqual({});
  });

  it('a Dependabot bump of one SHA survives a re-install and is listed', () => {
    const d = repo('rem-bump');
    first(d);
    writeFileSync(join(d, WF), read(d, WF).replaceAll(shipped()[CHECKOUT]!, `${sha('d')} # v7.0.9`));
    for (let i = 0; i < 2; i++) {
      const r = installZforge(bare(d));
      expect(r.skipped).toEqual([]);
      expect(checkoutRefs(d)).toEqual([sha('d')]);
      expect(r.warnings).toContainEqual(expect.stringContaining(`the pinned version of actions/checkout (${sha('d')}) was kept; --pins shipped takes the reviewed ones`));
      expect(manifest(d).pins).toEqual({ [CHECKOUT]: sha('d') });
    }
  });

  it('own pins stay and are listed; --pins shipped replaces them', () => {
    const d = repo('rem-own');
    installZforge({ ...base(d), pins: { [CHECKOUT]: sha('a') } });
    const r = installZforge(bare(d));
    expect(checkoutRefs(d)).toEqual([sha('a')]);
    expect(r.warnings).toContainEqual(expect.stringContaining(`the pinned version of actions/checkout (${sha('a')}) was kept; --pins shipped takes the reviewed ones`));
    expect(r.warnings.join('\n')).not.toContain('pinned version of actions/setup-node');
    installZforge({ ...bare(d), pins: 'shipped' });
    expect(checkoutRefs(d)).toEqual([shipped()[CHECKOUT]]);
    expect(manifest(d).pins).toEqual({});
    expect(installZforge(bare(d)).written).toEqual([]);
  });

  it('an old install with its own pins keeps them, never turned back into tags, also with --force on an edited file', () => {
    const d = repo('rem-old-pins');
    installZforge({ ...base(d), pins: { [CHECKOUT]: sha('a') } });
    setManifest(d, (m) => { delete m['pins']; delete m['writtenPins']; });
    writeFileSync(join(d, WF), `${read(d, WF)}# mine\n`);
    const kept = installZforge(bare(d));
    expect(kept.skipped).toEqual([WF]);
    expect(manifest(d).pins).toEqual({ [CHECKOUT]: sha('a') });
    installZforge({ ...bare(d), force: true });
    expect(checkoutRefs(d)).toEqual([sha('a')]);
    expect(read(d, WF)).not.toContain('# mine');
  });

  it('a zforge.yml zforge never wrote gives no pins', () => {
    const d = repo('rem-foreign');
    mkdirSync(join(d, '.github/workflows'), { recursive: true });
    writeFileSync(join(d, WF), `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@${sha('9')}\n`);
    first(d);
    installZforge(bare(d));
    expect(manifest(d).pins).toEqual({});
  });

  it('--pins on a kept file is remembered for the next write', () => {
    const d = repo('rem-kept-given');
    first(d);
    writeFileSync(join(d, WF), `${read(d, WF)}# mine\n`);
    installZforge({ ...bare(d), pins: { [CHECKOUT]: sha('f') } });
    installZforge({ ...bare(d), force: true });
    expect(checkoutRefs(d)).toEqual([sha('f')]);
  });

  it('a SHA in a kept file does not count as changed again: --pins given later wins at the next write', () => {
    const d = repo('rem-kept-bump');
    first(d);
    writeFileSync(join(d, WF), `${read(d, WF).replaceAll(shipped()[CHECKOUT]!, sha('d'))}# mine\n`);
    expect(installZforge(bare(d)).skipped).toEqual([WF]);
    installZforge({ ...bare(d), pins: { [CHECKOUT]: sha('f') } });
    installZforge({ ...bare(d), force: true });
    expect(checkoutRefs(d)).toEqual([sha('f')]);
    expect(manifest(d).pins).toEqual({ [CHECKOUT]: sha('f') });
  });

  it('own pins are listed on a re-install that keeps the workflow, and the advice works', () => {
    const d = repo('rem-kept-list');
    installZforge({ ...base(d), pins: { [CHECKOUT]: sha('a') } });
    writeFileSync(join(d, WF), `${read(d, WF)}# mine\n`);
    const same = installZforge(bare(d));
    expect(same.skipped).toEqual([WF]);
    expect(same.warnings).toContainEqual(expect.stringContaining(`the pinned version of actions/checkout (${sha('a')}) was kept; --pins shipped with --force`));
    installZforge({ ...bare(d), pins: { [CHECKOUT]: sha('f') } });
    const other = installZforge(bare(d)); // the file still has a, the team's pin is now f
    expect(other.warnings).toContainEqual(expect.stringContaining(`your pin of actions/checkout (${sha('f')}) is remembered, but the file was left as is`));
    expect(other.warnings.join('\n')).not.toContain(`(${sha('f')}) was kept`);
    installZforge({ ...bare(d), pins: 'shipped', force: true });
    expect(checkoutRefs(d)).toEqual([shipped()[CHECKOUT]]);
    expect(manifest(d).pins).toEqual({});
  });

  it('a pin for a ref this release does not use stays in the manifest and is named', () => {
    const d = repo('rem-v6');
    first(d);
    setManifest(d, (m) => { m['pins'] = { 'actions/checkout@v6': sha('6') }; });
    const r = installZforge(bare(d));
    expect(manifest(d).pins).toEqual({ 'actions/checkout@v6': sha('6') });
    expect(r.warnings).toContainEqual(expect.stringContaining('actions/checkout@v6'));
    expect(checkoutRefs(d)).toEqual([shipped()[CHECKOUT]]);
  });

  it('refuses an unknown key in the pins given', () => {
    expect(() => installZforge({ ...base(repo('rem-key')), pins: { 'actions/checkout@v4': sha('a') } })).toThrow(/unknown action pin key/);
  });

  it('the CLI needs only --target for a re-install, and takes --pins shipped', () => {
    const d = repo('rem-cli');
    const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'install', ...args, '--cli', cli, '--registry', registry], { encoding: 'utf8' });
    const none = run(['--target', d]);
    expect(none.status).toBe(1);
    expect(none.stderr).toContain('--harness is required for a first install');
    installZforge({ ...base(d), pins: { [CHECKOUT]: sha('a') } });
    const again = run(['--target', d]);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain('written');
    const reviewed = run(['--target', d, '--pins', 'shipped']);
    expect(reviewed.status, reviewed.stderr).toBe(0);
    expect(checkoutRefs(d)).toEqual([shipped()[CHECKOUT]]);
  });
});

describe('installZforge: stack commands come from the project', () => {
  const stackWarnings = (w: string[]): string[] => w.filter((x) => /stack commands were guessed|stack\.testCommand/.test(x));

  it('writes the detected commands, says where each came from and parses', () => {
    const d = repo('detect-go');
    writeFileSync(join(d, 'go.mod'), 'module x\n');
    const r = installZforge(base(d));
    const text = read(d, 'zforge.yaml');
    for (const line of [
      '  language: go   #',
      '  testCommand: go test ./...  # found from go.mod; check it\n',
      '  buildCommand: go build ./...  # found from go.mod; check it\n',
      '  installCommand: go mod download  # found from go.mod; check it\n',
    ]) expect(text).toContain(line);
    expect(stackWarnings(r.warnings)).toEqual(['zforge.yaml: stack commands were guessed from go.mod; check them']);
    expect(loadConfig(join(d, 'zforge.yaml')).stack).toMatchObject({ language: 'go', testCommand: 'go test ./...' });
    expect(text).not.toContain('  tools:');
  });

  it('names what else it saw, and omits installCommand when there is none', () => {
    const d = repo('detect-two');
    writeFileSync(join(d, 'pom.xml'), '<project/>');
    writeFileSync(join(d, 'Gemfile'), '');
    const r = installZforge(base(d));
    expect(stackWarnings(r.warnings)).toEqual(['zforge.yaml: stack commands were guessed from pom.xml (also seen: Gemfile); check them']);
    expect(loadConfig(join(d, 'zforge.yaml')).stack.installCommand).toBeUndefined();
    expect(read(d, 'zforge.yaml')).not.toContain('installCommand');
    expect(read(d, '.github/workflows/zforge.yml')).not.toContain('id: deps');
  });

  it('says which tests do not run when there are two project types', () => {
    const d = repo('detect-two-tested');
    writeFileSync(join(d, 'pom.xml'), '<project/>');
    writeFileSync(join(d, 'go.mod'), 'module x\n');
    const r = installZforge(base(d));
    expect(r.warnings).toContainEqual(expect.stringMatching(/^zforge\.yaml: only "go test \.\/\.\.\." runs, so the tests of "mvn -B test"/));
  });

  it('a solution in src/: the restore command names it, and obj/ must be ignored', () => {
    const d = repo('detect-dotnet-src');
    mkdirSync(join(d, 'src'), { recursive: true });
    writeFileSync(join(d, 'src', 'Shop.sln'), '');
    const r = installZforge(base(d));
    expect(loadConfig(join(d, 'zforge.yaml')).stack).toMatchObject({ testCommand: 'dotnet test src/Shop.sln', installCommand: 'dotnet restore src/Shop.sln' });
    expect(r.warnings).toContainEqual(expect.stringContaining('add obj/ to .gitignore'));
  });

  it('an unknown project gets a placeholder that validate-config refuses', async () => {
    const { validateConfigProblems } = await import('../src/cli/stage.js');
    const d = repo('detect-none');
    const r = installZforge(base(d));
    const cfg = loadConfig(join(d, 'zforge.yaml'));
    expect(cfg.stack).toMatchObject({ language: 'other', testCommand: 'zforge-test-command-not-set' });
    expect(cfg.stack.installCommand).toBeUndefined();
    expect(cfg.stack.buildCommand).toBeUndefined();
    expect(stackWarnings(r.warnings)).toEqual([expect.stringContaining('set stack.testCommand')]);
    expect(validateConfigProblems(cfg)).toContain('stack.testCommand: not set yet; write the command that runs your tests');
  });

  it('the commented example commands name no tool the project may not have', () => {
    const d = repo('detect-examples');
    writeFileSync(join(d, 'requirements.txt'), '');
    installZforge(base(d));
    const text = read(d, 'zforge.yaml');
    expect(text).toContain('  # formatCommand: <your command>   # optional:');
    expect(text).toContain('  # buildCommand: <your command>   # TODO: optional build command\n');
    expect(text).not.toContain('npm run');
  });

  it('writes the found lint and type check commands', () => {
    const d = repo('detect-checks');
    writeFileSync(join(d, 'package.json'), JSON.stringify({ scripts: { test: 'x', lint: 'eslint .', typecheck: 'tsc --noEmit' } }));
    installZforge(base(d));
    const text = read(d, 'zforge.yaml');
    expect(text).toContain('  lintCommand: npm run lint  # found from package.json; check it\n');
    expect(text).toContain('  typeCommand: npm run typecheck  # found from package.json; check it\n');
    expect(text).not.toContain('# lintCommand');
    expect(loadConfig(join(d, 'zforge.yaml')).stack).toMatchObject({ lintCommand: 'npm run lint', typeCommand: 'npm run typecheck' });
  });

  it('with none found, writes the two commented lines; what is missing is a warning', () => {
    const d = repo('detect-no-checks');
    writeFileSync(join(d, 'go.mod'), 'module x\n');
    writeFileSync(join(d, '.golangci.yml'), '');
    const r = installZforge(base(d));
    const text = read(d, 'zforge.yaml');
    expect(text).toContain('  # lintCommand: <your command>   # optional: ');
    expect(text).toContain('  # typeCommand: <your command>   # optional: ');
    expect(loadConfig(join(d, 'zforge.yaml')).stack.lintCommand).toBeUndefined();
    expect(r.warnings.filter((w) => w.includes('golangci-lint'))).toHaveLength(1);
  });

  it('a project that is set up without them is told once what they would be, and nothing is changed', () => {
    const d = repo('detect-checks-later');
    writeFileSync(join(d, 'go.mod'), 'module x\n');
    expect(installZforge(base(d)).suggestions.map((s) => s.setting)).toEqual([]);
    const without = read(d, 'zforge.yaml').replace(/  lintCommand: .*\n/, '');
    writeFileSync(join(d, 'zforge.yaml'), without);
    const r = installZforge(base(d));
    expect(r.suggestions).toEqual([{ setting: 'stack.lintCommand, stack.typeCommand', why: expect.any(String), yaml: 'stack:\n  lintCommand: go vet ./...\n' }]);
    expect(read(d, 'zforge.yaml')).toBe(without);
    writeFileSync(join(d, 'zforge.yaml'), without.replace('  language: go', '  typeCommand: go vet ./...\n  language: go'));
    expect(installZforge(base(d)).suggestions).toEqual([]);
  });

  it('a Ruby project gets the placeholder, no install command, and is told why', () => {
    const d = repo('detect-ruby');
    writeFileSync(join(d, 'Gemfile'), '');
    const r = installZforge(base(d));
    const cfg = loadConfig(join(d, 'zforge.yaml'));
    expect(cfg.stack).toMatchObject({ language: 'ruby', testCommand: 'zforge-test-command-not-set' });
    expect(cfg.stack.installCommand).toBeUndefined();
    expect(read(d, 'zforge.yaml')).toContain('  testCommand: zforge-test-command-not-set  # TODO:');
    const said = r.warnings.filter((w) => w.startsWith('zforge.yaml:')).join('\n');
    expect(said).toContain('has no Bundler');
    expect(said).not.toContain('commands were guessed');
  });

  it('warns to add pytest to the install command of a pyproject.toml that does not mention it', () => {
    const d = repo('detect-pyproject');
    writeFileSync(join(d, 'pyproject.toml'), '[project]\nname = "x"\n');
    const r = installZforge(base(d));
    expect(r.warnings).toContainEqual(expect.stringContaining('add pytest (and dev extras) to stack.installCommand'));
  });

  it('writes the command with the extra that has pytest, and zforge.yaml reads it back', () => {
    const d = repo('detect-extra');
    writeFileSync(join(d, 'pyproject.toml'), '[project.optional-dependencies]\ndev = ["pytest>=8"]\n');
    installZforge(base(d));
    expect(loadConfig(join(d, 'zforge.yaml')).stack.installCommand).toBe('python3 -m pip install -e ".[dev]"');
  });

  it('a file name with control characters cannot write a line of zforge.yaml', () => {
    const d = repo('detect-control');
    writeFileSync(join(d, 'a\nreviewers: [mallory]\u001b.csproj'), '');
    const r = installZforge(base(d));
    const cfg = loadConfig(join(d, 'zforge.yaml'));
    expect(cfg.reviewers).toEqual([]);
    expect(read(d, 'zforge.yaml')).toContain('# found from areviewers: [mallory].csproj; check it');
    for (const w of r.warnings) expect(w).not.toMatch(/[\u0000-\u001f]/);
  });

  // Needs `stack.tools` in the schema (built in the same plan, Task 2).
  it('writes a tools block with quoted versions, which the schema accepts', () => {
    const d = repo('detect-tools');
    writeFileSync(join(d, 'requirements.txt'), '');
    writeFileSync(join(d, '.python-version'), '3.10\n');
    writeFileSync(join(d, '.nvmrc'), 'v22\n');
    installZforge(base(d));
    expect(read(d, 'zforge.yaml')).toContain('\n  tools:\n    node: "22"\n    python: "3.10"\n');
    expect((loadConfig(join(d, 'zforge.yaml')).stack as { tools?: unknown }).tools).toEqual({ node: '22', python: '3.10' });
  });

  it('a client that uses Prettier gets zforge.yaml ignored', () => {
    const d = repo('prettier-yaml');
    writeFileSync(join(d, '.prettierrc'), '{}');
    installZforge(base(d));
    expect(read(d, '.prettierignore').split('\n')).toContain('zforge.yaml');
  });

  it('the next steps end with the settings command, then commit, merge and check', () => {
    const last = ['see every setting and what is still missing: node .zforge/zforge.mjs settings --remote --repo <owner>/<repo>', 'commit these files, merge them to the default branch, then run `zforge check`'];
    const d = repo('next-settings');
    expect(installZforge(base(d)).next.slice(-2)).toEqual(last);
    expect(installZforge(base(d)).next.slice(-2)).toEqual(last);
  });
});

// The deploy refuses a file git does not know, so the install says what a guessed install command leaves behind.
describe('installZforge: what the guessed install command leaves that git does not ignore', () => {
  const REFUSES = 'and a deploy refuses files git does not know';
  const add = (p: string) => `add ${p} to .gitignore: the install command creates it, ${REFUSES}`;
  const commit = (f: string) => `commit ${f}: the install command creates it, ${REFUSES}`;
  function project(files: Record<string, string>, git = true): string {
    const d = git ? repo('left') : mkdtempSync(join(tmp, 'left-nogit-'));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(d, name, '..'), { recursive: true });
      writeFileSync(join(d, name), text);
    }
    return d;
  }
  const left = (d: string): string[] => installZforge(base(d)).warnings.filter((w) => w.endsWith(REFUSES));
  const PYPROJECT = { 'pyproject.toml': '[project]\ndependencies = ["pytest"]\n' };
  const EXTRA = { 'pyproject.toml': '[project.optional-dependencies]\ndev = ["pytest"]\n' };

  it.each<[string, Record<string, string>, string[]]>([
    ['pip install -e .', PYPROJECT, [add('*.egg-info/')]],
    ['pip install -e . with only the root egg-info ignored and a src folder', { ...PYPROJECT, '.gitignore': '/*.egg-info/\n', 'src/a.py': '' }, [add('*.egg-info/')]],
    ['pip install -e ".[dev]"', EXTRA, [add('*.egg-info/')]],
    ['npm with a lock file', { 'package.json': '{}', 'package-lock.json': '{}' }, [add('node_modules/')]],
    ['npm without a lock file', { 'package.json': '{}' }, [add('node_modules/'), commit('package-lock.json')]],
    ['npm without a lock file, the lock file ignored: still said', { 'package.json': '{}', '.gitignore': 'node_modules/\npackage-lock.json\n' }, [commit('package-lock.json')]],
    ['yarn', { 'package.json': '{}', 'yarn.lock': '' }, [add('node_modules/')]],
    ['pnpm', { 'package.json': '{}', 'pnpm-lock.yaml': '' }, [add('node_modules/')]],
    ['dotnet restore', { 'App.csproj': '' }, [add('obj/')]],
    ['composer without a lock file', { 'composer.json': '{}' }, [add('vendor/'), commit('composer.lock')]],
    ['composer with a lock file', { 'composer.json': '{}', 'composer.lock': '{}' }, [add('vendor/')]],
    ['cargo without a lock file', { 'Cargo.toml': '' }, [commit('Cargo.lock')]],
    ['cargo with a lock file', { 'Cargo.toml': '', 'Cargo.lock': '' }, []],
    ['go', { 'go.mod': '' }, []],
    ['requirements.txt', { 'requirements.txt': '' }, []],
  ])('%s', (_name, files, expected) => {
    expect(left(project(files))).toEqual(expected);
  });

  it.each<[string, Record<string, string>]>([
    ['egg-info, also under src', { ...PYPROJECT, '.gitignore': '*.egg-info/\n', 'src/a.py': '' }],
    ['node_modules', { 'package.json': '{}', 'package-lock.json': '{}', '.gitignore': 'node_modules/\n' }],
    ['obj', { 'App.csproj': '', '.gitignore': '[Oo]bj/\n' }],
    ['vendor and an ignored composer.lock', { 'composer.json': '{}', '.gitignore': '/vendor/\ncomposer.lock\n' }],
    ['an ignored Cargo.lock', { 'Cargo.toml': '', '.gitignore': 'Cargo.lock\n' }],
  ])('says nothing when git ignores it: %s', (_name, files) => {
    const d = project(files);
    expect(left(d)).toEqual([]);
    expect(read(d, '.gitignore')).toBe(files['.gitignore']);
  });

  it('does not write a .gitignore', () => {
    const d = project({ 'package.json': '{}' });
    installZforge(base(d));
    expect(existsSync(join(d, '.gitignore'))).toBe(false);
  });

  it('still says it when the target is not a git repository (git cannot answer)', () => {
    expect(left(project({ 'App.csproj': '', '.gitignore': 'obj/\n' }, false))).toEqual([add('obj/')]);
  });

  it("does not count the installing person's own global ignore file: the runner does not have it", () => {
    const own = mkdtempSync(join(tmp, 'global-'));
    writeFileSync(join(own, 'ignore'), 'obj/\n');
    writeFileSync(join(own, 'config'), `[core]\n\texcludesFile = ${join(own, 'ignore')}\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(own, 'config'));
    try {
      expect(left(project({ 'App.csproj': '' }))).toEqual([add('obj/')]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('says nothing with an existing zforge.yaml: the command is not a guess', () => {
    const d = project({ 'package.json': '{}' });
    installZforge(base(d));
    expect(left(d)).toEqual([]);
  });
});

describe('installZforge: zforge.yaml without answers', () => {
  // The third-party entries carry dates that the fixture sets to today, so they are left out.
  const scaffolded = (d: string): string => read(d, 'zforge.yaml').split('\nthirdParty:\n')[0]!;

  it('is written byte for byte as before answers existed', () => {
    const node = repo('same-node');
    writeFileSync(join(node, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', build: 'tsc' } }));
    writeFileSync(join(node, '.nvmrc'), '22\n');
    installZforge({ ...base(node), defaultBranch: 'main' });
    expect(scaffolded(node)).toMatchSnapshot('claude-code, a node project');
    const empty = repo('same-empty');
    installZforge({ ...base(empty), harness: 'copilot', model: 'gpt-5', defaultBranch: 'trunk' });
    expect(scaffolded(empty)).toMatchSnapshot('copilot, nothing detected');
  });
});

describe('installZforge: a first zforge.yaml from a person’s answers', () => {
  type Answers = NonNullable<Parameters<typeof installZforge>[0]['answers']>;
  const DEPLOY = { command: 'node scripts/deploy.mjs', environment: 'production', approval: 'environment' as const, secrets: [] };
  const answers = (over: Partial<Answers> = {}): Answers => ({
    stack: { testCommand: 'npm test', installCommand: 'npm ci', buildCommand: 'npm run build' },
    runs: 'key', deploy: null, reviewers: [], highRisk: [], ...over,
  });
  const first = (a: Answers, name = 'answers') => {
    const d = repo(name);
    const r = installZforge({ ...base(d), defaultBranch: 'main', answers: a });
    return { d, r, text: read(d, 'zforge.yaml'), cfg: loadConfig(join(d, 'zforge.yaml')) };
  };

  for (const runs of ['key', 'licence', 'local'] as const) {
    for (const deploy of [null, DEPLOY]) {
      for (const [reviewers, highRisk] of [[[], []], [['octocat'], ['src/auth/**']], [['octocat'], []]]) {
        it(`${runs}, ${deploy === null ? 'no deploy' : 'deploy'}, reviewers ${reviewers!.length}, paths ${highRisk!.length}: valid, no TODO`, () => {
          const { text, cfg } = first(answers({ runs, deploy, reviewers: reviewers!, highRisk: highRisk! }));
          expect(validateConfigProblems(cfg)).toEqual([]);
          // Without a deploy the placeholder stays, so adding deploy to a gate later is caught.
          expect(text.replace("'echo \"TODO: set the deploy command\" && exit 1'", '')).not.toContain('TODO');
          expect(cfg.deploy.command.includes('TODO: set the deploy command')).toBe(deploy === null);
          expect(cfg.reviewers).toEqual(reviewers);
          expect(cfg.tiers.rules).toEqual(highRisk!.length > 0 ? [{ tier: 'high', paths: highRisk }] : []);
        });
      }
    }
  }

  it('writes numberedFiles from the answer, and nothing without one', () => {
    const { cfg, text } = first(answers({ numberedFiles: ['migrations/*.sql', 'db/migrate/*.rb'] }));
    expect(cfg.numberedFiles).toEqual([{ files: ['migrations/*.sql', 'db/migrate/*.rb'], afterDeploy: 'ask' }]);
    expect(text).toContain('/zforge update renumber');
    expect(validateConfigProblems(cfg)).toEqual([]);
    for (const none of [first(answers()), first(answers({ numberedFiles: [] }))]) {
      expect(none.cfg.numberedFiles).toEqual([]);
      expect(none.text).not.toContain('numberedFiles');
    }
    expect(() => first(answers({ numberedFiles: ['a\nb'] }))).toThrow('numberedFiles.files must be one line');
  });

  it('writes how the agents sign in', () => {
    expect(first(answers()).cfg.agents).toEqual([{ harness: 'claude-code', auth: 'anthropic-key' }]);
    expect(first(answers({ runs: 'licence' })).cfg.agents).toEqual([{ harness: 'claude-code', auth: 'claude-licence' }]);
  });

  it('writes no CI agent for the members’ own computers, and asks for no secret', () => {
    const { text, cfg, r } = first(answers({ runs: 'local' }));
    expect(text).toContain('\nagents: []\n');
    expect(text).toContain('\nlocalHarnesses: [claude-code]\n');
    expect(cfg.agents).toEqual([]);
    expect(cfg.localHarnesses).toEqual(['claude-code']);
    expect(r.next.join('\n')).toContain('no secret to set');
    expect(r.next.join('\n')).not.toContain('gh secret set');
  });

  it('writes the answered commands, and says nothing about guessed ones', () => {
    const d = repo('answered-stack');
    writeFileSync(join(d, 'package.json'), '{"scripts":{"build":"tsc"}}');
    const r = installZforge({ ...base(d), defaultBranch: 'main', answers: answers({ stack: { testCommand: 'make test' } }) });
    const cfg = loadConfig(join(d, 'zforge.yaml'));
    expect(cfg.stack).toMatchObject({ language: 'javascript', testCommand: 'make test' });
    expect(cfg.stack.installCommand).toBeUndefined();
    expect(cfg.stack.buildCommand).toBeUndefined();
    expect(r.warnings.join('\n')).not.toMatch(/guessed|could not tell|\.gitignore/);
  });

  it('writes a deploy with its environment, approval and secrets', () => {
    const { cfg } = first(answers({ deploy: { ...DEPLOY, approval: 'label', secrets: ['DEPLOY_TOKEN'] } }));
    expect(cfg.deploy).toMatchObject({ command: 'node scripts/deploy.mjs', environment: 'production', approval: 'label', secrets: ['DEPLOY_TOKEN'] });
    expect(cfg.gates.medium).toEqual(['spec', 'plan', 'deploy']);
  });

  it('takes deploy out of the gates when zforge does not deploy, and keeps the placeholder command', () => {
    const { cfg, text } = first(answers());
    expect(cfg.gates).toEqual({ low: ['spec'], medium: ['spec', 'plan'], high: ['spec', 'plan'] });
    expect(cfg.deploy.command).toBe('echo "TODO: set the deploy command" && exit 1');
    expect(cfg.deploy.environment).toBe('staging');
    expect(text).toContain('does not deploy');
  });

  it('keeps a commented example when no path is high risk', () => {
    expect(first(answers()).text).toContain('  # rules:\n  #   - tier: high\n  #     paths:\n  #       - "src/payments/**"\n');
  });

  it('writes no high-risk rule without a reviewer, and says why', () => {
    const { cfg, text, r } = first(answers({ highRisk: ['src/auth/**'] }));
    expect(cfg.tiers.rules).toEqual([]);
    expect(text).toContain('No high-risk rule: a high-risk change needs a reviewer');
    expect(text).toContain('  #       - "src/auth/**"\n');
    expect(r.warnings.join('\n')).toContain('needs a reviewer');
    expect(validateConfigProblems(cfg)).toEqual([]);
  });

  it('writes a value with quotes, # and ": " as one string', () => {
    const odd = `sh -c "echo 'a: b' # c"`;
    const { cfg } = first(answers({
      stack: { testCommand: 'npm test -- --grep "a: #b"' },
      deploy: { ...DEPLOY, command: odd, environment: 'eu west/2.1_a-b' },
      reviewers: ['octocat'], highRisk: ['a: #"b"/**'],
    }));
    expect(cfg.stack.testCommand).toBe('npm test -- --grep "a: #b"');
    expect(cfg.deploy.command).toBe(odd);
    expect(cfg.deploy.environment).toBe('eu west/2.1_a-b');
    expect(cfg.tiers.rules[0]!.paths).toEqual(['a: #"b"/**']);
  });

  for (const [name, over] of Object.entries({
    'test command with a newline': { stack: { testCommand: 'npm test\nrm -rf x' } },
    'empty install command': { stack: { testCommand: 'npm test', installCommand: ' ' } },
    'deploy command with a newline': { deploy: { ...DEPLOY, command: 'a\nb' } },
    'environment with a line separator': { deploy: { ...DEPLOY, environment: 'a\u2028b' } },
    'environment with an expression': { deploy: { ...DEPLOY, environment: '${{ secrets.X }}' } },
    'path of 120,000 characters': { reviewers: ['octocat'], highRisk: ['a'.repeat(120_000)] },
    'reviewer with a space': { reviewers: ['not a login'] },
    'path with a control character': { reviewers: ['octocat'], highRisk: ['a\u0085/**'] },
    'the agent’s secret as a deploy secret': { deploy: { ...DEPLOY, secrets: ['ANTHROPIC_API_KEY'] } },
  } satisfies Record<string, Partial<Answers>>)) {
    it(`refuses a ${name} in one line, before anything is written`, () => {
      const d = repo('refused');
      let message = '';
      try {
        installZforge({ ...base(d), defaultBranch: 'main', answers: answers(over) });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/zforge\.yaml/);
      expect(message).not.toMatch(/[\n\r\u0085\u2028]/);
      expect(readdirSync(d)).toEqual(['.git']);
    });
  }

  it('takes any environment name that is not an expression, and writes it as it is', () => {
    for (const environment of ['prod:eu', 'Production – my-app', 'eu: "live" #1']) {
      const d = repo('named');
      installZforge({ ...base(d), defaultBranch: 'main', answers: answers({ reviewers: ['octocat'], deploy: { ...DEPLOY, environment } }) });
      expect(parse(read(d, 'zforge.yaml')).deploy.environment).toBe(environment);
      expect(parse(read(d, '.github/workflows/zforge.yml')).jobs.deploy.environment).toBe(environment);
    }
  });

  it('names the field of a value that is too long', () => {
    const d = repo('too-long');
    expect(() => installZforge({ ...base(d), defaultBranch: 'main', answers: answers({ reviewers: ['octocat'], highRisk: ['a'.repeat(120_000)] }) })).toThrow('cannot write zforge.yaml: tiers.rules must be at most 4000 characters');
  });

  it('warns when an environment approval names no reviewer', () => {
    const warning = 'zforge.yaml: deploy.approval is environment and reviewers is empty, so nobody can approve a deploy: name a reviewer';
    expect(first(answers({ deploy: DEPLOY })).r.warnings).toContain(warning);
    expect(first(answers({ deploy: DEPLOY, reviewers: ['octocat'] })).r.warnings).not.toContain(warning);
    expect(first(answers({ deploy: { ...DEPLOY, approval: 'label' } })).r.warnings).not.toContain(warning);
  });

  it('refuses answers when zforge.yaml exists, before anything is written', () => {
    const d = repo('answers-again');
    writeFileSync(join(d, 'zforge.yaml'), 'client: x\n# mine\n');
    expect(() => installZforge({ ...base(d), answers: answers() })).toThrow(/zforge\.yaml exists/);
    expect(readdirSync(d).sort()).toEqual(['.git', 'zforge.yaml']);
    expect(read(d, 'zforge.yaml')).toBe('client: x\n# mine\n');
  });

  it('refuses --auth beside the answers', () => {
    const d = repo('answers-auth');
    expect(() => installZforge({ ...base(d), auth: 'claude-licence', answers: answers() })).toThrow(/--auth/);
    expect(readdirSync(d)).toEqual(['.git']);
  });
});
