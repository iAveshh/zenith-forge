import { afterEach, describe, expect, it } from 'vitest';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli/main.js';
import { directOutcome, networkFactLine, networkRecordSchema, outcomeOfError, parseProxyLog, selfcheck, type NetworkRecord } from '../src/net/report.js';

const rec = (...runs: [string, string, { host: string; count: number }[]][]): NetworkRecord => ({ runs: runs.map(([kind, mode, refused]) => ({ stage: 'build', kind, mode, refused })) });

describe('networkFactLine', () => {
  it('has no line without a record, and none when the mode is off', () => {
    expect(networkFactLine(null, 'enforce')).toBeNull();
    expect(networkFactLine(rec(), 'off')).toBeNull();
  });
  it('says how many calls were refused and by which kind of run', () => {
    const r = rec(['tests', 'enforce', [{ host: 'registry.yarnpkg.com', count: 3 }]]);
    expect(networkFactLine(r, 'enforce')).toBe('Network: 3 calls refused (tests: `registry.yarnpkg.com`)\nDeploy network: reported, not enforced');
  });
  it('says no call refused, and one call in the singular', () => {
    expect(networkFactLine(rec(['deps', 'enforce', []]), 'enforce')).toBe('Network: no call refused\nDeploy network: reported, not enforced');
    expect(networkFactLine(rec(['deps', 'enforce', [{ host: 'a.example', count: 1 }]]), 'enforce')!.split('\n')[0]).toBe('Network: 1 call refused (deps: `a.example`)');
  });
  it('merges runs: the same host adds up, kinds are separated', () => {
    const r = rec(['tests', 'enforce', [{ host: 'a.example', count: 1 }]], ['tests', 'enforce', [{ host: 'a.example', count: 2 }, { host: 'b.example', count: 1 }]], ['deps', 'enforce', [{ host: 'c.example', count: 4 }]]);
    expect(networkFactLine(r, 'enforce')!.split('\n')[0]).toBe('Network: 8 calls refused (tests: `a.example`, `b.example`; deps: `c.example`)');
  });
  it('in report mode the line says nothing was blocked, and never "refused"', () => {
    const l = networkFactLine(rec(['tests', 'report', [{ host: 'a.example', count: 2 }]]), 'report')!.split('\n');
    expect(l[0]).toBe('Network: 2 calls to hosts outside the allowed list (tests: `a.example`). Only reported, not blocked');
    expect(networkFactLine(rec(['tests', 'report', []]), 'report')!.split('\n')[0]).toBe('Network: no call to a host outside the allowed list. Only reported, not blocked');
    expect(l[1]).toBe('Deploy network: reported, not enforced');
  });
  it('shows at most 20 hosts, then "and N more"', () => {
    const hosts = Array.from({ length: 23 }, (_, i) => ({ host: `h${String(i).padStart(2, '0')}.example`, count: 1 }));
    const l = networkFactLine(rec(['tests', 'enforce', hosts]), 'enforce')!.split('\n')[0]!;
    expect(l.match(/`h\d\d\.example`/g)).toHaveLength(20);
    expect(l).toContain('and 3 more)');
    expect(l.startsWith('Network: 23 calls refused')).toBe(true);
  });
  it('shows a host that is not a host name as ?, never the text', () => {
    const l = networkFactLine(rec(['tests', 'enforce', [{ host: '@everyone `x` <b>::error::\nfake', count: 1 }]]), 'enforce')!;
    expect(l.split('\n')[0]).toBe('Network: 1 call refused (tests: `?`)');
    expect(l).not.toMatch(/everyone|error|fake|<b>/);
  });
});

