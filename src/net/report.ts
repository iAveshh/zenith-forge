import net from 'node:net';
import { z } from 'zod';
import { isHostName } from './hosts.js';

export const NETWORK_KINDS = ['deps', 'tests', 'build', 'format', 'baseline', 'checks', 'review', 'deploy', 'agent'] as const;
export type NetworkKind = (typeof NETWORK_KINDS)[number];

export const STAGE_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const NETWORK_MODES = ['off', 'report', 'enforce'] as const;

/**
 * `network.json`, a CI-owned record: per run, the hosts the limit refused (or would have, in report mode).
 * `truncated`: the proxy log was too long to read whole (or ended in a partial line), or the report of the run failed, so the run is unknown.
 */
export interface NetworkRecord {
  runs: { stage: string; kind: string; mode: string; truncated?: true; refused: { host: string; count: number }[] }[];
}

export const networkRecordSchema = z.strictObject({
  runs: z.array(
    z.strictObject({
      stage: z.string().regex(STAGE_RE),
      kind: z.enum(NETWORK_KINDS),
      mode: z.enum(NETWORK_MODES),
      truncated: z.literal(true).optional(),
      refused: z.array(z.strictObject({ host: z.string().max(253), count: z.number().int().min(0) })).max(51),
    }),
  ),
});

/** At most this many distinct hosts per run are kept; the rest are counted under `?`. */
const MAX_HOSTS_PER_RUN = 50;
/** At most this many hosts are named in the pull request's line. */
const MAX_HOSTS_SHOWN = 20;
const PROXY_LINE = /^(\S+) (\S+) (refused|would-refuse|allowed) (.+) (\S+)$/;

function add(into: Map<string, number>, host: string, n = 1): void {
  const key = host === '?' || into.has(host) || into.size < MAX_HOSTS_PER_RUN ? host : '?';
  into.set(key, (into.get(key) ?? 0) + n);
}

const sorted = (m: Map<string, number>): { host: string; count: number }[] =>
  [...m.entries()].map(([host, count]) => ({ host, count })).sort((a, b) => b.count - a.count);

/**
 * The refused hosts of the proxy's log lines (see src/net/proxy.ts for the format). The text after the verdict is the
 * host only when it is a valid host name, else `?`: a forged line inside a host name is one entry, not two.
 */
export function parseProxyLog(text: string): { host: string; count: number }[] {
  const m = new Map<string, number>();
  for (const line of text.split('\n')) {
    const p = PROXY_LINE.exec(line);
    if (p === null || p[3] === 'allowed') continue;
    add(m, isHostName(p[4]!) ? p[4]! : '?');
  }
  return sorted(m);
}

/** Kernel reject lines (the rule's log prefix FXNET) carry an address, not a name: each is one call to `?`. */
export function countKernelLog(text: string): number {
  return text.split('\n').filter((l) => l.includes('FXNET ')).length;
}

/** The refused hosts of one run: the proxy's new lines and the kernel's new reject lines. */
export function runRefused(proxyText: string, kernelText: string): { host: string; count: number }[] {
  const m = new Map<string, number>();
  for (const e of parseProxyLog(proxyText)) add(m, e.host, e.count);
  const k = countKernelLog(kernelText);
  if (k > 0) add(m, '?', k);
  return sorted(m);
}

/**
 * The line (or two) of the pull request's facts block. null: no record, or the limit is off. The second line is
 * always there with the first: the deploy list reports and never enforces (design, "Deploy").
 */
export function networkFactLine(r: NetworkRecord | null, mode: string): string | null {
  if (r === null || mode === 'off') return null;
  if (r.runs.some((run) => run.truncated === true)) return "Network: unknown (a run's log could not be read in full)";
  const byKind = new Map<string, Map<string, number>>();
  let total = 0;
  for (const run of r.runs) {
    // A kind that is not one of ours is shown as ?, never as its text (the record is a file a person could have edited).
    const kind = (NETWORK_KINDS as readonly string[]).includes(run.kind) ? run.kind : '?';
    const hosts = byKind.get(kind) ?? new Map<string, number>();
    byKind.set(kind, hosts);
    for (const e of run.refused) {
      const host = isHostName(e.host) ? e.host : '?';
      hosts.set(host, (hosts.get(host) ?? 0) + e.count);
      total += e.count;
    }
  }
  let shown = 0;
  let more = 0;
  const parts: string[] = [];
  for (const [kind, hosts] of byKind) {
    const names: string[] = [];
    for (const { host } of sorted(hosts)) {
      if (shown < MAX_HOSTS_SHOWN) {
        names.push(`\`${host}\``);
        shown++;
      } else more++;
    }
    if (names.length > 0) parts.push(`${kind}: ${names.join(', ')}`);
  }
  const detail = total === 0 ? '' : ` (${parts.join('; ')}${more > 0 ? `${parts.length > 0 ? ', ' : ''}and ${more} more` : ''})`;
  const calls = `${total} ${total === 1 ? 'call' : 'calls'}`;
  // In report mode nothing was blocked, so the line must not say "refused".
  const count = mode === 'report'
    ? `${total === 0 ? 'no call to a host' : `${calls} to ${total === 1 ? 'a host' : 'hosts'}`} outside the allowed list${detail}. Only reported, not blocked`
    : `${total === 0 ? 'no call' : calls} refused${detail}`;
  return `Network: ${count}\nDeploy network: reported, not enforced`;
}

