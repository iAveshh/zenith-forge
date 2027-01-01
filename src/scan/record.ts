/**
 * The record of a change's key scan (`security-scan.json`) and what the stage machine reads from it. No node imports:
 * gates.ts uses this, and the status app bundles gates.ts.
 */
import { z } from 'zod';
import type { KeyFinding, KeyScan } from './keys.js';

export interface ScanRecord {
  version: 1;
  scannedTip: string;
  base: string;
  commits: number;
  /** Why the newest scan gave no result; null after a good one. */
  failed: string | null;
  fixRounds: number;
  keys: (KeyFinding & { state: 'open' | 'allowed'; allowed?: { by: string; at: string; reason: string; comment: number } })[];
  /** The newest `/zforge allow` comment that was handled. */
  readTo: number;
  /** How many findings did not fit, and how many of those are medium or high. */
  more?: number;
  moreSerious?: number;
}

export type ScanFact = { state: 'clean' | 'fix' | 'person' | 'failed' | 'unscanned'; rounds: number };
export const SCAN_FIX_ROUNDS = 2;
export const SCAN_REASON_MAX = 300;
export const SCAN_RECORD_MAX = 1024 * 1024;

const FINDINGS_MAX = 500;
/** Bytes of the findings, which leaves room for an allow on each of them. */
const FINDINGS_BYTES = 450 * 1024;
const CAP = { kind: 100, title: 200, file: 500, failed: 200, by: 100 } as const;

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const whole = z.number().int().nonnegative();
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
    allowed: z.strictObject({ by: z.string().max(CAP.by), at: z.string().max(40), reason: z.string().min(1).max(SCAN_REASON_MAX), comment: whole }).optional(),
  })
  .refine((k) => (k.state === 'allowed') === (k.allowed !== undefined));
const record = z.strictObject({
  version: z.literal(1),
  scannedTip: sha,
  base: sha,
  commits: whole,
  failed: z.string().max(CAP.failed).nullable(),
  fixRounds: whole.max(99),
  keys: z.array(finding).max(FINDINGS_MAX),
  readTo: whole,
  more: whole.optional(),
  moreSerious: whole.optional(),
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

/** The most serious that fit, by confidence and then order, in their order. */
function fitting(keys: ScanRecord['keys']): ScanRecord['keys'] {
  const bySeverity = keys.map((k, i) => [k, i] as const).sort(([a, i], [b, j]) => RANK[a.confidence] - RANK[b.confidence] || i - j);
  const kept = new Set<number>();
  let bytes = 0;
  for (const [k, i] of bySeverity) {
    bytes += new TextEncoder().encode(JSON.stringify(k, null, 2)).length;
    if (kept.size >= FINDINGS_MAX || bytes > FINDINGS_BYTES) break;
    kept.add(i);
  }
  return keys.filter((_, i) => kept.has(i));
}

/**
 * The record after a scan of base..tip. A finding the new scan no longer gives stays, as not in the file: the key was
 * on GitHub. A scan that failed keeps all of them.
 */
export function mergeScan(prev: ScanRecord | null, scan: KeyScan, o: { base: string; tip: string }): ScanRecord {
  const head = { version: 1 as const, scannedTip: o.tip, base: o.base };
  const carried = { fixRounds: prev?.fixRounds ?? 0, readTo: prev?.readTo ?? 0 };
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
  const keys = fitting(all);
  const serious = (list: ScanRecord['keys']): number => list.filter((k) => k.confidence !== 'low').length;
  const dropped = serious(all) - serious(keys);
  return {
    ...head, commits: scan.commits, failed: null, ...carried, keys,
    ...(keys.length === all.length ? {} : { more: all.length - keys.length }), ...(dropped === 0 ? {} : { moreSerious: dropped }),
  };
}

/** Files of a change's evidence folder that only zforge writes. They are put back after each agent run. */
const OWN_FILES = /^(ticket\.md|baseline\.json|cost\.json|network\.json|security-scan\.json|ai-review(-replies|-decisions|-posted)?\.json|deploy\.json)$/;

/** True for a finding no agent can repair: it is in such a file of change `change`, so a person deals with it. */
export function onlyZforgeWrites(file: string | null, change: string | undefined): boolean {
  const folder = `zforge-evidence/${change ?? ''}/`;
  return change !== undefined && file !== null && file.startsWith(folder) && OWN_FILES.test(file.slice(folder.length));
}

/** `covered`: every commit after the scanned one changes only zforge's record files. Undefined: nothing is held. */
export function scanFact(r: ScanRecord | null, o: { mode: 'stop' | 'warn' | 'off'; covered: boolean; change?: string }): ScanFact | undefined {
  if (o.mode !== 'stop') return undefined;
  const rounds = r?.fixRounds ?? 0;
  if (r === null || !o.covered) return { state: 'unscanned', rounds };
  if (r.failed !== null) return { state: 'failed', rounds };
  const open = r.keys.filter((k) => k.state === 'open' && k.confidence !== 'low');
  // What did not fit can be neither shown nor allowed.
  if ((r.moreSerious ?? 0) > 0) return { state: 'person', rounds };
  return { state: open.length === 0 ? 'clean' : open.some((k) => k.inTip && !onlyZforgeWrites(k.file, o.change)) ? 'fix' : 'person', rounds };
}
