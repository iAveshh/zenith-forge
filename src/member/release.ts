// Another version of zforge: its release is downloaded with the member's gh, checked, unpacked into a private
// temporary folder and started. Nothing of the file is unpacked or started before its sha256 and its proof of origin
// (a GitHub attestation) were both right. The sha256 comes from the same release, so the attestation is the proof. A
// release from 2.4.1 on carries it as a signed file, which gh checks; for an older one gh asks GitHub's API. A signed
// file that gh refuses is the end: the API is not asked then. The package is read once: what is hashed, attested and
// unpacked are those bytes.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { compareVersions } from '../harness/index.js';
import { ZFORGE_VERSION } from '../version.js';
import { installText } from './check.js';
import { api, ProjectError, type Runner } from './project.js';
import { tempFolder } from './temp.js';
import { unpack } from './unpack.js';

export const ZFORGE_REPO = 'iAveshh/zenith-forge';
const SIGNER = `${ZFORGE_REPO}/.github/workflows/release.yml`;
/** The flags of `gh attestation verify` that are used; an older gh lacks the command or some of them. */
const VERIFY_FLAGS = ['--repo', '--signer-workflow', '--source-ref', '--bundle', '--deny-self-hosted-runners'];
/** `X.Y.Z`, with no leading zero. */
export const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PACKAGE = 'zenith-forge';
const NOTHING_RUN = 'so nothing of it was run';

const noAccess = (): ProjectError => new ProjectError(`your login cannot read ${ZFORGE_REPO}, where the releases are: ask for access to it`);

export interface Release { version: string; notes: string }

/** The published releases, newest first; no draft and no pre-release. */
async function releases(run: Runner): Promise<Release[]> {
  const list: unknown[] = [];
  for (let page = 1; ; page++) {
    const more = await api(`repos/${ZFORGE_REPO}/releases?per_page=100${page === 1 ? '' : `&page=${page}`}`, ZFORGE_REPO, run);
    if (!Array.isArray(more)) throw noAccess();
    list.push(...more);
    if (more.length < 100) break;
  }
  return (list as { tag_name?: unknown; body?: unknown; draft?: unknown; prerelease?: unknown }[])
    .flatMap((r) => {
      const version = typeof r.tag_name === 'string' && r.tag_name.startsWith('v') ? r.tag_name.slice(1) : '';
      return r.draft === false && r.prerelease === false && VERSION.test(version) ? [{ version, notes: typeof r.body === 'string' ? r.body : '' }] : [];
    })
    .sort((a, b) => compareVersions(b.version, a.version));
}

export class NoRelease extends ProjectError {}

export async function newestRelease(run: Runner): Promise<Release> {
  const [first] = await releases(run);
  if (first === undefined) throw new NoRelease(`${ZFORGE_REPO} has no release yet`);
  return first;
}

/** Every release from `from` (not included) to `to`, newest first. The notes are GitHub's text, not yet cleaned. */
export async function releasesBetween(from: string, to: string, run: Runner): Promise<Release[]> {
  return (await releases(run)).filter((r) => compareVersions(r.version, from) > 0 && compareVersions(r.version, to) <= 0);
}

const isFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Downloads release `version` into `dir`, checks it and unpacks it; the program to start. */
async function into(dir: string, version: string, run: Runner): Promise<string> {
  const help = await run('gh', ['attestation', 'verify', '--help']);
  if (help.exitCode !== 0 || !VERIFY_FLAGS.every((f) => help.stdout.includes(f))) {
    // A gh that is not there is said by the next call.
    if (!help.stdout.startsWith('spawn failed')) throw new ProjectError('your gh cannot check where a release comes from, so nothing was downloaded: update gh: https://cli.github.com');
  }
  const tag = `v${version}`;
  const release = await api(`repos/${ZFORGE_REPO}/releases/tags/${tag}`, ZFORGE_REPO, run);
  if (release === undefined) {
    if (await api(`repos/${ZFORGE_REPO}`, ZFORGE_REPO, run) === undefined) throw noAccess();
    throw new ProjectError(`there is no release ${tag} of ${ZFORGE_REPO}`);
  }
  const name = `zenith-forge-${version}.tgz`;
  const signed = `${name}.sigstore.json`;
  const { assets } = release as { assets?: unknown };
  const carried = Array.isArray(assets) && (assets as ({ name?: unknown } | null)[]).some((a) => a?.name === signed);
  const wanted = [name, `${name}.sha256`, ...(carried ? [signed] : [])];
  const download = join(dir, 'download');
  mkdirSync(download);
  const got = await run('gh', ['release', 'download', tag, '--repo', ZFORGE_REPO, ...wanted.flatMap((f) => ['--pattern', f]), '--dir', download]);
  if (got.exitCode !== 0) throw new ProjectError(`could not download release ${tag} of ${ZFORGE_REPO}: check your network and run this again`);
  for (const f of wanted) {
    if (!isFile(join(download, f))) throw new ProjectError(`release ${tag} has no file ${f}, ${NOTHING_RUN}`);
  }
  const file = join(download, name);
  const bytes = readFileSync(file);
  const hash = createHash('sha256').update(bytes).digest('hex');
  // One line, as sha256sum writes it: the sum, two spaces (or a space and `*`), the name.
  const sums = readFileSync(`${file}.sha256`, 'utf8').split(/\r?\n/).filter((l) => l !== '');
  if (sums.length !== 1 || (sums[0] !== `${hash}  ${name}` && sums[0] !== `${hash} *${name}`)) throw new ProjectError(`${name} does not have the sha256 of release ${tag}, ${NOTHING_RUN}`);
  // gh reads files of its own: the package with exactly the bytes that were hashed, and the signed file.
  const own = (f: string, content: Buffer): string => {
    const path = join(dir, f);
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };
  const checked = own(name, bytes);
  const bundle = carried ? ['--bundle', own(signed, readFileSync(join(download, signed)))] : [];
  const proof = await run('gh', ['attestation', 'verify', checked, ...bundle, '--repo', ZFORGE_REPO, '--signer-workflow', SIGNER, '--source-ref', `refs/tags/${tag}`, '--deny-self-hosted-runners']);
  if (proof.exitCode !== 0) {
    // Without the signed file gh asked GitHub, which keeps no proof for a repository that is private on most plans.
    const why = carried ? '' : '. Releases up to 2.4.0 have their proof only at GitHub, which a private repository may not serve: update to 2.4.1 or later';
    throw new ProjectError(`gh could not confirm that the release workflow of ${ZFORGE_REPO} built ${name}, ${NOTHING_RUN}${why}`);
  }

  const out = join(dir, 'unpacked');
  const why = unpack(bytes, out);
  if (why !== undefined) throw new ProjectError(`${name} ${why}, ${NOTHING_RUN}`);
  const entry = join(out, 'package', 'dist', 'zforge-member.mjs');
  const manifest = join(out, 'package', 'package.json');
  let holds: { name?: unknown; version?: unknown } | null;
  try {
    holds = JSON.parse(readFileSync(manifest, 'utf8')) as typeof holds;
  } catch {
    holds = null;
  }
  if (holds?.name !== PACKAGE || holds.version !== version || !isFile(entry)) throw new ProjectError(`${name} does not hold zforge ${version}, ${NOTHING_RUN}`);
  return entry;
}

