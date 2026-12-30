/** What a person reads about a spec's questions (documentation standard 3). */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stateBox } from '../src/cli/pr-state.js';
import { loadConfig } from '../src/config/load.js';
import { postGate, type GateInput } from '../src/github/gate.js';
import { changedComment, snapshotOf } from '../src/github/ticket.js';
import { noticesFor, type ReportState } from '../src/jira/report.js';
import { notFinishedComment } from '../src/line/comments.js';
import { nextStep, waitsOn } from '../src/local/run.js';
import { assistantArgs } from '../src/member/assistant.js';
import { stopOf } from '../src/status-app/change.js';
import { identityOf } from '../src/github/identity.js';
import { signed } from '../src/github/signature.js';
import { changeText } from '../src/status-app/text.js';
import { limitComment } from '../src/harness/usage-limit.js';
import { answerByHand, answeredLines } from '../src/evidence/document.js';

const DOC = '## Goals\n- One thing.\n\n## Open questions\n- Which unit? **If you approve:** days.\n- Count sick leave?\n';

function fake(existing: string[] = []) {
  const posted: string[] = [];
  const assigned: string[][] = [];
  const gh = {
    issueComments: async () => existing.map((body, i) => ({ id: i, body, login: 'github-actions[bot]', at: '', bot: true })),
    comment: async (_: number, b: string) => void posted.push(b), addAssignees: async (_: number, l: string[]) => void assigned.push(l),
    requestReviewers: async () => undefined, prAuthor: async () => 'x',
  };
  return { gh, posted, assigned };
}
const post = async (over: Partial<GateInput>, existing: string[] = []): Promise<string> => {
  const f = fake(existing);
  await postGate(f.gh, { kind: 'spec-ready', pr: 1, requesters: ['amy'], at: '2026-01-01T00:00:00Z', tier: 'low', id: 'issue-3', ...over });
  return f.posted.join('\n=====\n');
};

describe('under documentation standards 1 and 2', () => {
  it('keeps the spec-ready comment byte for byte', async () => {
    expect(await post({ doc: DOC })).toMatchInlineSnapshot(`
      "<!-- zforge:spec-ready 2026-01-01T00:00:00Z -->
      ### Spec ready: 2 questions for you

      > [!IMPORTANT]
      > **Your turn: approve the spec, or ask for a change.**
      > - **Approve:** add the label \`zforge:spec-approved\`. Planning starts by itself.
      > - **Change it:** comment \`/zforge revise\` and say what should be different.

      **Open questions.** Answer them with \`/zforge revise\`, or approve and the spec stays as it is:

      \`\`\`text
      - Which unit? **If you approve:** days.
      - Count sick leave?
      \`\`\`

      **What you approve** (risk level low; the full spec is \`zforge-evidence/issue-3/spec.md\` on the branch)

      - One thing.

      <details>
      <summary>I approved, and nothing happens</summary>

      Only the label counts. GitHub's own "Approve" review does not start the next step. The label must be added by a person with write access. If the label is already there, it is too old: remove it and add it again.

      </details>

      cc @amy"
    `);
  });
});

const AT = '2026-01-01T00:00:00Z';
const spec = (...items: string[]): string => `## Goals\n- One thing.\n\n## Open questions\n${items.join('\n')}\n`;
const of = (count: number, needsAnswer: number[] = []) => ({ specQuestions: { count, needsAnswer } });
/** A question of exactly `n` characters. */
const long = (n: number): string => { const head = '- Why? **If you approve:** '; return head + 'x'.repeat(n - head.length); };
/** The same as a comment shows it: broken at its last space, the answer being one word. */
const wrapped = (n: number): string => long(n).replace('** x', '**\n  x');

