// The short road for small tickets, executed: the merge line, /zforge update at the stop, and what goes wrong.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LABELED, comments, git, pipeline, sh, usePipelineBundle, type Pipe } from './helpers/workflow-exec-pipeline.js';
import { approve, bodies, command, dispatched, finish, onMain, read, say, stateOf, turn, write } from './helpers/merge-line.js';
import { agents, B, BIG, label, messages, ok, prompt, pushMain, stops, toBuild, toDeploy } from './helpers/road.js';

usePipelineBundle();

const update = (p: Pipe): ReturnType<Pipe['job']> => p.job('run', { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: String(say(p, 1, '/zforge update')) });

describe('the short road: main, the merge line and failures', { timeout: 900_000 }, () => {
  it('/zforge update at the stop brings main in, measures again and starts no agent', () => {
    const p = pipeline('road3-update', { aiReview: true });
    toBuild(p);
    ok(p.job('run', LABELED, { AGENT_CONTENT: BIG }));
    const before = agents(p);
    const nothing = ok(update(p));
    expect(nothing.stage, nothing.out).toBe('');
    expect(stops(p)).toHaveLength(1);
    pushMain(p, 'other.txt', 'other');
    const j = ok(update(p));
    expect(j.stage, j.out).toBe('');
    expect(git(p, `ls-tree --name-only ${B} -- other.txt`)).toBe('other.txt');
    expect(agents(p)).toEqual(before);
    expect(stops(p)).toHaveLength(2);
    expect(comments(p).some((c) => c.includes('<!-- zforge:plan-ready '))).toBe(false);
  });

  it('the AI reviewer hears what was merged in since the build, also outside the merge line', () => {
    const p = pipeline('road3-merged', { aiReview: true });
    toDeploy(p);
    pushMain(p, 'zforge-evidence/issue-7/spec.md', 'seven');
    const j = ok(update(p));
    expect(j.stage, j.out).toBe('deploy');
    expect(prompt(p, 'ai-review')).toContain('zforge-evidence/issue-7/spec.md');
    expect(prompt(p, 'ai-review')).not.toContain('turn of the merge line');
    expect(agents(p)).toEqual(['draft-spec', 'build', 'ai-review', 'ai-review']);
  });

  it('a read of the road facts fails: no agent, no commit, and the next run goes on', () => {
    const p = pipeline('road3-read', { aiReview: true });
    toBuild(p);
    const tip = p.tip();
    const j = p.job('run', LABELED, { GH_FAIL_EVENTS: '1' });
    expect(j.rc, j.out).not.toBe(0);
    expect(agents(p)).toEqual(['draft-spec']);
    expect(p.tip()).toBe(tip);
    expect(ok(p.job('run', LABELED)).stage).toBe('deploy');
  });

  it('a push that races the records of the verify without an agent: saved on top of it', () => {
    const p = pipeline('road3-race', { aiReview: true });
    toBuild(p);
    const h = join(p.dir, 'racer');
    const anchor = 'if ! fgit push -q --force-with-lease="refs/heads/zforge/$ID:$tip"';
    const j = ok(p.job('run', LABELED, {}, (run) => {
      expect(run).toContain(anchor);
      sh(p.dir, `rm -rf racer && true`);
      return run.replace(anchor, `if [ "$stage" = verify ] && [ ! -e "${h}.raced" ]; then touch "${h}.raced" && git clone -q -b zforge/issue-1 "${p.origin}" "${h}" && (cd "${h}" && git -c user.email=h@h -c user.name=human commit -q --allow-empty -m "human race" && PUSHER=alice git push -q origin HEAD); fi; ${anchor}`);
    }));
    expect(j.stage, j.out).toBe('deploy');
    expect(messages(p)).toContain('human race');
    expect(agents(p)).toEqual(['draft-spec', 'build', 'ai-review']);
  });

  it('/zforge merge with the label taken off: nothing is merged and no plan approval is named', () => {
    const p = pipeline('road3-merge-off', { aiReview: true });
    toDeploy(p);
    ok(p.job('deploy', LABELED));
    label(p, 'zforge:small', 'alice', 'unlabeled');
    const c = command(p, 1, '/zforge merge');
    ok(c.run);
    expect(onMain(p, 'src/feature.js')).toBe(false);
    const said = bodies(p, 1, 'zforge:line-not-finished');
    expect(said, c.run.out).toHaveLength(1);
    expect(said[0]).not.toContain('approves the plan');
  });

  it('a turn of the merge line that makes the change too large: not merged, and the turn is given up', () => {
    const p = pipeline('road3-turn', { aiReview: true });
    const lines = (word: string, n: number): string => Array.from({ length: n }, (_, i) => `// ${word} ${i}`).join('\\n');
    // Two changes that add the same file; the second is a small one, at the limit of 25 lines.
    finish(p, 1, 'page.js', { content: lines('one', 3) });
    writeFileSync(stateOf(p, 2), JSON.stringify({ ...read(p, 1), pr: null, merged: false, prLabels: [], issueLabels: [], events: [], comments: [], commentLog: [], reviews: [], requested: [], issueComments: [], dispatched: [] }));
    write(p, 2, (st) => { st.events.push({ id: 1, event: 'labeled', label: { name: 'zforge:small' }, actor: { login: 'alice' }, created_at: new Date(Date.now() - 10_000).toISOString() }); });
    const env = { AGENT_FILE: 'src/page.js', AGENT_CONTENT: lines('two', 25) };
    const two = { EVENT_NAME: 'pull_request', PR_NUMBER: '12', PR_HEAD_REF: 'zforge/issue-2' };
    ok(p.job('run', { EVENT_NAME: 'issues', ISSUE_NUMBER: '2', SENDER_LOGIN: 'alice' }, env));
    approve(p, 2, 'spec');
    expect(ok(p.job('run', two, env)).stage).toBe('deploy');
    ok(p.job('deploy', two, env));
    ok(command(p, 1, '/zforge merge').run);
    command(p, 2, '/zforge merge');
    expect(dispatched(p).map((d) => d.change)).toEqual(['issue-2']);
    // The solved conflict adds one line: one more than a small change may have.
    const t = turn(p, { AGENT_RESOLVE: 'grow' });
    ok(t.run);
    expect(t.run.out).toContain('stage await-plan-approval');
    expect(t.line).toContain('issue-2: gave up its turn');
    expect(bodies(p, 2, '<!-- zforge:road-stop ')).toHaveLength(1);
    expect(bodies(p, 2, 'zforge:line-held')[0]).not.toContain('approve');
  });
});
