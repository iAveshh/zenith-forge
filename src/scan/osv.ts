/**
 * One run of OSV-Scanner, with its report and log: the only file that knows the program's arguments and formats. A run
 * downloads the lists of known problems into its own private folder; what is scanned stays on the computer.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkedCopy, cleanEnv, removeQuietly, startFailure } from './betterleaks.js';
import { isPinnedOsv } from './tool.js';

export interface OsvProblem { ecosystem: string; name: string; version: string; file: string; problem: string; names: string[]; title: string; severity: number | null; fixed: string[] }
export type OsvRun = { ok: true; read: string[]; broken: string[]; packages: number; problems: OsvProblem[] } | { ok: false; detail: string };

const RUN_MS = 4 * 60_000;
const LOG_MAX = 1 << 20;
const FIXED_MAX = 5;
const ARGS = ['scan', 'source', '-r', '--no-ignore', '--no-resolve', '--all-packages'];
const OUTPUT = ['--offline-vulnerabilities', '--download-offline-databases', '--format', 'json'];
const PASSED_ON = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
const NO_LIST = 'the list of known problems could not be downloaded';
const NO_REPORT = 'the program gave no complete report';

function environment(dir: string): NodeJS.ProcessEnv {
  const env = cleanEnv(dir);
  for (const k of PASSED_ON) if (process.env[k] !== undefined) env[k] = process.env[k];
  env['OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY'] = join(dir, 'db');
  return env;
}

interface End { code: number | null; log: string; tooLong: boolean; failure?: string }

function start(program: string, args: string[], cwd: string, timeout: number): Promise<End> {
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const keep = (chunk: Buffer): void => {
      if (size <= LOG_MAX) chunks.push(chunk);
      size += chunk.length;
    };
    const end = (code: number | null, failure?: string): void =>
      done({ code, log: Buffer.concat(chunks).toString('utf8'), tooLong: size > LOG_MAX, ...(failure === undefined ? {} : { failure }) });
    try {
      const child = spawn(program, args, { cwd, env: environment(cwd), stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      child.on('error', (e: NodeJS.ErrnoException) => end(null, startFailure(e.code)));
      child.on('close', (code, signal) => end(code, signal === null ? undefined : 'the program did not finish in time'));
    } catch (e) {
      end(null, startFailure((e as NodeJS.ErrnoException).code));
    }
  });
}

/** A path of the log or the report, relative to `folder` with `/`; null outside it. The log can leave out the first `/`. */
function relativeTo(folder: string): (path: string) => string | null {
  const windows = process.platform === 'win32';
  const plain = (p: string): string => (windows ? p.replaceAll('\\', '/') : p).replace(/^[A-Za-z]:/, '').replace(/^\/+/, '');
  const root = `${plain(folder)}/`;
  const fold = (p: string): string => (windows ? p.toLowerCase() : p);
  return (path) => {
    const p = plain(path);
    return fold(p).startsWith(fold(root)) ? p.slice(root.length) : null;
  };
}

/** Which files the program read and which it could not. Only the log says it. */
function readLog(log: string, within: (path: string) => string | null): { read: string[]; broken: string[]; lines: number } {
  const read = new Set<string>();
  const broken = new Set<string>();
  let lines = 0;
  for (const line of log.split(/\r?\n/)) {
    const scanned = /^Scanned (.+) file and found \d+ packages?$/.exec(line);
    if (scanned) {
      const file = within(scanned[1]!);
      if (file !== null) read.add(file);
      lines++;
      continue;
    }
    // "Error running <name> extractor: <path>: ...", or one indented "<path>: ..." line for each of several files.
    const error = line.trim().replace(/^Error running \S+ extractor:\s*/, '');
    const reason = error.indexOf(': could not extract');
    const end = reason >= 0 ? reason : error.indexOf(': ');
    const file = end > 0 ? within(error.slice(0, end)) : null;
    if (file !== null) broken.add(file);
  }
  return { read: [...read].filter((f) => !broken.has(f)), broken: [...broken], lines };
}

/** A list that did not load leaves its packages unchecked, also when the run ends as a good one. */
const listFailed = (log: string): boolean => /^(could not load db for |Error running \S+ enricher:)/m.test(log);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

function severity(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\d+(\.\d+)?$/.test(v)) return null;
  return Number(v) <= 10 ? Number(v) : null;
}

/** The repaired versions of this package in one vulnerability. Ranges of git commits hold none. */
function repaired(vulnerability: Record<string, unknown>, name: string, ecosystem: string): string[] {
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);
  return list(vulnerability['affected'])
    .filter((a) => isRecord(a['package']) && a['package']['name'] === name && a['package']['ecosystem'] === ecosystem)
    .flatMap((a) => list(a['ranges']).filter((r) => r['type'] !== 'GIT'))
    .flatMap((r) => list(r['events']))
    .flatMap((e) => (typeof e['fixed'] === 'string' ? [e['fixed']] : []));
}

