import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildProgram } from '../scripts/bundle.mjs';
import { runBetterleaks } from '../src/scan/betterleaks.js';
import { rulesText } from '../src/scan/rules.js';
import { BETTERLEAKS_VERSION } from '../src/scan/tool.js';
import { findingIds, safeName, scanKeys, scanText, type KeyFinding, type KeyScan } from '../src/scan/keys.js';
import { fakeKeyBody, fakeToken, keyBlock, newRepo, standIn, zipOf, type Repo } from './helpers/scan.js';

const program = process.env['ZFORGE_BETTERLEAKS'] ?? '';
const required = process.env['ZFORGE_BETTERLEAKS_REQUIRED'] === '1';
const posix = process.platform !== 'win32';

let root: string;
let repo: Repo;
let base: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zforge-scan-keys-'));
  repo = newRepo(join(root, 'repo'));
  repo.write('README.md', 'start\n');
  base = repo.commit('base');
  repo.git('checkout', '-q', '-b', 'change');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const gitDir = (): string => join(repo.dir, '.git');
const scan = (over: Partial<Parameters<typeof scanKeys>[0]> = {}): Promise<KeyScan> =>
  scanKeys({ program, gitDir: gitDir(), base, tip: repo.head(), ...over });
async function found(over: Partial<Parameters<typeof scanKeys>[0]> = {}): Promise<KeyFinding[]> {
  const r = await scan(over);
  if (!r.ok) throw new Error(r.detail);
  return r.findings;
}
const places = (f: Pick<KeyFinding, 'file' | 'line'>[]): string[] => f.map((x) => `${x.file}:${x.line}`).sort();

