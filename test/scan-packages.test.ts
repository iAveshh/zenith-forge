import picomatch from 'picomatch';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOsv, type OsvRun } from '../src/scan/osv.js';
import { readRequirements } from '../src/scan/requirements.js';
import { PACKAGE_FILE_FAMILIES, scanPackages, type PackageFinding } from '../src/scan/packages.js';
import { mergePackages } from '../src/scan/record.js';
import { centralVersions, pomVersions, projectVersions } from '../src/scan/manifests.js';
import { noManifests, readManifest, unversionedOf } from '../src/scan/versions.js';
import { PACKAGE_FILES } from '../src/config/schema.js';
import { OSV_VERSION, type ToolResult } from '../src/scan/tool.js';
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
    expect(r).toEqual({ ok: true, read: ['a/package-lock.json'], empty: [], broken: [], problems: [], packages: ['x', 'y'].map((name) => ({ file: 'a/package-lock.json', name, version: '1.0.0', ecosystem: 'npm' })) });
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

  it('ends with 127: no result, even with a report that looks clean, and no word of a download', async () => {
    expect(await run([log(scanned('a.lock')), report({ results: [] }), 'exit 127'].join('\n'))).toEqual({ ok: false, detail: 'the program ended with 127' });
  });

  it('ends with 127 after a list that did not load: the download is the reason', async () => {
    expect(await run([log('could not load db for npm ecosystem: x'), 'exit 127'].join('\n'))).toEqual({ ok: false, detail: DOWNLOAD });
  });

  it('turns call analysis off and gives the program a PATH with nothing on it', async () => {
    const seen = join(root, 'seen');
    await run(`printf '%s\\n' "$given_path" "$PWD" "$@" > '${seen}'\nexit 128`);
    const [path, cwd, ...args] = readFileSync(seen, 'utf8').split('\n');
    expect(path).toBe(cwd);
    expect(args).toEqual(expect.arrayContaining(['--no-call-analysis=go', '--no-call-analysis=rust']));
  });

  it('a list that did not load is no result, also when the other lists found something', async () => {
    const packages = [entry('x', [{ ids: ['A'], aliases: [], max_severity: '9' }], [])];
    const failed = log(scanned('a.lock'), 'could not load db for RubyGems ecosystem: x', 'Error running vulnmatch/osvlocal enricher: could not load db for RubyGems ecosystem: x');
    expect(await run([failed, report({ results: [result('a.lock', packages)] }), 'exit 1'].join('\n'))).toEqual({ ok: false, detail: DOWNLOAD });
  });

  it('ends with 128: files without packages were read, and without any line nothing was', async () => {
    expect(await good([log(scanned('a.lock', 0)), 'exit 128'].join('\n'))).toEqual({ ok: true, read: ['a.lock'], empty: ['a.lock'], broken: [], problems: [], packages: [] });
    expect(await good([log('No package sources found, --help for usage information.'), 'exit 128'].join('\n'))).toEqual({ ok: true, read: [], empty: [], broken: [], problems: [], packages: [] });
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
    expect(r).toEqual({ ok: true, read: ['a.lock'], empty: [], broken: [], problems: [], packages: [{ file: 'a.lock', name: 'x', version: '1.0.0', ecosystem: 'npm' }] });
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
    for (const k of ['https_proxy', 'http_proxy', 'no_proxy']) vi.stubEnv(k, `http://${k}.invalid:1`);
    await good([`env > '${seen}'; echo "$@" > '${seen}.args'`, 'exit 128'].join('\n'));
    const env = readFileSync(seen, 'utf8');
    expect(env).not.toContain('not-for-the-program');
    expect(env).toContain('HTTPS_PROXY=http://proxy.invalid:1\n');
    expect(env).toContain('SSL_CERT_FILE=/ca.crt\n');
    for (const k of ['https_proxy', 'http_proxy', 'no_proxy']) expect(env).toContain(`${k}=http://${k}.invalid:1\n`);
    const db = /^OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=(.*)$/m.exec(env)![1]!;
    expect(env).toContain(`HOME=${dirname(db)}\n`);
    expect(existsSync(dirname(db))).toBe(false);
    expect(readFileSync(`${seen}.args`, 'utf8')).toMatch(
      /^scan source -r --no-ignore --no-resolve --all-packages --no-call-analysis=go --no-call-analysis=rust --config \S+ --offline-vulnerabilities --download-offline-databases --format json --output-file \S+ \S+\n$/,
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

  /** A lock file of the stand-in with one package, made larger than `size`. */
  const large = (file: string, size: number): void => repo.write(file, `${JSON.stringify([['a', '1']])}${' '.repeat(size)}`);
  const over = (50 << 20) + 1;

  it('scans a large lock file, up to 50 MB', async () => {
    large('Gemfile.lock', 11 << 20);
    expect(await done()).toMatchObject({ state: 'checked', files: 1, findings: [] });
  });

  it('a change that touches no package file is unchanged or the same, whatever the sizes are', { timeout: 60_000 }, async () => {
    onMain(() => {
      large('Gemfile.lock', over);
      for (let i = 0; i <= 5000; i++) repo.write(`p/${i}/package.json`, '{}');
    });
    repo.write('src/a.ts', 'x\n');
    const r = await scan();
    expect(r).toMatchObject({ ok: true, state: 'unchanged' });
    expect(await scan({ known: (r as { of: string }).of })).toEqual({ ok: true, state: 'same' });
    expect(calls).toBe(0);
  });

  it('scans a file of more than 50 MB that the change did not touch', { timeout: 60_000 }, async () => {
    onMain(() => large('Gemfile.lock', over));
    lock('sub/Gemfile.lock', ['b', '1']);
    expect(await done()).toMatchObject({ state: 'checked', files: 2, findings: [] });
  });

  it('is not ok for a changed package file of more than 50 MB', async () => {
    large('Gemfile.lock', over);
    expect(await scan()).toEqual({ ok: false, of: expect.stringMatching(/^[0-9a-f]{64}$/), detail: 'a package file is larger than 50 MB' });
    expect(calls).toBe(0);
  });

  it('is not ok for a change of the package files of a side with more than 5,000', { timeout: 60_000 }, async () => {
    for (let i = 0; i <= 5000; i++) repo.write(`p/${i}/package.json`, '{}');
    expect(await scan()).toMatchObject({ ok: false, detail: 'there are more than 5000 package files' });
    expect(calls).toBe(0);
  });

  it.each(['a\nb/Gemfile.lock', 'a\ufffdb/Gemfile.lock'])('does not write the path %j, which is then unreadable', async (path) => {
    lock(path, vulnerable('a'));
    const r = await done();
    expect(r).toMatchObject({ state: 'no-lock-file', files: 0 });
    expect(r.findings.map((f) => [f.kind, f.level, f.file])).toEqual([['unreadable', 'warn', path]]);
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

  it('a gone file is not excused by a file without packages', async () => {
    onMain(() => lock('Gemfile.lock', ['a', '1']));
    repo.remove('Gemfile.lock');
    lock('gems.locked');
    expect(levels((await done()).findings)).toEqual([['unreadable', 'stop', 'Gemfile.lock']]);
  });

  it('a file the program should read and says nothing about is unreadable; a manifest is not', async () => {
    onMain(() => lock('Gemfile.lock', ['a', '1']));
    lock('Gemfile.lock', ['a', '2']);
    for (const f of ['yarn.lock', 'x/pom.xml', 'requirements.txt', 'package.json', 'pyproject.toml', 'setup.py', 'go.sum', 'deno.lock']) repo.write(f, '[]');
    // It reads Gemfile.lock before and then says nothing about any file of the change.
    const silent = osvStandIn(join(root, 'silent'), 'echo "Scanned $folder/before/Gemfile.lock file and found 1 package" >&2\necho \'{"results":[]}\' > "$out"\nexit 0');
    const r = await done({ program: async () => ({ ok: true, path: silent }) });
    expect(levels(r.findings)).toEqual([
      ['unreadable', 'stop', 'Gemfile.lock'],
      ['unreadable', 'warn', 'requirements.txt'],
      ['unreadable', 'warn', 'x/pom.xml'],
      ['unreadable', 'warn', 'yarn.lock'],
    ]);
  });

  it('leaves out what is below node_modules on both sides', async () => {
    repo.write('node_modules/a/yarn.lock', 'BROKEN');
    repo.write('web/node_modules/b/requirements.txt', 'x==1\n');
    expect(await scan()).toMatchObject({ state: 'unchanged' });
  });

  it('does not look at a .in file beside a .txt of the same name, unless -r names it', async () => {
    repo.write('requirements.in', 'flask\n');
    repo.write('requirements.txt', 'django==3.2\n');
    const first = await done();
    repo.write('requirements.in', 'flask>=1\n');
    expect(await scan({ known: first.of })).toEqual({ ok: true, state: 'same' });
    repo.write('dev-requirements.txt', '-r requirements.in\n');
    const named = await done({ known: first.of });
    repo.write('requirements.in', 'flask>=2\n');
    expect(await scan({ known: named.of })).not.toEqual({ ok: true, state: 'same' });
  });

  it('gives the program each requirements file under a name it reads, without the lines that start with -', async () => {
    const seen = join(root, 'texts');
    const path = osvStandIn(join(root, 'cat'), `cd "$folder/change" && find . -type f | sort | while read f; do echo "== $f"; cat "$f"; done > '${seen}'\nexit 128`);
    repo.write('requirements.txt', '\ufeff-r base.list\r\n  -e .\r\nflask==0.12 \\\r\n    --hash=sha256:aa # why\r\n--index-url https://example.com\r\n');
    repo.write('base.list', '-c pins.list\nsix==1\\\n');
    repo.write('pins.list', 'attrs==1\n');
    expect(await scan({ program: async () => ({ ok: true, path }) })).toMatchObject({ ok: true });
    const given = readFileSync(seen, 'utf8');
    expect(given.replace(/zforge-requirements-\d+/g, 'zforge-requirements-N')).toBe(
      '== ./base.list\n-c pins.list\nsix==1\\\n== ./zforge-requirements-N.txt\nflask==0.12\n== ./zforge-requirements-N.txt\nsix==1\n',
    );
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
    expect(r.findings.map((f) => [f.name, f.level, f.first])).toEqual([['c', 'stop', undefined], ['a', 'warn', true], ['b', 'stop', undefined]]);
  });

  it('is no first lock file when a file of the language was read anywhere before', async () => {
    onMain(() => {
      repo.write('package.json', '{}');
      lock('tool/yarn.lock', ['x', '1']);
    });
    lock('package-lock.json', vulnerable('a'));
    expect((await done()).findings.map((f) => [f.level, f.first])).toEqual([['stop', undefined]]);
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
    const covered = picomatch(patterns, { dot: true });
    // One name that each pattern stands for.
    const name = (p: string): string => p.replace('**/', 'd/').replace('**/', '').replace(/\{(\w+)[^}]*\}/g, '$1').replaceAll('*', 'x');
    expect(PACKAGE_FILES.filter((p) => !covered(name(p)))).toEqual([]);
    expect(patterns).not.toContain('**/requirements*.txt');
  });

  it.each(['-r ../out.txt', '-r missing.txt', '-r link.txt', '-r https://example.com/r.txt'])('a requirements file with %j, new, is a warning', async (line) => {
    symlinkSync('/etc/hostname', join(repo.dir, 'link.txt'));
    repo.write('requirements.txt', `${line}\n`);
    expect(levels((await done()).findings)).toContainEqual(['unreadable', 'warn', 'requirements.txt']);
  });

  it('a requirements file that the change breaks stops', async () => {
    onMain(() => {
      repo.write('tools/requirements.txt', '-r ../shared/base.list\n');
      repo.write('shared/base.list', '[]');
    });
    repo.write('shared/base.list', '-r ../../outside\n');
    expect(levels((await done()).findings)).toEqual([['unreadable', 'stop', 'shared/base.list']]);
  });

  it('follows the -r of a file that only -c names, and does not give the program that file', async () => {
    const seen = join(root, 'texts');
    const path = osvStandIn(join(root, 'cat'), `cd "$folder/change" && find . -type f | sort | while read f; do echo "== $f"; cat "$f"; done > '${seen}'\nexit 128`);
    onMain(() => {
      repo.write('requirements.txt', '-c pins.list\n');
      repo.write('pins.list', '-c more.list\n');
      repo.write('more.list', '-r deep.list\n');
      repo.write('deep.list', 'a==1\n');
    });
    repo.write('deep.list', 'a==2\n');
    // The stand-in reads nothing, so there is no state to expect.
    expect(await scan({ program: async () => ({ ok: true, path }) })).toMatchObject({ ok: true });
    expect(readFileSync(seen, 'utf8').replace(/zforge-requirements-\d+/g, 'N')).toBe('== ./deep.list\na==2\n== ./N.txt\n== ./N.txt\na==2\n');
  });

  it('says nothing about a file that only -c names', async () => {
    repo.write('requirements.txt', '-c pins.list\n-c ../outside\n-c missing\n');
    repo.write('pins.list', '-r ../outside\n');
    expect(await done()).toMatchObject({ state: 'checked', findings: [] });
  });

  it.each(['-r https://example.com/r.txt', '-r missing.txt', '-r ../outside'])('compares the other lines of a file where only %j is lost', async (line) => {
    repo.write('requirements.txt', `${line}\ndjango==3.2\n`);
    const r = await done();
    expect(levels(r.findings).sort()).toEqual([['problem', 'stop', 'requirements.txt'], ['unreadable', 'warn', 'requirements.txt']]);
    expect(r).toMatchObject({ state: 'checked', files: 1 });
  });

  it('a file that had a lost include before stops for a package it gets, and for no longer being readable at all', async () => {
    onMain(() => repo.write('requirements.txt', '-r https://example.com/r.txt\n'));
    repo.write('requirements.txt', '-r https://example.com/r.txt\ndjango==3.2\n');
    expect(levels((await done()).findings).sort()).toEqual([['problem', 'stop', 'requirements.txt'], ['unreadable', 'warn', 'requirements.txt']]);
    repo.write('requirements.txt', Buffer.from([0x66, 0xff, 0x0a]));
    expect(levels((await done()).findings)).toEqual([['unreadable', 'stop', 'requirements.txt']]);
  });

  it.each(['Gemfile.lock', 'gems.locked'])('removing %s that held no package is no finding', async (name) => {
    onMain(() => {
      repo.write('Gemfile', 'x\n');
      lock(name);
    });
    repo.remove(name);
    expect((await done()).findings).toEqual([]);
  });

  it('renaming a file that held no package is no finding', async () => {
    onMain(() => lock('Gemfile.lock'));
    repo.remove('Gemfile.lock');
    lock('gems.locked');
    expect((await done()).findings).toEqual([]);
  });

  it.each(['a link', 'a submodule'])('a lock file that becomes %s is unreadable', async (kind) => {
    onMain(() => lock('Gemfile.lock', ['a', '1']));
    repo.remove('Gemfile.lock');
    if (kind === 'a link') symlinkSync('README.md', join(repo.dir, 'Gemfile.lock'));
    else repo.git('update-index', '--add', '--cacheinfo', `160000,${base},Gemfile.lock`);
    // `add -A` would drop the entry of a submodule that has no folder.
    if (kind === 'a submodule') mkdirSync(join(repo.dir, 'Gemfile.lock'));
    expect(levels((await done()).findings)).toEqual([['unreadable', 'stop', 'Gemfile.lock']]);
  });

  it('says which unreadable files were read but for an include, so that their findings can be repaired', async () => {
    onMain(() => repo.write('requirements.txt', '-r https://example.com/r.txt\nidna==1\n'));
    repo.write('requirements.txt', '-r https://example.com/r.txt\nidna==1\ndjango==3.2\n');
    repo.write('Gemfile.lock', 'BROKEN');
    const first = await done();
    expect(first.findings.map((f) => [f.kind, f.file, f.partial])).toEqual([['unreadable', 'Gemfile.lock', undefined], ['unreadable', 'requirements.txt', true], ['problem', 'requirements.txt', undefined]]);
    repo.remove('Gemfile.lock');
    repo.write('requirements.txt', '-r https://example.com/r.txt\nidna==1\ndjango==4.0\n');
    const merged = mergePackages(mergePackages(undefined, first), await done());
    expect(merged.found.find((f) => f.name === 'django')?.state).toBe('gone');
    expect(merged.found.filter((f) => 'partial' in f)).toEqual([]);
  });

  it.each<[string, () => void]>([
    ['the included file is removed', () => repo.remove('base.list')],
    ['the include is pointed at an address', () => repo.write('requirements.txt', '-r https://example.com/r.txt\n-r https://example.com/base.list\nidna==1\n')],
  ])('a file that already had a lost include stops when %s', async (_name, change) => {
    onMain(() => {
      repo.write('requirements.txt', '-r https://example.com/r.txt\n-r base.list\nidna==1\n');
      repo.write('base.list', 'six==1\n');
    });
    change();
    expect(levels((await done()).findings)).toEqual([['unreadable', 'stop', 'requirements.txt']]);
  });

  it('a file that already had a lost include only warns when the change takes an include out', async () => {
    onMain(() => {
      repo.write('requirements.txt', '-r https://example.com/r.txt\n-r base.list\nidna==1\n');
      repo.write('base.list', 'six==1\n');
    });
    repo.write('requirements.txt', '-r https://example.com/r.txt\nidna==1\n');
    expect(levels((await done()).findings)).toEqual([['unreadable', 'warn', 'requirements.txt']]);
  });

  it('a lock file that became a link, and then is removed, is not the same result', async () => {
    onMain(() => lock('Gemfile.lock', ['a', '1']));
    repo.remove('Gemfile.lock');
    lock('gems.locked', ['a', '1']);
    symlinkSync('README.md', join(repo.dir, 'Gemfile.lock'));
    const linked = await done();
    expect(levels(linked.findings)).toEqual([['unreadable', 'stop', 'Gemfile.lock']]);
    repo.remove('Gemfile.lock');
    expect((await done({ known: linked.of })).findings).toEqual([]);
  });

  it('a link at the path of a removed lock file is not the same result', async () => {
    onMain(() => lock('Gemfile.lock', ['a', '1']));
    repo.remove('Gemfile.lock');
    lock('gems.locked', ['a', '1']);
    const removed = await done();
    expect(removed.findings).toEqual([]);
    symlinkSync('README.md', join(repo.dir, 'Gemfile.lock'));
    expect(levels((await done({ known: removed.of })).findings)).toEqual([['unreadable', 'stop', 'Gemfile.lock']]);
  });

  const manifest = (dependencies: Record<string, string>): string => JSON.stringify({ name: 'app', dependencies });

  it('a package that the manifest gains and the lock file does not hold stops', async () => {
    onMain(() => {
      repo.write('package.json', manifest({ old: '^1' }));
      lock('package-lock.json', ['ms', '2.1.3']);
    });
    repo.write('package.json', manifest({ old: '^1', semver: '7.3.7' }));
    const r = await done();
    expect(r).toMatchObject({ state: 'checked', files: 1 });
    const id = createHash('sha256').update(JSON.stringify(['stale', 'package.json', 'semver', '7.3.7'])).digest('hex').slice(0, 6);
    expect(r.findings).toEqual([
      {
        id: `pkg-${id}`, kind: 'stale', level: 'stop', ecosystem: 'npm', name: 'semver', version: '7.3.7', file: 'package.json', problem: '',
        title: 'the lock file does not hold it', severity: null, fixed: [],
      },
    ]);
    lock('package-lock.json', ['ms', '2.1.3'], ['semver', '7.3.7']);
    expect((await done()).findings).toEqual([]);
  });

  it('says nothing about a manifest without a lock file, or with one that cannot be read', async () => {
    repo.write('package.json', manifest({ semver: '7.3.7' }));
    expect((await done()).findings).toEqual([]);
    repo.write('package-lock.json', 'BROKEN');
    expect(levels((await done()).findings)).toEqual([['unreadable', 'warn', 'package-lock.json']]);
  });

  it('says why there is no result, and leaves no folder behind', async () => {
    lock('Gemfile.lock', ['a', '1']);
    const r = await scan({ program: async () => ({ ok: false, why: 'download', detail: 'github.com: status 503' }) });
    expect(r).toEqual({ ok: false, of: expect.stringMatching(/^[0-9a-f]{64}$/), detail: 'the scan program was not installed (download): github.com: status 503' });
    const seen = join(root, 'seen');
    const failing = osvStandIn(join(root, 'failing'), `echo "$folder" > '${seen}'\necho 'could not load db for npm ecosystem: x' >&2\nexit 127`);
    expect(await scan({ program: async () => ({ ok: true, path: failing }) })).toMatchObject({ ok: false, detail: DOWNLOAD });
    expect(existsSync(readFileSync(seen, 'utf8').trim())).toBe(false);
  });
});

describe('readRequirements', () => {
  const files = ['x', 'y', '=x', 'x y', 'x#c', 'a/x', 'shared/x'];
  const read = (text: string | Buffer, from = 'requirements.txt') => readRequirements(from, Buffer.from(text), (p) => files.includes(p));

  // What pip 24.0 follows, seen with its own parser.
  it.each<[string, string[]]>([
    ['-r x', ['x']], ['-rx', ['x']], ['-r=x', ['=x']], ['-r\tx', ['x']], ['  -r   x', ['x']], ['\u00a0-r x', ['x']],
    ['--requirement x', ['x']], ['--requirement=x', ['x']], ['--requirem x', ['x']], ['--requiremen=x', ['x']],
    ['-r "x y"', ['x y']], ["-r 'x'", ['x']], ['-r x\\ y', ['x y']], ['-r ""x', ['x']], ['-r x # note', ['x']], ['-r x#c', ['x#c']],
    ['-r x --pre', ['x']], ['--pre -r x', ['x']], ['-f /tmp -r x', ['x']], ['-i http://e -rx', ['x']], ['--index-url=http://e --requirement x', ['x']],
    ['-r x -r y', ['x']], ['-r x -c y', ['x']], ['-r \\\nx', ['x']], ['-\\\nr x', ['x']], ['--no-index\t-r x', ['x']],
    ['flask==1 -r x', []], ['-e . -r x', []], ['-- -r x', []], ['--req x', []], ['-c x', []], ['-cx', []], ['--constraint=x', []], ['# -r x', []], ['# c \\\n-r x', ['x']],
  ])('%j names %j', (line, includes) => {
    expect(read(`${line}\n`)).toMatchObject({ broken: false, includes });
  });

  it.each<[string, string[]]>([
    ['-c x', ['x']], ['-cx', ['x']], ['--constraint x', ['x']], ['--constraint=x', ['x']], ['--cons x', ['x']], ['--pre -c x', ['x']], ['-c x -c y', ['x']],
    ['-r y -c x', []], ['-e . -c x', []], ['flask==1 -c x', []], ['--con x', []], ['-c ../x', []], ['-c missing', []], ['-c https://example.com/x', []],
  ])('%j has the constraints %j, and is never broken by them', (line, constraints) => {
    expect(read(`${line}\n`)).toMatchObject({ broken: false, constraints });
  });

  it.each(['utf-8', 'UTF8', 'ascii', 'us-ascii', 'latin-1', 'iso-8859-1'])('reads a file with a coding line for %s', (coding) => {
    expect(read(`#!/usr/bin/env x\n# -*- coding: ${coding} -*-\nfoo==1\n`)).toMatchObject({ broken: false, text: 'foo==1\n' });
  });

  it.each(['# coding: utf-7\n', '\n# vim: set fileencoding=cp037 :\n'])('a coding line for another encoding, as %j, is broken', (head) => {
    expect(read(`${head}foo==1\n`).broken).toBe(true);
  });

  it('names a file from its own folder', () => {
    expect(read('-r ../shared/x\n-r x\n', 'a/requirements.txt')).toMatchObject({ broken: false, includes: ['shared/x', 'a/x'] });
  });

  it.each(['-r ../x', '-r /etc/passwd', '-r a/../../x', '-r missing', '-r', '-r ""', '-r https://example.com/x', '-r file:x', '-r ${HOME}/x', '-r "x', '--requirement=../x', '\u2028-r ../x', 'a==1\u000c-r ../x'])(
    '%j is broken',
    (line) => {
      // The other lines are still read.
      expect(read(`${line}\nfoo==1\n`)).toMatchObject({ broken: true, text: expect.stringMatching(/(^|\n)foo==1\n$/) });
    },
  );

  it.each(['-i "x', "--index-url 'x", '-c "x', '--constraint "x', '--pre -r "x'])('a line that cannot be split, %j, is left out', (line) => {
    expect(read(`${line}\nfoo==1\n`)).toEqual({ broken: false, lost: 0, text: 'foo==1\n', includes: [], constraints: [] });
  });

  it.each<[string, string]>([
    ['django==3.2', 'django==3.2'], ['django == 3.2', 'django==3.2'], ['django===3.2', 'django==3.2'], ['django (==3.2)', 'django==3.2'], ['django(==3.2)', 'django==3.2'],
    ['django==3.2,>=3.0', 'django==3.2'], ['django>=3.0, ==3.2', 'django==3.2'], ['django[bcrypt] ==3.2 ; python_version >= "3"', 'django==3.2'], ['django==3.2;os_name=="x"', 'django==3.2'],
    ['django>=3.2', 'django'], ['jinja2~=2.10', 'jinja2'], ['django==3.*', 'django'], ['django==${V}', 'django'], ['django!=3.2', 'django'], ['django', 'django'],
    ['django[a, b]', 'django'], ['django; python_version == "3.2"', 'django'], ['y @ https://example.com/y.tar.gz#egg=y', 'y'], ['django@https://example.com/a==1', 'django'],
    ['zope.interface_x-y==1.0+local.1', 'zope.interface_x-y==1.0+local.1'],
    ['git+https://github.com/x/y@v1#egg=y', ''], ['https://example.com/y.tar.gz', ''], ['./local', ''], ['/abs/x', ''], ['.', ''],
  ])('writes %j as %j', (line, written) => {
    expect(read(`${line}\n`).text).toBe(written === '' ? '' : `${written}\n`);
  });

  it('keeps what the program can read, without options and comments', () => {
    const text = [
      '# top', '-e git+https://github.com/x/y@v1#egg=y', '--editable=.', '--find-links /tmp', 'flask==0.12 \\', '    --hash=sha256:aa \\', '    --hash=sha256:bb', 'six == 1 ; python_version >= "3"  # why',
      'y @ https://example.com/y.tar.gz#egg=y', 'attrs==1 \\', '# note', 'foo\\ --pre', 'last==1 \\',
    ].join('\r\n');
    expect(read(text).text).toBe('flask==0.12\nsix==1\ny\nattrs==1\nfoo\nlast==1\n');
  });

  it('decodes UTF-8 and UTF-16 with a mark, and nothing else', () => {
    const text = '-r x\nfoo==1\n';
    const le = Buffer.from(`\ufeff${text}`, 'utf16le');
    const be = Buffer.from(le).swap16();
    for (const bytes of [Buffer.from(`\ufeff${text}`), le, be]) expect(read(bytes)).toEqual({ broken: false, lost: 0, text: 'foo==1\n', includes: ['x'], constraints: [] });
    for (const bytes of [Buffer.from(text, 'utf16le'), Buffer.from([0x66, 0xff, 0x0a]), Buffer.from('a\0b'), Buffer.from(`a==1 ${' '.repeat(4096)}`)]) {
      expect(read(bytes)).toEqual({ broken: true, lost: 0, text: null, includes: [], constraints: [] });
    }
  });

  it('is quick for a long run of the characters that a pattern would try again and again', () => {
    const line = `${'"'.repeat(2000)}${' '.repeat(2000)}#`;
    const started = Date.now();
    read(`${line}\\\n`.repeat(2000));
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe.skipIf(real === '' && !required)('scanPackages with the real program (ZFORGE_OSV)', () => {
  if (real === '' && !required) console.log('skipped: ZFORGE_OSV names no program');

  it('finds a package in a requirements file of each spelling and kind, and in every file that one names', { timeout: 120_000 }, async () => {
    if (real === '') throw new Error('ZFORGE_OSV_REQUIRED=1 but ZFORGE_OSV names no program');
    const repo = newRepo(join(root, 'repo'));
    repo.write('README.md', 'start\n');
    const base = repo.commit('base');
    const ways = [
      '-r dep.list', '-rdep.list', '--requirement dep.list', '--requirement=dep.list', '--requirem dep.list', '-r "dep.list"', "-r 'dep.list'", '-r dep.list # note', '-r dep.list --pre', '--pre -r dep.list',
      '--index-url https://example.com/simple -r dep.list', '-r \\\ndep.list', '  -r\tdep.list', '-r ./sub/../dep.list',
    ];
    // One version of django for each file, so that each file has findings of its own.
    const expected: string[] = [];
    let minor = 0;
    const put = (file: string, text: (pin: string) => string | Buffer): void => {
      repo.write(file, text(`django==1.${++minor}`));
      expected.push(file);
    };
    ways.forEach((way, i) => {
      repo.write(`w${i}/requirements.txt`, `${way}\n`);
      put(`w${i}/dep.list`, (pin) => `${pin}\n`);
    });
    put('n1/dev-requirements.txt', (pin) => `${pin}\n`);
    put('n2/requirements-x.in', (pin) => `${pin}\n`);
    put('n3/requirements/base.txt', (pin) => `${pin}\n`);
    put('n4/requirements.txt', (pin) => Buffer.from(`\ufeff${pin}\r\n`, 'utf16le'));
    put('n5/requirements.txt', (pin) => `\ufeff${pin} \\\n    --hash=sha256:${'a'.repeat(64)}\n`);
    put('n6/requirements.txt', (pin) => `${pin} --config-settings a=b\n-e .\n`);
    repo.write('n7/requirements.txt', '-r one.list\n');
    repo.write('n7/one.list', '-r two.list\n');
    put('n7/two.list', (pin) => `${pin}\n`);
    repo.write('n8/requirements.txt', '-c pins.list\n');
    repo.write('n8/pins.list', '-r three.list\n');
    put('n8/three.list', (pin) => `${pin}\n`);
    const r = await scanPackages({ program: async () => ({ ok: true, path: real }), gitDir: join(repo.dir, '.git'), base, tip: repo.commit('all') });
    if (!r.ok || r.state !== 'checked') throw new Error(JSON.stringify(r));
    expect([...new Set(r.findings.map((f) => f.file))].sort()).toEqual(expected.sort());
    expect(r.findings.filter((f) => f.kind !== 'problem')).toEqual([]);
  });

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

  it('reads a version only where a file pins one', { timeout: 120_000 }, async () => {
    if (real === '') throw new Error('ZFORGE_OSV_REQUIRED=1 but ZFORGE_OSV names no program');
    const repo = newRepo(join(root, 'repo'));
    repo.write('README.md', 'start\n');
    const base = repo.commit('base');
    const lines = ['django>=3.2', 'jinja2~=2.10', 'django==3.2,>=3.0', 'django (==3.2)', 'django[bcrypt]===3.2 ; python_version >= "3"', 'django==3.*'];
    lines.forEach((line, i) => repo.write(`p${i}/requirements.txt`, `${line}\nrequests @ https://example.com/requests-2.0.tar.gz\n./local\n`));
    const r = await scanPackages({ program: async () => ({ ok: true, path: real }), gitDir: join(repo.dir, '.git'), base, tip: repo.commit('all') });
    if (!r.ok || r.state !== 'checked') throw new Error(JSON.stringify(r));
    const of = (kind: string, level = false): string[] => r.findings.filter((f) => f.kind === kind).map((f) => `${level ? `${f.level} ` : ''}${f.name} ${f.version} ${f.file}`.replace('/requirements.txt', '')).sort();
    // Only a pinned version gives a problem. The same finding in several files is listed once, with the first.
    expect([...new Set(of('problem'))]).toEqual(['django 3.2 p2']);
    // Every requirement without a pin is said to be not checked: a floor, a compatible release, a prefix and an address.
    expect(of('unversioned', true)).toEqual(['warn django  p0', 'warn django  p5', 'warn jinja2  p1', ...lines.map((_, i) => `warn requests  p${i}`)]);
    expect(r.findings.filter((f) => f.kind !== 'problem' && f.kind !== 'unversioned')).toEqual([]);
    expect(r.unchecked).toBe(3);
    expect(r.files).toBe(lines.length);
  });

  it('is clean for a Go module and starts no go', { timeout: 120_000 }, async () => {
    if (real === '') throw new Error('ZFORGE_OSV_REQUIRED=1 but ZFORGE_OSV names no program');
    const bin = join(root, 'path');
    const mark = join(root, 'go-ran');
    mkdirSync(bin);
    writeFileSync(join(bin, 'go'), `#!/bin/sh\n: > '${mark}'\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH']}`);
    const repo = newRepo(join(root, 'repo'));
    const mod = 'module example.com/x\n\ngo 1.22\n';
    repo.write('go.mod', mod);
    repo.write('main.go', 'package main\n\nfunc main() {}\n');
    const base = repo.commit('base');
    repo.write('go.mod', `${mod}toolchain go1.99.0\n\nrequire github.com/google/uuid v1.6.0\n`);
    const r = await scanPackages({ program: async () => ({ ok: true, path: real }), gitDir: join(repo.dir, '.git'), base, tip: repo.commit('uuid') });
    expect(r).toMatchObject({ ok: true, state: 'checked', files: 1, findings: [] });
    expect(existsSync(mark)).toBe(false);
  });

  it('says which entries of a package.json the lock files of npm, pnpm and yarn 1 do not hold', { timeout: 120_000 }, async () => {
    if (real === '') throw new Error('ZFORGE_OSV_REQUIRED=1 but ZFORGE_OSV names no program');
    const repo = newRepo(join(root, 'repo'));
    const manifest = (dependencies: Record<string, string>): string => JSON.stringify({ name: 'app', version: '1.0.0', dependencies });
    const npm = JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' }, 'node_modules/ms': { version: '2.1.3' }, 'node_modules/al': { name: 'semver', version: '7.5.0' } } });
    const pnpm = "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      ms:\n        specifier: 2.1.3\n        version: 2.1.3\n\npackages:\n\n  ms@2.1.3:\n    resolution: {integrity: sha512-x}\n\n  semver@7.5.0:\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  ms@2.1.3: {}\n\n  semver@7.5.0: {}\n";
    const yarn = '# yarn lockfile v1\n\n\nms@2.1.3:\n  version "2.1.3"\n\n"al@npm:semver@7.5.0":\n  version "7.5.0"\n';
    const locks = { n: ['package-lock.json', npm], p: ['pnpm-lock.yaml', pnpm], y: ['yarn.lock', yarn] } as const;
    for (const [folder, [name, text]] of Object.entries(locks)) {
      repo.write(`${folder}/package.json`, manifest({}));
      repo.write(`${folder}/${name}`, text);
    }
    const base = repo.commit('base');
    for (const folder of Object.keys(locks)) repo.write(`${folder}/package.json`, manifest({ ms: '2.1.3', al: 'npm:semver@7.5.0', 'is-number': '^7' }));
    // Changed lock files: each entry is then held or not by what the program reads.
    repo.write('n/package-lock.json', `${npm}\n`);
    repo.write('p/pnpm-lock.yaml', `${pnpm}\n`);
    repo.write('y/yarn.lock', `${yarn}\n`);
    const r = await scanPackages({ program: async () => ({ ok: true, path: real }), gitDir: join(repo.dir, '.git'), base, tip: repo.commit('change') });
    if (!r.ok || r.state !== 'checked') throw new Error(JSON.stringify(r));
    expect(r.findings.filter((f) => f.kind !== 'problem').map((f) => `${f.kind} ${f.file} ${f.name}`)).toEqual(['stale n/package.json is-number', 'stale p/package.json is-number', 'stale y/package.json is-number']);
  });
});

describe.skipIf(!posix)('packages whose version is set in another file', () => {
  let repo: Repo;
  let base: string;
  let program: () => Promise<ToolResult>;

  beforeEach(() => {
    repo = newRepo(join(root, 'repo'));
    repo.write('README.md', 'start\n');
    base = repo.commit('base');
    repo.git('checkout', '-q', '-b', 'change');
    const path = lookingOsv(join(root, 'bin'));
    program = async () => ({ ok: true, path });
  });

  /** A commit on main with these files, and the change branch again on top of it. */
  function onMain(files: () => void): void {
    repo.git('checkout', '-q', 'main');
    files();
    base = repo.commit('on main');
    repo.git('checkout', '-q', 'change');
    repo.git('reset', '-q', '--hard', 'main');
  }
  async function done() {
    const r = await scanPackages({ program, gitDir: join(repo.dir, '.git'), base, tip: repo.commit('change') });
    if (!r.ok || r.state === 'unchanged' || r.state === 'same') throw new Error(JSON.stringify(r));
    return r;
  }
  const found = (f: PackageFinding[]) => f.map((x) => [x.kind, x.level, x.name, x.version, x.file]);
  const reference = (name: string, rest = ''): string => `<PackageReference Include="${name}"${rest} />`;
  const project = (...items: string[]): string => `<Project><ItemGroup>${items.join('')}</ItemGroup></Project>`;
  const central = (name: string, version: string): string => `<PackageVersion Include="${name}" Version="${version}" />`;
  const props = 'Directory.Packages.props';

  it('.NET: a central version is found, under the props file, and its reference is not unversioned', async () => {
    onMain(() => { repo.write(props, project()); repo.write('src/a.csproj', project()); });
    repo.write(props, project(central('Bad', '6.6.6')));
    repo.write('src/a.csproj', project(reference('bad')));
    const r = await done();
    expect(found(r.findings)).toEqual([['problem', 'stop', 'Bad', '6.6.6', props]]);
    expect(r).not.toHaveProperty('unchecked');
  });

  it('.NET: reads PackageVersion and GlobalPackageReference in each way XML writes them', async () => {
    repo.write(`a/${props}`, `\ufeff<?xml version="1.0"?>
<!-- <PackageVersion Include="Commented" Version="6.6.6" /> -->
<Project><ItemGroup>
  <packageversion version='6.6.6' include = 'Quoted' />
  <PackageVersion Include="Child">\n    <Version> 6.6.6 </Version>\n  </PackageVersion>
  <GlobalPackageReference Include="Global" Version="[6.6.6]" />
  <PackageVersion Condition="'$(x)' &gt; '1'" Include="One;Two" Version="6.6.6" />
  <PackageVersion Include="Floating" Version="6.*" />
  <PackageVersion Include="$(Name)" Version="6.6.6" />
  <PackageVersion Include="&quot;&lt;x" Version="6.6.6" />
</ItemGroup></Project>`);
    const r = await done();
    expect(r.findings.map((f) => f.name).sort()).toEqual(['Child', 'Global', 'One', 'Quoted', 'Two']);
    expect(new Set(r.findings.map((f) => f.file))).toEqual(new Set([`a/${props}`]));
  });

  it('.NET: a literal VersionOverride, or Version as a child element, is found under the project file', async () => {
    repo.write(props, project(central('Over', '1.0.0')));
    repo.write('a.csproj', project(reference('Over', ' VersionOverride="6.6.6"')));
    repo.write('b.fsproj', project('<PackageReference Include="Child"><Version>6.6.6</Version></PackageReference>'));
    const r = await done();
    expect(found(r.findings)).toEqual([['problem', 'stop', 'Over', '6.6.6', 'a.csproj'], ['problem', 'stop', 'Child', '6.6.6', 'b.fsproj']]);
    expect(r).not.toHaveProperty('unchecked');
  });

  it('.NET: only the nearest props file counts, and a version of the reference that is no version is not covered by it', async () => {
    repo.write(props, project(central('Far', '1.0.0'), central('Own', '1.0.0'), central('Other', '1.0.0'), central('Prop', '$(V)')));
    repo.write(`sub/${props}`, project());
    repo.write('sub/a.csproj', project(reference('Far')));
    repo.write('b/b.csproj', project(reference('Own', ' VersionOverride="$(V)"'), reference('Other', ' Version="$(V)"'), reference('Prop')));
    const r = await done();
    expect(r.findings.map((f) => [f.kind, f.level, f.name, f.file])).toEqual([
      ['unversioned', 'warn', 'Other', 'b/b.csproj'], ['unversioned', 'warn', 'Own', 'b/b.csproj'], ['unversioned', 'warn', 'Prop', 'b/b.csproj'],
      ['unversioned', 'warn', 'Far', 'sub/a.csproj'],
    ]);
    expect(r.unchecked).toBe(4);
  });

  it('.NET: a file of the change with the name of one of zforge\'s own is looked at as it is', async () => {
    repo.write('zforge-versions-0.csproj', project(reference('Mine', ' Version="6.6.6"')));
    repo.write(props, project(central('Bad', '6.6.6')));
    const r = await done();
    expect(found(r.findings)).toEqual([['problem', 'stop', 'Bad', '6.6.6', props], ['problem', 'stop', 'Mine', '6.6.6', 'zforge-versions-0.csproj']]);
  });

  it('.NET: a GlobalPackageReference without a literal version is said', async () => {
    repo.write(props, project('<GlobalPackageReference Include="All" Version="$(V)" />'));
    const r = await done();
    expect(found(r.findings)).toEqual([['unversioned', 'warn', 'All', '', props]]);
    expect(r.unchecked).toBe(1);
  });

  const pom = (...deps: [string, string?][]): string =>
    `<project><dependencies>${deps.map(([a, v]) => `<dependency><groupId>g</groupId><artifactId>${a}</artifactId>${v === undefined ? '' : `<version>${v}</version>`}</dependency>`).join('')}</dependencies></project>`;

  it('a package brought in without a version warns; one package in two files counts once', async () => {
    repo.write('pom.xml', pom(['h2'], ['ok', '1.0']));
    repo.write('m/pom.xml', pom(['h2']));
    const r = await done();
    expect(found(r.findings)).toEqual([['unversioned', 'warn', 'g:h2', '', 'm/pom.xml'], ['unversioned', 'warn', 'g:h2', '', 'pom.xml']]);
    expect(r.findings[0]).toMatchObject({ ecosystem: 'Maven', severity: null, fixed: [], problem: '' });
    expect(new Set(r.findings.map((f) => f.id)).size).toBe(2);
    expect(r.unchecked).toBe(1);
  });

  it('one the file had without a version is counted and not listed; one that had a version before is listed', async () => {
    onMain(() => repo.write('pom.xml', pom(['old'], ['pinned', '1.0'])));
    repo.write('pom.xml', pom(['old'], ['pinned']));
    const r = await done();
    expect(found(r.findings)).toEqual([['unversioned', 'warn', 'g:pinned', '', 'pom.xml']]);
    expect(r.unchecked).toBe(2);
  });

  it('.NET: a version that is a property is counted, and never called checked', async () => {
    repo.write(props, `<Project><PropertyGroup><V>6.6.6</V></PropertyGroup><ItemGroup>${central('Bad', '$(V)')}</ItemGroup></Project>`);
    repo.write('a.csproj', project(reference('Bad')));
    const r = await done();
    expect(found(r.findings)).toEqual([['unversioned', 'warn', 'Bad', '', 'a.csproj']]);
    expect(r.unchecked).toBe(1);
  });

  it('Maven: a property the program cannot resolve, whose dependency it leaves out, is said', async () => {
    repo.write('pom.xml', pom(['h2', '${h2.version}']));
    const r = await done();
    expect(found(r.findings)).toEqual([['unversioned', 'warn', 'g:h2', '', 'pom.xml']]);
    expect(r.unchecked).toBe(1);
  });

  it('the project\'s own packages of a lock file are not unchecked ones', async () => {
    repo.write('package-lock.json', '[["w", "LOCAL"], ["x", ""]]');
    const r = await done();
    expect(found(r.findings)).toEqual([['unversioned', 'warn', 'x', '', 'package-lock.json']]);
    expect(r.unchecked).toBe(1);
  });

  const unknown = (f: PackageFinding[]) => f.filter((x) => x.kind === 'unversioned').map((x) => `${x.name} ${x.file}`);
  const bad = (f: PackageFinding[]) => f.filter((x) => x.kind === 'problem').map((x) => `${x.name}@${x.version} ${x.file}`);

  it('.NET: a reference counts wherever it stands and however it is written', async () => {
    const group = (...items: string[]): string => `<ItemGroup>${items.join('')}</ItemGroup>`;
    repo.write('a.csproj', `<Project><Choose><When Condition="x">${group(reference('Chosen', ' Version="6.6.6"'), reference('ChosenNone'))}</When></Choose>
      <Target Name="t">${group(reference('InTarget', ' Version="6.6.6"'))}</Target>
      ${group(reference('One;Two', ' Version="6.6.6"'), reference('None;Too'), '<packagereference update="Updated" version="6.6.6" />', '<PackageReference Update="Metadata" PrivateAssets="all" />', '<packageReference Include="Lower" />', reference('$(Which)', ' Version="1.0.0"'))}</Project>`);
    const r = await done();
    expect(bad(r.findings).sort()).toEqual(['Chosen@6.6.6 a.csproj', 'InTarget@6.6.6 a.csproj', 'One;Two@6.6.6 a.csproj', 'One@6.6.6 a.csproj', 'Two@6.6.6 a.csproj', 'Updated@6.6.6 a.csproj']);
    // An item whose name is a property is nothing that can be looked up.
    expect(unknown(r.findings).sort()).toEqual(['$(Which) a.csproj', 'ChosenNone a.csproj', 'Lower a.csproj', 'None a.csproj', 'Too a.csproj']);
    expect(r.unchecked).toBe(5);
  });

  it('.NET: a name with a literal and another version is not taken for known', async () => {
    repo.write(props, project(central('Twice', '6.6.6'), '<PackageVersion Update="Twice" Version="$(Old)" Condition="x" />', central('Over', '1.0.0').replace('1.0.0', '$(V)')));
    repo.write('a.csproj', project(reference('Twice')));
    repo.write('b.csproj', project('<PackageReference Include="Children"><Version>1.0.0</Version><Version Condition="x">6.6.6</Version></PackageReference>', '<PackageReference Include="Mixed"><Version>1.0.0</Version><Version Condition="x">$(V)</Version></PackageReference>'));
    repo.write('c.csproj', project(reference('Over', ' VersionOverride="1.0.0" Condition="x"'), reference('Over')));
    const r = await done();
    expect(bad(r.findings).sort()).toEqual(['Children@6.6.6 b.csproj', `Twice@6.6.6 ${props}`]);
    expect(unknown(r.findings).sort()).toEqual(['Mixed b.csproj', 'Over c.csproj', 'Twice a.csproj']);
  });

  it('.NET: without central version management a props file gives no version', async () => {
    repo.write(props, project(central('Lib', '1.0.0')));
    repo.write('a.csproj', '<Project><PropertyGroup><ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageReference Include="Lib" /></ItemGroup></Project>');
    repo.write('b.csproj', project(reference('Lib')));
    expect(unknown((await done()).findings)).toEqual(['Lib a.csproj']);
  });

  it('.NET: a version that packages.lock.json holds is known', async () => {
    repo.write('a/a.csproj', project(reference('Floating', ' Version="13.*"'), reference('Bare'), reference('New', ' Version="1.*"')));
    repo.write('a/packages.lock.json', '[["floating", "13.0.3"], ["Bare", "1.0.0"]]');
    const r = await done();
    expect(unknown(r.findings)).toEqual(['New a/a.csproj']);
    expect(r.unchecked).toBe(1);
  });

  it('.NET: a nested props file that imports the one above keeps its versions', async () => {
    repo.write(props, project(central('Above', '1.0.0')));
    repo.write(`sub/${props}`, `<Project><Import Project="$([MSBuild]::GetPathOfFileAbove(Directory.Packages.props, $(MSBuildThisFileDirectory)..))" /><ItemGroup>${central('Here', '1.0.0')}</ItemGroup></Project>`);
    repo.write('sub/a.csproj', project(reference('Above'), reference('Here')));
    expect(await done()).not.toHaveProperty('unchecked');
  });

  it('.NET: a folder of the change with the name of one of zforge\'s own does not stop the scan', async () => {
    repo.write('zforge-versions-0.csproj/x.csproj', project());
    repo.write(props, project(central('Bad', '6.6.6')));
    expect(bad((await done()).findings)).toEqual([`Bad@6.6.6 ${props}`]);
  });

  it('a project file that cannot be read to its end is said to be unreadable', async () => {
    repo.write('a.csproj', `${'<a>'.repeat(200)}<PackageReference Include="Deep" />`);
    expect((await done()).findings.map((f) => [f.kind, f.file])).toContainEqual(['unreadable', 'a.csproj']);
  });

  const maven = (inner: string): string => `<project><groupId>own</groupId><artifactId>app</artifactId><version>1</version>${inner}</project>`;
  const of = (g: string, a: string, v?: string): string => `<dependency><groupId>${g}</groupId><artifactId>${a}</artifactId>${v === undefined ? '' : `<version>${v}</version>`}</dependency>`;
  const deps = (...d: string[]): string => `<dependencies>${d.join('')}</dependencies>`;

  it('Maven: dependencies of profiles and plugins count', async () => {
    repo.write('pom.xml', maven(`<profiles><profile>${deps(of('g', 'profiled', '6.6.6'), of('g', 'bare'), of('g', 'prop', '${zz}'))}</profile></profiles>
      <build><plugins><plugin><artifactId>x</artifactId>${deps(of('g', 'plugged', '6.6.6'), of('g', 'range', '[1.0,2.0)'))}</plugin></plugins></build>`));
    const r = await done();
    expect(bad(r.findings).sort()).toEqual(['g:plugged@6.6.6 pom.xml', 'g:profiled@6.6.6 pom.xml']);
    expect(unknown(r.findings).sort()).toEqual(['g:bare pom.xml', 'g:prop pom.xml', 'g:range pom.xml']);
    expect(r.unchecked).toBe(3);
  });

  it('Maven: each dependency is judged, not its name', async () => {
    repo.write('pom.xml', maven(deps(of('g', 'two', '1.10.0'), of('g', 'two', '${zz}'))));
    const r = await done();
    expect(unknown(r.findings)).toEqual(['g:two pom.xml']);
  });

  it('Maven: a version the pom gives itself, or the program finds, is known', async () => {
    repo.write('pom.xml', maven(`<properties><g>g</g><v>6.6.6</v></properties>
      <dependencyManagement>${deps(of('g', 'managed', '1.0'))}</dependencyManagement>${deps(of('${g}', 'named', '${v}'), of('g', 'managed'))}`));
    repo.write('m/pom.xml', maven(`<!--report g:inherited 2.4-->${deps(of('g', 'inherited', '${t}'))}`));
    const r = await done();
    expect(bad(r.findings)).toEqual(['g:named@6.6.6 pom.xml']);
    expect(r).not.toHaveProperty('unchecked');
  });

  it('Maven: the modules of the project itself are not packages that were not checked', async () => {
    repo.write('pom.xml', maven(`<dependencyManagement>${deps(of('own', 'util', '${revision}'))}</dependencyManagement>`));
    repo.write('core/pom.xml', '<project><parent><groupId>own</groupId></parent><artifactId>core</artifactId></project>');
    repo.write('util/pom.xml', '<project><groupId>own</groupId><artifactId>util</artifactId></project>');
    repo.write('web/pom.xml', maven(deps(of('own', 'core', '${project.version}'), of('${project.groupId}', 'util'), of('own', 'core', '${revision}'))));
    const r = await done();
    expect(r.findings).toEqual([]);
    expect(r).not.toHaveProperty('unchecked');
  });

  it('lists at most 500 of the packages without a version, and counts all', async () => {
    repo.write('a.csproj', project(reference(Array.from({ length: 700 }, (_, i) => `p${i}`).join(';'))));
    const r = await done();
    expect(r.findings).toHaveLength(500);
    expect(r.unchecked).toBe(700);
  });

  it('does not reuse a result of the earlier rules', async () => {
    repo.write('Gemfile.lock', '[]');
    const blob = repo.git('hash-object', 'Gemfile.lock');
    const old = createHash('sha256').update(JSON.stringify([OSV_VERSION, [], [['Gemfile.lock', { id: blob, size: 2 }]], []])).digest('hex');
    expect((await done()).of).not.toBe(old);
  });
});

describe('the reader of project files', () => {
  const xml = (text: string): Buffer => Buffer.from(text);

  // 3,000 names with 3,000 versions each are 9 million entries, from 100 KB of text.
  it('gives a file up that names more entries than it takes, however small it is', { timeout: 30_000 }, () => {
    const names = Array.from({ length: 3000 }, (_, i) => `p${i}`).join(';');
    const versions = Array.from({ length: 3000 }, (_, i) => `<Version>1.${i}</Version>`).join('');
    for (const [read, element] of [[projectVersions, 'PackageReference'], [centralVersions, 'PackageVersion']] as const) {
      const found = read(xml(`<Project><ItemGroup><${element} Include="${names}">${versions}</${element}></ItemGroup></Project>`));
      expect(found.whole).toBe(false);
      expect(found.versions.length).toBeLessThanOrEqual(100_000);
    }
  });

  // 500 dependencies that each take a property of 100 KB would be 50 MB of names.
  it('leaves a group or artifact as written where its filled-in form is too long', { timeout: 30_000 }, () => {
    const dependency = '<dependency><groupId>${big}</groupId><artifactId>${project.artifactId}${big}</artifactId><version>1</version></dependency>';
    const pom = pomVersions(xml(`<project><groupId>g</groupId><artifactId>a</artifactId><properties><big>${'x'.repeat(100_000)}</big></properties><dependencies>${dependency.repeat(500)}</dependencies></project>`));
    expect(Math.max(...pom.dependencies.map((d) => d.name.length))).toBeLessThanOrEqual(200);
    expect(Math.max(0, ...pom.versions.map(([name]) => name.length))).toBeLessThanOrEqual(200);
  });

  it('Maven: a version that begins with a letter is a version, LATEST and RELEASE are none', () => {
    const d = (a: string, v: string): string => `<dependency><groupId>g</groupId><artifactId>${a}</artifactId><version>${v}</version></dependency>`;
    const pom = pomVersions(xml(`<project><properties><train>Hoxton.SR12</train></properties><dependencies>${d('old', 'r09')}${d('train', '${train}')}${d('new', 'LATEST')}${d('rel', 'release')}</dependencies></project>`));
    expect(pom.versions).toEqual([['g:old', 'r09'], ['g:train', 'Hoxton.SR12']]);
    expect(pom.dependencies.filter((x) => x.open.length > 0).map((x) => x.name)).toEqual(['g:new', 'g:rel']);
  });

  // A project file, an import or a nested props file can set the property again, and the last value wins.
  it('.NET: a version that is a property is not taken for known, also where the props file itself sets it', () => {
    const found = centralVersions(xml(`<Project><PropertyGroup><Plain>4.5.3</Plain></PropertyGroup>
      <ItemGroup><PackageVersion Include="A" Version="$(Plain)" /><PackageVersion Include="B" Version="[$(Plain)]" /></ItemGroup></Project>`));
    expect(found.versions).toEqual([]);
    expect([...found.unclear]).toEqual(['a', 'b']);
  });

  // 3,000 project files beside a props file of 30,000 entries took seconds, and more of either would take the whole scan.
  it('reads the names of a props file no more often for many project files than for one', () => {
    const walks = (projects: number): number => {
      const m = noManifests();
      readManifest(m, 'Directory.Packages.props', xml('<Project><ItemGroup><PackageVersion Include="A" Version="1.0" /></ItemGroup></Project>'));
      for (let i = 0; i < projects; i++) readManifest(m, `p${i}/a.csproj`, xml('<Project><ItemGroup><PackageReference Include="A" /><PackageReference Include="B" /></ItemGroup></Project>'));
      const central = m.central.get('')!;
      let count = 0;
      for (const names of [central.named, central.unclear]) {
        const walk = names[Symbol.iterator].bind(names);
        names[Symbol.iterator] = () => (count++, walk());
      }
      expect(unversionedOf(m, [])).toHaveLength(projects);
      return count;
    };
    expect(walks(50)).toBe(walks(1));
  });
});
