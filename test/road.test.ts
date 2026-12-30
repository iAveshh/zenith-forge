import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { zforgeConfigSchema } from '../src/config/schema.js';
import type { LabelEvent } from '../src/github/client.js';
import { authorisedOrThrow, decideRoad, measureChange, ROAD_DIFF_ARGS, roadFromEnv, smallLabel, SMALL_LABEL } from '../src/road/road.js';
import { RECORD_NAMES } from '../src/local/trusted-facts.js';

const small = zforgeConfigSchema.parse(parse(readFileSync(resolve('test/fixtures/zforge.valid.yaml'), 'utf8'))).smallTickets;

describe('measureChange', () => {
  let dir: string;
  const git = (...a: string[]): string => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };
  const put = (path: string, text: string | Buffer): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (): void => {
    git('add', '-A');
    git('commit', '-qm', 'c', '--allow-empty');
  };
  let base: string;
  const measure = (cfg = small, id = 'c1') => {
    commit();
    return measureChange(git(...ROAD_DIFF_ARGS, base, 'HEAD'), cfg, id);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zforge-road-'));
    git('init', '-q');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    put('src/a.ts', 'one\ntwo\nthree\n');
    put('src/b.ts', 'x\n');
    commit();
    base = git('rev-parse', 'HEAD').trim();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('counts added plus removed lines and the files', () => {
    put('src/a.ts', 'one\n2\nthree\nfour\n');
    put('src/b.ts', '');
    expect(measure()).toEqual({ lines: 4, files: 2 });
  });
  it('a rename is a removed and an added file', () => {
    git('mv', 'src/a.ts', 'src/moved.ts');
    expect(measure()).toEqual({ lines: 6, files: 2 });
  });
  it('a mode change is a file with no lines', () => {
    chmodSync(join(dir, 'src/a.ts'), 0o755);
    expect(measure()).toEqual({ lines: 0, files: 1 });
  });
  it('names with spaces and with non-ASCII letters', () => {
    put('src/my file.ts', 'a\n');
    put('src/über ñ.ts', 'a\nb\n');
    put('docs/ein Text.md', 'a\n');
    expect(measure()).toEqual({ lines: 3, files: 2 });
  });
  it('does not count notCounted files, hidden folders included', () => {
    put('test/x.ts', 'a\n');
    put('README.md', 'a\n');
    put('.config/test/y.ts', 'a\n');
    expect(measure()).toEqual({ lines: 0, files: 0 });
  });
  it('counts a deleted file, also under notCounted: deleted tests must not stay unseen', () => {
    put('test/x.test.ts', 'a\nb\n');
    put('docs/guide.md', 'a\n');
    commit();
    base = git('rev-parse', 'HEAD').trim();
    rmSync(join(dir, 'test/x.test.ts'));
    rmSync(join(dir, 'docs/guide.md'));
    expect(measure()).toEqual({ lines: 3, files: 2 });
  });
  it('a moved test counts with the lines of its old path', () => {
    put('test/x.test.ts', 'a\nb\n');
    commit();
    base = git('rev-parse', 'HEAD').trim();
    git('mv', 'test/x.test.ts', 'test/y.test.ts');
    expect(measure()).toEqual({ lines: 2, files: 1 });
  });
  it('a file added and deleted on the branch counts nothing', () => {
    put('test/x.test.ts', 'a\n');
    put('src/new.ts', 'a\n');
    commit();
    rmSync(join(dir, 'test/x.test.ts'));
    rmSync(join(dir, 'src/new.ts'));
    put('src/b.ts', 'y\n');
    expect(measure()).toEqual({ lines: 2, files: 1 });
  });
  it('a path of never wins over notCounted', () => {
    put('test/package.json', '{}\n');
    expect(measure()).toEqual({ lines: 1, files: 1, never: 'test/package.json' });
  });
  it('never matches in hidden folders', () => {
    put('.github/workflows/x.yml', 'a\n');
    expect(measure()?.never).toBe('.github/workflows/x.yml');
  });
  it('does not count zforge records of this change, pictures included', () => {
    for (const n of RECORD_NAMES) put(`zforge-evidence/c1/${n}`, 'a\nb\n');
    put('zforge-evidence/c1/review-e2e-1.png', Buffer.from([0, 1, 2]));
    expect(measure()).toEqual({ lines: 0, files: 0 });
  });
  it.each([
    ['another file in the change folder', 'zforge-evidence/c1/extra.ts'],
    ['a record name of another change', 'zforge-evidence/c2/spec.md'],
    ['a record name in a subfolder', 'zforge-evidence/c1/sub/spec.md'],
    ['a record name directly in zforge-evidence', 'zforge-evidence/spec.md'],
  ])('%s is too large by itself', (_n, path) => {
    put(path, 'a\n');
    expect(measure()).toMatchObject({ big: path });
  });
  it('an executable record is too large by itself', () => {
    put('zforge-evidence/c1/spec.md', 'a\n');
    chmodSync(join(dir, 'zforge-evidence/c1/spec.md'), 0o755);
    expect(measure()).toMatchObject({ big: 'zforge-evidence/c1/spec.md' });
  });
  it('a binary file is too large, also under notCounted', () => {
    put('test/data.bin', Buffer.from([0, 1, 2, 0]));
    expect(measure()).toEqual({ lines: 0, files: 1, big: 'test/data.bin' });
  });
  it('a symlink is too large, also when it replaces a file', () => {
    rmSync(join(dir, 'src/b.ts'));
    symlinkSync('a.ts', join(dir, 'src/b.ts'));
    expect(measure()).toMatchObject({ files: 1, big: 'src/b.ts' });
  });
  it('a submodule is too large', () => {
    git('update-index', '--add', '--cacheinfo', `160000,${base},sub`);
    git('commit', '-qm', 's');
    const diff = git('diff', '--raw', '--numstat', '-z', '--no-renames', base, 'HEAD');
    expect(measureChange(diff, small, 'c1')).toMatchObject({ big: 'sub' });
  });
  it('a branch cannot hide a submodule or a binary with .gitmodules and .gitattributes', () => {
    git('update-index', '--add', '--cacheinfo', `160000,${base},old`);
    put('src/move.ts', 'm1\nm2\n');
    git('add', 'src/move.ts');
    git('commit', '-qm', 'before');
    base = git('rev-parse', 'HEAD').trim();
    put('.gitattributes', '*.bin diff\n');
    put('.gitmodules', '[submodule "old"]\n\tpath = old\n\turl = ./x\n\tignore = all\n[submodule "new"]\n\tpath = new\n\turl = ./y\n\tignore = all\n');
    put('p.bin', Buffer.from([1, 0, 2, 3]));
    rmSync(join(dir, 'src/b.ts'));
    symlinkSync('a.ts', join(dir, 'src/b.ts'));
    git('mv', 'src/move.ts', 'src/moved.ts');
    git('add', '.gitattributes', '.gitmodules', 'p.bin', 'src/b.ts');
    git('update-index', '--add', '--cacheinfo', `160000,${base},old`);
    git('update-index', '--add', '--cacheinfo', `160000,${base},new`);
    git('commit', '-qm', 'hostile');
    const diff = git(...ROAD_DIFF_ARGS, base, 'HEAD');
    expect(diff).toContain('-\t-\tp.bin\0');
    for (const path of ['old', 'new', 'src/move.ts', 'src/moved.ts']) expect(diff.split('\0')).toContain(path);
    expect(diff).toMatch(/:100644 120000 [0-9a-f]+ [0-9a-f]+ T\0src\/b\.ts\0/);
    expect(measureChange(diff, small, 'c1')).toMatchObject({ files: 8, big: 'new' });
  });
  it.each([
    ['not read', null],
    ['empty', ''],
    ['cut off', ':100644 100644 aaaaaaa bbbbbbb M\0src/a.ts\0'],
    ['without the final NUL', ':100644 100644 aaaaaaa bbbbbbb M\0src/a.ts\x001\t1\tsrc/a.ts'],
    ['numstat without raw', '1\t1\tsrc/a.ts\0'],
    ['other text', 'fatal: bad revision\0'],
    ['cut inside a name that is not UTF-8', ':100644 100644 aaaaaaa bbbbbbb M\0src/\uFFFD'],
  ])('a diff that is %s is an error', (_n, diff) => {
    expect(() => measureChange(diff, small, 'c1')).toThrow(/diff of the change/);
  });
  it('a complete diff with a name that is not UTF-8 cannot be judged', () => {
    expect(measureChange(':100644 100644 aaaaaaa bbbbbbb M\0src/\uFFFD\x001\t1\tsrc/\uFFFD\0', small, 'c1')).toBeNull();
  });
});

