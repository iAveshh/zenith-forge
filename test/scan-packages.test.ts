import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOsv, type OsvRun } from '../src/scan/osv.js';
import { PACKAGE_FILE_FAMILIES, scanPackages, type PackageFinding } from '../src/scan/packages.js';
import { PACKAGE_FILES } from '../src/config/schema.js';
import type { ToolResult } from '../src/scan/tool.js';
import { lookingOsv, newRepo, osvStandIn, type Repo } from './helpers/scan.js';

const posix = process.platform !== 'win32';
const real = process.env['ZFORGE_OSV'] ?? '';
const required = process.env['ZFORGE_OSV_REQUIRED'] === '1';
const DOWNLOAD = 'the list of known problems could not be downloaded';

let root: string;
let folder: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zforge-scan-packages-'));
  folder = mkdtempSync(join(root, 'files-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A shell line that writes the report `json`, in which `$folder` stands for itself. */
const report = (json: unknown): string => `cat > "$out" <<REPORT\n${JSON.stringify(json)}\nREPORT`;
const log = (...lines: string[]): string => lines.map((l) => `echo "${l}" >&2`).join('\n');
const scanned = (file: string, n = 1): string => `Scanned $folder/${file} file and found ${n} package${n === 1 ? '' : 's'}`;
const entry = (name: string, groups: unknown[] = [], vulnerabilities: unknown[] = []) => ({
  package: { name, version: '1.0.0', ecosystem: 'npm' },
  ...(groups.length > 0 ? { groups, vulnerabilities } : {}),
});
const result = (file: string, packages: unknown[]) => ({ source: { path: `$folder/${file}`, type: 'lockfile' }, packages });
const run = (body: string, timeoutMs?: number): Promise<OsvRun> =>
  runOsv({ program: osvStandIn(join(root, 'bin'), body), folder, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
async function good(body: string): Promise<Extract<OsvRun, { ok: true }>> {
  const r = await run(body);
  if (!r.ok) throw new Error(r.detail);
  return r;
}
type Events = Record<string, string>[];
const range = (events: Events, type = 'SEMVER') => ({ type, events });
const between = (introduced: string, fixed: string, type = 'SEMVER') => range([{ introduced }, { fixed }], type);
const vulnerability = (id: string, name: string, ranges: unknown[], over: object = {}, ecosystem = 'npm') => ({
  id,
  affected: [{ package: { name, ecosystem }, ranges }],
  ...over,
});

describe.skipIf(!posix)('runOsv', () => {
  it('ends with 0: the files that were read and no problem', async () => {
    const r = await good([log(scanned('a/package-lock.json', 2)), report({ results: [result('a/package-lock.json', [entry('x'), entry('y')])] }), 'exit 0'].join('\n'));
    expect(r).toEqual({ ok: true, read: ['a/package-lock.json'], broken: [], packages: 2, problems: [] });
  });

  it('ends with 1: the problems, with one name, a title, the severity and the repaired versions', async () => {
    const packages = [
      entry(
        'x',
        [
          { ids: ['PYSEC-1', 'GHSA-b', 'GHSA-a'], aliases: ['CVE-1', 'GHSA-a'], max_severity: '8.7' },
          { ids: ['PYSEC-9', 'OSV-2'], aliases: [], max_severity: '' },
        ],
        [
          vulnerability('PYSEC-1', 'x', [between('0', '2.0.0', 'ECOSYSTEM'), between('0', 'abc123', 'GIT')]),
          vulnerability('GHSA-a', 'x', [between('1.0.0', '1.0.1')], { summary: 'Bad thing' }),
          vulnerability('GHSA-b', 'other', [between('0', '9.9.9')]),
          vulnerability('PYSEC-9', 'x', [between('0', 'abc123', 'GIT')]),
        ],
      ),
    ];
    const r = await good([log(scanned('a.lock')), report({ results: [result('a.lock', packages)] }), 'exit 1'].join('\n'));
    const at = { ecosystem: 'npm', name: 'x', version: '1.0.0', file: 'a.lock' };
    expect(r.problems).toEqual([
      { ...at, problem: 'GHSA-a', names: ['PYSEC-1', 'GHSA-b', 'GHSA-a', 'CVE-1'], title: 'Bad thing', severity: 8.7, fixed: ['1.0.1', '2.0.0'] },
      { ...at, problem: 'OSV-2', names: ['PYSEC-9', 'OSV-2'], title: 'OSV-2', severity: null, fixed: [] },
    ]);
  });

  /** The repaired versions that are reported for `version` of package x. */
  async function fixedFor(version: string, ranges: unknown[], ecosystem = 'npm', name = 'x', affected = name): Promise<string[]> {
    const packages = [
      {
        package: { name, version, ecosystem },
        groups: [{ ids: ['A'], aliases: [], max_severity: '9' }],
        vulnerabilities: [vulnerability('A', affected, ranges, {}, ecosystem)],
      },
    ];
    const r = await good([log(scanned('a.lock')), report({ results: [result('a.lock', packages)] }), 'exit 1'].join('\n'));
    return r.problems[0]!.fixed;
  }

  it('takes the repaired version of the range that holds the installed one only', async () => {
    const ws = [between('5.0.0', '5.2.10'), between('6.0.0', '6.2.9'), between('7.0.0', '7.5.16'), between('8.0.0', '8.23.4')];
    expect(await fixedFor('8.21.0', ws)).toEqual(['8.23.4']);
    expect(await fixedFor('6.1.0', [range(ws.flatMap((r) => r.events))])).toEqual(['6.2.9']);
    expect(await fixedFor('5.0.0-rc.1', [between('0', '5.0.0'), between('6.0.0', '6.1.0')])).toEqual(['5.0.0']);
    expect(await fixedFor('1.0', [range([{ introduced: '0' }, { last_affected: '1.5' }]), between('2', '3')])).toEqual([]);
  });

  it('never takes a commit of git for a version', async () => {
    const flask = [between('0', '70f906c51ce49c485f1d355703e9cc3386b1cc2b', 'GIT'), between('0', '2.2.5', 'ECOSYSTEM'), between('2.3.0', '2.3.2', 'ECOSYSTEM')];
    expect(await fixedFor('0.12', flask, 'PyPI')).toEqual(['2.2.5']);
    expect(await fixedFor('0.12', [between('0', 'abc', 'GIT')], 'PyPI')).toEqual([]);
  });

  it('where the range cannot be told, leaves out the versions that are lower, lowest first, at most 5', async () => {
    const ranges = ['10.0.0', '3.0.0', '9.0.0', '1.0.0', '7.0.0', '8.0.0', '11.0.0', '4.0.0'].map((f) => between('100', f));
    expect(await fixedFor('3.0.0', ranges)).toEqual(['4.0.0', '7.0.0', '8.0.0', '9.0.0', '10.0.0']);
    expect(await fixedFor('31.1-jre', [between('31.1-android', '31.1-z'), between('0', '30.0')], 'Maven')).toEqual(['31.1-z']);
  });

  it('knows a package of PyPI under each spelling', async () => {
    expect(await fixedFor('1.0', [between('0', '2.0', 'ECOSYSTEM')], 'PyPI', 'Zope.Interface', 'zope-interface')).toEqual(['2.0']);
  });

  it.each(['x', '11', '-1', ' ', '1e1'])('a severity of %j counts as none', async (severity) => {
    const packages = [entry('x', [{ ids: ['A'], aliases: [], max_severity: severity }], [])];
    const r = await good([log(scanned('a.lock')), report({ results: [result('a.lock', packages)] }), 'exit 1'].join('\n'));
    expect(r.problems[0]?.severity).toBeNull();
  });

  it('ends with 127: no result, even with a report that looks clean', async () => {
    expect(await run([log(scanned('a.lock')), report({ results: [] }), 'exit 127'].join('\n'))).toEqual({ ok: false, detail: DOWNLOAD });
  });

  it('a list that did not load is no result, also when the other lists found something', async () => {
    const packages = [entry('x', [{ ids: ['A'], aliases: [], max_severity: '9' }], [])];
    const failed = log(scanned('a.lock'), 'could not load db for RubyGems ecosystem: x', 'Error running vulnmatch/osvlocal enricher: could not load db for RubyGems ecosystem: x');
    expect(await run([failed, report({ results: [result('a.lock', packages)] }), 'exit 1'].join('\n'))).toEqual({ ok: false, detail: DOWNLOAD });
  });

  it('ends with 128: files without packages were read, and without any line nothing was', async () => {
    expect(await good([log(scanned('a.lock', 0)), 'exit 128'].join('\n'))).toEqual({ ok: true, read: ['a.lock'], broken: [], packages: 0, problems: [] });
    expect(await good([log('No package sources found, --help for usage information.'), 'exit 128'].join('\n'))).toEqual({ ok: true, read: [], broken: [], packages: 0, problems: [] });
  });

  it('any other end is no result', async () => {
    expect(await run('exit 2')).toEqual({ ok: false, detail: 'the program ended with 2' });
    expect(await run('kill -9 $$')).toEqual({ ok: false, detail: 'the program did not finish in time' });
    expect(await run('exec sleep 5', 100)).toEqual({ ok: false, detail: 'the program did not finish in time' });
  });

  it('a broken file beside a good one, in each way the program says it', async () => {
    const lines = [
      log(scanned('good.lock'), scanned('partly.lock')),
      'p="${folder#/}"',
      log(
        'Error running javascript/pnpmlock extractor: $p/one/pnpm-lock.yaml: could not extract: yaml: line 1: did not find expected node content',
        'Error running java/pomxml extractor: $p/pom.xml: could not extract pom from $p/pom.xml: XML syntax error',
        'Error running javascript/packagelockjson extractor: ',
        '\t$p/two/package-lock.json: could not extract: invalid character',
        '\t$p/partly.lock: could not extract: unexpected end of JSON input',
      ),
    ];
    const r = await good([...lines, report({ results: [result('good.lock', [entry('x')])] }), 'exit 0'].join('\n'));
    expect(r.read).toEqual(['good.lock']);
    expect(r.broken).toEqual(['one/pnpm-lock.yaml', 'pom.xml', 'two/package-lock.json', 'partly.lock']);
  });

  it('leaves out what is outside the folder', async () => {
    const lines = log(
      scanned('a.lock'),
      'Scanned /etc/other.lock file and found 3 packages',
      'Error running x extractor: etc/broken.lock: could not extract: no',
    );
    const outside = { source: { path: '/etc/other.lock' }, packages: [entry('y', [{ ids: ['A'], aliases: [], max_severity: '9' }], [])] };
    const r = await good([lines, report({ results: [result('a.lock', [entry('x')]), outside] }), 'exit 1'].join('\n'));
    expect(r).toEqual({ ok: true, read: ['a.lock'], broken: [], packages: 1, problems: [] });
  });

  it.each<[string, string]>([
    ['no report', 'true'],
    ['text that is no JSON', 'echo "{" > "$out"'],
    ['no list of results', report({})],
    ['a package without a name', report({ results: [result('a.lock', [{ package: { version: '1', ecosystem: 'npm' } }])] })],
    ['a group without ids', report({ results: [result('a.lock', [entry('x', [{ aliases: [] }], [])])] })],
    ['problems without groups', report({ results: [result('a.lock', [{ ...entry('x'), vulnerabilities: [{ id: 'A' }] }])] })],
  ])('%s is no complete report', async (_what, write) => {
    expect(await run([log(scanned('a.lock')), write, 'exit 0'].join('\n'))).toEqual({ ok: false, detail: 'the program gave no complete report' });
  });

  it('a clean report without a line for any file is no complete report', async () => {
    expect(await run([report({ results: [] }), 'exit 0'].join('\n'))).toEqual({ ok: false, detail: 'the program gave no complete report' });
  });

  it('reads a long log to its end', async () => {
    const noise = 'head -c 3000000 /dev/zero | tr "\\000" x >&2; echo >&2';
    const r = await good([log(scanned('a.lock', 0)), noise, log(scanned('b.lock', 0)), 'exit 128'].join('\n'));
    expect(r.read).toEqual(['a.lock', 'b.lock']);
    expect(await run([noise, log('could not load db for npm ecosystem: x'), 'exit 1'].join('\n'))).toEqual({ ok: false, detail: DOWNLOAD });
  });

  it('is started once more after a run that gave no result, and only once', async () => {
    const count = join(root, 'count');
    const body = [`echo run >> '${count}'`, `[ $(wc -l < '${count}') = 1 ] && exit 127`, log(scanned('a.lock', 0)), 'exit 128'].join('\n');
    expect((await run(body)).ok).toBe(true);
    expect(readFileSync(count, 'utf8')).toBe('run\nrun\n');
    rmSync(count);
    expect((await run(`echo run >> '${count}'\nexit 127`)).ok).toBe(false);
    expect(readFileSync(count, 'utf8')).toBe('run\nrun\n');
  });

  it('has one time for both tries, and does not start again after a run that was stopped for time', async () => {
    const count = join(root, 'count');
    const ran = (): number => readFileSync(count, 'utf8').split('\n').length - 1;
    const slow = osvStandIn(join(root, 'bin'), `echo run >> '${count}'\nexec sleep 20`);
    const late = { ok: false, detail: 'the program did not finish in time' };
    expect(await runOsv({ program: slow, folder, timeoutMs: 200 })).toEqual(late);
    expect(ran()).toBe(1);
    rmSync(count);
    // The first try leaves less than its own limit for the second one.
    const failing = osvStandIn(join(root, 'bin'), `echo run >> '${count}'\n[ $(wc -l < '${count}') = 1 ] && { sleep 1; exit 127; }\nexec sleep 20`);
    const started = Date.now();
    expect(await runOsv({ program: failing, folder, totalMs: 2000 })).toEqual(late);
    expect(ran()).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('asks for the lists in a private folder, which is gone after the run, and gives the program no secret', async () => {
    const seen = join(root, 'seen');
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) vi.stubEnv(k, 'not-for-the-program');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid:1');
    vi.stubEnv('SSL_CERT_FILE', '/ca.crt');
    await good([`env > '${seen}'; echo "$@" > '${seen}.args'`, 'exit 128'].join('\n'));
    const env = readFileSync(seen, 'utf8');
    expect(env).not.toContain('not-for-the-program');
    expect(env).toContain('HTTPS_PROXY=http://proxy.invalid:1\n');
    expect(env).toContain('SSL_CERT_FILE=/ca.crt\n');
    const db = /^OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=(.*)$/m.exec(env)![1]!;
    expect(env).toContain(`HOME=${dirname(db)}\n`);
    expect(existsSync(dirname(db))).toBe(false);
    expect(readFileSync(`${seen}.args`, 'utf8')).toMatch(
      /^scan source -r --no-ignore --no-resolve --all-packages --config \S+ --offline-vulnerabilities --download-offline-databases --format json --output-file \S+ \S+\n$/,
    );
  });

  it('does not start a program that is not the pinned one', async () => {
    const program = join(root, 'changed');
    writeFileSync(program, '#!/bin/sh\nexit 128\n', { mode: 0o755 });
    expect(await runOsv({ program, folder })).toEqual({ ok: false, detail: 'the scan program was changed' });
  });
});

describe.skipIf(!posix)('scanPackages', () => {
  let repo: Repo;
  let base: string;
  let calls: number;
  let program: () => Promise<ToolResult>;

  /** One package: `[name, version, ...problems]`, a problem `[id, severity, repaired version]`. */
  type Pkg = [string, string, ...[string, string, string?][]];
  const lock = (file: string, ...packages: Pkg[]): void => repo.write(file, JSON.stringify(packages));
  const vulnerable = (name: string, id = `GHSA-${name}`, severity = '9.8', version = '1.0.0'): Pkg => [name, version, [id, severity, '2.0.0']];

  beforeEach(() => {
    repo = newRepo(join(root, 'repo'));
    repo.write('README.md', 'start\n');
    base = repo.commit('base');
    repo.git('checkout', '-q', '-b', 'change');
    calls = 0;
    const path = lookingOsv(join(root, 'bin'));
    program = async () => (calls++, { ok: true, path });
  });

  /** A commit on main with these files, and the change branch again on top of it. */
  function onMain(files: () => void): void {
    repo.git('checkout', '-q', 'main');
    files();
    base = repo.commit('on main');
    repo.git('checkout', '-q', 'change');
    repo.git('reset', '-q', '--hard', 'main');
  }
  const scan = (over: Partial<Parameters<typeof scanPackages>[0]> = {}) =>
    scanPackages({ program, gitDir: join(repo.dir, '.git'), base, tip: repo.commit('change'), ...over });
  async function done(over: Partial<Parameters<typeof scanPackages>[0]> = {}) {
    const r = await scan(over);
    if (!r.ok || r.state === 'unchanged' || r.state === 'same') throw new Error(JSON.stringify(r));
    return r;
  }
  const short = (f: PackageFinding[]) => f.map((x) => [x.kind, x.level, x.name, x.file]);

  it('a change without a package file change is unchanged, and nothing is downloaded', async () => {
    onMain(() => lock('Gemfile.lock', vulnerable('a')));
    repo.write('src/a.ts', 'x\n');
    repo.write('Dockerfile', 'FROM x\n');
    repo.write('compose.yaml', 'x\n');
    expect(await scan()).toEqual({ ok: true, state: 'unchanged', of: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(calls).toBe(0);
  });

  it('says same for the package files that an earlier result is of', async () => {
    lock('Gemfile.lock', vulnerable('a'));
    const first = await done();
    repo.write('src/a.ts', 'x\n');
    expect(await scan({ known: first.of })).toEqual({ ok: true, state: 'same' });
    expect(calls).toBe(1);
    lock('Gemfile.lock', vulnerable('b'));
    expect((await done({ known: first.of })).of).not.toBe(first.of);
  });

  it('lists a new problem, with its level by severity', async () => {
    lock('Gemfile.lock', vulnerable('a', 'GHSA-a', '7.0'), vulnerable('b', 'GHSA-b', '6.9'), vulnerable('c', 'GHSA-c', ''));
    const r = await done();
    expect(r).toMatchObject({ state: 'checked', files: 1, existing: 0 });
    expect(r.findings.map((f) => [f.name, f.level, f.severity])).toEqual([['a', 'stop', 7], ['b', 'warn', 6.9], ['c', 'stop', null]]);
    const id = createHash('sha256').update(JSON.stringify(['problem', 'RubyGems', 'a', '1.0.0', 'GHSA-a'])).digest('hex').slice(0, 6);
    expect(r.findings[0]).toEqual({
      id: `pkg-${id}`, kind: 'problem', level: 'stop', ecosystem: 'RubyGems', name: 'a', version: '1.0.0', file: 'Gemfile.lock',
      problem: 'GHSA-a', title: 'Summary of GHSA-a', severity: 7, fixed: ['2.0.0'],
    });
  });

  it('a problem the commit left from has is counted and does not stop, also with another version', async () => {
    onMain(() => lock('Gemfile.lock', vulnerable('a'), vulnerable('b'), ['c', '1']));
    lock('Gemfile.lock', vulnerable('a', 'GHSA-a', '9.8', '1.0.1'), vulnerable('b'), ['d', '1']);
    expect(await done()).toMatchObject({ state: 'checked', existing: 2, findings: [] });
  });

  it('a problem is not new when it has a name in common, and is new for another package', async () => {
    onMain(() => lock('Gemfile.lock', vulnerable('a', 'X-1')));
    // The stand-in gives each problem the second name CVE-of-<id>.
    lock('Gemfile.lock', vulnerable('a', 'CVE-of-X-1'), vulnerable('b', 'X-1'));
    expect(short((await done()).findings)).toEqual([['problem', 'stop', 'b', 'Gemfile.lock']]);
  });

  it('the same finding in several files is listed once, with the first file', async () => {
    lock('b/Gemfile.lock', vulnerable('a'));
    lock('a/Gemfile.lock', vulnerable('a'));
    const r = await done();
    expect(r.files).toBe(2);
    expect(short(r.findings)).toEqual([['problem', 'stop', 'a', 'a/Gemfile.lock']]);
  });

  it('compares with the merge base: a merge of the default branch brings nothing new', async () => {
    lock('app/Gemfile.lock', ['ok', '1']);
    repo.commit('own');
    repo.git('checkout', '-q', 'main');
    lock('Gemfile.lock', vulnerable('a'));
    base = repo.commit('main gets a vulnerable package');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--no-edit', 'main');
    expect(await done()).toMatchObject({ existing: 1, findings: [] });
  });

  it('what the default branch gained after the change left it is not "before"', async () => {
    lock('app/Gemfile.lock', vulnerable('a'));
    const tip = repo.commit('own');
    repo.git('checkout', '-q', 'main');
    lock('Gemfile.lock', vulnerable('a'));
    base = repo.commit('main moves on');
    expect(short((await done({ tip })).findings)).toEqual([['problem', 'stop', 'a', 'app/Gemfile.lock']]);
  });

  it('is not ok without a merge base or for a commit that is not a full id', async () => {
    repo.git('checkout', '-q', '--orphan', 'other');
    const tip = repo.commit('alone');
    expect(await scan({ tip })).toEqual({ ok: false, of: '', detail: 'the change has no commit in common with the default branch' });
    expect(await scan({ tip: 'main' })).toEqual({ ok: false, of: '', detail: 'a commit was not given as a full id' });
  });

  it('looks at plain files only', async () => {
    repo.write('data', JSON.stringify([vulnerable('a')]));
    symlinkSync('data', join(repo.dir, 'Gemfile.lock'));
    repo.git('update-index', '--add', '--cacheinfo', `160000,${base},sub/Gemfile.lock`);
    expect(await scan()).toMatchObject({ state: 'unchanged' });
  });

  it('is not ok for a package file of more than 10 MB', async () => {
    repo.write('Gemfile.lock', Buffer.alloc((10 << 20) + 1, 32));
    expect(await scan()).toEqual({ ok: false, of: '', detail: 'a package file is larger than 10 MB' });
    expect(calls).toBe(0);
  });

  it('is not ok for more than 2,000 package files', async () => {
    for (let i = 0; i <= 2000; i++) repo.write(`p/${i}/package.json`, '{}');
    expect(await scan()).toEqual({ ok: false, of: '', detail: 'there are more than 2000 package files' });
  });

  it('does not write a path with a control character, which is then not read', async () => {
    lock('a\nb/Gemfile.lock', vulnerable('a'));
    expect(await done()).toMatchObject({ state: 'no-lock-file', files: 0, findings: [] });
  });

  const levels = (f: PackageFinding[]) => f.map((x) => [x.kind, x.level, x.file]);

  it('a lock file that is broken by the change stops, also while another part of the project reads well', async () => {
    onMain(() => lock('Gemfile.lock', ['a', '1']));
    lock('sub/Gemfile.lock', ['b', '1']);
    repo.write('Gemfile.lock', 'BROKEN');
    const r = await done();
    expect(r.files).toBe(1);
    expect(r.findings).toEqual([
      {
        id: expect.stringMatching(/^pkg-[0-9a-f]{6}$/), kind: 'unreadable', level: 'stop', ecosystem: '', name: '', version: '', file: 'Gemfile.lock',
        problem: '', title: 'the file could not be read', severity: null, fixed: [],
      },
    ]);
  });

  it('a lock file that is gone while its folder keeps a package file of its language stops', async () => {
    onMain(() => lock('app/Gemfile.lock', ['a', '1']));
    repo.remove('app/Gemfile.lock');
    repo.write('app/Gemfile', 'BROKEN');
    expect(levels((await done()).findings)).toContainEqual(['unreadable', 'stop', 'app/Gemfile.lock']);
  });

  it('a removed part of the project, or a file whose folder keeps only another language, is no finding', async () => {
    onMain(() => {
      lock('old/Gemfile.lock', ['a', '1']);
      lock('app/Gemfile.lock', ['a', '1']);
      repo.write('old/Gemfile', '[]');
    });
    repo.remove('old/Gemfile.lock');
    repo.remove('old/Gemfile');
    repo.remove('app/Gemfile.lock');
    repo.write('app/package.json', '{}');
    expect(await done()).toMatchObject({ findings: [] });
  });

  it('another lock file of the folder that reads well makes a gone file no finding', async () => {
    onMain(() => lock('b/Gemfile.lock', ['a', '1']));
    repo.remove('b/Gemfile.lock');
    lock('b/gems.locked', ['a', '1']);
    expect(await done()).toMatchObject({ findings: [] });
  });

  it('a file that was read and is broken now stops, also beside and below a file that reads well', async () => {
    onMain(() => {
      lock('Gemfile.lock', ['a', '1']);
      lock('sub/Gemfile.lock', ['a', '1']);
    });
    repo.write('Gemfile.lock', 'BROKEN');
    lock('gems.locked', ['a', '1']);
    repo.write('sub/Gemfile.lock', 'BROKEN');
    expect(levels((await done()).findings)).toEqual([
      ['unreadable', 'stop', 'Gemfile.lock'],
      ['unreadable', 'stop', 'sub/Gemfile.lock'],
    ]);
  });

  it('only warns when a file above was read, as for a workspace that moved to one lock file', async () => {
    onMain(() => {
      lock('Gemfile.lock', ['a', '1']);
      lock('packages/x/Gemfile.lock', ['a', '1']);
      repo.write('packages/x/Gemfile', 'BROKEN');
    });
    repo.remove('packages/x/Gemfile.lock');
    expect(levels((await done()).findings)).toEqual([
      ['unreadable', 'warn', 'packages/x/Gemfile'],
      ['unreadable', 'warn', 'packages/x/Gemfile.lock'],
    ]);
  });

  it('a file that is broken on both sides, or broken and new, is a warning', async () => {
    onMain(() => {
      lock('Gemfile.lock', ['a', '1']);
      repo.write('old/Gemfile.lock', 'BROKEN');
    });
    lock('Gemfile.lock', ['a', '2']);
    repo.write('new/Gemfile.lock', 'BROKEN');
    const r = await done();
    expect(r).toMatchObject({ state: 'checked', files: 1 });
    expect(levels(r.findings)).toEqual([
      ['unreadable', 'warn', 'new/Gemfile.lock'],
      ['unreadable', 'warn', 'old/Gemfile.lock'],
    ]);
  });

  it('with no file read on either side there is no lock file', async () => {
    repo.write('package.json', '{}');
    repo.write('Gemfile.lock', 'BROKEN');
    const r = await done();
    expect(r).toMatchObject({ state: 'no-lock-file', files: 0, existing: 0 });
    expect(levels(r.findings)).toEqual([['unreadable', 'warn', 'Gemfile.lock']]);
  });

  it('the problems of a first lock file only warn, as they may be old', async () => {
    onMain(() => repo.write('package.json', '{}'));
    lock('package-lock.json', vulnerable('a'));
    lock('web/yarn.lock', vulnerable('b'));
    lock('Gemfile.lock', vulnerable('c'));
    const r = await done();
    expect(r.findings.map((f) => [f.name, f.level, f.first])).toEqual([['c', 'stop', undefined], ['a', 'warn', true], ['b', 'warn', true]]);
  });

  it('a lock file beside one that was read, or a new part of the project, is no first one', async () => {
    onMain(() => {
      repo.write('package.json', '{}');
      lock('pnpm-lock.yaml', ['x', '1']);
    });
    lock('package-lock.json', vulnerable('a'));
    lock('tool/Gemfile.lock', vulnerable('b'));
    expect((await done()).findings.map((f) => [f.name, f.level, f.first])).toEqual([['a', 'stop', undefined], ['b', 'stop', undefined]]);
  });

  it('a problem that one of its files does not excuse stops, and that file stands for it', async () => {
    onMain(() => repo.write('a/package.json', '{}'));
    lock('a/package-lock.json', vulnerable('x'));
    lock('b/package-lock.json', vulnerable('x'));
    expect((await done()).findings.map((f) => [f.file, f.level])).toEqual([['b/package-lock.json', 'stop']]);
  });

  it('a change that removes all package files is checked', async () => {
    onMain(() => repo.write('package.json', '{}'));
    repo.remove('package.json');
    expect(await done()).toMatchObject({ state: 'checked', files: 0, existing: 0, findings: [] });
  });

  it.each(['gems.locked', 'pylock.toml', 'pylock.dev.toml', 'buildscript-gradle.lockfile', 'x/gradle/verification-metadata.xml'])('looks at %s', async (name) => {
    lock(name, vulnerable('a'));
    expect((await done()).findings.map((f) => f.file)).toEqual([name]);
  });

  it('has a language family for every kind of package file', () => {
    const patterns = Object.values(PACKAGE_FILE_FAMILIES).flat();
    expect(PACKAGE_FILES.filter((p) => !patterns.includes(p))).toEqual([]);
  });

  /** A run that notes which files it was given. */
  async function given(): Promise<string[]> {
    const seen = join(root, 'given');
    const path = osvStandIn(join(root, 'listing'), `cd "$folder" && find . -type f | sort > '${seen}'\necho "Scanned $folder/change/requirements.txt file and found 0 packages" >&2\nexit 128`);
    const r = await scan({ program: async () => ({ ok: true, path }) });
    if (!r.ok) throw new Error(r.detail);
    return readFileSync(seen, 'utf8').split('\n').filter((l) => l.startsWith('./change/')).map((l) => l.slice('./change/'.length));
  }

  it('gives the program the files that a requirements file names, in every spelling, and theirs', async () => {
    repo.write(
      'requirements.txt',
      [
        '-ra/1.in', '--requirement=a/2.in', '--requirement a/3.in', '-c a/4.in', '--constraint=a/5.in', '  -r "a/6.in"  # note', '-r\t\\', 'a/7.in', '# x \\', "-r 'a/8.in'", '\u00a0-r a/9.in --hash=1', '-r a/10.in -c a/11.in',
        'flask==1.0',
      ].join('\r\n'),
    );
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) repo.write(`a/${n}.in`, n === 1 ? '-r ../b/deep.list\n' : '');
    repo.write('b/deep.list', '');
    repo.write('b/other.list', '');
    expect(await given()).toEqual(['a/1.in', 'a/10.in', 'a/11.in', 'a/2.in', 'a/3.in', 'a/4.in', 'a/5.in', 'a/6.in', 'a/7.in', 'a/8.in', 'a/9.in', 'b/deep.list', 'requirements.txt']);
  });

  it.each([
    '-r ../out.txt', '-r/etc/passwd', '-r ..\\out.txt', '--requirement=a/../../out.txt', '-c "../out.txt"', '# note \\\n-r ../out.txt', '-\\\nr ../out.txt', '-r https://example.com/r.txt',
    '-r ${HOME}/r.txt', '-r missing.txt', '-r link.txt', '-r x.txt -c/../../out',
  ])('a requirements file with %j is broken and is not given to the program', async (line) => {
    symlinkSync('/etc/hostname', join(repo.dir, 'link.txt'));
    repo.write('x.txt', '');
    repo.write('requirements.txt', `${line}\n`);
    repo.write('ok/requirements.txt', 'a==1\n');
    expect(await given()).not.toContain('requirements.txt');
  });

  it('a change to a named file is looked at, and its count and limits are those of a package file', async () => {
    onMain(() => {
      repo.write('requirements.txt', '-r base.list\n');
      repo.write('base.list', '[]');
    });
    repo.write('base.list', '[] ');
    expect(await scan()).toMatchObject({ state: 'checked' });
    repo.write('base.list', Buffer.alloc((10 << 20) + 1, 32));
    expect(await scan()).toMatchObject({ ok: false, detail: 'a package file is larger than 10 MB' });
  });

  it('a named file that is broken by the change stops, as the file that names it was read', async () => {
    onMain(() => {
      repo.write('tools/requirements.txt', '-r ../shared/base.list\n');
      repo.write('shared/base.list', '[]');
    });
    // The stand-in does not read *.list files: the real program reads this one through the file that names it.
    repo.write('shared/base.list', '-r ../../outside\n');
    expect(levels((await done()).findings)).toEqual([['unreadable', 'stop', 'shared/base.list']]);
  });

  it('says nothing about a file that only -c names and the program does not read', async () => {
    repo.write('requirements.txt', '-c pins.list\n');
    repo.write('pins.list', '-r ../outside\n');
    expect(await done()).toMatchObject({ state: 'checked', findings: [] });
  });

  it('says why there is no result, and leaves no folder behind', async () => {
    lock('Gemfile.lock', ['a', '1']);
    const r = await scan({ program: async () => ({ ok: false, why: 'download', detail: 'github.com: status 503' }) });
    expect(r).toEqual({ ok: false, of: expect.stringMatching(/^[0-9a-f]{64}$/), detail: 'the scan program was not installed (download): github.com: status 503' });
    const seen = join(root, 'seen');
    const failing = osvStandIn(join(root, 'failing'), `echo "$folder" > '${seen}'\nexit 127`);
    expect(await scan({ program: async () => ({ ok: true, path: failing }) })).toMatchObject({ ok: false, detail: DOWNLOAD });
    expect(existsSync(readFileSync(seen, 'utf8').trim())).toBe(false);
  });
});

describe.skipIf(real === '' && !required)('scanPackages with the real program (ZFORGE_OSV)', () => {
  if (real === '' && !required) console.log('skipped: ZFORGE_OSV names no program');

  it('an old package is new on one side, known on both, and a broken lock file stops', { timeout: 120_000 }, async () => {
    if (real === '') throw new Error('ZFORGE_OSV_REQUIRED=1 but ZFORGE_OSV names no program');
    const repo = newRepo(join(root, 'repo'));
    const gemfile = (version: string): string => `GEM\n  remote: https://rubygems.org/\n  specs:\n    rack (${version})\n\nPLATFORMS\n  ruby\n\nDEPENDENCIES\n  rack\n`;
    const scan = async (base: string, tip: string) => {
      const r = await scanPackages({ program: async () => ({ ok: true, path: real }), gitDir: join(repo.dir, '.git'), base, tip });
      if (!r.ok || r.state === 'unchanged' || r.state === 'same') throw new Error(JSON.stringify(r));
      return r;
    };
    repo.write('README.md', 'start\n');
    const empty = repo.commit('base');
    repo.write('Gemfile.lock', gemfile('2.0.1'));
    repo.write('composer.lock', '{"packages": [], "packages-dev": []}\n');
    const old = repo.commit('an old rack');
    const added = await scan(empty, old);
    expect(added).toMatchObject({ state: 'checked', files: 2, existing: 0 });
    expect(added.findings.length).toBeGreaterThan(0);
    expect(added.findings[0]).toMatchObject({ kind: 'problem', ecosystem: 'RubyGems', name: 'rack', version: '2.0.1', file: 'Gemfile.lock' });
    expect(added.findings.some((f) => f.level === 'stop' && f.fixed.length > 0)).toBe(true);

    repo.write('Gemfile.lock', gemfile('2.0.2'));
    const both = await scan(old, repo.commit('another old rack'));
    expect(both).toMatchObject({ existing: 1 });
    expect(both.findings.filter((f) => added.findings.some((a) => a.problem === f.problem))).toEqual([]);

    repo.write('composer.lock', '{ broken\n');
    const broken = await scan(old, repo.commit('broken'));
    expect(broken.findings.filter((f) => f.kind === 'unreadable').map((f) => f.file)).toEqual(['composer.lock']);
  });
});
