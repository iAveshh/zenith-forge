/** The security scan's numbers on the pull request: a row of the table "Is it safe?" and the block right below it. */
import { scrubSecrets } from '../evidence/scrub.js';
import type { ZforgeConfig } from '../config/schema.js';
import { literal, plain } from '../github/layout.js';
import { sliceSafe, unmention } from '../github/safe-text.js';
import type { PackagesPart, ScanRecord } from './record.js';

const LISTED = 10;
/** So that ten entries stay far below GitHub's limit on a description, however they are escaped. */
const TEXT_MAX = 150;
const HEAD = '| | Found | Repaired | Allowed by a person | Open | Warnings |\n|---|---|---|---|---|---|';

type Key = ScanRecord['keys'][number];
type Package = PackagesPart['found'][number];
type Mode = ZforgeConfig['securityScan']['secrets'];

const safeIn = (secrets: string[]) => (s: string): string => unmention(sliceSafe(scrubSecrets(s, secrets), TEXT_MAX));

const allowedBy = (allowed: { by: string; reason: string }, safe: (s: string) => string): string =>
  `allowed by ${literal(safe(allowed.by))}, "${plain(safe(allowed.reason))}"`;

function keyEntry(k: Key, secrets: string[]): string {
  const safe = safeIn(secrets);
  const where = k.file === null ? 'a commit message' : `${literal(safe(k.file))}${k.line === null ? '' : ` line ${k.line}`}`;
  const what = `${plain(safe(k.title))}, ${where}`;
  if (k.allowed !== undefined) return `- \`${k.id}\` ${what}: ${allowedBy(k.allowed, safe)}`;
  if (k.confidence === 'low') return `- Warning: ${what}`;
  return `- \`${k.id}\` ${what}: open${k.inTip || k.file === null ? '' : ' (taken out of the file, still in the history)'}`;
}

/** One package finding as a list entry: in the block, and in the comment that asks a person. */
export function packageEntry(f: Package, secrets: string[]): string {
  const safe = safeIn(secrets);
  const text = (s: string): string => plain(safe(s));
  const file = literal(safe(f.file));
  if (f.kind === 'unversioned') return `- Warning: ${text(f.name)} in ${file} was not checked: its version is set outside these files`;
  const unreadable = f.kind === 'unreadable';
  const allowed = f.allowed === undefined ? '' : `: ${allowedBy(f.allowed, safe)}`;
  if (f.kind === 'stale') {
    const said = `${file} names ${text(f.name)} ${text(f.version)}, but the lock file does not hold it`;
    return f.level === 'warn' ? `- Warning: ${said}${allowed}` : `- \`${f.id}\` ${said}${allowed === '' ? ': open' : allowed}`;
  }
  const severity = f.severity === null ? 'unknown' : f.severity.toFixed(1);
  const what = unreadable ? file : `${text(f.name)} ${text(f.version)} (${text(f.problem)}, severity ${severity}), ${file}`;
  const unread = unreadable ? ' could not be read' : '';
  if (f.level === 'warn') return `- Warning: ${what}${unread}${allowed}`;
  if (allowed !== '') return `- \`${f.id}\` ${what}${unread}${allowed}`;
  if (unreadable) return `- \`${f.id}\` ${what} can no longer be read: open`;
  const repair = f.fixed.length === 0 ? 'no repaired version yet' : `repaired in ${f.fixed.map(text).join(' or ')}`;
  return `- \`${f.id}\` ${what}: open, ${repair}`;
}

/** What one scan puts on the pull request: its row of numbers, or a word in their place, and its list entries. */
interface Part {
  label: string;
  mode: Mode;
  /** In place of numbers. */
  word?: string;
  numbers?: { found: number; repaired: number; allowed: number; open: number; warnings: number };
  reason?: string;
  open: string[];
  allowed: string[];
  warnings: string[];
  more: number;
  /** For "6 commits and 2 package files checked". */
  checked?: string;
  /** Packages that were not looked at because their version is not known. */
  unchecked?: number;
  notes: string[];
}

