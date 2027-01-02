// The lint and type checks inside the rendered workflow: checks-fix, await-checks, /zforge allow and the deploy job.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentRuns, checked, comment, comments, deployed, lintRuns, ok, record, stages, waitComments, BAD, GOOD, REPAIR, TRY_AGAIN } from './helpers/checks.js';
import { LABELED, toVerified, usePipelineBundle } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

describe('the lint and type checks in the workflow', { timeout: 900_000 }, () => {
  it('a clean change goes straight on and costs one run of each command', () => {
    const p = checked('checks-clean', { types: true });
    const built = ok(toVerified(p, GOOD));
    expect(stages(built.out), built.out).toEqual(['build', 'verify', 'deploy']);
    expect([lintRuns(p), lintRuns(p, 'types')]).toEqual([1, 1]);
    expect(record(p)).toMatchObject({ fixRounds: 0, parts: { lint: { state: 'passed' }, types: { state: 'passed' } } });
    expect(waitComments(p)).toEqual([]);
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);
    expect([lintRuns(p), lintRuns(p, 'types')]).toEqual([1, 1]);
  });

  it('a new problem is repaired in one round and the note reaches the agent', () => {
    const p = checked('checks-repair');
    const built = ok(toVerified(p, { ...BAD, AGENT_DO_AT: 'ai-fix', AGENT_DO: `cp zforge-work/checks.md "$LOG.checksmd"; ${REPAIR}` }));
    expect(stages(built.out), built.out).toEqual(['build', 'checks-fix', 'verify', 'deploy']);
    const note = readFileSync(`${p.log}.checksmd`, 'utf8');
    expect(note).toContain('UNTRUSTED LINT AND TYPE CHECK FINDINGS');
    expect(note).toContain('"src/feature.js", line 1, error, "bad one"');
    expect(record(p)).toMatchObject({ fixRounds: 1, parts: { lint: { state: 'passed', repaired: 1 } } });
    // The change, and the repaired change; the default branch passes the command too.
    expect(lintRuns(p)).toBe(3);
    expect(waitComments(p)).toEqual([]);
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);
  });

  it('after two rounds a person decides; an allow goes on to verify, and one more problem stops again', () => {
    const p = checked('checks-person');
    const built = ok(toVerified(p, { ...BAD, AGENT_DO_AT: 'ai-fix', AGENT_DO: TRY_AGAIN }));
    expect(stages(built.out), built.out).toEqual(['build', 'checks-fix', 'checks-fix', 'await-checks']);
    // The build, and two rounds of the builder.
    expect(agentRuns(p, 'ai-fix')).toBe(2);
    expect(record(p)).toMatchObject({ fixRounds: 2, parts: { lint: { new: [{ message: 'bad one' }] } } });
    expect(waitComments(p)).toHaveLength(1);
    expect(waitComments(p)[0]).toContain('the lint check finds new problems');
    const id = record(p).parts.lint!.id!;
    expect(waitComments(p)[0]).toContain(`/zforge allow ${id} <reason>`);

    const allowed = ok(comment(p, `/zforge allow ${id} old code`));
    expect(stages(allowed.out), allowed.out).toEqual(['verify', 'deploy']);
    expect(record(p).parts.lint).toMatchObject({ allowed: { by: 'alice', reason: 'old code', id } });
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);

    // The allow stands for that list only.
    p.human(`printf '%s\\n' 'BAD one' 'BAD two' > src/feature.js`);
    const more = ok(p.job('run', LABELED));
    expect(stages(more.out), more.out).toEqual(['await-checks']);
    expect(waitComments(p)).toHaveLength(2);
    expect(waitComments(p)[1]).toContain('bad two');
    expect(waitComments(p)[1]).not.toContain('bad one');
  });

  it("a push between the comment and the allow: the old list's id does not count", () => {
    const p = checked('checks-push');
    ok(toVerified(p, BAD));
    const old = record(p).parts.lint!.id!;
    p.human(`printf '%s\\n' 'BAD three' >> src/feature.js`);
    const j = ok(comment(p, `/zforge allow ${old} old code`));
    expect(stages(j.out), j.out).toEqual(['await-checks']);
    expect(record(p).parts.lint!.allowed).toBeUndefined();
    expect(record(p).parts.lint!.id).not.toBe(old);
    expect(comments(p).filter((c) => c.includes('the list has changed since'))).toHaveLength(1);
  });

  it('with no command set nothing is run, recorded or said', () => {
    const p = checked('checks-none', { none: true });
    const built = ok(toVerified(p, BAD));
    expect(stages(built.out), built.out).toEqual(['build', 'verify', 'deploy']);
    expect(lintRuns(p)).toBe(0);
    expect(existsSync(join(p.dir, 'checks.json'))).toBe(false);
    expect(() => p.remoteFile('zforge-evidence/issue-1/checks.json')).toThrow();
    expect(waitComments(p)).toEqual([]);
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);
  });
});
