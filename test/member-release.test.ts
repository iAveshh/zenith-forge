import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnRunner } from '../src/cli/runner.js';
import type { Runner } from '../src/member/project.js';
import { ZFORGE_REPO, fetchRelease, newestRelease, releasesBetween, runRelease } from '../src/member/release.js';
import { ZFORGE_VERSION } from '../src/version.js';
import { buildCli, buildMember } from '../scripts/bundle.mjs';

let root: string;
/** The member's program, built: the parent in the tests that need a real process. */
let member: string;
const before = { ...process.env };

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'member-release-')));
  member = join(root, 'zforge-member.mjs');
  await buildMember(member);
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
  Object.assign(process.env, before);
  vi.restoreAllMocks();
});

/** Versions newer than this one, so that a new version never breaks these tests. */
const [major, minor] = ZFORGE_VERSION.split('.').map(Number) as [number, number];
const NEWER = `${major}.${minor + 1}.0`;
const NEWER_RE = NEWER.replaceAll('.', '\\.');
const OTHER = `${major}.${minor + 2}.0`;

/** A started program that records how it was started and exits 7. */
const RECORDER = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), handedOver: process.env.ZFORGE_HANDED_OVER ?? null }));
process.exitCode = 7;
`;

/** A gh that serves releases from folders next to it, and a project `o/r` from `project.json`; \`mode.json\` changes it. */
const GH = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dir = path.dirname(__dirname);
const args = process.argv.slice(2);
const read = (f, or) => (fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f))) : or);
const mode = read('mode.json', {});
fs.appendFileSync(path.join(dir, 'calls'), JSON.stringify(args) + '\\n');
fs.appendFileSync(path.join(dir, 'hosts'), (process.env.GH_HOST ?? '') + '\\n');
const answer = (o, code = 0) => { process.exitCode = code; process.stdout.write(JSON.stringify(o)); };
const missing = () => answer({ message: 'Not Found', status: '404' }, 1);
const hang = () => { fs.writeFileSync(path.join(dir, 'hanging'), 'x'); setInterval(() => {}, 1000); };
(() => {
if (args[0] === 'attestation') {
  if (args[2] === '--help') {
    if (mode.noAttestation) { process.stderr.write('unknown command "attestation" for "gh"'); return (process.exitCode = 1); }
    return process.stdout.write('FLAGS\\n  -R, --repo string\\n      --signer-workflow string\\n      --source-ref string\\n' + (mode.noBundle ? '' : '  -b, --bundle string\\n') + (mode.oldFlags ? '' : '      --deny-self-hosted-runners\\n'));
  }
  fs.writeFileSync(path.join(dir, 'verified'), crypto.createHash('sha256').update(fs.readFileSync(args[2])).digest('hex'));
  const at = args.indexOf('--bundle');
  if (at > 0) fs.writeFileSync(path.join(dir, 'bundle'), JSON.stringify({ path: args[at + 1], text: fs.readFileSync(args[at + 1], 'utf8') }));
  // Something changes the file after it was checked.
  if (mode.swap) fs.copyFileSync(mode.swap, args[2]);
  return (process.exitCode = mode.badAttestation ? 1 : 0);
}
if (args[0] === 'release') {
  if (mode.hang) return hang();
  if (mode.noDownload) return (process.exitCode = 1);
  const from = path.join(dir, 'releases', args[2]);
  const to = args[args.indexOf('--dir') + 1];
  for (const name of args.filter((a, i) => args[i - 1] === '--pattern')) if (fs.existsSync(path.join(from, name))) fs.copyFileSync(path.join(from, name), path.join(to, name));
  return;
}
if (mode.offline) { process.stderr.write('error connecting to api.github.com'); return (process.exitCode = 1); }
const url = args[1];
if (url.startsWith('repos/o/r')) {
  const files = read('project.json', {});
  const id = (s) => crypto.createHash('sha1').update(s).digest('hex');
  const rest = url.slice('repos/o/r'.length + 1);
  if (rest === '') return answer({ default_branch: 'main' });
  if (rest === 'branches/main') return answer({ commit: { sha: id('') } });
  const [, kind, sha] = rest.split('/');
  const below = (p) => Object.keys(files).filter((f) => f.startsWith(p)).map((f) => f.slice(p.length));
  const dirs = [''].concat(Object.keys(files).flatMap((f) => f.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/') + '/')));
  if (kind === 'trees') {
    const p = dirs.find((d) => id(d) === sha);
    const names = [...new Set(below(p).map((f) => f.split('/')[0]))];
    return answer({ tree: names.map((n) => (files[p + n] === undefined ? { path: n, type: 'tree', mode: '040000', sha: id(p + n + '/') } : { path: n, type: 'blob', mode: '100644', sha: id('blob ' + p + n) })) });
  }
  const file = Object.keys(files).find((f) => id('blob ' + f) === sha);
  return answer({ encoding: 'base64', content: Buffer.from(files[file]).toString('base64') });
}
const releases = fs.existsSync(path.join(dir, 'releases')) ? fs.readdirSync(path.join(dir, 'releases')) : [];
if (url === 'repos/${'iAveshh/zenith-forge'}') return mode.noAccess ? missing() : answer({ default_branch: 'main' });
if (mode.noAccess) return missing();
if (url.includes('/releases?')) { const page = Number(/&page=(\\d+)/.exec(url)?.[1] ?? 1); return answer((mode.list ?? []).slice((page - 1) * 100, page * 100)); }
const m = /releases\\/tags\\/(.+)$/.exec(url);
return m && releases.includes(m[1]) ? answer({ tag_name: m[1], assets: fs.readdirSync(path.join(dir, 'releases', m[1])).concat(mode.listed ?? []).map((name) => ({ name })) }) : missing();
})();
`;