const ev = (o: Partial<LabelEvent> = {}): LabelEvent => ({ label: SMALL_LABEL, actor: 'alice', action: 'labeled', createdAt: '2026-01-01T10:00:00Z', ...o });
const perm = async (l: string): Promise<string | null> => ({ alice: 'write', bob: 'admin', eve: 'read' })[l] ?? null;

describe('smallLabel', () => {
  const read = (pr: LabelEvent[], issue: LabelEvent[] = [], approvers?: string[]) => smallLabel([pr, issue], perm, approvers);
  const add = { by: 'alice', at: '2026-01-01T10:00:00Z' };
  it('no label', async () => {
    expect(await read([ev({ label: 'other' })])).toEqual({ on: false, adds: [] });
  });
  it('counts on the pull request and on the ticket', async () => {
    expect(await read([ev()])).toEqual({ on: true, adds: [add] });
    expect(await read([], [ev()])).toEqual({ on: true, adds: [add] });
  });
  it('the last event of each place decides', async () => {
    expect(await read([ev(), ev({ action: 'unlabeled', createdAt: '2026-01-01T11:00:00Z' })])).toEqual({ on: false, adds: [] });
    // Events out of order are sorted by time.
    expect(await read([ev({ action: 'unlabeled', createdAt: '2026-01-01T09:00:00Z' }), ev()])).toEqual({ on: true, adds: [add] });
    expect(await read([ev({ action: 'unlabeled' })], [ev()])).toEqual({ on: true, adds: [add] });
  });
  it.each([['a bot', 'renovate[bot]'], ['a stranger', 'mallory'], ['a reader', 'eve'], ['a ghost', '']])('%s does not count', async (_n, actor) => {
    expect(await read([ev({ actor })])).toEqual({ on: true, adds: [] });
  });
  it('a permission that cannot be looked up is an error, not a refusal', async () => {
    const down = async (): Promise<string | null> => { throw new Error('502'); };
    await expect(smallLabel([[ev()], []], down, undefined)).rejects.toThrow('502');
    await expect(authorisedOrThrow([{ gate: 'spec', actor: 'alice' }], down, undefined)).rejects.toThrow('502');
  });
  it('with reviewers only, a writer who is no reviewer does not count', async () => {
    expect(await read([ev()], [], ['bob'])).toEqual({ on: true, adds: [] });
    expect((await read([ev({ actor: 'bob' })], [], ['BOB'])).adds).toEqual([{ ...add, by: 'bob' }]);
  });
});

