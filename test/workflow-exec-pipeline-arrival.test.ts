// The time an approval has to be later than is when the text reached GitHub, not the commit date, which a pusher writes.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { usePipelineBundle, ISSUE, LABELED, EV, labelLocal, localPush, pipeline, sh } from './helpers/workflow-exec-pipeline.js';
import type { Obj, Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

/** A person's clone of the change's branch; `commit` runs there, `push` sends what it has. */
const person = (p: Pipe): { commit: (edit: string, date?: string) => void; run: (cmd: string) => void; push: () => void } => {
  p.n += 1;
  const h = join(p.dir, `pusher${p.n}`);
  sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" "${h}"`);
  sh(h, 'git config user.email m@m && git config user.name member');
  const run = (cmd: string): void => void sh(h, cmd);
  return {
    run,
    commit: (edit, date) => run(`${edit} && git add -A . && ${date ? `GIT_AUTHOR_DATE='${date}' GIT_COMMITTER_DATE='${date}' ` : ''}git commit -qm edit`),
    push: () => run('PUSHER=alice git push -q origin HEAD'),
  };
};
const wait = (): void => void sh('.', 'sleep 2');
const comments = (p: Pipe): string => (p.gh()['comments'] as string[]).join('\n---\n');
const unlabeled = (p: Pipe): Obj[] => (p.gh()['events'] as Obj[]).filter((e) => e['event'] === 'unlabeled');
const STALE = /remove the label `zforge:spec-approved` and add it again\. It is on already but does not count/;

/** CI mode: the agent has drafted the spec and zforge waits for its approval. */
const drafted = (name: string): Pipe => {
  const p = pipeline(name);
  const j = p.job('run', ISSUE);
  expect(j.stage === 'await-spec-approval' || j.out.includes('stage await-spec-approval'), j.out).toBe(true);
  return p;
};

describe('when the text reached GitHub', { timeout: 600_000 }, () => {
  it('a) CI: an earlier text put back under an old date does not take the approval of the later one', () => {
    const p = drafted('ar-back');
    const h = person(p);
    h.run(`cp ${EV}/spec.md /tmp/ar-a-$$`);
    const a = p.remoteFile(`${EV}/spec.md`);
    h.commit(`echo second >> ${EV}/spec.md`);
    h.push();
    wait();
    p.approve('spec');
    wait();
    h.commit(`git show HEAD~1:${EV}/spec.md > ${EV}/spec.md`, '2001-01-01T00:00:00Z');
    h.push();
    expect(p.remoteFile(`${EV}/spec.md`)).toBe(a);
    const j = p.job('run', LABELED);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(j.out).not.toContain('stage draft-plan');
    expect(comments(p)).toMatch(STALE);
  });

  it('b) CI: a text committed before the label and pushed after it is not approved', () => {
    const p = drafted('ar-late');
    const h = person(p);
    h.commit(`echo second >> ${EV}/spec.md`);
    wait();
    p.approve('spec');
    wait();
    h.push();
    const j = p.job('run', LABELED);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(j.out).not.toContain('stage draft-plan');
    expect(comments(p)).toMatch(STALE);
  });

  it('a) local: the text CI stamped, put back after an approval of another one, is not approved', () => {
    const p = pipeline('ar-local');
    labelLocal(p);
    expect(localPush(p, 'draft-spec').rc).toBe(0);
    const h = person(p);
    h.commit(`echo second >> ${EV}/spec.md`);
    h.push();
    wait();
    p.approve('spec');
    wait();
    h.commit(`git show HEAD~1:${EV}/spec.md > ${EV}/spec.md`, '2001-01-01T00:00:00Z');
    h.push();
    const j = p.job('run', LABELED);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(j.out).not.toContain('stage draft-plan');
  });

  it('an approval given after the text arrived stays through code pushes, a merge of the default branch and more runs', () => {
    const p = drafted('ar-keep');
    wait();
    p.approve('spec');
    wait();
    const h = person(p);
    for (const n of [1, 2, 3]) {
      h.commit(`echo ${n} > code${n}.txt`);
      h.push();
    }
    h.run('git switch -q -c other origin/main && echo main > main.txt && git add main.txt && git commit -qm main && git push -q origin HEAD:main && git switch -q zforge/issue-1 && git merge -q --no-edit other');
    h.push();
    const j = p.job('run', LABELED);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-plan-approval');
    expect(j.out).not.toContain('stage await-spec-approval');
    p.approve('plan');
    const k = p.job('run', LABELED);
    expect(k.rc, k.out).toBe(0);
    expect(k.out).toContain('stage build');
    expect(k.out).not.toContain('stage await-plan-approval');
  });

  it('the log cannot be read: nothing is approved, no label goes, and a person hears why', () => {
    const p = drafted('ar-nolog');
    wait();
    p.approve('spec');
    const j = p.job('run', LABELED, { GH_FAIL_ACTIVITY: '1' });
    expect(j.rc, j.out).not.toBe(0);
    expect(j.out).not.toContain('stage draft-plan');
    expect(comments(p)).toContain('**zforge stopped: GitHub did not say when the text of zforge/issue-1 reached it.**');
    expect(unlabeled(p)).toEqual([]);
    const k = p.job('run', LABELED);
    expect(k.rc, k.out).toBe(0);
    expect(k.out).toContain('stage await-plan-approval');
  });

  it('a push of code between the fetch and the reading of the log stops nothing', () => {
    const p = drafted('ar-mid');
    wait();
    p.approve('spec');
    wait();
    const at = 'if ! at="$(tcli doc-times';
    const push = `if [ ! -e "$LOG.mid" ]; then touch "$LOG.mid"; git clone -q -b zforge/issue-1 "$ORIGIN_PATH" "$LOG.d" && (cd "$LOG.d" && git config user.email m@m && git config user.name member && echo 1 > code.txt && git add code.txt && git commit -qm code && git push -q origin HEAD) > /dev/null 2>&1; fi; `;
    const j = p.job('run', LABELED, {}, (r) => {
      expect(r).toContain(at);
      return r.replace(at, () => push + at);
    });
    expect(p.remoteFile('code.txt')).toBe('1');
    expect(comments(p)).not.toContain('GitHub did not say when the text');
    expect(j.out).toContain('stage draft-plan');
  });

  /** CI mode with spec and plan approved; the next job builds. */
  const approved = (name: string): Pipe => {
    const p = drafted(name);
    wait();
    p.approve('spec');
    wait();
    expect(p.job('run', LABELED).out).toContain('stage await-plan-approval');
    wait();
    p.approve('plan');
    wait();
    return p;
  };
  /** A build run whose agent pushes `edit` and a protected file, so the workflow puts the branch back. */
  const rewound = (p: Pipe, edit: string): void => {
    const j = p.job('run', LABELED, {
      AGENT_STOP_AT: 'build', AGENT_STOP_STEPS: '1',
      AGENT_STOP_DO: `${edit}; chmod u+w .claude; echo x > .claude/added && git add -f -A .claude/added zforge-evidence && git commit -qm agent && git push -q origin HEAD`,
    });
    expect(j.rc, j.out).not.toBe(0);
    expect(j.out).toContain('rewinding');
    // The dropped commit is no more on the branch.
    expect(sh(p.dir, `git --git-dir="${p.origin}" log --format=%s ${p.tip()}`)).not.toContain('\nagent\n');
    wait();
  };

  it('a rewind that leaves the documents as they were keeps both approvals', () => {
    const p = approved('ar-rewind');
    rewound(p, 'true');
    const j = p.job('run', LABELED);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage build');
    expect(j.out).not.toMatch(/stage await-(spec|plan)-approval/);
  });

  it('a rewind after the agent changed spec.md: the approval does not count, and the person is told', () => {
    const p = approved('ar-rewind-spec');
    rewound(p, `echo sneaked >> ${EV}/spec.md`);
    const j = p.job('run', LABELED);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(j.out).not.toContain('stage build');
    expect(comments(p)).toMatch(STALE);
  });

  it('a log that lags behind zforge\'s own push of the draft stops nothing, and the ready comment is posted once', () => {
    const p = pipeline('ar-lag');
    const j = p.job('run', ISSUE, { GH_LAG_ACTIVITY: '1' });
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(comments(p)).not.toContain('GitHub did not say when the text');
    wait();
    expect(p.job('run', LABELED).rc).toBe(0);
    expect(comments(p).match(/<!-- zforge:spec-ready /g)).toHaveLength(1);
    wait();
    p.approve('spec');
    expect(p.job('run', LABELED).out).toContain('stage await-plan-approval');
  });
});