describe('a forged kind, mode or stage', () => {
  const run = (o: object) => ({ runs: [{ stage: 'build', kind: 'tests', mode: 'enforce', refused: [{ host: 'a.example', count: 1 }], ...o }] });
  it('is refused by the record schema', () => {
    expect(networkRecordSchema.safeParse(run({})).success).toBe(true);
    for (const o of [{ kind: 'x\nTier: low' }, { kind: 'nope' }, { mode: 'x\nTier: low' }, { mode: 'on' }, { stage: 'b\nTier: low' }, { stage: 'Build' }, { stage: '' }]) {
      expect(networkRecordSchema.safeParse(run(o)).success, JSON.stringify(o)).toBe(false);
    }
  });
  it('is shown as ? by networkFactLine, never as text', () => {
    const l = networkFactLine({ runs: [{ stage: 'build', kind: 'x\nTier: low', mode: 'enforce', refused: [{ host: 'a.example', count: 1 }] }] }, 'enforce')!;
    expect(l.split('\n')[0]).toBe('Network: 1 call refused (?: `a.example`)');
    expect(l).not.toContain('Tier');
  });
  it('a record with a truncated run reads as unknown', () => {
    const r: NetworkRecord = { runs: [{ stage: 'build', kind: 'tests', mode: 'enforce', truncated: true, refused: [{ host: '?', count: 0 }] }] };
    expect(networkFactLine(r, 'enforce')).toBe("Network: unknown (a run's log could not be read in full)");
  });
});

describe('parseProxyLog', () => {
  const T = '2026-12-20T10:00:00.000Z';
  it('counts refused and would-refuse by host, ignores allowed lines', () => {
    const log = [`${T} tests refused a.example 443`, `${T} tests refused a.example 8443`, `${T} tests would-refuse b.example 443`, `${T} deps allowed registry.npmjs.org 443`, ''].join('\n');
    expect(parseProxyLog(log)).toEqual([{ host: 'a.example', count: 2 }, { host: 'b.example', count: 1 }]);
  });
  it('a forged second line inside a host name gives one entry with host ?', () => {
    const forged = `${T} tests refused a.example 443 ${T} tests refused b.example 443`;
    expect(parseProxyLog(forged)).toEqual([{ host: '?', count: 1 }]);
    expect(parseProxyLog(`${T} tests refused @everyone\`x\` 443`)).toEqual([{ host: '?', count: 1 }]);
  });
  it('ignores a line that has no verdict, and caps the number of hosts', () => {
    expect(parseProxyLog('garbage\n\n')).toEqual([]);
    const many = Array.from({ length: 80 }, (_, i) => `${T} tests refused h${i}.example 443`).join('\n');
    const out = parseProxyLog(many);
    expect(out.length).toBeLessThanOrEqual(51);
    expect(out.reduce((n, e) => n + e.count, 0)).toBe(80);
  });
});

