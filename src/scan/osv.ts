/**
 * One run of OSV-Scanner, with its report and log: the only file that knows the program's arguments and formats. A run
 * downloads the lists of known problems into its own private folder; what is scanned stays on the computer.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Readable } from 'node:stream';
import { checkedCopy, cleanEnv, removeQuietly, startFailure } from './betterleaks.js';
import type { OsvPackage } from './stale.js';
import { isPinnedOsv } from './tool.js';

export interface OsvProblem { ecosystem: string; name: string; version: string; file: string; problem: string; names: string[]; title: string; severity: number | null; fixed: string[] }
/** `empty`: the files that were read and hold no package. `packages`: all that the files hold. */
export type OsvRun = { ok: true; read: string[]; empty: string[]; broken: string[]; problems: OsvProblem[]; packages: OsvPackage[] } | { ok: false; detail: string };

const RUN_MS = 4 * 60_000;
/** For the program, its lists and both tries. */
export const TOTAL_MS = 6 * 60_000;
const FIXED_MAX = 5;
// Call analysis of Go starts `go` on the scanned module, which fails there and can download a toolchain.
const ARGS = ['scan', 'source', '-r', '--no-ignore', '--no-resolve', '--all-packages', '--no-call-analysis=go', '--no-call-analysis=rust'];
const OUTPUT = ['--offline-vulnerabilities', '--download-offline-databases', '--format', 'json'];
const PASSED_ON = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
const NO_LIST = 'the list of known problems could not be downloaded';
const NO_REPORT = 'the program gave no complete report';
const STOPPED = 'the program did not finish in time';
/** The end of a version that comes before the release with the same numbers; "31.1-jre" is no such one. */
const PRE_RELEASE = /^[.-]?(alpha|beta|preview|pre|rc|dev|snapshot|a|b|m)(?![a-z])/i;

function environment(dir: string): NodeJS.ProcessEnv {
  const env = cleanEnv(dir);
  for (const k of PASSED_ON) if (process.env[k] !== undefined) env[k] = process.env[k];
  // Its private folder, which holds no program: it can start no other.
  env['PATH'] = dir;
  env['OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY'] = join(dir, 'db');
  return env;
}

interface End { code: number | null; failure?: string }

/** Calls `line` for each line as it comes: a long log is read to its end, and nothing of it is kept. */
function eachLine(stream: Readable, line: (text: string) => void): void {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  stream.on('data', (chunk: Buffer) => {
    const parts = (rest + decoder.write(chunk)).split('\n');
    rest = parts.pop()!;
    for (const part of parts) line(part.replace(/\r$/, ''));
  });
  stream.on('end', () => line(rest + decoder.end()));
}

