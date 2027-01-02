import type { RunFacts } from '../gates/gates.js';

/** One pull request commit, as zforge's evidence trailers describe it. */
export interface EvidenceCommit {
  sha: string;
  /** Committer date (ISO). */
  at: string;
  subject: string;
  /** Files named by `Zforge-Evidence-Changed:`; empty when there is no such trailer. */
  changed: string[];
  /** The 64-hex `Zforge-Verified-Code:` value; null for `none` or no trailer. */
  verifiedCode: string | null;
  /** The commit carries a `Zforge-Verified-Code: ` line (any value), as the workflow tests it. */
  verifiedTrailer: boolean;
  /** A local run's evidence commit: a `Zforge-Local-Run: ` line and no `Zforge-Verified-Code` line, as the workflow tests it. */
  localRun: boolean;
  /** The values of the `Zforge-Road:` lines of a commit that zforge made (short, full, `stopped <code>`). */
  road?: string[];
}

type RawCommit = { sha: string; commit: { message: string; committer: { date: string } } };

const EVIDENCE_SUBJECT = 'zforge: evidence for';
const ROAD_SUBJECT = 'zforge: road for ';
/** The record that a deploy began (numbered files). zforge's renaming commit changes code and is none. */
const DEPLOY_SUBJECT = 'zforge: deploy for ';

/** A commit of zforge that holds records only: it changes no code. */
export const isRecord = (c: Pick<EvidenceCommit, 'subject'>): boolean => c.subject.startsWith(EVIDENCE_SUBJECT) || c.subject.startsWith(ROAD_SUBJECT) || c.subject.startsWith(DEPLOY_SUBJECT);

/** The commits of `/pulls/{n}/commits`, in the order the API returns them (oldest first). */
export function parseCommits(commits: RawCommit[]): EvidenceCommit[] {
  return commits.map((c) => {
    const lines = c.commit.message.split('\n');
    const changedLine = lines.find((l) => l.startsWith('Zforge-Evidence-Changed:'));
    const verifiedLines = lines.filter((l) => l.startsWith('Zforge-Verified-Code: '));
    // As the workflow reads it: the last valid value wins; anything else means not verified.
    const values = verifiedLines.map((l) => /^Zforge-Verified-Code: ([0-9a-f]{64}|none)$/.exec(l)?.[1]).filter(Boolean);
    const last = values[values.length - 1];
    const road = lines[0].startsWith('zforge: ')
      ? lines.map((l) => /^Zforge-Road: (short|full|stopped [0-9a-f]{64})$/.exec(l)?.[1]).filter((v): v is string => v !== undefined)
      : [];
    return {
      sha: c.sha,
      at: c.commit.committer.date,
      subject: lines[0],
      changed: changedLine ? changedLine.slice('Zforge-Evidence-Changed:'.length).trim().split(/\s+/).filter(Boolean) : [],
      verifiedCode: last && last !== 'none' ? last : null,
      verifiedTrailer: verifiedLines.length > 0,
      // As the workflow's local_pushed: a `Zforge-Local-Run: ` line and no Zforge-Verified-Code line (CI's own persist
      // commits carry one).
      localRun: lines.some((l) => l.startsWith('Zforge-Local-Run: ')) && !lines.some((l) => l.startsWith('Zforge-Verified-Code')),
      ...(road.length === 0 ? {} : { road }),
    };
  });
}

/**
 * The commits that carry the head's code: the newest commit that is not an evidence commit and every commit after it
 * (all commits when there is no such commit). As zforge's review commits: an approval given on any other commit
 * is stale, because code was pushed after it.
 */
export function currentCodeCommits(cs: EvidenceCommit[]): Set<string> {
  let from = 0;
  cs.forEach((c, i) => {
    if (!isRecord(c)) from = i;
  });
  return new Set(cs.slice(from).map((c) => c.sha));
}

