import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { BETTERLEAKS_FILES, BETTERLEAKS_VERSION, ensureBetterleaks, ensureOsv, makeFolders, OSV_FILES, OSV_VERSION, tarProgram, testPrograms } from '../src/scan/tool.js';

const broken = vi.hoisted(() => ({ cleanUp: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const rm: typeof fs.rmSync = (path, options) => {
    if (broken.cleanUp && String(path).includes('.tmp-')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    fs.rmSync(path, options);
  };
  return { ...fs, default: fs, rmSync: rm };
});

const SCRIPT = '#!/bin/sh\necho stand-in\n';
const NAME = 'betterleaks_test.tar.gz';
const posix = process.platform !== 'win32';

let made: string;
let archive: Buffer;
let files: typeof BETTERLEAKS_FILES;
let dir: string;
let root: string;

/** A tar.gz with `member` in it, made with the system's tar. */
function pack(member: string, make: (path: string) => void, args: string[] = []): Buffer {
  const from = mkdtempSync(join(made, 'src-'));
  make(join(from, member));
  writeFileSync(join(from, 'README.md'), 'not the program\n');
  const out = join(from, 'a.tar.gz');
  execFileSync(tarProgram(), ['-czf', 'a.tar.gz', ...args, member, 'README.md'], { cwd: from });
  return readFileSync(out);
}
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const listed = (b: Buffer, program = SCRIPT): typeof BETTERLEAKS_FILES => ({ 'linux-x64': { file: NAME, sha256: sha(b), program: sha(program) } });
const ok = (b: Buffer = archive): Response => new Response(new Uint8Array(b));
const redirect = (to: string): Response => new Response(null, { status: 302, headers: { location: to } });
type Answer = () => Response | Promise<Response>;
/** A fetch that gives the answers in turn (the last one again after that) and remembers what was asked. */
function server(...answers: Answer[]): { fetchImpl: typeof fetch; asked: string[]; inits: RequestInit[] } {
  const asked: string[] = [];
  const inits: RequestInit[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    asked.push(String(url));
    inits.push(init ?? {});
    return answers[Math.min(asked.length, answers.length) - 1]!();
  }) as typeof fetch;
  return { fetchImpl, asked, inits };
}
const install = (s: { fetchImpl: typeof fetch }, over: Partial<Parameters<typeof ensureBetterleaks>[0]> = {}) =>
  ensureBetterleaks({ dir, platform: 'linux', arch: 'x64', files, fetchImpl: s.fetchImpl, ...over });

beforeAll(() => {
  made = mkdtempSync(join(tmpdir(), 'zforge-scan-made-'));
  archive = pack('betterleaks', (p) => writeFileSync(p, SCRIPT));
  files = listed(archive);
});
afterAll(() => rmSync(made, { recursive: true, force: true }));
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zforge-scan-'));
  dir = join(root, 'tools', 'scan');
});
afterEach(() => {
  broken.cleanUp = false;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('ensureBetterleaks', () => {
  it('downloads the release file, checks it and gives the path of the program', async () => {
    const s = server(() => ok());
    const r = await install(s);
    const path = join(dir, `betterleaks-${BETTERLEAKS_VERSION}`, 'betterleaks');
    expect(r).toEqual({ ok: true, path });
    expect(s.asked).toEqual([`https://github.com/betterleaks/betterleaks/releases/download/v${BETTERLEAKS_VERSION}/${NAME}`]);
    expect(s.inits[0]?.redirect).toBe('manual');
    expect(s.inits[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(readFileSync(path, 'utf8')).toBe(SCRIPT);
    expect(readdirSync(dir)).toEqual([`betterleaks-${BETTERLEAKS_VERSION}`]);
    expect(readdirSync(dirname(path))).toEqual(['betterleaks']);
  });

  it.runIf(posix)('leaves the program and the folders it made open to other users, writable for the owner only', async () => {
    const before = process.umask(0o077);
    try {
      const r = await install(server(() => ok()));
      if (!r.ok) throw new Error(r.detail);
      expect(execFileSync(r.path, { encoding: 'utf8' })).toBe('stand-in\n');
      for (const p of [r.path, dirname(r.path), dir, dirname(dir)]) expect(statSync(p).mode & 0o777, p).toBe(0o755);
    } finally {
      process.umask(before);
    }
  });

  it('a wrong sum is checksum, is not tried again and leaves nothing behind', async () => {
    const s = server(() => ok(Buffer.from('something else')));
    const r = await install(s);
    expect(r).toMatchObject({ ok: false, why: 'checksum' });
    expect(s.asked).toHaveLength(1);
    expect(readdirSync(root)).toEqual([]);
  });

  it.each<[string, Answer]>([
    ['a status', () => new Response('no', { status: 503 })],
    ['a network error', () => Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) }))],
    ['a body that is cut off', () => new Response(new ReadableStream({ start: (c) => c.error(new Error('terminated')) }))],
  ])('tries a failed download (%s) once more', async (_what, fail) => {
    const s = server(fail, () => ok());
    expect((await install(s)).ok).toBe(true);
    expect(s.asked).toHaveLength(2);
  });

  it('two failed downloads are download, with the host and the status only', async () => {
    const s = server(() => redirect('https://release-assets.githubusercontent.com/f?sig=abc'), () => new Response('secret page', { status: 403 }), () => redirect('https://release-assets.githubusercontent.com/f?sig=abc'), () => new Response('secret page', { status: 403 }));
    expect(await install(s)).toEqual({ ok: false, why: 'download', detail: 'release-assets.githubusercontent.com: status 403' });
    expect(s.asked).toHaveLength(4);
    expect(readdirSync(root)).toEqual([]);
  });

  it('names the reason of a network error, not its text', async () => {
    const s = server(() => Promise.reject(new TypeError('fetch failed https://x/?t=1', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) })));
    expect(await install(s)).toEqual({ ok: false, why: 'download', detail: 'github.com: ENOTFOUND' });
  });

  it('follows redirects to the hosts of GitHub, also relative ones', async () => {
    const s = server(() => redirect('/other'), () => redirect('https://objects.githubusercontent.com/f'), () => ok());
    expect((await install(s)).ok).toBe(true);
    expect(s.asked.slice(1)).toEqual(['https://github.com/other', 'https://objects.githubusercontent.com/f']);
  });

  it.each([
    ['http://github.com/f', 'github.com'],
    ['https://example.com/f', 'example.com'],
    ['https://githubusercontent.com.example.com/f', 'githubusercontent.com.example.com'],
    ['https://evilgithubusercontent.com/f', 'evilgithubusercontent.com'],
    ['https://github.com:8443/f', 'github.com:8443'],
  ])('does not follow a redirect to %s', async (to, host) => {
    const s = server(() => redirect(to));
    expect(await install(s)).toEqual({ ok: false, why: 'download', detail: `${host}: not an https address of GitHub` });
    expect(s.asked.every((u) => u.startsWith('https://github.com/betterleaks/'))).toBe(true);
  });

  it('gives up on redirects that go round', async () => {
    const s = server(() => redirect('https://github.com/again'));
    expect(await install(s)).toEqual({ ok: false, why: 'download', detail: 'github.com: too many redirects' });
    expect(s.asked.length).toBeLessThanOrEqual(12);
  });

  it('a computer for which there is no program is no-program', async () => {
    for (const [platform, arch] of [['sunos', 'x64'], ['linux', 'ia32'], ['constructor', '']]) {
      const s = server(() => ok());
      expect(await install(s, { platform: platform!, arch: arch! })).toEqual({ ok: false, why: 'no-program', detail: `no program for ${platform}-${arch}` });
      expect(s.asked).toEqual([]);
    }
  });

  it('a program that is there is not downloaded again', async () => {
    const s = server(() => ok());
    const first = await install(s);
    expect(await install(s)).toEqual(first);
    expect(s.asked).toHaveLength(1);
  });

  it.runIf(posix)('a link in the place of the program is not taken for it', async () => {
    const path = join(dir, `betterleaks-${BETTERLEAKS_VERSION}`, 'betterleaks');
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync('/bin/sh', path);
    const s = server(() => ok());
    expect(await install(s)).toEqual({ ok: true, path });
    expect(s.asked).toHaveLength(1);
    expect(readFileSync(path, 'utf8')).toBe(SCRIPT);
  });

  const installed = (): string => join(dir, `betterleaks-${BETTERLEAKS_VERSION}`, 'betterleaks');

  it.runIf(posix)('a program that was changed since its install is installed again', async () => {
    mkdirSync(dirname(installed()), { recursive: true });
    writeFileSync(installed(), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const s = server(() => ok());
    expect((await install(s)).ok).toBe(true);
    expect(s.asked).toHaveLength(1);
    expect(readFileSync(installed(), 'utf8')).toBe(SCRIPT);
  });

  it('a program in the archive that is not the pinned one is checksum', async () => {
    expect(await install(server(() => ok()), { files: listed(archive, 'another program') })).toEqual({ ok: false, why: 'checksum', detail: 'the installed program does not have the pinned sha256' });
  });

  it('a folder in the place of the program is unpack', async () => {
    mkdirSync(installed(), { recursive: true });
    expect(await install(server(() => ok()))).toMatchObject({ ok: false, why: 'unpack' });
    expect(readdirSync(dir)).toEqual([`betterleaks-${BETTERLEAKS_VERSION}`]);
  });

  it.runIf(posix)('a program folder that is a link is not taken', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'betterleaks'), 'not ours', { mode: 0o755 });
    mkdirSync(dir, { recursive: true });
    symlinkSync(elsewhere, dirname(installed()));
    expect(await install(server(() => ok()))).toEqual({ ok: false, why: 'unpack', detail: 'the program folder is a link' });
    expect(readFileSync(join(elsewhere, 'betterleaks'), 'utf8')).toBe('not ours');
    expect(lstatSync(dirname(installed())).isSymbolicLink()).toBe(true);
  });

  it.runIf(posix)('a program without its execute bit is installed again', async () => {
    mkdirSync(dirname(installed()), { recursive: true });
    writeFileSync(installed(), 'half', { mode: 0o644 });
    const s = server(() => ok());
    expect((await install(s)).ok).toBe(true);
    expect(s.asked).toHaveLength(1);
    expect(statSync(installed()).mode & 0o777).toBe(0o755);
    expect(readFileSync(installed(), 'utf8')).toBe(SCRIPT);
  });

  it.runIf(process.platform === 'linux' && process.getuid?.() === 0)('as root, the program is root\'s and not the account recorded in the archive', async () => {
    const b = pack('betterleaks', (p) => writeFileSync(p, SCRIPT), ['--owner=12345', '--group=12345']);
    const r = await install(server(() => ok(b)), { files: listed(b) });
    if (!r.ok) throw new Error(r.detail);
    expect([statSync(r.path).uid, statSync(r.path).gid]).toEqual([0, process.getgid?.()]);
  });

  it('a temporary folder that cannot be removed does not fail a good install', async () => {
    broken.cleanUp = true;
    expect(await install(server(() => ok()))).toEqual({ ok: true, path: installed() });
  });

  it('a temporary folder that cannot be removed does not hide why unpacking failed', async () => {
    broken.cleanUp = true;
    const b = Buffer.from('not an archive');
    // GNU tar ends with 2, bsdtar with 1.
    expect(await install(server(() => ok(b)), { files: listed(b) })).toEqual({ ok: false, why: 'unpack', detail: expect.stringMatching(/^tar ended with [12]$/) });
  });

  it.runIf(posix)('gives tar no options and no secrets of the environment', async () => {
    const bin = join(root, 'bin');
    const seen = join(root, 'seen');
    const real = execFileSync('sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
    mkdirSync(bin);
    writeFileSync(join(bin, 'tar'), `#!/bin/sh\nenv > '${seen}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
    vi.stubEnv('TAR_OPTIONS', '--no-such-option');
    vi.stubEnv('GH_TOKEN', 'not-for-tar');
    expect((await install(server(() => ok()))).ok).toBe(true);
    const env = readFileSync(seen, 'utf8');
    expect(env).toContain('PATH=');
    expect(env).not.toMatch(/TAR_OPTIONS|GH_TOKEN|not-for-tar/);
  });

  it.runIf(posix)('says that tar is missing', async () => {
    vi.stubEnv('PATH', root);
    expect(await install(server(() => ok()))).toEqual({ ok: false, why: 'unpack', detail: 'tar was not found' });
  });

  it('does not look for a parent without end when the drive is not there', () => {
    expect(() => makeFolders(dir, () => false)).toThrow('the drive or root of the folder does not exist');
  });

  it('two installs at the same time both end well', async () => {
    const s = server(() => ok());
    const [a, b] = await Promise.all([install(s), install(s)]);
    expect(a).toEqual(b);
    expect(a.ok).toBe(true);
    expect(readdirSync(dir)).toEqual([`betterleaks-${BETTERLEAKS_VERSION}`]);
  });

  it('takes betterleaks.exe for Windows', async () => {
    const b = pack('betterleaks.exe', (p) => writeFileSync(p, 'MZ'));
    const r = await install(server(() => ok(b)), { platform: 'win32', files: { 'win32-x64': { file: 'w.zip', sha256: sha(b), program: sha('MZ') } } });
    expect(r).toEqual({ ok: true, path: join(dir, `betterleaks-${BETTERLEAKS_VERSION}`, 'betterleaks.exe') });
  });

  it.each<[string, () => Buffer]>([
    ['is not an archive', () => Buffer.from('not an archive')],
    ['has no program in it', () => pack('other', (p) => writeFileSync(p, SCRIPT))],
  ])('a file with the right sum that %s is unpack and leaves nothing behind', async (_what, make) => {
    const b = make();
    const r = await install(server(() => ok(b)), { files: listed(b) });
    expect(r).toMatchObject({ ok: false, why: 'unpack' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it.runIf(posix)('a program that is a link in the archive is unpack', async () => {
    const b = pack('betterleaks', (p) => symlinkSync('README.md', p));
    expect(await install(server(() => ok(b)), { files: listed(b) })).toMatchObject({ ok: false, why: 'unpack' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it.runIf(posix && process.getuid?.() !== 0)('a folder that cannot be written is told, not thrown', async () => {
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500);
    try {
      expect(await install(server(() => ok()))).toEqual({ ok: false, why: 'unpack', detail: 'EACCES' });
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('a folder that is a file is told, not thrown', async () => {
    writeFileSync(join(root, 'file'), '');
    expect(await install(server(() => ok()), { dir: join(root, 'file') })).toMatchObject({ ok: false, why: 'unpack' });
  });
});

describe('tarProgram', () => {
  it("is Windows' own tar on Windows", () => {
    expect(tarProgram('win32', { SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\tar.exe');
    expect(tarProgram('win32', {})).toBe('C:\\Windows\\System32\\tar.exe');
    expect(tarProgram('linux', {})).toBe('tar');
  });
});

describe('the pinned release', () => {
  it('has a program for each computer of the plan, with a sha256', () => {
    expect(Object.keys(BETTERLEAKS_FILES).sort()).toEqual(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
    for (const [k, f] of Object.entries(BETTERLEAKS_FILES)) {
      expect(f.sha256, k).toMatch(/^[0-9a-f]{64}$/);
      expect(f.program, k).toMatch(/^[0-9a-f]{64}$/);
      expect(f.file, k).toBe(`betterleaks_${BETTERLEAKS_VERSION}_${k.replace('win32', 'windows').replace('-', '_')}.${k.startsWith('win32') ? 'zip' : 'tar.gz'}`);
    }
  });
  it('is the version that third-party.json records', () => {
    const list = JSON.parse(readFileSync(resolve('third-party.json'), 'utf8')) as { name: string; version: string; license: string }[];
    expect(list.filter((e) => e.name === 'betterleaks')).toEqual([expect.objectContaining({ version: BETTERLEAKS_VERSION, license: 'MIT' })]);
  });
});

describe('ensureOsv', () => {
  const PROGRAM = '#!/bin/sh\necho osv stand-in\n';
  const osvFiles = { 'linux-x64': { file: 'osv-scanner_linux_amd64', sha256: sha(PROGRAM) } };
  const get = (s: { fetchImpl: typeof fetch }, over: Partial<Parameters<typeof ensureOsv>[0]> = {}) =>
    ensureOsv({ dir, platform: 'linux', arch: 'x64', files: osvFiles, fetchImpl: s.fetchImpl, ...over });
  const answer = (text = PROGRAM): Response => ok(Buffer.from(text));
  const installed = (): string => join(dir, `osv-scanner-${OSV_VERSION}`, 'osv-scanner');

  it('downloads the program, checks it and gives its path; it is not downloaded again', async () => {
    const s = server(() => answer());
    expect(await get(s)).toEqual({ ok: true, path: installed() });
    expect(s.asked).toEqual([`https://github.com/google/osv-scanner/releases/download/v${OSV_VERSION}/osv-scanner_linux_amd64`]);
    expect(readFileSync(installed(), 'utf8')).toBe(PROGRAM);
    if (posix) expect(statSync(installed()).mode & 0o777).toBe(0o755);
    expect(readdirSync(dir)).toEqual([`osv-scanner-${OSV_VERSION}`]);
    expect(await get(s)).toEqual({ ok: true, path: installed() });
    expect(s.asked).toHaveLength(1);
  });

  it('a wrong sum is checksum and leaves nothing behind', async () => {
    const s = server(() => answer('something else'));
    expect(await get(s)).toEqual({ ok: false, why: 'checksum', detail: 'osv-scanner_linux_amd64 does not have the pinned sha256' });
    expect(s.asked).toHaveLength(1);
    expect(readdirSync(root)).toEqual([]);
  });

  it('tries a failed download once more, and says download after two', async () => {
    const s = server(() => new Response('no', { status: 503 }), () => answer());
    expect((await get(s)).ok).toBe(true);
    expect(s.asked).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
    expect(await get(server(() => new Response('no', { status: 503 })))).toEqual({ ok: false, why: 'download', detail: 'github.com: status 503' });
  });

  it('a computer for which there is no program is no-program', async () => {
    const s = server(() => answer());
    expect(await get(s, { platform: 'sunos' })).toEqual({ ok: false, why: 'no-program', detail: 'no program for sunos-x64' });
    expect(s.asked).toEqual([]);
  });

  it('a program that was changed on disk is installed again', async () => {
    mkdirSync(dirname(installed()), { recursive: true });
    writeFileSync(installed(), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const s = server(() => answer());
    expect((await get(s)).ok).toBe(true);
    expect(s.asked).toHaveLength(1);
    expect(readFileSync(installed(), 'utf8')).toBe(PROGRAM);
  });

  it('takes osv-scanner.exe for Windows', async () => {
    const r = await get(server(() => answer('MZ')), { platform: 'win32', files: { 'win32-x64': { file: 'w.exe', sha256: sha('MZ') } } });
    expect(r).toEqual({ ok: true, path: join(dir, `osv-scanner-${OSV_VERSION}`, 'osv-scanner.exe') });
  });

  it('has a program for each computer of the plan, and third-party.json records the version', () => {
    expect(Object.keys(OSV_FILES).sort()).toEqual(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
    for (const [k, f] of Object.entries(OSV_FILES)) {
      expect(f.sha256, k).toMatch(/^[0-9a-f]{64}$/);
      expect(f.file, k).toBe(`osv-scanner_${k.replace('win32', 'windows').replace('x64', 'amd64').replace('-', '_')}${k.startsWith('win32') ? '.exe' : ''}`);
    }
    const list = JSON.parse(readFileSync(resolve('third-party.json'), 'utf8')) as { name: string; version: string; license: string }[];
    expect(list.filter((e) => e.name === 'osv-scanner')).toEqual([expect.objectContaining({ version: OSV_VERSION, license: 'Apache-2.0' })]);
  });
});

describe('zforge scan install', () => {
  const run = async (args: string[]) => {
    let out = '';
    let err = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
    const code = await main(['scan', 'install', ...args]);
    vi.restoreAllMocks();
    return { code, out, err };
  };
  const here = `${process.platform}-${process.arch}`;

  it.runIf(here in BETTERLEAKS_FILES)('prints the path of the program', async () => {
    testPrograms.add(sha(SCRIPT));
    const path = join(dir, `betterleaks-${BETTERLEAKS_VERSION}`, posix ? 'betterleaks' : 'betterleaks.exe');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, SCRIPT, { mode: 0o755 });
    vi.stubGlobal('fetch', () => Promise.reject(new Error('no download is wanted')));
    expect(await run(['--dir', dir])).toEqual({ code: 0, out: `${path}\n`, err: '' });
  });

  it.runIf(here in BETTERLEAKS_FILES)('exits 1 with one line when it fails', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 403 }));
    expect(await run(['--dir', dir])).toEqual({ code: 1, out: '', err: 'Betterleaks was not installed (download): github.com: status 403\n' });
  });

  it('needs --dir', async () => {
    expect((await run([])).code).toBe(2);
  });

  it.runIf(here in OSV_FILES)('--tool osv installs the other program', async () => {
    testPrograms.add(sha(SCRIPT));
    const path = join(dir, `osv-scanner-${OSV_VERSION}`, posix ? 'osv-scanner' : 'osv-scanner.exe');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, SCRIPT, { mode: 0o755 });
    vi.stubGlobal('fetch', () => Promise.reject(new Error('no download is wanted')));
    expect(await run(['--dir', dir, '--tool', 'osv'])).toEqual({ code: 0, out: `${path}\n`, err: '' });
    vi.stubGlobal('fetch', async () => new Response(null, { status: 403 }));
    expect(await run(['--dir', join(dir, 'other'), '--tool', 'osv'])).toEqual({ code: 1, out: '', err: 'OSV-Scanner was not installed (download): github.com: status 403\n' });
  });

  it('knows no other tool, and --github-env is for Betterleaks only', async () => {
    expect((await run(['--dir', dir, '--tool', 'x'])).code).toBe(2);
    expect((await run(['--dir', dir, '--tool', 'osv', '--github-env'])).code).toBe(2);
  });
});
