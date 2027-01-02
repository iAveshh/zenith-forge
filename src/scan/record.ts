/**
 * The record of a change's security scan (`security-scan.json`) and what the stage machine reads from it. No node imports:
 * gates.ts uses this, and the status app bundles gates.ts.
 */
import { z } from 'zod';
import type { ZforgeConfig } from '../config/schema.js';
import type { KeyFinding, KeyScan } from './keys.js';
import type { PackageFinding, PackageScan } from './packages.js';

type Allow = { by: string; at: string; reason: string; comment: number };

export interface PackagesPart {
  state: 'unchanged' | 'checked' | 'no-lock-file';
  /** `of` of the newest good result; '' when there is none. */
  of: string;
  failed: string | null;
  files: number;
  existing: number;
  /** Packages that were not looked at because their version is not known; absent when there is none. */
  unchecked?: number;
  found: (PackageFinding & { state: 'open' | 'allowed' | 'gone'; allowed?: Allow })[];
  more?: number;
  moreSerious?: number;
}

export interface ScanRecord {
  version: 1;
  scannedTip: string;
  base: string;
  commits: number;
  /** Why the newest scan gave no result; null after a good one. */
  failed: string | null;
  fixRounds: number;
  /** The commit the running fix round started on, until the next scan has seen what it changed. */
  fixFrom?: string;
  keys: (KeyFinding & { state: 'open' | 'allowed'; allowed?: Allow })[];
  /** The newest `/zforge allow` comment that was handled. */
  readTo: number;
  /** How many findings did not fit, and how many of those are medium or high. */
  more?: number;
  moreSerious?: number;
  packages?: PackagesPart;
  /** The newest scan did not look for keys. */
  keysOff?: true;
}

export type ScanModes = ZforgeConfig['securityScan'];
export type ScanFact = { state: 'clean' | 'fix' | 'person' | 'failed' | 'unscanned'; rounds: number };
export const SCAN_FIX_ROUNDS = 2;
export const SCAN_REASON_MAX = 300;
export const SCAN_RECORD_MAX = 1024 * 1024;

const FINDINGS_MAX = 500;
const PACKAGES_MAX = 150;
/** Bytes of the findings of each part, which leaves room for an allow on each of them. */
const FINDINGS_BYTES = 250 * 1024;
const PACKAGES_BYTES = 150 * 1024;
const CAP = { kind: 100, title: 200, file: 500, failed: 200, by: 100, ecosystem: 100, name: 200, version: 100, problem: 100, fixed: 5 } as const;

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const whole = z.number().int().nonnegative();
const allow = z.strictObject({ by: z.string().max(CAP.by), at: z.string().max(40), reason: z.string().min(1).max(SCAN_REASON_MAX), comment: whole }).optional();
const packageFinding = z
  .strictObject({
    id: z.string().regex(/^pkg-[0-9a-f]{6,64}$/),
    kind: z.enum(['problem', 'unreadable', 'stale', 'unversioned']),
    level: z.enum(['stop', 'warn']),
    ecosystem: z.string().max(CAP.ecosystem),
    name: z.string().max(CAP.name),
    version: z.string().max(CAP.version),
    file: z.string().max(CAP.file),
    problem: z.string().max(CAP.problem),
    title: z.string().max(CAP.title),
    severity: z.number().nullable(),
    fixed: z.array(z.string().max(CAP.version)).max(CAP.fixed),
    first: z.literal(true).optional(),
    state: z.enum(['open', 'allowed', 'gone']),
    allowed: allow,
  })
  .refine((f) => (f.state === 'allowed') === (f.allowed !== undefined));
