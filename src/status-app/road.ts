/**
 * The road of a small ticket as a card shows it. The app measures nothing: it reads zforge's own lines on the branch
 * and zforge's own comments, and says no more than they do. Its sentences are fixed words.
 */
import { isGateRecord, isZforge, type Identity } from '../github/identity.js';
import type { LabelEvent } from '../github/client.js';
import { bySize, isRoadAccepted, SMALL_LABEL, type RoadWhy } from '../road/road.js';
import { saysShortRoad } from '../road/texts.js';
import type { RawComment } from './timeline.js';
import { isRecord, type EvidenceCommit } from './trailers.js';

export interface RoadView {
  /** short: without a plan. stopped: it no longer fits and waits. accepted: taken as built, with the full check. */
  state: 'short' | 'stopped' | 'accepted';
  /** With stopped, when zforge's comment for this code says it. */
  reason?: string;
  /** With stopped: what a person can do. */
  todo?: string;
}

const REASONS: Record<RoadWhy, string> = {
  size: 'it is larger than a small change',
  'never-path': 'it touches a file that a small change may not touch',
  unreadable: 'zforge cannot measure it',
  'no-label': `the label ${SMALL_LABEL} was taken off`,
  'ai-review-off': 'the AI review is switched off',
  'high-risk': 'it is high risk now',
  disabled: 'the short road is switched off',
  'not-allowed': `a person who may approve did not add the label ${SMALL_LABEL}`,
  late: `the label ${SMALL_LABEL} was added after the spec was approved`,
  'no-spec-gate': 'the settings ask for no approval of the spec',
  'plan-exists': 'a plan was already written',
};
const ACCEPT = 'Add the label zforge:plan-approved to accept it as built';

/** A record that zforge writes only for a change that goes on: after a stop it says that the stop is over. */
const WENT_ON = /^zforge: evidence for \S+ \((?:ai-review|verify|deploy|await-decision)\)$/;

const STOP_COMMENT = /^<!-- zforge:road-stop ([0-9a-f]{64}) ([a-z-]+) -->/;

/** The newest reason zforge gave for stopping `code`. */
function reasonOf(comments: RawComment[], who: Identity, code: string): RoadWhy | undefined {
  const said = comments
    .filter((m) => isZforge({ login: m.user?.login ?? '', ...(typeof m.user?.id === 'number' ? { authorId: m.user.id } : {}) }, who))
    .map((m) => STOP_COMMENT.exec(m.body ?? ''))
    .filter((x) => x !== null && x[1] === code)
    .pop();
  const why = said?.[2];
  return why !== undefined && why in REASONS ? (why as RoadWhy) : undefined;
}

/** Whether zforge said the change takes the short road, while the label that says so is still on. Before the build only. */
function taken(o: RoadInput): boolean {
  if (!o.open || !o.labels.includes(SMALL_LABEL)) return false;
  const added = (label: string): number => o.events.filter((e) => e.label === label && e.action === 'labeled').map((e) => Date.parse(e.createdAt ?? '')).pop() ?? NaN;
  // Taken off and added again after the approval: it does not count until the spec is approved again.
  if (added(SMALL_LABEL) > added('zforge:spec-approved')) return false;
  return o.comments.some((m) => isZforge({ login: m.user?.login ?? '', ...(typeof m.user?.id === 'number' ? { authorId: m.user.id } : {}) }, o.who) && saysShortRoad(m.body ?? ''));
}

export interface RoadInput {
  commits: EvidenceCommit[];
  comments: RawComment[];
  events: LabelEvent[];
  /** The labels of the pull request and of its issue. */
  labels: string[];
  who: Identity;
  /** The settings leave the short road open: it is switched on, the AI review runs and the change is not high risk. */
  open: boolean;
}

/** The road and, when stopped, since when. Undefined: the normal road, or nothing that says otherwise. */
export function roadOf(o: RoadInput): { view: RoadView; stoppedAt?: string } | undefined {
  const has = (c: EvidenceCommit, line: string): boolean => c.road?.includes(line) === true;
  // As zforge: the line full is believed only with zforge's own comment of the acceptance.
  if (o.commits.some((c) => has(c, 'full'))
    && o.comments.some((m) => isGateRecord({ login: m.user?.login ?? '' }) && isRoadAccepted(m.body ?? ''))) return { view: { state: 'accepted' } };
  const built = o.commits.some((c) => has(c, 'short'));
  let at = -1;
  o.commits.forEach((c, i) => { if (c.road?.some((l) => l.startsWith('stopped ')) === true) at = i; });
  // The stop holds while nothing followed it but records that a waiting change can get: after other code zforge measures again.
  if (at >= 0 && o.commits.slice(at + 1).every((c) => isRecord(c) && !has(c, 'short') && !WENT_ON.test(c.subject))) {
    const stop = o.commits[at]!;
    const code = stop.road!.find((l) => l.startsWith('stopped '))!.slice('stopped '.length);
    const said = reasonOf(o.comments, o.who, code);
    // The label is on again: whether the change goes on is not known here, so the old reason is not claimed.
    const why = said === 'no-label' && o.labels.includes(SMALL_LABEL) ? undefined : said;
    const todo = why === undefined ? 'Read the newest zforge comment on the pull request.'
      : bySize({ why }) ? `${ACCEPT}, or comment /zforge fix and say what to leave out.` : `${ACCEPT}.`;
    return { view: { state: 'stopped', ...(why === undefined ? {} : { reason: REASONS[why] }), todo }, stoppedAt: stop.at };
  }
  if (built) return { view: { state: 'short' } };
  return o.commits.some((c) => c.changed.includes('plan.md')) || !taken(o) ? undefined : { view: { state: 'short' } };
}