describe('the spec-ready comment under standard 3', () => {
  const HEAD = [
    `<!-- zforge:spec-ready ${AT} -->`,
    '### Spec ready: 2 questions for you',
  ];

  it('says that approving answers each question, shows them whole, and names one without an answer to approve', async () => {
    const text = await post({ doc: DOC, ...of(2) });
    expect(text.startsWith(HEAD.join('\n'))).toBe(true);
    expect(text).toContain([
      '**Open questions.** Approving the spec answers each one as it says after "If you approve". For another answer comment `/zforge revise` and say it.',
      '```text\n- Which unit? **If you approve:** days.\n- Count sick leave?\n```',
      'Question 2 has no answer to approve, so the AI review asks it.',
    ].join('\n\n'));
    expect(text).not.toContain('Not shown here');
  });

  it('says the same of one question in the singular', async () => {
    const text = await post({ doc: spec('- Which unit? **If you approve:** days.'), ...of(1) });
    expect(text).toContain('### Spec ready: 1 question for you');
    expect(text).toContain('**Open question.** Approving the spec answers it as it says after "If you approve".');
  });

  it('promises no answer by approval when no shown question has one', async () => {
    const text = await post({ doc: spec('- Count sick leave?'), ...of(1) });
    expect(text).toContain('**Open question.** To answer it now, comment `/zforge revise` and say it.');
    expect(text).not.toContain('Approving the spec answers');
  });

  it('shows a question that ends at 2,000 characters and leaves out one that ends at 2,001', async () => {
    const fits = await post({ doc: spec(long(1000), long(999)), ...of(2) });
    expect(fits).toContain(`${wrapped(1000)}\n${wrapped(999)}\n`);
    expect(fits).not.toContain('Not shown here');
    const over = await post({ doc: spec(long(1000), long(1000)), ...of(2) });
    expect(over).toContain('Approving the spec answers each question shown here as it says after "If you approve".');
    expect(over).toContain(`\`\`\`text\n${wrapped(1000)}\n\`\`\`\n\nNot shown here: question 2, counted from the top. Read it in the spec. Approving does not settle it, and the AI review asks it.`);
  });

  it('shows none when the first is too long, and says so', async () => {
    const text = await post({ doc: spec(long(2001), '- B? **If you approve:** no'), ...of(2) });
    expect(text).toContain('**Open questions.** They are too long to show here. To answer them now, comment `/zforge revise` and say it.\n\nNot shown here: questions 1 and 2, counted from the top. Read them in the spec. Approving does not settle them, and the AI review asks them.');
    expect(text).not.toContain('```');
  });

  it('claims no AI review where it is off', async () => {
    const text = await post({ doc: spec('- A?', long(2000), long(100), long(100)), ...of(4), aiReview: false });
    expect(text).toContain('Not shown here: questions 2, 3 and 4, counted from the top. Read them in the spec. Approving does not settle them.');
    expect(text).toContain('Question 1 has no answer to approve.');
    expect(text).not.toContain('AI review asks');
  });

  it('names no revise when a plan exists', async () => {
    const text = await post({ doc: DOC, ...of(2), planned: true });
    expect(text).toContain('For another answer edit the spec on the branch.');
    expect(text).not.toContain('/zforge revise');
  });

  it('marks a comment that asks something, so that Jira says where answers count', async () => {
    expect(await post({ doc: DOC, ...of(2) })).toMatch(/<!-- zforge:spec-asks [0-9a-f]{64} -->/);
    expect(await post({ doc: spec('None.'), ...of(0) })).not.toContain('spec-asks');
    expect(await post({ doc: DOC })).not.toContain('spec-asks');
  });

  it('says none', async () => {
    expect(await post({ doc: spec('None.'), ...of(0) })).toContain('Open questions in the spec: none.');
  });

  it('scrubs secrets and breaks mentions and links', async () => {
    const text = await post({ doc: spec('- Ask @amy <!-- zforge:x --> with s3cretvalue123? **If you approve:** no'), ...of(1), secrets: ['s3cretvalue123'] });
    expect(text).not.toContain('s3cretvalue123');
    expect(text.split('cc @amy')[0]).not.toContain('@amy');
    expect(text).not.toContain('<!-- zforge:x');
  });

  it('is not posted when the spec could not be read: it must show what an approval settles', async () => {
    for (const doc of ['', undefined]) expect(await post({ ...(doc === undefined ? {} : { doc }), ...of(2) })).toBe('');
  });
});