const packagesPart = z.strictObject({
  state: z.enum(['unchanged', 'checked', 'no-lock-file']),
  of: z.string().regex(/^([0-9a-f]{64})?$/),
  failed: z.string().max(CAP.failed).nullable(),
  files: whole,
  existing: whole,
  unchecked: whole.optional(),
  found: z.array(packageFinding).max(PACKAGES_MAX),
  more: whole.optional(),
  moreSerious: whole.optional(),
});
const finding = z
  .strictObject({
    id: z.string().regex(/^leak-[0-9a-f]{6,64}$/),
    kind: z.string().max(CAP.kind),
    title: z.string().max(CAP.title),
    confidence: z.enum(['low', 'medium', 'high']),
    commit: sha,
    file: z.string().max(CAP.file).nullable(),
    line: whole.nullable(),
    inTip: z.boolean(),
    state: z.enum(['open', 'allowed']),
    allowed: allow,
  })
  .refine((k) => (k.state === 'allowed') === (k.allowed !== undefined));
const record = z.strictObject({
  version: z.literal(1),
  scannedTip: sha,
  base: sha,
  commits: whole,
  failed: z.string().max(CAP.failed).nullable(),
  fixRounds: whole.max(99),
  fixFrom: sha.optional(),
  keys: z.array(finding).max(FINDINGS_MAX),
  readTo: whole,
  more: whole.optional(),
  moreSerious: whole.optional(),
  packages: packagesPart.optional(),
  keysOff: z.literal(true).optional(),
});

/** Null for anything that is not a record of at most 1 MB. */
export function parseScanRecord(text: string): ScanRecord | null {
  if (new TextEncoder().encode(text).length > SCAN_RECORD_MAX) return null;
  try {
    const parsed = record.safeParse(JSON.parse(text));
    return parsed.success ? (parsed.data as ScanRecord) : null;
  } catch {
    return null;
  }
}

export const recordText = (r: ScanRecord): string => `${JSON.stringify(r, null, 2)}\n`;

const RANK = { high: 0, medium: 1, low: 2 } as const;

/** The first that fit, by rank and then order, in their order. */
function fitting<T>(list: T[], rank: (item: T) => number, max: number, maxBytes: number): T[] {
  const byRank = list.map((item, i) => [item, i] as const).sort(([a, i], [b, j]) => rank(a) - rank(b) || i - j);
  const kept = new Set<number>();
  let bytes = 0;
  for (const [item, i] of byRank) {
    bytes += new TextEncoder().encode(JSON.stringify(item, null, 2)).length;
    if (kept.size >= max || bytes > maxBytes) break;
    kept.add(i);
  }
  return list.filter((_, i) => kept.has(i));
}

/** `more` and `moreSerious` of a list that was cut. */
function cut<T>(all: T[], kept: T[], serious: (item: T) => boolean): { more?: number; moreSerious?: number } {
  const dropped = all.filter(serious).length - kept.filter(serious).length;
  return { ...(kept.length === all.length ? {} : { more: all.length - kept.length }), ...(dropped === 0 ? {} : { moreSerious: dropped }) };
}

/**
 * The record after a scan of base..tip. A finding the new scan no longer gives stays, as not in the file: the key was
 * on GitHub. A scan that failed keeps all of them.
 */
export function mergeScan(prev: ScanRecord | null, scan: KeyScan, o: { base: string; tip: string }): ScanRecord {
  const head = { version: 1 as const, scannedTip: o.tip, base: o.base };
  const carried = { fixRounds: prev?.fixRounds ?? 0, readTo: prev?.readTo ?? 0, ...(prev?.packages === undefined ? {} : { packages: prev.packages }) };
  if (!scan.ok) {
    return {
      ...head, commits: prev?.commits ?? 0, failed: scan.detail.slice(0, CAP.failed), ...carried, keys: prev?.keys ?? [],
      ...(prev?.more === undefined ? {} : { more: prev.more }),
      ...(prev?.moreSerious === undefined ? {} : { moreSerious: prev.moreSerious }),
    };
  }
  const before = new Map((prev?.keys ?? []).map((k) => [k.id, k]));
  const now = scan.findings.map((f): ScanRecord['keys'][number] => {
    const old = before.get(f.id);
    const next: ScanRecord['keys'][number] = {
      id: f.id, kind: f.kind.slice(0, CAP.kind), title: f.title.slice(0, CAP.title), confidence: f.confidence, commit: f.commit,
      file: f.file === null ? null : f.file.slice(0, CAP.file), line: f.line, inTip: f.inTip,
      state: 'open',
    };
    // A short id can repeat: an allow holds only for the same finding.
    const same = old !== undefined && old.kind === next.kind && old.commit === next.commit && old.file === next.file && old.line === next.line;
    return same && old.allowed !== undefined ? { ...next, state: 'allowed', allowed: old.allowed } : next;
  });
  const given = new Set(now.map((k) => k.id));
  const all = [...(prev?.keys ?? []).filter((k) => !given.has(k.id)).map((k) => ({ ...k, inTip: false })), ...now];
  const keys = fitting(all, (k) => RANK[k.confidence], FINDINGS_MAX, FINDINGS_BYTES);
  return { ...head, commits: scan.commits, failed: null, ...carried, keys, ...cut(all, keys, (k) => k.confidence !== 'low') };
}

