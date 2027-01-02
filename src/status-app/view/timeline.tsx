import { addRows, type SpendRow } from '../../evidence/spend.js';
import type { ChangeView } from '../change.js';
import { ageText, limitText } from '../text.js';
import type { Row, Span, TimelineEntry } from '../timeline.js';
import { stageSpend } from './controls.js';
import { reducedMotion } from './motion.js';
import { useOpened } from './opened.js';
import { AgentBars, usdText } from './spend.js';

// Types only from ../timeline.js: its runtime code reads GitHub and must stay out of the view bundle.
export const ROWS: readonly Row[] = ['spec', 'plan', 'build', 'verify', 'review', 'deploy'];
/** The rows of a repository with the AI reviewer off: no review row. */
const ROWS_OFF: readonly Row[] = ROWS.filter((r) => r !== 'review');

/** The rows a change shows: the review row only when its repository has the AI reviewer on. */
export const rowsOf = (v: ChangeView): readonly Row[] => (v.aiReview === true ? ROWS : ROWS_OFF);
/** The stages of a board: with a review stage when the AI reviewer is on. */
export const stagesFor = (ai: boolean): readonly Row[] => (ai ? ROWS : ROWS_OFF);
export const ROW_OF_STAGE: Record<ChangeView['stage'], Row | null> = {
  'draft-spec': 'spec',
  'await-spec-approval': 'spec',
  'await-spec-answer': 'spec',
  'draft-plan': 'plan',
  'await-plan-approval': 'plan',
  build: 'build',
  'scan-fix': 'verify',
  'await-scan': 'verify',
  'checks-fix': 'verify',
  'await-checks': 'verify',
  verify: 'verify',
  // A copy of ROW_OF_STAGE in ../timeline.ts: keep the two in step.
  'ai-review': 'review',
  'ai-fix': 'review',
  // The builder solving text conflicts (the merge line).
  resolve: 'build',
  'await-decision': 'review',
  'await-ai-review-help': 'review',
  'await-review': 'verify',
  ci: 'verify',
  'ci-fix': 'verify',
  'await-ci': 'verify',
  'await-deploy-approval': 'deploy',
  deploy: 'deploy',
  'pending-deployment': 'deploy',
  done: null,
};

/**
 * b agent working, p the AI reviewer working, y waiting on a person (or a local run), o waiting on a person's decision,
 * r failed, g done, m nothing known.
 */
export type Tone = 'b' | 'p' | 'y' | 'o' | 'r' | 'g' | 'm';

/** The typical stage length when there are too few samples. */
const DEFAULT_MEDIAN_MS = 180_000;

const WAITING_ON: Partial<Record<ChangeView['stage'], string>> = {
  'await-spec-approval': 'waiting on spec approval',
  'await-spec-answer': 'waiting on an answer',
  'await-plan-approval': 'waiting on plan approval',
  'await-decision': 'waiting on a decision',
  'await-ai-review-help': 'AI review paused · waiting on a person',
  'await-review': 'waiting on review',
  'await-deploy-approval': 'waiting on deploy approval',
  ci: 'waiting on your CI',
  'await-ci': 'waiting on your CI',
  'await-scan': 'waiting on a person: the security scan',
  'await-checks': 'waiting on a person: the lint or type check',
  'pending-deployment': 'waiting on deploy approval',
};

