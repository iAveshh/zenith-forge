/**
 * The records a run job holds from before a settle commit (W128) that came while it worked, before the job saves them
 * again. A commit's subject cannot be told from an agent's own, so nothing is ever taken FROM what the commit left:
 * what stood under the commit (`was`) and settle did not leave is taken out of what the job holds (`held`). An agent's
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

/** The review record: not green and for no code, so a full review is due; history, open findings and restarts stay. */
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
  if (typeof l['restarts'] === 'number' && l['restarts'] > Number(held['restarts'] ?? 0)) out['restarts'] = l['restarts'];
  // A dismissal that was undone is read from the pull request again.
  if (reopened) {
    if (l['dismissReadTo'] === undefined) delete out['dismissReadTo'];
    else out['dismissReadTo'] = l['dismissReadTo'];
  }
  return out;
}

/**
 * What the job saves of the record at `file`: `held` as text, or null to remove it. `was` is the record under the settle
 * commit, `left` the one in it (null: none).
 */
export function heldAfterSettle(file: string, held: string, was: string, left: string | null): string | null {
  if (held === left) return held;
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
    case 'checkpoints.json':
      // A STOP only holds work back: none is taken out.
      if (!Array.isArray(h)) return held;
      return text(h.filter((r) => (isObject(r) && r['verdict'] === 'stop') || kept([r], w, l).length === 1));
  }
  return held === was ? null : held;
}