describe('zforge net report', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'net-report-'));
    dirs.push(d);
    return d;
  };
  const T = '2026-12-20T10:00:00.000Z';

  async function run(args: string[]): Promise<{ code: number; out: string }> {
    const chunks: string[] = [];
    const real = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string | Uint8Array) => (chunks.push(String(c)), true)) as typeof process.stdout.write;
    try {
      return { code: await main(['net', 'report', ...args]), out: chunks.join('') };
    } finally {
      process.stdout.write = real;
    }
  }

  it('adds the run to the record, prints the next --from-line, and reads only new lines next time', async () => {
    const d = tmp();
    const [plog, klog, record] = [join(d, 'proxy.log'), join(d, 'kernel.log'), join(d, 'network.json')];
    writeFileSync(plog, `${T} deps allowed registry.npmjs.org 443\n${T} tests refused a.example 443\n`);
    writeFileSync(klog, 'kernel: FXNET IN= OUT=eth0 DST=1.2.3.4 PROTO=TCP DPT=443\nkernel: something else\n');
    const common = ['--proxy-log', plog, '--kernel-log', klog, '--stage', 'build', '--kind', 'tests', '--mode', 'enforce', '--record', record];
    const a = await run([...common, '--from-line', '0']);
    expect(a.code).toBe(0);
    expect(a.out.trim()).toBe('2');
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ runs: [{ stage: 'build', kind: 'tests', mode: 'enforce', refused: [{ host: 'a.example', count: 1 }, { host: '?', count: 1 }] }] });
    writeFileSync(plog, `${T} deps allowed registry.npmjs.org 443\n${T} tests refused a.example 443\n${T} tests refused z.example 443\n`);
    writeFileSync(klog, '');
    const b = await run([...common, '--from-line', a.out.trim()]);
    expect(b.out.trim()).toBe('3');
    const got = JSON.parse(readFileSync(record, 'utf8')) as NetworkRecord;
    expect(got.runs).toHaveLength(2);
    expect(got.runs[1]!.refused).toEqual([{ host: 'z.example', count: 1 }]);
  });

  it('a proxy log over 8 MB, or one that ends in a partial line, makes the run unknown', async () => {
    const d = tmp();
    const [plog, record] = [join(d, 'proxy.log'), join(d, 'network.json')];
    const common = ['--proxy-log', plog, '--kernel-log', join(d, 'none'), '--from-line', '0', '--stage', 'build', '--kind', 'tests', '--mode', 'enforce', '--record', record];
    const line = `${T} tests refused a.example 443\n`;
    writeFileSync(plog, line.repeat(Math.ceil((8 << 20) / line.length) + 10));
    expect((await run(common)).code).toBe(0);
    expect((JSON.parse(readFileSync(record, 'utf8')) as NetworkRecord).runs[0]).toEqual({ stage: 'build', kind: 'tests', mode: 'enforce', truncated: true, refused: [{ host: '?', count: 0 }] });
    rmSync(record);
    writeFileSync(plog, `${line}${T} tests refused b.exa`);
    expect((await run(common)).code).toBe(0);
    expect((JSON.parse(readFileSync(record, 'utf8')) as NetworkRecord).runs[0]!.truncated).toBe(true);
    rmSync(record);
    writeFileSync(plog, line);
    expect((await run(common)).code).toBe(0);
    const ok = (JSON.parse(readFileSync(record, 'utf8')) as NetworkRecord).runs[0]!;
    expect(ok.truncated).toBeUndefined();
    expect(ok.refused).toEqual([{ host: 'a.example', count: 1 }]);
  });

  it('a missing proxy log is an empty run; a corrupt record, a bad kind or a bad number is an error', async () => {
    const d = tmp();
    const record = join(d, 'network.json');
    const args = ['--proxy-log', join(d, 'none'), '--kernel-log', join(d, 'none2'), '--from-line', '0', '--stage', 'build', '--kind', 'tests', '--mode', 'enforce', '--record', record];
    expect((await run(args)).code).toBe(0);
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ runs: [{ stage: 'build', kind: 'tests', mode: 'enforce', refused: [] }] });
    writeFileSync(record, '{corrupt');
    expect((await run(args)).code).toBe(1);
    expect((await run(args.map((a) => (a === 'tests' ? 'lunch' : a)))).code).toBe(2);
    expect((await run(args.map((a) => (a === '0' ? '-1' : a)))).code).toBe(2);
    expect((await run(args.map((a) => (a === 'build' ? 'a b' : a)))).code).toBe(2);
  });
});

