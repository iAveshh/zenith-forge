// The old name (before 2.0.0) must not come back. History keeps it (docs/superpowers/specs/2026-12-23-zenith-forge-rename-design.md,
// section 3); everything else must not hold it, and neither must what an install writes.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installZforge } from '../src/install/install.js';
import { freshRegistry, today } from './helpers/fresh-fixture.js';

const OLD = /factory|factories/i;

/** History, which says what was run under the old name; and this file, which names it. */
const UNTOUCHED = ['docs/superpowers/', 'docs/decisions.md', 'docs/harness-research/', 'acceptance/', 'test/bench/review/set/', 'test/old-name.test.ts'];

/** The code: it names no other repository of ours. */
const CODE = ['src/', 'core/', 'scripts/'];
const README_AND_CHANGELOG = ['README.md', 'CHANGELOG.md'];

/** The only places the old name may stand: exact strings, each with its reason. `files` limits a string to those files. */
const EXCEPTIONS: { text: string; files?: string[]; reason: string }[] = [
  { text: "APP_CONFIG = 'factory.yaml'", files: ['test/bench/review/run-case.ts'], reason: "the config file of the frozen set's app keeps its name: a changed file changes the set's hash" },
  { text: 'set/app/factory.yaml', files: ['test/bench/review/run-case.ts', 'test/bench-review-path.test.ts'], reason: 'the path of that file in the frozen set' },
  { text: '2026-12-09-adaptive-software-factory-design.md', reason: 'the name of a history file' },
  { text: '2026-12-09-adaptive-software-factory-phase1.md', reason: 'the name of a history file' },
  ...[
    'npm uninstall -g adaptive-software-factory',
    'Its `factory update` does not lead here',
    'The old `factory update` does not lead here',
    'First remove `factory.yaml`, `.factory/`, `.github/workflows/factory.yml`, the `factory-*` skills, the ticket form `factory-change.yml`, the hooks that call `.factory/`, and the marked `adaptive-factory` blocks in',
    'To keep your settings, rename `factory.yaml` to `zforge.yaml` instead of removing it, and rename `factory-packs/` to `zforge-packs/` if you have it; `factory-evidence/` holds old records and can stay.',
    '(to keep the settings, rename `factory.yaml` to `zforge.yaml`)',
  ].map((text) => ({ text, files: README_AND_CHANGELOG, reason: 'tells people how to leave the old package' })),
  { text: 'Up to 1.4.0 the product was called adaptive-software-factory and its command `factory`', files: ['docs/status.md'], reason: 'says what the older entries of that page were run with' },
  { text: "'factory-bench', ", files: ['test/bench-leak.test.ts'], reason: 'the former name of the bench repository, which a client install must not hold either' },
  ...['artifactory', 'Artifactory'].map((text) => ({ text, files: ['src/scan/betterleaks.toml'], reason: "another company's product, named by the rules for its keys" })),
];

/** Our acceptance repositories, which keep their old names. A whole name only. */
const REPOSITORIES = /factory-acceptance(?:-env|-opencode)?(?![\w-])/g;

const inScope = (path: string): boolean => !UNTOUCHED.some((p) => (p.endsWith('/') ? path.startsWith(p) : path === p));
const tracked = (): string[] => spawnSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout.split('\0').filter((p) => p !== '' && inScope(p));

/** A file's text as far as it is checked: CHANGELOG.md down to the last release under the old name, without the exceptions. */
function checked(path: string, text: string): string {
  let t = text;
  if (path === 'CHANGELOG.md') {
    const end = t.indexOf('\n## 1.4.0');
    expect(end, 'CHANGELOG.md has a section 1.4.0').toBeGreaterThan(0);
    t = t.slice(0, end);
  }
  for (const e of EXCEPTIONS) if (e.files === undefined || e.files.includes(path)) t = t.replaceAll(e.text, '');
  return CODE.some((p) => path.startsWith(p)) ? t : t.replace(REPOSITORIES, '');
}

/** The recordings of GitHub's answers hold files as base64: what those say, decoded. */
function decoded(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return [];
  const o = value as Record<string, unknown>;
  const own = o['encoding'] === 'base64' && typeof o['content'] === 'string' ? [Buffer.from(o['content'], 'base64').toString('utf8')] : [];
  return [...own, ...Object.values(o).flatMap(decoded)];
}