describe.skipIf(program === '' && !required)('keys in the commits of a change, with the real program (ZFORGE_BETTERLEAKS)', () => {
  beforeEach(() => {
    if (program === '') throw new Error('ZFORGE_BETTERLEAKS_REQUIRED=1 but ZFORGE_BETTERLEAKS names no program');
  });

  it('finds a key that was added', async () => {
    repo.write('src/mail.ts', `// mail\nconst t = "${fakeToken()}";\n`);
    const commit = repo.commit('add mail');
    const r = await scan();
    expect(r).toMatchObject({ ok: true, commits: 1 });
    expect(r.ok && r.findings).toEqual([
      { id: expect.stringMatching(/^leak-[0-9a-f]{6}$/), kind: 'github-pat', title: 'GitHub Personal Access Token', confidence: 'high', commit, file: 'src/mail.ts', line: 2, inTip: true },
    ]);
  });

  it('finds a key that was added and removed again', async () => {
    repo.write('a.ts', `t = "${fakeToken()}"\n`);
    const commit = repo.commit('add');
    repo.write('a.ts', 't = env\n');
    repo.commit('remove');
    repo.write('b.ts', `t = "${fakeToken()}"\n`);
    repo.commit('add b');
    repo.remove('b.ts');
    repo.commit('delete b');
    const f = await found();
    expect(f.map((x) => [x.file, x.inTip])).toEqual(expect.arrayContaining([['a.ts', false], ['b.ts', false]]));
    expect(f).toHaveLength(2);
    expect(f.find((x) => x.file === 'a.ts')?.commit).toBe(commit);
  });

  it('finds a key in a commit message', async () => {
    const commit = repo.commit(`subject\n\ntoken ${fakeToken()}`);
    expect(await found()).toEqual([expect.objectContaining({ commit, file: null, line: 3, inTip: false, kind: 'github-pat' })]);
  });

  function diverge(): void {
    repo.write('c.txt', '1\n2\n3\n');
    repo.commit('c');
    repo.git('checkout', '-q', 'main');
    repo.git('merge', '-q', '--ff-only', 'change');
    base = repo.head();
    repo.git('checkout', '-q', 'change');
    repo.write('c.txt', '1\nours\n3\n');
    repo.commit('ours');
    repo.git('checkout', '-q', 'main');
    repo.write('c.txt', '1\ntheirs\n3\n');
    repo.write('from main.txt', `t = "${fakeToken()}"\n`);
    repo.commit(`on main ${fakeToken()}`);
    repo.git('checkout', '-q', 'change');
  }

  it('gives nothing that a clean merge brought in from the default branch', async () => {
    repo.write('own.txt', 'x\n');
    repo.commit('own');
    repo.git('checkout', '-q', 'main');
    repo.write('from-main.txt', `t = "${fakeToken()}"\n`);
    repo.commit('main has a key');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--no-ff', '-m', 'merge main', 'main');
    const r = await scan({ base: repo.git('rev-parse', 'main') });
    expect(r).toEqual({ ok: true, commits: 2, findings: [] });
  });

  it('finds what was written in a merge itself, and only that', async () => {
    diverge();
    expect(() => repo.git('merge', '-q', 'main')).toThrow();
    repo.write('c.txt', `1\nt = "${fakeToken()}"\n3\n`);
    repo.write('evil.txt', `x\nt = "${fakeToken()}"\n`);
    const merge = repo.commit('merge main');
    const f = await found({ base: repo.git('rev-parse', 'main') });
    expect(places(f)).toEqual(['c.txt:2', 'evil.txt:2']);
    expect(f.every((x) => x.commit === merge && x.inTip)).toBe(true);
  });

  it('finds a key that a merge adds to a file that came from the default branch', async () => {
    repo.write('own.txt', 'x\n');
    repo.commit('own');
    repo.git('checkout', '-q', 'main');
    repo.write('m.txt', `a = "${fakeToken()}"\n`);
    repo.commit('main');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'main');
    repo.write('m.txt', `${repo.git('show', 'main:m.txt')}\nb = "${fakeToken()}"\n`);
    repo.commit('merge');
    expect(places(await found({ base: repo.git('rev-parse', 'main') }))).toEqual(['m.txt:2']);
  });

  /** A commit on the default branch while the change goes on, then a merge of it into the change. */
  function mainThenMerge(onMain: () => void): string {
    repo.git('checkout', '-q', 'main');
    onMain();
    const main = repo.commit('on main');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--no-ff', '-m', 'merge main', 'main');
    return main;
  }

  // Windows has no file names with a quote.
  it.each(['b.txt', posix ? 'b \u00e9 "q".txt' : 'b \u00e9.txt'])('gives nothing for a key of the default branch in a file the change renamed to %s', async (to) => {
    repo.write('a.txt', '1\n2\n3\n4\n5\n6\n7\n8\n');
    repo.commit('a');
    repo.git('checkout', '-q', 'main');
    repo.git('merge', '-q', '--ff-only', 'change');
    repo.git('checkout', '-q', 'change');
    repo.git('mv', 'a.txt', to);
    repo.commit('rename');
    const main = mainThenMerge(() => repo.write('a.txt', `1\n2\n3\n4\n5\n6\n7\n8\nt = "${fakeToken()}"\n`));
    expect(await found({ base: main })).toEqual([]);
  });

  it('gives nothing for an archive with a key that a merge brought in', async () => {
    repo.write('own.txt', 'x\n');
    repo.commit('own');
    const main = mainThenMerge(() => repo.write('lib.jar', zipOf('in.txt', `t = "${fakeToken()}"\n`)));
    expect(await found({ base: main })).toEqual([]);
  });

  it('finds an archive with a key that a merge itself added', async () => {
    repo.write('own.txt', 'x\n');
    repo.commit('own');
    repo.git('checkout', '-q', 'main');
    repo.write('m', 'm\n');
    const main = repo.commit('main');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'main');
    repo.write('lib.jar', zipOf('in.txt', `t = "${fakeToken()}"\n`));
    repo.commit('merge');
    expect((await found({ base: main })).map((f) => [f.file, f.inTip])).toEqual([['lib.jar!in.txt', true]]);
  });

  it.skipIf(process.platform !== 'linux')('gives nothing that a merge brought in under a name that is not UTF-8', async () => {
    repo.write('own.txt', 'x\n');
    repo.commit('own');
    const main = mainThenMerge(() => writeFileSync(Buffer.concat([Buffer.from(`${repo.dir}/f`), Buffer.from([0xff])]), `t = "${fakeToken()}"\n`));
    expect(await found({ base: main })).toEqual([]);
  });

  it('keeps inTip for a key in a file that was renamed later', async () => {
    repo.write('a.ts', `const one = 1;\nconst two = 2;\nt = "${fakeToken()}"\n`);
    repo.commit('add');
    repo.git('mv', 'a.ts', 'moved.ts');
    repo.commit('rename');
    repo.write('lib.jar', zipOf('in.txt', `t = "${fakeToken()}"\n`));
    repo.commit('jar');
    repo.git('mv', 'lib.jar', 'other.jar');
    repo.commit('rename jar');
    expect((await found()).map((f) => [f.file, f.inTip])).toEqual([['a.ts', true], ['lib.jar!in.txt', true]]);
  });

  it('keeps inTip when the old name is taken by a new file later', async () => {
    repo.write('k.txt', `one\ntwo\nthree\nt = "${fakeToken()}"\n`);
    repo.commit('add');
    repo.git('mv', 'k.txt', 'k2.txt');
    repo.commit('rename');
    repo.write('k.txt', 'new\n');
    repo.commit('new file of the old name');
    expect((await found()).map((f) => [f.file, f.inTip])).toEqual([['k.txt', true]]);
  });

  it('keeps inTip when a renamed file then changes beyond recognition', async () => {
    repo.write('k.txt', `t = "${fakeToken()}"\n`);
    repo.commit('add');
    repo.git('mv', 'k.txt', 'k2.txt');
    repo.commit('rename');
    repo.write('k2.txt', `${readFileSync(join(repo.dir, 'k2.txt'), 'utf8')}${Array.from({ length: 40 }, (_, i) => `const line${i} = ${i};`).join('\n')}\n`);
    repo.commit('grow');
    repo.git('mv', 'k2.txt', 'k3.txt');
    repo.commit('rename again');
    expect((await found()).map((f) => [f.file, f.inTip])).toEqual([['k.txt', true]]);
  });

  /** `k.pem` on the default branch with a block of short placeholder lines, so that the first line is there already. */
  function placeholder(): void {
    repo.git('checkout', '-q', 'main');
    repo.write('k.pem', keyBlock(['replace me']));
    base = repo.commit('placeholder');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--ff-only', 'main');
  }
  const brief = (f: KeyFinding[]): unknown[] => f.map((x) => [x.kind, x.commit, x.file, x.line, x.inTip]);

  it('finds a private key whose body was written under a first line that was there', async () => {
    placeholder();
    repo.write('k.pem', keyBlock(fakeKeyBody()));
    const commit = repo.commit('the real key');
    const first = await found();
    expect(brief(first)).toEqual([['private-key', commit, 'k.pem', 2, true]]);
    repo.write('k.pem', `# one\n# two\n${readFileSync(join(repo.dir, 'k.pem'), 'utf8')}`);
    repo.commit('lines above');
    repo.git('mv', 'k.pem', 'moved.pem');
    repo.commit('rename');
    expect((await found()).map((x) => [x.id, x.commit, x.file, x.line])).toEqual([[first[0]!.id, commit, 'k.pem', 2]]);
  });

  it('gives a second finding when the body of a key of the change is replaced', async () => {
    repo.write('k.pem', keyBlock(fakeKeyBody()));
    const one = repo.commit('one key');
    repo.write('k.pem', keyBlock(fakeKeyBody()));
    const two = repo.commit('another key');
    expect(brief(await found())).toEqual([['private-key', one, 'k.pem', 1, true], ['private-key', two, 'k.pem', 2, true]]);
  });

  it('gives a private key that was added whole only once, also when lines then move above it', async () => {
    repo.write('k.pem', keyBlock(fakeKeyBody()));
    const commit = repo.commit('add');
    repo.write('k.pem', `# above\n${readFileSync(join(repo.dir, 'k.pem'), 'utf8')}`);
    repo.commit('above');
    expect(brief(await found())).toEqual([['private-key', commit, 'k.pem', 1, true]]);
  });

  it('does not count a key body that came from the default branch, or a key the change did not write', async () => {
    placeholder();
    repo.write('k.pem', `${keyBlock(['replace me'])}own line\n`);
    repo.commit('own');
    repo.git('checkout', '-q', 'main');
    repo.write('k.pem', keyBlock(fakeKeyBody()));
    const main = repo.commit('main writes a key');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '-m', 'merge main', 'main');
    expect(await found({ base: main })).toEqual([]);
    repo.write('k.pem', `${readFileSync(join(repo.dir, 'k.pem'), 'utf8')}another line\n`);
    repo.commit('touch the file');
    expect(await found({ base: main })).toEqual([]);
  });

  it('finds a key body that a merge itself wrote under a first line that was there', async () => {
    placeholder();
    repo.write('own.txt', 'x\n');
    repo.commit('own');
    repo.git('checkout', '-q', 'main');
    repo.write('m', 'm\n');
    const main = repo.commit('main');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'main');
    repo.write('k.pem', keyBlock(fakeKeyBody()));
    const merge = repo.commit('merge');
    expect(brief(await found({ base: main }))).toEqual([['private-key', merge, 'k.pem', 2, true]]);
  });

  /** `file` with `text` on the default branch, and the change begins there. */
  function onMain(file: string, text: string): void {
    repo.git('checkout', '-q', 'main');
    repo.write(file, text);
    base = repo.commit('already there');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--ff-only', 'main');
  }

  it('does not count a key of the default branch when the change edits only its first or last line', async () => {
    const block = `const k = \`\n${keyBlock(fakeKeyBody()).trimEnd()}\`;\n`;
    onMain('k.ts', block);
    repo.write('k.ts', block.replace('`;', '`.trim();').replace('const k', 'export const k'));
    repo.commit('edit the edges');
    expect(await found()).toEqual([]);
  });

  it('does not count a key of the default branch when code is added after its last line, which had no line break', async () => {
    const block = keyBlock(fakeKeyBody()).trimEnd();
    onMain('k.pem', block);
    repo.write('k.pem', `${block}\nmore\n`);
    repo.commit('append');
    expect(await found()).toEqual([]);
  });

  it('counts the second line of a finding of two lines, not the first', async () => {
    const file = (name: string, value: string): string => `${name}\n    "${value}"\n`;
    const value = fakeToken().slice(4);
    onMain('a.py', file('api_key =', value));
    repo.write('a.py', file('API_KEY =', value));
    repo.commit('rename the name');
    expect(await found()).toEqual([]);
    repo.write('a.py', file('API_KEY =', fakeToken().slice(4)));
    const commit = repo.commit('another value');
    expect(brief(await found())).toEqual([['generic-api-key', commit, 'a.py', 2, true]]);
  });

  it('places the key by the history, whatever the repository says blame should pass over', async () => {
    placeholder();
    repo.write('k.pem', keyBlock(fakeKeyBody()));
    const commit = repo.commit('the real key');
    writeFileSync(join(root, 'ignore'), `${commit}\n`);
    repo.git('config', 'blame.ignoreRevsFile', join(root, 'ignore'));
    expect(brief(await found())).toEqual([['private-key', commit, 'k.pem', 2, true]]);
  });

  it('reads source files that the program would skip by itself, and no others of them', async () => {
    const read = ['src/bootstrap.js', 'src/angular-app.js', 'jquery.init.js', 'plotly.js', 'swagger-ui.config.js', 'app/env/lib/db.py', 'venv/lib64/a.py', 'x.gitleaks.toml', 'gitleaks.toml'];
    const skipped = ['node_modules/m.js', 'package-lock.json', 'logo.png', 'a.woff2', 'vendor/github.com/a/b.go'];
    for (const f of [...read, ...skipped]) repo.write(f, `t = "${fakeToken()}"\n`);
    repo.commit('add');
    const f = await found();
    expect(f.map((x) => x.file).sort()).toEqual([...read].sort());
    expect(f.every((x) => x.inTip)).toBe(true);
    const text = await scanText({ program, files: [...read, ...skipped].map((file) => ({ file, text: `t = "${fakeToken()}"\n` })), message: '' });
    expect(text.ok && text.findings.map((x) => x.file).sort()).toEqual([...read].sort());
  });

  it('finds nothing in its own rules, as a file and as they stand in a bundle', async () => {
    const out = join(root, 'rules.mjs');
    await buildProgram('src/scan/rules.ts', out);
    const bundle = readFileSync(out, 'utf8');
    expect(bundle).toContain('[[rules]]');
    const r = await scanText({ program, files: [{ file: 'src/scan/betterleaks.toml', text: rulesText() }, { file: 'dist/zforge.mjs', text: bundle }], message: '' });
    expect(r).toEqual({ ok: true, findings: [] });
  });

  it('still finds a short-lived Bedrock key', async () => {
    // Made here: written out it would be a finding in this file.
    const key = `bedrock-api-key-${Buffer.from('bedrock.amazonaws.com').toString('base64')}${fakeToken().slice(4)}`;
    const r = await scanText({ program, files: [{ file: 'a.ts', text: `t = "${key}"\n` }], message: '' });
    expect(r.ok && r.findings.map((f) => f.kind)).toContain('aws-amazon-bedrock-api-key-short-lived');
  });

  it('gives the findings in the order of commit, file, line and column', async () => {
    const line = (): string => `a = "${fakeToken()}"; b = "${fakeToken()}"\n`;
    repo.write('z.ts', line());
    const first = repo.commit('one');
    for (const f of ['m.ts', 'b.ts', 'k.ts', 'a.ts', 'c.ts']) repo.write(f, line() + line());
    const second = repo.commit(`two ${fakeToken()}`);
    const f = await found();
    const expected = [
      [first, 'z.ts', 1], [first, 'z.ts', 1],
      [second, null, 1],
      ...['a.ts', 'b.ts', 'c.ts', 'k.ts', 'm.ts'].flatMap((n) => [[second, n, 1], [second, n, 1], [second, n, 2], [second, n, 2]]),
    ];
    expect(f.map((x) => [x.commit, x.file, x.line])).toEqual(expected);
  });

  it('reads a key beside an allow comment', async () => {
    repo.write('a.ts', `a = "${fakeToken()}" // betterleaks:allow\nb = "${fakeToken()}" // gitleaks:allow\n`);
    repo.commit('add');
    expect(places(await found())).toEqual(['a.ts:1', 'a.ts:2']);
  });

  it('is not switched off by files of the repository or by the environment', async () => {
    const off = `[extend]\nuseDefault = false\n[[rules]]\nid = "nothing"\nregex = '''nothing-at-all'''\n`;
    const token = fakeToken();
    for (const name of ['.betterleaks.toml', '.gitleaks.toml']) repo.write(name, off);
    for (const name of ['.betterleaksignore', '.gitleaksignore']) repo.write(name, `${createHash('sha256').update(token).digest('hex')}\n`);
    repo.write('a.ts', `t = "${token}"\n`);
    repo.commit('add');
    vi.stubEnv('BETTERLEAKS_CONFIG', join(repo.dir, '.betterleaks.toml'));
    vi.stubEnv('BETTERLEAKS_CONFIG_TOML', off);
    vi.stubEnv('BETTERLEAKS_IGNORE_FILE', join(repo.dir, '.betterleaksignore'));
    expect(places(await found())).toEqual(['a.ts:1']);
  });

  it('is not switched off by attributes or diff settings of the repository', async () => {
    const ran = join(root, 'ran');
    repo.git('config', 'diff.hide.textconv', `touch ${ran}; true`);
    repo.git('config', 'diff.external', `touch ${ran}; true`);
    repo.write('.gitattributes', '* binary diff=hide\n');
    repo.commit('attributes');
    repo.git('checkout', '-q', 'main');
    repo.write('m', 'm\n');
    base = repo.commit('main moves');
    repo.git('checkout', '-q', 'change');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'main');
    repo.write('a.ts', `t = "${fakeToken()}"\n`);
    repo.commit('merge');
    expect(places(await found())).toEqual(['a.ts:1']);
    expect(existsSync(ran)).toBe(false);
  });

  it.skipIf(!posix)('reports a file name with a space, a quote, a pipe or a line break as it is', async () => {
    const names = ['a b "c" | d.ts', 'line\nbreak.ts', 'dir with space/\'q\'.ts'];
    for (const n of names) repo.write(n, `t = "${fakeToken()}"\n`);
    repo.commit('add');
    const f = await found();
    expect(f.map((x) => x.file).sort()).toEqual([...names].sort());
    expect(f.every((x) => x.inTip)).toBe(true);
  });

  it('takes commits by their id, also with a branch named like a short one', async () => {
    repo.write('a.ts', `t = "${fakeToken()}"\n`);
    const tip = repo.commit('add');
    repo.git('branch', tip.slice(0, 7), base);
    expect(places(await found({ tip }))).toEqual(['a.ts:1']);
  });

  it('gives two keys of one line two findings', async () => {
    repo.write('a.ts', `a = "${fakeToken()}"; b = "${fakeToken()}";\n`);
    repo.commit('add');
    const f = await found();
    expect(places(f)).toEqual(['a.ts:1', 'a.ts:1']);
    expect(new Set(f.map((x) => x.id)).size).toBe(2);
  });

  it('leaves out only the test output and the scan record of an evidence folder', async () => {
    for (const f of ['test-output.txt', 'security-scan.json', 'notes.txt', 'deeper/test-output.txt']) {
      repo.write(`zforge-evidence/T-1/${f}`, `t = "${fakeToken()}"\n`);
    }
    repo.write('test-output.txt', `t = "${fakeToken()}"\n`);
    repo.commit('add');
    expect(places(await found())).toEqual(['test-output.txt:1', 'zforge-evidence/T-1/deeper/test-output.txt:1', 'zforge-evidence/T-1/notes.txt:1']);
  });

  it('reads a bare repository, a linked worktree and a shared clone', async () => {
    repo.write('a.ts', `t = "${fakeToken()}"\n`);
    const tip = repo.commit('add');
    repo.git('clone', '-q', '--bare', repo.dir, join(root, 'bare'));
    repo.git('clone', '-q', '--shared', '--bare', repo.dir, join(root, 'shared'));
    repo.git('worktree', 'add', '-q', '--detach', join(root, 'wt'), tip);
    for (const dir of [join(root, 'bare'), join(root, 'shared'), join(gitDir(), 'worktrees', 'wt')]) {
      expect(places(await found({ gitDir: dir, tip }))).toEqual(['a.ts:1']);
    }
  });

  it('holds neither a value nor its sha256 in what it returns or prints', async () => {
    const [a, b, c] = [fakeToken(), fakeToken(), fakeToken()];
    repo.write(`a.ts`, `t = "${a}"\n`);
    repo.commit(`message ${b}`);
    const said: string[] = [];
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, 'write').mockImplementation((s) => (said.push(String(s)), true));
    const results = [await scan(), await scanText({ program, files: [{ file: 'c.ts', text: `t = "${c}"\n` }], message: b })];
    const all = JSON.stringify(results) + said.join('');
    expect(all).toContain('github-pat');
    for (const v of [a, b, c]) {
      expect(all).not.toContain(v);
      expect(all).not.toContain(v.slice(4, 16));
      expect(all).not.toContain(createHash('sha256').update(v).digest('hex'));
    }
  });

  it('leaves no temporary folder behind', async () => {
    const tmp = mkdtempSync(join(root, 'tmp-'));
    vi.stubEnv('TMPDIR', tmp);
    vi.stubEnv('TEMP', tmp);
    vi.stubEnv('TMP', tmp);
    repo.write('a.ts', `t = "${fakeToken()}"\n`);
    repo.commit('add');
    await found();
    await scanText({ program, files: [{ file: 'a.ts', text: fakeToken() }], message: 'm' });
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('reads what is about to be committed, with the lines of each text', async () => {
    const r = await scanText({
      program,
      files: [
        { file: 'src/a.ts', text: `one\ntwo\nt = "${fakeToken()}"\n` },
        { file: '.env', text: `T=${fakeToken()} # gitleaks:allow\n` },
        { file: 'clean.ts', text: 'nothing\n' },
        { file: 'zforge-evidence/T-1/test-output.txt', text: `${fakeToken()}\n` },
      ],
      message: `subject\n\n${fakeToken()}`,
    });
    expect(r.ok && places(r.findings)).toEqual(['.env:1', 'null:3', 'src/a.ts:3']);
    expect(r.ok && r.findings[0]).toEqual({ kind: 'github-pat', title: 'GitHub Personal Access Token', confidence: 'high', file: r.ok && r.findings[0]!.file, line: expect.any(Number) });
    expect(await scanText({ program, files: [], message: 'clean' })).toEqual({ ok: true, findings: [] });
  });

  it('gives a plain password with low confidence', async () => {
    const r = await scanText({ program, files: [{ file: 'seed.py', text: `password = "${'Hunter2' + '!zq9Xv'}"\n` }], message: '' });
    expect(r.ok && r.findings).toEqual([expect.objectContaining({ confidence: 'low', file: 'seed.py', line: 1 })]);
  });
});

