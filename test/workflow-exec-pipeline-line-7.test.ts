import { describe, expect, it } from 'vitest';
import { bodies, command, finish, git, main, ok, onMain, prOf, branchOf, tipOfBranch, write } from './helpers/merge-line.js';
import { pipeline, usePipelineBundle } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('the merge line in the workflow (7): a merge by hand', { timeout: 900_000 }, () => {
  it('is told which commits of main the change was not tested with, once, also with the branch deleted', () => {
    const p = pipeline('line-by-hand');
    finish(p, 1, 'one.js');
    finish(p, 2, 'two.js');
    ok(command(p, 1, '/zforge merge').run);
    expect(onMain(p, 'src/one.js')).toBe(true);

    // A person merges change 2 by hand, and GitHub deletes the branch.
    const before = main(p);
    const head = tipOfBranch(p, 2);
    const identity = '-c user.name=human -c user.email=h@h';
    const tree = git(p, `merge-tree --write-tree ${before} ${head}`).split('\n')[0]!;
    const merge = git(p, `${identity} commit-tree ${tree} -p ${before} -p ${head} -m "Merge pull request"`);
    git(p, `update-ref refs/heads/main ${merge}`);
    write(p, 2, (s) => { s.merged = true; });
    git(p, `update-ref refs/pull/${prOf(2)}/head ${head}`);
    git(p, `update-ref -d refs/heads/${branchOf(2)}`);

    // The closed pull request runs the job `line` alone: no run job reports.
    p.runOut = {};
    const closed = { CLOSED_PR: String(prOf(2)), CLOSED_REF: branchOf(2), CLOSED_BASE: 'main', CLOSED_HEAD: head, CLOSED_MERGE: merge, CLOSED_MERGED: 'true' };
    const job = ok(p.job('line', closed));
    expect(job.out).toContain('said on the pull request');
    const said = bodies(p, 2, `<!-- zforge:line-by-hand ${merge} -->`);
    expect(said, job.out).toHaveLength(1);
    expect(said[0]).toContain(`It was not tested with these commits of main: ${before.slice(0, 12)}.`);

    ok(p.job('line', closed));
    expect(bodies(p, 2, '<!-- zforge:line-by-hand ')).toHaveLength(1);
  });
});
