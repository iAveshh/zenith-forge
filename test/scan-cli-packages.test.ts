import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scanRun, scanStartFix } from '../src/cli/scan.js';
import { parseScanRecord, recordText, type ScanRecord } from '../src/scan/record.js';
import type { ToolResult } from '../src/scan/tool.js';
import { lookingOsv, lookingStandIn, fakeToken, newRepo, type Repo } from './helpers/scan.js';

const made: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Mode = 'stop' | 'warn' | 'off';
interface Fixture { repo: Repo; base: string; record: string; config: string; keys: string; osv: string; asked: number }
const yaml = (secrets: Mode, packages: Mode): string =>
  `client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\nsecurityScan: { secrets: ${secrets}, packages: ${packages} }\n`;
const LOCK = '[["rack","1.0",["GHSA-x","9.8","1.1"]]]\n';

/** A change with a key in src/a.ts and a lock file with a serious problem. */
function fixture(secrets: Mode = 'stop', packages: Mode = 'stop'): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'scan-cli-packages-'));
  made.push(dir);
  const repo = newRepo(join(dir, 'repo'));
  repo.write('readme', 'x\n');
  const base = repo.commit('base');
  repo.write('src/a.ts', `const a = '${fakeToken()}';\n`);
  repo.write('Gemfile.lock', LOCK);
  repo.commit('change');
  const config = join(dir, 'zforge.yaml');
  writeFileSync(config, yaml(secrets, packages));
  return { repo, base, record: join(dir, 'security-scan.json'), config, keys: lookingStandIn(join(dir, 'bin')), osv: lookingOsv(join(dir, 'osv')), asked: 0 };
}

async function scan(f: Fixture, o: { osv?: ToolResult; extra?: string[]; gh?: Parameters<typeof scanRun>[1] } = {}): Promise<string> {
  const out: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const args = ['--change', 'c1', '--git-dir', join(f.repo.dir, '.git'), '--base', f.base, '--tip', f.repo.head(), '--record', f.record, '--program', f.keys, '--config', f.config];
  const code = await scanRun([...args, ...(o.extra ?? [])], { ...o.gh, osv: async () => (f.asked++, o.osv ?? { ok: true, path: f.osv }) });
  vi.restoreAllMocks();
  expect(code).toBe(0);
  return out.join('').trim();
}
const rec = (f: Fixture): ScanRecord => parseScanRecord(readFileSync(f.record, 'utf8'))!;
const commit = (f: Fixture, file: string, text = 'x\n'): string => {
  f.repo.write(file, text);
  return f.repo.commit(file);
};
const NO_LIST: ToolResult = { ok: false, why: 'download', detail: 'github.com: timed out' };
const modes = ['stop', 'warn', 'off'] as const;

describe('scan start-fix', () => {
  it('lists what the settings of --config hold, or what the caller says they are', async () => {
    const f = fixture();
    await scan(f);
    const out = join(f.repo.dir, '..', 'note');
    const note = async (secrets: Mode, packages: Mode, deps?: Parameters<typeof scanStartFix>[1]): Promise<string> => {
      writeFileSync(f.config, yaml(secrets, packages));
      expect(await scanStartFix(['--record', f.record, '--out', out, '--config', f.config], deps)).toBe(0);
      return readFileSync(join(out, 'security-scan.md'), 'utf8');
    };
    expect(await note('stop', 'stop')).toMatch(/leak-[\s\S]*pkg-/);
    expect(await note('stop', 'warn')).not.toContain('pkg-');
    expect(await note('off', 'stop')).not.toContain('leak-');
    expect(await note('off', 'off', { modes: { secrets: 'off', packages: 'stop' } })).toContain('pkg-');
  });
});

describe('packages that were not checked', () => {
  it('a record that differs in their number only is committed', async () => {
    const f = fixture('off', 'stop');
    // The default branch has the package without a version already: the change brings no finding.
    f.base = commit(f, 'Gemfile.lock', '[["old",""]]\n');
    commit(f, 'Gemfile.lock', '[["old",""],["b","1"]]\n');
    expect(await scan(f)).toBe('changed');
    expect(rec(f).packages).toMatchObject({ unchecked: 1, found: [] });
  });
});