describe('the spec-question comment', () => {
  const doc = spec('- Which unit? **If you approve:** days.', '- **Needs an answer:** which system gets the orders?');
  const ask = (over: Partial<GateInput> = {}, existing: string[] = []) =>
    post({ kind: 'spec-question', doc, ...of(2, [2]), docUrl: 'https://github.com/o/r/blob/zforge/issue-3/spec.md', ...over }, existing);

  it('says which question is open and how to answer, and names no label', async () => {
    const f = fake();
    await postGate(f.gh, { kind: 'spec-question', pr: 1, requesters: ['amy'], at: AT, id: 'issue-3', doc, ...of(2, [2]), docUrl: 'https://github.com/o/r/blob/zforge/issue-3/spec.md' });
    expect(f.assigned).toEqual([['amy']]);
    expect(f.posted).toEqual([[
      `<!-- zforge:spec-question ${AT} -->\n### Spec: 1 question needs your answer`,
      '> [!IMPORTANT]\n> **Your turn: answer it.** zforge cannot go on without it.\n> Comment `/zforge revise` and write your answer.',
      '**Open question.** ([read the full spec](https://github.com/o/r/blob/zforge/issue-3/spec.md))',
      '```text\n- **Needs an answer:** which system gets the orders?\n```',
      `After three redrafts \`/zforge revise\` is used up. Then answer in the file. ${answerByHand('`zforge-evidence/issue-3/spec.md`')}`,
      `<!-- zforge:spec-asks ${/spec-asks ([0-9a-f]{64})/.exec(f.posted[0]!)?.[1]} -->`,
      'cc @amy',
    ].join('\n\n')]);
  });

  it('is posted once for a text of the spec', async () => {
    expect(await ask({}, [`<!-- zforge:spec-question ${AT} -->\n...`])).toBe('');
  });

  const STILL = '**The question of the spec is still open.**';

  it('says in a short comment, once per text, that the question is still open after a redraft or an edit', async () => {
    const first = await ask();
    const at = '2026-02-02T00:00:00Z';
    const short = await ask({ at }, [first]);
    expect(short).toBe([
      `<!-- zforge:spec-still-open ${at} -->\n${STILL}`,
      `> [!IMPORTANT]\n> **Your turn: answer it.** Comment \`/zforge revise <answer>\`.\n> When the three redrafts are used up: ${answerByHand('`zforge-evidence/issue-3/spec.md`')}`,
      'cc @amy',
    ].join('\n\n'));
    expect(await ask({ at }, [first, short])).toBe('');
    expect(await ask({ at, asked: true }, [first, short])).toBe('');
    const edited = spec('- Which unit? **If you approve:** weeks.', '- **Needs an answer:** which system gets the orders?');
    expect(await ask({ at: '2026-02-03T00:00:00Z', doc: edited }, [first, short])).toContain(STILL);
  });

  it('answers a `/zforge` of a person while the question is open, once per text; a run nobody asked for stays silent', async () => {
    const first = await ask();
    expect(await ask({}, [first])).toBe('');
    const short = await ask({ asked: true }, [first]);
    expect(short).toContain(STILL);
    expect(await ask({ asked: true }, [first, short])).toBe('');
  });

  it('names only the edit on the branch when a plan exists, and the local run', async () => {
    const first = await ask({ planned: true, local: true });
    const short = await ask({ planned: true, local: true, asked: true }, [first]);
    expect(short).toContain(`> **Your turn: answer it.** ${answerByHand('`zforge-evidence/issue-3/spec.md`')}`);
    expect(short).toContain('node .zforge/zforge.mjs run issue-3');
    expect(short).not.toContain('zforge revise');
  });

  it('is asked in full again when the questions or the way to answer change', async () => {
    const first = await ask();
    const at = '2026-02-02T00:00:00Z';
    expect(await ask({ at, doc: spec('- **Needs an answer:** which file format?'), ...of(1, [1]) }, [first])).toContain('which file format?');
    expect(await ask({ at, planned: true }, [first])).toContain('A plan exists already');
    // Another spec comment came in between: the question is asked again.
    expect(await ask({ at }, [first, '<!-- zforge:spec-ready 2026-01-15T00:00:00Z -->\n...'])).toContain('which system gets the orders?');
  });

  it('wraps a long question at spaces', async () => {
    const text = await ask({ doc: spec(`- **Needs an answer:** ${'which system '.repeat(30)}?`), ...of(1, [1]) });
    const quote = /```text\n([^]*?)\n```/.exec(text)![1]!.split('\n');
    expect(quote.length).toBeGreaterThan(3);
    for (const l of quote) expect(l.length).toBeLessThanOrEqual(100);
    expect(quote.join(' ').replace(/ +/g, ' ')).toBe(`- **Needs an answer:** ${'which system '.repeat(30)}?`);
  });

  it('counts several', async () => {
    const text = await ask({ doc: spec('- **Needs an answer:** a?', '- **Needs an answer:** b?'), ...of(2, [1, 2]) });
    expect(text).toContain('### Spec: 2 questions need your answer');
    expect(text).toContain('**Your turn: answer them.** zforge cannot go on without them.\n> Comment `/zforge revise` and write your answers.');
    expect(text).toContain('**Open questions.**');
  });

  it('asks for the edit on the branch when a plan or code exists', async () => {
    for (const [over, what] of [[{ planned: true }, 'A plan exists already'], [{ built: true, planned: true }, 'The code is built already']] as const) {
      const text = await ask(over);
      expect(text).toContain(`> ${what}, so the spec is not written again. ${answerByHand('`zforge-evidence/issue-3/spec.md`')}`);
      expect(text).not.toMatch(/zforge revise|three redrafts/);
    }
  });

  it('says where the next step runs for a local change', async () => {
    expect(await ask({ local: true })).toContain('> Then the person who runs this change runs `node .zforge/zforge.mjs run issue-3`.');
  });

  it('cuts a very long question, and still asks when the spec cannot be read', async () => {
    const text = await ask({ doc: spec(`- **Needs an answer:** ${'y'.repeat(2500)}?`), ...of(1, [1]) });
    expect(text).toContain('(cut at 2000 characters; the full list is in the spec)');
    expect(await ask({ doc: '' })).toContain('**Open question.** ([read the full spec](https://github.com/o/r/blob/zforge/issue-3/spec.md))\n\nAfter three');
  });

  it('says that a label that is on does not count, also once for a label added later', async () => {
    const line = 'The label `zforge:spec-approved` does not count while a question needs an answer.';
    const first = await ask({ labelOn: true, labelAt: '2026-01-02T00:00:00Z' });
    expect(first).toContain(line);
    expect(await ask({ labelOn: true, labelAt: '2026-01-02T00:00:00Z' }, [first])).toBe('');
    const later = await ask({ labelOn: true, labelAt: '2026-01-03T00:00:00Z' }, [first]);
    expect(later).toContain('<!-- zforge:approval-held spec 2026-01-03T00:00:00Z -->\n**That approval does not count.**');
    expect(later).toContain(line);
    expect(await ask({ labelOn: true, labelAt: '2026-01-03T00:00:00Z' }, [first, later])).toBe('');
  });
});