const t = (iso: string | null): number | null => {
  const ms = iso === null ? NaN : Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

/** Milliseconds since `since`; `null` for a missing or unparsable time, and never negative (a clock ahead of ours reads 0). */
export function elapsed(since: string | null, now: number): number | null {
  const at = t(since);
  return at === null ? null : Math.max(0, now - at);
}

/** The waiting stripe's classes: it moves, unless the person asked for less motion. */
const stripe = (tone: string): string | undefined => (tone !== 'y' ? undefined : reducedMotion() ? 'stripe no-motion' : 'stripe');

/** A change that was built on the short road and no longer fits it waits for a person, not for a plan. */
export const stoppedShort = (v: ChangeView): boolean => v.road?.state === 'stopped' && v.stage === 'await-plan-approval';
export const NOT_SMALL = 'no longer fits the short road';

/** The row the change is on now: its timeline's current row, else its stage's row; null once done. */
export function currentRow(v: ChangeView): Row | null {
  return v.timeline.find((e) => e.state === 'current')?.row ?? ROW_OF_STAGE[v.stage];
}

/** The round the AI reviewer is running: the one after the round recorded at the head. */
export const runningRound = (v: ChangeView): number => (v.review?.round ?? 0) + 1;

/**
 * The AI review's rounds in words: the last finished round, and while the reviewer runs, the running one
 * (`round 1 · round 2 running`); empty with neither.
 */
export function roundsText(v: ChangeView): string {
  const done = v.review === undefined ? [] : [`round ${v.review.round}`];
  return [...done, ...(v.current.kind === 'ai-review' ? [`round ${runningRound(v)} running`] : [])].join(' · ');
}

/** The AI reviewer has approved the tip and the change now waits on a person (a review or deploy approval). */
export const aiApproved = (v: ChangeView): boolean => v.aiReview === true && v.review?.green === true && v.current.kind === 'waiting';

/** The change's state in words and colour; its timer is rendered apart (see `timerText`). */
export function rowStatus(v: ChangeView): { text: string; tone: Tone } {
  const row = currentRow(v) ?? 'deploy';
  switch (v.current.kind) {
    case 'agent-ci':
    case 'agent-local':
      return { text: `${row} · agent`, tone: 'b' };
    case 'ai-review':
      // The reviewer runs the round after the one recorded at the head.
      return { text: `review · round ${runningRound(v)}`, tone: 'p' };
    case 'waiting-decision':
      return { text: 'waiting on your decision', tone: 'o' };
    case 'waiting':
      if (aiApproved(v)) return { text: 'AI approved · waiting on you', tone: 'y' };
      if (stoppedShort(v)) return { text: `waiting: ${NOT_SMALL}`, tone: 'y' };
      // With approvals.reviewersOnly the card says that not any writer is waited for.
      return { text: `${WAITING_ON[v.stage] ?? 'waiting on a person'}${v.approvers === undefined ? '' : ' by a reviewer'}`, tone: 'y' };
    case 'waiting-local':
      return { text: 'waiting for a local run', tone: 'y' };
    case 'limited':
      // Amber as a wait: a person comments /zforge after the reset.
      return { text: limitText(v), tone: 'y' };
    case 'failed':
      return { text: `${row} failed`, tone: 'r' };
    case 'done':
      return { text: 'done', tone: 'g' };
    default:
      return { text: v.status, tone: 'm' };
  }
}

/** How far a running stage's bar fills: elapsed over the stage's typical length, never past 0.9 until it ends. */
export function barFill(elapsedMs: number, medianMs: number): number {
  if (!(medianMs > 0)) return 0.9;
  return Math.min(0.9, Math.max(0, elapsedMs / medianMs));
}

/** A duration as `4m05s` under an hour, `2h 10m` under a day, then `1d 2h`. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return ageText(ms);
}

/** An agent (the builder or the AI reviewer) is at work on the change. */
const agentAtWork = (v: ChangeView): boolean => v.current.kind === 'agent-ci' || v.current.kind === 'agent-local' || v.current.kind === 'ai-review';

/** The timer says how long ago a run stopped, not how long it has waited. */
const stopped = (v: ChangeView): boolean => v.current.kind === 'failed' || v.current.kind === 'limited';

/** The timer after the status words: time in the current state; `running` for an agent with no known start. */
export function timerText(v: ChangeView, now: number): string {
  const ms = elapsed(v.current.since, now);
  if (ms === null) return agentAtWork(v) ? 'running' : '';
  if (v.current.kind === 'done') return '';
  return stopped(v) ? `${clock(ms)} ago` : clock(ms);
}

/** Where a span ends: an open one at the card's clock, not at the time the server read it. */
const endOf = (s: Span, now: number): number => (s.open ? now : (t(s.to) ?? now));

const spanMs = (spans: Span[], now: number) =>
  spans.reduce((sum, s) => {
    const from = t(s.from);
    return from === null ? sum : sum + Math.max(0, endOf(s, now) - from);
  }, 0);

/** The state of one stage segment in a stage bar. */
export type SegTone = Tone | 'n' | 'todo';
/** Each of the five rows' segment colour: done green, the current row in the change's tone, not-needed grey. */
export function segTones(v: ChangeView): SegTone[] {
  const tone = rowStatus(v).tone;
  return rowsOf(v).map((row) => {
    const e = v.timeline.find((x) => x.row === row);
    if (e === undefined) return 'todo';
    return e.state === 'done' ? 'g' : e.state === 'current' ? tone : e.state === 'not-needed' ? 'n' : 'todo';
  });
}

/** Five small segments; a running one fills to `barFill`. */
export function StageBar(p: { v: ChangeView; medianMs: Partial<Record<Row, number>> | null; now: number; mini?: boolean }) {
  const tones = segTones(p.v);
  const row = currentRow(p.v);
  const ms = elapsed(p.v.current.since, p.now);
  const running = ms !== null && agentAtWork(p.v);
  return (
    <span class={p.mini ? 'segs mini' : 'segs'} data-n={rowsOf(p.v).length === 6 ? '6' : undefined} aria-hidden="true">
      {rowsOf(p.v).map((r, i) => {
        const tone = tones[i] ?? 'todo';
        const fill = tone === 'todo' ? 0 : r === row && running && ms !== null ? barFill(ms, p.medianMs?.[r] ?? DEFAULT_MEDIAN_MS) : 1;
        return (
          <span key={r} class="sg" data-tone={tone}>
            <i class={stripe(tone)} style={{ transform: `scaleX(${fill})` }} />
          </span>
        );
      })}
    </span>
  );
}

/** An agent (the builder or the AI reviewer) works: the tone spins. */
const spins = (t: Tone): boolean => t === 'b' || t === 'p';

/** A spinner while an agent works, else a dot in the change's colour. */
export function StatusIcon(p: { tone: Tone }) {
  return spins(p.tone) ? <span class="spin" data-tone={p.tone} aria-hidden="true" /> : <span class="dot" data-tone={p.tone} aria-hidden="true" />;
}

/** A header count: `3 working` with a spinner (a still dot when nothing works), or a toned dot; with `onClick` a filter. */
export function Pill(p: { id: string; tone: Tone; n: number; label: string; pressed?: boolean; onClick?(): void }) {
  const body = (
    <>
      {spins(p.tone) && p.n > 0 ? <span class="spin" data-tone={p.tone} aria-hidden="true" /> : <span class="dot" data-tone={p.tone} aria-hidden="true" />}
      {p.n} {p.label}
    </>
  );
  return p.onClick ? (
    <button type="button" class="pill" data-pill={p.id} aria-pressed={p.pressed === true} onClick={p.onClick}>
      {body}
    </button>
  ) : (
    <span class="pill" data-pill={p.id}>
      {body}
    </span>
  );
}

/** A wait as `48m` under an hour, `2h 14m` under a day, then `1d 2h`. */
export function waitText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  return minutes >= 60 && minutes < 1440 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : ageText(ms);
}

