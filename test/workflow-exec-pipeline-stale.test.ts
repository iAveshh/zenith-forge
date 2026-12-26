// The step `stale`: which approval labels a push takes off. Shared set-up: helpers/workflow-exec-pipeline.ts.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { usePipelineBundle, ISSUE, LABELED, EV, labelLocal, localPush, pipeline, sh } from './helpers/workflow-exec-pipeline.js';
import type { Obj, Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const now = (): string => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
/** One push that changes a document, its CI run still waiting: the range and the time GitHub got it. */
interface Push { before: string; after: string; at: string }
/** A push from a clone that appends a line to the document: the laptop's evidence commit, or a person's own. */
const push = (p: Pipe, doc: 'spec' | 'plan', msg: string, date?: string): Push => {
  const before = p.tip();
  p.n += 1;
  const h = join(p.dir, `pusher${p.n}`);
  const d = date ? `GIT_AUTHOR_DATE='${date}' GIT_COMMITTER_DATE='${date}' ` : '';
  sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" "${h}"`);
  sh(h, `git config user.email m@m && git config user.name member && echo edited-${p.n} >> ${EV}/${doc}.md && ${d}git commit -qam '${msg}' && PUSHER=alice git push -q origin HEAD`);
  return { before, after: p.tip(), at: now() };
};
const laptopPush = (p: Pipe, doc: 'spec' | 'plan'): Push =>
  push(p, doc, `zforge: evidence for issue-1 (draft-${doc})\n\nZforge-Evidence-Changed: ${doc}.md\nZforge-Local-Run: claude-code 2.1.0`);
const personPush = (p: Pipe, doc: 'spec' | 'plan', o: { date?: string } = {}): Push => push(p, doc, 'edit', o.date);
const queued = (p: Pipe, push: Push, extra: NodeJS.ProcessEnv = {}): ReturnType<Pipe['job']> => {
  p.n += 1;
  const event = join(p.dir, `event${p.n}.json`);
  writeFileSync(event, JSON.stringify({ pull_request: { updated_at: push.at } }));
  return p.job('run', { ...LABELED, ACTION: 'synchronize', BEFORE_SHA: push.before, AFTER_SHA: push.after } as Obj, { GITHUB_EVENT_PATH: event, ...extra });
};
const labelOn = (p: Pipe, gate: 'spec' | 'plan'): boolean =>
  (p.gh()['events'] as Obj[]).filter((e) => e['label']['name'] === `zforge:${gate}-approved`).pop()?.['event'] === 'labeled';
const removals = (p: Pipe): string[] => (p.gh()['comments'] as string[]).filter((c) => c.includes('<!-- zforge:approval-removed '));
/** An approval given right now (p.approve dates it after the newest commit, which here lies in the future). */
const approveNow = (p: Pipe): void => {
  const at = new Date(Math.floor(Date.now() / 1000) * 1000 + 1000).toISOString();
  p.setGh((s) => { s.events.push({ id: s.events.length + 1, event: 'labeled', label: { name: 'zforge:spec-approved' }, actor: { login: 'alice' }, created_at: at }); });
};
const wait = (): void => void sh('.', 'sleep 2');

describe('the step stale', { timeout: 600_000 }, () => {
  it('laptop, spec: an approval given while the push waits stays; a change after it takes it off, with one comment', () => {
    const p = pipeline('st-spec');
    labelLocal(p);
    expect(localPush(p, 'draft-spec').rc).toBe(0);
    const a = laptopPush(p, 'spec');
    // The run ahead in the queue reads the new tip: it stamps the spec and says it is ready.
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('spec');
    const ja = queued(p, a);
    expect(labelOn(p, 'spec'), ja.out).toBe(true);
    expect(ja.out).toContain('stage draft-plan');
    expect(removals(p)).toEqual([]);
    wait();
    const b = laptopPush(p, 'spec');
    // The removal itself fails once: the run of the same push again takes it off and says nothing twice.
    queued(p, b, { GH_FAIL_REMOVE_LABEL: '1' });
    expect(removals(p)).toEqual([expect.stringMatching(/`zforge:spec-approved` \(`spec\.md`\)\.[\s\S]*read `spec\.md` again/)]);
    const jb = queued(p, b);
    expect(labelOn(p, 'spec'), jb.out).toBe(false);
    expect(removals(p)).toHaveLength(1);
  });

  it('laptop: an approval between two changes goes, and so does one given before CI stamped the spec', () => {
    const p = pipeline('st-between');
    labelLocal(p);
    expect(localPush(p, 'draft-spec').rc).toBe(0);
    const a = laptopPush(p, 'spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('spec');
    wait();
    laptopPush(p, 'spec');
    // The queued run of the first push: the branch already holds another spec.
    const ja = queued(p, a);
    expect(labelOn(p, 'spec'), ja.out).toBe(false);

    const c = laptopPush(p, 'spec');
    p.approve('spec');
    // Nobody stamped this spec yet: this run does, with a date after the approval.
    const jc = queued(p, c);
    expect(labelOn(p, 'spec'), jc.out).toBe(false);
    expect(jc.out).toContain('stage await-spec-approval');
  });

  it('laptop, plan: the same, apart from the spec label', () => {
    const p = pipeline('st-plan');
    labelLocal(p);
    expect(localPush(p, 'draft-spec').rc).toBe(0);
    p.approve('spec');
    expect(localPush(p, 'draft-plan').rc).toBe(0);
    wait();
    const a = laptopPush(p, 'plan');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    const ja = queued(p, a);
    expect(labelOn(p, 'plan'), ja.out).toBe(true);
    expect(ja.out).toContain('stage build');
    wait();
    const b = laptopPush(p, 'plan');
    const jb = queued(p, b);
    expect(labelOn(p, 'plan'), jb.out).toBe(false);
    expect(labelOn(p, 'spec'), jb.out).toBe(true);
    expect(removals(p)).toEqual([expect.stringContaining('plan.md')]);
    expect(removals(p)[0]).not.toContain('spec.md');
  });

  it('laptop: an earlier document put back under an old date takes the approval off; a later push of code does not', () => {
    const p = pipeline('st-back');
    labelLocal(p);
    expect(localPush(p, 'draft-spec').rc).toBe(0);
    const a = laptopPush(p, 'spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('spec');
    wait();
    // Code only, after the approval: the queued run of the first push keeps the label.
    const h = join(p.dir, 'back');
    sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" "${h}"`);
    sh(h, 'git config user.email m@m && git config user.name member && echo code > code.txt && git add code.txt && git commit -qm code && PUSHER=alice git push -q origin HEAD');
    const jk = queued(p, a);
    expect(labelOn(p, 'spec'), jk.out).toBe(true);
    // The second text: its run waits too, so nothing has stamped it when a person approves it.
    const b = laptopPush(p, 'spec');
    wait();
    approveNow(p);
    wait();
    // The text of the first push again, dated before the approval: the branch now holds what that run pushed.
    sh(h, `git pull -q && git checkout -q ${a.after} -- ${EV}/spec.md && GIT_AUTHOR_DATE='2001-01-01T00:00:00Z' GIT_COMMITTER_DATE='2001-01-01T00:00:00Z' git commit -qm 'zforge: evidence for issue-1 (draft-spec)' && PUSHER=alice git push -q origin HEAD`);
    expect(b.after).not.toBe(a.after);
    const ja = queued(p, a);
    expect(labelOn(p, 'spec'), ja.out).toBe(false);
  });

  it("a person's push: the approval after it stays; one before it goes, whatever date the commit carries; unreadable events remove", () => {
    const p = pipeline('st-person');
    expect(p.job('run', ISSUE).rc).toBe(0);
    const a = personPush(p, 'spec');
    // No approval label: nothing to say.
    queued(p, a);
    expect(removals(p)).toEqual([]);
    p.approve('spec');
    const ja = queued(p, a);
    expect(labelOn(p, 'spec'), ja.out).toBe(true);
    // A force push: the range cannot be resolved, and the approval is after it.
    const jf = queued(p, { ...a, before: 'f'.repeat(40) });
    expect(labelOn(p, 'spec'), jf.out).toBe(true);
    // Events that cannot be read: removed.
    const ju = queued(p, a, { GH_FAIL_EVENTS: '1' });
    expect(labelOn(p, 'spec'), ju.out).toBe(false);
    // A step that cannot even run the command: removed.
    p.approve('spec');
    queued(p, a, { ZFORGE_PR: '42', AFTER_SHA: '' });
    expect(labelOn(p, 'spec')).toBe(false);
    // A commit dated after the approval: next-stage would call the approval stale, so the label goes.
    const f = personPush(p, 'spec', { date: new Date(Date.now() + 3_600_000).toISOString() });
    approveNow(p);
    queued(p, f);
    expect(labelOn(p, 'spec')).toBe(false);
    // Approved, then a commit that says it is older than the approval.
    approveNow(p);
    wait();
    const b = personPush(p, 'spec', { date: '2001-01-01T00:00:00Z' });
    const jb = queued(p, b);
    expect(labelOn(p, 'spec'), jb.out).toBe(false);
    // A force push after the approval.
    approveNow(p);
    wait();
    const jg = queued(p, { before: 'f'.repeat(40), after: b.after, at: now() });
    expect(labelOn(p, 'spec'), jg.out).toBe(false);
  });
});