type Package = PackagesPart['found'][number];

const capped = (f: PackageFinding): PackageFinding => ({
  id: f.id, kind: f.kind, level: f.level, ecosystem: f.ecosystem.slice(0, CAP.ecosystem), name: f.name.slice(0, CAP.name), version: f.version.slice(0, CAP.version),
  file: f.file.slice(0, CAP.file), problem: f.problem.slice(0, CAP.problem), title: f.title.slice(0, CAP.title), severity: f.severity,
  fixed: f.fixed.slice(0, CAP.fixed).map((v) => v.slice(0, CAP.version)), ...(f.first ? { first: f.first } : {}),
});

/** A short id can repeat: an allow holds only for the same finding. One of a file, not of a problem, is known by its path too. */
const samePackage = (a: Package, b: PackageFinding): boolean =>
  a.kind === b.kind && a.ecosystem === b.ecosystem && a.name === b.name && a.version === b.version && a.problem === b.problem && (b.kind === 'problem' || a.file === b.file);

/** The serious and open first. */
const packageRank = (f: Package): number => (f.level === 'stop' ? { open: 0, allowed: 1, gone: 2 }[f.state] : 3);

/**
 * The part after a look at the packages. What a good look no longer gives is `gone` when it held the change, stays when a
 * person allowed it, and is dropped otherwise, as is an open problem that the package now has at another version. A failed look keeps all, and `same` says that the newest good one holds.
 */
export function mergePackages(prev: PackagesPart | undefined, scan: PackageScan | { ok: true; state: 'same' }): PackagesPart {
  const old = prev ?? { state: 'checked' as const, of: '', failed: null, files: 0, existing: 0, found: [] };
  if (!scan.ok) return { ...old, failed: scan.detail.slice(0, CAP.failed) };
  if (scan.state === 'same') return { ...old, failed: null };
  const looked = scan.state === 'unchanged' ? { files: 0, existing: 0, findings: [] } : scan;
  const before = new Map(old.found.map((f) => [f.id, f]));
  const now = looked.findings.map((f): Package => {
    const next = capped(f);
    const was = before.get(next.id);
    return was?.allowed !== undefined && samePackage(was, next) ? { ...next, state: 'allowed', allowed: was.allowed } : { ...next, state: 'open' };
  });
  const given = new Set(now.map((f) => f.id));
  // Not seen is not repaired: nothing was read at all, or the finding's file was not. One that lost an include was read.
  const unread = new Set(looked.findings.filter((f) => f.kind === 'unreadable' && !f.partial).map((f) => f.file));
  const notSeen = (f: Package): boolean => scan.state === 'no-lock-file' || unread.has(f.file);
  // The same problem, or the same missing entry, at another version is the finding now: not repaired and open at once.
  const moved = (f: Package): boolean =>
    f.state === 'open' && f.kind !== 'unreadable' && !notSeen(f) &&
    now.some((n) => n.state === 'open' && n.kind === f.kind && n.ecosystem === f.ecosystem && n.name === f.name && n.version !== f.version &&
      (f.kind === 'stale' ? n.file === f.file : n.problem === f.problem));
  const left = old.found
    .filter((f) => !given.has(f.id) && !moved(f) && (f.state === 'allowed' || f.level === 'stop'))
    .map((f): Package => (f.state === 'open' && !notSeen(f) ? { ...f, state: 'gone' } : f));
  const all = [...left, ...now];
  const found = fitting(all, packageRank, PACKAGES_MAX, PACKAGES_BYTES);
  // A repaired one that did not fit is nothing anyone has to see.
  const live = (f: Package): boolean => f.state !== 'gone';
  return {
    state: scan.state, of: scan.of, failed: null, files: looked.files, existing: looked.existing, found,
    ...(scan.state === 'unchanged' || scan.unchecked === undefined ? {} : { unchecked: scan.unchecked }),
    ...cut(all.filter(live), found.filter(live), (f) => f.level === 'stop'),
  };
}

