import { describe, expect, it } from 'vitest';
import { staleEntries, type StaleInput } from '../src/scan/stale.js';

type Deps = Record<string, string>;
const manifest = (o: object): string => JSON.stringify({ name: 'app', version: '1.0.0', ...o });
const deps = (d: Deps): string => manifest({ dependencies: d });

interface Case {
  before?: Record<string, string>;
  change: Record<string, string>;
  /** `[lock file, name, version]` as the scanner reads them. */
  held?: [string, string, string][];
  unread?: string[];
}

/** A file is unchanged where both sides give the same text. */
function stale({ before = {}, change, held = [], unread = [] }: Case): string[] {
  const input: StaleInput = {
    paths: Object.keys(change),
    read: new Set(Object.keys(change).filter((p) => !unread.includes(p))),
    unchanged: new Set(Object.keys(change).filter((p) => before[p] === change[p])),
    packages: held.map(([file, name, version]) => ({ file, name, version })),
    before: (p) => before[p],
    text: (p) => change[p],
  };
  return staleEntries(input).map((e) => `${e.file}: ${e.name} ${e.version}${e.level === 'warn' ? ' (warn)' : ''}`);
}

const LOCK = 'package-lock.json';
/** `package.json` gets these dependencies; the lock file holds `held`. */
const added = (d: Deps, held: [string, string][] = [], lock = LOCK): string[] =>
  stale({ before: { 'package.json': deps({}), [lock]: 'old' }, change: { 'package.json': deps(d), [lock]: 'new' }, held: held.map(([n, v]) => [lock, n, v]) });