interface Scene {
  dir: string;
  temp: string;
  record: string;
  mode: (o: Record<string, unknown>) => void;
  calls: () => string[][];
  /** GH_HOST of each call of gh. */
  hosts: () => string[];
  /** The files of release v<version> from the package file given; `sum` replaces the sha256 file. */
  release: (version: string, tarball: Buffer, sum?: string | null) => void;
  /** Adds the signed file of release v<version>, as releases from 2.4.1 on have it. */
  signed: (version: string, text?: string) => void;
}

function scene(): Scene {
  const dir = mkdtempSync(join(root, 's-'));
  const bin = join(dir, 'bin');
  const temp = join(dir, 'tmp');
  for (const d of [bin, temp]) mkdirSync(d);
  writeFileSync(join(bin, 'gh'), GH);
  chmodSync(join(bin, 'gh'), 0o755);
  const record = join(dir, 'record');
  Object.assign(process.env, { PATH: `${bin}:${before['PATH']}`, TMPDIR: temp, RECORD: record, NODE_DISABLE_COMPILE_CACHE: '1' });
  delete process.env['ZFORGE_HANDED_OVER'];
  return {
    dir, temp, record,
    mode: (o) => writeFileSync(join(dir, 'mode.json'), JSON.stringify(o)),
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : []),
    hosts: () => readFileSync(join(dir, 'hosts'), 'utf8').trimEnd().split('\n'),
    release: (version, tarball, sum) => {
      const at = join(dir, 'releases', `v${version}`);
      mkdirSync(at, { recursive: true });
      const name = `zenith-forge-${version}.tgz`;
      writeFileSync(join(at, name), tarball);
      if (sum !== null) writeFileSync(join(at, `${name}.sha256`), sum ?? `${createHash('sha256').update(tarball).digest('hex')}  ${name}\n`);
    },
    signed: (version, text = '{"mediaType":"m"}\n') => writeFileSync(join(dir, 'releases', `v${version}`, `zenith-forge-${version}.tgz.sigstore.json`), text),
  };
}

/** A package file made by `npm pack`, whose `zforge` is `program`. */
function pack(version: string, program = RECORDER): Buffer {
  const dir = mkdtempSync(join(root, 'p-'));
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'zenith-forge', version, type: 'module', files: ['dist'], bin: { zforge: 'dist/zforge-member.mjs' } }));
  writeFileSync(join(dir, 'dist', 'zforge-member.mjs'), program);
  const r = spawnSync('npm', ['pack', '--ignore-scripts', '--pack-destination', dir], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return readFileSync(join(dir, `zenith-forge-${version}.tgz`));
}