/** A row's state in a few words with its timer: seconds only while an agent works. */
export function rowTimer(v: ChangeView, now: number): { agent: boolean; timer: string } {
  const agent = agentAtWork(v);
  const ms = elapsed(v.current.since, now);
  if (ms === null) return { agent, timer: agent ? 'running' : '' };
  if (v.current.kind === 'done') return { agent, timer: '' };
  return { agent, timer: agent ? clock(ms) : stopped(v) ? `${waitText(ms)} ago` : waitText(ms) };
}

const MARK: Record<string, string> = { done: '✓', b: '◌', p: '◌', y: '●', o: '◆', r: '✕' };

const DATE = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const at = (iso: string): string => (t(iso) === null ? 'unknown' : DATE.format(t(iso)!));
const lasted = (span: Span, now: number): string => {
  const from = t(span.from);
  return from === null ? 'unknown' : clock(endOf(span, now) - from);
};

interface Agents { rows: readonly SpendRow[]; reported: boolean }

/** The dollars of some agents together; empty without one, so a stage with no figure says nothing. */
const agentsUsd = (a: Agents): string => (a.rows.length === 0 ? '' : usdText(addRows('Total', a.rows), a.reported));

/** A line's agents as the card's usual table. */
function AgentTable(p: Agents) {
  return p.rows.length === 0 ? null : <AgentBars spend={{ rows: [...p.rows], total: addRows('Total', p.rows), by: { api: 0, licence: 0, unrecorded: 0 }, noFigure: 0, reported: p.reported }} />;
}

