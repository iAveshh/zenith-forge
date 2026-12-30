/** Numbered files and the merge line: what zforge renames. Shared set-up: helpers/merge-line.ts. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bodies, branchOf, command, finish, git, main, ok, onMain, onMainNow, prOf, resolveRuns, tipOf, turn } from './helpers/merge-line.js';
import { pipeline, sh, usePipelineBundle, zforgeYaml, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const numbered = (afterDeploy?: 'renumber'): string => `${zforgeYaml()}numberedFiles:\n  - files: ['migrations/*.sql']\n${afterDeploy ? '    afterDeploy: renumber\n' : ''}`;
const labeled = (n: number): Record<string, string> => ({ EVENT_NAME: 'pull_request', PR_NUMBER: String(prOf(n)), PR_HEAD_REF: branchOf(n) });
const migrations = (p: Pipe, ref: string): string[] => git(p, `ls-tree --name-only ${ref} -- migrations/`).split('\n').filter(Boolean);
const prompt = (p: Pipe, stage: string): string => readFileSync(`${p.log}.prompt-${stage}`, 'utf8');
const renamings = (p: Pipe, n: number): number => git(p, `log --format=%s ${branchOf(n)}`).split('\n').filter((l) => l === `zforge: renumber for issue-${n}`).length;

/** One finished change with migrations/017_a.sql and src/page.js; then main takes 017, and with `page` also src/page.js. */
function taken(name: string, page: boolean): Pipe {
  const p = pipeline(name, { yaml: numbered('renumber') });
  finish(p, 1, 'migrations/017_a.sql', { content: '-- a', env: { AGENT_ALSO: 'src/page.js', AGENT_ALSO_CONTENT: '// after migrations/017_a.sql' } });
  onMainNow(p, 'migrations/017_main.sql', '-- main');
  if (page) onMainNow(p, 'src/page.js', '// main');
  return p;
}