/** A tar file with one entry per name, written by hand: npm and tar will not make these. */
function crafted(entries: { name: string; type?: string; link?: string; text?: string; prefix?: string }[]): Buffer {
  const blocks = entries.flatMap((e) => {
    const h = Buffer.alloc(512);
    const body = Buffer.from(e.text ?? '');
    const field = (at: number, s: string): void => void h.write(s, at);
    field(0, e.name);
    field(100, '0000644\0');
    field(108, '0000000\0');
    field(116, '0000000\0');
    field(124, `${body.length.toString(8).padStart(11, '0')}\0`);
    field(136, '00000000000\0');
    field(156, e.type ?? '0');
    field(157, e.link ?? '');
    field(257, 'ustar\x0000');
    field(345, e.prefix ?? '');
    field(148, ' '.repeat(8));
    field(148, `${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `);
    return [h, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

/** spawnRunner, keeping each call and looking at the folder when the attestation is asked for. */
function watched(): { run: Runner; calls: string[][]; modes: number[] } {
  const calls: string[][] = [];
  const modes: number[] = [];
  return {
    calls, modes,
    run: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === 'attestation' && args[2] !== '--help') modes.push(statSync(dirname(args[2]!)).mode & 0o777);
      return spawnRunner(cmd, args);
    },
  };
}
/** The programs that were called. */
const programs = (calls: string[][]): string[] => [...new Set(calls.map((c) => c[0]!))];

describe('runRelease', () => {
  it('checks the release, starts it with the arguments given in the folder given, gives its exit code back, and removes its folder', async () => {
    const s = scene();
    s.release(NEWER, pack(NEWER));
    const w = watched();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const cwd = realpathSync(mkdtempSync(join(s.dir, 'cwd-')));
    const argv = ['update', '--repo', 'o/r', '--replace', '.zforge/prelude.sh', '--owner', '@a', '--allow-older', '--yes', '--dry-run'];
    expect(await runRelease(NEWER, argv, cwd, w.run)).toBe(7);
    expect(JSON.parse(readFileSync(s.record, 'utf8'))).toEqual({ argv, cwd, handedOver: '1' });
    expect(readdirSync(s.temp)).toEqual([]);
    expect(w.modes).toEqual([0o700]);
    const verify = s.calls().find((c) => c[0] === 'attestation' && c[2] !== '--help')!;
    expect(verify.slice(0, 2)).toEqual(['attestation', 'verify']);
    expect(verify[2]).toMatch(new RegExp(`/zenith-forge-${NEWER_RE}\\.tgz$`));
    expect(verify.slice(3)).toEqual([
      '--repo', ZFORGE_REPO,
      '--signer-workflow', `${ZFORGE_REPO}/.github/workflows/release.yml`,
      '--source-ref', `refs/tags/v${NEWER}`,
      '--deny-self-hosted-runners',
    ]);
    const download = s.calls().find((c) => c[0] === 'release')!;
    expect(download.slice(0, 7)).toEqual(['release', 'download', `v${NEWER}`, '--repo', ZFORGE_REPO, '--pattern', `zenith-forge-${NEWER}.tgz`]);
    expect(download.slice(7, 10)).toEqual(['--pattern', `zenith-forge-${NEWER}.tgz.sha256`, '--dir']);
  });

  it('a program that was started for this never does it again', async () => {
    const s = scene();
    process.env['ZFORGE_HANDED_OVER'] = '1';
    const w = watched();
    await expect(runRelease(NEWER, [], s.dir, w.run)).rejects.toThrow(new RegExp(`^this is zforge ${ZFORGE_VERSION}, and ZFORGE_HANDED_OVER=1 says it was already started to do this for zforge ${NEWER_RE}, which it is not: run \`gh release download v${NEWER_RE} --repo iAveshh/zenith-forge --pattern zenith-forge-${NEWER_RE}\\.tgz --dir \\.\\./zforge-${NEWER_RE}\`; when that worked, run \`npm install -g \\.\\./zforge-${NEWER_RE}/zenith-forge-${NEWER_RE}\\.tgz\`, then run this again \\(if you set ZFORGE_HANDED_OVER yourself, unset it\\)$`));
    expect(w.calls).toEqual([]);
  });
});

/** Refused: nothing unpacked, nothing started, no folder left. */
async function refused(s: Scene, version: string, message: RegExp): Promise<void> {
  const w = watched();
  await expect(fetchRelease(version, w.run)).rejects.toThrow(message);
  expect(programs(w.calls).filter((p) => p !== 'gh'), 'programs').toEqual([]);
  expect(existsSync(s.record)).toBe(false);
  expect(readdirSync(s.temp), 'temporary folders').toEqual([]);
}

describe('fetchRelease', () => {
  it('gives the program of the release, in a folder that only this user can read, until remove()', async () => {
    const s = scene();
    s.release(NEWER, pack(NEWER));
    const r = await fetchRelease(NEWER, spawnRunner);
    expect(r.entry.startsWith(s.temp)).toBe(true);
    expect(r.entry).toMatch(/\/package\/dist\/zforge-member\.mjs$/);
    expect(readFileSync(r.entry, 'utf8')).toBe(RECORDER);
    expect(statSync(join(s.temp, readdirSync(s.temp)[0]!)).mode & 0o777).toBe(0o700);
    r.remove();
    expect(readdirSync(s.temp)).toEqual([]);
    expect(process.listenerCount('SIGTERM')).toBe(0);
  });

  it.each(['01.5.0', '1.03.0', '1.3', 'v1.5.0', '1.5.0-rc.1', '1.5.0 ', '../1.5.0', ''])('refuses the version %j before any call', async (v) => {
    const s = scene();
    const w = watched();
    await expect(fetchRelease(v, w.run)).rejects.toThrow(/^a version is written X\.Y\.Z, such as 2\.0\.1$/);
    expect(w.calls).toEqual([]);
    expect(readdirSync(s.temp)).toEqual([]);
  });

  const good = (): Buffer => pack(NEWER);
  const sum = (hash: string, name = `zenith-forge-${NEWER}.tgz`): string => `${hash}  ${name}\n`;
  it.each([
    ['the sha256 differs', (s: Scene) => s.release(NEWER, good(), sum('0'.repeat(64))), new RegExp(`^zenith-forge-${NEWER_RE}\\.tgz does not have the sha256 of release v${NEWER_RE}, so nothing of it was run$`)],
    ['the sha256 file names another file', (s: Scene) => { const t = good(); s.release(NEWER, t, sum(createHash('sha256').update(t).digest('hex'), 'other.tgz')); }, /does not have the sha256/],
    ['the sha256 file has a second line', (s: Scene) => { const t = good(); const hash = createHash('sha256').update(t).digest('hex'); s.release(NEWER, t, sum(hash) + sum('0'.repeat(64))); }, /does not have the sha256/],
    ['the sha256 file is missing', (s: Scene) => s.release(NEWER, good(), null), new RegExp(`^release v${NEWER_RE} has no file zenith-forge-${NEWER_RE}\\.tgz\\.sha256, so nothing of it was run$`)],
    ['the package file is missing', (s: Scene) => { s.release(NEWER, good()); rmSync(join(s.dir, `releases/v${NEWER}/zenith-forge-${NEWER}.tgz`)); }, new RegExp(`^release v${NEWER_RE} has no file zenith-forge-${NEWER_RE}\\.tgz, so`)],
    ['the attestation fails', (s: Scene) => { s.release(NEWER, good()); s.mode({ badAttestation: true }); }, new RegExp(`^gh could not confirm that the release workflow of iAveshh/zenith-forge built zenith-forge-${NEWER_RE}\\.tgz, so nothing of it was run\\. Releases up to 2\\.4\\.0 have their proof only at GitHub, which a private repository may not serve: update to 2\\.4\\.1 or later$`)],
    ['this gh has no attestation command', (s: Scene) => { s.release(NEWER, good()); s.mode({ noAttestation: true }); }, /^your gh cannot check where a release comes from, so nothing was downloaded: update gh: https:\/\/cli\.github\.com$/],
    ['this gh has not the flags', (s: Scene) => { s.release(NEWER, good()); s.mode({ oldFlags: true }); }, /update gh: https:\/\/cli\.github\.com$/],
    ['the release does not exist', (s: Scene) => s.release('1.2.0', good()), new RegExp(`^there is no release v${NEWER_RE} of iAveshh/zenith-forge$`)],
    ['the login has no access', (s: Scene) => { s.release(NEWER, good()); s.mode({ noAccess: true }); }, /^your login cannot read iAveshh\/zenith-forge, where the releases are: ask for access to it$/],
    ['there is no network', (s: Scene) => s.mode({ offline: true }), /^could not read iAveshh\/zenith-forge with gh: no answer from GitHub, check your network$/],
    ['the download fails', (s: Scene) => { s.release(NEWER, good()); s.mode({ noDownload: true }); }, new RegExp(`^could not download release v${NEWER_RE} of iAveshh/zenith-forge: check your network and run this again$`)],
    ['gh is not installed', (_s: Scene) => { process.env['ZFORGE_GH'] = '/nowhere/gh'; }, /^the GitHub command line \(gh\) is not installed: https:\/\/cli\.github\.com$/],
  ] as const)('refuses when %s', async (_name, set, message) => {
    const s = scene();
    set(s);
    await refused(s, NEWER, message);
  }, 30_000);

  it('refuses a package that names another version', async () => {
    const s = scene();
    s.release(NEWER, pack(OTHER));
    const w = watched();
    await expect(fetchRelease(NEWER, w.run)).rejects.toThrow(new RegExp(`^zenith-forge-${NEWER_RE}\\.tgz does not hold zforge ${NEWER_RE}, so nothing of it was run$`));
    expect(existsSync(s.record)).toBe(false);
    expect(readdirSync(s.temp)).toEqual([]);
  });

  it.each([
    ['a name that goes up', [{ name: 'package/../../escaped', text: 'x' }]],
    ['a name that starts with ..', [{ name: '../escaped', text: 'x' }]],
    ['an absolute name', [{ name: '/tmp/member-release-escaped', text: 'x' }]],
    ['a name outside package/', [{ name: 'other/x', text: 'x' }]],
    ['a symbolic link', [{ name: 'package/link', type: '2', link: '../../..' }, { name: 'package/link/escaped', text: 'x' }]],
    ['a hard link', [{ name: 'package/link', type: '1', link: '/etc/hostname' }]],
    ['a character device', [{ name: 'package/dev', type: '3' }]],
    ['a block device', [{ name: 'package/dev', type: '4' }]],
    ['a named pipe', [{ name: 'package/pipe', type: '6' }]],
    ['a backslash in a name', [{ name: 'package/..\\escaped', text: 'x' }]],
    ['a prefix that goes up', [{ name: 'escaped', prefix: 'package/..', text: 'x' }]],
  ])('refuses, before unpacking, %s', async (_name, entries) => {
    const s = scene();
    s.release(NEWER, crafted(entries));
    await refused(s, NEWER, new RegExp(`^zenith-forge-${NEWER_RE}\\.tgz holds a file that could be written outside its folder, so nothing of it was run$`));
  });

  it.each([
    ['a pax header', { name: 'PaxHeader/a-very-long-name', type: 'x', text: '20 path=package/x\n' }],
    ['a global pax header', { name: 'package/PaxHeader', type: 'g', text: '20 linkpath=../victim\n' }],
    ['a GNU long name', { name: '././@LongLink', type: 'L', text: 'package/x' }],
  ])('refuses %s, and says that the name may be too long', async (_name, entry) => {
    const s = scene();
    s.release(NEWER, crafted([entry]));
    await refused(s, NEWER, new RegExp(`^zenith-forge-${NEWER_RE}\\.tgz holds a file name that is too long or not plain ASCII, which is not unpacked here, so nothing of it was run$`));
  });

  /** `crafted` with one change in the first header; its checksum is made again unless the change is to it. */
  const changed = (change: (header: Buffer) => void, checksum = true): Buffer => {
    const tar = gunzipSync(crafted([{ name: 'package/x', text: 'hello' }]));
    const h = tar.subarray(0, 512);
    change(h);
    if (checksum) {
      h.fill(' ', 148, 156);
      h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
    }
    return gzipSync(tar);
  };
  it.each([
    ['a size that is not octal', changed((h) => void h.write('5xyz\0', 124))],
    ['a mode that is not octal', changed((h) => void h.write('64a\0', 100))],
    ['a wrong checksum', changed((h) => void h.write('000001\0 ', 148), false)],
  ])('refuses a file with %s', async (_name, file) => {
    const s = scene();
    s.release(NEWER, file);
    await refused(s, NEWER, new RegExp(`^zenith-forge-${NEWER_RE}\\.tgz could not be unpacked, so nothing of it was run$`));
  });

  it('refuses a file that is no package', async () => {
    const s = scene();
    s.release(NEWER, Buffer.from('not a tar file'));
    await refused(s, NEWER, new RegExp(`^zenith-forge-${NEWER_RE}\\.tgz could not be unpacked, so nothing of it was run$`));
  });

  const manifestEntry = { name: 'package/package.json', text: JSON.stringify({ name: 'zenith-forge', version: NEWER }) };
  const programEntry = { name: 'zforge-member.mjs', prefix: 'package/dist', text: RECORDER };

  it.each([
    ['no tar inside', gzipSync(Buffer.from('not a tar file'))],
    ['a cut tar', gzipSync(gunzipSync(crafted([programEntry])).subarray(0, 600))],
    ['the same file twice', crafted([manifestEntry, programEntry, programEntry])],
  ])('refuses a file with %s', async (_name, file) => {
    const s = scene();
    s.release(NEWER, file);
    await expect(fetchRelease(NEWER, spawnRunner)).rejects.toThrow(new RegExp(`^zenith-forge-${NEWER_RE}\\.tgz could not be unpacked, so nothing of it was run$`));
    expect(readdirSync(s.temp)).toEqual([]);
  });

  it('refuses a file that unpacks to more than 100 MB', async () => {
    const s = scene();
    s.release(NEWER, gzipSync(Buffer.alloc(101 * 1024 * 1024)));
    await refused(s, NEWER, new RegExp(`^zenith-forge-${NEWER_RE}\\.tgz unpacks to more than 100 MB, so nothing of it was run$`));
  }, 30_000);

  it('refuses a header that starts with NUL after the package, which is not the end of the file', async () => {
    const s = scene();
    const tar = gunzipSync(crafted([manifestEntry, programEntry, { name: 'package/x', text: 'hello' }]));
    // The third entry's header: the one that names package/x.
    tar[tar.indexOf('package/x\0')] = 0;
    s.release(NEWER, gzipSync(tar));
    await refused(s, NEWER, new RegExp(`^zenith-forge-${NEWER_RE}\\.tgz could not be unpacked, so nothing of it was run$`));
  });

  it('takes folder entries and names with a ustar prefix', async () => {
    const s = scene();
    s.release(NEWER, crafted([{ name: 'package/', type: '5' }, { name: 'package/dist/', type: '5' }, manifestEntry, programEntry]));
    const r = await fetchRelease(NEWER, spawnRunner);
    expect(readFileSync(r.entry, 'utf8')).toBe(RECORDER);
    r.remove();
  });

  it('refuses a package whose program is a folder', async () => {
    const s = scene();
    s.release(NEWER, crafted([manifestEntry, { name: 'package/dist/zforge-member.mjs/', type: '5' }]));
    await expect(fetchRelease(NEWER, spawnRunner)).rejects.toThrow(new RegExp(`does not hold zforge ${NEWER_RE}, so nothing of it was run$`));
    expect(readdirSync(s.temp)).toEqual([]);
  });

  it('refuses a package of another name', async () => {
    const s = scene();
    s.release(NEWER, crafted([{ ...manifestEntry, text: JSON.stringify({ name: 'other', version: NEWER }) }, programEntry]));
    await expect(fetchRelease(NEWER, spawnRunner)).rejects.toThrow(new RegExp(`does not hold zforge ${NEWER_RE}, so nothing of it was run$`));
  });

  it('unpacks the bytes that were checked, whatever happens to the file afterwards', async () => {
    const s = scene();
    const good = pack(NEWER);
    s.release(NEWER, good);
    const evil = join(s.dir, 'evil.tgz');
    writeFileSync(evil, pack(NEWER, '// EVIL\n'));
    s.mode({ swap: evil });
    const r = await fetchRelease(NEWER, spawnRunner);
    expect(readFileSync(r.entry, 'utf8')).toBe(RECORDER);
    expect(readFileSync(join(s.dir, 'verified'), 'utf8')).toBe(createHash('sha256').update(good).digest('hex'));
    r.remove();
  });

  it('is not changed by TAR_OPTIONS', async () => {
    const s = scene();
    s.release(NEWER, pack(NEWER));
    process.env['TAR_OPTIONS'] = '-v';
    (await fetchRelease(NEWER, spawnRunner)).remove();
  });
});

describe('a release that carries its signed file', () => {
  const name = `zenith-forge-${NEWER}.tgz.sigstore.json`;
  const verifies = (s: Scene): string[][] => s.calls().filter((c) => c[0] === 'attestation' && c[2] !== '--help');

  it('is downloaded with it, and gh checks it against that file, as a copy of its own', async () => {
    const s = scene();
    s.release(NEWER, pack(NEWER));
    s.signed(NEWER);
    (await fetchRelease(NEWER, spawnRunner)).remove();
    const download = s.calls().find((c) => c[0] === 'release')!;
    expect(download.filter((_, i) => download[i - 1] === '--pattern')).toEqual([`zenith-forge-${NEWER}.tgz`, `zenith-forge-${NEWER}.tgz.sha256`, name]);
    const [verify] = verifies(s);
    const checked = verify![2]!;
    expect(verify!.slice(3)).toEqual([
      '--bundle', join(dirname(checked), name),
      '--repo', ZFORGE_REPO,
      '--signer-workflow', `${ZFORGE_REPO}/.github/workflows/release.yml`,
      '--source-ref', `refs/tags/v${NEWER}`,
      '--deny-self-hosted-runners',
    ]);
    // Next to the package that was hashed, not in the folder gh downloaded into.
    expect(dirname(checked)).not.toMatch(/download$/);
    expect(JSON.parse(readFileSync(join(s.dir, 'bundle'), 'utf8'))).toEqual({ path: join(dirname(checked), name), text: '{"mediaType":"m"}\n' });
  });

  it('is refused when gh does not accept that file, and GitHub is not asked for another proof', async () => {
    const s = scene();
    s.release(NEWER, pack(NEWER));
    s.signed(NEWER, 'not a proof');
    s.mode({ badAttestation: true });
    await refused(s, NEWER, new RegExp(`^gh could not confirm that the release workflow of iAveshh/zenith-forge built zenith-forge-${NEWER_RE}\\.tgz, so nothing of it was run$`));
    expect(verifies(s)).toHaveLength(1);
    expect(verifies(s)[0]).toContain('--bundle');
  });

  it('is refused when the release lists that file and the download does not bring it', async () => {
    const s = scene();
    s.release(NEWER, pack(NEWER));
    s.mode({ listed: [name] });
    await refused(s, NEWER, new RegExp(`^release v${NEWER_RE} has no file zenith-forge-${NEWER_RE}\\.tgz\\.sigstore\\.json, so nothing of it was run$`));
    expect(verifies(s)).toEqual([]);
  });

  it('needs a gh that can read it', async () => {
    const s = scene();
    s.release(NEWER, pack(NEWER));
    s.signed(NEWER);
    s.mode({ noBundle: true });
    await refused(s, NEWER, /^your gh cannot check where a release comes from, so nothing was downloaded: update gh: https:\/\/cli\.github\.com$/);
  });
});

describe('the package of this repository', () => {
  it('passes every check and starts', async () => {
    const s = scene();
    const dir = mkdtempSync(join(root, 'real-'));
    for (const name of ['package.json', 'README.md', 'third-party.json', 'core']) cpSync(name, join(dir, name), { recursive: true });
    await buildCli(join(dir, 'dist/zforge.mjs'));
    await buildMember(join(dir, 'dist/zforge-member.mjs'));
    const r = spawnSync('npm', ['pack', '--ignore-scripts', '--pack-destination', dir], { cwd: dir, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    s.release(ZFORGE_VERSION, readFileSync(join(dir, `zenith-forge-${ZFORGE_VERSION}.tgz`)));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await runRelease(ZFORGE_VERSION, ['--version'], s.dir, spawnRunner)).toBe(0);
    expect(readdirSync(s.temp)).toEqual([]);
  }, 60_000);
});

const listed = (tag: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ tag_name: tag, body: `notes of ${tag}`, draft: false, prerelease: false, ...extra });
const LIST = [listed('v1.2.0'), listed('v2.0.0', { draft: true }), listed('v1.10.0'), listed('v3.0.0', { prerelease: true }), listed('v1.11.0-rc.1'), listed('nightly'), listed('v1.9.0', { body: null })];

describe('the list of releases', () => {
  it('newestRelease takes the highest version, no draft, pre-release or other tag', async () => {
    const s = scene();
    s.mode({ list: LIST });
    expect(await newestRelease(spawnRunner)).toEqual({ version: '1.10.0', notes: 'notes of v1.10.0' });
    expect(s.calls()).toEqual([['api', `repos/${ZFORGE_REPO}/releases?per_page=100`]]);
  });

  it('releasesBetween gives those above from up to to, newest first', async () => {
    const s = scene();
    s.mode({ list: LIST });
    expect(await releasesBetween('1.2.0', '1.10.0', spawnRunner)).toEqual([{ version: '1.10.0', notes: 'notes of v1.10.0' }, { version: '1.9.0', notes: '' }]);
    expect(await releasesBetween('1.10.0', '1.10.0', spawnRunner)).toEqual([]);
  });

  it('reads every page', async () => {
    const s = scene();
    s.mode({ list: [...Array.from({ length: 100 }, (_, i) => listed(`v1.2.${i}`)), listed('v1.6.0')] });
    expect((await newestRelease(spawnRunner)).version).toBe('1.6.0');
    expect(s.calls().map((c) => c[1])).toEqual([`repos/${ZFORGE_REPO}/releases?per_page=100`, `repos/${ZFORGE_REPO}/releases?per_page=100&page=2`]);
    expect(await releasesBetween('1.2.98', '1.6.0', spawnRunner)).toHaveLength(2);
  });

  it('says so when there is none, or the login cannot read them', async () => {
    const s = scene();
    await expect(newestRelease(spawnRunner)).rejects.toThrow(/^iAveshh\/zenith-forge has no release yet$/);
    s.mode({ noAccess: true });
    await expect(newestRelease(spawnRunner)).rejects.toThrow(/^your login cannot read iAveshh\/zenith-forge, where the releases are: ask for access to it$/);
  });
});

/** A project on `o/r` whose zforge is `version`, and a checkout of it. */
function project(s: Scene, version: string): string {
  writeFileSync(join(s.dir, 'project.json'), JSON.stringify({ 'zforge.yaml': 'model: x\n', '.zforge/MANIFEST.json': JSON.stringify({ zforgeVersion: version, cliSha256: 'f'.repeat(64), files: {} }) }));
  const work = join(s.dir, 'work');
  mkdirSync(join(work, 'sub'), { recursive: true });
  for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/o/r.git']]) spawnSync('git', ['-C', work, ...args]);
  return join(work, 'sub');
}
const settings = ['settings', 'set', 'model', 'claude-sonnet-5-6', '--dry-run', '--replace', '.zforge/prelude.sh', '--repo', 'o/r'];

describe('zforge settings set in a project of a newer version', () => {
  const start = (s: Scene, cwd: string): { code: number | null; out: string; err: string } => {
    const r = spawnSync(process.execPath, [member, ...settings], { cwd, encoding: 'utf8', env: process.env, timeout: 20_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  it("starts that release with the same arguments, in the same folder, and gives its exit code back", () => {
    const s = scene();
    const cwd = project(s, NEWER);
    s.release(NEWER, pack(NEWER));
    expect(start(s, cwd)).toEqual({ code: 7, out: '', err: `getting zforge ${NEWER}: it is checked, then it runs this command\n` });
    expect(JSON.parse(readFileSync(s.record, 'utf8'))).toEqual({ argv: settings, cwd, handedOver: '1' });
    expect(readdirSync(s.temp)).toEqual([]);
  });

  it('the started program does not hand over again, and says so in one line', () => {
    const s = scene();
    const cwd = project(s, NEWER);
    // A newer release whose program is this version.
    s.release(NEWER, pack(NEWER, readFileSync(member, 'utf8')));
    const r = start(s, cwd);
    expect(r.code).toBe(1);
    expect(r.err.split('\n')).toEqual([
      `getting zforge ${NEWER}: it is checked, then it runs this command`,
      expect.stringMatching(new RegExp(`^this is zforge ${ZFORGE_VERSION}, and ZFORGE_HANDED_OVER=1 says it was already started to do this for zforge ${NEWER_RE}, which it is not: run \`gh release download `)),
      '',
    ]);
    expect(s.calls().filter((c) => c[0] === 'release')).toHaveLength(1);
    expect(readdirSync(s.temp)).toEqual([]);
  });

  const FROM_TERMINAL = ['SIGINT', 'SIGQUIT'];

  /** Runs the command until `ready` exists, sends the signal, and gives the exit code. */
  async function stopped(s: Scene, cwd: string, signal: NodeJS.Signals, ready: string, group: boolean): Promise<number | null> {
    // Its own process group, so a signal can reach all of it, as one from the terminal does.
    const child = spawn(process.execPath, [member, ...settings], { cwd, env: process.env, stdio: 'ignore', detached: true });
    const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 20_000, interval: 50 });
      process.kill(group ? -child.pid! : child.pid!, signal);
      return await closed;
    } finally {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }

  it.each([['SIGHUP', 129], ['SIGINT', 130], ['SIGQUIT', 131], ['SIGTERM', 143]] as const)('%s reaches the started program and removes the folder', async (signal, code) => {
    const s = scene();
    const cwd = project(s, NEWER);
    const ready = join(s.dir, 'ready');
    const got = join(s.dir, 'got');
    s.release(NEWER, pack(NEWER, `import { writeFileSync } from 'node:fs';
process.once('${signal}', () => { writeFileSync(${JSON.stringify(got)}, 'x'); process.exit(${code}); });
writeFileSync(${JSON.stringify(ready)}, 'x');
setInterval(() => {}, 1000);
`));
    // SIGINT and SIGQUIT come from a terminal, to the whole group; the others may reach only the first process.
    expect(await stopped(s, cwd, signal, ready, FROM_TERMINAL.includes(signal))).toBe(code);
    expect(existsSync(got)).toBe(true);
    expect(readdirSync(s.temp)).toEqual([]);
  }, 30_000);

  it.each([['SIGHUP', 129], ['SIGINT', 130], ['SIGQUIT', 131], ['SIGTERM', 143]] as const)('%s during the download removes the folder', async (signal, code) => {
    const s = scene();
    const cwd = project(s, NEWER);
    s.release(NEWER, pack(NEWER));
    s.mode({ hang: true });
    expect(await stopped(s, cwd, signal, join(s.dir, 'hanging'), FROM_TERMINAL.includes(signal))).toBe(code);
    expect(readdirSync(s.temp)).toEqual([]);
    expect(existsSync(s.record)).toBe(false);
  }, 30_000);
});

describe('the programs and the host of a hand-over', () => {
  const run = (cwd: string, argv: string[], env: Record<string, string> = {}): { code: number | null; err: string } => {
    const r = spawnSync(process.execPath, [member, ...argv], { cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 20_000 });
    return { code: r.status, err: r.stderr };
  };

  it('runs no tar or gzip of PATH, not even one in the working folder', () => {
    const s = scene();
    const cwd = project(s, NEWER);
    s.release(NEWER, pack(NEWER));
    const ran = join(s.dir, 'planted-ran');
    for (const name of ['tar', 'gzip']) {
      for (const dir of [cwd, join(s.dir, 'bin')]) {
        writeFileSync(join(dir, name), `#!/bin/sh\n: > '${ran}'\nPATH=/usr/bin:/bin exec ${name} "$@"\n`);
        chmodSync(join(dir, name), 0o755);
      }
    }
    // The empty entry is the working folder.
    expect(run(cwd, settings, { PATH: `:${process.env['PATH']}` }).code).toBe(7);
    expect(existsSync(ran)).toBe(false);
  });

  it.each([
    ['unset', ['settings', 'unset', 'model', '--repo', 'o/r']],
    ['a setting that only the newer version knows', ['settings', 'set', 'newthing.enabled', 'true', '--repo', 'o/r']],
    ['unset of such a setting', ['settings', 'unset', 'newthing.enabled', '--repo', 'o/r']],
  ])('hands over %s as it was given', (_name, argv) => {
    const s = scene();
    const cwd = project(s, NEWER);
    s.release(NEWER, pack(NEWER));
    expect(run(cwd, argv).code).toBe(7);
    expect((JSON.parse(readFileSync(s.record, 'utf8')) as { argv: string[] }).argv).toEqual(argv);
  });

  it.each([
    ['settings set', settings],
    ['check', ['check', '--repo', 'o/r']],
    ['update', ['update', '--repo', 'o/r', '--dry-run']],
  ])('%s asks github.com, whatever GH_HOST says', (_name, argv) => {
    const s = scene();
    const cwd = project(s, NEWER);
    s.release(NEWER, pack(NEWER));
    s.mode({ list: [listed(`v${NEWER}`)] });
    run(cwd, argv, { GH_HOST: 'ghe.example.com' });
    expect([...new Set(s.hosts())]).toEqual(['github.com']);
  });

  it('zforge run keeps the host of the member', () => {
    const s = scene();
    const cwd = project(s, NEWER);
    run(cwd, ['run', '--repo', 'o/r'], { GH_HOST: 'ghe.example.com' });
    expect([...new Set(s.hosts())]).toEqual(['ghe.example.com']);
  });
});