function Line(p: { e: TimelineEntry; v: ChangeView; tone: Tone; medianMs: number; now: number; agents: Agents }) {
  const { e, v, now, agents } = p;
  const [open, toggle] = useOpened(`stage:${v.pr}:${e.row}`);
  const ms = elapsed(v.current.since, now);
  let bar = null;
  let time = '';
  let mark = '';
  if (e.state === 'done') {
    const agent = spanMs(e.agent, now);
    const wait = spanMs(e.wait, now);
    // No agent run is known for many done stages (a run that left no evidence commit): say done, not 0m00s.
    time = agent > 0 ? clock(agent) : e.local ? 'done locally' : 'done';
    mark = MARK['done'] ?? '';
    // Two parts: agent time, then the wait on the gate; a stage with no known times fills whole.
    bar =
      agent + wait === 0 ? (
        <i class="tl-part" data-part="done" style={{ flexGrow: 1 }} />
      ) : (
        <>
          <i class="tl-part" data-part="agent" style={{ flexGrow: agent }} />
          <i class="tl-part" data-part="wait" style={{ flexGrow: wait }} />
        </>
      );
  } else if (e.state === 'current') {
    const running = spins(p.tone);
    const fill = running ? (ms === null ? 0 : barFill(ms, p.medianMs)) : 1;
    time = running ? (ms === null ? 'running' : clock(ms)) : p.tone === 'y' || p.tone === 'o' ? (ms === null ? '' : clock(ms)) : '—';
    mark = MARK[p.tone] ?? '';
    const extra = stripe(p.tone);
    bar = <i class={extra === undefined ? 'tl-fill' : `tl-fill ${extra}`} data-tone={p.tone} style={{ transform: `scaleX(${fill})` }} />;
  } else if (e.state === 'not-needed') {
    time = 'not needed';
  } else {
    time = '·';
  }
  // A local run has no CI run to list: its start comes from the change's current state.
  const localRun = e.state === 'current' && v.current.kind === 'agent-local';
  const deep = localRun || e.agent.length > 0 || e.wait.length > 0 || agents.rows.length > 0;
  const body = (
    <>
      <span class="tl-n">{e.row}</span>
      <span class="tl-bar">{bar}</span>
      <span class="tl-t num">{time}</span>
      <span class="tl-by" title={e.approvedBy ?? undefined}>
        {e.approvedBy === null ? '' : `by ${e.approvedBy}`}
      </span>
      <span class="tl-m" data-tone={e.state === 'done' ? 'g' : p.tone}>
        {mark}
      </span>
      <span class="tl-usd num" data-stage-usd="">
        {agentsUsd(agents)}
      </span>
    </>
  );
  return (
    <li data-row={e.row} data-state={e.state} class="tl-item">
      {deep ? (
        <button type="button" class="tl-row" data-stage-line={e.row} data-row={e.row} data-state={e.state} aria-expanded={open} onClick={toggle}>
          {body}
        </button>
      ) : (
        <div class="tl-row" data-stage-line={e.row} data-row={e.row} data-state={e.state}>
          {body}
        </div>
      )}
      {deep && open ? (
        <div class="inner" data-stage-detail={e.row}>
          {localRun ? (
            <p class="note">{ms === null ? 'running locally' : `running locally since ${at(v.current.since!)} · ${clock(ms)}`}</p>
          ) : null}
          {e.agent.length > 0 ? null : agents.rows.length > 0 ? (
            <p class="note">Start and length of the runs are not known.</p>
          ) : localRun ? null : (
            <p class="note">No agent run recorded.</p>
          )}
          <ul class="spans">
            {e.agent.map((s, i) => (
              <li key={`run ${i}`} data-run="">
                <span class="spans-k">{s.open ? 'running' : 'agent run'}</span>{' '}
                <span class="num">
                  {s.open ? 'since ' : ''}
                  {at(s.from)} · {lasted(s, now)}
                </span>
              </li>
            ))}
            {e.wait.map((s, i) => (
              <li key={`wait ${i}`} data-wait="">
                <span class="spans-k">{s.open ? 'waiting' : 'waited'}</span>{' '}
                <span class="num">
                  {s.open ? 'since' : 'from'} {at(s.from)} · {lasted(s, now)}
                </span>
                {e.approvedBy !== null && i === e.wait.length - 1 ? ` · approved by ${e.approvedBy}` : null}
              </li>
            ))}
          </ul>
          <AgentTable rows={agents.rows} reported={agents.reported} />
        </div>
      ) : null}
    </li>
  );
}