describe('numbered files in the merge line (8): renaming', { timeout: 1_200_000 }, () => {
  it('two changes with 017 both land, as 017 and 018: one comment names both names, and verify and review hear them', () => {
    const p = pipeline('num8-two', { yaml: numbered(), aiReview: true });
    finish(p, 1, 'migrations/017_a.sql', { content: '-- a' });
    finish(p, 2, 'migrations/017_b.sql', { content: '-- b' });
    expect(migrations(p, branchOf(1))).toEqual(['migrations/017_a.sql']);
    expect(migrations(p, branchOf(2))).toEqual(['migrations/018_b.sql']);
    const said = bodies(p, 2, '<!-- zforge:renumbered ');
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('migrations/017_b.sql is now migrations/018_b.sql');
    for (const stage of ['verify', 'ai-review']) expect(prompt(p, stage), stage).toContain('`migrations/017_b.sql` is now `migrations/018_b.sql`');

    const first = command(p, 1, '/zforge merge');
    ok(first.run);
    expect(first.line, first.run.out.slice(-3000)).toContain('issue-1: merged');
    command(p, 2, '/zforge merge');
    const t = turn(p);
    ok(t.run);
    expect(t.line, t.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(migrations(p, 'main')).toEqual(['migrations/017_a.sql', 'migrations/018_b.sql']);
    expect(bodies(p, 2, '<!-- zforge:renumbered ')).toHaveLength(1);
    expect(renamings(p, 2)).toBe(1);
  });

  it('the very same file name twice with other content: the second is renamed before main is merged in, so nothing conflicts', () => {
    const p = pipeline('num8-same', { yaml: numbered() });
    finish(p, 2, 'migrations/017_a.sql', { content: '-- two', deploy: false });
    finish(p, 1, 'migrations/017_a.sql', { content: '-- one' });
    expect(command(p, 1, '/zforge merge').line).toContain('issue-1: merged');
    const updated = command(p, 2, '/zforge update');
    ok(updated.run);
    expect(bodies(p, 2, 'zforge:update-conflict'), updated.run.out.slice(-3000)).toEqual([]);
    expect(migrations(p, branchOf(2))).toEqual(['migrations/017_a.sql', 'migrations/018_a.sql']);
    expect(git(p, `show ${branchOf(2)}:migrations/017_a.sql`)).toBe('-- one');
    expect(git(p, `show ${branchOf(2)}:migrations/018_a.sql`)).toBe('-- two');
    const said = bodies(p, 2, '<!-- zforge:renumbered ');
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('migrations/017_a.sql is now migrations/018_a.sql');
    expect(said[0]).toContain('With it, zforge merged main');
    expect(prompt(p, 'verify')).toContain('`migrations/017_a.sql` is now `migrations/018_a.sql`');
    expect(updated.run.stage, updated.run.out.slice(-3000)).toBe('deploy');
    ok(p.job('deploy', labeled(2)));
    ok(command(p, 2, '/zforge merge').run);
    const landed = migrations(p, 'main');
    expect(landed, p.gh()['comments'].join('\n')).toEqual(['migrations/017_a.sql', 'migrations/018_a.sql']);
  });

  it('a renaming together with a text conflict: the builder solves it and both are on main', () => {
    const p = taken('num8-conflict', true);
    command(p, 1, '/zforge merge');
    const t = turn(p);
    ok(t.run);
    expect(resolveRuns(p), t.run.out.slice(-4000)).toBe(1);
    expect(t.line, t.run.out.slice(-4000)).toContain('issue-1: merged');
    expect(migrations(p, 'main')).toEqual(['migrations/017_main.sql', 'migrations/018_a.sql']);
    expect(git(p, 'show main:src/page.js')).toContain('// after migrations/018_a.sql');
    expect(git(p, 'show main:src/page.js')).toContain('// main');
    expect(bodies(p, 1, '<!-- zforge:renumbered ')).toHaveLength(1);
  });

  it('a solution that does not hold leaves the branch at the old tip, with its old names and verification', () => {
    const p = taken('num8-back', true);
    const tip = tipOf(p, 1);
    const before = main(p);
    command(p, 1, '/zforge merge');
    const t = turn(p, { AGENT_RESOLVE: 'markers' });
    ok(t.run);
    expect(resolveRuns(p), t.run.out.slice(-4000)).toBe(1);
    // Only the record of the spend comes on top: no renaming, no merge, and the old verification still holds.
    expect(git(p, `diff --name-only ${tip} ${tipOf(p, 1)}`), t.run.out.slice(-4000)).toBe('zforge-evidence/issue-1/cost.json');
    expect(git(p, `log --format=%B ${tip}..${tipOf(p, 1)}`)).not.toMatch(/renumber|merge with conflicts/);
    const verification = (at: string): string => /^Zforge-Verified-Code: (\S+)$/m.exec(git(p, `log --topo-order -1 --format=%B --grep="^Zforge-Verified-Code: " ${at}`))![1]!;
    expect(verification(tipOf(p, 1))).toBe(verification(tip));
    expect(migrations(p, branchOf(1))).toEqual(['migrations/017_a.sql']);
    expect(bodies(p, 1, 'zforge:resolve-help')).toHaveLength(1);
    expect(bodies(p, 1, '<!-- zforge:renumbered ')).toEqual([]);
    expect(main(p)).toBe(before);
    expect(t.line).toContain('issue-1: gave up its turn');
  });

  it('verify fails after a renaming: renaming and merge stay, and the next run renames nothing again', () => {
    const p = taken('num8-fail', false);
    command(p, 1, '/zforge merge');
    const t = turn(p, { AGENT_BREAK_TESTS: '1' });
    expect(migrations(p, branchOf(1)), t.run.out.slice(-4000)).toEqual(['migrations/017_main.sql', 'migrations/018_a.sql']);
    expect(renamings(p, 1)).toBe(1);
    expect(t.line).toContain('issue-1: gave up its turn');
    expect(onMain(p, 'migrations/018_a.sql')).toBe(false);
    sh(p.dir, `rm -rf mend && git clone -q -b ${branchOf(1)} "${p.origin}" mend && cd mend && git config user.email h@h && git config user.name human && git rm -q FAIL_TESTS && git commit -qm mend && PUSHER=alice git push -q origin HEAD`);
    const again = p.job('run', labeled(1));
    ok(again);
    expect(again.stage, again.out.slice(-4000)).toBe('');
    expect(renamings(p, 1)).toBe(1);
    expect(migrations(p, branchOf(1))).toEqual(['migrations/017_main.sql', 'migrations/018_a.sql']);
    expect(bodies(p, 1, '<!-- zforge:renumbered ')).toHaveLength(1);
  });
});