describe('a fix round that changes nothing', () => {
  const startFix = async (f: Fixture, extra: string[] = [], deps?: Parameters<typeof scanStartFix>[1]): Promise<void> => {
    expect(await scanStartFix(['--record', f.record, '--out', join(f.repo.dir, '..', 'note'), '--config', f.config, ...extra], deps)).toBe(0);
  };
  const fixed = async (change: (f: Fixture) => void) => {
    const f = fixture('off', 'stop');
    await scan(f);
    const from = rec(f).scannedTip;
    await startFix(f);
    expect(rec(f)).toMatchObject({ fixRounds: 1, fixFrom: from });
    change(f);
    return { f, out: await scan(f) };
  };

  it.each<[string, (f: Fixture) => void]>([
    ['no commit', () => {}],
    ['commits of records only', (f) => commit(f, 'zforge-evidence/c1/say.md')],
  ])('spends both rounds: %s', async (_name, change) => {
    const { f, out } = await fixed(change);
    expect(out).toBe('changed');
    expect(rec(f).fixRounds).toBe(2);
    expect(rec(f)).not.toHaveProperty('fixFrom');
    expect(await scan(f)).toBe('same');
  });

  it('keeps the second round when the code changed, also where the findings are the same', async () => {
    const { f, out } = await fixed((f) => commit(f, 'src/other.ts'));
    expect(out).toBe('changed');
    expect(rec(f)).toMatchObject({ fixRounds: 1, packages: { found: [{ state: 'open' }] } });
    expect(rec(f)).not.toHaveProperty('fixFrom');
  });

  it('spends none where nothing is left open', async () => {
    const { f } = await fixed((f) => commit(f, 'Gemfile.lock', '[]\n'));
    expect(rec(f).fixRounds).toBe(1);
    expect(rec(f)).not.toHaveProperty('fixFrom');
  });

  it('--undo takes the mark back with the round; a local run sets none', async () => {
    const f = fixture('off', 'stop');
    await scan(f);
    await startFix(f);
    await startFix(f, ['--undo']);
    expect(rec(f).fixRounds).toBe(0);
    expect(rec(f)).not.toHaveProperty('fixFrom');
    await startFix(f, [], { modes: { secrets: 'off', packages: 'stop' }, local: true });
    expect(rec(f).fixRounds).toBe(1);
    expect(rec(f)).not.toHaveProperty('fixFrom');
  });
});

