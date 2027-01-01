/**
 * One run of the Betterleaks program and its report: the only file that knows the program's arguments and format, so
 * that it can be replaced. The report's `match` (the value, its hash) is never taken over.
 */
import { spawn } from 'node:child_process';
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rulesText } from './rules.js';
import { isPinned } from './tool.js';

export type Confidence = 'low' | 'medium' | 'high';

export interface RawFinding {
  kind: string;
  title: string;
  confidence: Confidence;
  /** The commit, in a scan of commits. */
  commit: string | null;
  /** Null for a commit message. */
  file: string | null;
  line: number;
  endLine: number;
  column: number;
}

export type Report = { ok: true; findings: RawFinding[] } | { ok: false; detail: string };

const RUN_MS = 5 * 60_000;
const ARGS = ['--no-banner', '-s', '-l', 'error', '--redact', '--no-allow-signatures', '--confidence', 'low', '--exit-code', '0'];

/**
 * Only what a program needs to start: no BETTERLEAKS_* (they can replace the rules), no token, no credential of the
 * agent. Home and temporary folder are the private one of this run.
 */
export function cleanEnv(folder: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '', HOME: folder, USERPROFILE: folder, TMPDIR: folder, TMP: folder, TEMP: folder };
  if (process.env['SystemRoot'] !== undefined) env['SystemRoot'] = process.env['SystemRoot'];
  return env;
}

/** The rule's description as a short name: "Detected a GitHub token, which ..." gives "GitHub token". */
function title(description: unknown, kind: string): string {
  if (typeof description !== 'string') return kind;
  const name = description
    .replace(/^(Uncovered|Identified|Detected|Discovered|Found)\s+/, '')
    .replace(/^(an?|the)\s+/i, '')
    .replace(/^(possible|potential)\s+/i, '')
    .split(/,| which | that |\. /)[0]!
    .replace(/\.$/, '')
    .trim();
  return name === '' ? kind : name.slice(0, 80);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function finding(v: unknown): RawFinding | null {
  if (!isRecord(v) || !isRecord(v['location'])) return null;
  const { rule_id: rule, confidence } = v;
  const { path, start_line: line, end_line: end, start_column: column } = v['location'];
  const attributes = isRecord(v['attributes']) ? v['attributes'] : {};
  const message = attributes['resource'] === 'git.commit_message';
  if (typeof rule !== 'string' || !count(line) || (!message && (typeof path !== 'string' || path === ''))) return null;
  const kind = rule.replace(/[^A-Za-z0-9._-]/g, '_');
  const commit = attributes['git.sha'];
  return {
    kind,
    title: title(v['description'], kind),
    // A level that is not known stops, as medium does.
    confidence: confidence === 'low' || confidence === 'high' ? confidence : 'medium',
    commit: typeof commit === 'string' ? commit : null,
    file: message ? null : (path as string),
    line,
    endLine: count(end) && end >= line ? end : line,
    column: count(column) ? column : 0,
  };
}

/** Null unless the report is complete and every finding can be read. No word of the report goes into an error. */
function read(path: string): RawFinding[] | null {
  try {
    const report: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(report) || !isRecord(report['scan']) || report['scan']['state'] !== 'complete' || !Array.isArray(report['findings'])) return null;
    const findings = report['findings'].map(finding);
    return findings.every((f) => f !== null) ? findings : null;
  } catch {
    return null;
  }
}

/**
 * Removes what a run wrote. On Windows a virus scanner can hold the program that just ended, so it is tried again. A
 * failure leaves the file in the temporary folder and does not change the result of the run.
 */
export function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // What is left does no harm to the result.
  }
}

export const startFailure = (code: string | undefined): string =>
  code === 'EACCES'
    ? 'the temporary folder does not allow programs to run (set TMPDIR to one that does)'
    : `the program did not start (${code ?? 'unknown'})`;

/**
 * A copy of the program in the private folder of the run, checked: the bytes that are checked are the bytes that start,
 * whatever happens to the installed file, which the agent's account may be able to write. A string: why there is none.
 */
export function checkedCopy(program: string, folder: string, name = 'betterleaks', pinned: (bytes: Buffer) => boolean = isPinned): { path: string } | string {
  const path = join(folder, process.platform === 'win32' ? `${name}.exe` : name);
  try {
    if (!statSync(program).isFile()) return 'the program did not start (not a file)';
    const bytes = readFileSync(program);
    if (!pinned(bytes)) return 'the scan program was changed';
    writeFileSync(path, bytes);
    chmodSync(path, 0o700);
    return { path };
  } catch (e) {
    return `the program did not start (${(e as NodeJS.ErrnoException).code ?? 'unknown'})`;
  }
}

/** `mode` is the subcommand with its target and options. `cwd` is a private folder, which also gets the report. `signal` kills the program. */
export async function runBetterleaks(o: { program: string; mode: string[]; cwd: string; timeoutMs?: number; signal?: AbortSignal | undefined }): Promise<Report> {
  const out = join(o.cwd, 'report.json');
  // zforge's own rules: the built-in ones do not read some ordinary source files. Written for each run.
  const rules = join(o.cwd, 'rules.toml');
  writeFileSync(rules, rulesText());
  const copy = checkedCopy(o.program, o.cwd);
  if (typeof copy === 'string') return { ok: false, detail: copy };
  if (o.signal?.aborted) return { ok: false, detail: 'the program did not finish in time' };
  let kill = (): void => {};
  const failure = await new Promise<string | null>((done) => {
    try {
      const child = spawn(copy.path, [...o.mode, ...ARGS, '--config', rules, '-o', out], {
        cwd: o.cwd, env: cleanEnv(o.cwd), stdio: 'ignore', timeout: o.timeoutMs ?? RUN_MS, killSignal: 'SIGKILL',
      });
      // Not spawn's own signal option: its error comes before the program has ended.
      kill = () => void child.kill('SIGKILL');
      o.signal?.addEventListener('abort', kill);
      child.on('error', (e: NodeJS.ErrnoException) => done(startFailure(e.code)));
      // It ends with 1 for a failed scan.
      child.on('close', (code, signal) => done(signal !== null ? 'the program did not finish in time' : code === 0 ? null : `the program ended with ${code}`));
    } catch (e) {
      done(startFailure((e as NodeJS.ErrnoException).code));
    }
  });
  o.signal?.removeEventListener('abort', kill);
  try {
    if (failure !== null) return { ok: false, detail: failure };
    const findings = read(out);
    return findings === null ? { ok: false, detail: 'the program gave no complete report' } : { ok: true, findings };
  } finally {
    removeQuietly(out);
    removeQuietly(copy.path);
  }
}