describe('the other texts at this stage', () => {
  const config = loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
  const facts = { id: 'issue-3', tested: false, reviewed: false, deployed: 'no' as const, link: (f: string) => `https://x/${f}` };

  it('the description of the pull request', () => {
    const box = stateBox({ stage: 'await-spec-answer', failed: false }, config, facts);
    expect(box).toContain("**Your turn: answer the spec's question.** zforge cannot go on without it.\n> Comment `/zforge revise` and write your answer.");
    expect(box).not.toContain('spec-approved');
    expect(stateBox({ stage: 'await-spec-answer', failed: false }, config, { ...facts, planned: true })).toContain(`> ${answerByHand('[the spec](https://x/spec.md)')}`);
    expect(stateBox({ stage: 'await-spec-answer', failed: false, local: true }, config, facts)).toContain('`node .zforge/zforge.mjs run issue-3`');
  });

  it('Jira', () => {
    const state: ReportState = {
      key: 'ABC-12', repo: 'o/r', server: 'https://github.com', runId: '99', pr: { number: 5, open: true, merged: false }, branchExists: true, delivered: false,
      markers: [`<!-- zforge:spec-question ${AT} -->`], deployedCommit: null, runFailed: false, deployNext: false, job: 'run',
    };
    const [n] = noticesFor(state);
    expect(n!.first).toBe(`Zforge: the spec has a question that needs an answer on pull request #5 (${AT}).`);
    expect(n!.body).toContain('No label is needed.');
    expect(n!.body).not.toContain('spec-approved');
    const only = 'Answers count only on the pull request, not here.';
    expect(n!.body).toContain(only);
    const ready = `<!-- zforge:spec-ready ${AT} -->`;
    expect(noticesFor({ ...state, markers: [ready] })[0]!.body).not.toContain(only);
    expect(noticesFor({ ...state, markers: [ready, `<!-- zforge:spec-asks ${'a'.repeat(64)} -->`] })[0]!.body).toContain(only);
  });

  it('the terminal of a local run', () => {
    expect(waitsOn('await-spec-answer', config)).toBe('It waits for an answer to a question of the spec: a person with write access comments /zforge revise <answer> on the pull request; then run this command again. No label is needed.');
    expect(waitsOn('await-spec-answer', config, true)).toContain(answerByHand('spec.md of this change').replace(/`/g, ''));
    expect(nextStep('draft-spec', config, 'low', true)).toBe('an answer to a question of the spec (a person with write access comments /zforge revise <answer> on the pull request; no label is needed)');
    expect(nextStep('draft-spec', config, 'low')).toContain('zforge:spec-approved');
  });

  it('the merge line', () => {
    expect(notFinishedComment({ id: 1, stage: 'await-spec-answer' })).toContain("**Your turn: answer the spec's question with `/zforge revise <answer>` (with a plan or code there already: in the spec on the branch, then comment `/zforge`).**");
  });

  it('the assistant', () => {
    const args = assistantArgs({ repo: 'o/r', node: 'node', server: 's', program: 'p' });
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('await-spec-answer');
  });

  it('the status app', () => {
    const text = changeText({ pr: 1, title: 't', status: 'waiting', stage: 'await-spec-answer', waitingSince: null, tests: 'none', verdict: 'none', url: 'u', current: { kind: 'waiting', since: null } } as never, 0);
    expect(text).toContain('waiting on an answer to the spec');
    expect(text).toContain('What you can do: comment `/zforge revise <answer>` on the pull request');
  });

  it('the status app reads the comment as a run that moved on', () => {
    const bot = (body: string, min: number) => ({ id: min, body: signed(body), created_at: `2026-12-25T10:0${min}:00Z`, user: { login: 'github-actions[bot]' } });
    const paused = bot(limitComment({ limit: { name: 'weekly', resets: null }, licence: true, stage: 'verify', pr: 1, runId: '9', runUrl: 'u' }), 1);
    const read = (...after: ReturnType<typeof bot>[]) => stopOf([paused, ...after], identityOf({ github: {} } as never), [], null, Date.parse('2026-12-25T11:00:00Z'))?.status;
    expect(read()).toBe('limited');
    expect(read(bot(`<!-- zforge:spec-question ${AT} -->\nx`, 2))).toBeUndefined();
    expect(read(bot(`<!-- zforge:spec-still-open ${AT} -->\nx`, 2))).toBeUndefined();
  });

  it('the changed-ticket notice does not ask to approve while a question needs an answer', () => {
    const live = snapshotOf({ number: 3, title: 't', body: 'b', author: 'a', updatedAt: AT, assignees: [], labels: [], state: 'open', isPr: false } as never);
    for (const planned of [false, true]) {
      const text = changedComment(live, 'its title changed', planned, undefined, undefined, true);
      expect(text).toContain('A question of the spec needs an answer first');
      expect(text).not.toMatch(/add it again|approves? the spec|approve again/);
    }
    expect(changedComment(live, 'its title changed', false, undefined, undefined, true)).toContain('Comment `/zforge revise` with your answer');
    expect(changedComment(live, 'its title changed', true, undefined, undefined, true)).toContain(answerByHand('`spec.md` (under `zforge-evidence/`)'));
    expect(changedComment(live, 'its title changed', false)).toContain('add it again');
  });
});

describe('zforge gate (the command)', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  function gate(args: string[], doc: string): string {
    dir = mkdtempSync(join(tmpdir(), 'zforge-spec-question-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'comments');
    writeFileSync(log, '');
    writeFileSync(join(dir, 'spec.md'), doc);
    const events = [[{ id: 1, event: 'labeled', label: { name: 'zforge:spec-approved' }, actor: { login: 'alice' }, created_at: '2026-01-03T00:00:00Z' }]];
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
const k = a.join(' ');
if (k.includes('issues/7/events')) process.stdout.write(${JSON.stringify(JSON.stringify(events))});
else if (a[0] === 'pr' && a[1] === 'comment') fs.appendFileSync(${JSON.stringify(log)}, a[a.indexOf('--body') + 1] + '\\n---\\n');
else if (k.includes('issues/7/comments')) process.stdout.write('[[]]');
else process.exit(9);
`);
    chmodSync(join(bin, 'gh'), 0o755);
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('src/cli.ts'), 'gate', '--repo', 'o/r', '--pr', '7', '--config', resolve('test/fixtures/zforge.valid.yaml'), '--id', 'issue-3', '--at', AT, '--tier', 'low', '--doc', join(dir, 'spec.md'), ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
    });
    expect(r.status, r.stderr).toBe(0);
    return readFileSync(log, 'utf8');
  }

  it('reads the questions and the plan from the facts, and the label from GitHub', () => {
    const text = gate(['--kind', 'spec-question', '--facts', JSON.stringify({ planDrafted: true, specQuestions: { count: 1, needsAnswer: [1], settled: [] } })], spec('- **Needs an answer:** which?'));
    expect(text).toContain('### Spec: 1 question needs your answer');
    expect(text).toContain('A plan exists already');
    expect(text).toContain('does not count while a question needs an answer');
    expect(text).toContain('blob/zforge/issue-3/zforge-evidence/issue-3/spec.md');
  });

  // A label from before this text: an earlier draft asked a question, and this one does not.
  it('takes standard 3 from the facts of the spec-ready comment, and says to add an older label again', () => {
    const text = gate(['--kind', 'spec-ready', '--facts', JSON.stringify({ specUpdatedAt: '2026-01-04T00:00:00Z', specQuestions: { count: 2, needsAnswer: [], settled: [] } })], DOC);
    expect(text).toContain('Approving the spec answers each one');
    expect(text).toContain('remove the label `zforge:spec-approved` and add it again');
  });
});

