import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import picomatch from 'picomatch';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { zforgeConfigSchema, type ZforgeConfig } from '../src/config/schema.js';
import { githubRunWarnings, githubSuggestions, numberedSuggestion, githubWarnings, readGithubFiles, type Suggestion } from '../src/install/github-files.js';
import { installZforge } from '../src/install/install.js';
import { suggestionLines } from '../src/member/rewrite.js';
import { pullText } from '../src/member/setup/text.js';
import { freshRegistry } from './helpers/fresh-fixture.js';

let tmp: string;
let cli: string;
let registry: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'github-files-'));
  cli = join(tmp, 'zforge.mjs');
  writeFileSync(cli, '// stand-in for the bundle\n');
  registry = freshRegistry(tmp);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function repo(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmp, 'r-'));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(d, p)), { recursive: true });
    writeFileSync(join(d, p), text);
  }
  return d;
}

const BASE = {
  client: 'c', harness: 'claude-code',
  stack: { language: 'ts', testCommand: 'npm test' },
  codeHost: { kind: 'github', defaultBranch: 'main' },
  deploy: { adapter: 'command', command: 'echo', environment: 'staging' },
};
const mk = (over: Record<string, unknown> = {}): ZforgeConfig => zforgeConfigSchema.parse({ ...BASE, ...over });
const wf = (name: string, text: string): Record<string, string> => ({ [`.github/workflows/${name}`]: text });
const read = (files: Record<string, string>) => readGithubFiles(repo(files));

const CI = `name: ci
on:
  pull_request:
  push:
    branches: [main]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test
  lint:
    name: Lint code
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`;