describe('decideRoad', () => {
  const open: Parameters<typeof decideRoad>[0] = {
    config: small, aiReview: true, tier: 'medium', gates: ['spec', 'plan', 'deploy'], lines: [],
    label: { on: true, adds: [{ by: 'alice', at: '2026-01-01T10:00:00Z' }] },
    approval: { at: '2026-01-01T11:00:00Z' }, planDrafted: false, change: { lines: 3, files: 1 }, planApprovedAt: [],
  };
  const max = { maxLines: 25, maxFiles: 3 };
  const short = { ...open, lines: ['short' as const] };
  const measured = { lines: 3, files: 1 };

  it('an open road without the line is short', () => {
    expect(decideRoad(open)).toEqual({ road: 'short', by: 'alice', ...max });
  });
  it('the size is not looked at before the build', () => {
    expect(decideRoad({ ...open, change: null }).road).toBe('short');
  });
  it.each([
    ['disabled', { config: { ...small, enabled: false } }, { by: 'alice', asked: true }],
    ['ai-review-off', { aiReview: false }, { by: 'alice', asked: true }],
    ['high-risk', { tier: 'high' as const }, { by: 'alice', asked: true }],
    ['no-spec-gate', { gates: ['plan' as const] }, { by: 'alice', asked: true }],
    ['no-label', { label: { on: false, adds: [] } }, {}],
    ['not-allowed', { label: { on: true, adds: [] } }, { asked: true }],
    ['late', { approval: { at: '2026-01-01T09:00:00Z' } }, { asked: true }],
    ['plan-exists', { planDrafted: true }, { by: 'alice', asked: true }],
  ])('normal road: %s', (why, change, extra) => {
    expect(decideRoad({ ...open, ...change })).toEqual({ road: 'normal', why, ...extra, ...max });
  });

  it.each([
    ['the same second', { at: '2026-01-01T10:00:00Z' }, 'normal'],
    ['a label newer than the approval', { at: '2026-01-01T09:59:59Z' }, 'normal'],
    ['an approval without a time', {}, 'normal'],
    ['a label older than the approval', { at: '2026-01-01T10:00:01Z' }, 'short'],
    ['no approval that counts yet', undefined, 'short'],
  ])('%s', (_n, approval, road) => {
    expect(decideRoad({ ...open, approval }).road).toBe(road);
  });
  it('a label without a time is late once there is an approval', () => {
    const label = { on: true, adds: [{ by: 'alice' }] };
    expect(decideRoad({ ...open, label })).toMatchObject({ road: 'normal', why: 'late' });
    expect(decideRoad({ ...open, label, approval: undefined }).road).toBe('short');
  });
  it('one place old enough is enough', () => {
    const label = { on: true, adds: [{ by: 'bob', at: '2026-01-01T12:00:00Z' }, { by: 'alice', at: '2026-01-01T10:00:00Z' }] };
    expect(decideRoad({ ...open, label })).toMatchObject({ road: 'short', by: 'alice' });
  });

  it('the line full holds for good', () => {
    expect(decideRoad({ ...open, lines: ['short', 'full'], tier: 'high', change: null })).toEqual({ road: 'full', ...max });
  });
  it('built short, open and small stays short', () => {
    expect(decideRoad({ ...short, planDrafted: true })).toEqual({ road: 'short', by: 'alice', ...measured, ...max });
  });
  it.each([
    ['size', { change: { lines: 26, files: 1 } }, { lines: 26, files: 1, by: 'alice' }],
    ['size', { change: { lines: 3, files: 4 } }, { lines: 3, files: 4, by: 'alice' }],
    ['size', { change: { lines: 0, files: 1, big: 'a.bin' } }, { lines: 0, files: 1, path: 'a.bin', by: 'alice' }],
    ['never-path', { change: { lines: 99, files: 9, never: 'go.mod', big: 'a.bin' } }, { lines: 99, files: 9, path: 'go.mod', by: 'alice' }],
    ['unreadable', { change: null }, { by: 'alice' }],
    ['no-label', { label: { on: false, adds: [] } }, measured],
    ['no-label', { label: { on: false, adds: [] }, change: { lines: 99, files: 9 } }, { lines: 99, files: 9 }],
    ['not-allowed', { label: { on: true, adds: [] } }, { ...measured, asked: true }],
    ['late', { approval: { at: '2026-01-01T09:00:00Z' } }, { ...measured, asked: true }],
    ['disabled', { config: { ...small, enabled: false } }, { ...measured, by: 'alice', asked: true }],
    ['ai-review-off', { aiReview: false }, { ...measured, by: 'alice', asked: true }],
    ['high-risk', { tier: 'high' as const }, { ...measured, by: 'alice', asked: true }],
    ['no-spec-gate', { gates: [] }, { ...measured, by: 'alice', asked: true }],
  ])('built short, too large or closed: over, %s', (why, change, extra) => {
    expect(decideRoad({ ...short, ...change })).toEqual({ road: 'over', why, accepted: false, ...extra, ...max });
  });
  it('exactly the limit is small', () => {
    expect(decideRoad({ ...short, change: { lines: 25, files: 3 } }).road).toBe('short');
  });

  const over = { ...short, change: { lines: 99, files: 9 }, stopAt: '2026-01-02T00:00:00Z' };
  it.each([
    ['a later approval', ['2026-01-02T00:00:01Z'], over.stopAt, true],
    ['an approval in the same second', ['2026-01-02T00:00:00Z'], over.stopAt, false],
    ['an older approval', ['2026-01-01T23:00:00Z'], over.stopAt, false],
    ['no approval', [], over.stopAt, false],
    ['no time of the stop', ['2026-01-03T00:00:00Z'], undefined, false],
    ['a time of the stop that cannot be read', ['2026-01-03T00:00:00Z'], 'soon', false],
    ['an approval without a time', [undefined], over.stopAt, false],
  ])('accepted: %s', (_n, planApprovedAt, stopAt, accepted) => {
    expect(decideRoad({ ...over, planApprovedAt, stopAt }).accepted).toBe(accepted);
  });
});

