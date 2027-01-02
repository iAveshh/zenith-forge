import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { buildPrText, PR_BODY_MAX } from '../src/cli/pr-body.js';
import { recordText, type ScanRecord } from '../src/scan/record.js';
import { scanSection } from '../src/scan/table.js';
import { prBodyCmd } from '../src/cli/pr-body.js';
import { BOT_EMAIL } from '../src/bot.js';
import { newRepo } from './helpers/scan.js';

type Key = ScanRecord['keys'][number];
const key = (over: Partial<Key> = {}): Key => ({
  id: 'leak-3f9a2c', kind: 'github-pat', title: 'GitHub token', confidence: 'high', commit: 'a'.repeat(40), file: 'src/mail.ts', line: 8, inTip: false, state: 'open', ...over,
});
const allowed = (over: Partial<Key> = {}): Key => key({ state: 'allowed', allowed: { by: 'iAveshh', at: '2026-01-01', reason: 'replaced', comment: 1 }, ...over });
const record = (keys: Key[], over: Partial<ScanRecord> = {}): ScanRecord => ({ version: 1, scannedTip: 'a'.repeat(40), base: 'b'.repeat(40), commits: 6, failed: null, fixRounds: 0, keys, readTo: 0, ...over });
const config = loadConfig('test/fixtures/zforge.valid.yaml');
type Mode = 'stop' | 'warn' | 'off';
const set = (secrets: Mode, packages: Mode = 'off') => ({ ...config, securityScan: { secrets, packages } });
const OFF_ROW = '| Vulnerable packages | off | | | | |';
type Pkg = NonNullable<ScanRecord['packages']>['found'][number];
const pkg = (over: Partial<Pkg> = {}): Pkg => ({
  id: 'pkg-3f9a2c', kind: 'problem', level: 'stop', ecosystem: 'npm', name: 'lodash', version: '4.17.20', file: 'pnpm-lock.yaml', problem: 'GHSA-35jh', title: 'Bad', severity: 7.4, fixed: ['4.17.21'], state: 'open', ...over,
});
const part = (found: Pkg[], over: Partial<NonNullable<ScanRecord['packages']>> = {}): NonNullable<ScanRecord['packages']> => ({ state: 'checked', of: 'c'.repeat(64), failed: null, files: 2, existing: 0, found, ...over });
const section = (r: ScanRecord | null, mode: 'stop' | 'warn' | 'off' = 'stop', why?: string) => scanSection(r, set(mode), { secrets: [], ...(why === undefined ? {} : { why }) });
/** The text as a reader sees it. */
const shown = (s: string): string => s.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/<\/?code>/g, '`').replace(/\u200b/g, '');
const HEAD = '| | Found | Repaired | Allowed by a person | Open | Warnings |\n|---|---|---|---|---|---|\n';

