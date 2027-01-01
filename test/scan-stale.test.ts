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

  it('stops below a lock file only where its folder declares a workspace, and always in its own folder', () => {
    const change = { 'examples/x/package.json': deps({ a: '1' }), 'package.json': manifest({}), [LOCK]: 'x' };
    expect(stale({ change })).toEqual(['examples/x/package.json: a 1 (warn)']);
    expect(stale({ change: { ...change, 'package.json': manifest({ workspaces: ['packages/*'] }) } })).toEqual(['examples/x/package.json: a 1']);
    expect(stale({ change: { ...change, 'pnpm-workspace.yaml': 'packages:\n  - examples/*\n' } })).toEqual(['examples/x/package.json: a 1']);
    expect(stale({ change: { 'examples/x/package.json': deps({ a: '1' }), 'examples/x/package-lock.json': 'x' } })).toEqual(['examples/x/package.json: a 1']);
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
    ['a scoped override key', { 'package.json': manifest({ dependencies: { a: '^2.1' }, pnpm: { overrides: { 'app>a@^2': '2.0.0' } } }) }],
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
    const pnpm = { ...change, 'package.json': manifest({}), 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' };
    expect(stale({ change: pnpm })).toEqual([]);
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
});
