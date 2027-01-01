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
const set = (secrets: 'stop' | 'warn' | 'off') => ({ ...config, securityScan: { secrets, packages: 'stop' as const } });
const section = (r: ScanRecord | null, mode: 'stop' | 'warn' | 'off' = 'stop', why?: string) => scanSection(r, set(mode), { secrets: [], ...(why === undefined ? {} : { why }) });
/** The text as a reader sees it. */
const shown = (s: string): string => s.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/<\/?code>/g, '`').replace(/\u200b/g, '');
const HEAD = '| | Found | Repaired by the agent | Allowed by a person | Open | Warnings |\n|---|---|---|---|---|---|\n';

describe('the security scan on the pull request', () => {
  it('clean: numbers, no list', () => {
    expect(section(record([]))).toEqual({
      row: ['Security scan', 'nothing open'],
      block: `**Security scan** · 6 commits checked · nothing open\n\n${HEAD}| Leaked keys | 0 | 0 | 0 | **0** | 0 |`,
    });
    expect(section(record([], { commits: 1 })).block).toContain('1 commit checked');
  });

  it('the example of the design: one allowed, one warning', () => {
    const { block, row } = section(record([allowed(), key({ id: 'leak-000001', title: 'possible password', confidence: 'low', file: 'src/seed.ts', line: 12, inTip: true })]));
    expect(row[1]).toBe('nothing open');
    expect(block).toContain(`${HEAD}| Leaked keys | 1 | 0 | 1 | **0** | 1 |`);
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
    const text = body({ text: recordText(record([])), covered: true });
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
      expect(await run(repo.head())).toContain('**Security scan** · 6 commits checked · nothing open');
      repo.write('a.txt', 'b\n');
      expect(await run(repo.commit('b'))).toContain('the newest commits have not been scanned yet');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
