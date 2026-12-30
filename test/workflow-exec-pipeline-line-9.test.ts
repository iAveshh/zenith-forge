/** Numbered files and the merge line: the order of landing, and two deploys of one number. Shared set-up: helpers/merge-line.ts. */
import { describe, expect, it } from 'vitest';
import { bodies, branchOf, command, dispatched, finish, git, ok, onMain, onMainNow, prOf, tick, turn, write } from './helpers/merge-line.js';
import { pipeline, sh, usePipelineBundle, zforgeYaml, type Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const numbered = (afterDeploy?: 'renumber'): string => `${zforgeYaml()}numberedFiles:\n  - files: ['migrations/*.sql']\n${afterDeploy ? '    afterDeploy: renumber\n' : ''}`;
const labeled = (n: number): Record<string, string> => ({ EVENT_NAME: 'pull_request', PR_NUMBER: String(prOf(n)), PR_HEAD_REF: branchOf(n) });
const migrations = (p: Pipe, ref: string): string[] => git(p, `ls-tree --name-only ${ref} -- migrations/`).split('\n').filter(Boolean);
const count = (p: Pipe, n: number, subject: string): number => git(p, `log --format=%s ${branchOf(n)}`).split('\n').filter((l) => l === subject).length;
/** A person's clone of change `n`'s branch, `edit` run in it, pushed. */
const person = (p: Pipe, n: number, edit: string): void =>
  void sh(p.dir, `rm -rf person && git clone -q -b ${branchOf(n)} "${p.origin}" person && cd person && git config user.email h@h && git config user.name human && ${edit} && PUSHER=alice git push -q origin HEAD`);

describe('numbered files in the merge line (9): order and deploy', { timeout: 1_200_000 }, () => {
  it('018 asked before 017 while another change has the turn: 017 gets the next turn and lands first', () => {
    const p = pipeline('num9-order', { yaml: numbered() });
    finish(p, 1, 'one.js');
    finish(p, 2, 'migrations/018_b.sql', { content: '-- b' });
    finish(p, 3, 'migrations/017_c.sql', { content: '-- c' });
    onMainNow(p, 'other.txt', 'x');
    command(p, 1, '/zforge merge');
    command(p, 2, '/zforge merge');
    command(p, 3, '/zforge merge');
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-1']);
    const first = turn(p);
    ok(first.run);
    expect(first.line, first.run.out.slice(-3000)).toContain('issue-1: merged');
    expect(dispatched(p).at(-1)!.change, first.line).toBe('issue-3');
    const second = turn(p);
    expect(second.line, second.run.out.slice(-3000)).toContain('issue-3: merged');
    expect(onMain(p, 'migrations/018_b.sql')).toBe(false);
    const third = turn(p);
    expect(third.line, third.run.out.slice(-3000)).toContain('issue-2: merged');
    expect(migrations(p, 'main')).toEqual(['migrations/017_c.sql', 'migrations/018_b.sql']);
    expect([1, 2, 3].flatMap((n) => bodies(p, n, '<!-- zforge:renumbered '))).toEqual([]);
  });

  it('two changes wait to deploy 017: the first begins, the second is stopped before its deploy, and /zforge update gives it 018', () => {
    const p = pipeline('num9-deploy', { yaml: numbered() });
    finish(p, 1, 'migrations/017_a.sql', { content: '-- a', deploy: false });
    const one = p.runOut;
    finish(p, 2, 'migrations/017_b.sql', { content: '-- b', deploy: false });
    const two = p.runOut;
    expect(migrations(p, branchOf(2))).toEqual(['migrations/017_b.sql']);
    p.runOut = one;
    ok(p.job('deploy', labeled(1)));
    expect(count(p, 1, 'zforge: deploy for issue-1')).toBe(1);

    p.runOut = two;
    const stopped = p.job('deploy', labeled(2));
    expect(stopped.rc, stopped.out.slice(-3000)).not.toBe(0);
    expect(bodies(p, 2, '<!-- zforge:numbers-update '), stopped.out.slice(-3000)).toHaveLength(1);
    expect(count(p, 2, 'zforge: deploy for issue-2')).toBe(0);
    expect(git(p, `ls-tree --name-only ${branchOf(2)} -- zforge-evidence/issue-2/deploy.json`)).toBe('');

    const updated = command(p, 2, '/zforge update');
    ok(updated.run);
    expect(migrations(p, branchOf(2)), updated.run.out.slice(-3000)).toEqual(['migrations/018_b.sql']);
    expect(updated.run.stage, updated.run.out.slice(-3000)).toBe('deploy');
    ok(p.job('deploy', labeled(2)));
    expect(count(p, 2, 'zforge: deploy for issue-2')).toBe(1);
    expect(count(p, 2, 'zforge: renumber for issue-2')).toBe(1);
  });

  it('a person merges main in by hand, so that the branch holds 017 twice: the next run renames its own', () => {
    const p = pipeline('num9-hand', { yaml: numbered() });
    finish(p, 1, 'migrations/017_b.sql', { content: '-- b', deploy: false });
    onMainNow(p, 'migrations/017_main.sql', '-- main');
    person(p, 1, 'git merge -q -m "merge main" origin/main');
    expect(migrations(p, branchOf(1))).toEqual(['migrations/017_b.sql', 'migrations/017_main.sql']);
    const run = p.job('run', labeled(1));
    ok(run);
    expect(migrations(p, branchOf(1)), run.out.slice(-3000)).toEqual(['migrations/017_main.sql', 'migrations/018_b.sql']);
    expect(count(p, 1, 'zforge: renumber for issue-1')).toBe(1);
    expect(bodies(p, 1, '<!-- zforge:renumbered ')).toHaveLength(1);
    expect(run.stage, run.out.slice(-3000)).toBe('deploy');
    ok(p.job('deploy', labeled(1)));
  });

  it("another change's deploy begins during a turn: a second turn; that change is closed during it: held, and a new /zforge merge lands", () => {
    const p = pipeline('num9-during', { yaml: numbered('renumber') });
    finish(p, 2, 'migrations/017_b.sql', { content: '-- b', deploy: false });
    finish(p, 1, 'migrations/017_a.sql', { content: '-- a' });
    onMainNow(p, 'other.txt', 'x');
    command(p, 1, '/zforge merge');
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-1']);

    /** The turn's run; `between` happens before its job `line`. */
    const turnAround = (between: () => void): { out: string; line: string } => {
      const d = dispatched(p).at(-1)!;
      const event = { EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: d.change, INPUT_TURN: d.turn };
      const run = ok(p.job('run', event, { AGENT_FILE: 'src/unused.js' }));
      tick();
      between();
      return { out: run.out.slice(-3000), line: ok(p.job('line', { ...event, INPUT_VERIFIED: '' })).out };
    };
    // The record an older run, or a deploy that began at the same moment, leaves on the other change's branch.
    const first = turnAround(() => person(p, 2, 'git commit -q --allow-empty -m "$(printf \'zforge: deploy for issue-2\\n\\nZforge-Deploy-Began: %s\' "$(git rev-parse HEAD)")"'));
    expect(first.line, first.out).toContain('a number of its files is not free');
    expect(first.line).toContain('issue-1: it is its turn');
    expect(dispatched(p)).toHaveLength(2);
    expect(onMain(p, 'migrations/017_a.sql')).toBe(false);

    const second = turnAround(() => write(p, 2, (s) => { s.closed = true; }));
    expect(migrations(p, branchOf(1)), second.out).toEqual(['migrations/018_a.sql']);
    expect(second.line, second.out).toContain('issue-1: not merged, held');
    expect(bodies(p, 1, 'numbered files got new names'), second.out).toHaveLength(1);
    expect(onMain(p, 'migrations/018_a.sql')).toBe(false);

    const again = command(p, 1, '/zforge merge');
    ok(again.run);
    expect(again.line, again.run.out.slice(-3000)).toContain('issue-1: merged');
    expect(migrations(p, 'main')).toEqual(['migrations/018_a.sql']);
  });
});