/** Other, Earlier runs and agents with no stage line of their own: a line each after the stages. */
function RestLine(p: { pr: number; row: SpendRow; reported: boolean }) {
  const key = p.row.agent.toLowerCase();
  const [open, toggle] = useOpened(`stage:${p.pr}:${key}`);
  const agents = { rows: [p.row], reported: p.reported };
  return (
    <li class="tl-item">
      <button type="button" class="tl-row tl-rest" data-stage-line={key} aria-expanded={open} onClick={toggle}>
        <span class="tl-n">{p.row.agent}</span>
        <span class="tl-usd num" data-stage-usd="">
          {agentsUsd(agents)}
        </span>
      </button>
      {open ? (
        <div class="inner" data-stage-detail={key}>
          <AgentTable {...agents} />
        </div>
      ) : null}
    </li>
  );
}

/**
 * One line per stage: a bar, the time it took (or has taken so far), who approved its gate, a mark and the dollars of its
 * agents. A line opens to its runs, waits and agents. Under them, a running agent's latest line, as plain text (it is
 * untrusted agent output).
 */
export function Timeline(p: { v: ChangeView; line: string | undefined; medianMs: Partial<Record<Row, number>> | null; now: number }) {
  const { v } = p;
  const tone = rowStatus(v).tone;
  const running = agentAtWork(v);
  const spend = stageSpend(v);
  const reported = v.spend?.reported !== false;
  return (
    <div class="timeline" data-timeline={String(v.pr)}>
      <ol class="tl-rows">
        {v.timeline.map((e) => (
          <Line key={e.row} e={e} v={v} tone={tone} medianMs={p.medianMs?.[e.row] ?? DEFAULT_MEDIAN_MS} now={p.now} agents={{ rows: spend.byRow.get(e.row) ?? [], reported }} />
        ))}
        {spend.rest.map((r) => (
          <RestLine key={r.agent} pr={v.pr} row={r} reported={reported} />
        ))}
      </ol>
      {running && p.line !== undefined && p.line !== '' ? (
        <p class="tl-say" data-line="">
          <span class="tone-mut">agent: </span>
          {p.line}
          <span class="caret" aria-hidden="true" />
        </p>
      ) : null}
    </div>
  );
}

/**
 * The AI review's open counts as badges: `◆n` (only with a decision waiting), then `Hn Mn Ln`; a zero count is dimmed, or
 * left out with `short`. Nothing without a review (or with the reviewer off).
 */
export function SevBadges(p: { v: ChangeView; short?: boolean }) {
  const r = p.v.aiReview === true ? p.v.review : undefined;
  if (r === undefined) return null;
  const c = r.counts;
  const one = (k: string, n: number) => (
    <i key={k} class="sv" data-sev={k} data-zero={n === 0 ? '' : undefined}>
      {k === 'D' ? `◆${n}` : `${k}${n}`}
    </i>
  );
  const all: [string, number][] = [...(c.decision > 0 ? [['D', c.decision] as [string, number]] : []), ['H', c.high], ['M', c.medium], ['L', c.low]];
  const parts = all.filter(([, n]) => !p.short || n > 0).map(([k, n]) => one(k, n));
  if (parts.length === 0) return null;
  return (
    <span class="sev num" data-sev-badges="" title={`AI review round ${r.round}`}>
      {parts.flatMap((x, i) => (i === 0 ? [x] : [' ', x]))}
    </span>
  );
}