describe('readGithubFiles', () => {
  it('reads jobs, triggers, actions and images', () => {
    const g = read(wf('ci.yml', `on:
  pull_request:
    paths: ['src/**']
jobs:
  a:
    runs-on: x
    container: node:22
    services:
      db: { image: 'postgres:16' }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/stale@abc
        with: { days-before-stale: 3 }
`));
    expect(g.unreadable).toEqual([]);
    expect(g.workflows).toEqual([{
      file: 'ci.yml', pullRequest: true, pathFiltered: true, credentials: false,
      jobs: [{ id: 'a', checkName: 'a', usesCheckout: true, conditional: false }],
      actions: [{ name: 'actions/checkout', with: {} }, { name: 'actions/stale', with: { 'days-before-stale': 3 } }],
      images: ['node:22', 'postgres:16'],
    }]);
  });

  it('reads on as a string, a list or a map; pull_request only', () => {
    const job = 'jobs:\n  a: { steps: [] }\n';
    const g = read({
      ...wf('a.yml', `on: push\n${job}`),
      ...wf('b.yml', `on: [push, pull_request]\n${job}`),
      ...wf('c.yaml', `on: pull_request\n${job}`),
      ...wf('d.yml', `on:\n  pull_request_target:\n${job}`),
      ...wf('e.yml', `on:\n  pull_request:\n    paths-ignore: ['docs/**']\n${job}`),
    });
    expect(g.workflows.map((w) => [w.file, w.pullRequest, w.pathFiltered])).toEqual([
      ['a.yml', false, false], ['b.yml', true, false], ['c.yaml', true, false], ['d.yml', false, false], ['e.yml', true, true],
    ]);
  });

  it('never throws on broken files, and does not follow links or read huge files', () => {
    const d = repo({
      ...wf('bad.yml', 'on: [\njobs: {'),
      ...wf('list.yml', '- a\n- b\n'),
      ...wf('empty.yml', ''),
      ...wf('loop.yml', 'on: push\nx: &a [*a]\njobs:\n  j:\n    steps: null\n'),
      ...wf('odd.yml', 'on: 3\njobs:\n  a: 1\n  b:\n    steps: [1, null, {uses: 2}]\n    services: x\n'),
      ...wf('big.yml', `on: push\n#${'x'.repeat(1 << 18)}\n`),
      ...wf('zforge.yml', 'on: push\njobs: {}\n'),
      ...wf('notes.txt', 'x'),
      'outside.yml': 'on: push\njobs: {}\n',
      '.github/dependabot.yml': '[[[',
    });
    symlinkSync(join(d, 'outside.yml'), join(d, '.github/workflows/link.yml'));
    mkdirSync(join(d, '.github/workflows/dir.yml'));
    const g = readGithubFiles(d);
    expect(g.workflows.map((w) => w.file)).toEqual(['loop.yml', 'odd.yml']);
    expect(g.unreadable).toEqual(['bad.yml', 'big.yml', 'dir.yml', 'empty.yml', 'link.yml', 'list.yml']);
    expect(g.dependabotActions).toBe(false);
  });

  it('bounds the work: size, anchors, total size and number of files', { timeout: 60_000 }, () => {
    const anchors = `on: push\nx:\n${Array.from({ length: 20_000 }, (_, i) => `- &a${i} 1\n`).join('')}`;
    const aliases = `on: push\nx: &a 1\ny:\n${'- *a\n'.repeat(201)}`;
    const keys = `on: push\n${Array.from({ length: 20_000 }, (_, i) => `k${i}: 1\n`).join('')}`;
    // Stars and ampersands that are neither anchors nor aliases are not counted.
    const globs = `on: push\njobs:\n  a:\n    steps:\n      - run: |\n          ${'a && b *c &d\n          '.repeat(300)}\n      - run: echo "${'*x &y '.repeat(300)}"\n`;
    // Thousands of syntax errors: the library's pretty error positions took half a minute on this.
    const quotes = '"'.repeat(250_000);
    const start = Date.now();
    const g = read({ ...wf('quotes.yml', quotes), ...wf('anchors.yml', anchors), ...wf('aliases.yml', aliases), ...wf('keys.yml', keys), ...wf('globs.yml', globs) });
    expect(Date.now() - start).toBeLessThan(20_000);
    expect(g.unreadable).toEqual(['aliases.yml', 'anchors.yml', 'quotes.yml']);
    expect(g.workflows.map((w) => w.file)).toEqual(['globs.yml', 'keys.yml']);

    const body = `on: push\n#${'x'.repeat(200_000)}\n`;
    const total = read(Object.assign({}, ...Array.from({ length: 25 }, (_, i) => wf(`f${100 + i}.yml`, body))) as Record<string, string>);
    expect(total.workflows).toHaveLength(20);
    expect(total.unreadable).toEqual(['f120.yml', 'f121.yml', 'f122.yml', 'f123.yml', 'f124.yml']);

    const many = read(Object.assign({}, ...Array.from({ length: 202 }, (_, i) => wf(`f${1000 + i}.yml`, 'on: push\n'))) as Record<string, string>);
    expect(many.workflows).toHaveLength(200);
    expect(many.unreadable).toEqual(['f1200.yml', 'f1201.yml']);
  });

  it('a linked .github folder is not read', () => {
    const d = repo({ 'x/workflows/ci.yml': CI, 'x/ISSUE_TEMPLATE/a.yml': 'a' });
    symlinkSync(join(d, 'x'), join(d, '.github'));
    expect(readGithubFiles(d)).toEqual({ workflows: [], unreadable: [], issueForms: [], dependabotActions: false });
  });

  it('a repository without .github', () => {
    expect(read({ 'a.txt': 'a' })).toEqual({ workflows: [], unreadable: [], issueForms: [], dependabotActions: false });
  });

  it('a check name that cannot be known is null', () => {
    const g = read(wf('ci.yml', `on: pull_request
jobs:
  m: { strategy: { matrix: { v: [1, 2] } } }
  r: { uses: o/r/.github/workflows/x.yml@v1 }
  e: { name: 'build \${{ github.ref }}' }
  c: { name: "a\\u0007b" }
  l: { name: '${'n'.repeat(101)}' }
  i: { if: false, name: ok }
`));
    expect(g.workflows[0]!.jobs.map((j) => j.checkName)).toEqual([null, null, null, null, null, 'ok']);
    expect(g.workflows[0]!.jobs[5]!.conditional).toBe(true);
    expect(g.workflows[0]!.actions).toEqual([{ name: 'o/r/.github/workflows/x.yml', with: {} }]);
  });

  it('knows credentials', () => {
    const cred = (body: string): boolean => read(wf('a.yml', `on: pull_request\n${body}`)).workflows[0]!.credentials;
    expect(cred('jobs:\n  a: { env: { T: "${{ secrets.GITHUB_TOKEN }}" } }\n')).toBe(false);
    expect(cred('# secrets.NOPE\njobs: {}\n')).toBe(false);
    expect(cred('jobs:\n  a: { env: { T: "${{ secrets.NPM }}" } }\n')).toBe(true);
    expect(cred('jobs:\n  a: { env: { T: "${{ secrets[\'NPM\'] }}" } }\n')).toBe(true);
    expect(cred('jobs:\n  a: { uses: ./x.yml, secrets: inherit }\n')).toBe(true);
    expect(cred('permissions: { id-token: write }\njobs: {}\n')).toBe(true);
    expect(cred('jobs:\n  a: { permissions: write-all }\n')).toBe(true);
  });

  it('lists issue forms and knows whether Dependabot updates the zforge workflow', () => {
    const dep = (entry: string) => read({ '.github/dependabot.yml': `version: 2\nupdates:\n  - package-ecosystem: ${entry}\n` }).dependabotActions;
    expect(dep('github-actions')).toBe(true);
    expect(dep('npm')).toBe(false);
    expect(dep('github-actions\n    exclude-paths: [".github/workflows/zforge.yml"]')).toBe(false);
    expect(read({ '.github/ISSUE_TEMPLATE/bug.yml': 'x', '.github/ISSUE_TEMPLATE/config.yml': 'x' }).issueForms).toEqual(['bug.yml', 'config.yml']);
  });
});