const hits = (name: string, text: string, pattern: RegExp): string[] => text.split('\n').flatMap((l, i) => (pattern.test(l) ? [`${name}:${i + 1}: ${l.trim().slice(0, 160)}`] : []));

describe('the old name', () => {
  it('no path holds the old name', () => {
    const paths = tracked();
    expect(paths.length).toBeGreaterThan(400);
    expect(paths.filter((p) => OLD.test(checked(p === 'CHANGELOG.md' ? '' : p, p)))).toEqual([]);
  });

  it('no text holds the old name', () => {
    expect(tracked().flatMap((p) => hits(p, checked(p, readFileSync(p, 'utf8')), OLD))).toEqual([]);
  });

  it('no recorded file content holds the old name', () => {
    const contents = tracked()
      .filter((p) => p.startsWith('test/fixtures/status-app/') && p.endsWith('.json'))
      .flatMap((p) => decoded(JSON.parse(readFileSync(p, 'utf8'))).map((text) => ({ p, text })));
    expect(contents.length).toBeGreaterThan(5);
    expect(contents.flatMap(({ p, text }) => hits(`${p} (decoded)`, checked(p, text), OLD))).toEqual([]);
  });
});

describe('the old name in an install', () => {
  let tmp: string;
  let cli: string;
  let registry: string;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'old-name-'));
    cli = join(tmp, 'cli.mjs');
    const r = spawnSync(process.execPath, [resolve('scripts/bundle.mjs'), cli], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`bundle failed: ${r.stderr}`);
    registry = freshRegistry(tmp);
  }, 120_000);
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.name === '.git' ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

  /** A first install, then the settings as a person would add them, then the install that writes what they ask for. */
  function installed(harness: 'claude-code' | 'copilot'): string {
    const d = mkdtempSync(join(tmp, `${harness}-`));
    spawnSync('git', ['init', '-q', d]);
    const options = { target: d, harness, client: 'acme', cliPath: cli, registryPath: registry, owner: '@acme/security', defaultBranch: 'main' };
    installZforge(options);
    const config = join(d, 'zforge.yaml');
    const cfg = parse(readFileSync(config, 'utf8')) as Record<string, unknown>;
    const digest = `sha256:${'a'.repeat(64)}`;
    // copilot cannot run the AI reviewer, so there it stays off.
    if (harness === 'claude-code') cfg['aiReview'] = { enabled: true, secondLook: { enabled: true } };
    cfg['ci'] = { enabled: true };
    cfg['jira'] = { projectKey: 'ABC', tickets: true, site: 'acme.atlassian.net' };
    cfg['localHarnesses'] = [harness];
    if (harness === 'copilot') (cfg['agents'] as { version?: string }[])[0]!.version = '1.2.3';
    cfg['environments'] = { resources: { db: { local: { pack: 'container@1', image: `postgres:16.4@${digest}`, port: 5432, outputs: { url: 'postgres://localhost:{port}/postgres' } } } } };
    cfg['thirdParty'] = [...(cfg['thirdParty'] as unknown[]), { name: 'image:postgres', version: digest, license: 'PostgreSQL', reviewedAt: today(), source: 'https://hub.docker.com/_/postgres' }];
    writeFileSync(config, JSON.stringify(cfg));
    installZforge(options);
    return d;
  }

  it('an install holds the old name nowhere', () => {
    for (const harness of ['claude-code', 'copilot'] as const) {
      const d = installed(harness);
      const files = walk(d).map((p) => relative(d, p));
      expect(files.length).toBeGreaterThan(15);
      expect(files.filter((p) => OLD.test(p))).toEqual([]);
      expect(files.flatMap((p) => {
        const text = readFileSync(join(d, p), 'utf8');
        if (p !== '.zforge/zforge.mjs') return hits(`${harness} ${p}`, text, OLD);
        // The bundle holds zod's own `factory` variables: only what is a name of ours, outside the parts from node_modules.
        const ours = text.split(/^(?=\/\/ \S+\.[cm]?[jt]sx?$)/m).filter((part) => !part.startsWith('// node_modules/')).join('');
        // The key scan's rules name the product Artifactory.
        return hits(`${harness} ${p}`, ours.replace(/artifactory/gi, ''), /FACTORY_|Factory-|factory[:/-]|factory\.yaml|\.factory|\/factory/);
      })).toEqual([]);
    }
  });
});
