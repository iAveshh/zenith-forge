import { Component, createContext, createRef, type ComponentChildren, type FunctionComponent } from 'preact';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { cell, costText, dollars, shortCount, type Spend, type SpendRow, runsCell } from '../../evidence/spend.js';
import type { ChangeView, ReviewComment, ReviewText } from '../change.js';
import type { Row } from '../timeline.js';
import { useOpened } from './opened.js';
import { ageText } from '../text.js';
import { clock, elapsed, roundsText, ROW_OF_STAGE, rowsOf, SevBadges, Timeline, NOT_SMALL, stoppedShort } from './timeline.js';
import { AgentBars, moneyOf, usdText } from './spend.js';
import { captureGhosts, captureRects, crossFade, fillSegment, flip, pulse } from './motion.js';

/** Opens a URL through the host; resolves false when the host refuses. */
export const OpenLink = createContext<(url: string) => Promise<boolean>>(async () => false);

const WAITING_ON: Record<string, string> = {
  'await-spec-approval': 'spec approval',
  'await-spec-answer': 'an answer',
  'await-plan-approval': 'plan approval',
  'await-decision': 'decision',
  'await-ai-review-help': 'AI review paused',
  'await-review': 'review',
  'await-deploy-approval': 'deploy approval',
  ci: 'your CI',
  'await-ci': 'your CI',
  'await-scan': 'the security scan',
  'await-checks': 'the lint or type check',
  'pending-deployment': 'deploy approval',
};

/** decide: waiting on a person's decision; review: the AI reviewer at work. */
export type SegState = 'done' | 'wait' | 'decide' | 'run' | 'review' | 'fail' | 'todo' | 'skip';

/** The index of the segment a change is at (the count of segments once done). */
function segmentAt(v: ChangeView): number {
  const names = rowsOf(v);
  const row = stoppedShort(v) ? 'verify' : ROW_OF_STAGE[v.stage];
  if (row === null) return names.length;
  const i = names.indexOf(row);
  // A review stage with the reviewer off (it cannot be) sits on verify.
  return i >= 0 ? i : names.indexOf('verify');
}

/** Each segment's state for a change (five, or six with the AI reviewer on). */
export function segments(v: ChangeView): SegState[] {
  const at = segmentAt(v);
  const current: SegState =
    v.status === 'waiting' || v.status === 'limited'
      ? v.current.kind === 'waiting-decision' ? 'decide' : 'wait'
      : v.status === 'failed' ? 'fail' : v.status === 'done' ? 'done' : v.current.kind === 'ai-review' ? 'review' : 'run';
  // skip: the plan of a small ticket, which was never written.
  return rowsOf(v).map((name, i) => (name === 'plan' && v.road !== undefined ? 'skip' : v.status === 'done' || i < at ? 'done' : i === at ? current : 'todo'));
}

/** The status badge's words. */
export function badgeText(v: ChangeView): string {
  if (v.status === 'done') return 'DONE';
  if (v.status === 'failed') return 'FAILED';
  if (v.status === 'limited') return 'PAUSED · USAGE LIMIT';
  if (v.status === 'waiting') return (stoppedShort(v) ? NOT_SMALL : (WAITING_ON[v.stage] ?? 'waiting')).toUpperCase();
  const names = rowsOf(v);
  return `AGENT · ${names[Math.min(segmentAt(v), names.length - 1)]}`.toUpperCase();
}

/** The road of a small ticket in one line; nothing on the normal road. */
function RoadNote(p: { v: ChangeView }) {
  const r = p.v.road;
  if (r === undefined) return null;
  const text = r.state === 'short' ? 'Short road' : r.state === 'accepted' ? 'Accepted as built after the short road'
    : `No longer on the short road${r.reason === undefined ? '' : `: ${r.reason}`}.${r.todo === undefined ? '' : ` ${r.todo}`}`;
  return (
    <p class="note" data-road="">
      {text}
    </p>
  );
}

/** `owner/name` from a pull request URL. */
export function repoOf(url: string): string | null {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(url);
  return m?.[1] ?? null;
}