describe('githubWarnings', () => {
  const ciOn = mk({ ci: { enabled: true, requiredChecks: ['docs', 'test', { name: 'Lint code' }] } });

  it('the first issue form hides the organisation defaults; validate-config does not say it', () => {
    const g = read({});
    expect(githubWarnings(g, mk()).join('\n')).toContain("organisation's default forms no longer show");
    expect(githubRunWarnings(g, mk())).toEqual([]);
    expect(githubWarnings(read({ '.github/ISSUE_TEMPLATE/bug.yml': 'x' }), mk())).toEqual([]);
  });

  it('a required check that only path-filtered workflows report', () => {
    const g = read({
      ...wf('docs.yml', 'on:\n  pull_request:\n    paths: [docs/**]\njobs:\n  docs: {}\n  test: {}\n'),
      ...wf('ci.yml', CI),
    });
    const w = githubRunWarnings(g, ciOn);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('"docs"');
    expect(w[0]).toContain('docs.yml');
    expect(githubRunWarnings(g, mk({ ci: { enabled: false, requiredChecks: ['docs'] } }))).toEqual([]);
  });

  it('no warning when the workflow also runs on every push', () => {
    const warn = (on: string) => githubRunWarnings(read(wf('ci.yml', `on: ${on}\njobs:\n  docs: {}\n`)), mk({ ci: { enabled: true, requiredChecks: ['docs'] } }));
    expect(warn('{ pull_request: { paths: [docs/**] }, push: }')).toEqual([]);
    expect(warn('{ pull_request: { types: [closed] }, push: {} }')).toEqual([]);
    for (const filter of ['paths: [x]', 'paths-ignore: [x]', 'branches: [main]', 'branches-ignore: [x]', 'tags: [v1]']) {
      expect(warn(`{ pull_request: { paths: [docs/**] }, push: { ${filter} } }`), filter).toHaveLength(1);
    }
  });

  it('actions/stale: any-of labels limit it, and one warning per file', () => {
    const stale = (...w: string[]) => githubRunWarnings(read(wf('stale.yml',
      `on: push\njobs:\n  s:\n    steps:\n${w.map((x) => `      - { uses: actions/stale@v9, with: ${x} }\n`).join('')}`)), mk());
    expect(stale('{ any-of-labels: waiting }')).toEqual([]);
    expect(stale('{ any-of-pr-labels: waiting }')).toEqual([]);
    const two = stale('{ days-before-stale: 30, days-before-close: 5 }', '{ days-before-stale: 3, days-before-close: 1 }', '{ only-labels: x }');
    expect(two).toHaveLength(1);
    expect(two[0]).toContain('after 4 days');
  });

  it('actions/stale that closes unlabelled pull requests', () => {
    const stale = (w: string) => githubRunWarnings(read(wf('stale.yml', `on: { schedule: [{ cron: '0 0 * * *' }] }\njobs:\n  s:\n    steps:\n      - uses: actions/stale@v9\n${w}`)), mk());
    expect(stale('')[0]).toContain('after 67 days');
    expect(stale('        with: { days-before-stale: 10, days-before-close: 2 }\n')[0]).toContain('after 12 days');
    expect(stale('        with: { days-before-stale: 10, days-before-pr-stale: "20", days-before-pr-close: 0 }\n')[0]).toContain('after 20 days');
    expect(stale('        with: { days-before-pr-stale: -1 }\n')).toEqual([]);
    expect(stale('        with: { days-before-close: -1 }\n')).toEqual([]);
    expect(stale('        with: { only-labels: waiting }\n')).toEqual([]);
    expect(stale('        with: { only-pr-labels: waiting }\n')).toEqual([]);
    expect(stale('        with: { days-before-stale: "${{ vars.X }}" }\n')).toEqual([]);
    // A map where a value should be never throws.
    expect(stale('        with: { only-labels: { toString: 1 }, days-before-stale: { valueOf: 1 } }\n')).toEqual([]);
  });
});

/** The scaffold of a fresh install, as the base every suggested block must merge into. */
function scaffold(): Record<string, unknown> {
  const d = repo({});
  installZforge({ target: d, harness: 'claude-code', client: 'acme', cliPath: cli, registryPath: registry, defaultBranch: 'main' });
  return parse(readFileSync(join(d, 'zforge.yaml'), 'utf8')) as Record<string, unknown>;
}

function merged(base: Record<string, unknown>, s: Suggestion): unknown {
  const out = structuredClone(base);
  const add = parse(s.yaml!) as Record<string, Record<string, unknown>>;
  for (const [k, v] of Object.entries(add)) {
    if (k === 'tiers') {
      const t = out['tiers'] as { rules: unknown[] };
      t.rules.push(...(v['rules'] as unknown[]));
    } else out[k] = v;
  }
  return out;
}

