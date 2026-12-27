import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandPeople } from '../src/cli/command.js';
import { namedByPlan } from '../src/github/plan-moved.js';
import type { CommandRunner } from '../src/github/client.js';

const PLAN_AT = 'c'.repeat(40);

describe('files a plan names (W70)', () => {
  const plan = 'Change `src/a.ts`, then ./src/b.ts:12 and app/[id]/page.tsx. See docs/README.md\n- src/c.tsx';

  it('takes a changed file only when the plan names its whole path', () => {
    expect(namedByPlan(plan, ['src/a.ts', 'src/b.ts', 'app/[id]/page.tsx', 'docs/README.md', 'src/c.tsx'])).toEqual(['app/[id]/page.tsx', 'docs/README.md', 'src/a.ts', 'src/b.ts', 'src/c.tsx']);
    // A part of a longer path or name is another file.
    expect(namedByPlan(plan, ['README.md', 'src/c.ts', 'a.ts', 'src/a', 'other/src/a.ts'])).toEqual([]);
  });

  it('leaves out evidence files and names that are not plain paths', () => {
    expect(namedByPlan('zforge-evidence/issue-1/spec.md and `a b.ts` x"y.ts', ['zforge-evidence/issue-1/spec.md', 'a b.ts', 'x"y.ts'])).toEqual([]);
  });
});

describe('zforge command people says which files of the plan changed (W70)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const fake = (o: { files?: string[]; comments?: string[]; by?: string; byId?: number; fail?: RegExp } = {}): { run: CommandRunner; posted: string[]; paths: string[] } => {
    const posted: string[] = [];
    const paths: string[] = [];
    const ok = (x: unknown) => ({ stdout: JSON.stringify(x), exitCode: 0 });
    const run: CommandRunner = async (_, args) => {
      const path = args[1]!;
      paths.push(path);
      if (o.fail?.test(path)) return { stdout: '', exitCode: 1 };
      if (args[0] === 'pr') { posted.push(args[args.indexOf('--body') + 1]!); return ok(null); }
      if (path === 'repos/o/r/commits?sha=zforge%2Fissue-1&path=zforge-evidence%2Fissue-1%2Fplan.md&per_page=1') return ok([{ sha: PLAN_AT }]);
      if (path === `repos/o/r/compare/${PLAN_AT}...main`) return ok({ files: (o.files ?? ['src/a.ts', 'src/unnamed.ts']).map((filename) => ({ filename })) });
      if (path === `repos/o/r/contents/zforge-evidence/issue-1/plan.md?ref=${PLAN_AT}`) return ok({ content: Buffer.from('Edit `src/a.ts` and src/old.ts.').toString('base64') });
      if (path === 'repos/o/r/issues/4/comments') return ok([(o.comments ?? []).map((body) => ({ body, user: { login: o.by ?? 'github-actions[bot]', id: o.byId ?? 1 }, created_at: '2026-12-26T00:00:00Z' }))]);
      return ok([[]]);
    };
    return { run, posted, paths };
  };
  const people = async (g: { run: CommandRunner }, stage: string): Promise<string> => {
    vi.stubEnv('ZFORGE_CHANGE_ID', 'issue-1');
    vi.stubEnv('DEFAULT_BRANCH', 'main');
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await commandPeople(['--repo', 'o/r', '--pr', '4', '--stage', stage, '--facts', JSON.stringify(Object.fromEntries(['specDrafted', 'specApproved', 'planDrafted', 'planApproved', 'built', 'verified', 'deployApproved', 'deployed'].map((k) => [k, false]))), '--out', '/nonexistent/people.md'], g.run);
    vi.restoreAllMocks();
    return out.join('');
  };

  it('prints the sentence for build and verify, and nothing else', async () => {
    for (const stage of ['build', 'verify']) {
      const out = await people(fake(), stage);
      expect(out, stage).toContain('main changed files that the plan names');
      expect(out, stage).toContain(': src/a.ts.');
      expect(out, stage).toContain('keep what the other changes brought');
      expect(out, stage).not.toContain('unnamed');
      expect(out.startsWith(' Since the plan was drafted'), out).toBe(true);
      expect(out.endsWith('differently.\n'), out).toBe(true);
    }
  });

  it('tells people once per plan version', async () => {
    const g = fake();
    await people(g, 'build');
    expect(g.posted).toHaveLength(1);
    expect(g.posted[0]!.split('\n')[0]).toBe(`<!-- zforge:plan-moved ${PLAN_AT} -->`);
    expect(g.posted[0]).not.toContain('Your turn');
    expect(g.posted[0]).toContain('src/a.ts');
    const again = fake({ comments: [g.posted[0]!] });
    expect(await people(again, 'verify')).toContain('src/a.ts');
    expect(again.posted).toEqual([]);
    // Only zforge's own comment counts: anyone can write the marker.
    const forged = fake({ comments: [g.posted[0]!], by: 'someone' });
    await people(forged, 'build');
    expect(forged.posted).toHaveLength(1);
  });

  it('counts its own comment posted as the App, and no one else under another id', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'w70-'));
    writeFileSync(join(temp, 'zforge.yaml'), readFileSync('test/fixtures/zforge.valid.yaml', 'utf8') + '\nnetwork:\n  mode: report\n  deps: [registry.npmjs.org]\ngithub:\n  app:\n    enabled: true\n    slug: zforge-acme\n    clientId: Iv23liAbCdEf\n    botId: 4242\n');
    vi.stubEnv('RUNNER_TEMP', temp);
    const marker = `<!-- zforge:plan-moved ${PLAN_AT} -->`;
    const own = fake({ comments: [marker], by: 'zforge-acme[bot]', byId: 4242 });
    await people(own, 'verify');
    expect(own.posted).toEqual([]);
    const other = fake({ comments: [marker], by: 'other-app[bot]', byId: 4243 });
    await people(other, 'verify');
    expect(other.posted).toHaveLength(1);
  });

  it('names at most 20 files', async () => {
    const files = Array.from({ length: 25 }, (_, i) => `f/${i + 10}.ts`);
    const g = fake({ files });
    const run: CommandRunner = async (c, args) => (args[1]!.includes('/contents/') ? { stdout: JSON.stringify({ content: Buffer.from(files.join(' ')).toString('base64') }), exitCode: 0 } : g.run(c, args));
    const out = await people({ run }, 'build');
    expect(out).toContain('f/29.ts and 5 more.');
    expect(out).not.toContain('f/30.ts');
  });

  it('says nothing when no named file changed, at another stage, or when GitHub cannot be read', async () => {
    expect(await people(fake({ files: ['src/unnamed.ts'] }), 'build')).toBe('');
    const g = fake();
    expect(await people(g, 'ai-fix')).toBe('');
    expect(g.paths.some((p) => p.includes('/compare/'))).toBe(false);
    for (const fail of [/commits\?/, /compare/, /contents/]) expect(await people(fake({ fail }), 'build'), String(fail)).toBe('');
  });
});
