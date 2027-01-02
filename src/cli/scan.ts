import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secretValuesFrom } from '../evidence/secrets.js';
import { readAllows, strictPerson } from '../github/command.js';
import type { GhCliClient } from '../github/client.js';
import { removeQuietly } from '../scan/betterleaks.js';
import { codeChanged, scanCovered } from '../scan/covered.js';
import { scanKeys } from '../scan/keys.js';
import { scanPackages } from '../scan/packages.js';
import { mergePackages, mergeScan, openKeys, openPackages, parseScanRecord, recordText, SCAN_FIX_ROUNDS, type ScanModes, type ScanRecord } from '../scan/record.js';
import { ensureBetterleaks, ensureOsv, type ToolResult } from '../scan/tool.js';
import { builderNote, scanHolds } from '../scan/text.js';
import { config, parse, parsePr, required, UsageError } from './context.js';
import { ghClient } from './stage.js';

const warn = (m: string): void => void process.stderr.write(`::warning::${m}\n`);
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 200);
const readRecord = (path: string): ScanRecord | null => {
  try {
    return parseScanRecord(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};
const writeRecord = (path: string, r: ScanRecord): void => {
  // Never through a link somebody left in the place of the record.
  rmSync(path, { force: true, recursive: true });
  writeFileSync(path, recordText(r));
};

const TOOLS = { betterleaks: { name: 'Betterleaks', ensure: ensureBetterleaks }, osv: { name: 'OSV-Scanner', ensure: ensureOsv } };

/**
 * `zforge scan install --dir <dir> [--tool betterleaks|osv]`: puts the pinned program into `dir` and prints its path.
 * With `--github-env` (the workflow, Betterleaks only): nothing when the scan is off, and the path or why there is none
 * goes to later steps.
 */
export async function scanInstall(argv: string[]): Promise<number> {
  const v = parse(argv, { dir: { type: 'string' }, tool: { type: 'string' }, 'github-env': { type: 'boolean' } });
  const dir = required(v, 'dir');
  const forSteps = v['github-env'] === true;
  const tool = v['tool'] ?? 'betterleaks';
  if (tool !== 'betterleaks' && tool !== 'osv') throw new UsageError('--tool must be betterleaks or osv');
  if (forSteps && tool !== 'betterleaks') throw new UsageError('--github-env installs Betterleaks only');
  if (forSteps && config(v).securityScan.secrets === 'off') return 0;
  const { name, ensure } = TOOLS[tool];
  const result = await ensure({ dir });
  const why = result.ok ? '' : `${name} was not installed (${result.why}): ${result.detail}`;
  if (forSteps) appendFileSync(required(process.env as Record<string, unknown>, 'GITHUB_ENV'), result.ok ? `ZFORGE_SCAN_PROGRAM=${result.path}\n` : `ZFORGE_SCAN_WHY=${oneLine(why)}\n`);
  if (!result.ok) {
    process.stderr.write(`${why}\n`);
    return forSteps ? 0 : 1;
  }
  process.stdout.write(`${result.path}\n`);
  return 0;
}

/**
 * What a person or the next stage sees of a record. No packages part reads as a clean one. A failed look counts in `stop`
 * mode only, so that an outage makes no commits where it holds nothing.
 */
const seen = (r: ScanRecord | null, modes: ScanModes): string =>
  JSON.stringify([
    modes.secrets === 'stop' && r !== null && r.failed !== null, r?.fixRounds ?? 0, r?.fixFrom ?? '', (r?.keys ?? []).map((k) => [k.id, k.state, k.inTip, k.confidence]), (r?.moreSerious ?? 0) > 0,
    modes.packages === 'stop' && (r?.packages?.failed ?? null) !== null,
    (r?.packages?.found ?? []).map((f) => [f.id, f.state, f.level]).sort(([a], [b]) => (a! < b! ? -1 : 1)), (r?.packages?.moreSerious ?? 0) > 0,
    r?.packages?.unchecked ?? 0,
  ]);

/** OSV-Scanner for one run: in the runner's own folder, or in one that is removed afterwards. */
async function withOsv<T>(use: (program: () => Promise<ToolResult>) => Promise<T>): Promise<T> {
  const runner = process.env['RUNNER_TEMP'];
  let own: string | undefined;
  try {
    return await use(() => ensureOsv({ dir: runner ? join(runner, 'zforge-scan') : (own = mkdtempSync(join(tmpdir(), 'zforge-scan-'))) }));
  } finally {
    if (own !== undefined) removeQuietly(own);
  }
}

/**
 * The record once the scan has seen what a fix round pushed. One that changed no code while something is still open was
 * the last: another would end the same way, and it costs money.
 */
async function endRound(r: ScanRecord, modes: ScanModes, o: { gitDir: string; from: string; tip: string }): Promise<ScanRecord> {
  const { fixFrom: _, ...rest } = r;
  const open = (modes.secrets === 'stop' && openKeys(r).length > 0) || (modes.packages === 'stop' && openPackages(r).length > 0);
  return open && !(await codeChanged(o)) ? { ...rest, fixRounds: Math.max(r.fixRounds, SCAN_FIX_ROUNDS) } : rest;
}

type AllowGh = Pick<GhCliClient, 'issueComments' | 'permissionStrict' | 'comment'>;

/** The `/zforge allow` comments, and one answer for each that did not count. Nothing here stops the run. */
async function allows(gh: AllowGh, pr: number, record: ScanRecord): Promise<ScanRecord> {
  try {
    const comments = await gh.issueComments(pr);
    const read = await readAllows(comments, strictPerson((l) => gh.permissionStrict(l)), record, secretValuesFrom());
    if (read.failed) warn('whether a person may allow a finding could not be read; their /zforge allow is read again later');
    for (const a of read.answers) {
      const marker = a.text.split('\n', 1)[0]!;
      if (comments.some((c) => c.body.includes(marker))) continue;
      await gh.comment(pr, a.text).catch(() => warn(`the answer to /zforge allow (comment ${a.comment}) could not be posted`));
    }
    return read.record;
  } catch {
    warn('the /zforge allow comments could not be read');
    return record;
  }
}

/**
 * `zforge scan run`: looks for keys in base..tip when the record does not cover the tip, and for packages with known
 * problems in every run (cheap while no package file changed), then reads the allows, then writes the record. A part
 * that is off is not run. Prints what the workflow has to do with the record: `changed` (commit it now), `tip` (with the
 * next commit), `same` or `off` (both parts). With `--local`, a new tip's record that holds the change is `changed`: the
 * member's `zforge run` reads the branch's record, and CI holds such a change anyway.
 */
export async function scanRun(argv: string[], deps: { gh?: AllowGh; osv?: () => Promise<ToolResult> } = {}): Promise<number> {
  const v = parse(argv, {
    change: { type: 'string' }, 'git-dir': { type: 'string' }, base: { type: 'string' }, tip: { type: 'string' }, record: { type: 'string' },
    program: { type: 'string' }, why: { type: 'string' }, 'no-retry': { type: 'boolean' }, repo: { type: 'string' }, pr: { type: 'string' }, local: { type: 'boolean' },
  });
  const modes = config(v).securityScan;
  if (modes.secrets === 'off' && modes.packages === 'off') {
    process.stdout.write('off\n');
    return 0;
  }
  const [change, gitDir, base, tip, path] = ['change', 'git-dir', 'base', 'tip', 'record'].map((n) => required(v, n)) as [string, string, string, string, string];
  if (![base, tip].every((s) => /^[0-9a-f]{40}$/.test(s))) throw new UsageError('--base and --tip must be full commit ids');
  const prev = readRecord(path);
  const covered = await scanCovered(prev, { gitDir, tip, change });
  const retry = v['no-retry'] !== true;

  let next: ScanRecord = prev ?? { version: 1, scannedTip: tip, base, commits: 0, failed: null, fixRounds: 0, keys: [], readTo: 0 };
  if (modes.secrets === 'off') {
    if (!next.keysOff) next = { ...next, keysOff: true };
    if (!covered) next = { ...next, scannedTip: tip, base };
  } else if (prev === null || !covered || prev.keysOff || (prev.failed !== null && retry)) {
    const program = typeof v['program'] === 'string' ? v['program'] : '';
    const why = typeof v['why'] === 'string' && v['why'] !== '' ? v['why'] : 'the scan program is not installed';
    const scan = program === '' ? ({ ok: false, detail: oneLine(why) } as const) : await scanKeys({ program, gitDir, base, tip });
    next = mergeScan(prev, scan, { base, tip });
  }

  if (modes.packages !== 'off' && !(covered && !retry && (next.packages?.failed ?? null) !== null)) {
    const known = next.packages?.of;
    const scan = await withOsv((own) => scanPackages({ program: deps.osv ?? own, gitDir, base, tip, ...(known === undefined ? {} : { known }) }));
    const stillHolds = scan.ok && scan.state === 'same' && next.packages?.failed === null;
    if (!stillHolds || !covered) next = { ...next, scannedTip: tip, base, packages: mergePackages(next.packages, scan) };
  }

  if (typeof v['pr'] === 'string') next = await allows(deps.gh ?? ghClient(v), parsePr(v['pr']), next);
  if (prev?.fixFrom !== undefined) next = await endRound(next, modes, { gitDir, from: prev.fixFrom, tip });
  const moved = prev === null || recordText(prev) !== recordText(next);
  // Not for a covered tip: a scan that keeps failing would add a commit in each run.
  const changed = seen(prev, modes) !== seen(next, modes) || (v['local'] === true && !covered && scanHolds(next, modes));
  if (moved) writeRecord(path, next);
  process.stdout.write(`${changed ? 'changed' : moved ? 'tip' : 'same'}\n`);
  return 0;
}

/** `zforge scan covered`: `yes` when the record says something about the tip, for `facts --scan-covered`. */
export async function scanCoveredCmd(argv: string[]): Promise<number> {
  const v = parse(argv, { change: { type: 'string' }, 'git-dir': { type: 'string' }, tip: { type: 'string' }, record: { type: 'string' } });
  const covered = await scanCovered(readRecord(required(v, 'record')), { gitDir: required(v, 'git-dir'), tip: required(v, 'tip'), change: required(v, 'change') });
  process.stdout.write(covered ? 'yes\n' : 'no\n');
  return 0;
}

/**
 * `zforge scan start-fix`: counts one fix round in the record and writes the builder's input, security-scan.md, which
 * lists only what a part in `stop` mode holds. `modes`: the caller's settings, in place of `--config`. With `--undo` it
 * takes a round back that a usage limit stopped.
 * `local`: a round of `zforge run`, which pushes the count before its agent starts: CI scans that push, and would take the
 * round as one that changed nothing. So no commit is noted there.
 */
export async function scanStartFix(argv: string[], deps: { modes?: ScanModes; local?: boolean } = {}): Promise<number> {
  const v = parse(argv, { change: { type: 'string' }, record: { type: 'string' }, out: { type: 'string' }, undo: { type: 'boolean' } });
  const path = required(v, 'record');
  const record = readRecord(path);
  if (record === null) throw new UsageError('there is no scan record to fix');
  if (v['undo'] === true) {
    const { fixFrom: _, ...rest } = record;
    writeRecord(path, { ...rest, fixRounds: Math.max(0, record.fixRounds - 1) });
    return 0;
  }
  const out = required(v, 'out');
  const modes = deps.modes ?? config(v).securityScan;
  // The scanned commit: what follows it up to the round is zforge's records only.
  writeRecord(path, { ...record, fixRounds: record.fixRounds + 1, ...(deps.local ? {} : { fixFrom: record.scannedTip }) });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'security-scan.md'), builderNote(record, modes, typeof v['change'] === 'string' ? v['change'] : undefined));
  return 0;
}