function start(program: string, args: string[], cwd: string, timeout: number, line: (text: string) => void): Promise<End> {
  return new Promise((done) => {
    try {
      const child = spawn(program, args, { cwd, env: environment(cwd), stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
      eachLine(child.stdout, line);
      eachLine(child.stderr, line);
      child.on('error', (e: NodeJS.ErrnoException) => done({ code: null, failure: startFailure(e.code) }));
      child.on('close', (code, signal) => done(signal === null ? { code } : { code, failure: STOPPED }));
    } catch (e) {
      done({ code: null, failure: startFailure((e as NodeJS.ErrnoException).code) });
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

/** Which files the program read and which it could not, and whether a list did not load. Only the log says it. */
function logReader(within: (path: string) => string | null) {
  const read = new Set<string>();
  const full = new Set<string>();
  const broken = new Set<string>();
  const seen = { lines: 0, listFailed: false };
  const line = (text: string): void => {
    // A list that did not load leaves its packages unchecked, also when the run ends as a good one.
    if (/^(could not load db for |Error running \S+ enricher:)/.test(text)) seen.listFailed = true;
    const scanned = /^Scanned (.+) file and found (\d+) packages?$/.exec(text);
    if (scanned) {
      const file = within(scanned[1]!);
      if (file !== null) {
        read.add(file);
        if (scanned[2] !== '0') full.add(file);
      }
      seen.lines++;
      return;
    }
    // "Error running <name> extractor: <path>: ...", or one indented "<path>: ..." line for each of several files.
    const error = text.trim().replace(/^Error running \S+ extractor:\s*/, '');
    const reason = error.indexOf(': could not extract');
    const end = reason >= 0 ? reason : error.indexOf(': ');
    const file = end > 0 ? within(error.slice(0, end)) : null;
    if (file !== null) broken.add(file);
  };
  const files = () => {
    const good = [...read].filter((f) => !broken.has(f));
    return { read: good, empty: good.filter((f) => !full.has(f)), broken: [...broken] };
  };
  return { line, seen, files };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

function severity(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\d+(\.\d+)?$/.test(v)) return null;
  return Number(v) <= 10 ? Number(v) : null;
}

/** -1, 0 or 1; null where the text after the numbers does not say which is later. */
function compareVersions(a: string, b: string): number | null {
  const [x, y] = [a, b].map((v) => /^v?(\d+(?:\.\d+)*)(?!.*!)(.*)$/.exec(v));
  if (!x || !y) return null;
  const [m, n] = [x, y].map((v) => v[1]!.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < Math.max(m.length, n.length); i++) {
    const difference = (m[i] ?? 0) - (n[i] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  if (x[2] === y[2]) return 0;
  const rank = (end: string): number | null => (end === '' ? 0 : PRE_RELEASE.test(end) ? -1 : /^[.-]?post/i.test(end) ? 1 : null);
  const [r, q] = [rank(x[2]!), rank(y[2]!)];
  return r === null || q === null || r === q ? null : Math.sign(r - q);
}

/** The repair of the part of a range that holds `version` (null: none yet); undefined when no part is known to hold it. */
function holding(events: Record<string, unknown>[], version: string): string | null | undefined {
  const from = (start: string): boolean => start === '0' || (compareVersions(version, start) ?? -1) >= 0;
  let start: string | undefined;
  for (const { introduced, fixed, last_affected: last } of events) {
    if (typeof introduced === 'string') start = introduced;
    else if (start !== undefined && typeof fixed === 'string') {
      if (from(start) && compareVersions(version, fixed) === -1) return fixed;
      start = undefined;
    } else if (start !== undefined && typeof last === 'string') {
      if (from(start) && (compareVersions(version, last) ?? 1) <= 0) return null;
      start = undefined;
    }
  }
  return start !== undefined && from(start) ? null : undefined;
}

/** PyPI takes "Zope.Interface" and "zope-interface" for one package. */
export const packageName = (name: string, ecosystem: string): string => (ecosystem === 'PyPI' ? name.toLowerCase().replace(/[-_.]+/g, '-') : name);

const records = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);

/**
 * The versions that repair this package: those of the ranges that hold the installed version, and where that cannot be
 * told, all that are not lower. Ranges of git commits hold no versions. Lowest first.
 */
function repaired(vulnerabilities: Record<string, unknown>[], name: string, ecosystem: string, version: string): string[] {
  const ranges = vulnerabilities
    .flatMap((v) => records(v['affected']))
    .filter((a) => isRecord(a['package']) && a['package']['ecosystem'] === ecosystem && packageName(String(a['package']['name']), ecosystem) === packageName(name, ecosystem))
    .flatMap((a) => records(a['ranges']).filter((r) => r['type'] === 'SEMVER' || r['type'] === 'ECOSYSTEM'))
    .map((r) => records(r['events']));
  const held = ranges.map((events) => holding(events, version)).filter((fixed) => fixed !== undefined);
  const fixed = held.length > 0
    ? held.filter((v) => v !== null)
    : ranges.flat().flatMap((e) => (typeof e['fixed'] === 'string' && (compareVersions(e['fixed'], version) ?? 1) > 0 ? [e['fixed']] : []));
  return [...new Set(fixed)].sort((a, b) => compareVersions(a, b) ?? 0).slice(0, FIXED_MAX);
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
    const fixed = repaired(own, name, ecosystem, version);
    out.push({ ecosystem, name, version, file, problem, names, title, severity: severity(group['max_severity']), fixed });
  }
  return out;
}

/** Null unless every file and package of the report can be read. Files outside the folder are left out. */
function readReport(path: string, within: (path: string) => string | null): { problems: OsvProblem[]; packages: OsvPackage[] } | null {
  try {
    const report: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(report) || !Array.isArray(report['results'])) return null;
    const problems: OsvProblem[] = [];
    const packages: OsvPackage[] = [];
    for (const result of report['results']) {
      if (!isRecord(result) || !isRecord(result['source']) || typeof result['source']['path'] !== 'string' || !Array.isArray(result['packages'])) return null;
      const file = within(result['source']['path']);
      if (file === null) continue;
      for (const entry of result['packages']) {
        const found = packageProblems(entry, file);
        if (found === null) return null;
        problems.push(...found);
        // packageProblems has seen that both are texts.
        const { name, version, ecosystem, purl } = (entry as { package: OsvPackage & { purl?: unknown } }).package;
        const local = version === '' && typeof purl === 'string' && purl.includes('source=LOCAL');
        packages.push({ file, name, version, ecosystem, ...(local ? { local: true as const } : {}) });
      }
    }
    return { problems, packages };
  } catch {
    return null;
  }
}

function outcome(end: End, log: ReturnType<typeof logReader>, out: string, within: (path: string) => string | null): OsvRun {
  if (end.failure !== undefined) return { ok: false, detail: end.failure };
  // A list that did not load; the report then looks clean.
  if (log.seen.listFailed) return { ok: false, detail: NO_LIST };
  // 0: nothing found, 1: found, 128: no package in any file, and no report.
  if (end.code !== 0 && end.code !== 1 && end.code !== 128) return { ok: false, detail: `the program ended with ${end.code}` };
  if (end.code === 128) return { ok: true, ...log.files(), problems: [], packages: [] };
  const report = log.seen.lines === 0 ? null : readReport(out, within);
  return report === null ? { ok: false, detail: NO_REPORT } : { ok: true, ...log.files(), ...report };
}

async function once(program: string, dir: string, folder: string, timeout: number): Promise<OsvRun> {
  const out = join(dir, 'report.json');
  const config = join(dir, 'config.toml');
  rmSync(out, { force: true });
  // An empty one: the program then reads no configuration of the scanned files.
  writeFileSync(config, '');
  const within = relativeTo(folder);
  const log = logReader(within);
  const end = await start(program, [...ARGS, '--config', config, ...OUTPUT, '--output-file', out, folder], dir, timeout, log.line);
  return outcome(end, log, out, within);
}

/**
 * `folder`: the files to look at; paths in the result are relative to it, with `/`. `timeoutMs` is for one try and
 * `totalMs` for both: a run that gave no result is tried once more, unless it was stopped for time.
 */
export async function runOsv(o: { program: string; folder: string; timeoutMs?: number; totalMs?: number }): Promise<OsvRun> {
  // mkdtemp makes it with mode 700.
  const dir = mkdtempSync(join(tmpdir(), 'zforge-osv-'));
  try {
    const copy = checkedCopy(o.program, dir, 'osv-scanner', isPinnedOsv);
    if (typeof copy === 'string') return { ok: false, detail: copy };
    // The program reports the real path.
    const folder = realpathSync.native(o.folder);
    const end = Date.now() + (o.totalMs ?? TOTAL_MS);
    const limit = (): number => Math.max(1, Math.min(o.timeoutMs ?? RUN_MS, end - Date.now()));
    const first = await once(copy.path, dir, folder, limit());
    if (first.ok || first.detail === STOPPED || Date.now() >= end) return first;
    return await once(copy.path, dir, folder, limit());
  } finally {
    removeQuietly(dir);
  }
}
