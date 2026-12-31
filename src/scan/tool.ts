/**
 * The Betterleaks program: the pinned release is downloaded from GitHub, checked against its sha256 and unpacked into a
 * folder of zforge's own.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

export const BETTERLEAKS_VERSION = '2.0.3';

/** platform-arch (process.platform-process.arch) -> release file, its sha256 and the sha256 of the program in it. */
export const BETTERLEAKS_FILES: Readonly<Record<string, { file: string; sha256: string; program: string }>> = {
  'linux-x64': { file: 'betterleaks_2.0.3_linux_x64.tar.gz', sha256: '08300905d9c526a19712779ba05084a734ed9fdcc633da72a8ec4a708a6ba2ac', program: '180e4c18aa5f556b4b8e25c900840370bced8b6775105de9b84b20ef7f96b171' },
  'linux-arm64': { file: 'betterleaks_2.0.3_linux_arm64.tar.gz', sha256: '8790663ed57553f56aa8b750773c745fc900a5bf88055a224317fea37f096927', program: '1f1b00e5a4088d0a931f84ed1e784d78299ad736fcecdf45ac83e201bf0db204' },
  'darwin-x64': { file: 'betterleaks_2.0.3_darwin_x64.tar.gz', sha256: '3a6dd8b2ccef0d6afedb5cffa32b5fcdafd19dda249f4df6a7366ab3f3c364a4', program: '44f29b65d05e2c246322cbe9aa7ee6397719f9e91a3d90155387f716f1a558a5' },
  'darwin-arm64': { file: 'betterleaks_2.0.3_darwin_arm64.tar.gz', sha256: '66b4ee570aeb0a8183503c89f39c5f619a526756ddc07ceaf67e7903754b7fce', program: '1da6e503b2355f256c781cbaf74ddc9afb92413acf8c6123710b77b7af324474' },
  'win32-x64': { file: 'betterleaks_2.0.3_windows_x64.zip', sha256: '16a54819cfa171e42f71ff2814ae88c4bd6d29761b53d2c62b0d0b50f059b2f6', program: '9eb36b93bae80b4b8da45aae107b036837a08e8f2cf2ca9cca517ebb82fdeaf1' },
  'win32-arm64': { file: 'betterleaks_2.0.3_windows_arm64.zip', sha256: 'c53585ba82ebcf6e04a02e9e0fa79b9742038c8d64d0449659c2ab3559aa95be', program: 'e4bcab82a972df1ec9cfebe3117ff4f3a64ede2dcb215574d7799dfbdc03c273' },
};

/** The stand-ins of zforge's own tests: added by a test in its own process, or built into the bundle that a test makes. */
declare const __BETTERLEAKS_TEST_PROGRAMS__: string[] | undefined;
export const testPrograms = new Set<string>(typeof __BETTERLEAKS_TEST_PROGRAMS__ === 'undefined' ? [] : __BETTERLEAKS_TEST_PROGRAMS__);

/** True for the bytes of the pinned program of this computer. */
export function isPinned(bytes: Buffer, sum: string | undefined = BETTERLEAKS_FILES[`${process.platform}-${process.arch}`]?.program): boolean {
  const is = createHash('sha256').update(bytes).digest('hex');
  return is === sum || testPrograms.has(is);
}

const RELEASE = `https://github.com/betterleaks/betterleaks/releases/download/v${BETTERLEAKS_VERSION}`;
const TRIES = 2;
const TRY_MS = 120_000;
const MAX_REDIRECTS = 5;

export type ToolResult = { ok: true; path: string } | { ok: false; why: 'no-program' | 'download' | 'checksum' | 'unpack'; detail: string };

/** Windows' own tar reads zip; the tar of Git Bash does not. */
export function tarProgram(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  return platform === 'win32' ? `${env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\tar.exe` : 'tar';
}

const allowed = (u: URL): boolean => u.protocol === 'https:' && u.port === '' && (u.hostname === 'github.com' || u.hostname.endsWith('.githubusercontent.com'));

/** One try. An error's message is the host and a status or short reason: the address can carry a signed query. */
async function fetchRelease(url: string, fetchImpl: typeof fetch): Promise<Buffer> {
  const signal = AbortSignal.timeout(TRY_MS);
  let at = new URL(url);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (!allowed(at)) throw new Error(`${at.host}: not an https address of GitHub`);
    let response: Response;
    let body: Buffer | undefined;
    try {
      response = await fetchImpl(at.href, { redirect: 'manual', signal });
      if (response.ok) body = Buffer.from(await response.arrayBuffer());
      else await response.body?.cancel();
    } catch (e) {
      const code = (e as { cause?: { code?: unknown } }).cause?.code;
      throw new Error(`${at.host}: ${signal.aborted ? 'timed out' : typeof code === 'string' ? code : 'request failed'}`);
    }
    if (body !== undefined) return body;
    const location = response.headers.get('location');
    if (response.status < 300 || response.status > 399 || location === null) throw new Error(`${at.host}: status ${response.status}`);
    if (!URL.canParse(location, at)) throw new Error(`${at.host}: bad redirect`);
    at = new URL(location, at);
  }
  throw new Error(`${at.host}: too many redirects`);
}