/** A Jira ticket page (jira.tickets): https://<site>.atlassian.net/browse/<KEY>, nothing else of the site. */
export const JIRA_BROWSE_RE = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net\/browse\/[A-Z][A-Z0-9_]{0,9}-[1-9][0-9]{0,9}$/;
const isAllowedLink = (url: string) => url.startsWith('https://github.com/') || JIRA_BROWSE_RE.test(url);
/** Each path segment encoded, `/` kept between them. */
const pathOf = (p: string) => p.split('/').map(encodeURIComponent).join('/');

const since = (iso: string | null): number | null => {
  const t = iso === null ? NaN : Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

/** An age that ticks by the minute on its own, so the card around it never re-renders for the clock. */
export function Age(p: { from: number; fresh?: string; data?: string }) {
  const [, setTick] = useState(0);
  const ms = Date.now() - p.from;
  useEffect(() => {
    const left = 60_000 - (Math.max(0, Date.now() - p.from) % 60_000);
    const id = setTimeout(() => setTick((n) => n + 1), left);
    return () => clearTimeout(id);
  });
  const text = p.fresh !== undefined && ms < 60_000 ? p.fresh : ageText(ms);
  return (
    <span class="age num" data-waiting={p.data === 'waiting' ? '' : undefined}>
      {text}
    </span>
  );
}

/** Re-renders only when a prop changes by identity. */
function memo<P extends object>(C: FunctionComponent<P>) {
  return class Memo extends Component<P> {
    override shouldComponentUpdate(next: P): boolean {
      const a = this.props as Record<string, unknown>;
      const b = next as Record<string, unknown>;
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const k of keys) if (k !== 'children' && a[k] !== b[k]) return true;
      return false;
    }
    override render(p: P) {
      return <C {...p} />;
    }
  };
}

/**
 * A list whose keyed (`data-pr`) children slide when they enter, leave or reorder.
 * Before each update it notes where children are and copies the ones leaving (compared by PR number);
 * after it, `flip` animates. Nothing moves on first paint.
 */
export class FlipList extends Component<{ tag: 'ul' | 'section'; keys: readonly string[]; attrs: Record<string, string>; children?: ComponentChildren }> {
  private el = createRef<HTMLElement>();
  override getSnapshotBeforeUpdate(prev: { keys: readonly string[] }) {
    const el = this.el.current;
    const keys = this.props.keys;
    if (el === null || (prev.keys.length === keys.length && prev.keys.every((k, i) => k === keys[i]))) return null;
    return { before: captureRects(el), ghosts: captureGhosts(el, prev.keys.filter((k) => !keys.includes(k))) };
  }
  override componentDidUpdate(_p: unknown, _s: unknown, snap: { before: Map<string, DOMRect>; ghosts: Map<string, Element> } | null) {
    if (snap !== null && this.el.current !== null) flip(this.el.current, snap.before, snap.ghosts);
  }
  override render() {
    const Tag = this.props.tag;
    return (
      <Tag ref={this.el as never} {...this.props.attrs}>
        {this.props.children}
      </Tag>
    );
  }
}

/**
 * After a re-render of the same change: fill segments that changed state, cross-fade a changed badge,
 * and pulse once when it becomes failed. Compares the previous and next view of the same PR number.
 */
function useCardMotion(v: ChangeView, card: { current: HTMLElement | null }) {
  const prev = useRef<ChangeView | null>(null);
  useLayoutEffect(() => {
    const was = prev.current;
    prev.current = v;
    const el = card.current;
    if (was === null || was === v || was.pr !== v.pr || el === null) return;
    const before = segments(was);
    const after = segments(v);
    const fills = el.querySelectorAll('.seg-fill');
    after.forEach((s, i) => {
      const f = fills[i];
      if (f !== undefined && s !== before[i] && s !== 'todo') fillSegment(f);
    });
    const badge = el.querySelector('[data-badge]');
    if (badge !== null && (badgeText(was) !== badgeText(v) || was.status !== v.status)) crossFade(badge);
    const ring = el.querySelector('[data-ring]');
    if (ring !== null && v.status === 'failed' && was.status !== 'failed') pulse(ring);
  });
}