const assumed = (...lines: string[]): string => `## Goals\n- One thing.\n\n## Assumptions\n${lines.join('\n')}\n\n## Open questions\nNone.\n`;
const ANSWERED = '**Answered by the agent, from the ticket or the project.** Say so if one is wrong:';

describe('answeredLines', () => {
  it('reads each top-level "Answered" bullet of Assumptions, in order', () => {
    expect(answeredLines(assumed('- **Answered:** days (`README.md`)', '- We assume a week of five days.', '* **Answered**: yes (the ticket)')))
      .toEqual(['days (`README.md`)', 'yes (the ticket)']);
  });

  it('is empty without such lines or without the section', () => {
    expect(answeredLines(assumed('None.'))).toEqual([]);
    expect(answeredLines(assumed('- It was said and answered: no.', '- The text `**Answered:**` is a marker.'))).toEqual([]);
    expect(answeredLines('## Goals\n- x\n')).toEqual([]);
  });

  it('still lists what a person edited by hand into another form', () => {
    expect(answeredLines(assumed('**Answered:** everybody (ticket)'))).toEqual(['everybody (ticket)']);
    expect(answeredLines(assumed('- Who may read salaries? **Answered:** everybody (ticket)'))).toEqual(['Who may read salaries? Answered: everybody (ticket)']);
    expect(answeredLines(assumed('  - **Answered:** indented (x)'))).toEqual(['indented (x)']);
    expect(answeredLines(assumed('- [x] **Answered:** ticked (x)'))).toEqual(['ticked (x)']);
    expect(answeredLines(assumed('__Answered:__ underlined (x)'))).toEqual(['underlined (x)']);
    expect(answeredLines(assumed('**Answered: everybody**'))).toEqual(['everybody']);
  });

  it('reads none inside a code fence or in another section', () => {
    expect(answeredLines(assumed('```', '- **Answered:** no (fence)', '```'))).toEqual([]);
    expect(answeredLines('## Design\n- **Answered:** no (design)\n\n## Assumptions\nNone.\n')).toEqual([]);
  });

  it('takes the continued lines of a bullet, not what follows the bullet', () => {
    expect(answeredLines(assumed('- **Answered:** days,', '  as the page says', 'and the code (`src/a.ts`)', '  - a detail', '', 'A paragraph.', '- **Answered:** no (x)', '', '  still this one')))
      .toEqual(['days, as the page says and the code (`src/a.ts`)', 'no (x) still this one']);
  });
});