describe('githubSuggestions', () => {
  const by = (s: Suggestion[], setting: string) => s.find((x) => x.setting === setting);

  it('ci: only jobs whose result can be trusted to arrive', () => {
    const g = read({
      ...wf('ci.yml', `${CI}  gate:
    steps: [{ uses: actions/checkout@v4 }]
  nocheckout:
    steps: [{ run: x }]
  sometimes:
    if: github.actor == 'x'
    steps: [{ uses: actions/checkout@v4 }]
  matrix:
    strategy: { matrix: { v: [1] } }
    steps: [{ uses: actions/checkout@v4 }]
`),
      ...wf('docs.yml', 'on:\n  pull_request:\n    paths: [docs/**]\njobs:\n  docs:\n    steps: [{ uses: actions/checkout@v4 }]\n'),
      ...wf('e2e.yml', 'on: pull_request\njobs:\n  e2e:\n    env: { K: "${{ secrets.KEY }}" }\n    steps: [{ uses: actions/checkout@v4 }]\n'),
      ...wf('push.yml', 'on: push\njobs:\n  publish:\n    steps: [{ uses: actions/checkout@v4 }]\n'),
      ...wf('bad.yml', ':\n:['),
    });
    const s = by(githubSuggestions(g, mk(), []), 'ci')!;
    expect(parse(s.yaml!)).toEqual({ ci: { enabled: true, requiredChecks: ['test', 'Lint code'] } });
    for (const k of ['named like a zforge job (1: `gate`)', 'does not check out the code (1: `nocheckout`)', 'has an if (1: `sometimes`)', 'check name cannot be known (1: `matrix`)', 'path filter (1: `docs`)', 'holds credentials (1: `e2e`)', '`bad.yml`']) {
      expect(s.why, k).toContain(k);
    }
    expect(s.why).not.toContain('publish');
    expect(zforgeConfigSchema.safeParse(merged(scaffold(), s)).success).toBe(true);
    expect(by(githubSuggestions(g, mk({ ci: { enabled: true } }), []), 'ci')).toBeUndefined();
    expect(by(githubSuggestions(g, mk({ ci: { requiredChecks: ['x'] } }), []), 'ci')).toBeUndefined();
  });

  it('ci: at most 20 checks, and a short why in a big repository', () => {
    const jobs = Array.from({ length: 300 }, (_, i) => `  j${i}:\n    steps: [{ uses: actions/checkout@v4 }]\n  k${i}: {}\n`).join('');
    const s = by(githubSuggestions(read(wf('ci.yml', `on: pull_request\njobs:\n${jobs}`)), mk(), []), 'ci')!;
    expect((parse(s.yaml!) as { ci: { requiredChecks: string[] } }).ci.requiredChecks).toHaveLength(20);
    expect(s.why).toContain('does not check out the code (250: `k0`, `k1`, `k2` and 247 more)');
    expect(s.why).toContain('over the limit of 20 (230: `j20`, `j21`, `j22` and 227 more)');
    expect(s.why.length).toBeLessThan(600);
  });

  it('ci: a job that may fail without failing the check is not suggested', () => {
    const g = read(wf('ci.yml', `on: pull_request
jobs:
  a: { steps: [{ uses: actions/checkout@v4 }] }
  b: { continue-on-error: true, steps: [{ uses: actions/checkout@v4 }] }
  c: { continue-on-error: false, steps: [{ uses: actions/checkout@v4 }] }
  d: { continue-on-error: '\${{ matrix.soft }}', steps: [{ uses: actions/checkout@v4 }] }
`));
    const s = by(githubSuggestions(g, mk(), []), 'ci')!;
    expect((parse(s.yaml!) as { ci: { requiredChecks: string[] } }).ci.requiredChecks).toEqual(['a', 'c']);
    expect(s.why).toContain('continue-on-error (2: `b`, `d`)');
  });

  const limited = (trigger: string, branch = 'main') => {
    const g = read(wf('ci.yml', `on:\n  pull_request:\n${trigger}jobs:\n  t: { steps: [{ uses: actions/checkout@v4 }] }\n`));
    const config = mk({ codeHost: { kind: 'github', defaultBranch: branch }, ci: { enabled: true, requiredChecks: ['t'] } });
    const suggested = by(githubSuggestions(g, mk({ codeHost: { kind: 'github', defaultBranch: branch } }), []), 'ci') !== undefined;
    return { suggested, warnings: githubRunWarnings(g, config) };
  };

  it.each([
    ['    types: [closed]\n', 'main', 'types without synchronize'],
    ['    types: labeled\n', 'main', 'types without synchronize'],
    ['    types: [opened, reopened]\n', 'main', 'types without synchronize'],
    ['    branches: [develop]\n', 'main', 'branches leaves out main'],
    ["    branches: ['release/*']\n", 'release/1/x', 'branches leaves out release/1/x'],
    ["    branches: ['*']\n", 'release/1', 'branches leaves out release/1'],
    ["    branches: ['**', '!main']\n", 'main', 'branches leaves out main'],
    ['    branches-ignore: [main]\n', 'main', 'branches-ignore leaves out main'],
    ["    branches-ignore: ['ma*']\n", 'main', 'branches-ignore leaves out main'],
    ["    branches: ['v[0-9]+', '!main']\n", 'main', 'branches leaves out main'],
    ["    branches-ignore: [main, 'v[0-9]']\n", 'main', 'branches-ignore leaves out main'],
    [`    branches: ['${'*a'.repeat(90)}b']\n`, 'a'.repeat(100), 'branches leaves out'],
  ])('a pull_request filter that may not report: %j on %s', (trigger, branch, reason) => {
    const r = limited(trigger, branch);
    expect(r.suggested).toBe(false);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('"t"');
    expect(r.warnings[0]).toContain(reason);
  });

  it.each([
    ['    types: [opened, synchronize]\n', 'main'],
    ['    branches: [main]\n', 'main'],
    ['    branches: main\n', 'main'],
    ["    branches: ['release/**']\n", 'release/1/x'],
    ["    branches: ['release/*']\n", 'release/1'],
    ["    branches: ['**', '!main', 'mai*']\n", 'main'],
    ['    branches-ignore: [develop]\n', 'main'],
    ["    branches-ignore: ['*']\n", 'release/1'],
    ["    branches: [main, 'v[0-9]+']\n", 'main'],
    ["    branches: ['!v[0-9]', main]\n", 'main'],
  ])('a pull_request filter that still reports: %j on %s', (trigger, branch) => {
    expect(limited(trigger, branch)).toEqual({ suggested: true, warnings: [] });
  });

  it.each([
    ["    branches: ['v[0-9]+']\n", 'branches'],
    ["    branches: [main, '!v[0-9]']\n", 'branches'],
    ["    branches: ['ma?n']\n", 'branches'],
    ["    branches: ['**/main']\n", 'branches'],
    ["    branches-ignore: ['v[0-9]']\n", 'branches-ignore'],
    ["    branches-ignore: ['x+']\n", 'branches-ignore'],
  ])('a pull_request filter zforge cannot judge: %j', (trigger, key) => {
    expect(limited(trigger)).toEqual({
      suggested: false,
      warnings: [`ci.requiredChecks: "t": zforge cannot tell whether it reports on a zforge pull request: ci.yml (${key} has a pattern zforge cannot judge). Check it on a pull request.`],
    });
  });

  it('pullRequest.titleStyle for the semantic pull request check', () => {
    const g = read(wf('t.yml', 'on: pull_request_target\njobs:\n  t:\n    steps: [{ uses: amannn/action-semantic-pull-request@v5 }]\n'));
    const s = by(githubSuggestions(g, mk(), []), 'pullRequest.titleStyle')!;
    expect(parse(s.yaml!)).toEqual({ pullRequest: { titleStyle: 'conventional' } });
    expect(zforgeConfigSchema.safeParse(merged(scaffold(), s)).success).toBe(true);
    expect(githubSuggestions(g, mk({ pullRequest: { titleStyle: 'plain' } }), [])).toEqual([]);
  });

  it('pullRequest.titleStyle names what else the title check asks for', () => {
    const why = (w: string) => by(githubSuggestions(read(wf('t.yml', `on: pull_request\njobs:\n  t:\n    steps:\n      - uses: amannn/action-semantic-pull-request@v5\n${w}`)), mk(), []), 'pullRequest.titleStyle')!.why;
    for (const w of ['', '        with: { requireScope: false }\n', '        with: { types: feat, requireScope: "false", scopes: "" }\n']) {
      expect(why(w), w).toBe('`t.yml` asks for Conventional Commits titles.');
    }
    expect(why('        with: { requireScope: true }\n')).toContain('It also sets requireScope');
    expect(why('        with: { scopes: "api\\nweb", subjectPattern: "^[a-z].*" }\n')).toContain('It also sets scopes, subjectPattern');
    expect(why('        with: { subjectPattern: x }\n')).toContain("fallback title (`chore: ...`) has no scope");
  });

  it('environments for a database service, without yaml', () => {
    const g = read(wf('ci.yml', 'on: push\njobs:\n  a:\n    services:\n      db: { image: "pgvector/pgvector:pg16" }\n      c: { image: "ghcr.io/x/valkey@sha256:aa" }\n      m: { image: mongo }\n'));
    const s = by(githubSuggestions(g, mk(), []), 'environments')!;
    expect(s.yaml).toBeUndefined();
    expect(s.why).toContain('https://github.com/iAveshh/zenith-forge/blob/main/docs/guides/services.md');
    expect(s.why).toMatch(/valkey.*mongo|mongo.*valkey/);
    expect(by(githubSuggestions(g, mk({ environments: {} }), []), 'environments')).toBeUndefined();
    expect(githubSuggestions(read(wf('ci.yml', 'on: push\njobs:\n  a: { container: "node:22" }\n')), mk(), [])).toEqual([]);
  });

  it('tiers.rules high for risky paths that exist and are not covered', () => {
    const files = [
      'db/migrations/001.sql', 'infra/main.tf', 'dags/a.py', 'dbt_project.yml', 'models/a.sql', 'apps/(web)/chart/Chart.yaml',
      'apps/(web)/chart/templates/d.yaml', 'other/models/x.py', 'other/templates/y.html', 'api/OpenAPI.yaml', 'proto/a.proto',
      'node_modules/x/migrations/1.js', 'src/a.ts',
    ];
    const s = by(githubSuggestions(read({}), mk(), files), 'tiers.rules')!;
    const rules = (parse(s.yaml!) as { tiers: { rules: { tier: string; paths: string[] }[] } }).tiers.rules;
    expect(rules).toHaveLength(1);
    expect(rules[0]!.tier).toBe('high');
    const hit = (p: string) => picomatch.isMatch(p, rules[0]!.paths, { dot: true });
    expect(files.filter(hit)).toEqual([
      'db/migrations/001.sql', 'infra/main.tf', 'dags/a.py', 'models/a.sql', 'apps/(web)/chart/templates/d.yaml', 'api/OpenAPI.yaml', 'proto/a.proto',
      'node_modules/x/migrations/1.js',
    ]);
    expect(zforgeConfigSchema.safeParse(merged(scaffold(), s)).success).toBe(true);
  });

  it('tiers.rules: nothing when covered, high by default, or absent; capped in a big repository', () => {
    const g = read({});
    const covered = mk({ tiers: { rules: [{ tier: 'high', paths: ['**/migrations/**', ''] }] }, reviewers: ['a'] });
    expect(by(githubSuggestions(g, covered, ['db/migrations/1.sql']), 'tiers.rules')).toBeUndefined();
    expect(by(githubSuggestions(g, mk({ tiers: { default: 'high' } }), ['db/migrations/1.sql']), 'tiers.rules')).toBeUndefined();
    expect(githubSuggestions(g, mk(), ['src/migrations', 'models/a.sql', 'templates/x', 'a\nb/c.tf'])).toEqual([]);
    const many = Array.from({ length: 500 }, (_, i) => [`c${i}/Chart.yaml`, `c${i}/templates/a.yaml`]).flat();
    const s = by(githubSuggestions(g, mk(), many), 'tiers.rules')!;
    expect((parse(s.yaml!) as { tiers: { rules: { paths: string[] }[] } }).tiers.rules[0]!.paths).toHaveLength(10);
    expect(s.why).toContain('490 more');
  });

  it('tiers.rules: general globs first, the why names only what is listed, test and example folders are skipped', () => {
    const g = read({});
    const charts = Array.from({ length: 12 }, (_, i) => [`c${i}/Chart.yaml`, `c${i}/templates/a.yaml`]).flat();
    const s = by(githubSuggestions(g, mk(), [...charts, 'dbt_project.yml', 'models/a.sql', 'z/main.tf', 'z/a.proto']), 'tiers.rules')!;
    const { paths } = (parse(s.yaml!) as { tiers: { rules: { paths: string[] }[] } }).tiers.rules[0]!;
    expect(paths.slice(0, 2)).toEqual(['**/*.tf', '**/*.proto']);
    expect(paths).toHaveLength(10);
    expect(s.why).toContain('Terraform (`z/main.tf`)');
    expect(s.why).not.toContain('dbt models');
    expect(s.why).toContain('5 more paths are not listed');
    const skipped = ['test', 'tests', 'testdata', 'fixtures', 'examples', '__tests__']
      .flatMap((d) => [`${d}/migrations/1.sql`, `a/${d}/main.tf`, `${d}/chart/Chart.yaml`, `${d}/chart/templates/x.yaml`]);
    expect(githubSuggestions(g, mk(), skipped)).toEqual([]);
    expect(by(githubSuggestions(g, mk(), ['latest/migrations/1.sql']), 'tiers.rules')).toBeDefined();
  });

  it('names from the project stay inside code in the pull request text', () => {
    const odd = 'db @octocat <!-- x';
    const files = ['a/migrations/001_a.sql', 'b/migrations/001_a.sql', `${odd}/migrations/001_a.sql`];
    const lines = suggestionLines(githubSuggestions(read({}), mk(), files));
    const why = lines.filter((l) => l.startsWith('- '));
    expect(why.join('\n')).toContain('`a/migrations/*.sql`, `b/migrations/*.sql`');
    // Without the code spans, nothing of the folder's name is left.
    const outside = why.join('\n').replace(/`[^`]*`/g, '');
    for (const part of ['@', '<!--', '*', 'migrations/']) expect(outside, part).not.toContain(part);
  });

  it.each([
    ['a job name', () => githubSuggestions(read(wf('ci.yml', `on: pull_request
jobs:
  ok:
    steps: [{ uses: actions/checkout@v4 }]
  one: { name: a password=x }
  two: { name: '@octocat' }
  three: { name: "a\`\u200B\` @octocat" }
  "": {}
`)), mk({ codeHost: { kind: 'github', defaultBranch: 'main' } }), []), ['`a password=***`, `@octocat`, ```a`` @octocat```', '(1: (no name))']],
    ['a folder name', () => githubSuggestions(read({}), mk(), ['a/password=x/migrations/001_a.sql', 'b/@octocat/migrations/001_a.sql']), ['`a/password=***`, `b/\\@octocat/migrations/*.sql` hold', '(`a/password=***`)']],
    ['a branch name', () => githubSuggestions(read({
      ...wf('ci.yml', CI),
      ...wf('dev.yml', 'on:\n  pull_request:\n    branches: [develop]\njobs:\n  d:\n    steps: [{ uses: actions/checkout@v4 }]\n'),
    }), mk({ codeHost: { kind: 'github', defaultBranch: 'x/@octocat' } }), []), ['branches leaves out `x/@octocat` (1: `d`)']],
  ])('%s cannot leave its code span in the pull request text', (_what, suggest, said) => {
    const body = pullText({
      answers: { runs: 'key', deploy: null, highRisk: [], reviewers: [] }, warning: undefined, cfg: mk(), owner: '@o', paths: [], missing: [], unread: false, admin: true,
      installed: { skipped: [], warnings: [], suggestions: suggest() },
      found: { changes: [], unknown: [], differs: [] }, done: { made: [], refused: [], left: [], unreadSecret: [] },
    } as unknown as Parameters<typeof pullText>[0]);
    const why = body.split('## Settings your project suggests')[1]!.split('## ')[0]!.split('\n').filter((l) => l.startsWith('- ')).join('\n');
    for (const part of said) expect(why).toContain(part);
    // A code span ends at a run of backticks as long as the one that opened it.
    const outside = why.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, '');
    for (const part of ['@', '`', 'password']) expect(outside, part).not.toContain(part);
  });

  it("setup's pull request text keeps the suggested YAML on several lines", () => {
    const body = pullText({
      answers: { runs: 'key', deploy: null, highRisk: [], reviewers: [] }, warning: undefined, cfg: mk(), owner: '@o', paths: [], missing: [], unread: false, admin: true,
      installed: { skipped: [], warnings: [], suggestions: githubSuggestions(read({}), mk(), ['db/migrations/001_a.sql']) },
      found: { changes: [], unknown: [], differs: [] }, done: { made: [], refused: [], left: [], unreadSecret: [] },
    } as unknown as Parameters<typeof pullText>[0]);
    expect(body).toContain('\n  ```yaml\n  numberedFiles:\n    - files:\n');
  });

  it('dependabot: exclude the zforge workflow', () => {
    const g = read({ '.github/dependabot.yml': 'version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n' });
    const s = by(githubSuggestions(g, mk(), []), '.github/dependabot.yml')!;
    expect(parse(s.yaml!)).toEqual({ 'exclude-paths': ['.github/workflows/zforge.yml'] });
    expect(s.why).toContain('also changes .github/workflows/zforge.yml');
  });
});

describe('install and validate-config use them', () => {
  const stale = 'on: push\njobs:\n  s:\n    steps: [{ uses: actions/stale@v9 }]\n';

  it('install returns warnings and suggestions from tracked files, and survives broken files', () => {
    const d = repo({ 'db/migrations/1.sql': 'x', 'untracked/main.tf': 'x', ...wf('stale.yml', stale), ...wf('bad.yml', '[[') });
    spawnSync('git', ['init', '-q', d]);
    spawnSync('git', ['-C', d, 'add', 'db']);
    const r = installZforge({ target: d, harness: 'claude-code', client: 'acme', cliPath: cli, registryPath: registry, defaultBranch: 'main' });
    expect(r.warnings.join('\n')).toContain("organisation's default forms");
    expect(r.warnings.join('\n')).toContain('actions/stale');
    expect(r.suggestions.map((s) => s.setting)).toEqual(['tiers.rules', 'numberedFiles']);
    expect(r.suggestions[0]!.yaml).not.toContain('tf');
  });

  it('the CLI prints suggest: lines, and validate-config the run warnings only', () => {
    const d = repo({ 'db/migrations/1.sql': 'x', ...wf('stale.yml', stale) });
    spawnSync('git', ['init', '-q', d]);
    spawnSync('git', ['-C', d, 'add', 'db']);
    const run = (args: string[]) => spawnSync(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('src/cli.ts'), ...args], { cwd: d, encoding: 'utf8' });
    const i = run(['install', '--target', d, '--harness', 'claude-code', '--client', 'acme', '--cli', cli, '--registry', registry, '--default-branch', 'main', '--core', resolve('core')]);
    expect(i.status).toBe(0);
    expect(i.stdout).toContain('suggest: tiers.rules: ');
    expect(i.stdout).toContain('suggest:   tiers:\n');
    writeFileSync(join(d, 'c.yaml'), JSON.stringify({ ...BASE, thirdParty: [] }));
    const v = run(['validate-config', '--config', 'c.yaml']);
    expect(v.stderr).toContain('warning: stale.yml: actions/stale');
    expect(v.stderr).not.toContain('default forms');
  });
});

describe('numberedSuggestion', () => {
  it('proposes one pattern for each migration folder with short numbers, and each ending', () => {
    expect(numberedSuggestion(['migrations/001_init.sql', 'migrations/002_add_tax.up.sql', 'migrations/002_add_tax.down.sql', 'migrations/README.md'])).toEqual(['migrations/*.sql']);
    expect(numberedSuggestion(['db/migrate/000001_init.rb', 'src/main/resources/db/migration/V1__init.sql', 'sql/1_a.sql', '001_top.sql', 'sql/migrations/1.js', 'sql/migrations/2.ts']))
      .toEqual(['*.sql', 'db/migrate/*.rb', 'sql/*.sql', 'sql/migrations/*.js', 'sql/migrations/*.ts', 'src/main/resources/db/migration/*.sql']);
  });

  it('keeps the glob characters of a folder name literal', () => {
    const [pattern] = numberedSuggestion(['app/(api)/[id]/migrations/001_a.sql']);
    expect(picomatch.isMatch('app/(api)/[id]/migrations/002_b.sql', pattern!, { dot: true, nocase: true })).toBe(true);
  });

  it('a migration whose own name says snapshot or journal is a migration', () => {
    expect(numberedSuggestion(['migrations/001_init.sql', 'migrations/002_add_journal.sql', 'migrations/003_snapshot_table.sql'])).toEqual(['migrations/*.sql']);
  });

  it.each([
    ['a date number', ['migrations/20261227101500_x.sql']],
    ['a date number among short ones', ['migrations/001_init.sql', 'migrations/20261227_x.sql']],
    ['a number of 7 digits only', ['migrations/1234567_x.sql']],
    ['a date written in parts', ['migrations/001_init.sql', 'migrations/2024_01_15_add.sql']],
    ['a version in parts', ['migrations/V1__a.sql', 'migrations/V1.2__x.sql']],
    ['Django', ['app/migrations/0001_initial.py', 'app/migrations/0002_more.sql']],
    ['a journal below', ['drizzle/migrations/0000_a.sql', 'drizzle/migrations/meta/_journal.json']],
    ['a checksum file', ['migrations/001_a.sql', 'migrations/atlas.sum']],
    ['a lock file', ['migrations/001_a.sql', 'migrations/Migration_Lock.TOML']],
    ['a snapshot file', ['migrations/001_a.sql', 'migrations/AppModelSnapshot.cs']],
    ['a snapshot folder', ['migrations/001_a.sql', 'migrations/snapshots/a.json']],
    ['no number', ['migrations/init.sql']],
    ['test data and documents', ['test/fixtures/001_a.sql', 'docs/migration/01-intro.sql', 'docs/migrations/02_b.sql', 'migration/01-guide.md']],
    ['another folder', ['src/pages/001_a.tsx']],
  ])('proposes nothing for %s', (_what, files) => {
    expect(numberedSuggestion(files)).toEqual([]);
  });

  it('is a suggestion for a project that has zforge already, until the setting is there', () => {
    const by = (s: Suggestion[]) => s.find((x) => x.setting === 'numberedFiles');
    const s = by(githubSuggestions(read({}), mk(), ['migrations/001_init.sql']))!;
    expect(parse(s.yaml!)).toEqual({ numberedFiles: [{ files: ['migrations/*.sql'], afterDeploy: 'ask' }] });
    expect(s.why).toContain('/zforge update renumber');
    expect(zforgeConfigSchema.safeParse(merged(scaffold(), s)).success).toBe(true);
    expect(by(githubSuggestions(read({}), mk({ numberedFiles: [{ files: ['x/*.sql'] }] }), ['migrations/001_init.sql']))).toBeUndefined();
    expect(by(githubSuggestions(read({}), mk(), ['src/a.ts']))).toBeUndefined();
  });
});
