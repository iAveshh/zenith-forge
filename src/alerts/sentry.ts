/**
 * Sentry, and GlitchTip, a tool made after it: the same answers, but other words for sorting and for the project (seen
 * on a real GlitchTip, 2027-01-02). Only the fields of RawAlert are taken from an answer.
 */
import { ID_RE, type RawAlert } from './record.js';
import { AlertReadError, type AlertSource, type ListedAlert } from './source.js';

const LIMIT = 100;
const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const FRAMES_MAX = 100;
/**
 * What the tool can list beside an unresolved error. These are left out on purpose. Relay's event schema has
 * `userreportv2` for user feedback; `feedback` is what Sentry is believed to store (not seen on a real Sentry).
 */
const OTHER_TYPES = new Set<unknown>([
  'default', 'csp', 'hpkp', 'expectct', 'expectstaple', 'nel', 'transaction', 'generic', 'feedback', 'userreportv2',
]);
const OTHER_STATES = new Set<unknown>(['resolved', 'ignored', 'muted']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** Only a plain value is taken: turning a deeply nested one into text throws an error of its own. */
const plain = (v: unknown): string | number | undefined => (typeof v === 'string' || typeof v === 'number' ? v : undefined);

const base = (url: string): string => url.replace(/\/+$/, '');

export function alertLink(o: { kind: 'sentry' | 'glitchtip'; url: string; organization: string }, id: string): string {
  const org = encodeURIComponent(o.organization);
  return o.kind === 'sentry' ? `${base(o.url)}/organizations/${org}/issues/${encodeURIComponent(id)}/` : `${base(o.url)}/${org}/issues/${encodeURIComponent(id)}`;
}

/** Newest first, the project's own frames before the others. */
function framesOf(values: unknown[]): RawAlert['frames'] {
  // The last value of a cause chain is the error that was thrown.
  const all = list(obj(obj(values.at(-1))['stacktrace'])['frames']).filter(isObj).reverse();
  const seen = new Set<string>();
  return [...all.filter((f) => f['inApp'] === true), ...all.filter((f) => f['inApp'] !== true)]
    .slice(0, FRAMES_MAX)
    .map((f) => {
      const full = f['absPath'];
      // Some SDKs give only a bare name as absPath; the file name then says as much.
      return { file: typeof full === 'string' && /[/\\]/.test(full) ? full : plain(f['filename']), line: plain(f['lineNo']), fn: plain(f['function']) };
    })
    .filter((f) => {
      const key = JSON.stringify(f);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function sentrySource(o: {
  kind: 'sentry' | 'glitchtip'; url: string; organization: string; project: string; environment: string; since: Date; token: string;
  fetch?: typeof fetch; timeoutMs?: number;
}): AlertSource {
  const org = encodeURIComponent(o.organization);

  async function get(path: string, query: Record<string, string>): Promise<unknown> {
    let res: Response;
    try {
      res = await (o.fetch ?? fetch)(`${base(o.url)}${path}?${new URLSearchParams(query)}`, {
        headers: { authorization: `Bearer ${o.token}`, accept: 'application/json' },
        redirect: 'manual', // a redirect could take the key to another host
        signal: AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_MS),
      });
    } catch {
      throw new AlertReadError('unreachable');
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      const reason = res.status === 401 || res.status === 403 ? 'refused' : res.status >= 500 || res.status === 429 ? 'unreachable' : 'not-understood';
      throw new AlertReadError(reason, res.status);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of res.body ?? []) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) break;
        chunks.push(chunk);
      }
    } catch {
      throw new AlertReadError('unreachable');
    }
    if (size > MAX_BYTES) throw new AlertReadError('not-understood');
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      // The parser's own message quotes the text.
      throw new AlertReadError('not-understood');
    }
  }

  return {
    async list() {
      const since = o.since.toISOString();
      const answer = o.kind === 'sentry'
        ? await get(`/api/0/organizations/${org}/issues/`, {
            project: o.project, environment: o.environment, query: 'is:unresolved', sort: 'freq', limit: String(LIMIT), start: since, end: new Date().toISOString(),
          })
        : await get(`/api/0/projects/${org}/${encodeURIComponent(o.project)}/issues/`, {
            environment: o.environment, query: 'is:unresolved', sort: '-count', limit: String(LIMIT), start: since,
          });
      if (!Array.isArray(answer)) throw new AlertReadError('not-understood');
      const alerts: ListedAlert[] = [];
      let leftOut = 0;
      const dropped: (string | null)[] = [];
      for (const value of answer.slice(0, LIMIT)) {
        const entry = obj(value);
        const id = String(plain(entry['id']));
        if (OTHER_TYPES.has(entry['type']) || (entry['type'] === 'error' && OTHER_STATES.has(entry['status']))) {
          leftOut++;
          continue;
        }
        if (entry['type'] !== 'error' || entry['status'] !== 'unresolved' || !ID_RE.test(id)) {
          dropped.push(ID_RE.test(id) ? id : null);
          continue;
        }
        // Sentry's top numbers count the time asked for; `lifetime` counts since the error was first seen.
        const total = { ...entry, ...obj(entry['lifetime']) };
        alerts.push({
          id,
          raw: {
            id, kind: plain(obj(entry['metadata'])['type']), count: plain(total['count']), users: plain(total['userCount']),
            firstSeen: plain(total['firstSeen']), lastSeen: plain(total['lastSeen']), shortName: plain(entry['shortId']), frames: [],
          },
        });
      }
      return { alerts, full: answer.length >= LIMIT, leftOut, dropped };
    },

    async detail(a) {
      const event = await get(`/api/0/organizations/${org}/issues/${a.id}/events/latest/`, { environment: o.environment });
      if (!isObj(event)) throw new AlertReadError('not-understood');
      const tag = (key: string): unknown => obj(list(event['tags']).find((t) => obj(t)['key'] === key))['value'];
      const values = list(obj(obj(list(event['entries']).find((e) => obj(e)['type'] === 'exception'))['data'])['values']);
      return {
        ...a.raw,
        kind: plain(obj(values.at(-1))['type']),
        environment: plain(tag('environment') ?? event['environment']),
        release: plain(tag('release') ?? obj(event['release'])['version']),
        frames: framesOf(values),
      };
    },
  };
}