function Seg(p: { name: string; state: SegState }) {
  return (
    <li class="seg" data-seg={p.name} data-state={p.state}>
      <span class="seg-track">
        <span class="seg-fill" />
      </span>
      <span class="seg-label">{p.name}</span>
    </li>
  );
}

const TESTS_TONE = { passed: 'ok', failed: 'bad', unknown: 'mut' } as const;

/**
 * Opens links through the host's open-link bridge. Only GitHub links and Jira ticket pages leave the card; anything else (or a host that
 * refuses or throws) becomes `refused`, shown as copyable text.
 */
export function useGo(): { go: (url: string) => () => void; refused: string | null } {
  const open = useContext(OpenLink);
  const [refused, setRefused] = useState<string | null>(null);
  const go = (url: string) => () => {
    if (!isAllowedLink(url)) return setRefused(url);
    open(url).then(
      (ok) => setRefused(ok ? null : url),
      () => setRefused(url),
    );
  };
  return { go, refused };
}

export function Fallback(p: { url: string | null }) {
  return p.url === null ? null : (
    <p class="fallback" data-fallback="">
      The chat app did not open the link. Copy it: <code class="sel">{p.url}</code>
    </p>
  );
}

/** The pull request, its diff, its evidence folder and its Jira ticket; a link the host refuses is shown as text. */
function Links(p: { v: ChangeView; branch?: boolean }) {
  const { v } = p;
  const { go, refused } = useGo();
  const repo = repoOf(v.url);
  return (
    <>
      <div class="acts">
        <button type="button" class="btn" data-action="pr" onClick={go(v.url)}>
          Open PR
        </button>
        <button type="button" class="btn" data-action="diff" onClick={go(`${v.url}/files`)}>
          Diff
        </button>
        {repo !== null ? (
          <button type="button" class="btn" data-action="evidence" onClick={go(`https://github.com/${repo}/tree/${pathOf(v.branch)}/zforge-evidence/${pathOf(v.id)}`)}>
            Evidence
          </button>
        ) : null}
        {v.ticket?.url != null ? (
          <button type="button" class="btn" data-action="ticket" onClick={go(v.ticket.url)}>
            Open {v.ticket.key}
          </button>
        ) : v.ticket ? (
          <span class="num" data-ticket="">{v.ticket.key}</span>
        ) : null}
        {p.branch ? (
          <span class="branch num" title={v.branch}>
            {v.branch}
          </span>
        ) : null}
      </div>
      <Fallback url={refused} />
    </>
  );
}

/** The AI review's rounds, open counts and whether it is green. */
function AiReviewFact(p: { v: ChangeView }) {
  const { v } = p;
  if (v.aiReview !== true || roundsText(v) === '') return null;
  return (
    <>
      <dt>AI review</dt>
      <dd data-ai-review="">
        <span class="num">{roundsText(v)}</span> <SevBadges v={v} />
        {v.review?.green === true ? <span class="green num">✓ green</span> : null}
      </dd>
    </>
  );
}

/** Spend by agent with the billing words, or why there is none. */
export function AgentSpend(p: { spend: Spend | null | undefined; costUsd: number | null }) {
  return p.spend && p.spend.rows.length > 0 ? (
    <>
      <AgentBars spend={p.spend} />
      <p class="note">{costText(p.spend)}</p>
    </>
  ) : (
    <p class="note">{!p.costUsd ? 'Spend not reported.' : `${dollars(p.costUsd)}; no figures by agent.`}</p>
  );
}

/** The line that closes a change's stages: dollars, tokens and who was billed. */
function StageTotal(p: { v: ChangeView }) {
  const { spend, costUsd } = p.v;
  if (!spend || spend.rows.length === 0) {
    return (
      <p class="note" data-stage-total="">
        {!costUsd ? 'Spend not reported.' : `${dollars(costUsd)}; no figures by agent.`}
      </p>
    );
  }
  return (
    <div class="tl-total" data-stage-total="">
      <p class="num">
        <b>Total {usdText(spend.total, spend.reported)}</b> · {moneyOf(spend, costUsd).tokens}
      </p>
      <p class="note">{costText(spend)}</p>
    </div>
  );
}

