/**
 * GitHub as the alerts commands use it. zforge's tickets and overview are the issues by `github-actions[bot]`, known by
 * their hidden lines, never by a label or a search (which is late). No error here quotes an answer.
 */
import { GhCliClient, inParallel, withInput, type CommandRunner } from '../github/client.js';
import { WORKFLOW_BOT } from '../github/identity.js';
import { signed } from '../github/signature.js';
import { declined, readMarker, type KnownTicket } from './decide.js';
import { OVERVIEW_MARK, readState } from './texts.js';

export const TICKET_LABEL = 'zforge-alert';
export const OVERVIEW_LABEL = 'zforge-alert-overview';
const LABELS: Record<string, { color: string; description: string }> = {
  [TICKET_LABEL]: { color: 'd93f0b', description: 'A production error that zforge read' },
  [OVERVIEW_LABEL]: { color: 'c5def5', description: 'What zforge read from the alerts' },
};

export interface Overview { number: number; body: string }

type Obj = Record<string, unknown>;
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const parsed = (s: string): unknown => {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    throw new Error('GitHub gave an answer that could not be read');
  }
};

export class AlertsGithub {
  readonly comments: GhCliClient;

  constructor(private readonly run: CommandRunner, private readonly repo: string) {
    this.comments = new GhCliClient(run, repo);
  }

  private async api(args: string[]): Promise<string> {
    const { stdout, exitCode } = await this.run('gh', ['api', ...args]);
    if (exitCode !== 0) throw new Error(`gh api failed (${args.filter((a) => a.startsWith('repos/')).join(' ')})`);
    return stdout;
  }

  private async all(path: string): Promise<Obj[]> {
    return (parsed(await this.api([path, '--paginate', '--slurp'])) as Obj[][]).flat();
  }

  private send(method: 'POST' | 'PATCH', path: string, body: unknown): Promise<string> {
    return withInput(body, (f) => this.api(['-X', method, path, '--input', f]));
  }

  /** False also when it cannot be told: such a repository counts as public. */
  async isPrivate(): Promise<boolean> {
    try {
      return (parsed(await this.api([`repos/${this.repo}`])) as Obj | null)?.['private'] === true;
    } catch {
      return false;
    }
  }

  /** zforge's tickets as the listing shows them, and the oldest overview whose state can be read. */
  async own(): Promise<{ tickets: KnownTicket[]; overview: Overview | null }> {
    const issues = (await this.all(`repos/${this.repo}/issues?state=all&creator=${encodeURIComponent(WORKFLOW_BOT)}&per_page=100`))
      .filter((i) => i['pull_request'] === undefined && (i['user'] as Obj | null)?.['login'] === WORKFLOW_BOT && typeof i['number'] === 'number');
    const tickets: KnownTicket[] = [];
    const overviews: (Overview & { at: string })[] = [];
    for (const i of issues) {
      const number = i['number'] as number;
      const body = text(i['body']);
      const createdAt = text(i['created_at']);
      if (body.includes(OVERVIEW_MARK)) {
        if (readState(body) !== null) overviews.push({ number, body, at: createdAt });
        continue;
      }
      const marker = readMarker(body);
      if (marker === null) continue;
      const closed = i['state'] === 'closed';
      const reason = i['state_reason'];
      tickets.push({
        number, title: text(i['title']), state: closed ? 'closed' : 'open',
        stateReason: reason === 'completed' || reason === 'not_planned' || reason === 'duplicate' ? reason : null,
        createdAt, closedAt: closed ? text(i['closed_at']) || createdAt : null, closedByPerson: false, ...marker, repair: null, numbers: null,
      });
    }
    overviews.sort((a, b) => a.at.localeCompare(b.at) || a.number - b.number);
    return { tickets, overview: overviews[0] ?? null };
  }

  /** Reads what the listing does not say, for the tickets of the errors this read names. */
  async complete(tickets: KnownTicket[], named: ReadonlySet<string>): Promise<KnownTicket[]> {
    return inParallel(tickets, async (t) => {
      if (!named.has(t.key)) return t;
      if (t.state === 'closed') {
        const repair = await this.repair(t.number);
        // With a repair, who closed it matters only for a close that says "do not work on this" after the merge.
        if (repair !== null && !declined({ ...t, repair, closedByPerson: true })) return { ...t, repair };
        const issue = parsed(await this.api([`repos/${this.repo}/issues/${t.number}`])) as Obj | null;
        if ((issue?.['closed_by'] as Obj | null)?.['type'] === 'User') return { ...t, repair, closedByPerson: true };
        if (repair !== null) return { ...t, repair };
      }
      return { ...t, numbers: await this.numbers(t.number) };
    });
  }

  /** The merged pull request from this repository's branch of the ticket; a fork's branch counts for nothing. */
  private async repair(n: number): Promise<KnownTicket['repair']> {
    const head = encodeURIComponent(`${this.repo.split('/')[0]}:zforge/issue-${n}`);
    const merged = (await this.all(`repos/${this.repo}/pulls?head=${head}&state=all&per_page=100`))
      .filter((p) => text(((p['head'] as Obj | null)?.['repo'] as Obj | null)?.['full_name']).toLowerCase() === this.repo.toLowerCase())
      .flatMap((p) => (typeof p['merged_at'] === 'string' && /^[0-9a-f]{40}$/.test(text(p['merge_commit_sha']))
        ? [{ mergedAt: p['merged_at'], commit: p['merge_commit_sha'] as string }] : []))
      .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
    return merged[0] ?? null;
  }

  private async numbers(n: number): Promise<KnownTicket['numbers']> {
    const found = (await this.comments.issueComments(n)).flatMap((c) => {
      const m = c.login === WORKFLOW_BOT ? /<!-- zforge:alert-numbers (\d{1,15}) -->/.exec(c.body) : null;
      return m === null || c.id === undefined ? [] : [{ comment: c.id, count: Number(m[1]), at: c.updatedAt ?? c.at }];
    });
    return found.at(-1) ?? null;
  }

  /** Resolves once the issue is there. A label that cannot be set is only a warning: the hidden line is what counts. */
  async openIssue(o: { title: string; body: string; label: string }): Promise<number> {
    // It is there already, or it cannot be made: either way the issue comes first.
    await this.send('POST', `repos/${this.repo}/labels`, { name: o.label, ...LABELS[o.label] }).catch(() => {});
    const number = (parsed(await this.send('POST', `repos/${this.repo}/issues`, { title: o.title, body: signed(o.body) })) as Obj | null)?.['number'];
    if (typeof number !== 'number') throw new Error('GitHub answered the new issue without a number');
    await this.send('POST', `repos/${this.repo}/issues/${number}/labels`, { labels: [o.label] })
      .catch(() => void process.stderr.write(`::warning::the label ${o.label} could not be set on #${number}\n`));
    return number;
  }

  async editIssue(n: number, body: string): Promise<void> {
    await this.send('PATCH', `repos/${this.repo}/issues/${n}`, { body: signed(body) });
  }
}