describe('roadFromEnv', () => {
  it.each([['short', 'short'], ['full', 'full'], ['over', 'normal'], ['SHORT', 'normal'], ['short ', 'normal'], ['', 'normal']])('%j gives %s', (v, road) => {
    expect(roadFromEnv({ ZFORGE_ROAD: v })).toBe(road);
  });
  it('unset is normal', () => {
    expect(roadFromEnv({})).toBe('normal');
  });
});

describe('the default lists, as measureChange applies them', () => {
  const kind = (path: string): string => {
    const size = measureChange(`:100644 100644 aaa bbb M\0${path}\x001\t1\t${path}\0`, small, 'c1')!;
    return size.never !== undefined ? 'never' : size.files === 0 ? 'not counted' : 'counted';
  };

  it.each([
    // Migrations of the common frameworks
    ['db/migrate/20260101_add.rb', 'never'], ['engines/x/db/migrate/1_a.rb', 'never'], ['db/schema.rb', 'never'],
    ['Data/Migrations/2026_Init.cs', 'never'], ['alembic/versions/ab12_add.py', 'never'], ['api/alembic/versions/ab12_add.py', 'never'],
    ['src/main/resources/db/migration/V1__init.sql', 'never'], ['src/main/java/db/migration/V2__Seed.java', 'never'],
    ['prisma/migrations/2026_init/migration.sql', 'never'], ['shop/migrations/0001_initial.py', 'never'], ['database/migrations/2026_create_users.php', 'never'],
    // Packages, lock files, images and builds
    ['compose.yaml', 'never'], ['deploy/compose.yml', 'never'], ['compose.override.yaml', 'never'], ['api.Dockerfile', 'never'], ['Containerfile', 'never'],
    ['dockerfile', 'never'], ['requirements/base.txt', 'never'], ['requirements/prod/web.in', 'never'], ['setup.py', 'never'], ['setup.cfg', 'never'],
    ['pdm.lock', 'never'], ['deno.lock', 'never'], ['go.work', 'never'], ['go.work.sum', 'never'], ['pnpm-workspace.yaml', 'never'],
    ['gradle/wrapper/gradle-wrapper.properties', 'never'], ['src/App/App.fsproj', 'never'], ['my.gemspec', 'never'], ['mix.exs', 'never'], ['mix.lock', 'never'],
    ['pubspec.yaml', 'never'], ['pubspec.lock', 'never'],
    // What steers the agents
    ['CLAUDE.md', 'never'], ['web/CLAUDE.md', 'never'], ['AGENTS.md', 'never'], ['pkg/AGENTS.md', 'never'],
    ['.claude/settings.json', 'never'], ['web/.claude/agents/a.md', 'never'], ['zforge.yaml', 'never'], ['sub/zforge.yaml', 'never'],
    // Tests and documentation
    ['test/a.ts', 'not counted'], ['app/Tests/FooTests.cs', 'not counted'], ['docs/a.txt', 'not counted'], ['README.md', 'not counted'],
    // Ordinary code
    ['db/migrations/1\n.rb', 'never'], ['.github/workflows/a\nb.yml', 'never'], ['a\nb/package.json', 'never'], ['test/a\r\u2028b.ts', 'not counted'],
    ['src/versions/x.py', 'counted'], ['src/migrate.ts', 'counted'], ['src/setup.ts', 'counted'], ['src/schema.rb', 'counted'],
    ['src/requirements/check.ts', 'counted'], ['src/compose.ts', 'counted'], ['composer.yml', 'counted'], ['src/claude.ts', 'counted'],
  ])('%s: %s', (path, expected) => {
    expect(kind(path)).toBe(expected);
  });
});