/** What a board row or a chip opens: stage timeline with its total, tests and review, links and the AI review. */
export function ChangeDetail(p: {
  v: ChangeView; line: string | undefined; text: ReviewText | undefined; medianMs: Partial<Record<Row, number>> | null; now: number;
}) {
  const { v } = p;
  return (
    <div class="det">
      <RoadNote v={v} />
      <Timeline v={v} line={p.line} medianMs={p.medianMs} now={p.now} />
      <StageTotal v={v} />
      <dl class="facts">
        <dt>tests</dt>
        <dd class={`num tone-${TESTS_TONE[v.tests]}`} data-tests="">
          {v.tests}
        </dd>
        <dt>review</dt>
        <dd class={v.verdict === 'pending' ? 'tone-mut' : ''} data-review="">
          {v.verdict}
        </dd>
        <AiReviewFact v={v} />
      </dl>
      <Links v={v} />
      {v.aiReview === true ? <ReviewPanel v={v} text={p.text} /> : null}
    </div>
  );
}

/** One change: id, title, badge, stage bar (five segments, six with the AI reviewer on), facts and links. */
export function ChangeCard(p: { v: ChangeView; mine?: boolean; gone?: boolean }) {
  const { v } = p;
  const names = rowsOf(v);
  const states = segments(v);
  const waitFrom = v.status === 'waiting' ? since(v.waitingSince) : null;
  const card = useRef<HTMLElement | null>(null);
  useCardMotion(v, card);
  return (
    <article ref={card} class="card" data-card="" data-pr={String(v.pr)} data-status={v.status}>
      <span class="card-ring" data-ring="" aria-hidden="true" />
      <header class="card-head">
        <span class="id num">#{v.pr}</span>
        <span class="title" title={v.title}>
          {v.title}
        </span>
        {p.mine ? (
          <span class="mine" data-mine="">
            yours
          </span>
        ) : null}
        <span class="badge" data-badge="" data-tone={v.status}>
          {badgeText(v)}
        </span>
      </header>
      <ol class="stages" data-n={names.length === 6 ? '6' : undefined} aria-label={`stage: ${v.stage}`}>
        {names.map((name, i) => (
          <Seg key={name} name={name} state={states[i] ?? 'todo'} />
        ))}
      </ol>
      <RoadNote v={v} />
      <dl class="kv">
        <dt>tests</dt>
        <dd class={`num tone-${TESTS_TONE[v.tests]}`} data-tests="">
          {v.tests}
        </dd>
        <dt>review</dt>
        <dd class={v.verdict === 'pending' ? 'tone-mut' : ''} data-review="">
          {v.verdict}
        </dd>
        <AiReviewFact v={v} />
        <dt>cost</dt>
        <dd class={!v.spend && !v.costUsd ? 'tone-mut' : 'num'} data-cost="">
          {v.spend ? costText(v.spend) : !v.costUsd ? 'not reported' : `$${v.costUsd.toFixed(3)}`}
        </dd>
        <dt>waiting</dt>
        {v.status === 'limited' ? (
          <dd class="tone-wait" data-resume="">
            {v.limit?.resets ? `resets ${v.limit.resets}, then comment /zforge` : 'comment /zforge after the reset'}
          </dd>
        ) : (
          <dd class={waitFrom === null ? 'tone-mut' : 'tone-wait'}>{waitFrom === null ? '—' : <Age from={waitFrom} data="waiting" />}</dd>
        )}
      </dl>
      <Links v={v} branch />
      {p.gone ? <p class="note">No longer open: merged or closed.</p> : null}
    </article>
  );
}

const Card = memo(ChangeCard);