/** The key findings that hold a change: not allowed, and of medium or high confidence. */
export const openKeys = (r: ScanRecord): ScanRecord['keys'] => r.keys.filter((k) => k.state === 'open' && k.confidence !== 'low');
/** The package findings that hold a change. */
export const openPackages = (r: ScanRecord): Package[] => r.packages?.found.filter((f) => f.state === 'open' && f.level === 'stop') ?? [];

/** How many packages the newest look did not check; 0 where the package scan is off or gave no result. */
export const uncheckedPackages = (r: ScanRecord | null, modes: ScanModes): number =>
  modes.packages === 'off' || r?.packages === undefined || r.packages.failed !== null ? 0 : (r.packages.unchecked ?? 0);

/** The modes, with a part in `stop` mode that the record does not have taken as off: CI looks at it, not this computer. */
export function presentModes(r: ScanRecord | null, modes: ScanModes): ScanModes {
  if (r === null) return modes;
  return {
    secrets: modes.secrets === 'stop' && r.keysOff ? 'off' : modes.secrets,
    packages: modes.packages === 'stop' && r.packages === undefined ? 'off' : modes.packages,
  };
}

/** Files of a change's evidence folder that only zforge writes. They are put back after each agent run. */
const OWN_FILES = /^(ticket\.md|baseline\.json|cost\.json|network\.json|security-scan\.json|checks\.json|ai-review(-replies|-decisions|-posted)?\.json|deploy\.json)$/;

/** True for a finding no agent can repair: it is in such a file of change `change`, so a person deals with it. */
export function onlyZforgeWrites(file: string | null, change: string | undefined): boolean {
  const folder = `zforge-evidence/${change ?? ''}/`;
  return change !== undefined && file !== null && file.startsWith(folder) && OWN_FILES.test(file.slice(folder.length));
}

/**
 * `covered`: every commit after the scanned one changes only zforge's record files. Each part counts in `stop` mode only.
 * Undefined: nothing is held.
 */
export function scanFact(r: ScanRecord | null, o: { modes: ScanModes; covered: boolean; change?: string }): ScanFact | undefined {
  const keys = o.modes.secrets === 'stop';
  const packages = o.modes.packages === 'stop';
  if (!keys && !packages) return undefined;
  const rounds = r?.fixRounds ?? 0;
  if (r === null || !o.covered || (keys && r.keysOff) || (packages && r.packages === undefined)) return { state: 'unscanned', rounds };
  if ((keys && r.failed !== null) || (packages && r.packages!.failed !== null)) return { state: 'failed', rounds };
  // What did not fit can be neither shown nor allowed.
  if ((keys && (r.moreSerious ?? 0) > 0) || (packages && (r.packages!.moreSerious ?? 0) > 0)) return { state: 'person', rounds };
  const leaked = keys ? openKeys(r) : [];
  const bad = packages ? openPackages(r) : [];
  if (leaked.length + bad.length === 0) return { state: 'clean', rounds };
  const repairable = leaked.some((k) => k.inTip && !onlyZforgeWrites(k.file, o.change)) || bad.some((f) => f.kind !== 'problem' || f.fixed.length > 0);
  return { state: repairable ? 'fix' : 'person', rounds };
}