/** A link is not followed. */
function at(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** A whole install: a plain file that everyone can run (Windows has no execute bits), in a real folder. */
function isInstalled(path: string): boolean {
  const program = at(path);
  if (!program?.isFile() || !at(dirname(path))?.isDirectory()) return false;
  return process.platform === 'win32' || (program.mode & 0o111) === 0o111;
}

/** What tar needs and no more: no TAR_OPTIONS and no token. */
function tarEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(['PATH', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP'].flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])));
}

/** Makes `dir` and what is missing above it. What it makes, others can enter, whatever the umask is. */
export function makeFolders(dir: string, exists: (path: string) => boolean = existsSync): void {
  const missing: string[] = [];
  for (let p = dir; !exists(p); p = dirname(p)) {
    if (dirname(p) === p) throw new Error('the drive or root of the folder does not exist');
    missing.push(p);
  }
  mkdirSync(dir, { recursive: true });
  for (const p of missing) chmodSync(p, 0o755);
}

/**
 * Unpacks beside the final place and renames, so that a program that is there is always a whole one, also with two
 * installs at the same time.
 */
async function unpack(archive: Buffer, file: string, dir: string, path: string): Promise<void> {
  makeFolders(dir);
  const temp = mkdtempSync(join(dir, '.tmp-'));
  try {
    writeFileSync(join(temp, file), archive);
    const name = path.endsWith('.exe') ? 'betterleaks.exe' : 'betterleaks';
    // Relative names: GNU tar reads "C:\..." as a remote host. As root, tar would give the file to the account that the
    // archive names.
    const owner = process.platform === 'win32' ? [] : ['--no-same-owner'];
    await promisify(execFile)(tarProgram(), ['-xf', file, ...owner, name], { cwd: temp, env: tarEnv(), timeout: TRY_MS });
    const program = join(temp, name);
    if (!at(program)?.isFile()) throw new Error('the program in the archive is not a plain file');
    chmodSync(program, 0o755);
    mkdirSync(dirname(path), { recursive: true });
    if (!at(dirname(path))?.isDirectory()) throw new Error('the program folder is a link');
    chmodSync(dirname(path), 0o755);
    try {
      renameSync(program, path);
    } catch (e) {
      // Windows does not replace a program that runs: the other install was first.
      if (!isInstalled(path)) throw e;
    }
  } finally {
    try {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // What is left does no harm; the outcome of the install is what counts.
    }
  }
}

/** Why unpacking failed, without the output of tar or the paths that Node puts in a message. */
function unpackReason(e: unknown): string {
  const { code, syscall } = e as { code?: unknown; syscall?: string };
  if (syscall?.startsWith('spawn')) return code === 'ENOENT' ? 'tar was not found' : `tar did not start: ${String(code)}`;
  if (typeof code === 'number') return `tar ended with ${code}`;
  if (typeof code === 'string') return code;
  return e instanceof Error && !('cmd' in e) ? e.message : 'tar did not run to its end';
}

export async function ensureBetterleaks(o: {
  dir: string;
  platform?: string;
  arch?: string;
  fetchImpl?: typeof fetch;
  files?: typeof BETTERLEAKS_FILES;
}): Promise<ToolResult> {
  const platform = o.platform ?? process.platform;
  const key = `${platform}-${o.arch ?? process.arch}`;
  const files = o.files ?? BETTERLEAKS_FILES;
  const release = Object.hasOwn(files, key) ? files[key] : undefined;
  if (release === undefined) return { ok: false, why: 'no-program', detail: `no program for ${key}` };
  const dir = resolve(o.dir);
  const path = join(dir, `betterleaks-${BETTERLEAKS_VERSION}`, platform === 'win32' ? 'betterleaks.exe' : 'betterleaks');
  const pinned = (): boolean => {
    try {
      return isInstalled(path) && isPinned(readFileSync(path), release.program);
    } catch {
      return false;
    }
  };
  // A program that was changed since it was installed is installed again.
  if (pinned()) return { ok: true, path };

  let archive: Buffer | undefined;
  let failure = '';
  for (let tried = 0; tried < TRIES && archive === undefined; tried++) {
    try {
      archive = await fetchRelease(`${RELEASE}/${release.file}`, o.fetchImpl ?? fetch);
    } catch (e) {
      failure = (e as Error).message;
    }
  }
  if (archive === undefined) return { ok: false, why: 'download', detail: failure };
  if (createHash('sha256').update(archive).digest('hex') !== release.sha256) {
    return { ok: false, why: 'checksum', detail: `${release.file} does not have the pinned sha256` };
  }
  try {
    await unpack(archive, release.file, dir, path);
  } catch (e) {
    return { ok: false, why: 'unpack', detail: unpackReason(e) };
  }
  if (!pinned()) return { ok: false, why: 'checksum', detail: 'the installed program does not have the pinned sha256' };
  return { ok: true, path };
}