/** One change on its own, with its stage timeline under the card and, with the AI reviewer on, its comments panel. */
export function ChangeScreen(p: {
  v: ChangeView; gone: boolean; line: string | undefined; text: ReviewText | undefined; medianMs: Partial<Record<Row, number>> | null; now: number;
}) {
  return (
    <section class="screen">
      <Card v={p.v} gone={p.gone} />
      <Timeline v={p.v} line={p.line} medianMs={p.medianMs} now={p.now} />
      {p.v.spend ? <SpendTable title="Tokens and spend" spend={p.v.spend} /> : null}
      {p.v.aiReview === true ? <ReviewPanel v={p.v} text={p.text} /> : null}
    </section>
  );
}

const SPEND_HEADS = ['Agent', 'Runs', 'New input', 'Cached input', 'Output', 'At API prices'];

/** Tokens and spend, one row per agent and a total row. */
export function SpendTable(p: { title: string; spend: Spend }) {
  const row = (r: SpendRow, total: boolean) => (
    <tr key={r.agent} data-agent={r.agent} class={total ? 'spend-total' : undefined}>
      <th scope="row">{r.agent}</th>
      <td>{runsCell(r, total)}</td>
      <td>{cell(r.newInput, shortCount)}</td>
      <td>{cell(r.cached, shortCount)}</td>
      <td>{cell(r.output, shortCount)}</td>
      <td>{cell(r.costUsd, dollars)}</td>
    </tr>
  );
  return (
    <div class="spend" data-spend="">
      <h2 class="sub">{p.title}</h2>
      <table class="num">
        <thead>
          <tr>
            {SPEND_HEADS.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {p.spend.rows.map((r) => row(r, false))}
          {row(p.spend.total, true)}
        </tbody>
      </table>
      <p class="note">{costText(p.spend)}</p>
    </div>
  );
}

type Item = NonNullable<ChangeView['review']>['items'][number];
const TAG: Record<Item['severity'], string> = { decision: '◆ DECISION', high: 'HIGH', medium: 'MEDIUM', low: 'LOW' };
const STATE_TEXT: Record<Item['state'], string> = { waiting: 'waiting on you', open: 'open', fixed: 'fixed', accepted: 'accepted', dismissed: 'dismissed', 'not-confirmed': 'not confirmed', decided: 'decided' };
const SEV_RANK: Record<Item['severity'], number> = { decision: 0, high: 1, medium: 2, low: 3 };
/** Decisions waiting first, then open findings, then the settled ones; within each, by severity. */
const itemRank = (i: Item): number => (i.state === 'waiting' ? 0 : i.state === 'open' ? 1 : 2);
const where = (i: Item): string => (i.line === undefined ? i.file : `${i.file}:${i.line}`);

/** A person's comment (untrusted text, rendered as text only). */
function PersonSays(p: { c: ReviewComment; guidance: boolean }) {
  return (
    <div class="hum" data-person="">
      <span class="hum-a">{p.c.author}</span> <span class="hum-b">{p.c.body}</span>
      {p.guidance ? <span class="hum-g num">→ guidance sent to the builder</span> : null}
    </div>
  );
}

type Found = ReviewText['findings'][string];

/** One finding; its title opens to the full text. */
function Finding(p: { pr: number; i: Item; found: Found | undefined; answers: ReviewComment[]; go: (url: string) => () => void }) {
  const { i, found, go } = p;
  const [open, toggle] = useOpened(`finding:${p.pr}:${i.key}`);
  const title = found === undefined || found.title === '' ? null : <span class="body">{found.title}</span>;
  const full = found?.body ?? '';
  return (
    <div class="c" data-item={i.key} data-sev={i.severity} data-state={i.state}>
      <div class="top">
        <span class="tag num" data-sev={i.severity}>
          {TAG[i.severity]}
        </span>
        <span class="loc num" title={where(i)}>
          {where(i)}
        </span>
        <span class="state num" data-state={i.state}>
          {STATE_TEXT[i.state]}
        </span>
      </div>
      {full === '' ? (
        title
      ) : (
        <button type="button" class="more" data-action="finding" aria-expanded={open} onClick={toggle}>
          {title}
          <span class="more-w">{open ? 'less' : 'more'}</span>
        </button>
      )}
      {open && full !== '' ? (
        <div class="full" data-full="">
          {full}
        </div>
      ) : null}
      {i.url !== undefined ? (
        <div class="reply">
          <button type="button" class={i.state === 'waiting' ? 'btn pri' : 'btn'} data-action="reply" onClick={go(i.url)}>
            Reply on GitHub ↗
          </button>
          {i.state === 'waiting' ? <span class="st">a person answers with /decide &lt;answer&gt; as a new reply</span> : null}
        </div>
      ) : null}
      {p.answers.map((c) => (
        <PersonSays key={c.id} c={c} guidance={i.severity === 'decision' && i.state === 'decided'} />
      ))}
    </div>
  );
}

/**
 * The selected change's AI review: decisions first, each item with its kind, `file:line`, state, title and a
 * "Reply on GitHub" button opening its comment; people's answers under it; other people's comments last.
 * Every finding and comment text is untrusted and rendered as text only.
 */
export function ReviewPanel(p: { v: ChangeView; text: ReviewText | undefined }) {
  const { v, text } = p;
  const { go, refused } = useGo();
  const items = [...(v.review?.items ?? [])].sort((a, b) => itemRank(a) - itemRank(b) || SEV_RANK[a.severity] - SEV_RANK[b.severity]);
  const comments = text?.comments ?? [];
  const people = comments.filter((c) => c.kind === 'person');
  const loose = people.filter((c) => c.findingKey === undefined || !items.some((i) => i.key === c.findingKey));
  const n = items.length + people.length;
  const e2e = v.review?.e2e;
  return (
    <div class="cm" data-comments={String(v.pr)}>
      <div class="cmh">
        <span>
          <span class="num">#{v.pr}</span> · {n === 0 ? 'no comments yet' : `comments (${n})`}
          {roundsText(v) !== '' ? <span class="num tone-mut" data-rounds=""> · {roundsText(v)}</span> : null}
          {v.review?.level !== undefined ? <span class="num tone-mut" data-level=""> · level {v.review.level}</span> : null}
          {e2e !== undefined && e2e.passed + e2e.failed > 0 ? (
            <span class="num tone-mut" data-e2e="">
              {' '}· e2e {e2e.passed}/{e2e.passed + e2e.failed}
            </span>
          ) : null}
        </span>
        <button type="button" class="link" data-action="pr-comments" onClick={go(v.url)}>
          open on GitHub ↗
        </button>
      </div>
      {items.map((i) => (
        <Finding key={i.key} pr={v.pr} i={i} found={text?.findings[i.key]} answers={people.filter((c) => c.findingKey === i.key)} go={go} />
      ))}
      {loose.map((c) => (
        <div key={c.id} class="c" data-comment={String(c.id)}>
          <PersonSays c={c} guidance={false} />
          <div class="reply">
            <button type="button" class="btn" data-action="reply" onClick={go(c.url)}>
              Reply on GitHub ↗
            </button>
          </div>
        </div>
      ))}
      <Fallback url={refused} />
    </div>
  );
}

/** Decisions shown before "Show all". */
const FIRST_DECISIONS = 3;

type Call = { v: ChangeView; item: Item | undefined };

function Decision(p: { c: Call; text: ReviewText | undefined; now: number; go: (url: string) => () => void }) {
  const { v, item } = p.c;
  const [open, toggle] = useOpened(`decision:${v.pr}:${item?.key ?? ''}`);
  const found = item === undefined ? undefined : p.text?.findings[item.key];
  const waited = v.current.kind === 'waiting-decision' ? elapsed(v.current.since, p.now) : null;
  const people = item === undefined ? [] : (p.text?.comments ?? []).filter((c) => c.kind === 'person' && c.findingKey === item.key);
  return (
    <div class="attn-i" data-decision={String(v.pr)}>
      <p class="attn-l">
        <span class="attn-d">◆</span> <b>Decision needed</b> on{' '}
        <span class="num" title={v.title}>
          #{v.pr}
        </span>
        {' · '}
        <span class="attn-t">{found !== undefined && found.title !== '' ? found.title : v.title}</span>
        {waited === null ? null : <span class="attn-w"> · waiting {clock(waited)}</span>}
        {v.owner === null ? null : <span class="tone-mut"> · asked of @{v.owner}</span>}
        <span class="tone-mut"> · answer with /decide</span>
        {item?.url !== undefined ? (
          <button type="button" class="btn pri" data-action="reply" onClick={p.go(item.url)}>
            Reply on GitHub ↗
          </button>
        ) : null}
        {item === undefined ? null : (
          <button type="button" class="btn" data-action="decision-details" aria-expanded={open} onClick={toggle}>
            Details
          </button>
        )}
      </p>
      {open && item !== undefined ? (
        <div class="inner" data-decision-detail="">
          <p class="inner-h">{v.title}</p>
          <p class="num tone-mut loc">{where(item)}</p>
          {found === undefined || found.body === '' ? <p class="note">No more text.</p> : <p class="full">{found.body}</p>}
          {people.map((c) => (
            <PersonSays key={c.id} c={c} guidance={false} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One box with a line for each decision that waits on a person: the question, the change, how long it has waited, who is
 * asked, a reply button and its details. More than three: the rest wait behind "Show all".
 */
export function DecisionStrip(p: { list: readonly ChangeView[]; reviewText: ReadonlyMap<number, ReviewText>; now: number; all: boolean; onAll(): void }) {
  const { go, refused } = useGo();
  const calls = decisionsOf(p.list);
  if (calls.length === 0) return null;
  return (
    <div class="sec attn" data-section="decisions" data-decisions="">
      {(p.all ? calls : calls.slice(0, FIRST_DECISIONS)).map((c) => (
        <Decision key={`${c.v.pr} ${c.item?.key ?? ''}`} c={c} text={p.reviewText.get(c.v.pr)} now={p.now} go={go} />
      ))}
      {calls.length > FIRST_DECISIONS ? (
        <button type="button" class="link" data-action="all-decisions" aria-expanded={p.all} onClick={p.onAll}>
          {p.all ? 'Show fewer' : `Show all ${calls.length}`}
        </button>
      ) : null}
      <Fallback url={refused} />
    </div>
  );
}

/** The decisions that wait, one for each question. */
export function decisionsOf(list: readonly ChangeView[]): Call[] {
  return list
    .filter((v) => v.aiReview === true && (v.review?.counts.decision ?? 0) > 0)
    .flatMap((v) => {
      const items = v.review?.items.filter((i) => i.severity === 'decision' && i.state === 'waiting') ?? [];
      return (items.length > 0 ? items : [undefined]).map((item) => ({ v, item }));
    });
}

export function Empty(p: { title: string; body: string }) {
  return (
    <div class="empty" data-empty="">
      <p class="empty-t">{p.title}</p>
      <p class="note">{p.body}</p>
    </div>
  );
}

export function Header(p: { title: string; meta?: string; count?: string; children?: ComponentChildren }) {
  return (
    <header class="hd">
      <b class="hd-t" title={p.title}>
        {p.title}
      </b>
      {p.meta ? <span class="tone-mut">{p.meta}</span> : null}
      {p.children}
      {p.count ? <span class="hd-r num tone-mut">{p.count}</span> : null}
    </header>
  );
}

/** `updated <age>`, `· paused` while the server backs off, and the one-line error under everything. */
export function Footer(p: { updatedAt: number | null; paused: boolean; error: string | null }) {
  return (
    <footer class="ft">
      {p.updatedAt !== null ? (
        <p class="ft-l tone-mut">
          updated <Age from={p.updatedAt} fresh="now" />
          {p.paused ? <span class="tone-wait"> · paused</span> : null}
        </p>
      ) : null}
      {p.error !== null ? (
        <p class="err" data-error="" role="status" title={p.error}>
          {p.error}
        </p>
      ) : null}
    </footer>
  );
}