describe('scan run: the two parts', () => {
  it.each(modes.flatMap((s) => modes.map((p) => [s, p] as const)))('secrets %s, packages %s: each part runs unless it is off', async (secrets, packages) => {
    const f = fixture(secrets, packages);
    const out = await scan(f);
    if (secrets === 'off' && packages === 'off') {
      expect([out, f.asked]).toEqual(['off', 0]);
      expect(() => rec(f)).toThrow();
      return;
    }
    expect(out).toBe('changed');
    const r = rec(f);
    expect(r).toMatchObject({ scannedTip: f.repo.head(), base: f.base });
    if (secrets === 'off') expect(r).toMatchObject({ keysOff: true, keys: [], failed: null, commits: 0 });
    else expect([r.keysOff, r.keys.length]).toEqual([undefined, 1]);
    if (packages === 'off') expect([r.packages, f.asked]).toEqual([undefined, 0]);
    else expect(r.packages).toMatchObject({ state: 'checked', failed: null, found: [{ name: 'rack', state: 'open', level: 'stop' }] });
    expect(await scan(f)).toBe('same');
  });

  it('a clean first look at the packages is no reason for a commit', async () => {
    const f = fixture('off', 'stop');
    f.repo.write('Gemfile.lock', '[]\n');
    f.repo.commit('clean');
    expect(await scan(f)).toBe('tip');
  });

  it('a commit that changes no package file does not call the program again, also after an allow', async () => {
    const f = fixture('off', 'stop');
    await scan(f);
    const id = rec(f).packages!.found[0]!.id;
    const gh = {
      issueComments: async () => [{ id: 12, login: 'alice', at: '2027-01-01T10:00:00Z', updatedAt: '2027-01-01T10:00:00Z', body: `/zforge allow ${id} not used here` }],
      permissionStrict: async () => 'write',
      comment: async () => {},
    };
    expect(await scan(f, { extra: ['--repo', 'o/r', '--pr', '7'], gh: { gh } })).toBe('changed');
    const tip = commit(f, 'src/other.ts');
    expect(await scan(f)).toBe('tip');
    expect(f.asked).toBe(1);
    expect(rec(f)).toMatchObject({ scannedTip: tip, packages: { found: [{ state: 'allowed' }] } });
  });

  it('switching a part on after it was off looks at it, also for a covered tip', async () => {
    const f = fixture('off', 'stop');
    await scan(f);
    writeFileSync(f.config, yaml('stop', 'off'));
    expect(await scan(f)).toBe('changed');
    expect(rec(f).keysOff).toBeUndefined();
    expect(rec(f).keys).toHaveLength(1);
    // The packages stay in the record, and are looked at again when they are switched on.
    commit(f, 'Gemfile.lock', '[]\n');
    await scan(f);
    expect(rec(f).packages!.found.map((x) => x.state)).toEqual(['open']);
    writeFileSync(f.config, yaml('off', 'stop'));
    expect(await scan(f)).toBe('changed');
    expect(rec(f)).toMatchObject({ keysOff: true, keys: [{ state: 'open' }], packages: { found: [{ state: 'gone' }] } });
  });

  it('a part 1 record gets the packages, without a new key scan', async () => {
    const f = fixture('stop', 'off');
    await scan(f);
    writeFileSync(f.config, yaml('stop', 'stop'));
    f.keys = '/nonexistent';
    expect(await scan(f)).toBe('changed');
    expect(rec(f)).toMatchObject({ failed: null, keys: [{ state: 'open' }], packages: { found: [{ name: 'rack' }] } });
  });

  it('a list that cannot be had is a failure, tried again once per run and cleared when it works', async () => {
    const f = fixture('off', 'stop');
    expect(await scan(f, { osv: NO_LIST })).toBe('changed');
    expect(rec(f).packages!.failed).toContain('github.com: timed out');
    expect(await scan(f, { extra: ['--no-retry'] })).toBe('same');
    expect(f.asked).toBe(1);
    expect(await scan(f)).toBe('changed');
    expect(rec(f).packages).toMatchObject({ failed: null, found: [{ state: 'open' }] });
  });

  it('after a failure on an older tip --no-retry still looks at a new one', async () => {
    const f = fixture('off', 'stop');
    await scan(f, { osv: NO_LIST });
    commit(f, 'src/other.ts');
    await scan(f, { extra: ['--no-retry'] });
    expect(rec(f).packages!.failed).toBeNull();
  });

  it('a failed look whose files were taken back does not wait for ever', async () => {
    const f = fixture('off', 'stop');
    await scan(f);
    commit(f, 'Gemfile.lock', `${LOCK} `);
    await scan(f, { osv: NO_LIST });
    commit(f, 'Gemfile.lock', LOCK);
    expect(await scan(f)).toBe('changed');
    expect(rec(f).packages).toMatchObject({ failed: null, found: [{ state: 'open' }] });
    expect(f.asked).toBe(2);
  });

  it('a new level of a finding is a change; the order of the findings alone is none', async () => {
    const f = fixture('off', 'stop');
    f.repo.write('Gemfile.lock', '[["rack","1.0",["GHSA-x","9.8"],["GHSA-y","9.8"]]]\n');
    f.repo.commit('two');
    await scan(f);
    const r = rec(f);
    writeFileSync(f.record, recordText({ ...r, packages: { ...r.packages!, of: '', found: [...r.packages!.found].reverse() } }));
    expect(await scan(f)).toBe('tip');
    f.repo.write('Gemfile.lock', '[["rack","1.0",["GHSA-x","5"],["GHSA-y","9.8"]]]\n');
    f.repo.commit('lower');
    expect(await scan(f)).toBe('changed');
  });

  it.each([['stop', 'changed'], ['warn', 'tip']] as const)('packages %s: a look that fails is answered %s', async (mode, want) => {
    const f = fixture('off', mode);
    expect(await scan(f, { osv: NO_LIST })).toBe(want);
  });

  it.each([['stop', 'changed'], ['warn', 'tip']] as const)('secrets %s: a key scan that fails is answered %s', async (mode, want) => {
    const f = fixture(mode, 'off');
    f.keys = '';
    expect(await scan(f)).toBe(want);
  });

  it('--local: a held package change is saved for a new tip', async () => {
    const f = fixture('off', 'stop');
    await scan(f);
    commit(f, 'src/other.ts');
    expect(await scan(f, { extra: ['--local'] })).toBe('changed');
    writeFileSync(f.config, yaml('off', 'warn'));
    commit(f, 'src/third.ts');
    expect(await scan(f, { extra: ['--local'] })).toBe('tip');
  });

  it('gets the program into RUNNER_TEMP', async () => {
    const f = fixture('off', 'stop');
    const temp = mkdtempSync(join(tmpdir(), 'scan-cli-runner-'));
    made.push(temp);
    vi.stubEnv('RUNNER_TEMP', temp);
    lookingOsv(join(temp, 'zforge-scan', 'osv-scanner-2.8.1'));
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await scanRun(['--change', 'c1', '--git-dir', join(f.repo.dir, '.git'), '--base', f.base, '--tip', f.repo.head(), '--record', f.record, '--config', f.config]);
    expect(rec(f).packages).toMatchObject({ failed: null, found: [{ name: 'rack' }] });
  });
});
