import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ThirdPartyEntry } from '../src/config/schema.js';
import { freshFixture, freshRegistry } from './helpers/fresh-fixture.js';
import { checkRegistry, loadRegistry } from '../src/third-party/registry.js';
import { loadPack } from '../src/env/packs.js';
import { CLAUDE_CODE_VERSION } from '../src/harness/claude-code.js';
import { PINNED_ACTIONS } from '../src/ci/workflow.js';
import { buildAssistant, buildCli, buildMember, buildStatusApp } from '../scripts/bundle.mjs';

const NOW = new Date('2026-12-10T00:00:00Z');
const e = (o: Partial<ThirdPartyEntry> = {}): ThirdPartyEntry => ({
  name: 'x', version: '1.2.3', license: 'MIT', reviewedAt: '2026-12-09', source: 'https://example.com/x', ...o,
});
const problems = (...es: ThirdPartyEntry[]) => checkRegistry(es, NOW).problems;

describe('checkRegistry', () => {
  it('passes a pinned entry', () => expect(checkRegistry([e()], NOW)).toEqual({ ok: true, problems: [] }));
  it.each(['^7.0.0', '~1.2', 'latest', 'next', '1.x', '1.X.0', '*', '>=1', '<2'])('rejects version %s', (v) => {
    expect(problems(e({ version: v })).length).toBeGreaterThan(0);
  });
  it('allows a vN tag only for actions/', () => {
    expect(problems(e({ name: 'actions/checkout', version: 'v4', source: 'https://github.com/actions/checkout' }))).toEqual([]);
    expect(problems(e({ version: 'v4' })).length).toBeGreaterThan(0);
    expect(problems(e({ version: 'v4', source: 'https://github.com/obra/superpowers' })).length).toBeGreaterThan(0);
  });
  it('rejects missing/blank and unverified licenses', () => {
    expect(problems(e({ license: '' })).length).toBe(1);
    expect(problems(e({ license: '  ' })).length).toBe(1);
    expect(problems(e({ license: 'UNVERIFIED' })).length).toBe(1);
    expect(problems(e({ license: 'unknown' })).length).toBe(1);
  });
  it('checks reviewedAt', () => {
    expect(problems(e({ reviewedAt: '2026-06-13' }))).toEqual([]); // 180 days
    expect(problems(e({ reviewedAt: '2026-06-12' })).length).toBe(1); // 181 days
    expect(problems(e({ reviewedAt: '2026-12-12' })).length).toBe(1);
    expect(problems(e({ reviewedAt: '2026-13-01' })).length).toBe(1);
    expect(problems(e({ reviewedAt: '2026-02-30' })).length).toBe(1);
    expect(problems(e({ reviewedAt: 'yesterday' })).length).toBe(1);
  });
  it('flags a stale entry at exactly 181 days', () => {
    expect(problems(e({ reviewedAt: '2026-06-13' }), e({ name: 'y', reviewedAt: '2026-06-12' })).length).toBe(1);
  });
  it.each(['1.2', '1', '1.2.3 || 1.2.4', '1.2.3 - 2.0.0', '1.2.3 <2', '2026.1', 'latest', '1.x', 'v1.2.3'])('rejects non-semver pin %s', (v) => {
    expect(problems(e({ version: v })).length).toBeGreaterThan(0);
  });
  it.each(['1.2.3-rc.1', '7.0.2+build', '0.28.2', '1.0.0-beta.2+exp.sha.5114f85'])('accepts semver pin %s', (v) => {
    expect(problems(e({ version: v }))).toEqual([]);
  });
  it('handles leap-year dates', () => {
    const at = new Date('2028-03-01T00:00:00Z');
    expect(checkRegistry([e({ reviewedAt: '2028-02-29' })], at).problems).toEqual([]);
    expect(checkRegistry([e({ reviewedAt: '2027-02-29' })], at).problems.length).toBe(1);
  });
  it('rejects non-https source', () => {
    expect(problems(e({ source: 'http://example.com' })).length).toBe(1);
    expect(problems(e({ source: 'git@github.com:a/b' })).length).toBe(1);
  });
  it('rejects duplicate (name, version)', () => {
    expect(problems(e(), e()).length).toBe(1);
    expect(problems(e(), e({ version: '1.2.4' }))).toEqual([]);
  });
});