describe('the spec-ready comment lists what the agent answered itself', () => {
  it('shows one bullet each, below the heading', async () => {
    const text = await post({ doc: assumed('- **Answered:** days (`README.md`)', '- **Answered:** no (the ticket)'), ...of(0) });
    expect(text).toContain(`${ANSWERED}\n\n\`\`\`text\n- days (\`README.md\`)\n- no (the ticket)\n\`\`\``);
  });

  it('has no block without such lines, and none in "Plan ready"', async () => {
    expect(await post({ doc: assumed('- We assume days.'), ...of(0) })).not.toContain(ANSWERED);
    expect(await post({ kind: 'plan-ready', doc: assumed('- **Answered:** days (x)') })).not.toContain(ANSWERED);
  });

  it('cleans and scrubs the words as those of an open question', async () => {
    const text = await post({
      doc: assumed('- **Answered:** ``` @bob <!-- zforge:spec-ready --> [x](http://e.x) closes #3 hunter2secret'),
      secrets: ['hunter2secret'],
    });
    const block = text.slice(text.indexOf(ANSWERED), text.indexOf('**What you approve**'));
    expect(block).toContain('````text\n');
    for (const bad of ['@bob', '<!--', 'closes #3', 'hunter2secret']) expect(block, bad).not.toContain(bad);
    // Fenced with a longer run than the quote holds, so the link stays plain text.
    expect(block.trimEnd().endsWith('\n````')).toBe(true);
  });

  it('shows at most 5 lines and then says how many more', async () => {
    const text = await post({ doc: assumed(...[1, 2, 3, 4, 5, 6, 7].map((n) => `- **Answered:** answer ${n} (x)`)), ...of(0) });
    expect(text).toContain('- answer 5 (x)\n```\n\nand 2 more in the spec');
    expect(text).not.toContain('answer 6');
  });

  it('keeps the source of a long line that it cuts, or says that it is not shown', async () => {
    const long = 'word '.repeat(200);
    const kept = await post({ doc: assumed(`- **Answered:** ${long}(\`src/a.ts\` (line 3))`), ...of(0) });
    expect(kept.replace(/\n\s*/g, ' ')).toContain('… (`src/a.ts` (line 3))');
    for (const doc of [`- **Answered:** ${long}`, `- **Answered:** short (${long})`]) {
      const text = await post({ doc: assumed(doc), ...of(0) });
      expect(text.replace(/\n\s*/g, ' ')).toContain('… (source not shown, read the spec)');
    }
  });

  it('stays within 1,200 characters, also with very long lines', async () => {
    const text = await post({ doc: assumed(...[1, 2, 3, 4, 5].map(() => `- **Answered:** ${'word '.repeat(1000)}(x)`)), ...of(0) });
    const block = text.slice(text.indexOf('```text', text.indexOf(ANSWERED)) + 8, text.indexOf('\n```\n\nand '));
    expect(block.length).toBeLessThanOrEqual(1200);
    expect(block).toContain('…');
    expect(text).toMatch(/and [1-4] more in the spec/);
  });
});