/** `into` a new private folder, which a signal removes until `unhook` or `remove`. */
async function fetched(version: string, run: Runner): Promise<{ entry: string; unhook(): void; remove(): void }> {
  if (!VERSION.test(version)) throw new ProjectError('a version is written X.Y.Z, such as 2.0.1');
  const temp = tempFolder();
  try {
    return { entry: await into(temp.dir, version, run), unhook: temp.unhook, remove: temp.remove };
  } catch (e) {
    temp.remove();
    throw e;
  }
}

/** Downloads, verifies and unpacks the release into a private temporary folder. Throws ProjectError. */
export async function fetchRelease(version: string, run: Runner): Promise<{ entry: string; remove(): void }> {
  const { entry, remove } = await fetched(version, run);
  return { entry, remove };
}

/** Runs the program on this terminal and gives its exit code; rejects when it cannot be started. */
export function onThisTerminal(file: string, args: string[], cwd: string, env: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, stdio: 'inherit', shell: false, env: { ...process.env, ...env } });
    // Ctrl-C reaches the child by itself; this process stays, to give its exit code back and remove the file.
    const stay = (): void => {};
    const pass = (signal: NodeJS.Signals): void => void child.kill(signal);
    process.on('SIGINT', stay);
    process.on('SIGTERM', pass);
    process.on('SIGHUP', pass);
    const done = (): void => {
      process.off('SIGINT', stay);
      process.off('SIGTERM', pass);
      process.off('SIGHUP', pass);
    };
    child.on('error', (e) => {
      done();
      reject(e);
    });
    child.on('close', (code, signal) => {
      done();
      resolve(signal === null ? (code ?? 1) : 128 + constants.signals[signal]);
    });
  });
}

/** Runs the file with node, on this terminal, and gives its exit code. */
export const start = (file: string, args: string[], cwd: string, env: Record<string, string> = {}): Promise<number> =>
  onThisTerminal(process.execPath, [file, ...args], cwd, env);

/** Starts that version's `zforge` with these arguments on this terminal; its exit code. */
export async function runRelease(version: string, argv: string[], cwd: string, run: Runner): Promise<number> {
  // A program that was started for another version never starts one itself, so this cannot go round.
  if (process.env['ZFORGE_HANDED_OVER'] === '1') {
    throw new ProjectError(`this is zforge ${ZFORGE_VERSION}, and ZFORGE_HANDED_OVER=1 says it was already started to do this for zforge ${version}, which it is not: ${installText(version)}, then run this again (if you set ZFORGE_HANDED_OVER yourself, unset it)`);
  }
  process.stderr.write(`getting zforge ${version}: it is checked, then it runs this command\n`);
  const release = await fetched(version, run);
  // Ctrl-\ reaches the program by itself, as Ctrl-C does; this process stays, to remove the folder.
  const stay = (): void => {};
  try {
    const done = start(release.entry, argv, cwd, { ZFORGE_HANDED_OVER: '1' });
    // From here `start` answers the signals: it passes them on, and the folder is removed when the program ends.
    process.on('SIGQUIT', stay);
    release.unhook();
    return await done;
  } finally {
    process.off('SIGQUIT', stay);
    release.remove();
  }
}
