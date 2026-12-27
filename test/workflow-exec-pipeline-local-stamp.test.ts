// A local change: CI's stamp takes the time the text reached GitHub, so an approval given before the stamp counts.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { usePipelineBundle, EV, LABELED, git, labelLocal, localPush, pipeline, remoteTip, sh } from './helpers/workflow-exec-pipeline.js';
import type { Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

describe('local runs: when the stamp is late', { timeout: 600_000 }, () => {
  /** The spec pushed from a laptop (with its ticket record, as `zforge run` pushes it), the CI run not there yet, then approved. */
  const approvedBeforeStamp = (name: string): Pipe => {
    const p = pipeline(name);
    labelLocal(p);
    localPush(p, 'draft-spec', { [`${EV}/ticket.md`]: 'the ticket\n' }, { noJob: true });
    p.setGh((s) => { s.pr = 5; s.prCreatedBy = 'member'; s.prLabels = ['zforge:local', 'zforge:spec-approved']; });
    p.approve('spec');
    sh(p.dir, 'sleep 2');
    return p;
  };
  const late = (p: Pipe): ReturnType<Pipe['job']> => p.job('run', LABELED, { GH_FAIL_REMOVE_LABEL: '1' });
  const spec = (p: Pipe): string => p.remoteFile(`${EV}/spec.md`);
  /** A member's own push of another spec.md text. */
  const push = (p: Pipe, text: string, o: { date?: string; subject?: string; bot?: boolean; trailer?: string } = {}): void => {
    p.n += 1;
    const h = `${p.dir}/edit${p.n}`;
    sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" "${h}"`);
    writeFileSync(`${h}/${EV}/spec.md`, text);
    const who = o.bot ? 'GIT_AUTHOR_NAME=zforge-bot GIT_AUTHOR_EMAIL=zforge-bot@zforge.invalid GIT_COMMITTER_NAME=zforge-bot GIT_COMMITTER_EMAIL=zforge-bot@zforge.invalid ' : '';
    const date = o.date ? `GIT_AUTHOR_DATE='${o.date}' GIT_COMMITTER_DATE='${o.date}' ` : '';
    sh(h, `git config user.email m@m && git config user.name member && git add -A && ${who}${date}git commit -qm "${o.subject ?? 'edit'}"${o.trailer ? ` -m "${o.trailer}"` : ''} && git push -q origin HEAD`);
  };

  it('an approval between the push and the late stamp counts, also when the plan was pushed after it', () => {
    const p = approvedBeforeStamp('stamp-late');
    localPush(p, 'draft-plan', {}, { noJob: true });
    const j = late(p);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-plan-approval');
    expect(j.out).not.toContain('stage await-spec-approval');
    p.approve('plan');
    const b = late(p);
    expect(b.rc, b.out).toBe(0);
    expect(b.out).toContain('stage build');
    // The next run has nothing to stamp.
    const tip = remoteTip(p);
    expect(late(p).rc).toBe(0);
    expect(remoteTip(p)).toBe(tip);
  });
  it('a plan approved before the single late stamp counts too', () => {
    const p = approvedBeforeStamp('stamp-both');
    localPush(p, 'draft-plan', {}, { noJob: true });
    p.approve('plan');
    const j = late(p);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage build');
  });
  it('a text changed after the approval does not count, whatever date its commit carries', () => {
    const p = approvedBeforeStamp('stamp-changed');
    push(p, `${spec(p)}\nmore\n`, { date: '2001-01-01T00:00:00Z' });
    const j = late(p);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(j.out).not.toContain('stage draft-plan');
  });
  it('a text changed and put back after the approval does not count', () => {
    const p = approvedBeforeStamp('stamp-back');
    const was = `${spec(p)}\n`;
    push(p, `${was}more\n`, { date: '2001-01-01T00:00:00Z' });
    push(p, was, { date: '2001-01-02T00:00:00Z' });
    const j = late(p);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(j.out).not.toContain('stage draft-plan');
  });
  it("a member's copy of a stamp commit, dated back, does not move the time", () => {
    const p = approvedBeforeStamp('stamp-forged');
    push(p, `${spec(p)}\nmore\n`, { date: '2001-01-01T00:00:00Z', bot: true, subject: 'zforge: stamp for issue-1', trailer: 'Zforge-Evidence-Changed: spec.md' });
    const j = late(p);
    expect(j.rc, j.out).toBe(0);
    expect(j.out).toContain('stage await-spec-approval');
    expect(j.out).not.toContain('stage draft-plan');
  });
  it("when GitHub's log cannot be read, the stamp has the time of its run, and the job stops", () => {
    const p = approvedBeforeStamp('stamp-nolog');
    writeFileSync(`${p.origin}.activity`, 'not json\n');
    const started = Math.floor(Date.now() / 1000);
    const j = late(p);
    expect(j.rc, j.out).not.toBe(0);
    expect((p.gh()['comments'] as string[]).join('\n')).toContain('**zforge stopped: GitHub did not say when the text of zforge/issue-1 reached it.**');
    const stamp = git(p, "log -1 --grep='^zforge: stamp for issue-1$' --format='%ct %B' refs/heads/zforge/issue-1");
    expect(Number(stamp.split(' ')[0])).toBeGreaterThanOrEqual(started);
    expect(stamp).toMatch(/^Zforge-Evidence-Changed: spec\.md ticket\.md$/m);
  });
});
