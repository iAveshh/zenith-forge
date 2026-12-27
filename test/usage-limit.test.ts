import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { limitComment, limitLine } from '../src/harness/usage-limit.js';

const base = { limit: { name: '5-hour', resets: '3:20am (UTC)' }, licence: true, stage: 'build', pr: 5, runId: '123', runUrl: 'https://github.com/o/r/actions/runs/123' };

describe('limitComment', () => {
  it('says what stopped, when it resets and what to do', () => {
    expect(limitComment(base)).toBe([
      '<!-- zforge:usage-limit 123 -->',
      '**zforge stopped: the Claude licence reached its 5-hour limit.**',
      '',
      '> [!WARNING]',
      '> **What to do:** The limit resets at 3:20am (UTC). After that, comment `/zforge` and zforge goes on from where it paused. A run started earlier stops again.',
      '',
      "The limit is what stopped it, not this change. It paused at zforge's step `build`.",
      '',
      'This stop is not counted: it uses up no fix round and no redraft. [Open the run](https://github.com/o/r/actions/runs/123)',
    ].join('\n'));
  });
  it('uses "on" before a date, and names another sign-in the Claude account', () => {
    const c = limitComment({ ...base, licence: false, limit: { name: 'weekly', resets: 'Dec 27, 6:11am (UTC)' } });
    expect(c).toContain('the Claude account reached its weekly limit.');
    expect(c).toContain('The limit resets on Dec 27, 6:11am (UTC).');
  });
  it('says so when there is no name and no reset time', () => {
    const c = limitComment({ ...base, limit: { name: null, resets: null } });
    expect(c).toContain('reached its usage limit.');
    expect(c).toContain('Claude Code gave no reset time. When the limit has reset, comment `/zforge`');
  });
  it('before the pull request exists it asks to add the label again', () => {
    const c = limitComment({ ...base, stage: 'draft-spec', pr: null });
    expect(c).toContain('After that, remove the label `zforge` from this ticket and add it again. A run started earlier stops again.');
    expect(c).not.toContain('comment `/zforge`');
  });
  it('does not say the stop is free when zforge could not take the claim back', () => {
    const c = limitComment({ ...base, counted: true });
    expect(c).not.toContain('not counted');
    expect(c).toContain('[Open the run](');
  });
  it('limitLine is one line for the log and the terminal', () => {
    expect(limitLine(base)).toBe('the Claude licence reached its 5-hour limit, which resets at 3:20am (UTC). The limit is what stopped it, not this change');
    expect(limitLine({ limit: { name: null, resets: null }, licence: false })).toBe('the Claude account reached its usage limit. The limit is what stopped it, not this change');
  });
});

describe('zforge usage-limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-limit-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(resolve('test/fixtures/zforge.valid.yaml'), join(dir, 'zforge.yaml'));
  const licenceYaml = readFileSync(join(dir, 'zforge.yaml'), 'utf8').replace('harness: claude-code', 'agents:\n  - harness: claude-code\n    auth: claude-licence');
  writeFileSync(join(dir, 'licence.yaml'), licenceYaml);
  copyFileSync(resolve('test/fixtures/claude-run-usage-limit.json'), join(dir, 'limit.json'));
  copyFileSync(resolve('test/fixtures/claude-run-real-error.json'), join(dir, 'other.json'));
  const cli = async (from: string, config = 'licence.yaml', extra: string[] = []): Promise<{ rc: number; out: string; err: string }> => {
    let out = '';
    let err = '';
    const so = vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out += String(s); return true; });
    const se = vi.spyOn(process.stderr, 'write').mockImplementation((s) => { err += String(s); return true; });
    try {
      const rc = await main(['usage-limit', '--from', join(dir, from), '--stage', 'build', '--pr', '5', '--run-id', '9', '--run-url', 'https://x/o/r/actions/runs/9', '--config', join(dir, config), ...extra]);
      return { rc, out, err };
    } finally {
      so.mockRestore();
      se.mockRestore();
    }
  };

  it('prints the comment and an error line for a run that stopped at the limit', async () => {
    const r = await cli('limit.json');
    expect(r.rc, r.err).toBe(0);
    expect(r.out).toContain('<!-- zforge:usage-limit 9 -->\n**zforge stopped: the Claude licence reached its 5-hour limit.**');
    expect(r.err).toBe('::error::the Claude licence reached its 5-hour limit, which resets at 3:20am (UTC). The limit is what stopped it, not this change\n');
  });
  it('names the account with another sign-in, and drops the free-stop sentence with --counted', async () => {
    const r = await cli('limit.json', 'zforge.yaml', ['--counted']);
    expect(r.out).toContain('the Claude account reached');
    expect(r.out).not.toContain('not counted');
  });
  it('prints nothing and exits 0 for another failure', async () => {
    expect(await cli('other.json')).toEqual({ rc: 0, out: '', err: '' });
  });
});