const NOT_RUN = 'not run yet';
const NO_RESULT = 'gave no result';
const NOT_CHECKED = 'not checked, no readable lock file';
/** No result to show: without another part there is no table. */
const pending = (p: Part): boolean => p.word === NOT_RUN || p.word === NO_RESULT;
const counted = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;
const nothing = (label: string, mode: Mode, word: string): Part => ({ label, mode, word, open: [], allowed: [], warnings: [], more: 0, notes: [] });

/** The entries and numbers that both scans have: what stops the change, and what only warns. */
function sorted<T extends { state: string; allowed?: unknown }>(found: T[], stops: (f: T) => boolean, entry: (f: T) => string, dropped: { more: number; serious: number }) {
  const serious = found.filter(stops);
  const other = found.filter((f) => !stops(f));
  const open = serious.filter((f) => f.state === 'open');
  const allowed = serious.filter((f) => f.state === 'allowed');
  return {
    open: open.map(entry), allowed: allowed.map(entry), warnings: other.map(entry), more: dropped.more,
    numbers: {
      found: serious.length + dropped.serious, repaired: serious.filter((f) => f.state === 'gone').length, allowed: allowed.length,
      open: open.length + dropped.serious, warnings: other.filter((f) => f.state !== 'gone').length + dropped.more - dropped.serious,
    },
  };
}

const uncheckedNote = (n: number): string =>
  `- ${counted(n, 'package')} not checked: ${n === 1 ? 'its' : 'their'} version is set outside these files.`;

/** An agent that takes a key out of the file repairs nothing, since a person must replace it: "repaired" is 0 for keys. */
function keysPart(record: ScanRecord | null, mode: Mode, secrets: string[]): Part {
  const label = 'Leaked keys';
  if (mode === 'off') return nothing(label, mode, 'off');
  if (record === null || record.keysOff) return nothing(label, mode, NOT_RUN);
  const part: Part = {
    label, mode, notes: [],
    ...sorted(record.keys, (k) => k.confidence !== 'low', (k) => keyEntry(k, secrets), { more: record.more ?? 0, serious: record.moreSerious ?? 0 }),
  };
  if (record.failed !== null) return { ...part, numbers: undefined, word: NO_RESULT, reason: record.failed };
  return { ...part, checked: counted(record.commits, 'commit') };
}

const FIRST_LOCK_FILE = '- Some warnings are from a first lock file, so these may be old.';

const existingNote = (n: number): string =>
  `- The project already had ${counted(n, 'package')} with known problems. ${n === 1 ? 'It does' : 'They do'} not stop this change.`;

function packagesPart(record: ScanRecord | null, mode: Mode, secrets: string[]): Part {
  const label = 'Vulnerable packages';
  if (mode === 'off') return nothing(label, mode, 'off');
  const p = record?.packages;
  if (p === undefined) return nothing(label, mode, NOT_RUN);
  const part: Part = {
    label, mode,
    ...sorted(p.found, (f) => f.level === 'stop', (f) => packageEntry(f, secrets), { more: p.more ?? 0, serious: p.moreSerious ?? 0 }),
    notes: p.found.some((f) => f.level === 'warn' && f.first) ? [FIRST_LOCK_FILE] : [],
    ...(p.unchecked ? { unchecked: p.unchecked } : {}),
  };
  if (p.unchecked) part.notes = [...part.notes, uncheckedNote(p.unchecked)];
  const words = (word: string): Part => ({ ...part, numbers: undefined, word });
  if (p.failed !== null) return { ...words(NO_RESULT), reason: p.failed };
  const unchecked = p.state === 'no-lock-file' || (p.state === 'checked' && p.files === 0);
  if (unchecked && part.numbers!.open === 0) return words(NOT_CHECKED);
  if (p.state === 'unchanged' && p.found.length === 0) return words('not changed');
  if (p.state !== 'checked') return part;
  return {
    ...part,
    ...(p.files === 0 ? {} : { checked: counted(p.files, 'package file') }),
    notes: [...part.notes, ...(p.existing === 0 ? [] : [existingNote(p.existing)])],
  };
}