describe('image entries', () => {
  it('an image entry is pinned by digest', () => {
    const today = NOW.toISOString().slice(0, 10);
    const img = (version: string) => e({ name: 'image:postgres', version, license: 'PostgreSQL', reviewedAt: today, source: 'https://hub.docker.com/_/postgres' });
    expect(problems(img(`sha256:${'a'.repeat(64)}`))).toEqual([]);
    expect(problems(img('16.4')).join()).toMatch(/image entries are pinned by digest \(sha256:<64 hex>\)/);
  });
  it('every image in core/packs and core/profiles is in third-party.json', () => {
    const entries = loadRegistry(resolve('third-party.json'));
    const images = [
      ...readdirSync('core/packs').flatMap((id) => loadPack(`core/packs/${id}`).units.map((u) => u.image)),
      ...readdirSync('core/profiles').filter((f) => f.endsWith('.yaml')).flatMap((f) => [...readFileSync(`core/profiles/${f}`, 'utf8').matchAll(/^\s*image:\s*(\S+)\s*$/gm)].map((m) => m[1]!)),
    ];
    expect(images.length).toBeGreaterThanOrEqual(8);
    for (const image of images) {
      const [repo] = image.split('@')[0]!.split(/:(?=[^/]*$)/);
      const digest = image.split('@')[1]!;
      expect(entries.some((x) => x.name === `image:${repo}` && x.version === digest), image).toBe(true);
    }
  });
});

describe('committed third-party.json', () => {
  const file = resolve('third-party.json');
  const entries = loadRegistry(file);
  it('passes with freshness relative to its newest reviewedAt', () => {
    const newest = Math.max(...entries.map((x) => Date.parse(x.reviewedAt)));
    expect(checkRegistry(entries, new Date(newest + 100 * 86400000)).problems).toEqual([]);
  });
  // The day of the newest review in the registry (OSV-Scanner, 2027-01-01).
  it('passes with an injected now of 2027-01-01', () => {
    expect(checkRegistry(entries, new Date('2027-01-01T00:00:00Z'))).toEqual({ ok: true, problems: [] });
  });
  it('every action the workflow can use is reviewed at the ref it is used at', () => {
    for (const ref of Object.values(PINNED_ACTIONS)) {
      const [name, version] = ref.split('@');
      expect(entries.some((x) => x.name === name && x.version === version), ref).toBe(true);
    }
  });
  it('the Claude Code entry is the version the workflow installs, under Anthropic\'s terms', () => {
    const cc = entries.filter((x) => x.name === '@anthropic-ai/claude-code');
    expect(cc.map((x) => x.version)).toEqual([CLAUDE_CODE_VERSION]);
    expect(cc[0]?.license).toBe('LicenseRef-Anthropic-Commercial-Terms');
  });
  it('npm versions equal package-lock.json', () => {
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages as Record<string, { version: string }>;
    const npm = entries.filter((x) => x.source.startsWith('https://www.npmjs.com/'));
    expect(npm.map((x) => x.name).sort()).toEqual(['@modelcontextprotocol/client', '@modelcontextprotocol/core', '@modelcontextprotocol/ext-apps', '@modelcontextprotocol/server', '@opentelemetry/api', '@standard-schema/spec', 'esbuild', 'picomatch', 'preact', 'yaml', 'zod']);
    for (const x of npm) expect(lock[`node_modules/${x.name}`]?.version).toBe(x.version);
  });
  it('every npm package inside a bundle has an entry at the locked version', async () => {
    const out = mkdtempSync(join(tmpdir(), 'zforge-tp-bundles-'));
    try {
      const metafiles = [...(await buildCli(join(out, 'zforge.mjs'))), ...(await buildMember(join(out, 'member.mjs'))), ...(await buildAssistant(join(out, 'assistant.mjs'))), ...(await buildStatusApp(join(out, 'status.mjs')))];
      const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages as Record<string, { version: string }>;
      // The lock file's key of each package with bytes in an output, for example `node_modules/a/node_modules/b`.
      const bundled = new Set(metafiles.flatMap((m) => Object.values(m.outputs).flatMap((o) => Object.entries(o.inputs))
        .filter(([, i]) => i.bytesInOutput > 0)
        .flatMap(([path]) => /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path)?.[0] ?? [])));
      const name = (key: string): string => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
      expect([...bundled].map(name)).toEqual(expect.arrayContaining(['yaml', 'zod', 'picomatch', 'preact', '@modelcontextprotocol/server']));
      for (const key of bundled) expect(entries.some((x) => x.name === name(key) && x.version === lock[key]?.version), `${name(key)}@${lock[key]?.version}`).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);
  const plugin = `${process.env['HOME']}/.claude/plugins/cache/superpowers-marketplace/superpowers/7.0.2/.claude-plugin/plugin.json`;
  it.skipIf(!existsSync(plugin))('superpowers equals cached plugin.json', () => {
    const v = JSON.parse(readFileSync(plugin, 'utf8')).version;
    expect(entries.find((x) => x.name === 'superpowers')?.version).toBe(v);
  });
});

describe('license cross-check and enforcement script', () => {
  it('npm entry licenses equal the installed package.json license', () => {
    for (const x of loadRegistry(resolve('third-party.json')).filter((y) => y.source.startsWith('https://www.npmjs.com/'))) {
      const p = resolve('node_modules', x.name, 'package.json');
      if (!existsSync(p)) continue;
      expect(x.license, x.name).toBe(JSON.parse(readFileSync(p, 'utf8')).license);
    }
  });
  it('package.json has the check:third-party script', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(pkg.scripts['check:third-party']).toContain('third-party check');
  });
});