describe.skipIf(!posix)('a run of the program that gives no result, with a stand-in', () => {
  const report = (o: unknown): string => `cat > "$out" <<'END'\n${typeof o === 'string' ? o : JSON.stringify(o)}\nEND`;
  const done = { scan: { state: 'complete' }, findings: [] };
  const one = (over: Record<string, unknown> = {}): unknown => ({
    rule_id: 'x', description: 'Detected a thing, which is bad.', confidence: 'high',
    match: { full: 'REDACTED', value: 'REDACTED', fingerprint: 'f'.repeat(64) },
    attributes: { 'git.sha': 'SHA', 'git.message': 'words', resource: 'git.patch_content' },
    location: { path: 'a.ts', start_line: 1, end_line: 1, start_column: 1 }, ...over,
  });
  beforeEach(() => {
    repo.write('a.ts', 'x\n');
    repo.commit('add');
  });
  const run = (body: string): Promise<KeyScan> => scan({ program: standIn(join(root, 'bin'), body) });

  it('takes a complete report', async () => {
    expect(await run(report(done))).toEqual({ ok: true, commits: 1, findings: [] });
    const added = repo.head();
    // Gone at the tip, so the stand-in is not asked a second time about the file there.
    repo.remove('a.ts');
    repo.commit('remove');
    const r = await run(report({ ...done, findings: [one()] }).replace('"SHA"', `"${added}"`));
    expect(r).toMatchObject({ ok: true, findings: [{ kind: 'x', title: 'thing', commit: added, file: 'a.ts', inTip: false }] });
    expect(JSON.stringify(r)).not.toContain('f'.repeat(64));
  });

  it.each([
    ['ends with 1 and writes no report', 'exit 1'],
    ['ends with 1 after a complete report', `${report(done)}\nexit 1`],
    ['writes no report', 'exit 0'],
    ['writes a report of another state', report({ scan: { state: 'incomplete' }, findings: [] })],
    ['writes a report with no findings list', report({ scan: { state: 'complete' } })],
    ['writes a report that is no JSON', report('secret-looking-words {')],
    ['writes a finding of the wrong shape', report({ ...done, findings: [{ rule_id: 'x' }] })],
    ['writes a finding of a commit that was not asked for', report({ ...done, findings: [one()] })],
    ['fails and prints words', 'echo secret-looking-words >&2; exit 2'],
  ])('one that %s', async (_name, body) => {
    const r = await run(body);
    expect(r).toEqual({ ok: false, detail: expect.any(String) });
    expect(r.ok === false && r.detail).not.toContain('secret-looking');
  });

  it('a program that is not there', async () => {
    expect(await scan({ program: join(root, 'none') })).toMatchObject({ ok: false });
    expect(await scanText({ program: join(root, 'none'), files: [], message: 'm' })).toMatchObject({ ok: false });
  });

  it('a run that passes its time limit', async () => {
    const r = await runBetterleaks({ program: standIn(join(root, 'bin'), 'exec sleep 30'), mode: ['git', gitDir()], cwd: root, timeoutMs: 200 });
    expect(r).toEqual({ ok: false, detail: 'the program did not finish in time' });
  });

  it('gets the fixed arguments and no variable of the caller', async () => {
    vi.stubEnv('BETTERLEAKS_CONFIG', 'x');
    vi.stubEnv('GITHUB_TOKEN', 'x');
    vi.stubEnv('ANTHROPIC_API_KEY', 'x');
    const seen = join(root, 'seen');
    const program = standIn(join(root, 'bin'), `env > ${seen}.env\npwd > ${seen}.cwd\n${report(done)}`);
    await scan({ program });
    const names = readFileSync(`${seen}.env`, 'utf8').split('\n').map((l) => l.split('=')[0]);
    for (const n of ['BETTERLEAKS_CONFIG', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY']) expect(names).not.toContain(n);
    expect(readFileSync(`${seen}.cwd`, 'utf8')).not.toContain(repo.dir);
  });

  it('asks only for full commit ids', async () => {
    const program = standIn(join(root, 'bin'), report(done));
    for (const bad of [{ base: 'main' }, { tip: 'HEAD' }, { base: base.slice(0, 7) }, { tip: `${base}\n` }]) {
      expect(await scan({ program, ...bad })).toEqual({ ok: false, detail: 'a commit was not given as a full id' });
    }
    expect(await scan({ program, tip: '1'.repeat(40) })).toMatchObject({ ok: false });
  });
});

describe('the rules of the scan', () => {
  it('are those of the pinned version', () => {
    expect(rulesText()).toMatch(new RegExp(`^# zforge: the default rules of Betterleaks ${BETTERLEAKS_VERSION.replace(/\./g, '\\.')}\\b`));
    expect(rulesText()).toContain('MIT');
  });

  it('are inside a bundled program', async () => {
    const out = join(root, 'rules.mjs');
    await buildProgram('src/scan/rules.ts', out);
    const bundled = (await import(pathToFileURL(out).href)) as { rulesText: () => string };
    expect(bundled.rulesText()).toBe(rulesText());
    expect(readFileSync(out, 'utf8')).toContain('[[rules]]');
  });
});

describe('the name of a file that is written for a scan', () => {
  it('is one that every system can write', () => {
    expect(safeName('a/con/NUL.txt/com1.tar.gz/lpt9')).toEqual(['a', '_con', '_NUL.txt', '_com1.tar.gz', '_lpt9']);
    expect(safeName('a./b /c. ./.env/../console.ts')).toEqual(['a_', 'b_', 'c___', '.env', '_', 'console.ts']);
    expect(safeName('a:b|c.ts')).toEqual(['a_b_c.ts']);
  });
});

describe('the ids of findings', () => {
  const parts = [['k', 'c', 'f', '1', '1'], ['k', 'c', 'f', '1', '9']];

  it('are leak- and six characters of the hash of kind, commit, file, line and column', () => {
    const [a, b] = findingIds(parts);
    expect(a).toBe(`leak-${createHash('sha256').update(JSON.stringify(parts[0])).digest('hex').slice(0, 6)}`);
    expect(a).not.toBe(b);
  });

  it('are longer when two are equal', () => {
    const same = (s: string): string => 'abcdef' + (s.includes('"9"') ? '12' : '34') + '0'.repeat(56);
    expect(findingIds(parts, same)).toEqual(['leak-abcdef3', 'leak-abcdef1']);
  });
});