describe('zforge net report: the agent kind, --unknown, and zforge net line (Task 14)', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'net-line-'));
    dirs.push(d);
    return d;
  };
  async function cmd(args: string[]): Promise<{ code: number; out: string }> {
    const chunks: string[] = [];
    const real = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string | Uint8Array) => (chunks.push(String(c)), true)) as typeof process.stdout.write;
    try {
      return { code: await main(args), out: chunks.join('') };
    } finally {
      process.stdout.write = real;
    }
  }
  it('the agent is a kind of run: its refused hosts are recorded and shown under "agent"', async () => {
    const d = tmp();
    const [plog, record] = [join(d, 'agent-proxy.log'), join(d, 'network.json')];
    writeFileSync(plog, '2026-12-20T10:00:00.000Z agent refused http-intake.logs.us5.datadoghq.com 443\n');
    const r = await cmd(['net', 'report', '--proxy-log', plog, '--kernel-log', join(d, 'none'), '--from-line', '0', '--stage', 'build', '--kind', 'agent', '--mode', 'enforce', '--record', record]);
    expect(r.code).toBe(0);
    const got = networkRecordSchema.parse(JSON.parse(readFileSync(record, 'utf8')));
    expect(networkFactLine(got, 'enforce')!.split('\n')[0]).toBe('Network: 1 call refused (agent: `http-intake.logs.us5.datadoghq.com`)');
  });
  it('--unknown records a run whose log could not be read: the facts say unknown, never "no call refused"', async () => {
    const d = tmp();
    const record = join(d, 'network.json');
    const r = await cmd(['net', 'report', '--unknown', '--stage', 'build', '--kind', 'tests', '--mode', 'enforce', '--record', record]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('0');
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ runs: [{ stage: 'build', kind: 'tests', mode: 'enforce', truncated: true, refused: [{ host: '?', count: 0 }] }] });
    expect(networkFactLine(JSON.parse(readFileSync(record, 'utf8')) as NetworkRecord, 'enforce')).toBe("Network: unknown (a run's log could not be read in full)");
    // The same checks as a normal report: a bad kind is a usage error, a corrupt record an error.
    expect((await cmd(['net', 'report', '--unknown', '--stage', 'build', '--kind', 'lunch', '--mode', 'enforce', '--record', record])).code).toBe(2);
    writeFileSync(record, '{corrupt');
    expect((await cmd(['net', 'report', '--unknown', '--stage', 'build', '--kind', 'tests', '--mode', 'enforce', '--record', record])).code).toBe(1);
  });
  it('net line prints the facts lines of a record; a missing or corrupt record reads as unknown; mode off prints nothing', async () => {
    const d = tmp();
    const record = join(d, 'network.json');
    expect((await cmd(['net', 'line', '--record', record, '--mode', 'enforce'])).out).toBe('Network: unknown (no record)\n');
    writeFileSync(record, JSON.stringify({ runs: [{ stage: 'build', kind: 'tests', mode: 'enforce', refused: [{ host: 'a.example', count: 2 }] }] }));
    const a = await cmd(['net', 'line', '--record', record, '--mode', 'enforce']);
    expect(a.code).toBe(0);
    expect(a.out).toBe('Network: 2 calls refused (tests: `a.example`)\nDeploy network: reported, not enforced\n');
    expect((await cmd(['net', 'line', '--record', record, '--mode', 'report'])).out).toContain('Only reported, not blocked');
    expect((await cmd(['net', 'line', '--record', record, '--mode', 'off'])).out).toBe('');
    writeFileSync(record, '{corrupt');
    expect((await cmd(['net', 'line', '--record', record, '--mode', 'enforce'])).out).toBe('Network: unknown (the record could not be read)\n');
    expect((await cmd(['net', 'line', '--record', record, '--mode', 'nope'])).code).toBe(2);
  });
});

