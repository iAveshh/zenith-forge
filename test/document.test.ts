import { describe, it, expect } from 'vitest';
import { checkDocument, hasJiraId, criteriaCount, docOpts, missingCriteria, specTitle, SPEC_HEADINGS, PR_HEADINGS, openQuestionList, questionFacts, questionFormProblems, shownQuestions, answeredProblems } from '../src/evidence/document.js';
import { GOOD_PR, GOOD_SPEC } from './helpers/docs.js';

const build = (title: string, headings: readonly string[], bodies: Record<string, string> = {}): string =>
  `${title}\n\n` + headings.map((h) => `## ${h}\n\n${bodies[h] ?? 'Something real.'}\n`).join('\n');

const goodSpec = build('# Show TB sizes (issue-19, #19)', SPEC_HEADINGS);
const goodPr = build('# Show TB sizes', PR_HEADINGS);
const without = (doc: string, heading: string): string => doc.replace(new RegExp(`${heading}\\n\\n[^\\n]*\\n\\n?`), '');
const swap = (doc: string, a: string, b: string): string => doc.replace(a, '@@').replace(b, a).replace('@@', b);
const setBody = (doc: string, h: string, body: string): string => doc.replace(new RegExp(`(## ${h}\\n\\n)[^\\n]*`), `$1${body}`);
const titled = (title: string): string => goodSpec.replace(/^# [^\n]*/, title);

describe('checkDocument', () => {
  it('accepts a well-formed spec', () => {
    expect(checkDocument('spec', goodSpec)).toEqual([]);
  });
  it('names a missing and an out-of-order heading', () => {
    expect(checkDocument('spec', without(goodSpec, '## Alternatives'))).toContain('missing section: Alternatives');
    expect(checkDocument('spec', swap(goodSpec, '## Goals', '## Non-goals'))).toContain('section out of order: Non-goals');
  });
  it('treats filler as empty only in required sections', () => {
    expect(checkDocument('spec', setBody(goodSpec, 'Design', 'N/A.'))).toContain('empty section: Design');
    expect(checkDocument('spec', setBody(goodSpec, 'Design', ''))).toContain('empty section: Design');
    expect(checkDocument('spec', setBody(goodSpec, 'Design', '-'))).toContain('empty section: Design');
    expect(checkDocument('spec', setBody(goodSpec, 'Design', 'tbd'))).toContain('empty section: Design');
    expect(checkDocument('spec', setBody(goodSpec, 'Open questions', 'None'))).toEqual([]);
    expect(checkDocument('spec', setBody(goodSpec, 'Assumptions', 'None.'))).toEqual([]);
  });
  it('refuses an unknown ## heading and allows ### subheadings', () => {
    expect(checkDocument('spec', goodSpec + '\n## Extras\n\nx\n')).toContain('unknown section: Extras');
    expect(checkDocument('spec', setBody(goodSpec, 'Design', '### Detail\n\ntext'))).toEqual([]);
  });
  it('reports a missing title line', () => {
    expect(checkDocument('spec', goodSpec.replace(/^# [^\n]*\n/, ''))).toContain('missing title line');
    expect(checkDocument('pr', goodPr.replace(/^# [^\n]*\n/, ''))).toContain('missing title line');
  });
  it('pr.md: same rules with PR_HEADINGS; Out of scope may be None', () => {
    expect(checkDocument('pr', goodPr)).toEqual([]);
    expect(checkDocument('pr', setBody(goodPr, 'Out of scope', 'None'))).toEqual([]);
    expect(checkDocument('pr', setBody(goodPr, 'Why', 'None'))).toContain('empty section: Why');
    expect(checkDocument('pr', without(goodPr, '## How verified'))).toContain('missing section: How verified');
    expect(checkDocument('pr', goodSpec)).toContain('unknown section: Problem');
  });
  it('pr.md: Project template is optional, last and may say None', () => {
    const tail = (body: string): string => `${goodPr}\n## Project template\n\n${body}\n`;
    expect(checkDocument('pr', tail('### Checklist\n\n- [x] Tests added'))).toEqual([]);
    expect(checkDocument('pr', tail('None'))).toEqual([]);
    expect(PR_HEADINGS).not.toContain('Project template');
    const before = goodPr.replace('## Out of scope', '## Project template\n\nNone\n\n## Out of scope');
    expect(checkDocument('pr', before)).toEqual(['section out of order: Project template']);
    const first = goodPr.replace('## Why', '## Project template\n\nNone\n\n## Why');
    expect(checkDocument('pr', first)).toEqual(['section out of order: Project template']);
    expect(checkDocument('pr', `${tail('None')}\n## Project template\n\nNone\n`)).toContain('section out of order: Project template');
    expect(checkDocument('spec', `${goodSpec}\n## Project template\n\nNone\n`)).toContain('unknown section: Project template');
  });
  it('with a Jira key the spec title must carry a valid id', () => {
    expect(checkDocument('spec', goodSpec, { jiraKey: 'ABC' })).toContain('spec title needs a Jira id like ABC-123');
    expect(checkDocument('spec', titled('# Show TB sizes (issue-19, #19, ABC-42)'), { jiraKey: 'ABC' })).toEqual([]);
    expect(checkDocument('spec', titled('# Show TB sizes (issue-19, ABC-0)'), { jiraKey: 'ABC' })).not.toEqual([]);
    expect(checkDocument('spec', titled('# Show TB sizes (issue-19, XABC-4)'), { jiraKey: 'ABC' })).not.toEqual([]);
    expect(checkDocument('pr', goodPr, { jiraKey: 'ABC' })).toEqual([]);
  });
});

describe('specTitle', () => {
  it('splits the title and the Jira id', () => {
    expect(specTitle(titled('# Show TB sizes (issue-19, #19, ABC-42)'))).toEqual({ title: 'Show TB sizes (issue-19, #19, ABC-42)', jiraId: 'ABC-42' });
    expect(specTitle(goodSpec)?.jiraId).toBeNull();
    expect(specTitle('no title\n')).toBeNull();
  });
});

describe('checkDocument: markdown details', () => {
  it('reads CRLF line endings', () => {
    expect(checkDocument('spec', goodSpec.replace(/\n/g, '\r\n'))).toEqual([]);
  });
  it('ignores a ## line inside a fenced block (also a longer fence)', () => {
    const fenced = setBody(goodSpec, 'Design', '```\n## Bogus\n```');
    expect(checkDocument('spec', fenced)).toEqual([]);
    const long = setBody(goodSpec, 'Design', '````\n```\n## Bogus\n```\n````');
    expect(checkDocument('spec', long)).toEqual([]);
    const tilde = setBody(goodSpec, 'Design', '~~~\n```\n## Bogus\n~~~');
    expect(checkDocument('spec', tilde)).toEqual([]);
  });
  it('reports a duplicate heading', () => {
    expect(checkDocument('spec', goodSpec + '\n## Goals\n\nAgain.\n')).toContain('section out of order: Goals');
  });
  it('accepts a heading indented by up to 3 spaces, not 4', () => {
    expect(checkDocument('spec', goodSpec.replace('## Goals', '   ## Goals'))).toEqual([]);
    expect(checkDocument('spec', goodSpec.replace('## Goals', '    ## Goals'))).toContain('missing section: Goals');
  });
  it('treats _No response_ and ellipses as empty', () => {
    for (const f of ['_No response_', '...', '…', '. . .']) expect(checkDocument('spec', setBody(goodSpec, 'Design', f)), f).toContain('empty section: Design');
    expect(checkDocument('spec', setBody(goodSpec, 'Assumptions', '_No response_'))).toEqual([]);
  });
});

describe('a Jira change (its id is a Jira key)', () => {
  const titled = (t: string) => GOOD_SPEC.replace('# Add a thing', t);
  it('the spec title carries exactly the change id', () => {
    expect(docOpts('ABC', 'ABC-12', true)).toEqual({ jiraKey: 'ABC', jiraId: 'ABC-12' });
    expect(docOpts('ABC', 'ABC-12')).toEqual({ jiraKey: 'ABC' });
    expect(docOpts('ABC', 'issue-3')).toEqual({ jiraKey: 'ABC' });
    expect(docOpts(undefined, 'ABC-12')).toEqual({});
    expect(checkDocument('spec', titled('# Add a thing (ABC-12)'), docOpts('ABC', 'ABC-12', true))).toEqual([]);
    expect(checkDocument('spec', titled('# Add a thing (ABC-7)'), docOpts('ABC', 'ABC-12', true))).toContain('spec title must carry the Jira id of this change, ABC-12, and no other');
    expect(checkDocument('spec', titled('# Add a thing (ABC-12, ABC-7)'), docOpts('ABC', 'ABC-12', true))).not.toEqual([]);
    expect(checkDocument('spec', titled('# Add a thing'), docOpts('ABC', 'ABC-12', true))).toContain('spec title needs a Jira id like ABC-123');
  });
});

describe('acceptance criteria and their lines in pr.md (docStandard 2)', () => {
  const spec = (criteria: string): string => GOOD_SPEC.replace('## Acceptance criteria\nThe thing works.\n', `## Acceptance criteria\n${criteria}\n`);
  const pr = (verified: string, extra = ''): string => GOOD_PR.replace('## How verified\nThe tests pass.\n', `## How verified\n${verified}\n`).replace('## Why\n', `## Why\n${extra}`);
  const three = spec('- The thing works.\n- It is fast.\n  - nested detail, not counted\n- [ ] It is logged.');

  it('criteriaCount counts the top-level list items only', () => {
    expect(criteriaCount(three)).toBe(3);
    expect(criteriaCount(spec('1. one\n2. two'))).toBe(2);
  });
  it('criteriaCount is 0 for prose criteria and a missing section', () => {
    expect(criteriaCount(GOOD_SPEC)).toBe(0);
    expect(criteriaCount(spec('It works, and it is fast.\nAlso logged.'))).toBe(0);
    expect(criteriaCount('# Spec\n\n## Problem\nx\n')).toBe(0);
  });
  it('criteriaCount respects code fences', () => {
    expect(criteriaCount(spec('- one\n\n```\n- not a criterion\n- nor this\n```\n- two'))).toBe(2);
  });
  it('criteriaCount does not count a thematic break as a criterion', () => {
    expect(criteriaCount(spec('- one\n\n* * *\n\n- two\n- - -\n***\n---\n  _ _ _\n- three'))).toBe(3);
    expect(criteriaCount(spec('* * *\n- - -'))).toBe(0);
  });
  it('missingCriteria accepts a bold AC label: - **AC1**: ...', () => {
    expect(missingCriteria(three, pr('- **AC1**: test/a.test.ts - passed\n**AC2**: manual - passed\n- AC3: c - passed'))).toEqual([]);
    expect(missingCriteria(three, pr('- **AC10**: x\n- **AC2**: y\n- AC3: z'))).toEqual([1]);
  });
  it('missingCriteria: all present, none missing', () => {
    expect(missingCriteria(three, pr('- AC1: test/a.test.ts "works" - passed\n- AC2: manual check - passed\n* AC3 - not verified'))).toEqual([]);
    expect(missingCriteria(three, pr('AC1: a\n  - AC2: b\n+ AC3 c'))).toEqual([]);
  });
  it('missingCriteria names the missing numbers', () => {
    expect(missingCriteria(three, pr('- AC1: a - passed\n- AC3: c - passed'))).toEqual([2]);
    expect(missingCriteria(three, pr('The tests pass.'))).toEqual([1, 2, 3]);
  });
  it('AC10 does not satisfy AC1', () => {
    const many = spec(Array.from({ length: 10 }, (_, i) => `- criterion ${i + 1}`).join('\n'));
    const lines = Array.from({ length: 10 }, (_, i) => `- AC${i + 1}: t - passed`).filter((l) => !l.startsWith('- AC1:')).join('\n');
    expect(missingCriteria(many, pr(lines))).toEqual([1]);
  });
  it('lines outside "How verified" do not count, nor lines in a code fence', () => {
    expect(missingCriteria(three, pr('- AC1: a - passed\n- AC3: c - passed', '- AC2: claimed under Why\n'))).toEqual([2]);
    expect(missingCriteria(three, pr('- AC1: a - passed\n```\n- AC2: in a fence\n```\n- AC3: c - passed'))).toEqual([2]);
  });
  it('prose criteria ask for nothing', () => {
    expect(missingCriteria(GOOD_SPEC, GOOD_PR)).toEqual([]);
  });
});

describe('hasJiraId (the ticket text, before an agent runs)', () => {
  it('finds an id of the project as free text writes it', () => {
    for (const t of ['KAN-5', 'KAN-5: add', 'Fixes KAN-5.', '(KAN-12)', '**KAN-5**', 'https://x.atlassian.net/browse/KAN-5', '### Jira ticket\n\nKAN-5']) expect(hasJiraId(t, 'KAN'), t).toBe(true);
  });
  it('is lenient about underscores, a branch name and lower case, which the agent can read an id from', () => {
    for (const t of ['_KAN-5_', '__KAN-5__', 'KAN-5-add-login', 'feature/KAN-5-login', 'kan-5']) expect(hasJiraId(t, 'KAN'), t).toBe(true);
  });
  it('an id inside an HTML comment (an issue template) does not count', () => {
    for (const t of ['<!-- e.g. KAN-123 -->', '### Jira ticket\n<!--\ne.g. KAN-123\n-->\nnone']) expect(hasJiraId(t, 'KAN'), t).toBe(false);
    expect(hasJiraId('<!-- e.g. KAN-123 -->\nKAN-5\n<!-- end -->', 'KAN')).toBe(true);
  });
  it('the spec title stays strict', () => {
    for (const id of ['_ABC-5_', '__ABC-5__', 'ABC-5-add-login', 'feature/ABC-5-login', 'abc-5']) {
      expect(checkDocument('spec', goodSpec.replace(/^# .*$/m, `# Add a thing ${id}`), { jiraKey: 'ABC' }), id).toContain('spec title needs a Jira id like ABC-123');
    }
  });
  it('not another project, a placeholder, a part of a word or a number with a leading zero', () => {
    for (const t of ['', 'ABC-5', 'KAN-<number>', 'KAN-', 'KAN-0', 'KAN-05', 'XKAN-5', 'KAN-5x', 'the KAN board, 5']) expect(hasJiraId(t, 'KAN'), t).toBe(false);
  });
});

const OUTSIDE = 'open questions: text outside the list; put each question in its own list item, and indent by two spaces what belongs to a question';

describe('open questions and their two forms (docStandard 3)', () => {
  const spec = (body: string): string => GOOD_SPEC.replace(/## Open questions\n[\s\S]*$/, `## Open questions\n${body}\n`);
  const forms = (body: string): string[] => openQuestionList(spec(body)).map((q) => q.form);
  const DEF = '- Should sick leave count? **If you approve:** no, only holiday counts.';
  const NEEDS = '- **Needs an answer:** which system gets the orders?';

  it('reads each form, and numbers a mix from 1 in order', () => {
    expect(forms(DEF)).toEqual(['default']);
    expect(forms(NEEDS)).toEqual(['needs-answer']);
    const list = openQuestionList(spec(`${DEF}\n${NEEDS}\n- Which colour?`));
    expect(list.map((q) => [q.n, q.form])).toEqual([[1, 'default'], [2, 'needs-answer'], [3, 'none']]);
    expect(list[0]!.text).toBe(DEF);
    expect(list[2]!.text).toBe('- Which colour?');
  });
  it('takes a marker in any case, with the colon inside or outside the bold, and wrapped', () => {
    expect(forms('- A? **IF YOU APPROVE**: yes')).toEqual(['default']);
    expect(forms('- A? __if you approve:__ yes')).toEqual(['default']);
    expect(forms('- A? **If you\n  approve:** yes')).toEqual(['default']);
    expect(forms('- A? **needs an answer**')).toEqual(['needs-answer']);
    expect(forms('- A? **If you approve** yes')).toEqual(['none']);
  });
  it('takes "Needs an answer" in plain text at the start of an item', () => {
    expect(forms('- Needs an answer: which one?')).toEqual(['needs-answer']);
    expect(forms('1. [ ] needs an answer, which one?')).toEqual(['needs-answer']);
    expect(forms('- Which one? Nobody needs an answer here. **If you approve:** the first')).toEqual(['default']);
  });
  it('a nested or later line that needs an answer holds the item with a default', () => {
    expect(forms(`${DEF}\n  - **Needs an answer:** and who pays?`)).toEqual(['needs-answer']);
    expect(forms(`${DEF}\n  - Needs an answer: and who pays?`)).toEqual(['needs-answer']);
    expect(forms(`${DEF}\n\nNeeds an answer: and who pays?`)).toEqual(['needs-answer']);
  });
  it('counts no marker inside a code fence or inline code', () => {
    expect(forms('- A?\n  ```\n  **If you approve:** no\n  ```')).toEqual(['none']);
    expect(forms('- A? `**If you approve:** no`')).toEqual(['none']);
    expect(forms('- A? ``**Needs an answer:** ` x``')).toEqual(['none']);
    expect(forms('- A?\n  ~~~\n  **Needs an answer:** x\n  ~~~')).toEqual(['none']);
    // An escaped backtick opens no code.
    expect(forms('- A? \\` **Needs an answer:** `x`')).toEqual(['needs-answer']);
    expect(forms('- A? **If you approve:** `utf-8`')).toEqual(['default']);
  });
  it('a fence that nothing closes hides nothing and settles nothing', () => {
    expect(forms('- A? **If you approve:** no\n```\n- **Needs an answer:** b')).toEqual(['none', 'needs-answer']);
    // A fence inside an item ends with its item.
    expect(forms('- A?\n  ```\n  code\n- **Needs an answer:** b\n  ```\n  c\n  ```')).toEqual(['none', 'needs-answer']);
    expect(questionFormProblems(spec('- A? **If you approve:** no\n```'))).toEqual(['open question 1: a code fence is not closed']);
  });
  it('an empty answer is no default; none, no and nothing are answers', () => {
    for (const empty of ['', 'TBD', 'tbd.', '-', 'N/A', 'n/a.', '...', '…', '_no response_', '`TBD`']) expect([empty, ...forms(`- A? **If you approve:** ${empty}`)]).toEqual([empty, 'none']);
    for (const yes of ['none', 'No.', 'nothing', '0']) expect([yes, ...forms(`- A? **If you approve:** ${yes}`)]).toEqual([yes, 'default']);
    expect(forms('- **If you approve:** no')).toEqual(['none']);
    expect(forms('- [ ] **If you approve:** no')).toEqual(['none']);
    expect(forms('- A? **If you approve:** no. **If you approve:** yes')).toEqual(['none']);
  });
  it('both forms: needs an answer wins, and write names it', () => {
    const both = spec('- A? **If you approve:** no. **Needs an answer:** which?');
    expect(openQuestionList(both)[0]!.form).toBe('needs-answer');
    expect(questionFormProblems(both)).toEqual(['open question 1 has both forms']);
  });
  it('None entries take no number', () => {
    expect(openQuestionList(spec('None.'))).toEqual([]);
    expect(openQuestionList(spec('- None'))).toEqual([]);
    expect(openQuestionList(spec(`- None\n${NEEDS}`)).map((q) => q.n)).toEqual([1]);
    expect(openQuestionList('# T\n\n## Problem\nx\n')).toEqual([]);
  });
  it('a paragraph is one question, and text before the list is its own', () => {
    expect(forms('Should it be blue?\nOr red? **If you approve:** blue')).toEqual(['default']);
    expect(questionFormProblems(spec('Should it be blue? **If you approve:** yes'))).toEqual([]);
    expect(forms(`Which system?\n\n${DEF}`)).toEqual(['none', 'default']);
    expect(forms(`**Needs an answer:** which system?\n\n${DEF}`)).toEqual(['needs-answer', 'default']);
    expect(questionFormProblems(spec(`Which system?\n\n${DEF}`))).toEqual([OUTSIDE]);
  });
  it('two paragraphs without a list: the default of the first does not answer the second', () => {
    const t = spec('Which colour? **If you approve:** blue.\n\nWho may read the addresses?');
    expect(openQuestionList(t).map((q) => q.form)).toEqual(['none']);
    expect(questionFormProblems(t)).toEqual([OUTSIDE]);
  });
  it('a list indented as a whole is still a list, and a thematic break is no question', () => {
    expect(forms('  - A? **If you approve:** no\n  - B?')).toEqual(['default', 'none']);
    // A break ends the list, so the default above it answers nothing.
    expect(forms(`${DEF}\n\n- - -\n\n${NEEDS}`)).toEqual(['none', 'needs-answer']);
  });
  it('reads CRLF and a ## line inside a fence', () => {
    expect(openQuestionList(spec(`${DEF}\n${NEEDS}`).replace(/\n/g, '\r\n')).map((q) => q.form)).toEqual(['default', 'needs-answer']);
    expect(forms(`${DEF}\n  \`\`\`\n## Not a heading\n  \`\`\`\n${NEEDS}`)).toEqual(['default', 'needs-answer']);
  });
  it('questionFormProblems: one line for each question without exactly one form', () => {
    expect(questionFormProblems(spec(`${DEF}\n${NEEDS}`))).toEqual([]);
    expect(questionFormProblems(spec('None.'))).toEqual([]);
    expect(questionFormProblems(spec(`${DEF}\n- B?\n- C? **If you approve:**\n- **If you approve:** x\n- E? **If you approve:** a **If you approve:** b`))).toEqual([
      'open question 2 needs one of the forms "**If you approve:** <answer>" or "**Needs an answer:** <question>"',
      'open question 3: nothing after "If you approve"',
      'open question 4: nothing before "If you approve"',
      'open question 5 has "If you approve" more than once',
    ]);
  });
  it('questionFacts: the count and the numbers that need an answer, nothing settled', () => {
    expect(questionFacts(spec(`${DEF}\n${NEEDS}\n- C?`))).toEqual({ count: 3, needsAnswer: [2], settled: [] });
    expect(questionFacts(spec('None.'))).toEqual({ count: 0, needsAnswer: [], settled: [] });
  });
  it('a paragraph after an item is no part of it, so the default above does not answer it', () => {
    const t = spec(`${DEF}\n\nAnd who can read the file?\n\n${DEF}`);
    expect(openQuestionList(t).map((q) => q.form)).toEqual(['none', 'default']);
    expect(questionFormProblems(t)).toEqual([OUTSIDE]);
    expect(forms(`${DEF}\n\n  More about it.\nwrapped`)).toEqual(['default']);
  });
  it('shownQuestions: whole questions while they fit, none after the first that does not', () => {
    const q = (n: number): string => `- ${'x'.repeat(n - 25)}? **If you approve:** y`;
    expect(q(100)).toHaveLength(100);
    const shown = (body: string): number[] => shownQuestions(spec(body)).map((x) => x.n);
    expect(shown(q(2000))).toEqual([1]);
    expect(shown(q(2001))).toEqual([]);
    expect(shown(`${q(1000)}\n${q(999)}`)).toEqual([1, 2]);
    expect(shown(`${q(1000)}\n${q(1000)}\n${DEF}`)).toEqual([1]);
  });
});

describe('open questions, fail closed (standard 3)', () => {
  const spec = (body: string): string => `## Open questions\n${body}\n`;
  const forms = (body: string): string[] => openQuestionList(spec(body)).map((q) => q.form);
  const Q = '- Keep the address? **If you approve:** yes';

  it('reads "needs an answer" with a colon or a dash anywhere, at a line start after markup, or inside bold', () => {
    for (const tail of [
      '\n### Needs an answer: who may read it?', ' Needs an answer: who?', ' also needs an answer - who?', ' needs an answer — who?',
      ' **needs an answer**: who?', '\n  > Needs an answer', '\n  # Needs an answer', '\n  _Needs an answer_ who', '\n  <b>Needs an answer</b>',
      '\n  1. needs an answer', '\n  * [ ] Needs an answer', ' **Question 2 needs an answer**', ' __who needs an answer__',
    ]) expect(forms(`${Q}${tail}`), tail).toEqual(['needs-answer']);
  });

  it('keeps a default that only mentions it', () => {
    expect(forms('- Keep it? **If you approve:** yes, nothing needs an answer here.')).toEqual(['default']);
    expect(forms('- Keep it? **If you approve:** yes, so **nothing** needs an answer **here**.')).toEqual(['default']);
  });

  it('takes a heading, a break, text after them or after a fence, and look-alike items as text outside the list', () => {
    for (const tail of [
      '\n### Who may read it?', '\n\n---', '\n* * *\nWho may read it?', '\n```\ncode\n```\nWho may read it?', '\n  ```\n  code\n  ```\n\nWho may read it?',
      '\n• Who may read it?', '\n– Who may read it?', '\na) Who may read it?', '\n1.Who may read it?', '\n(2) Who may read it?',
    ]) {
      expect(forms(`${Q}${tail}`), tail).toEqual(['none']);
      expect(questionFormProblems(spec(`${Q}${tail}`)).join(), tail).toContain('text outside the list');
    }
    expect(forms('Keep it? **If you approve:** yes\n### Who may read it?')).toEqual(['none']);
    expect(forms('a) Keep it? **If you approve:** yes\nb) Who may read it?')).toEqual(['none']);
  });

  it('keeps a wrapped sentence, an indented choice and code in a fence with the question', () => {
    for (const tail of ['\nand keep it for a year.', '\n1.5 days at most.', '\n  a) or not', '\n  ```\n  # not a heading\n  ```']) {
      expect(forms(`${Q}${tail}`), tail).toEqual(['default']);
    }
  });

  it('refuses an ordered list whose written numbers differ from the count from the top', () => {
    const b = 'B? **If you approve:** no';
    expect(questionFormProblems(spec(`1. A? **If you approve:** no\n2. ${b}`))).toEqual([]);
    expect(questionFormProblems(spec(`2. A? **If you approve:** no\n1. ${b}`))).toEqual([
      'open question 1 is written as number 2: number the list from 1 in order, or use bullets',
      'open question 2 is written as number 1: number the list from 1 in order, or use bullets',
    ]);
  });

  it('takes more filler after "If you approve" as no answer', () => {
    for (const a of ['to be decided', 'Unknown.', 'undecided, ask ops', 'decide later (ops)', 'open', 'Open: ops says', '?', '?.']) {
      expect(forms(`- A? **If you approve:** ${a}`), a).toEqual(['none']);
    }
    for (const a of ['open it in a new tab', 'open-source only', 'unknown users see nothing']) expect(forms(`- A? **If you approve:** ${a}`), a).toEqual(['default']);
  });

  it('takes words that put the answer off at the start, and pending or not decided as a whole answer, as no answer', () => {
    for (const a of ['TBD by ops', 'tbd - next week', 'to be decided by ops', 'To be determined in sprint 2', 'pending', 'Pending.', 'not decided', 'Not yet decided.', 'not decided yet']) {
      expect(forms(`- A? **If you approve:** ${a}`), a).toEqual(['none']);
    }
    for (const a of ['pending orders are kept', 'not decided by the user but by the config', 'open, no login.', 'open - anyone can read', 'Open to everyone']) {
      expect(forms(`- A? **If you approve:** ${a}`), a).toEqual(['default']);
    }
    for (const a of ['open', 'Open.', '**open**']) expect(forms(`- A? **If you approve:** ${a}`), a).toEqual(['none']);
  });
  it('takes a quote, a tag or a numbered question line directly below an item, and a line indented by one after a blank, as outside', () => {
    const Q = '- A? **If you approve:** no';
    for (const tail of ['\n> Which system?', '\n<details>', '\n</details>', '\nQuestion 2: which system?', '\nQ2: which system?', '\n**Question 2:** which?', '\n**Q2**: which?', '\n\n Which system?']) {
      expect(questionFormProblems(spec(`${Q}${tail}`)), tail).toEqual([OUTSIDE]);
      expect(forms(`${Q}${tail}`), tail).toEqual(['none']);
    }
    for (const tail of ['\n  > a quote of the item', '\n  <br>', '\n  Q2: a part of it', '\nQuestions are welcome: ops.', '\n\n  more of it']) {
      expect(forms(`${Q}${tail}`), tail).toEqual(['default']);
    }
  });
  it('holds "needs an answer" with bold inside, as a sentence of its own and in brackets', () => {
    for (const t of ['Needs an **answer**: who?', 'Needs _an_ answer - who?', 'Who pays? Needs an answer.', 'Who pays? Needs an **answer**.', 'Who pays (needs an answer)']) {
      expect(forms(`- ${t} **If you approve:** ops`), t).toEqual(['needs-answer']);
    }
    for (const t of ['Who knows whether it needs an answer.', 'Is this what needs an answer from ops']) expect(forms(`- ${t} **If you approve:** ops`), t).toEqual(['default']);
  });
  it('says "nothing after" only when nothing stands there, else that the answer is unclear', () => {
    expect(questionFormProblems(spec('- A? **If you approve:**'))).toEqual(['open question 1: nothing after "If you approve"']);
    for (const a of ['TBD', '?', 'pending', '-']) {
      expect(questionFormProblems(spec(`- A? **If you approve:** ${a}`)), a).toEqual(['open question 1: no clear answer after "If you approve"; write the answer as a sentence']);
    }
  });
  it('reads long hostile text in under a second each', () => {
    const cases = {
      blank: `${Q}${'\n'.repeat(5000)}  end`, spaces: `${Q}${'\n '.repeat(5000)}\n  end`,
      megabyte: `${Q}\n${' '.repeat(1 << 20)}x`, dots: `${Q}\n  ${'.'.repeat(1 << 20)}x`, none: `- ${'. '.repeat(1 << 19)}x`,
      fences: `${Q}\n${'```a\n'.repeat(100_000)}`, indented: `- x\n${'  ```a\n'.repeat(100_000)}`, breaks: '- x\n```\n'.repeat(50_000),
      stars: `${Q} ${'*'.repeat(1 << 20)}`, sentence: `- ${'.) '.repeat(1 << 18)}x`, brackets: `- (${' '.repeat(1 << 20)}x`, numbered: `${Q}\nq1${' '.repeat(1 << 20)}x`,
      quotes: `- .${')'.repeat(1 << 20)}x`, ticks: `${Q} ${Array.from({ length: 1400 }, (_, i) => `${'`'.repeat(i + 1)} a`).join(' ')}`,
    };
    for (const [name, body] of Object.entries(cases)) {
      const from = Date.now();
      openQuestionList(spec(body));
      questionFormProblems(spec(body));
      expect(Date.now() - from, name).toBeLessThan(1000);
    }
  }, 60_000);
});

describe('the form of an "Answered" line (docStandard 3)', () => {
  const assumed = (body: string): string => setBody(goodSpec, 'Assumptions', body);
  const RIGHT = 'write it as a top-level bullet "- **Answered:** <answer> (<where it stands>)"';

  it('accepts the bullet, wrapped or with a period, and a sentence that is no marker elsewhere', () => {
    for (const body of [
      '- **Answered:** days (`README.md`)', '- **Answered**: yes (the ticket).', '- **Answered:** days,\n  as the page says (`src/a.ts` (line 3))',
      '- We assume days.\n  - in UTC', '- **Answered:** no (x)\n- A note\n  - nested', '```\n**Answered:** fenced\n```\n- x', '- The marker `**Answered:**` is new.',
    ]) expect(answeredProblems(assumed(body)), body).toEqual([]);
    expect(answeredProblems(setBody(goodSpec, 'Design', 'The customer answered: no.'))).toEqual([]);
  });

  it('refuses every other form under Assumptions', () => {
    for (const body of [
      '**Answered:** everybody (ticket)', '- Who may read salaries? **Answered:** everybody (ticket)', '  - **Answered:** indented (x)',
      '__Answered:__ everybody (ticket)', '- __Answered:__ everybody (ticket)', '- [x] **Answered:** everybody (ticket)', '**Answered: everybody**',
      '- **Answered: everybody** (ticket)', 'Answered: everybody (ticket)', '- A thing\n  - **Answered:** nested (x)',
    ]) {
      const p = answeredProblems(assumed(body));
      expect(p.length, body).toBe(1);
      expect(p[0], body).toContain(RIGHT);
    }
  });

  it('refuses a bullet with a list, without an answer or source, or too long', () => {
    for (const body of [
      '- **Answered:** as follows (ticket):\n  - one\n  - two', '- **Answered:** as follows (ticket)\n\n  1. one', '- **Answered:**', '- **Answered:** (ticket)',
      '- **Answered:** everybody', '- **Answered:** everybody ()', `- **Answered:** ${'x'.repeat(381)} (t)`,
    ]) {
      const p = answeredProblems(assumed(body));
      expect(p.length, body).toBe(1);
      expect(p[0], body).toContain(RIGHT);
    }
    expect(answeredProblems(assumed(`- **Answered:** ${'x'.repeat(380)} (t)`))).toEqual([]);
  });

  it('accepts a line that only speaks of an answer', () => {
    for (const body of ['- The owner answered: keep 30 days', '- **Owner answered:** 30 days', '- Questions answered: none']) {
      expect(answeredProblems(assumed(body)), body).toEqual([]);
    }
  });

  it('refuses a marker that starts the text or a sentence', () => {
    for (const body of [
      '> Answered: days (x)', '<b>Answered:</b> days (x)', '- *Answered*: days (x)', '- Who reads it. Answered: all (x)',
      '- Is it **new?** Answered: yes (x)', '- They said "stop!" **Answered:** yes (x)',
    ]) expect(answeredProblems(assumed(body)).length, body).toBe(1);
  });

  it('refuses a near miss of the bold marker', () => {
    for (const body of ['- **Answered (ticket):** yes', '- **Answered from the ticket:** days', '- **Answered** – yes (ticket)']) {
      const p = answeredProblems(assumed(body));
      expect(p.length, body).toBe(1);
      expect(p[0], body).toContain(RIGHT);
    }
  });

  it('sees a list nested with one tab', () => {
    for (const body of ['- **Answered:** as follows (ticket)\n\t- one', '- **Answered:** as follows (ticket)\n \t- one']) {
      const p = answeredProblems(assumed(body));
      expect(p.length, body).toBe(1);
      expect(p[0], body).toContain('has a list inside it');
    }
  });

  it('refuses the bold marker in any other section', () => {
    for (const name of ['Design', 'Open questions', 'Risks and rollback']) {
      const p = answeredProblems(setBody(goodSpec, name, '- **Answered:** yes (ticket)'));
      expect(p.length, name).toBe(1);
      expect(p[0], name).toContain(name);
    }
  });
});
