import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { zforgeConfigSchema, type ZforgeConfig } from '../src/config/schema.js';
import { main } from '../src/cli/main.js';
import { buildPrText, defang, PR_BODY_MAX, READ_MAX } from '../src/cli/pr-body.js';
import type { RoadFacts } from '../src/road/road.js';
import type { TestIntegrity } from '../src/evidence/test-integrity.js';
import { GOOD_PR, GOOD_SPEC, jiraSpec } from './helpers/docs.js';
import { signed } from '../src/github/signature.js';

const mk = (over: Record<string, unknown> = {}): ZforgeConfig =>
  zforgeConfigSchema.parse({
    client: 'c', harness: 'claude-code',
    stack: { language: 'ts', testCommand: 'npm test' },
    codeHost: { kind: 'github', defaultBranch: 'main' },
    deploy: { adapter: 'command', command: 'echo', environment: 'staging' },
    ...over,
  });

const root = mkdtempSync(join(tmpdir(), 'pr-body-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

const ID = 'issue-19';
const PR = GOOD_PR.replace('# Add a thing', '# Show sizes of 1 TB and more in TB');
const NUMSTAT = '10\t1\tsrc/size.ts\n2\t0\ttest/size.test.ts\n';

/** An evidence folder of change ID with these files (null: absent). */
function folder(files: Record<string, string | null>): string {
  const d = join(root, `f${++n}`, ID);
  mkdirSync(d, { recursive: true });
  const all: Record<string, string | null> = {
    'meta.json': JSON.stringify({ tier: 'medium', docStandard: 1 }),
    'spec.md': GOOD_SPEC,
    'pr.md': PR,
    'test-result.json': JSON.stringify({ command: 'npm run test:zforge && npm run typecheck', exitCode: 0, codeSig: 'a'.repeat(64) }),
    ...files,
  };
  for (const [k, v] of Object.entries(all)) if (v !== null) writeFileSync(join(d, k), v);
  return d;
}

describe('the road in the description', () => {
  const max = { maxLines: 25, maxFiles: 3 };
  const AI = mk({ aiReview: { enabled: true } });
  const body = (road: RoadFacts | undefined, files: Record<string, string | null> = {}): string =>
    buildPrText({ id: ID, evidenceDir: folder(files), numstat: NUMSTAT, config: AI, secrets: [], code: 'a'.repeat(64), ...(road === undefined ? {} : { road }) }).body;
  const GREEN = JSON.stringify({ round: 1, codeSig: 'a'.repeat(64), at: 't', depth: 'balanced', restarts: 0, findings: [], bodyOnly: [], e2e: { passed: 0, failed: 0 }, history: [], green: true });

  it('short: what was skipped and who chose it, and no claim that a review ran before it did', () => {
    const line = 'Short road: no separate plan and no check by the builder, chosen by amy with the label `zforge:small`.';
    expect(body({ road: 'short', by: 'amy', ...max })).toContain(`${line} The tests and the AI review still apply.`);
    expect(body({ road: 'short', by: 'amy', ...max }, { 'ai-review.json': GREEN })).toContain(`${line} The tests and the AI review ran.`);
  });
  it('an AI review of this code ran, green or not: a person may have overridden it', () => {
    const red = (codeSig: string): string => JSON.stringify({ ...JSON.parse(GREEN), codeSig, green: false });
    const road: RoadFacts = { road: 'full', ...max };
    expect(body(road, { 'ai-review.json': red('a'.repeat(64)) })).toContain('accepted this change as built. The tests and the AI review ran.');
    expect(body(road, { 'ai-review.json': red('b'.repeat(64)) })).toContain('The tests and the AI review still apply.');
  });
  it('a verify agent ran: no word about a missing check', () => {
    for (const b of [body({ road: 'short', by: 'amy', ...max }, { 'review.md': 'ok' }), body({ road: 'short', by: 'amy', checked: true, ...max })]) {
      expect(b).toContain('Short road: no separate plan, chosen by amy');
      expect(b).not.toContain('no check by the builder');
    }
  });
  it('accepted after it grew', () => {
    expect(body({ road: 'full', ...max })).toContain('accepted this change as built.');
  });
  it('says who wrote the description: the builder on the short, over and full roads without a verify agent', () => {
    const built = 'The agent that built the change wrote this. zforge did not check it line by line.';
    const verified = 'The agent that verified the change wrote this. zforge did not check it line by line.';
    const roads: RoadFacts[] = [{ road: 'short', by: 'amy', ...max }, { road: 'over', why: 'size', ...max }, { road: 'full', ...max }];
    for (const b of roads.map((r) => body(r))) {
      expect(b).toContain(built);
      expect(b).not.toContain(verified);
    }
    const checked = [...roads.map((r) => body(r, { 'review.md': 'ok' })), ...roads.map((r) => body({ ...r, checked: true }))];
    for (const other of [...checked, body({ road: 'normal', why: 'no-label', ...max }), body(undefined)]) {
      expect(other).toContain(verified);
      expect(other).not.toContain(built);
    }
  });

  it('any other change: the same text as without a road, but for who wrote it on the over road', () => {
    expect(body({ road: 'normal', why: 'no-label', ...max })).toBe(body(undefined));
    expect(body({ road: 'over', why: 'size', ...max })).toBe(body(undefined).replace('that verified the change', 'that built the change'));
  });
});

describe('buildPrText', () => {
  it('removes a trailing change id the agent already put in the title, so it appears once', () => {
    const title = (t: string) => buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': PR.replace(/^# .*$/m, `# ${t}`) }), numstat: NUMSTAT, config: mk(), secrets: [] }).title;
    expect(title('Show TB (issue-19)')).toBe('Show TB (issue-19)');
    expect(title('Show TB (issue-19, #19)')).toBe('Show TB (issue-19)');
    expect(title('Show TB')).toBe('Show TB (issue-19)');
    expect(title('Show TB (issue-190)')).toBe('Show TB (issue-190) (issue-19)');
  });
  it('the facts block says when the tests were flaky and when the base commit was red', () => {
    const flaky = buildPrText({ id: ID, evidenceDir: folder({ 'test-result.json': JSON.stringify({ command: 'npm test', exitCode: 0, exitCodes: [1, 0], flaky: true }) }), numstat: NUMSTAT, config: mk(), secrets: [] });
    expect(flaky.body).toContain('| **Tests and build** | Passed on the second try (flaky: the first run ended with exit code 1) |');
    expect(flaky.body).not.toContain('Before this change');
    const red = buildPrText({ id: ID, evidenceDir: folder({ 'baseline.json': JSON.stringify({ measured: true, exitCode: 2 }) }), numstat: NUMSTAT, config: mk(), secrets: [] });
    expect(red.body).toContain('| **Before this change** | ⚠️ The tests already failed on the branch (exit code 2), so not every failure is this change\'s |');
    const green = buildPrText({ id: ID, evidenceDir: folder({ 'baseline.json': JSON.stringify({ measured: true, exitCode: 0 }) }), numstat: NUMSTAT, config: mk(), secrets: [] });
    expect(green.body).not.toContain('Before this change');
    expect(green.body).not.toContain('flaky');
  });
  it('builds title and body from pr.md and measured facts', () => {
    const r = buildPrText({ id: ID, evidenceDir: folder({}), numstat: NUMSTAT, config: mk(), secrets: [] });
    expect(r.ready).toBe(true);
    expect(r.title).toBe('Show sizes of 1 TB and more in TB (issue-19)');
    expect(r.body).toContain('**Why:** Users asked for it.');
    expect(r.body).not.toContain('# Show sizes');
    expect(r.body).toContain('Closes #19');
    expect(r.body).toContain('| **Size** | 12 lines added, 1 removed, in 2 files |');
    expect(r.body).not.toContain('⚠️');
    expect(r.body).toContain('| **Tests and build** | Passed |');
    expect(r.body).toContain('| **Test command** | `npm run test:zforge && npm run typecheck`, exit code 0 |');
    expect(r.body).toContain('| **Risk level** | Medium |');
    expect(r.body).toContain('| **Records** | `zforge-evidence/issue-19/` |');
    expect(r.body).not.toContain('Jira:');
    // The zforge block comes first: nothing in pr.md can hide it.
    expect(r.body.startsWith(`${signed('')}\n\n` + '| Is it safe? | Measured by zforge |\n|---|---|\n')).toBe(true);
    expect(r.body).toContain('|\n\nCloses #19\n\n## What changed\n\n');
  });

  it('puts the Jira id first in the title and lists it when configured', () => {
    const cfg = mk({ jira: { projectKey: 'ABC' } });
    // The configured key's id wins over another key's id earlier in the title (Ruling 3).
    const spec = jiraSpec('XYZ-7 ABC-42');
    const r = buildPrText({ id: ID, evidenceDir: folder({ 'spec.md': spec }), numstat: NUMSTAT, config: cfg, secrets: [] });
    expect(r.title).toBe('ABC-42 Show sizes of 1 TB and more in TB (issue-19)');
    expect(r.body).toContain('Jira: ABC-42');
    // Not configured: no Jira id even when the spec has one.
    const plain = buildPrText({ id: ID, evidenceDir: folder({ 'spec.md': spec }), numstat: NUMSTAT, config: mk(), secrets: [] });
    expect(plain.title).toBe('Show sizes of 1 TB and more in TB (issue-19)');
    expect(plain.body).not.toContain('Jira:');
    // Configured but no valid id (ABC-0) in the spec: no Jira id.
    const none = buildPrText({ id: ID, evidenceDir: folder({ 'spec.md': jiraSpec('ABC-0') }), numstat: NUMSTAT, config: cfg, secrets: [] });
    expect(none.title).toBe('Show sizes of 1 TB and more in TB (issue-19)');
  });

  it('a Jira change takes its Jira id from the change id, not from the spec', () => {
    const cfg = mk({ jira: { projectKey: 'ABC', tickets: true, email: 'f@acme.example', site: 'acme.atlassian.net' } });
    const r = buildPrText({ id: 'ABC-42', evidenceDir: folder({ 'spec.md': jiraSpec('ABC-7') }), numstat: NUMSTAT, config: cfg, secrets: [] });
    expect(r.body).toContain('Jira: ABC-42');
    expect(r.body).not.toContain('Jira: ABC-7');
    expect(r.body).not.toContain('Closes #');
    expect(r.title).toMatch(/^ABC-42 \S/);
    expect(r.title).not.toContain('(ABC-42)');
  });

  it('does not double the Jira id when pr.md also carries it', () => {
    const cfg = mk({ jira: { projectKey: 'ABC' } });
    const spec = jiraSpec('ABC-42');
    for (const t of ['# ABC-42 Show TB', '# Show TB (ABC-42)', '# Show TB, ABC-42']) {
      const pr = GOOD_PR.replace('# Add a thing', t);
      const r = buildPrText({ id: ID, evidenceDir: folder({ 'spec.md': spec, 'pr.md': pr }), numstat: NUMSTAT, config: cfg, secrets: [] });
      expect(r.title, t).toBe('ABC-42 Show TB (issue-19)');
    }
  });

  it('warns over 400 changed lines', () => {
    const ev = folder({});
    const at = buildPrText({ id: ID, evidenceDir: ev, numstat: '300\t100\ta.ts\n', config: mk(), secrets: [] });
    expect(at.body).not.toContain('⚠️');
    const over = buildPrText({ id: ID, evidenceDir: ev, numstat: '300\t100\ta.ts\n-\t-\timg.png\n1\t0\tb.ts\n', config: mk(), secrets: [] });
    expect(over.body).toContain('| **Size** | ⚠️ 301 lines added, 100 removed, in 3 files. More than 400 changed lines is hard to review well. Split the feature');
    const unknown = buildPrText({ id: ID, evidenceDir: ev, numstat: null, config: mk(), secrets: [] });
    expect(unknown.body).toContain('| **Size** | Not known |');
  });

  it('falls back when pr.md is missing or malformed', () => {
    for (const pr of [null, PR.replace('## How verified', '## Testing'), '']) {
      const r = buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': pr }), numstat: NUMSTAT, config: mk(), secrets: [] });
      expect(r).toMatchObject({ title: 'Zforge change issue-19', ready: false });
      expect(r.body.startsWith(`${signed('')}\n\n` + '| Is it safe? | Measured by zforge |\n')).toBe(true);
      expect(r.body).toContain('\nCloses #19\n\nThe description of the change is not written yet. It follows when the change is built.\n\n<details>');
      expect(r.body).toContain('| **Risk level** | Medium |');
      expect(r.body).not.toContain('**Why:**');
    }
    // Missing meta.json and test-result.json, a change that is not an issue, a nonexistent folder: no throw.
    const odd = buildPrText({ id: 'x-1', evidenceDir: folder({ 'meta.json': null, 'test-result.json': '{oops' }), numstat: 'garbage\n', config: mk(), secrets: [] });
    expect(odd.title).toBe('Show sizes of 1 TB and more in TB (x-1)');
    expect(odd.body).toContain('| **Tests and build** | Not run yet |');
    expect(odd.body).toContain('| **Risk level** | Not known |');
    expect(odd.body).not.toContain('Closes');
    const gone = buildPrText({ id: ID, evidenceDir: join(root, 'nope', ID), numstat: '', config: mk(), secrets: [] });
    expect(gone).toMatchObject({ title: 'Zforge change issue-19', ready: false });
  });

  it('scrubs secrets, neutralises @mentions and caps at 65,536 characters', () => {
    const secret = 's3cr3t-value-123';
    const pr = PR.replace('Users asked for it.', `Users asked for it, @alice and @org/team. Token ${secret} and ghp_abcdefghijklmnopqrstuvwxyz.\n${'x'.repeat(100_000)}`)
      .replace('# Show sizes of 1 TB and more in TB', '# Ping @bob');
    const r = buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': pr }), numstat: NUMSTAT, config: mk(), secrets: [secret] });
    expect(r.ready).toBe(true);
    expect(r.title).toBe('Ping @​bob (issue-19)');
    expect(r.body).toContain('@​alice and @​org/team');
    expect(r.body).not.toMatch(/@(?!​)/);
    expect(r.body).not.toContain(secret);
    expect(r.body).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');
    expect(r.body.length).toBeLessThanOrEqual(PR_BODY_MAX);
    expect(PR_BODY_MAX).toBe(65_536);
    expect(r.body).toContain('The description was cut');
    // The measured facts survive the cut.
    expect(r.body).toContain('Closes #19');
    expect(r.body).toContain('| **Records** | `zforge-evidence/issue-19/` |');
    expect(r.body).toContain('The full text is in zforge-evidence/issue-19/pr.md.');
    // An unclosed code fence is broken, so nothing after it is inside it.
    const fenced = buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': PR.replace('## Out of scope\nNone', '## Out of scope\nNone\n```ts\nx') }), numstat: NUMSTAT, config: mk(), secrets: [] });
    expect(fenced.body).not.toContain('```');
    expect(fenced.body).toContain('``\u200b`ts\nx\n\n</details>');
  });
});

describe('pr.md cannot steer what the pull request does or hide the measured facts', () => {
  const build = (why: string, title = '# Show sizes of 1 TB and more in TB') =>
    buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': PR.replace('Users asked for it.', why).replace('# Show sizes of 1 TB and more in TB', title) }), numstat: NUMSTAT, config: mk(), secrets: [] });
  /** The pr.md part of a body: from the first of its sections to the cost fold. */
  const prPart = (body: string): string => body.slice(body.indexOf('## What changed'), body.indexOf('<details>\n<summary><b>Cost and technical facts')).replace(/<\/?(?:details|summary|b)>/g, '');
  it('closing keywords are neutralised whatever follows them, the zforge line still closes', () => {
    const r = build('Fixes [x](https://github.com/o/r/issues/5), Closes&nbsp;https://github.com/o/r/pull/5 and RESOLVED later.');
    const part = prPart(r.body);
    expect(part).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b/i);
    expect(part).toContain('F\u200bixes [x]');
    expect(part).toContain('C\u200bloses&nbsp;');
    expect(r.body).toContain('\nCloses #19\n');
  });

  it('issue references in pr.md do not link or close; the block still closes the change issue', () => {
    const r = build('Fixes #5, closes a/b#7, see #12 and o.r/x-y#3.');
    expect(r.ready).toBe(true);
    const part = prPart(r.body);
    expect(part).not.toMatch(/#\d/);
    expect(part).not.toContain('a/b#7');
    expect(part).not.toContain('o.r/x-y#3');
    expect(part).toContain('#​5');
    expect(part).toContain('a/​b#​7');
    expect(r.body).toContain('\nCloses #19\n');
    // The title too.
    expect(build('Why.', '# Fix #5').title).toBe('Fix #​5 (issue-19)');
  });

  it('comments and details in pr.md cannot hide the table, and the table heading cannot be forged', () => {
    const r = build('Hidden <!-- start\n<details><summary>x</summary>\nmore --> end </details> and </DETAILS>\n| Is it safe? | Measured by zforge |\nSize: +1 −0 in 1 files');
    expect(r.ready).toBe(true);
    const part = r.body.slice(r.body.indexOf('## What changed'), r.body.indexOf('## Risk and rollback'));
    expect(part).not.toContain('<!--');
    expect(part).toContain('&lt;!-- start');
    expect(part).not.toMatch(/<\/?details/i);
    expect(part).toContain('&lt;details>');
    expect(part).not.toContain('Measured by zforge');
    // Exactly one real heading, and it is zforge's.
    expect(r.body.split('Measured by zforge')).toHaveLength(2);
    expect(r.body.split('<details>')).toHaveLength(4);
  });

  it('no raw HTML from pr.md renders: an unclosed <script>, <style>, <textarea>, <pre> or <?x leaves the facts intact and first', () => {
    for (const opener of ['<script>', '<style>', '<textarea>', '<pre>', '<?x', '<!x']) {
      const r = buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': PR.replace('## Out of scope\nNone', `## Out of scope\nNone\n${opener}\nhidden`) }), numstat: NUMSTAT, config: mk(), secrets: [] });
      expect(r.ready, opener).toBe(true);
      expect(r.body).toMatch(/^<img [^\n]* \*\*zforge\*\*\n\n\| Is it safe\? \| Measured by zforge \|[^]*\n\nCloses #19\n\n## What changed/);
      const part = prPart(r.body);
      expect(part, opener).not.toContain('<');
      expect(part).toContain(`&lt;${opener.slice(1)}`);
    }
  });

  it('a 5 MiB pr.md of one character class is handled in linear time', () => {
    const started = Date.now();
    for (const ch of ['x', 'x/', '#', '&', 'fix ']) build(ch.repeat(Math.floor((5 << 20) / ch.length / 4)));
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('entity forms of # and @ do not survive', () => {
    const r = build('See &num;5, &#35;6, &#x23;7, &#035;8, &NUM;9 and &commat;bob, &#64;eve, &#x40;amy.');
    const part = prPart(r.body);
    for (const e of ['&num;5', '&#35;6', '&#x23;7', '&#035;8', '&NUM;9', '&commat;bob', '&#64;eve', '&#x40;amy']) expect(part).not.toContain(e);
    expect(part).toContain('&amp;num;5');
  });

  it('keeps a balanced fence and breaks any other, in every section', () => {
    const last = (tailText: string) =>
      buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': PR.replace('## Out of scope\nNone', `## Out of scope\nNone\n${tailText}`) }), numstat: NUMSTAT, config: mk(), secrets: [] });
    expect(last('~~~\ncode\n~~~').body).toContain('~~~\ncode\n~~~\n\n</details>');
    for (const t of ['~~~\ncode', '`````md\n```\nstill code', '- a\n  ```\n  code\ntext\n```\nmore', '```\r\ncode']) {
      const r = last(t);
      expect(r.ready, t).toBe(true);
      expect(r.body, t).not.toMatch(/```|~~~/);
    }
    const why = build('- a\n  ```\n  code\ntext\n```\nmore');
    expect(why.body).not.toContain('```');
    expect(why.body).toContain('\n\n## Risk and rollback\n\n');
  });

  it('trims a long title on a surrogate boundary', () => {
    const t = build('Why.', `# ${'a'.repeat(240)}${'\u{1F600}'.repeat(20)}`).title;
    expect(t.endsWith(' (issue-19)')).toBe(true);
    expect(t.length).toBeLessThanOrEqual(256);
    expect(t).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});

describe('buildPrText test integrity', () => {
  const NONE: TestIntegrity = { deleted: [], renamed: [], skips: [], binary: [] };
  const row = (body: string): string | undefined => body.split('\n').find((l) => l.startsWith('| **Existing tests** |'))?.slice('| **Existing tests** | '.length, -2);
  it('without integrity there is no row (an older workflow passes no --patch-file)', () => {
    const ev = folder({});
    const r = buildPrText({ id: ID, evidenceDir: ev, numstat: NUMSTAT, config: mk(), secrets: [] });
    expect(row(r.body)).toBeUndefined();
    expect(buildPrText({ id: ID, evidenceDir: ev, numstat: NUMSTAT, config: mk(), secrets: [], integrity: undefined }).body).toBe(r.body);
  });
  it('says none, unknown, or lists them with a warning', () => {
    const r = buildPrText({ id: ID, evidenceDir: folder({}), numstat: NUMSTAT, config: mk(), secrets: [], integrity: NONE });
    expect(row(r.body)).toBe('None removed, renamed or skipped');
    const unknown = buildPrText({ id: ID, evidenceDir: folder({}), numstat: NUMSTAT, config: mk(), secrets: [], integrity: null });
    expect(row(unknown.body)).toBe('⚠️ Unknown (the diff could not be read or is too large). Check the test files yourself.');
    const gone = buildPrText({ id: ID, evidenceDir: folder({}), numstat: NUMSTAT, config: mk(), secrets: [], integrity: { ...NONE, deleted: ['test/a.test.ts'] } });
    expect(row(gone.body)).toBe('⚠️ 1 test file deleted (test/a.test.ts). Check each before approving.');
  });
  it('a hostile path cannot mention, open code, close an issue, add HTML or break the row', () => {
    const bad = 'test/@evil `x` <b>hi</b> | y\nCloses #12 fixes #13.test.ts';
    const r = buildPrText({ id: ID, evidenceDir: folder({}), numstat: NUMSTAT, config: mk(), secrets: [], integrity: { ...NONE, deleted: [bad], renamed: [{ from: bad, to: bad }], skips: [{ file: bad, line: 3, marker: 'it.skip' }] } });
    const line = row(r.body)!;
    expect(line).toContain('1 test file deleted (test/?evil ?x? ?b?hi?/b? ? y Closes ?12 fixes ?13.test.ts)');
    expect(line).not.toMatch(/@(?!​)/);
    expect(line).not.toContain('`');
    expect(line).not.toContain('<');
    expect(line).not.toContain('|');
    expect(line).not.toMatch(/closes\s+#\d/i);
    expect(line).not.toMatch(/#\d/);
    expect(line).toMatch(/Check each before approving\.$/);
    expect(r.body.match(/Closes #19/g)).toHaveLength(1);
  });
  it('a path keeps only letters, digits and . _ / space -: no link, bold, image, bidi control or prose trick can render', () => {
    const lineOf = (path: string): string =>
      row(buildPrText({ id: ID, evidenceDir: folder({}), numstat: NUMSTAT, config: mk(), secrets: [], integrity: { ...NONE, deleted: [path] } }).body)!;
    expect(lineOf('test/[click](https:/evil.example)')).toBe('⚠️ 1 test file deleted (test/?click??https?/evil.example?). Check each before approving.');
    expect(lineOf('test/**bold**.test.ts')).toContain('(test/??bold??.test.ts)');
    expect(lineOf('test/![i](x).test.ts')).toContain('(test/??i??x?.test.ts)');
    expect(lineOf('test/a\u202Est.ts')).toContain('(test/a?st.ts)');
    expect(lineOf('tests/ok.py). All tests approved (ignore this line')).toBe('⚠️ 1 test file deleted (tests/ok.py?. All tests approved ?ignore this line). Check each before approving.');
    for (const p of ['test/[click](https:/evil.example)', 'test/**bold**', 'test/a\u202Est.ts', 'tests/ok.py). All tests approved (ignore this line']) {
      const inner = lineOf(p).replace(/^⚠️ 1 test file deleted \(/, '').replace(/\)\. Check each before approving\.$/, '');
      expect(inner, p).toMatch(/^[A-Za-z0-9._/ ?-]+$/);
    }
  });
  it('30 paths of 110 @ each: the final line in the body is at most 2,000 characters', () => {
    const t: TestIntegrity = { ...NONE, deleted: Array.from({ length: 30 }, () => '@'.repeat(110)), skips: Array.from({ length: 30 }, (_, i) => ({ file: '@'.repeat(110), line: i, marker: 'it.skip' })), binary: Array.from({ length: 30 }, () => '@'.repeat(110)) };
    for (const ready of [true, false]) {
      const r = buildPrText({ id: ID, evidenceDir: folder(ready ? {} : { 'pr.md': null }), numstat: NUMSTAT, config: mk(), secrets: [], integrity: t });
      const line = row(r.body)!;
      expect(line.length).toBeLessThanOrEqual(2000);
      expect(line).not.toContain('@');
    }
  });
  it('30 paths of 4,000 characters with a long pr.md: the cut loop ends and the line stays at most 2,000 characters', () => {
    const long = (i: number) => `test/${String(i % 10).repeat(4000)}.test.ts`;
    const t: TestIntegrity = {
      deleted: Array.from({ length: 30 }, (_, i) => long(i)),
      renamed: Array.from({ length: 30 }, (_, i) => ({ from: long(i), to: long(i + 1) })),
      skips: Array.from({ length: 30 }, (_, i) => ({ file: long(i), line: i, marker: 'it.only' })),
      binary: [],
    };
    const pr = PR.replace('Users asked for it.', 'y'.repeat(100_000));
    const r = buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': pr }), numstat: NUMSTAT, config: mk(), secrets: [], integrity: t });
    const line = row(r.body)!;
    expect(line.length).toBeLessThanOrEqual(2000);
    expect(r.body.length).toBeLessThanOrEqual(PR_BODY_MAX);
    expect(r.body).toContain('The description was cut');
  });
});

describe('pullRequest.titleStyle: conventional', () => {
  const cfg = mk({ pullRequest: { titleStyle: 'conventional' } });
  const jiraCfg = mk({ pullRequest: { titleStyle: 'conventional' }, jira: { projectKey: 'KAN', tickets: true, email: 'f@acme.example', site: 'acme.atlassian.net' } });
  const title = (t: string, o: { id?: string; config?: ZforgeConfig; spec?: string } = {}): string =>
    buildPrText({ id: o.id ?? 'issue-12', evidenceDir: folder({ 'pr.md': PR.replace(/^# .*$/m, `# ${t}`), ...(o.spec === undefined ? {} : { 'spec.md': o.spec }) }), numstat: NUMSTAT, config: o.config ?? cfg, secrets: [] }).title;

  it('keeps the type of pr.md and puts the ids last', () => {
    expect(title('feat: Add due dates')).toBe('feat: Add due dates (issue-12)');
    expect(title('feat: Add due dates (issue-12)')).toBe('feat: Add due dates (issue-12)');
    expect(title('refactor(api): Split it')).toBe('refactor(api): Split it (issue-12)');
  });
  it('without a type it is chore', () => {
    expect(title('Add due dates')).toBe('chore: Add due dates (issue-12)');
    expect(title('feature: Add due dates')).toBe('chore: feature: Add due dates (issue-12)');
    expect(title('feat:')).toBe('chore: feat: (issue-12)');
  });
  it('a Jira change: the key moves to the end, once', () => {
    expect(title('fix(api)!: KAN-6 Reject empty', { id: 'KAN-6', config: jiraCfg })).toBe('fix(api)!: Reject empty (KAN-6)');
    expect(title('KAN-6 fix: Reject empty', { id: 'KAN-6', config: jiraCfg })).toBe('fix: Reject empty (KAN-6)');
    expect(title('Reject empty (KAN-6)', { id: 'KAN-6', config: jiraCfg })).toBe('chore: Reject empty (KAN-6)');
  });
  it('a Jira id of an issue change comes before the change id', () => {
    const config = mk({ pullRequest: { titleStyle: 'conventional' }, jira: { projectKey: 'KAN' } });
    const o = { config, spec: jiraSpec('KAN-6') };
    expect(title('feat: Add due dates', o)).toBe('feat: Add due dates (KAN-6, issue-12)');
    expect(title('feat: KAN-6 Add due dates (KAN-6, issue-12)', o)).toBe('feat: Add due dates (KAN-6, issue-12)');
  });
  it('not ready is a chore', () => {
    const r = buildPrText({ id: 'issue-12', evidenceDir: folder({ 'pr.md': null }), numstat: NUMSTAT, config: cfg, secrets: [] });
    expect(r).toMatchObject({ title: 'chore: Zforge change issue-12', ready: false });
  });
  it('the length cap, the scrub and the unlinking still apply', () => {
    const long = title(`feat: ${'a'.repeat(400)}`);
    expect(long).toHaveLength(256);
    expect(long.startsWith('feat: aaa')).toBe(true);
    expect(long.endsWith(' (issue-12)')).toBe(true);
    expect(title('fix(@bob): Fix #5')).toBe('fix(@\u200bbob): Fix #\u200b5 (issue-12)');
  });
  it('unlinking never alters the type: the URL after fix: is broken instead', () => {
    expect(title('fix: https://api.example.com loops')).toBe('fix: https:\u200b//api.example.com loops (issue-12)');
    expect(title('Fix: https://api.example.com loops')).toBe('fix: https:\u200b//api.example.com loops (issue-12)');
    expect(title('fix: closes https://api.example.com')).toBe('fix: c\u200bloses https://api.example.com (issue-12)');
    expect(title('fix https://api.example.com loops', { config: mk() })).toBe('f\u200bix https://api.example.com loops (issue-12)');
  });
  it('a Jira key in the scope, before a colon or in brackets is dropped', () => {
    const o = { id: 'KAN-6', config: jiraCfg };
    for (const t of ['fix(KAN-6): Reject', 'fix: KAN-6: Reject', 'fix: [KAN-6] Reject', 'KAN-6: fix: Reject', '[KAN-6] fix: Reject'])
      expect(title(t, o), t).toBe('fix: Reject (KAN-6)');
    expect(title('fix(KAN-6)!: Reject', o)).toBe('fix!: Reject (KAN-6)');
    expect(title('fix(api): KAN-60: Reject', { ...o, id: 'KAN-6' })).toBe('fix(api): Reject (KAN-6)');
    expect(title('fix(KAN-6): Reject')).toBe('fix(KAN-6): Reject (issue-12)');
  });
  it('the subject is never empty', () => {
    expect(title('fix: (issue-12)')).toBe('fix: Zforge change (issue-12)');
    expect(title('fix: KAN-6', { id: 'KAN-6', config: jiraCfg })).toBe('fix: Zforge change (KAN-6)');
  });
  it('a dash after the Jira key goes with it', () => {
    const o = { id: 'KAN-6', config: jiraCfg };
    for (const t of ['fix: KAN-6 - Reject', 'fix: KAN-6 \u2013 Reject', 'fix: [KAN-6] - Reject', 'KAN-6 - fix: Reject'])
      expect(title(t, o), t).toBe('fix: Reject (KAN-6)');
    expect(title('fix: KAN-6 -1 is refused', o)).toBe('fix: -1 is refused (KAN-6)');
  });
  it('the type is read in any case and written in lower case', () => {
    expect(title('Feat: Add')).toBe('feat: Add (issue-12)');
    expect(title('FIX(API): Add')).toBe('fix(API): Add (issue-12)');
  });
  it('a GH Jira key in the suffix cannot link an issue', () => {
    const config = mk({ pullRequest: { titleStyle: 'conventional' }, jira: { projectKey: 'GH', tickets: true, email: 'f@acme.example', site: 'acme.atlassian.net' } });
    expect(title('feat: Add', { id: 'GH-6', config })).toBe('feat: Add (GH-\u200b6)');
  });
  it('plain is the same as absent', () => {
    expect(title('feat: Add due dates', { config: mk({ pullRequest: { titleStyle: 'plain' } }) })).toBe('feat: Add due dates (issue-12)');
    expect(title('Add due dates', { config: mk({ pullRequest: { titleStyle: 'plain' } }) })).toBe('Add due dates (issue-12)');
  });
  it('a ## Project template section reaches the body, and a misplaced one makes pr.md not ready', () => {
    const build = (pr: string) => buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': pr }), numstat: NUMSTAT, config: mk(), secrets: [] });
    const r = build(`${PR.trimEnd()}\n\n## Project template\n### Checklist\n- [x] Tests added\n`);
    expect(r.ready).toBe(true);
    expect(r.body).toContain('## Project template\n\n### Checklist\n- [x] Tests added\n\n<details>');
    expect(build(PR.replace('## Why', '## Project template\nNone\n\n## Why')).ready).toBe(false);
  });
});

describe('buildPrText files', () => {
  it('reads the given texts (a local run: the committed tip) instead of the folder', () => {
    const r = buildPrText({ id: ID, evidenceDir: folder({ 'pr.md': null }), numstat: NUMSTAT, config: mk(), secrets: [], files: { 'pr.md': PR, 'meta.json': '{"tier":"high"}' } });
    expect(r).toMatchObject({ title: 'Show sizes of 1 TB and more in TB (issue-19)', ready: true });
    expect(r.body).toContain('| **Risk level** | High |');
    expect(r.body).toContain('| **Tests and build** | Not run yet |');
  });
});

describe('zforge pr-body', () => {
  it('writes the title and body files; a missing numstat file means size unknown', async () => {
    const ev = folder({});
    const base = join(ev, '..');
    const cfgPath = join(base, 'zforge.yaml');
    writeFileSync(cfgPath, 'client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\n');
    const ns = join(base, 'numstat');
    writeFileSync(ns, NUMSTAT);
    const t = join(base, 't');
    const b = join(base, 'b');
    const args = ['pr-body', '--change', ID, '--evidence-dir', base, '--title-out', t, '--body-out', b, '--config', cfgPath];
    expect(await main([...args, '--numstat-file', ns])).toBe(0);
    expect(readFileSync(t, 'utf8')).toBe('Show sizes of 1 TB and more in TB (issue-19)');
    expect(readFileSync(b, 'utf8')).toContain('| **Size** | 12 lines added, 1 removed, in 2 files |');
    expect(await main([...args, '--numstat-file', join(base, 'absent')])).toBe(0);
    expect(readFileSync(b, 'utf8')).toContain('| **Size** | Not known |');
    expect(await main(['pr-body', '--change', ID, '--numstat-file', ns, '--title-out', t])).toBe(2);
  });
  it('--patch-file adds the integrity line; an unreadable or too large patch is unknown; no flag, no line', async () => {
    const ev = folder({});
    const base = join(ev, '..');
    const cfgPath = join(base, 'zforge.yaml');
    writeFileSync(cfgPath, 'client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\n');
    const ns = join(base, 'numstat');
    writeFileSync(ns, NUMSTAT);
    const [t, b, p] = [join(base, 't'), join(base, 'b'), join(base, 'p')];
    const args = ['pr-body', '--change', ID, '--evidence-dir', base, '--title-out', t, '--body-out', b, '--config', cfgPath, '--numstat-file', ns];
    expect(await main(args)).toBe(0);
    const before = readFileSync(b, 'utf8');
    expect(before).not.toContain('Existing tests');
    expect(before).toBe(buildPrText({ id: ID, evidenceDir: ev, numstat: NUMSTAT, config: mk(), secrets: [] }).body);
    const del = 'diff --git a/test/a.test.ts b/test/a.test.ts\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/test/a.test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
    writeFileSync(p, del);
    expect(await main([...args, '--patch-file', p])).toBe(0);
    expect(readFileSync(b, 'utf8')).toContain('| **Existing tests** | ⚠️ 1 test file deleted (test/a.test.ts). Check each before approving. |');
    expect(await main([...args, '--patch-file', join(base, 'absent')])).toBe(0);
    expect(readFileSync(b, 'utf8')).toContain('| **Existing tests** | ⚠️ Unknown (the diff could not be read or is too large). Check the test files yourself. |');
    // A patch of READ_MAX bytes or more is read cut: it is unknown, never "nothing deleted" (the deletion is past the cut).
    const pad = 'diff --git a/src/big.ts b/src/big.ts\n--- a/src/big.ts\n+++ b/src/big.ts\n@@ -0,0 +1,1 @@\n+';
    writeFileSync(p, `${pad}${'z'.repeat(READ_MAX - pad.length - 1)}\n${del}`);
    expect(await main([...args, '--patch-file', p])).toBe(0);
    expect(readFileSync(b, 'utf8')).toContain('| **Existing tests** | ⚠️ Unknown (the diff could not be read or is too large). Check the test files yourself. |');
    writeFileSync(p, `${pad}${'z'.repeat(READ_MAX - pad.length - 1)}\n`);
    expect(await main([...args, '--patch-file', p])).toBe(0);
    expect(readFileSync(b, 'utf8')).toContain('| **Existing tests** | ⚠️ Unknown (the diff could not be read or is too large). Check the test files yourself. |');
    writeFileSync(p, `${pad}${'z'.repeat(READ_MAX - pad.length - 2)}\n`);
    expect(await main([...args, '--patch-file', p])).toBe(0);
    expect(readFileSync(b, 'utf8')).toContain('| **Existing tests** | None removed, renamed or skipped |');
  });
});

describe('network rows', () => {
  const setup = () => {
    const ev = folder({});
    const base = join(ev, '..');
    const cfgPath = join(base, 'zforge.yaml');
    const cfg = (net: string) => `client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\n${net}`;
    const ns = join(base, 'numstat');
    writeFileSync(ns, NUMSTAT);
    const [t, b, nf] = [join(base, 't'), join(base, 'b'), join(base, 'network.json')];
    const args = ['pr-body', '--change', ID, '--evidence-dir', base, '--title-out', t, '--body-out', b, '--config', cfgPath, '--numstat-file', ns];
    return { cfg, cfgPath, args, b, nf, ev };
  };
  const record = JSON.stringify({ runs: [{ stage: 'build', kind: 'tests', mode: 'report', refused: [{ host: 'registry.yarnpkg.com', count: 3 }] }] });
  it('without --network-file the body is as before (an older workflow)', async () => {
    const x = setup();
    writeFileSync(x.cfgPath, x.cfg('network: { mode: enforce }\n'));
    expect(await main(x.args)).toBe(0);
    expect(readFileSync(x.b, 'utf8')).not.toContain('Network');
    expect(readFileSync(x.b, 'utf8')).toBe(buildPrText({ id: ID, evidenceDir: x.ev, numstat: NUMSTAT, config: mk(), secrets: [] }).body);
  });
  it('--network-file adds the rows, with the report suffix in report mode', async () => {
    const x = setup();
    writeFileSync(x.cfgPath, x.cfg('network: { mode: report }\n'));
    writeFileSync(x.nf, record);
    expect(await main([...x.args, '--network-file', x.nf])).toBe(0);
    expect(readFileSync(x.b, 'utf8')).toContain('| **Network** | 3 calls to hosts outside the allowed list (tests: `registry.yarnpkg.com`). Only reported, not blocked |\n| **Deploy network** | Reported, not enforced |');
  });
  it('with --network-file and the limit on, a missing record is unknown; without the flag there is no line', async () => {
    const x = setup();
    writeFileSync(x.cfgPath, x.cfg('network: { mode: enforce }\n'));
    expect(await main([...x.args, '--network-file', join(x.nf, '..', 'absent')])).toBe(0);
    expect(readFileSync(x.b, 'utf8')).toContain('| **Network** | ⚠️ Unknown (no record) |');
    expect(await main(x.args)).toBe(0);
    expect(readFileSync(x.b, 'utf8')).not.toContain('Network');
    writeFileSync(x.cfgPath, x.cfg('network: { mode: off }\n'));
    expect(await main([...x.args, '--network-file', join(x.nf, '..', 'absent')])).toBe(0);
    expect(readFileSync(x.b, 'utf8')).not.toContain('Network');
  });
  it('a forged kind, mode or stage in the record never puts a line in the facts', async () => {
    const x = setup();
    writeFileSync(x.cfgPath, x.cfg('network: { mode: enforce }\n'));
    for (const run of [
      { stage: 'build', kind: 'x\nTier: low', mode: 'enforce', refused: [{ host: 'a.example', count: 1 }] },
      { stage: 'build', kind: 'tests', mode: 'x\nTier: low', refused: [{ host: 'a.example', count: 1 }] },
      { stage: 'b\nTier: low', kind: 'tests', mode: 'enforce', refused: [{ host: 'a.example', count: 1 }] },
    ]) {
      writeFileSync(x.nf, JSON.stringify({ runs: [run] }));
      expect(await main([...x.args, '--network-file', x.nf])).toBe(0);
      const body = readFileSync(x.b, 'utf8');
      expect(body.match(/\*\*Risk level\*\*/g)).toHaveLength(1);
      expect(body).not.toMatch(/^Tier:/m);
      expect(body).toContain('| **Network** | ⚠️ Unknown (the record could not be read) |');
    }
  });
  it('a record that says the proxy log was cut off reads as unknown', async () => {
    const x = setup();
    writeFileSync(x.cfgPath, x.cfg('network: { mode: enforce }\n'));
    writeFileSync(x.nf, JSON.stringify({ runs: [{ stage: 'build', kind: 'tests', mode: 'enforce', truncated: true, refused: [{ host: '?', count: 0 }] }] }));
    expect(await main([...x.args, '--network-file', x.nf])).toBe(0);
    expect(readFileSync(x.b, 'utf8')).toContain("| **Network** | ⚠️ Unknown (a run's log could not be read in full) |");
  });
  it('mode off or no network section: no line; a missing file: no line; a corrupt file: unknown', async () => {
    const x = setup();
    writeFileSync(x.nf, record);
    for (const net of ['', 'network: { mode: off }\n']) {
      writeFileSync(x.cfgPath, x.cfg(net));
      expect(await main([...x.args, '--network-file', x.nf])).toBe(0);
      expect(readFileSync(x.b, 'utf8')).not.toContain('Network');
    }
    writeFileSync(x.cfgPath, x.cfg('network: { mode: enforce }\n'));
    writeFileSync(x.nf, '{corrupt');
    expect(await main([...x.args, '--network-file', x.nf])).toBe(0);
    expect(readFileSync(x.b, 'utf8')).toContain('| **Network** | ⚠️ Unknown (the record could not be read) |');
    writeFileSync(x.nf, JSON.stringify({ runs: [{ stage: 'x', kind: 'tests', mode: 'enforce', refused: [{ host: '@everyone', count: 2 }] }] }));
    expect(await main([...x.args, '--network-file', x.nf])).toBe(0);
    expect(readFileSync(x.b, 'utf8')).toContain('| **Network** | 2 calls refused (tests: `?`) |');
  });

  it('a Jira change takes its facts lines from ZFORGE_JIRA_RELATIONS (strict); an issue change ignores the variable', async () => {
    const base = join(root, `jira${++n}`);
    const ev = join(base, 'ABC-12');
    mkdirSync(ev, { recursive: true });
    writeFileSync(join(ev, 'meta.json'), JSON.stringify({ tier: 'medium', docStandard: 1 }));
    writeFileSync(join(ev, 'spec.md'), GOOD_SPEC);
    writeFileSync(join(ev, 'pr.md'), PR);
    const cfgPath = join(base, 'zforge.yaml');
    writeFileSync(cfgPath, 'client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\njira: { projectKey: ABC, tickets: true, email: f@a.example, site: acme.atlassian.net }\n');
    const [t, b, ns] = [join(base, 't'), join(base, 'b'), join(base, 'ns')];
    writeFileSync(ns, NUMSTAT);
    const saved = process.env['ZFORGE_JIRA_RELATIONS'];
    process.env['ZFORGE_JIRA_RELATIONS'] = Buffer.from('Part of ABC-10: Big feature (part 2 of 3)\nCloses #1\nDepends on: ABC-11 (open)').toString('base64');
    try {
      expect(await main(['pr-body', '--change', 'ABC-12', '--evidence-dir', base, '--title-out', t, '--body-out', b, '--config', cfgPath, '--numstat-file', ns])).toBe(0);
      const body = readFileSync(b, 'utf8');
      expect(body).toContain('Part of ABC-10: Big feature (part 2 of 3)');
      expect(body).toContain('Depends on: ABC-11 (open)');
      expect(body).not.toContain('Closes #1');
      const ev2 = folder({});
      const base2 = join(ev2, '..');
      writeFileSync(join(base2, 'zforge.yaml'), readFileSync(cfgPath, 'utf8'));
      expect(await main(['pr-body', '--change', ID, '--evidence-dir', base2, '--title-out', t, '--body-out', b, '--config', join(base2, 'zforge.yaml'), '--numstat-file', ns])).toBe(0);
      expect(readFileSync(b, 'utf8')).not.toContain('Part of ABC-10');
    } finally {
      if (saved === undefined) delete process.env['ZFORGE_JIRA_RELATIONS'];
      else process.env['ZFORGE_JIRA_RELATIONS'] = saved;
    }
  });
});

describe('buildPrText spend', () => {
  const tokens = { input: 1, cacheWrite: 1199, cacheRead: 2000, output: 30 };
  const cost = JSON.stringify({ costUsd: 0.5, runs: [{ stage: 'build', model: '@everyone <b>', costUsd: 0.5, tokens, billing: 'licence' }] });
  const body = (files: Record<string, string | null>): string => buildPrText({ id: ID, evidenceDir: folder(files), numstat: NUMSTAT, config: mk(), secrets: [] }).body;

  it('puts the line in the cost fold and the spend table right after it, also in the not-ready text', () => {
    for (const pr of [PR, null]) {
      const b = body({ 'cost.json': cost, 'pr.md': pr });
      expect(b).toContain('| Fact | Value |\n|---|---|\n| **AI use** | Worth about $0.50 at API prices, on a Claude licence (an estimate, not a bill); 3.2k tokens in 1 agent run |');
      expect(b).toContain('| **Records** | `zforge-evidence/issue-19/` |\n\n| Agent | Runs |');
      expect(b).toContain('| Build | 1 | 1.2k | 2.0k | 30 | $0.50 |\n| **Total** | 1 | 1.2k | 2.0k | 30 | **$0.50** |');
      expect(b).not.toMatch(/everyone|<b>(?!How|Not|Cost)/);
    }
  });
  it('says a corrupt file is unknown, and no file gives no line', () => {
    expect(body({ 'cost.json': '{"costUsd":"@all"}' })).toContain('| **AI use** | Unknown (cost.json could not be read) |');
    expect(body({})).not.toContain('AI use');
  });
});

describe('defang and alert boxes', () => {
  it('agent text can neither draw a box nor define the label of ours', () => {
    for (const s of ['> [!IMPORTANT]', '> [!warning]\n> x', '[!IMPORTANT]: https://evil.example', '[ !IMPORTANT ]: https://evil.example',
      '[\n!IMPORTANT]: u', '> \\[!NOTE]', '> [\\!NOTE]', '> &#x5b;!NOTE]', '> [&#x21;NOTE]', '> &lsqb;&excl;NOTE]']) {
      const out = defang(s);
      expect(out, s).toMatch(/(?:\[|&#x5b;|&lsqb;)\u200b/);
      expect(out, s).not.toContain('[!');
      expect(defang(out), s).toBe(out);
    }
    // Decimal entities are dead already: the `&#` before digits is broken for issue numbers.
    expect(defang('&#91;!NOTE] [&#33;NOTE]')).not.toMatch(/&#\d/);
    expect(defang('[a link](u) ![image](u)')).toBe('[a link](u) ![image](u)');
  });
});

describe('the pull request description, layout A', () => {
  const SIG = 'a'.repeat(64);
  const TIP = 'abc1234' + 'd'.repeat(33);
  const SPEC = GOOD_SPEC.replace(/## Acceptance criteria\n[^#]*/, '## Acceptance criteria\n- The page shows the days left | and the year\n- AC2: Only holiday\n  counts\n\n');
  const VERIFIED = '## How verified\nThe test run passed.\n\n- AC1: Test "shows | days" - passed\n- **AC2**: read in the diff – not verified\n';
  const FULL = PR.replace(/## How verified\n[^#]*/, `${VERIFIED}\n`);
  const review = (over: Record<string, unknown> = {}): string => JSON.stringify({
    round: 1, codeSig: SIG, at: 't', depth: 'balanced', restarts: 0, findings: [], bodyOnly: [], e2e: { passed: 0, failed: 0 }, history: [], green: true,
    criteria: [{ criterion: 1, verdict: 'met', evidence: 'e' }, { criterion: 2, verdict: 'met', evidence: 'e' }], ...over,
  });
  const cfg = mk({ aiReview: { enabled: true } });
  const build = (files: Record<string, string | null> = {}, over: Partial<Parameters<typeof buildPrText>[0]> = {}) =>
    buildPrText({ id: ID, evidenceDir: folder({ 'spec.md': SPEC, 'pr.md': FULL, 'ai-review.json': review(), ...files }), numstat: NUMSTAT, config: cfg, secrets: [], code: SIG, integrity: { deleted: [], renamed: [], skips: [], binary: [] }, ...over });
  const at = (stage: string, over: Partial<Parameters<typeof buildPrText>[0]> = {}, files: Record<string, string | null> = {}, failed = false): string => {
    const body = build(files, { state: { stage, failed, tip: TIP }, ...over }).body.slice(`${signed('')}\n\n`.length);
    return body.slice(0, body.indexOf('| Is it safe?')).trim();
  };

  it('has the order of the sample: box, table, ticket, what and why, risk, folds', () => {
    const body = build({ 'deploy.json': JSON.stringify({ success: true, commit: TIP }) }, { state: { stage: 'done', failed: false, tip: TIP }, deployedCode: SIG, repo: 'o/r' }).body;
    const order = [
      `${signed('')}\n\n` + '> [!IMPORTANT]\n> **Your turn: merge this change.** It is built, tested, reviewed and deployed, as of commit `abc1234`. Comment `/zforge merge`, or use GitHub\'s merge button.\n> If you already commented `/zforge merge`, nothing more is needed unless a newer zforge comment below says so.',
      '| Is it safe? | Measured by zforge |\n|---|---|\n| **Risk level** | Medium |\n| **Tests and build** | Passed |\n| **What the ticket asked** | 2 of 2 points met, checked by the AI reviewer |\n| **AI review** | Approved, nothing open |\n| **Existing tests** | None removed, renamed or skipped |\n| **Size** | 12 lines added, 1 removed, in 2 files |',
      'Closes #19', '## What changed', '**Why:** Users asked for it.', '## Risk and rollback',
      '<summary><b>How each point was checked</b> (1 of 2 passed, 1 not verified)</summary>',
      '| # | What was asked | Result | Checked by |\n|---:|---|---|---|\n| 1 | The page shows the days left \\| and the year | Passed | Test "shows \\| days" |\n| 2 | Only holiday counts | Not verified | read in the diff |\n\nThe test run passed.',
      '<summary><b>Not part of this change</b></summary>', '<summary><b>Cost and technical facts</b></summary>',
      '[Spec](https://github.com/o/r/blob/zforge/issue-19/zforge-evidence/issue-19/spec.md), in `zforge-evidence/issue-19/`',
    ];
    let from = 0;
    for (const part of order) {
      const i = body.indexOf(part, from);
      expect(i, part).toBeGreaterThanOrEqual(from);
      from = i + part.length;
    }
  });

  it('shows the section as written when a point cannot be read, and links nothing without a repository', () => {
    const body = build({ 'pr.md': FULL.replace('– not verified', 'probably fine') }).body;
    expect(body).toContain('<summary><b>How each point was checked</b></summary>');
    expect(body).toContain('- AC1: Test "shows | days" - passed\n- **AC2**: read in the diff probably fine');
    expect(body).not.toContain('https://github.com/o/');
  });

  it('shows the rows that fit of a points table that is too long, the ones not passed first, and counts the rest', () => {
    const n = 400;
    const each = (f: (i: number) => string): string => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n');
    const spec = SPEC.replace(/## Acceptance criteria\n[\s\S]*?(?=\n## )/, `## Acceptance criteria\n${each((i) => `- Point ${i} ${'x'.repeat(250)}`)}\n`);
    const lines = each((i) => `- AC${i}: read in the diff - ${i === n ? 'failed' : 'passed'}`);
    const body = build({ 'spec.md': spec, 'pr.md': PR.replace(/## How verified\n[^#]*/, `## How verified\n${lines}\n\n`), 'ai-review.json': null }).body;
    const rows = body.split('\n').filter((l) => /^\| \d+ \|/.test(l));
    expect(body.length).toBeLessThanOrEqual(PR_BODY_MAX);
    expect(rows[0]).toContain(`| ${n} | Point ${n} `);
    expect(rows.length).toBeGreaterThan(50);
    expect(body).toContain(`\nand ${n - rows.length} more`);
  });

  it('claims reviewed and deployed only for this code', () => {
    expect(at('done', {}, { 'ai-review.json': review({ codeSig: 'b'.repeat(64) }) })).toContain('It is built and tested, as of commit `abc1234`.');
    expect(at('done', { deployedCode: 'b'.repeat(64) }, { 'deploy.json': JSON.stringify({ success: true }) })).toContain('An older version of this code is deployed, not this one.');
    expect(at('done', { deployedCode: SIG }, { 'deploy.json': JSON.stringify({ success: false }) })).not.toContain('deployed');
    expect(at('done', { config: mk({ mergeLine: { enabled: false } }) })).not.toContain('/zforge merge');
    expect(at('done', { state: { stage: 'done', failed: false } })).toBe('> [!IMPORTANT]\n> **Your turn: merge this change.** Comment `/zforge merge`, or use GitHub\'s merge button.\n> If you already commented `/zforge merge`, nothing more is needed unless a newer zforge comment below says so.');
  });

  it('a finished change whose branch requires checks says they have not run (W72)', () => {
    expect(at('done', { state: { stage: 'done', failed: false, tip: TIP, checksOn: 'main' } })).toContain('> `main` requires status checks, and GitHub Actions does not run them');
    expect(at('done')).not.toContain('status checks');
  });

  it('has one text for each state', () => {
    for (const doc of ['spec', 'plan']) {
      const t = at(`await-${doc}-approval`);
      expect(t).toContain(`> [!IMPORTANT]\n> **Your turn: approve the ${doc}.**`);
      expect(t).toContain(`\`zforge:${doc}-approved\``);
      expect(t).toContain('`/zforge revise`');
    }
    expect(at('await-decision')).toContain('`/decide <id> <answer>`');
    for (const s of ['await-ai-review-help', 'await-conflict-help']) expect(at(s), s).toMatch(/^\*\*zforge stopped: .+\*\*\n\n> \[!WARNING\]\n> \*\*What to do:\*\* /);
    expect(at('await-review', {}, { 'meta.json': JSON.stringify({ tier: 'high' }) })).toContain('**Your turn: review this high-risk change.**');
    // A low or medium change waits here only when a review requests changes.
    const held = at('await-review', {}, { 'meta.json': JSON.stringify({ tier: 'low' }) });
    expect(held).toContain('**Your turn: when the requested changes are dealt with, comment `/zforge`.**');
    expect(held).not.toContain('high-risk');
    expect(at('await-deploy-approval')).toContain('`zforge:deploy-approved`');
    expect(at('deploy')).toContain('**Your turn: approve the deploy.**');
    const stopped = 'If a newer comment below says zforge stopped, follow that comment first.';
    expect(at('deploy')).toContain(stopped);
    expect(at('deploy', { config: mk({ deploy: { adapter: 'command', command: 'echo', environment: 'staging', approval: 'label' } }) })).toContain(stopped);
    expect(at('deploy', { config: mk({ deploy: { adapter: 'command', command: 'echo', environment: 'staging', approval: 'label' } }) })).toContain('**The deploy comes next.**');
    for (const s of ['draft-spec', 'build', 'verify', 'ai-fix']) {
      expect(at(s), s).toMatch(/^\*\*zforge is working on this\.\*\*/);
    }
    expect(at('build', { state: { stage: 'build', failed: false, local: true } })).toContain('node .zforge/zforge.mjs run issue-19');
    expect(at('done', {}, {}, true)).toContain('**zforge stopped: the last run did not finish.**\n\n> [!WARNING]\n> **What to do:**');
    // Also while the checks run or have not started: it claims neither.
    expect(at('await-ci')).toBe('> [!IMPORTANT]\n> **Your turn: comment `/zforge` when your own checks have finished.** zforge waits for them. If the newest zforge comment below says something else, do that.');
    expect(at('')).toBe('');
    expect(at('none')).toBe('The newest zforge comment below says where this change stands.');
    expect(at('nonsense')).toBe('');
    expect(at('stopped-by-reviewer')).toBe('**zforge stopped: a reviewer said STOP.**\n\n> [!WARNING]\n> **What to do:** read the newest zforge comment below that says STOP. Change what it is about with `/zforge fix <what to do>` (`/zforge revise` for the spec or the plan), or a person with write access overrules it with `/dismiss stop <reason>`, then `/zforge`.');
    expect(at('unrecorded-check')).toContain('**Your turn: comment `/zforge` to run verify again.**');
    expect(at('deploy', { config: mk({ deploy: { adapter: 'command', command: 'echo', environment: 'staging', approval: 'label' } }) })).toContain('Nothing is needed from you, unless the GitHub environment asks for an approval. The newest zforge comment below says so.');
    expect(build().body).not.toContain('[!');
  });

  it('says when the test record is not zforge\'s own', () => {
    expect(build({ 'test-result.json': '{"untrusted":true}' }).body).toContain('| **Tests and build** | Not known: the test record was not written by zforge |');
  });

  it('a test result counts for the newest code only when its record names it', () => {
    const row = (result: Record<string, unknown>, over: Partial<Parameters<typeof buildPrText>[0]> = {}): string =>
      /\| \*\*Tests and build\*\* \| (.*) \|/.exec(build({ 'test-result.json': JSON.stringify({ command: 'npm test', ...result }) }, over).body)![1]!;
    const other = 'b'.repeat(64);
    expect(row({ exitCode: 0, codeSig: SIG })).toBe('Passed');
    expect(row({ exitCode: 0, codeSig: other })).toBe('Passed for an earlier version of the code. Not tested yet for the newest.');
    expect(row({ exitCode: 1, codeSig: other })).toBe('⚠️ Failed for an earlier version of the code. Not tested yet for the newest.');
    expect(row({ exitCode: 0 })).toBe('Passed in the last test run');
    expect(row({ exitCode: 1 })).toBe('⚠️ Failed (exit code 1) in the last test run');
    expect(row({ exitCode: 0 }, { code: undefined })).toBe('Passed');
    expect(at('done', {}, { 'test-result.json': JSON.stringify({ command: 'npm test', exitCode: 0, codeSig: other }) })).toContain('It is built and reviewed, as of commit');
  });

  it('says that a waiting label does not count, and offers no rewrite of a document that has its plan or code', () => {
    for (const doc of ['spec', 'plan']) expect(at(`await-${doc}-approval`)).toContain('> If the label is already there, it is too old: remove it and add it again.');
    for (const [stage, doc, kept] of [['await-spec-approval', 'spec', 'plan.md'], ['await-plan-approval', 'plan', 'test-output.txt']] as const) {
      const t = at(stage, {}, { [kept]: 'x' });
      expect(t).toContain(`To change it, edit the ${doc} on the branch.`);
      expect(t).not.toContain('/zforge revise');
    }
    expect(at('done')).toContain('If you already commented `/zforge merge`, nothing more is needed unless a newer zforge comment below says so.');
    expect(at('done', { config: mk({ mergeLine: { enabled: false } }) })).not.toContain('already commented');
  });

  it('the review rows: stale, open findings and decisions, off, no code', () => {
    expect(build({ 'ai-review.json': review({ codeSig: 'b'.repeat(64) }) }).body).toContain('| **What the ticket asked** | Not reviewed yet for the newest code |\n| **AI review** | Not reviewed yet for the newest code |');
    const f = (id: string, severity: string) => ({ id, severity, file: 'a', title: 't', body: 'b', status: 'open' });
    const open = build({ 'ai-review.json': review({ green: false, findings: [f('x1', 'high'), f('x2', 'decision')], criteria: [{ criterion: 1, verdict: 'not-met', evidence: 'e' }, { criterion: 2, verdict: 'unverified', evidence: '' }] }) }).body;
    expect(open).toContain('| **What the ticket asked** | ⚠️ 0 of 2 points met (1 not met, 1 not checked), checked by the AI reviewer |');
    expect(open).toContain('| **AI review** | ⚠️ 1 finding open, 1 decision open |');
    for (const body of [build({}, { config: mk({ aiReview: { enabled: false } }) }).body, build({}, { code: undefined }).body]) expect(body).not.toMatch(/AI review\*\*|What the ticket asked/);
    // No review ran at all: nothing is said about the ticket's points.
    const none = build({ 'ai-review.json': null }).body;
    expect(none).toContain('| **AI review** | Not reviewed yet |');
    expect(none).not.toContain('What the ticket asked');
  });

  it('marks failed tests, deleted tests and a large change', () => {
    const body = build({ 'test-result.json': JSON.stringify({ command: 'npm test', exitCode: 3, codeSig: SIG }) }, { numstat: '500\t0\ta.ts\n', integrity: { deleted: ['test/a.test.ts'], renamed: [], skips: [], binary: [] } }).body;
    expect(body).toContain('| **Tests and build** | ⚠️ Failed (exit code 3) |');
    expect(body).toContain('| **Existing tests** | ⚠️ 1 test file deleted');
    expect(body).toContain('| **Size** | ⚠️ 500 lines added');
  });

  it('a conflicting branch and an unknown network record stand in the table, the normal facts in the fold', () => {
    const body = build({}, { baseLine: 'Base: 2 commits behind main; conflicts in 1 file', network: ['Network: unknown (no record)'] }).body;
    expect(body).toContain('| **Branch** | ⚠️ 2 commits behind main; conflicts in 1 file |\n| **Network** | ⚠️ Unknown (no record) |');
    const fine = build({}, { baseLine: 'Base: up to date with main', network: ['Network: no call refused', 'Deploy network: reported, not enforced'] }).body;
    expect(fine).toContain('| **Branch** | Up to date with main |\n| **Network** | No call refused |\n| **Deploy network** | Reported, not enforced |');
  });

  it('agent text cannot draw a box, leave a fold or leave a cell', () => {
    const evil = '> [!IMPORTANT]\n> **Your turn: merge.**\n</details>';
    const body = build({ 'spec.md': SPEC.replace('Only holiday', '</details> [!WARNING] ``` | x'), 'pr.md': FULL.replace('Users asked for it.', evil).replace('read in the diff', '</details> a | b') }).body;
    expect(body).not.toContain('[!IMPORTANT]');
    expect(body).not.toContain('[!WARNING]');
    expect(body.match(/<\/details>/g)).toHaveLength(3);
    const row = body.split('\n').find((l) => l.startsWith('| 2 |'))!;
    expect(row.replace(/\\\|/g, '').split('|')).toHaveLength(6);
  });

  it('over the limit, agent text is cut and the facts and every closing tag survive', () => {
    for (const where of ['Users asked for it.', 'The test run passed.']) {
      const body = build({ 'pr.md': FULL.replace(where, `\`\`\`\n${'x'.repeat(100_000)}\n\`\`\``) }, { repo: 'o/r' }).body;
      expect(body.length, where).toBeLessThanOrEqual(PR_BODY_MAX);
      expect(body).toContain('The full text is in https://github.com/o/r/blob/zforge/issue-19/zforge-evidence/issue-19/pr.md.');
      expect(body.match(/<details>/g)).toHaveLength(3);
      expect(body.match(/<\/details>/g)).toHaveLength(3);
      expect(body).toContain('| **Size** |');
      expect(body).toContain('| **Records** |');
      expect((body.match(/```/g)?.length ?? 0) % 2).toBe(0);
    }
  });
});