describe('CLI', () => {
  const CLI = resolve('src/cli.ts');
  let dir: string;
  const run = (args: string[]) => {
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, ...args], { cwd: dir, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zforge-tp-'));
    freshFixture(dir);
    freshRegistry(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('third-party check exits 0 on the committed file', () => {
    expect(run(['third-party', 'check', '--file', 'third-party.json']).code).toBe(0);
  });
  it('third-party check exits 1 on a ranged copy', () => {
    const list = JSON.parse(readFileSync(join(dir, 'third-party.json'), 'utf8'));
    list[1].version = '^4.6.7';
    writeFileSync(join(dir, 'bad.json'), JSON.stringify(list));
    const r = run(['third-party', 'check', '--file', 'bad.json']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('zod');
  });
  it('third-party check exits 1 on a malformed file', () => {
    writeFileSync(join(dir, 'bad.json'), '[{"name":"a"}]');
    expect(run(['third-party', 'check', '--file', 'bad.json']).code).toBe(1);
  });
  it('validate-config exits 1 with a bad thirdParty entry', () => {
    const y = readFileSync(join(dir, 'zforge.yaml'), 'utf8').replace('version: 4.6.7', 'version: "^4.6.7"');
    writeFileSync(join(dir, 'zforge.yaml'), y);
    const r = run(['validate-config']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('thirdParty: ');
  });
  it('validate-config still passes on the fixture', () => {
    expect(run(['validate-config']).code).toBe(0);
  });
});

describe('core/action-pins.json', () => {
  it('has exactly the refs of PINNED_ACTIONS, each a 40-character lowercase hex SHA', () => {
    const file = JSON.parse(readFileSync(resolve('core/action-pins.json'), 'utf8')) as { reviewedAt: string; pins: Record<string, string> };
    expect(Object.keys(file).sort()).toEqual(['pins', 'reviewedAt']);
    expect(file.reviewedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Object.keys(file.pins).sort()).toEqual(Object.values(PINNED_ACTIONS).sort());
    for (const v of Object.values(file.pins)) expect(v).toMatch(/^[0-9a-f]{40}$/);
  });
});