describe('the security scan on the pull request', () => {
  it('clean: numbers, no list', () => {
    expect(section(record([]))).toEqual({
      row: ['Security scan', 'nothing open'],
      block: `**Security scan** · 6 commits checked · nothing open\n\n${HEAD}| Leaked keys | 0 | 0 | 0 | **0** | 0 |\n${OFF_ROW}`,
    });
    expect(section(record([], { commits: 1 })).block).toContain('1 commit checked');
  });

  it('the example of the design: one allowed, one warning', () => {
    const { block, row } = section(record([allowed(), key({ id: 'leak-000001', title: 'possible password', confidence: 'low', file: 'src/seed.ts', line: 12, inTip: true })]));
    expect(row[1]).toBe('nothing open');
    expect(block).toContain(`${HEAD}| Leaked keys | 1 | 0 | 1 | **0** | 1 |\n${OFF_ROW}`);
    expect(shown(block)).toContain('\n\n- `leak-3f9a2c` GitHub token, `src/mail.ts` line 8: allowed by `iAveshh`, "replaced"\n- Warning: possible password, `src/seed.ts` line 12');
  });

  it('a key taken out of the file stays open, and open ones are listed first', () => {
    const { block, row } = section(record([allowed({ id: 'leak-aaaaaa' }), key({ id: 'leak-bbbbbb', file: null, line: 2 })]));
    expect(row[1]).toBe('1 open');
    expect(block).toContain('6 commits checked · 1 open');
    expect(block).toContain('| Leaked keys | 2 | 0 | 1 | **1** | 0 |');
    expect(shown(block)).toMatch(/leak-bbbbbb` GitHub token, a commit message: open\n- `leak-aaaaaa`/);
  });

  it('lists 10 and then the rest as a number', () => {
    const { block } = section(record(Array.from({ length: 14 }, (_, i) => key({ id: `leak-${String(i).padStart(6, '0')}` }))));
    expect(block).toContain('| Leaked keys | 14 | 0 | 0 | **14** | 0 |');
    expect(block.match(/^- `leak-/gm)).toHaveLength(10);
    expect(block).toContain('\n- and 4 more');
  });

  it('counts the findings that did not fit the record', () => {
    const { block } = section(record([key()], { more: 5, moreSerious: 3 }));
    expect(block).toContain('| Leaked keys | 4 | 0 | 0 | **4** | 2 |');
    expect(block).toContain('- and 5 more');
  });

  it('warn: shows everything and says warn only', () => {
    const { block, row } = section(record([key()]), 'warn');
    expect(row[1]).toBe('1 open (warn only)');
    expect(block).toContain('**Security scan** · 6 commits checked · 1 open (warn only)');
    expect(block).toContain('**1**');
  });

  it('off', () => {
    expect(section(record([key()]), 'off')).toEqual({ row: ['Security scan', 'off'], block: '' });
  });

  it('a failed or missing scan never shows a number', () => {
    for (const [r, why] of [[record([], { failed: 'the program could not start' }), undefined], [null, 'the scan record could not be read'], [record([]), 'the newest commits have not been scanned yet']] as const) {
      const { block, row } = section(r, 'stop', why);
      expect(row[1]).toBe('gave no result');
      expect(block).toContain('**Security scan** · gave no result');
      expect(shown(block)).toContain(why ?? 'the program could not start');
      expect(block).not.toMatch(/\|/);
      expect(block).not.toContain('checked');
    }
  });

  it('a change never scanned: not run yet', () => {
    expect(section(null)).toEqual({ row: ['Security scan', 'not run yet'], block: '**Security scan** · not run yet' });
  });

  it('drops direction and zero-width characters from names and words', () => {
    const odd = 'a\u202eb\u2066c\u200bd\ufeffe';
    const { block } = section(record([allowed({ file: odd, allowed: { by: odd, at: 'x', reason: odd, comment: 1 } })]));
    expect(block).not.toMatch(/[\u202e\u2066\ufeff]/);
    expect(shown(block)).toContain('`abcde` line 8: allowed by `abcde`, "abcde"');
  });

  it('file names, reasons and names are data: no pipe, mention, link or HTML acts', () => {
    const file = 'a|b @octo <img src=x> [x](https://evil.example) `c`\nd #5';
    const { block } = section(record([allowed({ file, allowed: { by: 'amy', at: 'x', reason: '@team see https://evil.example <b>|</b> closes #3 www.evil.example', comment: 1 } })]));
    const entry = block.split('\n').filter((l) => l.startsWith('- '));
    expect(entry).toHaveLength(1);
    expect(entry[0]!.replace(/<\/?code>|&#\d+;/g, '')).not.toMatch(/[<|\[\]]|@[A-Za-z]|https?:\/\/|www\.|#\d/);
    expect(shown(entry[0]!)).toContain('a|b @octo <img src=x>');
  });

  const body = (scan: { text: string | null; covered: boolean }, files: Record<string, string> = {}, cfg = config) =>
    buildPrText({ id: 'c1', evidenceDir: '/nonexistent', numstat: null, config: cfg, secrets: [], files, scan }).body;

  it('stands in the table and unfolded right below it', () => {
    const text = body({ text: recordText(record([], { packages: part([]) })), covered: true });
    expect(text).toContain('| **Security scan** | nothing open |');
    expect([...text.matchAll(/^\| \*\*([^*]+)\*\* \|/gm)].map((m) => m[1]).slice(0, 4)).toEqual(['Risk level', 'Tests and build', 'Security scan', 'Size']);
    const table = text.indexOf('| Is it safe? |');
    expect(text.slice(table)).toMatch(/^(\|[^\n]*\n)+\n\*\*Security scan\*\* · 6 commits/);
    expect(text.indexOf('<details>')).toBeGreaterThan(text.indexOf('| Leaked keys |'));
  });

  it('says why there is no result: no record, a broken one, one of an earlier state', () => {
    expect(body({ text: null, covered: false })).toContain('| **Security scan** | not run yet |');
    expect(body({ text: '{"version":1', covered: false })).toContain('the scan record could not be read');
    expect(body({ text: recordText(record([])), covered: false })).toContain('the newest commits have not been scanned yet');
    expect(body({ text: null, covered: false }, {}, set('off'))).toContain('| **Security scan** | off |');
  });

  it('keeps the block whole when the description is at GitHub’s limit', () => {
    const long = '@'.repeat(500);
    const keys = Array.from({ length: 40 }, (_, i) => allowed({ id: `leak-${String(i).padStart(6, '0')}`, file: long, title: long.slice(0, 200), allowed: { by: long.slice(0, 100), at: 'x', reason: long.slice(0, 300), comment: 1 } }));
    const pr = `# feat: x\n\n## Why\n\n${'w '.repeat(40_000)}\n\n## What changed\n\n${'c '.repeat(40_000)}\n\n## How verified\n\nv\n\n## Risk and rollback\n\nr\n\n## Out of scope\n\no\n`;
    const text = body({ text: recordText(record(keys)), covered: true }, { 'pr.md': pr });
    expect(text.length).toBeLessThanOrEqual(PR_BODY_MAX);
    expect(text).toContain('- and 30 more');
    expect(text).toContain('## What changed');
  });
});

describe('the packages on the pull request', () => {
  const both = (r: ScanRecord | null, secrets: Mode = 'stop', packages: Mode = 'stop') => scanSection(r, set(secrets, packages), { secrets: [] });
  const repaired = (id: string): Pkg => pkg({ id, state: 'gone' });

  it('the example of the design', () => {
    const { block, row } = both(record([allowed(), key({ id: 'leak-000001', title: 'possible password', confidence: 'low', file: 'src/seed.ts', line: 12 })], {
      packages: part([repaired('pkg-000001'), repaired('pkg-000002'), repaired('pkg-000003'), pkg({ id: 'pkg-000004', level: 'warn', severity: 5, fixed: [] }), pkg({ id: 'pkg-000005', level: 'warn' })], { existing: 11 }),
    }));
    expect(row).toEqual(['Security scan', 'nothing open']);
    expect(block).toContain(`**Security scan** · 6 commits and 2 package files checked · nothing open\n\n${HEAD}| Leaked keys | 1 | 0 | 1 | **0** | 1 |\n| Vulnerable packages | 3 | 3 | 0 | **0** | 2 |\n\n`);
    expect(shown(block).split('\n').filter((l) => l.startsWith('- '))).toEqual([
      '- `leak-3f9a2c` GitHub token, `src/mail.ts` line 8: allowed by `iAveshh`, "replaced"',
      '- Warning: possible password, `src/seed.ts` line 12',
      '- Warning: lodash 4.17.20 (GHSA-35jh, severity 5.0), `pnpm-lock.yaml`',
      '- Warning: lodash 4.17.20 (GHSA-35jh, severity 7.4), `pnpm-lock.yaml`',
      '- The project already had 11 packages with known problems. They do not stop this change.',
    ]);
  });

  it('open, allowed and unreadable entries; open ones of both parts first; both are summed', () => {
    const { block, row } = both(record([allowed(), key({ id: 'leak-bbbbbb' })], { packages: part([
      pkg({ id: 'pkg-000001', state: 'allowed', allowed: { by: 'amy', at: 'x', reason: 'not used', comment: 2 } }),
      pkg({ id: 'pkg-000002' }), pkg({ id: 'pkg-000003', severity: null, fixed: [] }),
      pkg({ id: 'pkg-000004', kind: 'unreadable', name: '', version: '', problem: '', severity: null, fixed: [] }),
    ], { files: 1 }) }));
    expect(row[1]).toBe('4 open');
    expect(block).toContain('6 commits and 1 package file checked · 4 open');
    expect(block).toContain('| Vulnerable packages | 4 | 0 | 1 | **3** | 0 |');
    expect(shown(block).split('\n').filter((l) => l.startsWith('- '))).toEqual([
      '- `leak-bbbbbb` GitHub token, `src/mail.ts` line 8: open (taken out of the file, still in the history)',
      '- `pkg-000002` lodash 4.17.20 (GHSA-35jh, severity 7.4), `pnpm-lock.yaml`: open, repaired in 4.17.21',
      '- `pkg-000003` lodash 4.17.20 (GHSA-35jh, severity unknown), `pnpm-lock.yaml`: open, no repaired version yet',
      '- `pkg-000004` `pnpm-lock.yaml` can no longer be read: open',
      '- `leak-3f9a2c` GitHub token, `src/mail.ts` line 8: allowed by `iAveshh`, "replaced"',
      '- `pkg-000001` lodash 4.17.20 (GHSA-35jh, severity 7.4), `pnpm-lock.yaml`: allowed by `amy`, "not used"',
    ]);
  });

  it('a package that the lock file does not hold, open and allowed', () => {
    const stale = { kind: 'stale' as const, name: 'semver', version: '7.3.7', file: 'package.json', problem: '', severity: null, fixed: [] };
    const { block } = both(record([], { packages: part([
      pkg({ id: 'pkg-000003', ...stale, level: 'warn' }), pkg({ id: 'pkg-000001', ...stale }), pkg({ id: 'pkg-000002', ...stale, state: 'allowed', allowed: { by: 'amy', at: 'x', reason: 'not used', comment: 2 } }),
    ]) }));
    expect(shown(block).split('\n').filter((l) => l.startsWith('- '))).toEqual([
      '- `pkg-000001` `package.json` names semver 7.3.7, but the lock file does not hold it: open',
      '- `pkg-000002` `package.json` names semver 7.3.7, but the lock file does not hold it: allowed by `amy`, "not used"',
      '- Warning: `package.json` names semver 7.3.7, but the lock file does not hold it',
    ]);
  });

  it('a warning on a first lock file is explained once; an unreadable warning', () => {
    const { block } = both(record([], { packages: part([
      pkg({ id: 'pkg-000001', level: 'warn', first: true }), pkg({ id: 'pkg-000002', level: 'warn', first: true }),
      pkg({ id: 'pkg-000003', level: 'warn', kind: 'unreadable', file: 'x.lock' }),
    ]) }));
    expect(block.match(/first lock file, so these may be old/g)).toHaveLength(1);
    expect(shown(block)).toContain('- Warning: `x.lock` could not be read');
    expect(block).not.toContain('already had');
  });

  it.each([
    ['not changed', part([], { state: 'unchanged', files: 0 })],
    ['not checked, no readable lock file', part([], { state: 'no-lock-file', files: 0, existing: 2 })],
    ['not checked, no readable lock file', part([], { files: 0, existing: 2 })],
    ['gave no result', part([], { failed: 'the list could not be downloaded', existing: 2 })],
    ['not run yet', undefined],
  ])('packages %s: words, never a number', (words, packages) => {
    const { block } = both(record([], packages === undefined ? {} : { packages }));
    expect(block).toContain(`| Leaked keys | 0 | 0 | 0 | **0** | 0 |\n| Vulnerable packages | ${words} | | | | |`);
    expect(block).toContain('6 commits checked');
    expect(block).not.toContain('already had');
  });

  it('packages that could not be checked are named in the row; with an open one there are numbers', () => {
    const none = part([], { state: 'no-lock-file', files: 0 });
    expect(both(record([], { packages: none })).row[1]).toBe('nothing open, packages not checked');
    expect(both(record([], { packages: part([], { files: 0 }) })).row[1]).toBe('nothing open, packages not checked');
    expect(both(record([], { packages: none })).block).toContain('6 commits checked · nothing open, packages not checked');
    expect(both(record([], { packages: none }), 'off').row[1]).toBe('nothing open, packages not checked');
    expect(both(record([], { packages: none }), 'warn', 'warn').row[1]).toBe('nothing open, packages not checked (warn only)');
    expect(both(record([key()], { packages: none })).row[1]).toBe('1 open');
    for (const state of ['no-lock-file', 'checked'] as const) {
      const { block } = both(record([], { packages: part([pkg()], { state, files: 0 }) }));
      expect(block).toContain('| Vulnerable packages | 1 | 0 | 0 | **1** | 0 |');
    }
  });

  it('says how many packages were not checked wherever it says what was checked', () => {
    const missing = pkg({ id: 'pkg-000001', kind: 'unversioned', level: 'warn', ecosystem: 'Maven', name: 'com.h2database:h2', version: '', file: 'pom.xml', problem: '', severity: null, fixed: [] });
    const { row, block } = both(record([], { packages: part([missing], { unchecked: 2 }) }));
    expect(row[1]).toBe('nothing open, 2 packages not checked');
    expect(block).toContain('6 commits and 2 package files checked · nothing open, 2 packages not checked\n');
    const lines = shown(block).split('\n').filter((l) => l.startsWith('- '));
    expect(lines).toEqual([
      '- Warning: com.h2database:h2 in `pom.xml` was not checked: its version is set outside these files',
      '- 2 packages not checked: their version is set outside these files.',
    ]);
  });

  it('says it for one package, beside open ones, and without a readable lock file', () => {
    const one = both(record([], { packages: part([pkg()], { unchecked: 1 }) }));
    expect(one.row[1]).toBe('1 open, 1 package not checked');
    expect(one.block).toContain('- 1 package not checked: its version is set outside these files.');
    expect(both(record([], { packages: part([], { files: 0, unchecked: 1 }) })).row[1]).toBe('nothing open, 1 package not checked');
    expect(both(record([], { packages: part([], { unchecked: 1 }) }), 'warn', 'warn').row[1]).toBe('nothing open, 1 package not checked (warn only)');
  });

  it('an allowed finding that only warns now is a warning', () => {
    const allow = { by: 'amy', at: 'x', reason: 'not used', comment: 2 };
    const { block } = both(record([], { packages: part([pkg({ level: 'warn', state: 'allowed', allowed: allow })]) }));
    expect(block).toContain('| Vulnerable packages | 0 | 0 | 0 | **0** | 1 |');
    expect(shown(block)).toContain('- Warning: lodash 4.17.20 (GHSA-35jh, severity 7.4), `pnpm-lock.yaml`: allowed by `amy`, "not used"');
  });

  it('the 10 listed hold at least one of each part with an open finding', () => {
    const keys = Array.from({ length: 12 }, (_, i) => key({ id: `leak-${String(i).padStart(6, '0')}` }));
    const { block } = both(record(keys, { packages: part([pkg(), pkg({ id: 'pkg-000002' })]) }));
    expect(block.match(/^- `leak-/gm)).toHaveLength(9);
    expect(block.match(/^- `pkg-/gm)).toHaveLength(1);
    expect(block).toContain('\n- and 4 more');
    const many = Array.from({ length: 12 }, (_, i) => pkg({ id: `pkg-${String(i).padStart(6, '0')}` }));
    const other = both(record([key(), allowed()], { packages: part(many) })).block;
    expect(other.match(/^- `leak-/gm)).toHaveLength(1);
    expect(other.match(/^- `pkg-/gm)).toHaveLength(9);
  });

  it('the row over both parts', () => {
    const row = (r: ScanRecord, s: Mode = 'stop', p: Mode = 'stop') => both(r, s, p).row[1];
    const unchanged = part([], { state: 'unchanged', files: 0 });
    const down = part([], { failed: 'the list could not be downloaded' });
    expect(row(record([], { packages: unchanged }))).toBe('nothing open');
    expect(row(record([key()], { packages: down }))).toBe('gave no result');
    expect(row(record([], { failed: 'x', packages: part([pkg()]) }))).toBe('gave no result');
    expect(row(record([]))).toBe('not run yet');
    expect(row(record([key()]))).toBe('1 open');
    expect(row(record([], { packages: unchanged }), 'off')).toBe('not changed');
    expect(row(record([], { packages: down }), 'stop', 'off')).toBe('nothing open');
    expect(row(record([], { packages: part([pkg()]) }), 'stop', 'warn')).toBe('1 open (warn only)');
    expect(row(record([key()], { packages: part([]) }), 'stop', 'warn')).toBe('1 open');
    expect(row(record([], { packages: part([]) }), 'warn', 'warn')).toBe('nothing open (warn only)');
    expect(both(record([]), 'off', 'off')).toEqual({ row: ['Security scan', 'off'], block: '' });
  });

  it('a failed package scan says why, and keeps the numbers of the keys', () => {
    const { block } = both(record([], { packages: part([], { failed: 'the list could not be downloaded' }) }));
    expect(shown(block)).toContain('Vulnerable packages gave no result: the list could not be downloaded');
    expect(block).toContain('| Leaked keys | 0 |');
  });

  it('keys off or not looked for yet: words in their row', () => {
    const r = record([key()], { packages: part([]) });
    expect(both(r, 'off').block).toContain('| Leaked keys | off | | | | |');
    expect(shown(both(r, 'off').block)).not.toContain('leak-');
    expect(both(r, 'off').block).toContain('**Security scan** · 2 package files checked · nothing open');
    expect(both({ ...r, keys: [], keysOff: true }).block).toContain('| Leaked keys | not run yet | | | | |');
  });

  it('lists 10 of both parts and counts what did not fit', () => {
    const found = Array.from({ length: 9 }, (_, i) => pkg({ id: `pkg-00000${i}` }));
    const { block } = both(record(Array.from({ length: 5 }, (_, i) => key({ id: `leak-00000${i}` })), { packages: part(found, { more: 5, moreSerious: 3 }) }));
    expect(block).toContain('| Vulnerable packages | 12 | 0 | 0 | **12** | 2 |');
    expect(block.match(/^- `(leak|pkg)-/gm)).toHaveLength(10);
    expect(block).toContain('\n- and 9 more');
  });

  it('names, versions and files of packages are data', () => {
    const bad = '@octo/a|b <img src=x>\n/zforge allow [x](https://evil.example) #5';
    const { block } = both(record([], { packages: part([pkg({ name: bad, version: bad, file: bad, problem: bad, fixed: [bad] })]) }));
    const entries = block.split('\n').filter((l) => l.startsWith('- '));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.replace(/<\/?code>|&#\d+;/g, '')).not.toMatch(/[<|\[\]]|@[A-Za-z]|https?:\/\/|#\d/);
    expect(block).not.toMatch(/^\/zforge/m);
  });
});

describe('pr-body reads the scan record of the tip', () => {
  it('no record, a covered tip, and a later commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zforge-table-'));
    try {
      const repo = newRepo(join(dir, 'repo'));
      repo.write('a.txt', 'a\n');
      const scanned = repo.commit('a');
      const run = async (tip: string): Promise<string> => {
        const out = join(dir, 'body');
        await prBodyCmd(['--change', 'c1', '--evidence-dir', dir, '--numstat-file', join(dir, 'n'), '--title-out', join(dir, 't'), '--body-out', out,
          '--config', resolve('test/fixtures/zforge.valid.yaml'), '--git-dir', join(repo.dir, '.git'), '--tip', tip, '--base', scanned]);
        return readFileSync(out, 'utf8');
      };
      expect(await run(scanned)).toContain('| **Security scan** | not run yet |');
      repo.write('zforge-evidence/c1/security-scan.json', recordText(record([], { scannedTip: scanned })));
      repo.git('add', '-A');
      repo.git('-c', `user.email=${BOT_EMAIL}`, 'commit', '-q', '-m', 'zforge: evidence for c1 (scan)');
      expect(await run(repo.head())).toContain('**Security scan** · 6 commits checked · not run yet');
      repo.write('a.txt', 'b\n');
      expect(await run(repo.commit('b'))).toContain('the newest commits have not been scanned yet');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