/** What `selfcheck` does: direct calls (IPv4 and IPv6) that must be refused and a proxy request for a host that must be refused. */
export interface SelfcheckOptions {
  proxy: string;
  refusedHost: string;
  direct?: { host: string; port: number };
  /** The IPv6 control call; `null` skips it (tests). */
  direct6?: { host: string; port: number } | null;
  timeoutMs?: number;
}

/** Public addresses the direct calls go to; only the connect is tried, nothing is sent. */
const DIRECT_DEFAULT = { host: '1.1.1.1', port: 443 };
const DIRECT6_DEFAULT = { host: '2606:4700:4700::1111', port: 443 };

export type DirectOutcome = 'refused' | 'no-route' | 'connected' | 'timeout' | 'error';

/**
 * What a connect error means. Only a refusal-type error proves a block: ECONNREFUSED, EACCES and EPERM (a rule said no),
 * ENETUNREACH and EHOSTUNREACH (no route). Anything else (a reset, a name error, an address error) could be a machine
 * that is merely offline, so it is `error`, not a block.
 */
export function outcomeOfError(code: string | undefined): DirectOutcome {
  if (code === 'ECONNREFUSED' || code === 'EACCES' || code === 'EPERM') return 'refused';
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return 'no-route';
  return 'error';
}

/** Tries one connect. A timeout is its own outcome and is not a block: it proves nothing. */
export function directOutcome(t: { host: string; port: number }, timeoutMs: number): Promise<DirectOutcome> {
  return new Promise((resolve) => {
    const s = net.connect(t.port, t.host);
    const done = (o: DirectOutcome): void => {
      s.destroy();
      resolve(o);
    };
    s.setTimeout(timeoutMs, () => done('timeout'));
    s.once('connect', () => done('connected'));
    s.once('error', (e) => done(outcomeOfError((e as NodeJS.ErrnoException).code)));
  });
}

const isBlock = (o: DirectOutcome): boolean => o === 'refused' || o === 'no-route';

/** True only when the proxy answered `403` to a CONNECT for the host. Anything else, no answer included, is false. */
function proxyRefuses(proxy: URL, host: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(Number(proxy.port), proxy.hostname);
    let out = '';
    const done = (ok: boolean): void => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('error', () => done(false));
    s.once('close', () => done(/^HTTP\/1\.[01] 403 /.test(out)));
    s.on('data', (d) => {
      out += d.toString('latin1');
      if (out.includes('\r\n')) done(/^HTTP\/1\.[01] 403 /.test(out));
    });
    s.once('connect', () => s.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`));
  });
}

/** The exit code and the lines for stderr. Exit 0 only when every call was blocked. A timeout is not a block: exit 1. */
export async function selfcheckReport(o: SelfcheckOptions): Promise<{ code: number; lines: string[] }> {
  const timeoutMs = o.timeoutMs ?? 5000;
  const d6 = o.direct6 === undefined ? DIRECT6_DEFAULT : o.direct6;
  const [v4, v6, refused] = await Promise.all([
    directOutcome(o.direct ?? DIRECT_DEFAULT, timeoutMs),
    d6 === null ? Promise.resolve<DirectOutcome>('refused') : directOutcome(d6, timeoutMs),
    proxyRefuses(new URL(o.proxy), o.refusedHost, timeoutMs),
  ]);
  const lines: string[] = [];
  const say = (name: string, out: DirectOutcome): void => {
    if (out === 'no-route') lines.push(`${name}: no route (counted as blocked)`);
    else if (out === 'timeout') lines.push(`${name}: the call timed out (a timeout is not a block; the check fails)`);
    else if (out === 'error') lines.push(`${name}: the call failed with an error that is not a refusal (the check fails)`);
    else if (out === 'connected') lines.push(`${name}: the direct call connected (the check fails)`);
  };
  say('ipv4', v4);
  if (d6 !== null) say('ipv6', v6);
  if (!refused) lines.push('proxy: it did not answer 403 for the refused host (the check fails)');
  return { code: isBlock(v4) && isBlock(v6) && refused ? 0 : 1, lines };
}

/** Exit code: 0 only when every call was blocked and the proxy refused the host. Run as the limited account. */
export async function selfcheck(o: SelfcheckOptions): Promise<number> {
  return (await selfcheckReport(o)).code;
}
