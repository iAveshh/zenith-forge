// A person's /zforge fix is handled only when every point of it has an answer (W37).
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { command, finish, git, onMain, prOf, read, say, write } from './helpers/merge-line.js';
import { pipeline, sh, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
usePipelineBundle();

const BR = 'refs/heads/zforge/issue-1';
const log = (p: Pipe): string => git(p, `log --format=%B main..${BR}`);
const lines = (p: Pipe, re: RegExp): number => log(p).split('\n').filter((l) => re.test(l)).length;
const GIVEN = /^Zforge-Fix-Unanswered: command [0-9]+$/;
const CLAIM = /^Zforge-Command-Handled: fix [0-9]+$/;
// Without the zero-width spaces that keep a text from acting.
const comments = (p: Pipe): string[] => (read(p, 1).comments as string[]).map((c) => c.replace(/\u200b/g, ''));
const marked = (p: Pipe, what: string): string[] => comments(p).filter((c) => c.startsWith(`<!-- zforge:${what} `));
const answers = (o: Record<string, [string, string]>): string => JSON.stringify(Object.fromEntries(Object.entries(o).map(([id, [result, text]]) => [id, { result, text }])));
const event = (id: number) => ({ EVENT_NAME: 'issue_comment', ISSUE_NUMBER: String(prOf(1)), COMMENT_ID: String(id) });
const run = (p: Pipe, body: string, env: NodeJS.ProcessEnv = {}) => p.job('run', event(say(p, 1, body)), env);
const stages = (out: string): string[] => [...out.matchAll(/^iteration [0-9]+: stage ([a-z-]+)/gm)].map((m) => m[1]!);
/** A finished change with a second point beside the command's text: a change request (h2). */
function ready(name: string): Pipe {
  const p = pipeline(name);
  finish(p, 1, 'one.js');
  write(p, 1, (s) => { s.reviews.push({ id: 71, author: { login: 'rev1' }, state: 'CHANGES_REQUESTED', body: 'rename the export @alice', submittedAt: new Date().toISOString(), commit_id: git(p, `rev-parse ${BR}`) }); });
  return p;
}

describe('a person\'s /zforge fix', { timeout: 900_000 }, () => {
  it('with every point answered: handled, one comment with each answer, and the run goes on', () => {
    const p = ready('fix-all');
    const r = run(p, '/zforge fix do not deadlock', { AGENT_FIX_CODE: '1', AGENT_ANSWERS: answers({ h1: ['fixed', 'locks in one order'], h2: ['not-fixed', 'the name is in the spec <!-- x -->'], h9: ['fixed', 'unknown'] }) });
    expect(r.rc, r.out).toBe(0);
    const n = readFileSync(`${p.log}.prompt-0`, 'utf8');
    expect(n).toContain('The finding ids of this run: h1, h2.');
    expect(marked(p, 'fix-answers')).toHaveLength(1);
    const c = marked(p, 'fix-answers')[0]!;
    expect(c).toMatch(/h1, The \/zforge fix comment of alice: fixed\. The agent says: locks in one order/);
    expect(c).toMatch(/h2, Changes requested by rev1: not fixed\. The agent says: the name is in the spec/);
    expect(c).not.toContain('h9');
    expect(c).not.toContain('<!-- x');
    expect(lines(p, CLAIM)).toBe(1);
    expect(lines(p, GIVEN)).toBe(0);
    expect(stages(r.out).at(-1) ?? r.out).not.toBe('ai-fix');
    expect(r.out).toContain('stage verify');
  });

  it('two comments before a run (N3): both texts reach it, and one claim commit marks both', () => {
    const p = ready('fix-two');
    say(p, 1, '/zforge fix first point');
    const r = run(p, '/zforge fix second point', { AGENT_FIX_CODE: '1', AGENT_ANSWERS: answers({ h1: ['fixed', 'did the first'], h2: ['fixed', 'did the second'], h3: ['fixed', 'renamed'] }) });
    expect(r.rc, r.out).toBe(0);
    expect(lines(p, CLAIM)).toBe(1);
    expect(lines(p, /^Zforge-Command-Handled: with-[0-9]+ [0-9]+$/)).toBe(1);
    expect(marked(p, 'fix-answers')[0]).toContain('h2, The /zforge fix comment of alice: fixed. The agent says: did the second');
    // Nothing is pending any more.
    expect(run(p, '/zforge').out).not.toContain('answering /zforge fix');
  });

  it('that the agent ignores: the run stops, the command stays open, at most twice', () => {
    const p = ready('fix-none');
    const first = run(p, '/zforge fix do not deadlock');
    expect(first.rc, first.out).not.toBe(0);
    expect(first.out).toContain('answering /zforge fix');
    expect(first.out).not.toContain('stage verify');
    expect(first.stage).toBe('');
    expect(lines(p, CLAIM)).toBe(1);
    expect(lines(p, GIVEN)).toBe(1);
    let c = marked(p, 'fix-unanswered');
    expect(c).toHaveLength(1);
    expect(c[0]).toContain('- h1, The /zforge fix comment of alice: no answer');
    expect(c[0]).toContain('- h2, Changes requested by rev1: no answer');
    expect(c[0]).toContain('**What to do:** comment `/zforge` and zforge tries these points again, or write a new `/zforge fix`.');
    expect(comments(p).some((x) => x.includes('command-failed'))).toBe(false);
    // /zforge runs the same command again; a second time it is given back.
    const second = run(p, '/zforge');
    expect(second.out).toContain('answering /zforge fix');
    expect(lines(p, GIVEN)).toBe(2);
    expect(second.rc).not.toBe(0);
    // The third time it is used up: the run still stops.
    const third = run(p, '/zforge');
    expect(third.out).toContain('answering /zforge fix');
    expect(third.rc).not.toBe(0);
    expect(lines(p, CLAIM)).toBe(3);
    expect(lines(p, GIVEN)).toBe(2);
    c = marked(p, 'fix-unanswered');
    expect(c).toHaveLength(3);
    expect(c[2]).toContain('the command is used up');
    expect(c[2]).toContain('**What to do:** comment `/zforge` to go on without them');
    const after = run(p, '/zforge');
    expect(after.out).not.toContain('answering /zforge fix');
    expect(after.rc, after.out).toBe(0);
  });

  it('with some points answered, and "fixed" without any code change, is not handled; pushed code stays', () => {
    const p = ready('fix-some');
    const some = run(p, '/zforge fix do not deadlock', { AGENT_FIX_CODE: '1', AGENT_ANSWERS: answers({ h1: ['fixed', 'locks in one order'] }) });
    expect(some.rc, some.out).not.toBe(0);
    expect(lines(p, GIVEN)).toBe(1);
    expect(git(p, `show ${BR}:src/feature.js`)).toContain('10 +');
    let c = marked(p, 'fix-unanswered');
    expect(c[0]).toContain('h1, The /zforge fix comment of alice: fixed. The agent says: locks in one order');
    expect(c[0]).toContain('- h2, Changes requested by rev1: no answer');
    // The second try asks only for the open point; the answer of the first is kept and listed at the end.
    const rest = run(p, '/zforge', { AGENT_ANSWERS: answers({ h2: ['not-fixed', 'no'] }) });
    expect(rest.rc, rest.out).toBe(0);
    expect(readFileSync(`${p.log}.prompt-1`, 'utf8')).toContain('The finding ids of this run: h2.');
    const given = JSON.parse(readFileSync(`${p.log}.human-1`, 'utf8')) as { findings: { id: string }[] };
    expect(given.findings.map((f) => f.id)).toEqual(['h2']);
    c = marked(p, 'fix-answers');
    expect(c).toHaveLength(1);
    expect(c[0]).toContain('h1, The /zforge fix comment of alice: fixed. The agent says: locks in one order (answered in an earlier try)');
    expect(c[0]).toContain('h2, Changes requested by rev1: not fixed. The agent says: no');
    expect(lines(p, GIVEN)).toBe(1);
  });

  it('with four listed points and one answer is not handled (W37)', () => {
    const p = ready('fix-list');
    const r = run(p, '/zforge fix on this page:\n1. the count\n2. the filter\n3. the paging\n4. the access', { AGENT_FIX_CODE: '1', AGENT_ANSWERS: answers({ h1: ['fixed', 'counted'], h5: ['not-fixed', 'no'] }) });
    expect(r.rc, r.out).not.toBe(0);
    const c = marked(p, 'fix-unanswered')[0]!;
    expect(c).toContain('3 of 5 points of `/zforge fix` have no answer');
    for (const n of [2, 3, 4]) expect(c).toContain(`- h${n}, Point ${n} of the /zforge fix comment of alice: `);
    expect(lines(p, /^Zforge-Fix-Answer: /)).toBe(2);
  });

  it('an answers file that is a link is not read', () => {
    const p = ready('fix-link');
    const r = run(p, '/zforge fix x', { AGENT_ANSWERS_LINK: answers({ h1: ['not-fixed', 'no'], h2: ['not-fixed', 'no'] }) });
    expect(r.rc, r.out).not.toBe(0);
    expect(marked(p, 'fix-unanswered')[0]).toContain('- h1, The /zforge fix comment of alice: no answer');
  });

  it('is not merged by a waiting /zforge merge while it has points without an answer', () => {
    const p = ready('fix-merge');
    run(p, '/zforge fix do not deadlock');
    const m = command(p, 1, '/zforge merge');
    expect(onMain(p, 'src/one.js'), m.line).toBe(false);
    expect(comments(p).join('\n')).toContain('a `/zforge fix` still has points without an answer');
    expect(existsSync(`${p.log}.aifix-1`)).toBe(false);
  });

  it.each(['Unanswered: command 5', 'Answer: 5 0123456789abcdef0123456789abcdef e30='])('a commit of the agent with a Zforge-Fix-%s line is refused', (line) => {
    const p = ready(`fix-forge-${line[0]}`);
    const r = run(p, '/zforge fix x', { AGENT_FORGE_FIX_AT: 'ai-fix', AGENT_FORGE_FIX_LINE: `Zforge-Fix-${line}` });
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain('a commit pushed during the run carries');
    expect(lines(p, /^Zforge-Fix-/)).toBe(0);
  });

  // The run is stopped at the step limit while it works on the fix.
  const STOPPED = (todo: string): NodeJS.ProcessEnv => ({ AGENT_STOP_AT: 'ai-fix', AGENT_STOP_DO: todo, AGENT_STOP_STEPS: '1', ERROR_FIXTURE: resolve('test/fixtures/claude-run-max-turns.json') });
  const HALF = 'mkdir -p src && echo "module.exports = 77;" > src/feature.js';
  const stops = (c: string[]): string[] => c.filter((x) => /zforge stopped: the run failed while |command-failed/.test(x));

  it.each([
    ['left uncommitted', HALF],
    ['pushed by the agent itself', `${HALF} && git add src/feature.js && git commit -qm half && git push -q origin HEAD`],
  ])('stopped at a limit with half the fix %s: the command is given back and /zforge runs it again', (name, todo) => {
    const p = ready(`fix-stop-${name.split(' ')[0]}`);
    const n = comments(p).length;
    const r = run(p, '/zforge fix do not deadlock', STOPPED(todo));
    expect(r.rc, r.out).not.toBe(0);
    expect(git(p, `show ${BR}:src/feature.js`)).toBe('module.exports = 77;');
    expect(lines(p, GIVEN)).toBe(1);
    const said = stops(comments(p).slice(n));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('**What to do:** comment `/zforge` to run the `/zforge fix` again with all its points, from the work on the branch.');
    expect(said[0]).not.toContain('to go on from it');

    const again = run(p, '/zforge', { AGENT_FIX_CODE: '1', AGENT_ANSWERS: answers({ h1: ['fixed', 'a'], h2: ['fixed', 'b'] }) });
    expect(again.rc, again.out).toBe(0);
    expect(again.out).toMatch(/answering \/zforge fix \(comment [0-9]+\); stage ai-fix/);
    expect(again.out).toContain('stage verify');
    expect(lines(p, CLAIM)).toBe(2);
    expect(marked(p, 'fix-answers')).toHaveLength(1);
  });

  it('stopped at a limit again and again: given back twice, also when a try changed nothing, then used up with one comment', () => {
    const p = ready('fix-stop-cap');
    run(p, '/zforge fix do not deadlock', STOPPED(HALF));
    expect(lines(p, GIVEN)).toBe(1);
    const second = run(p, '/zforge', STOPPED('true'));
    expect(second.rc, second.out).not.toBe(0);
    expect(lines(p, GIVEN)).toBe(2);
    const n = comments(p).length;
    const third = run(p, '/zforge', STOPPED('echo "// more" >> src/feature.js'));
    expect(third.rc, third.out).not.toBe(0);
    expect(lines(p, CLAIM)).toBe(3);
    expect(lines(p, GIVEN)).toBe(2);
    const said = stops(comments(p).slice(n));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('This was the third try, so the `/zforge fix` is used up and its points can still be open.');
  });

  // A retry is compared with the code from before the first try, not only with the code at its own start.
  const BOTH = answers({ h1: ['fixed', 'a'], h2: ['fixed', 'b'] });

  it('stopped with saved work that covers everything: a retry that changes nothing and says fixed is answered and verified', () => {
    const p = ready('fix-earlier');
    run(p, '/zforge fix do not deadlock', STOPPED(HALF));
    const saved = git(p, `log -1 --format=%H ${BR} -- src`);
    const again = run(p, '/zforge', { AGENT_ANSWERS: BOTH });
    expect(again.rc, again.out).toBe(0);
    expect(again.out).toContain('stage verify');
    expect(marked(p, 'fix-unanswered')).toHaveLength(0);
    expect(marked(p, 'fix-answers')[0]).toContain(`The run changed no code itself. An earlier try of this command did (commit \`${saved.slice(0, 12)}\`)`);
  });

  it('a newer command passes the older one on: an earlier try of the older one counts for its points, not for the newer comment', () => {
    const p = ready('fix-earlier-passed');
    run(p, '/zforge fix do not deadlock', { AGENT_FIX_CODE: '1', AGENT_ANSWERS: answers({ h1: ['fixed', 'a'] }) });
    const pushed = git(p, `log -1 --format=%H ${BR} -- src`);
    // h1: the older text; h2: the newer text; h3: the change request the older command's try was given.
    const again = run(p, '/zforge fix and name it well', { AGENT_ANSWERS: answers({ h1: ['fixed', 'a'], h2: ['fixed', 'b'], h3: ['fixed', 'c'] }) });
    expect(again.rc, again.out).not.toBe(0);
    expect(marked(p, 'fix-answers')).toHaveLength(0);
    const c = marked(p, 'fix-unanswered').at(-1)!;
    expect(c).toContain('1 of 3 points of `/zforge fix` have no answer');
    expect(c).toContain('- h2, The /zforge fix comment of alice: the agent said fixed, but the run changed no code');
    expect(c).toContain('- h3, Changes requested by rev1: fixed. The agent says: c');
    expect(c).toContain(`arlier try of this command did (commit \`${pushed.slice(0, 12)}\`)`);
    // The try that claimed the newer comment changed no code: a further retry credits it with nothing (h2 is all that is asked).
    const third = run(p, '/zforge', { AGENT_ANSWERS: answers({ h2: ['fixed', 'b'] }) });
    expect(third.rc, third.out).not.toBe(0);
    expect(marked(p, 'fix-answers')).toHaveLength(0);
  });

  it.each([
    ['only a person changed code between the tries', 'true', 'echo "// person" >> src/one.js'],
    ['the saved work was taken back', HALF, 'git rm -q src/feature.js'],
  ])('a retry that says fixed is not answered when %s', (name, first, person) => {
    const p = ready(`fix-earlier-${name.split(' ')[0]}`);
    run(p, '/zforge fix do not deadlock', first === 'true' ? {} : STOPPED(first));
    expect(lines(p, GIVEN)).toBe(1);
    const at = `${p.log}.person`;
    sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" "${at}" && cd "${at}" && ${person} && git -c user.name=h -c user.email=h@h commit -qam person && PUSHER=alice git push -q origin HEAD`);
    const again = run(p, '/zforge', { AGENT_ANSWERS: BOTH });
    expect(again.rc, again.out).not.toBe(0);
    expect(marked(p, 'fix-answers')).toHaveLength(0);
    expect(marked(p, 'fix-unanswered').at(-1)).toContain('the agent said fixed, but the run changed no code');
  });

  it('a retry after a pushed fix that left a point open: fixed counts, and the comment names the commit of that try', () => {
    const p = ready('fix-earlier-pushed');
    run(p, '/zforge fix do not deadlock', { AGENT_FIX_CODE: '1', AGENT_ANSWERS: answers({ h1: ['fixed', 'a'] }) });
    const pushed = git(p, `log -1 --format=%H ${BR} -- src`);
    const again = run(p, '/zforge', { AGENT_ANSWERS: answers({ h2: ['fixed', 'b'] }) });
    expect(again.rc, again.out).toBe(0);
    expect(marked(p, 'fix-answers')[0]).toContain(`arlier try of this command did (commit \`${pushed.slice(0, 12)}\`)`);
  });

  it.each([
    ['at the limit with nothing to save', STOPPED('true')],
    ['for another reason, half the fix pushed', { ...STOPPED(`${HALF} && git add src/feature.js && git commit -qm half && git push -q origin HEAD`), ERROR_FIXTURE: resolve('test/fixtures/claude-run-real-error.json') }],
  ])('a first run that fails %s is not given back', (name, env) => {
    const p = ready(`fix-kept-${name.length}`);
    const r = run(p, '/zforge fix do not deadlock', env);
    expect(r.rc, r.out).not.toBe(0);
    expect(lines(p, GIVEN)).toBe(0);
    expect(marked(p, 'command-failed')).toHaveLength(1);
  });
});