describe('staleEntries', () => {
  it('names an entry that the lock file does not hold by its name', () => {
    expect(added({ semver: '^7.3.0' }, [['ms', '2.1.3']])).toEqual(['package.json: semver ^7.3.0']);
    expect(added({ semver: '^7.3.0' }, [['semver', '6.0.0']])).toEqual([]);
  });

  it.each(['7.3.7', '=7.3.7', 'v7.3.7', '7.3.7+build.1'])('wants the exact version %s', (spec) => {
    expect(added({ semver: spec }, [['semver', '7.8.0']])).toEqual([`package.json: semver ${spec}`]);
    expect(added({ semver: spec }, [['semver', '7.8.0'], ['semver', '7.3.7']])).toEqual([]);
  });

  it.each(['workspace:*', 'file:../x', 'link:../x', 'portal:../x', 'catalog:', 'patch:a@1', 'jsr:^1', 'git+https://example.com/x.git', 'git://example.com/x', 'https://example.com/x.tgz', 'github:a/b', 'a/b', 'a/b#v1', '../x', './x', '/x', '~/x'])(
    'leaves out %s, which no lock file must hold',
    (spec) => expect(added({ x: spec })).toEqual([]),
  );

  it('looks an alias up under the real name', () => {
    expect(added({ al: 'npm:semver@7.5.0' }, [['semver', '7.5.0']])).toEqual([]);
    expect(added({ al: 'npm:@s/b@^1' }, [['@s/b', '1.2.0']])).toEqual([]);
    expect(added({ al: 'npm:semver@7.5.0' }, [['al', '7.5.0']])).toEqual(['package.json: al npm:semver@7.5.0']);
  });

  it('looks at dependencies, devDependencies and optionalDependencies, not at peerDependencies', () => {
    const change = manifest({ devDependencies: { a: '1' }, optionalDependencies: { b: '1' }, peerDependencies: { c: '1' } });
    expect(stale({ change: { 'package.json': change, [LOCK]: 'x' } })).toEqual(['package.json: a 1', 'package.json: b 1']);
  });

  it('only for entries that the change adds or alters, wherever they are moved', () => {
    const before = { 'package.json': manifest({ dependencies: { gone: '^1', move: '^2' } }), [LOCK]: 'x' };
    const change = { 'package.json': manifest({ dependencies: { gone: '^1' }, devDependencies: { move: '^2' } }), [LOCK]: 'x' };
    expect(stale({ before, change })).toEqual([]);
    expect(stale({ before, change: { ...change, 'package.json': deps({ gone: '^2' }) } })).toEqual(['package.json: gone ^2']);
  });

  it('says nothing about a manifest that is no JSON, and takes one that was none before as new', () => {
    expect(stale({ change: { 'package.json': '{ "dependencies": { "a": "1" }', [LOCK]: 'x' } })).toEqual([]);
    expect(stale({ change: { 'package.json': '[]', [LOCK]: 'x' } })).toEqual([]);
    expect(stale({ before: { 'package.json': 'no' }, change: { 'package.json': `\ufeff${deps({ a: '1' })}`, [LOCK]: 'x' } })).toEqual(['package.json: a 1']);
  });

  it('takes the lock files of the nearest folder that has one, and none that was not read', () => {
    const change = { 'web/app/package.json': deps({ a: '1' }), [LOCK]: 'x' };
    expect(stale({ change })).toEqual(['web/app/package.json: a 1 (warn)']);
    expect(stale({ change, held: [[LOCK, 'a', '1.0.0']] })).toEqual([]);
    expect(stale({ change: { ...change, 'web/yarn.lock': 'y' }, held: [[LOCK, 'a', '1.0.0']] })).toEqual(['web/app/package.json: a 1 (warn)']);
    expect(stale({ change: { ...change, 'web/yarn.lock': 'y' }, unread: ['web/yarn.lock'] })).toEqual([]);
    expect(stale({ change: { 'web/package.json': deps({ a: '1' }) } })).toEqual([]);
    expect(stale({ change: { 'package.json': deps({ a: '1' }), 'sub/package-lock.json': 'x' } })).toEqual([]);
  });

  const root = (workspaces: unknown): string => manifest({ workspaces });
  const below = (folder: string, files: Record<string, string>, lock = LOCK): string[] => stale({ change: { [`${folder}/package.json`]: deps({ a: '1' }), [lock]: 'x', ...files } });
  const stops = (folder: string): string[] => [`${folder}/package.json: a 1`];
  const warns = (folder: string): string[] => [`${folder}/package.json: a 1 (warn)`];

  it.each<[unknown, string, boolean]>([
    [['packages/*'], 'packages/a', true], [['packages/*'], 'templates/t', false], [['packages/*'], 'packages/a/sub', false], [['./apps/web/'], 'apps/web', true],
    [{ packages: ['packages/**'] }, 'packages/a/b', true], [['packages/*', '!packages/x'], 'packages/x', false], [['packages/*', '!packages/x'], 'packages/a', true],
    [[], 'packages/a', false],
  ])('with workspaces %j, %s is a member: %s', (workspaces, folder, member) => {
    expect(below(folder, { 'package.json': root(workspaces) })).toEqual(member ? stops(folder) : warns(folder));
  });

  it('takes the members of a pnpm-lock.yaml from pnpm-workspace.yaml, which without packages has the root only', () => {
    const files = (yaml: string): Record<string, string> => ({ 'package.json': manifest({}), 'pnpm-workspace.yaml': yaml });
    const at = (yaml: string, folder: string): string[] => below(folder, files(yaml), 'pnpm-lock.yaml');
    expect(at("packages:\n  - 'examples/*'\n", 'examples/x')).toEqual(stops('examples/x'));
    expect(at("packages:\n  - 'apps/*'\n", 'examples/x')).toEqual(warns('examples/x'));
    expect(at('onlyBuiltDependencies:\n  - esbuild\n', 'examples/x')).toEqual(warns('examples/x'));
    // npm and yarn do not read that file.
    expect(below('examples/x', files("packages:\n  - 'examples/*'\n"))).toEqual(warns('examples/x'));
  });

  it('stops without a workspace in the folder of the lock file', () => {
    expect(stale({ change: { 'examples/x/package.json': deps({ a: '1' }), 'examples/x/package-lock.json': 'x' } })).toEqual(stops('examples/x'));
  });

  it.each(['npm:^4.17.20', 'npm:4.17.20', 'npm:~4', 'npm:v4.17.20', 'npm:>=4 <5', 'npm:*', 'npm:4.x'])('%s is a version of the entry itself, as yarn 4 writes it', (spec) => {
    expect(added({ lodash: spec }, [['lodash', '4.17.20']])).toEqual([]);
    expect(added({ lodash: spec })).toEqual([`package.json: lodash ${spec}`]);
  });

  it.each(['left-pad', 'vite', 'v8-compile-cache', '7zip-bin', '7zip-bin@^1'])('npm:%s is another package', (spec) => {
    expect(added({ al: `npm:${spec}` }, [[spec.split('@')[0]!, '1.0.0']])).toEqual([]);
  });

  it.each<[string, object]>([
    ['overrides', { overrides: { vite: 'npm:rolldown-vite@7.1.14' } }],
    ['pnpm.overrides', { pnpm: { overrides: { vite: 'npm:rolldown-vite@7.1.14' } } }],
    ['resolutions', { resolutions: { '**/vite': 'npm:rolldown-vite@^7' } }],
  ])('looks for what %s put in the place of a package', (_name, setting) => {
    const change = { 'package.json': manifest({ dependencies: { vite: '^7.0.0' }, ...setting }), [LOCK]: 'new' };
    expect(stale({ change, held: [[LOCK, 'rolldown-vite', '7.1.14']] })).toEqual([]);
    // Which of the two the lock file should hold is not sure: either will do.
    expect(stale({ change, held: [[LOCK, 'vite', '7.0.0']] })).toEqual([]);
    expect(stale({ change, held: [[LOCK, 'other', '7.0.0']] })).toEqual(['package.json: vite ^7.0.0']);
  });

  it.each(['-', 'link:../a', 'file:./a.tgz', 'workspace:*', 'https://example.com/a.tgz'])('wants nothing of a package that an override takes out: %s', (value) => {
    expect(stale({ change: { 'package.json': manifest({ dependencies: { a: '^1' }, pnpm: { overrides: { a: value } } }), [LOCK]: 'new' } })).toEqual([]);
    // Under a parent it is about that package's dependency, not this entry.
    expect(stale({ change: { 'package.json': manifest({ dependencies: { a: '^1' }, pnpm: { overrides: { 'b>a': value } } }), [LOCK]: 'new' } })).toEqual(['package.json: a ^1']);
  });

  it.each(['packages\\*', './/packages//*', '/packages/*', './packages/*/'])('reads the pattern %s as packages/*', (pattern) => {
    expect(below('packages/a', { 'package.json': root([pattern]) })).toEqual(stops('packages/a'));
  });

  it.each([['./'], ['!'], [''], ['a'.repeat(70_000)]])('goes on past a pattern that picomatch refuses: %s', (odd) => {
    const files = { 'package.json': root([odd, 'packages/*']) };
    expect(below('packages/a', files)).toEqual(stops('packages/a'));
    expect(below('templates/t', files)).toEqual(warns('templates/t'));
  });

  it('takes a target from an override of some versions, and accepts the own name of a tag', () => {
    const change = { 'package.json': manifest({ dependencies: { vite: '^7.0.0' }, pnpm: { overrides: { 'vite@^7': 'npm:rolldown-vite@7.1.14' } } }), [LOCK]: 'new' };
    expect(stale({ change, held: [[LOCK, 'rolldown-vite', '7.1.14']] })).toEqual([]);
    expect(stale({ change })).toEqual(['package.json: vite ^7.0.0 (warn)']);
    expect(stale({ change: { 'package.json': manifest({ dependencies: { a: '^1' }, pnpm: { overrides: { 'a@^1': '-' } } }), [LOCK]: 'new' } })).toEqual([]);
    expect(added({ a: 'npm:latest' }, [['a', '3.0.0']])).toEqual([]);
    expect(added({ a: 'npm:latest' })).toEqual(['package.json: a npm:latest']);
  });

  describe.each<[string, string, (key: string) => object, string, string]>([
    ['pnpm', 'pnpm-lock.yaml', (key) => ({ pnpm: { overrides: { [key]: '3.0.5' } } }), 'minimatch@<3.0.5', 'foo>minimatch'],
    ['npm', LOCK, (key) => ({ overrides: key.startsWith('foo>') ? { foo: { minimatch: '3.0.5' } } : { [key]: '3.0.5' } }), 'minimatch@<3.0.5', 'foo>minimatch'],
    ['yarn', 'yarn.lock', (key) => ({ resolutions: { [key]: '3.0.5' } }), 'minimatch@npm:<3.0.5', 'foo/minimatch'],
  ])('an exact version of an overridden package, with %s', (_manager, lock, settings, some, under) => {
    const of = (key: string, changed = true): string[] => {
      const files = (version: string): Record<string, string> => ({ 'package.json': manifest({ dependencies: { minimatch: version }, ...settings(key) }), [lock]: 'x' });
      return stale({ before: files('9.0.5'), change: { ...files('9.0.0'), ...(changed ? { [lock]: 'y' } : {}) }, held: [[lock, 'minimatch', '9.0.5']] });
    };
    it.each([true, false])('stops under a parent only, warns for some versions, and is content everywhere (lock changed: %s)', (changed) => {
      expect(of(under, changed)).toEqual(['package.json: minimatch 9.0.0']);
      expect(of(some, changed)).toEqual(['package.json: minimatch 9.0.0 (warn)']);
    });
    it('is content with an override everywhere', () => {
      expect(of('minimatch')).toEqual([]);
    });
  });

  it('takes a key under the manifest\'s own name for its entries, as pnpm does', () => {
    const of = (overrides: object): string[] => {
      const files = (version: string): Record<string, string> => ({ 'package.json': manifest({ name: 'app', dependencies: { a: version }, pnpm: { overrides } }), 'pnpm-lock.yaml': 'x' });
      return stale({ before: files('2.0.0'), change: files('2.1.0'), held: [['pnpm-lock.yaml', 'a', '2.0.0']] });
    };
    expect(of({ 'app>a': '2.0.0' })).toEqual([]);
    expect(of({ 'app>a@^2': '2.0.0' })).toEqual(['package.json: a 2.1.0 (warn)']);
    expect(of({ 'other>a': '2.0.0' })).toEqual(['package.json: a 2.1.0']);
  });

  it('reads a long pnpm-lock.yaml quickly', () => {
    const long = `${PNPM}\npackages:\n\n${Array.from({ length: 30_000 }, (_, i) => `  p${i}@1.0.0: {}\n`).join('')}`;
    const started = Date.now();
    expect(catalog('catalog:\n  ms: ^2.1.0\n', long)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);

  const catalog = (yaml: string, lock: string, users: Deps = { ms: 'catalog:', 'is-number': 'catalog:old' }, was = 'packages:\n  - packages/*\n'): string[] => stale({
    before: { 'pnpm-workspace.yaml': was, 'package.json': manifest({}), 'packages/a/package.json': deps(users), 'pnpm-lock.yaml': lock },
    change: { 'pnpm-workspace.yaml': `packages:\n  - packages/*\n${yaml}`, 'package.json': manifest({}), 'packages/a/package.json': deps(users), 'pnpm-lock.yaml': lock },
    held: [['pnpm-lock.yaml', 'ms', '2.1.3'], ['pnpm-lock.yaml', 'is-number', '6.0.0']],
  });
  /** As pnpm 10 writes it. */
  const PNPM = "lockfileVersion: '9.0'\n\ncatalogs:\n  default:\n    ms:\n      specifier: ^2.1.0\n      version: 2.1.3\n  old:\n    is-number:\n      specifier: ^6\n      version: 6.0.0\n\nimporters:\n\n  .: {}\n";

  /** The first document that pnpm 12 writes where package.json names the package manager. */
  const MANAGER = "---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.0.0\n        version: 12.0.0\n\n---\n";

  it('reads the catalogs of a pnpm-lock.yaml of two documents', () => {
    expect(catalog('catalog:\n  ms: ^2.1.0\n', `${MANAGER}${PNPM}`)).toEqual([]);
    expect(catalog('catalog:\n  ms: ^3.0.0\n', `${MANAGER}${PNPM}`)).toEqual(['pnpm-workspace.yaml: ms ^3.0.0']);
  });

  it('is not silenced by an override under a parent or of some versions', () => {
    for (const key of ['foo>ms', 'ms@^2']) {
      expect(catalog(`catalog:\n  ms: ^3.0.0\noverrides:\n  ${key}: 2.1.1\n`, PNPM)).toEqual(['pnpm-workspace.yaml: ms ^3.0.0']);
    }
    expect(catalog('catalog:\n  ms: ^3.0.0\noverrides:\n  ms: 2.1.1\n', PNPM)).toEqual([]);
  });

  /** As pnpm 10 writes it for `overrides: { ms: "catalog:" }`: no `catalogs`, the value in `overrides`. */
  const OVERRIDDEN = "lockfileVersion: '9.0'\n\noverrides:\n  ms: ^2.1.0\n\nimporters:\n\n  .: {}\n";

  it('compares a catalog entry that an override uses', () => {
    const of = (ms: string, lock = OVERRIDDEN): string[] => catalog(`catalog:\n  ms: ${ms}\noverrides:\n  ms: 'catalog:'\n`, lock, {});
    expect(of('^2.1.0')).toEqual([]);
    expect(of('^3.0.0')).toEqual(['pnpm-workspace.yaml: ms ^3.0.0']);
    // Without the value in the lock file: by name, and by an exact version.
    const bare = "lockfileVersion: '9.0'\n";
    expect(of('^3.0.0', bare)).toEqual([]);
    expect(of('2.1.3', bare)).toEqual([]);
    expect(of('3.0.0', bare)).toEqual(['pnpm-workspace.yaml: ms 3.0.0']);
  });

  const uses = (spec: string, held: [string, string, string][] = [], yaml = 'packages:\n  - packages/*\n', lock = PNPM): string[] => {
    const files = { 'pnpm-workspace.yaml': yaml, 'package.json': manifest({}), 'pnpm-lock.yaml': lock };
    return stale({ before: files, change: { ...files, 'packages/a/package.json': deps({ lodash: spec }) }, held });
  };

  it('names a new user of a catalog that the pnpm-lock.yaml does not record', () => {
    expect(uses('catalog:')).toEqual(['packages/a/package.json: lodash catalog:']);
    expect(uses('catalog:', [], undefined, PNPM.replaceAll('ms:', 'lodash:'))).toEqual([]);
    expect(uses('catalog:old', [], undefined, PNPM.replaceAll('ms:', 'lodash:'))).toEqual(['packages/a/package.json: lodash catalog:old']);
    const overridden = "packages:\n  - packages/*\noverrides:\n  lodash: 'catalog:'\n";
    expect(uses('catalog:', [['pnpm-lock.yaml', 'lodash', '4.17.21']], overridden)).toEqual([]);
    expect(uses('catalog:', [], overridden)).toEqual(['packages/a/package.json: lodash catalog:']);
    // A pnpm-lock.yaml can rightly stay as it is for an overridden name that it holds.
    expect(uses('^4', [['pnpm-lock.yaml', 'lodash', '4.17.21']], overridden)).toEqual([]);
  });

  it('names a catalog entry that the pnpm-lock.yaml does not record', () => {
    const now = (ms: string, old: string): string => `catalog:\n  ms: ${ms}\n  unused: ^1\ncatalogs:\n  old:\n    is-number: ${old}\n`;
    expect(catalog(now('^2.1.0', '^6'), PNPM)).toEqual([]);
    expect(catalog(now('^3.0.0', '^6'), PNPM)).toEqual(['pnpm-workspace.yaml: ms ^3.0.0']);
    expect(catalog(now('^2.1.0', '^7'), PNPM)).toEqual(['pnpm-workspace.yaml: is-number ^7']);
    expect(catalog('catalogs:\n  default:\n    ms: ^3.0.0\n', PNPM, { ms: 'catalog:default' })).toEqual(['pnpm-workspace.yaml: ms ^3.0.0']);
    // Nobody uses it.
    expect(catalog(now('^3.0.0', '^7'), PNPM, { ms: '^2' })).toEqual([]);
    // Not added or altered by this change.
    expect(catalog(now('^3.0.0', '^6'), PNPM, undefined, `packages:\n  - packages/*\n${now('^3.0.0', '^6')}# x\n`)).toEqual([]);
  });

  it('is content when one of the lock files of the folder holds it', () => {
    const change = { 'package.json': deps({ a: '1' }), [LOCK]: 'x', 'yarn.lock': 'y' };
    expect(stale({ change, held: [['yarn.lock', 'a', '1.0.0']] })).toEqual([]);
  });

  it('a lock file that the change did not touch does not hold a new or altered entry', () => {
    const before = { 'package.json': deps({ a: '^1' }), [LOCK]: 'x' };
    const change = { 'package.json': deps({ a: '^2' }), [LOCK]: 'x' };
    expect(stale({ before, change, held: [[LOCK, 'a', '1.0.0']] })).toEqual(['package.json: a ^2']);
  });

  it.each(['a@^2:\n  version "2.0.0"\n', '"a@^1", "a@^2":\n  version "2.0.0"\n', 'b@1, a@^2:\r\n  version "2.0.0"\r\n'])('a yarn.lock that has the key already can stay: %j', (lock) => {
    const before = { 'package.json': deps({}), 'yarn.lock': lock };
    const change = { 'package.json': deps({ a: '^2' }), 'yarn.lock': lock };
    const held: [string, string, string][] = [['yarn.lock', 'a', '2.0.0']];
    expect(stale({ before, change, held })).toEqual([]);
    expect(stale({ before, change: { ...change, 'package.json': deps({ a: '^2.0' }) }, held })).toEqual(['package.json: a ^2.0']);
  });

  it.each<[string, Record<string, string>]>([
    ['pnpm.overrides', { 'package.json': manifest({ dependencies: { a: '^2.1' }, pnpm: { overrides: { a: '2.0.0' } } }) }],
    ['a key under the manifest\'s own name', { 'package.json': manifest({ name: 'app', dependencies: { a: '^2.1' }, pnpm: { overrides: { 'app>a': '2.0.0' } } }) }],
    ['resolutions', { 'package.json': manifest({ dependencies: { a: '^2.1' }, resolutions: { '**/a': '2.0.0' } }) }],
    ['pnpm-workspace.yaml', { 'package.json': deps({ a: '^2.1' }), 'pnpm-workspace.yaml': 'overrides:\n  a: 2.0.0\n' }],
  ])('a pnpm-lock.yaml can stay when the package is overridden by %s', (_name, files) => {
    const before = { 'package.json': deps({ a: '^2.0' }), 'pnpm-lock.yaml': 'x' };
    expect(stale({ before, change: { ...files, 'pnpm-lock.yaml': 'x' }, held: [['pnpm-lock.yaml', 'a', '2.0.0']] })).toEqual([]);
  });

  it('an overridden package needs no exact version, but its name', () => {
    const change = { 'package.json': manifest({ dependencies: { a: '2.0.1' }, overrides: { a: '$a' } }), [LOCK]: 'new' };
    expect(stale({ change, held: [[LOCK, 'a', '2.0.0']] })).toEqual([]);
    expect(stale({ change })).toEqual(['package.json: a 2.0.1']);
  });

  it('leaves out the packages of a workspace, which are links', () => {
    const b = JSON.stringify({ name: '@x/b', version: '1.0.0' });
    const change = { 'package.json': manifest({ workspaces: ['packages/*'] }), 'packages/a/package.json': deps({ '@x/b': '*' }), 'packages/b/package.json': b, [LOCK]: 'x' };
    expect(stale({ change })).toEqual([]);
    const { [LOCK]: _, ...rest } = change;
    const pnpm = { ...rest, 'pnpm-lock.yaml': 'x', 'package.json': manifest({}), 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' };
    expect(stale({ change: pnpm })).toEqual([]);
    // A fixture of the name of a dependency does not hide it.
    const fixture = { 'package.json': manifest({ workspaces: ['packages/*'], dependencies: { lodash: '^4' } }), 'test/fixtures/x/package.json': JSON.stringify({ name: 'lodash' }), [LOCK]: 'x' };
    expect(stale({ change: fixture })).toEqual(['package.json: lodash ^4']);
    // Without a workspace, a package of that name is nothing of this project.
    expect(stale({ change: { ...change, 'package.json': manifest({}) } })).toEqual(['packages/a/package.json: @x/b * (warn)']);
  });

  it('reads composer.json too, without the platform packages, and counts what replaces or provides a package', () => {
    const change = (require: Deps, lock = '{"packages": []}'): Case => ({
      change: { 'composer.json': JSON.stringify({ require, 'require-dev': { 'b/dev': '1.0.0' } }), 'composer.lock': lock },
      held: [['composer.lock', 'b/dev', 'v1.0.0']],
    });
    expect(stale(change({ php: '>=8', 'ext-json': '*', 'lib-curl': '*', 'composer-plugin-api': '^2' }))).toEqual([]);
    expect(stale(change({ 'A/One': '^1' }))).toEqual(['composer.json: A/One ^1']);
    const lock = JSON.stringify({ packages: [{ name: 'l/f', replace: { 'i/support': '1' } }], 'packages-dev': [{ name: 'm/n', provide: { 'psr/log-implementation': '1' } }] });
    expect(stale(change({ 'i/support': '^1', 'psr/log-implementation': '1.0.0' }, lock))).toEqual([]);
  });

  it('compares the versions of composer without their trailing zeros', () => {
    const of = (spec: string, held: string): string[] => stale({ change: { 'composer.json': JSON.stringify({ require: { 'a/b': spec } }), 'composer.lock': '{}' }, held: [['composer.lock', 'a/b', held]] });
    expect(of('1.2.0', 'v1.2')).toEqual([]);
    expect(of('1.0.0', '1.0.0.0')).toEqual([]);
    expect(of('2.0.0-beta1', '2.0-beta1')).toEqual([]);
    expect(of('1.2.0', '1.20')).toEqual(['composer.json: a/b 1.2.0']);
    // npm versions always have three numbers.
    expect(added({ a: '1.0.0' }, [['a', '1']])).toEqual(['package.json: a 1.0.0']);
  });

  it('only warns for a range whose name an unchanged package-lock.json of the first form holds', () => {
    const v1 = '{"name":"app","lockfileVersion":1,"dependencies":{"a":{"version":"1.0.0"}}}';
    const of = (spec: string, lock: string): string[] => stale({
      before: { 'package.json': deps({}), [LOCK]: lock }, change: { 'package.json': deps({ a: spec }), [LOCK]: lock }, held: [[LOCK, 'a', '1.0.0']],
    });
    expect(of('^1', v1)).toEqual(['package.json: a ^1 (warn)']);
    expect(of('^1', '{"lockfileVersion":3}')).toEqual(['package.json: a ^1']);
    expect(of('2.0.0', v1)).toEqual(['package.json: a 2.0.0']);
  });

  it('is content with an exact version that an unchanged package-lock.json of the first form holds', () => {
    const v1 = '{"lockfileVersion":1,"dependencies":{"a":{"version":"1.0.0"}}}';
    expect(stale({ before: { 'package.json': deps({}), [LOCK]: v1 }, change: { 'package.json': deps({ a: '1.0.0' }), [LOCK]: v1 }, held: [[LOCK, 'a', '1.0.0']] })).toEqual([]);
  });

  it('is quick for many changed manifests', () => {
    const change: Record<string, string> = { 'package.json': root(['packages/*']), [LOCK]: 'x' };
    for (let i = 0; i < 1500; i++) change[`packages/p${i}/package.json`] = JSON.stringify({ name: `p${i}`, dependencies: { a: '1' } });
    const started = Date.now();
    expect(stale({ change, held: [[LOCK, 'a', '1.0.0']] })).toEqual([]);
    expect(Date.now() - started).toBeLessThan(3000);
  }, 60_000);
});