/** One package of the report; null when it cannot be read. */
function packageProblems(v: unknown, file: string): OsvProblem[] | null {
  if (!isRecord(v) || !isRecord(v['package'])) return null;
  const { name, version, ecosystem } = v['package'];
  if (typeof name !== 'string' || typeof version !== 'string' || typeof ecosystem !== 'string') return null;
  const { groups = [], vulnerabilities = [] } = v;
  if (!Array.isArray(groups) || !Array.isArray(vulnerabilities) || !vulnerabilities.every(isRecord)) return null;
  if (groups.length === 0) return vulnerabilities.length === 0 ? [] : null;
  const out: OsvProblem[] = [];
  for (const group of groups) {
    if (!isRecord(group) || !isTexts(group['ids']) || group['ids'].length === 0) return null;
    const ids = [...group['ids']].sort();
    const problem = ids.find((id) => id.startsWith('GHSA-')) ?? ids[0]!;
    const names = [...new Set([...group['ids'], ...(isTexts(group['aliases']) ? group['aliases'] : [])])];
    const own = vulnerabilities.filter((x) => typeof x['id'] === 'string' && names.includes(x['id']));
    const title = own.map((x) => x['summary']).find((s): s is string => typeof s === 'string' && s !== '') ?? problem;
    const fixed = [...new Set(own.flatMap((x) => repaired(x, name, ecosystem)))].slice(0, FIXED_MAX);
    out.push({ ecosystem, name, version, file, problem, names, title, severity: severity(group['max_severity']), fixed });
  }
  return out;
}

/** Null unless every file and package of the report can be read. Files outside the folder are left out. */
function readReport(path: string, within: (path: string) => string | null): { packages: number; problems: OsvProblem[] } | null {
  try {
    const report: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(report) || !Array.isArray(report['results'])) return null;
    let packages = 0;
    const problems: OsvProblem[] = [];
    for (const result of report['results']) {
      if (!isRecord(result) || !isRecord(result['source']) || typeof result['source']['path'] !== 'string' || !Array.isArray(result['packages'])) return null;
      const file = within(result['source']['path']);
      if (file === null) continue;
      for (const entry of result['packages']) {
        const found = packageProblems(entry, file);
        if (found === null) return null;
        packages++;
        problems.push(...found);
      }
    }
    return { packages, problems };
  } catch {
    return null;
  }
}

function outcome(end: End, out: string, folder: string): OsvRun {
  if (end.failure !== undefined) return { ok: false, detail: end.failure };
  // 127: a list could not be loaded, and the report then looks clean.
  if (end.code === 127 || listFailed(end.log)) return { ok: false, detail: NO_LIST };
  // 0: nothing found, 1: found, 128: no package in any file, and no report.
  if (end.code !== 0 && end.code !== 1 && end.code !== 128) return { ok: false, detail: `the program ended with ${end.code}` };
  if (end.tooLong) return { ok: false, detail: 'the program wrote too much to read' };
  const within = relativeTo(folder);
  const { read, broken, lines } = readLog(end.log, within);
  if (end.code === 128) return { ok: true, read, broken, packages: 0, problems: [] };
  const report = lines === 0 ? null : readReport(out, within);
  return report === null ? { ok: false, detail: NO_REPORT } : { ok: true, read, broken, ...report };
}

async function once(program: string, dir: string, folder: string, timeout: number): Promise<OsvRun> {
  const out = join(dir, 'report.json');
  const config = join(dir, 'config.toml');
  rmSync(out, { force: true });
  // An empty one: the program then reads no configuration of the scanned files.
  writeFileSync(config, '');
  const end = await start(program, [...ARGS, '--config', config, ...OUTPUT, '--output-file', out, folder], dir, timeout);
  return outcome(end, out, folder);
}

/** `folder`: the files to look at; paths in the result are relative to it, with `/`. */
export async function runOsv(o: { program: string; folder: string; timeoutMs?: number }): Promise<OsvRun> {
  // mkdtemp makes it with mode 700.
  const dir = mkdtempSync(join(tmpdir(), 'zforge-osv-'));
  try {
    const copy = checkedCopy(o.program, dir, 'osv-scanner', isPinnedOsv);
    if (typeof copy === 'string') return { ok: false, detail: copy };
    // The program reports the real path.
    const folder = realpathSync.native(o.folder);
    const run = (): Promise<OsvRun> => once(copy.path, dir, folder, o.timeoutMs ?? RUN_MS);
    const first = await run();
    return first.ok ? first : await run();
  } finally {
    removeQuietly(dir);
  }
}