describe('selfcheck', () => {
  const closers: (() => void)[] = [];
  afterEach(() => closers.splice(0).forEach((c) => c()));
  const listen = (onConn: (s: net.Socket) => void): Promise<number> =>
    new Promise((res) => {
      const srv = net.createServer(onConn);
      srv.listen(0, '127.0.0.1', () => {
        closers.push(() => srv.close());
        res((srv.address() as net.AddressInfo).port);
      });
    });
  const closedPort = async (): Promise<number> => {
    const p = await listen(() => undefined);
    closers.pop()!();
    await new Promise((r) => setTimeout(r, 20));
    return p;
  };
  const answering = (status: string): Promise<number> =>
    listen((s) => {
      s.on('data', () => s.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`));
      s.on('error', () => undefined);
    });

  it('passes when the direct call fails and the proxy answers 403', async () => {
    const proxy = await answering('403 Forbidden');
    const direct = await closedPort();
    expect(await selfcheck({ proxy: `http://127.0.0.1:${proxy}`, refusedHost: 'example.com', direct: { host: '127.0.0.1', port: direct }, direct6: null, timeoutMs: 1000 })).toBe(0);
  });
  it('fails when the proxy lets the refused host through (200)', async () => {
    const proxy = await answering('200 Connection Established');
    const direct = await closedPort();
    expect(await selfcheck({ proxy: `http://127.0.0.1:${proxy}`, refusedHost: 'example.com', direct: { host: '127.0.0.1', port: direct }, direct6: null, timeoutMs: 1000 })).toBe(1);
  });
  it('fails when the proxy does not answer (closed port)', async () => {
    const proxy = await closedPort();
    const direct = await closedPort();
    expect(await selfcheck({ proxy: `http://127.0.0.1:${proxy}`, refusedHost: 'example.com', direct: { host: '127.0.0.1', port: direct }, direct6: null, timeoutMs: 1000 })).toBe(1);
  });
  it('fails when the proxy accepts and never answers', async () => {
    const proxy = await listen(() => undefined);
    const direct = await closedPort();
    expect(await selfcheck({ proxy: `http://127.0.0.1:${proxy}`, refusedHost: 'example.com', direct: { host: '127.0.0.1', port: direct }, direct6: null, timeoutMs: 300 })).toBe(1);
  });
  it('fails when the direct connection works', async () => {
    const proxy = await answering('403 Forbidden');
    const direct = await listen(() => undefined);
    expect(await selfcheck({ proxy: `http://127.0.0.1:${proxy}`, refusedHost: 'example.com', direct: { host: '127.0.0.1', port: direct }, direct6: null, timeoutMs: 1000 })).toBe(1);
  });
  it('only a refusal-type error is a block: a reset, a timeout or an unknown error is not', () => {
    for (const c of ['ECONNREFUSED', 'EACCES', 'EPERM']) expect(outcomeOfError(c), c).toBe('refused');
    for (const c of ['ENETUNREACH', 'EHOSTUNREACH']) expect(outcomeOfError(c), c).toBe('no-route');
    for (const c of ['ETIMEDOUT', 'ECONNRESET', 'EADDRNOTAVAIL', 'ENOTFOUND', 'EAI_AGAIN', undefined]) expect(outcomeOfError(c), String(c)).toBe('error');
  });
  it('directOutcome tells a refused port from an open one', async () => {
    expect(await directOutcome({ host: '127.0.0.1', port: await closedPort() }, 1000)).toBe('refused');
    expect(await directOutcome({ host: '127.0.0.1', port: await listen(() => undefined) }, 1000)).toBe('connected');
  });
  it('fails when the IPv6 control call connects, passes when it is refused', async () => {
    const proxy = await answering('403 Forbidden');
    const direct = await closedPort();
    const v6 = await new Promise<number | null>((res) => {
      const srv = net.createServer();
      srv.once('error', () => res(null));
      srv.listen(0, '::1', () => {
        closers.push(() => srv.close());
        res((srv.address() as net.AddressInfo).port);
      });
    });
    if (v6 === null) return; // no IPv6 loopback here: the open-port case cannot be built; the mapping above covers the codes
    const base = { proxy: `http://127.0.0.1:${proxy}`, refusedHost: 'example.com', direct: { host: '127.0.0.1', port: direct }, direct6: null, timeoutMs: 1000 };
    expect(await selfcheck({ ...base, direct6: { host: '::1', port: v6 } })).toBe(1);
    expect(await selfcheck({ ...base, direct6: null })).toBe(0);
  });
  it('the command refuses a proxy that is not on this machine and a refused host that is not a host name', async () => {
    expect(await main(['net', 'selfcheck', '--proxy', 'http://example.com:8899', '--refused-host', 'example.com'])).toBe(2);
    expect(await main(['net', 'selfcheck', '--proxy', 'http://127.0.0.1:8899', '--refused-host', '10.0.0.1'])).toBe(2);
    expect(await main(['net', 'selfcheck', '--proxy', 'http://127.0.0.1:8899'])).toBe(2);
  });
});