/** Every commit whose `Zforge-Evidence-Changed:` lists `name`, oldest first. */
export const commitsListing = (cs: EvidenceCommit[], name: string): EvidenceCommit[] =>
  cs.filter((c) => c.changed.includes(name)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

const newestChanging = (cs: EvidenceCommit[], name: string): EvidenceCommit | undefined =>
  [...cs].reverse().find((c) => c.changed.includes(name));

/** Newest first: a code commit or a trailer decides; an evidence commit without a trailer is passed over. */
const deciderIndex = (newestFirst: EvidenceCommit[]): number =>
  newestFirst.findIndex((c) => !isRecord(c) || c.verifiedTrailer);

/** The CODE SIG the tip was verified at (the deciding commit's `Zforge-Verified-Code:`); null when the tip is not verified. */
export function verifiedCodeOf(cs: EvidenceCommit[]): string | null {
  const newestFirst = [...cs].reverse();
  const decider = deciderIndex(newestFirst);
  return decider >= 0 ? newestFirst[decider].verifiedCode : null;
}

/** GitHub lists at most this many commits of a pull request: a list this long may be cut. */
const COMMITS_CAP = 250;
const AGENT_STAGES: ReadonlySet<string> = new Set(['draft-spec', 'draft-plan', 'build', 'verify', 'ai-review', 'ai-fix', 'resolve', 'deploy']);

/**
 * How many agent runs change `id` needed beyond one per stage, from its evidence commits (`zforge: evidence for <id>
 * (<stage>)`, one per agent run): every repeat of a stage, and every fix run (`ai-fix`: the AI review's and a person's
 * `/zforge fix`). Not agent runs: zforge's other records (ticket, baseline, decisions, stamps, updates), the
 * deploy step's own commit (it names neither the cost nor the checkpoints, as the deploy agent's does) and the commits
 * CI makes when it checks a local run. A run that left no commit is not seen, so this is a lower bound. Null when it
 * cannot be told: no such commit, or a list GitHub may have cut.
 */
export function extraRunsOf(cs: EvidenceCommit[], id: string): number | null {
  if (cs.length >= COMMITS_CAP) return null;
  const prefix = `${EVIDENCE_SUBJECT} ${id} (`;
  const runs = new Map<string, number>();
  /** The stage of the local run CI is checking: its next commits of that stage belong to the same run. */
  let checking: string | null = null;
  for (const c of cs) {
    if (!c.subject.startsWith(prefix) || !c.subject.endsWith(')')) continue;
    // A conflict turn that did not solve them is recorded as (resolve-failed): the builder still ran.
    // A local run of the fix round of the key scan or of the checks is (scan-fix) or (checks-fix): a fix run, as CI's own, which is (ai-fix).
    const stage = c.subject.slice(prefix.length, -1).replace(/^resolve-failed$/, 'resolve').replace(/^(?:scan|checks)-fix$/, 'ai-fix');
    if (!AGENT_STAGES.has(stage)) continue;
    // Only an agent run in CI adds to the cost.
    const cost = c.changed.includes('cost.json');
    if (stage === 'deploy' && !c.localRun && !cost && !c.changed.includes('checkpoints.json')) continue;
    if (!c.localRun && stage === checking && !cost) continue;
    checking = c.localRun ? stage : null;
    runs.set(stage, (runs.get(stage) ?? 0) + 1);
  }
  if (runs.size === 0) return null;
  return [...runs].reduce((s, [stage, n]) => s + (stage === 'ai-fix' ? n : n - 1), 0);
}

/** The gate facts the commits show; `deployJson` is `deploy.json` at the head (anything but `success: true` is not deployed). */
export function factsFromCommits(cs: EvidenceCommit[], deployJson: unknown): RunFacts {
  const spec = newestChanging(cs, 'spec.md');
  const plan = newestChanging(cs, 'plan.md');
  const facts: RunFacts = {
    specDrafted: spec !== undefined,
    planDrafted: plan !== undefined,
    built: newestChanging(cs, 'test-output.txt') !== undefined,
    verified: false,
    deployed: (deployJson as { success?: unknown } | null)?.success === true,
  };
  if (spec) facts.specUpdatedAt = spec.at;
  if (plan) facts.planUpdatedAt = plan.at;

  const newestFirst = [...cs].reverse();
  const decider = deciderIndex(newestFirst);
  const code = decider >= 0 ? newestFirst[decider].verifiedCode : null;
  if (code !== null) {
    facts.verified = true;
    let since = newestFirst[decider].at;
    for (const c of newestFirst.slice(decider + 1)) {
      if (c.verifiedCode === code) since = c.at;
      else if (isRecord(c) && !c.verifiedTrailer) continue;
      else break;
    }
    facts.deployUpdatedAt = since;
  }
  return facts;
}
