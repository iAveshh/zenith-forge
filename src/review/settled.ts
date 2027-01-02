/**
 * The records a run job holds from before a settle commit (W128) that came while it worked, before the job saves them
 * again. A commit's subject cannot be told from an agent's own, so nothing is ever taken FROM what the commit left:
 * what stood at the commit the job started on (`was`) and settle did not leave is taken out of what the job holds
 * (`held`). An agent's
 * own "settle" commit can then only take trust away. Every result holds at most what `held` held.
 */
import { basename } from 'node:path';

type Item = Record<string, unknown>;

const json = (text: string | null): unknown => {
  try {
    return text === null ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
};
const isObject = (v: unknown): v is Item => v !== null && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): string => JSON.stringify(v) ?? '';
/** `mine` without what stood in `was` and is not in `left`. */
const kept = (mine: unknown[], was: unknown, left: unknown): unknown[] => {
  const [w, l] = [was, left].map((v) => new Set((Array.isArray(v) ? v : []).map(key))) as [Set<string>, Set<string>];
  return mine.filter((x) => !w.has(key(x)) || l.has(key(x)));
};
/** A finding closed on somebody's word, which keeps the reviewer from raising it again: a forged one must not stay. */
const bySomebody = (f: Item): boolean => f['dismissed'] !== undefined || f['status'] === 'accepted' || f['closedBy'] === 'dismissed' || f['closedBy'] === 'not-confirmed';

/** The review record: not green and for no code, so a full review is due; history, open findings and restarts stay.
 * `left` only says which closings stand: no value is copied from it, as anyone can write a settle commit. */
function review(held: Item, left: unknown): Item {
  const l = isObject(left) ? left : {};
  let reopened = false;
  const findings = (name: string): unknown => {
    if (!Array.isArray(held[name])) return held[name];
    const there = new Set((Array.isArray(l[name]) ? (l[name] as unknown[]) : []).map(key));
    return (held[name] as unknown[]).map((f) => {
      if (!isObject(f) || !bySomebody(f) || there.has(key(f))) return f;
      reopened = true;
      const { dismissed: _d, closedRound: _r, closedBy: _b, closedAt: _a, secondLook: _s, ...rest } = f;
      return { ...rest, status: 'open' };
    });
  };
  const out: Item = { ...held, codeSig: 'none', green: false, findings: findings('findings'), bodyOnly: findings('bodyOnly') };
  // A dismissal that was undone is read from the pull request again, from the first comment on.
  if (reopened) delete out['dismissReadTo'];
  return out;
}

/**
 * What the job saves of the record at `file`: `held` as text, or null to remove it. `was` is the record at the commit the job
 * started on, `left` the one in the settle commit (null: none).
 */
export function heldAfterSettle(file: string, held: string, was: string, left: string | null): string | null {
  // The scan record is always marked for a new scan, and the checks' for new checks, whatever a settle commit (anyone's) holds.
  if (held === left && !['security-scan.json', 'checks.json'].includes(basename(file))) return held;
  const [h, w, l] = [json(held), json(was), json(left)];
  const text = (v: unknown): string => JSON.stringify(v, null, 2);
  switch (basename(file)) {
    case 'ai-review.json':
      // The same round as the one under the commit (its time), so not one this job made.
      if (!isObject(h) || !isObject(w)) return held === was ? null : held;
      return h['at'] === w['at'] ? text(review(h, l)) : held;
    case 'ai-review-replies.json':
    case 'ai-review-decisions.json':
      if (!isObject(h) || !isObject(w)) break;
      return text(Object.fromEntries(Object.entries(h).filter(([k, v]) => key(v) !== key(w[k]) || (isObject(l) && key(v) === key(l[k])))));
    case 'ai-review-posted.json':
      if (!isObject(h) || !isObject(w)) break;
      return text(Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Array.isArray(v) ? kept(v, w[k], isObject(l) ? l[k] : undefined) : v])));
    case 'security-scan.json': {
      if (!isObject(h) || !Array.isArray(h['keys'])) break;
      // As anyone can write a settle commit, nothing is taken from it: it only says which allows still stand.
      const found = (v: unknown, part: 'keys' | 'found'): unknown[] => {
        const list = !isObject(v) ? undefined : part === 'keys' ? v['keys'] : isObject(v['packages']) ? v['packages']['found'] : undefined;
        return Array.isArray(list) ? (list as unknown[]) : [];
      };
      const allows = (v: unknown): Set<string> =>
        new Set([...found(v, 'keys'), ...found(v, 'found')].flatMap((k) => (isObject(k) && k['allowed'] !== undefined ? [key([k['id'], k['allowed']])] : [])));
      const [before, after] = [allows(w), allows(l)];
      let reopened = false;
      const reopen = (list: unknown[]): unknown[] => list.map((k) => {
        if (!isObject(k) || k['allowed'] === undefined) return k;
        const id = key([k['id'], k['allowed']]);
        if (!before.has(id) || after.has(id)) return k;
        reopened = true;
        const { allowed: _a, ...rest } = k;
        return { ...rest, state: 'open' };
      });
      const keys = reopen(h['keys'] as unknown[]);
      // '': the packages are looked at again, as the keys are.
      const packages = isObject(h['packages']) ? { packages: { ...h['packages'], found: reopen(found(h, 'found')), of: '' } } : {};
      // No commit: nothing counts as scanned, so the next pass scans again.
      return `${text({ ...h, keys, ...packages, ...(reopened ? { readTo: 0 } : {}), scannedTip: '0'.repeat(40) })}\n`;
    }
    case 'checks.json': {
      if (!isObject(h) || !isObject(h['parts'])) break;
      // As for the scan: the settle commit only says which allows still stand.
      const allows = (v: unknown): Set<string> => new Set(Object.values(isObject(v) && isObject(v['parts']) ? v['parts'] : {})
        .flatMap((p) => (isObject(p) && p['allowed'] !== undefined ? [key(p['allowed'])] : [])));
      const [before, after] = [allows(w), allows(l)];
      let reopened = false;
      const parts = Object.fromEntries(Object.entries(h['parts']).map(([kind, p]) => {
        if (!isObject(p) || p['allowed'] === undefined || !before.has(key(p['allowed'])) || after.has(key(p['allowed']))) return [kind, p];
        reopened = true;
        const { allowed: _a, ...rest } = p;
        return [kind, rest];
      }));
      // For no code, so the checks run again; and on the base too, whose stored result a dead job could have written.
      return `${text({ ...h, codeSig: '', parts, bases: {}, ...(reopened ? { readTo: 0 } : {}) })}\n`;
    }
    case 'checkpoints.json':
      // A STOP only holds work back: none is taken out.
      if (!Array.isArray(h)) return held;
      return text(h.filter((r) => (isObject(r) && r['verdict'] === 'stop') || kept([r], w, l).length === 1));
  }
  return held === was ? null : held;
}