/** The result in a few words, for the row "Is it safe?" and the head of the block. */
function result(parts: Part[]): string {
  const used = parts.filter((p) => p.mode !== 'off');
  if (used.some((p) => p.word === NO_RESULT)) return NO_RESULT;
  const holding = used.filter((p) => (p.numbers?.open ?? 0) > 0);
  const open = holding.reduce((sum, p) => sum + p.numbers!.open, 0);
  if (open === 0 && used.some((p) => p.word === NOT_RUN)) return NOT_RUN;
  const missing = used.reduce((sum, p) => sum + (p.unchecked ?? 0), 0);
  if (open === 0 && missing === 0 && used.every((p) => p.numbers === undefined && p.word !== NOT_CHECKED)) return used[0]!.word!;
  const warnOnly = (holding.length > 0 ? holding : used).every((p) => p.mode === 'warn');
  const all = open === 0 && used.some((p) => p.word === NOT_CHECKED) ? ', packages not checked' : '';
  const unchecked = missing > 0 ? `, ${counted(missing, 'package')} not checked` : all;
  return `${open === 0 ? 'nothing open' : `${open} open`}${unchecked}${warnOnly ? ' (warn only)' : ''}`;
}

function numbersRow(p: Part): string {
  const n = p.numbers;
  if (n === undefined) return `| ${p.label} | ${p.word} | | | | |`;
  return `| ${p.label} | ${n.found} | ${n.repaired} | ${n.allowed} | **${n.open}** | ${n.warnings} |`;
}

/**
 * The entries to show, in their order, and how many are left: at most 10, among them the first open one of each scan.
 * `open`: the open entries of each scan.
 */
export function tenOf(open: string[][], rest: string[]): { shown: string[]; left: number } {
  const all = [...open.flat(), ...rest];
  const firsts = new Set(open.flatMap((list, i) => (list.length === 0 ? [] : [open.slice(0, i).flat().length])));
  const others = [...all.keys()].filter((i) => !firsts.has(i)).slice(0, LISTED - firsts.size);
  const kept = new Set([...firsts, ...others]);
  return { shown: all.filter((_, i) => kept.has(i)), left: all.length - kept.size };
}

function listOf(parts: Part[]): string {
  const { shown, left } = tenOf(parts.map((p) => p.open), [...parts.flatMap((p) => p.allowed), ...parts.flatMap((p) => p.warnings)]);
  const hidden = left + parts.reduce((sum, p) => sum + p.more, 0);
  return [...shown, ...(hidden > 0 ? [`- and ${hidden} more`] : []), ...parts.flatMap((p) => p.notes)].join('\n');
}

const reasonText = (why: string, secrets: string[]): string => plain(sliceSafe(scrubSecrets(why, secrets), 300));

/** `why`: why there is no result of this state (then `record` may be an older one). */
export function scanSection(record: ScanRecord | null, config: ZforgeConfig, o: { secrets: string[]; why?: string }): { row: [string, string]; block: string } {
  const row = (value: string): [string, string] => ['Security scan', value];
  const { secrets: keysMode, packages: packagesMode } = config.securityScan;
  if (keysMode === 'off' && packagesMode === 'off') return { row: row('off'), block: '' };

  const parts = [keysPart(record, keysMode, o.secrets), packagesPart(record, packagesMode, o.secrets)];
  const list = listOf(parts);
  const head = '**Security scan**';
  const block = (pieces: string[]): string => pieces.filter((x) => x !== '').join('\n\n');
  if (o.why !== undefined) return { row: row(NO_RESULT), block: block([`${head} · ${NO_RESULT}`, `Reason: ${reasonText(o.why, o.secrets)}`, list]) };

  const value = result(parts);
  const checked = parts.flatMap((p) => p.checked ?? []).join(' and ');
  const table = parts.every((p) => p.mode === 'off' || pending(p)) ? '' : [HEAD, ...parts.map(numbersRow)].join('\n');
  const reasons = parts.flatMap((p) => (p.reason === undefined ? [] : [`${p.label} gave no result: ${reasonText(p.reason, o.secrets)}`]));
  return {
    row: row(value),
    block: block([[head, ...(checked === '' ? [] : [`${checked} checked`]), value].join(' · '), table, ...reasons, list]),
  };
}
