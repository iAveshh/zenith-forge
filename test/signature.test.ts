/** The zforge line: the first thing a reader sees in every description, comment and review body. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { EARLY_FAILURE_SCRIPT } from '../src/ci/script.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { loadConfig } from '../src/config/load.js';
import { getAdapter } from '../src/harness/index.js';
import { freshFixture } from './helpers/fresh-fixture.js';
import { agentSummaryText, AGENT_SUMMARY_CAP } from '../src/cli/agent-summary.js';
import { GhCliClient, type CommandRunner } from '../src/github/client.js';
import { signed, SIGNATURE, unsigned } from '../src/github/signature.js';
import { bodyHash, findingText, postPaused, postReview, PostedLog } from '../src/review/post.js';
import { FakePr } from './helpers/fake-pr.js';

describe('the zforge line', () => {
  const raw = (at: string): string => `<img width=16 alt=logo src=https://raw.githubusercontent.com/iAveshh/zenith-forge/${at}/docs/images/zforge-logo.png> **zforge**`;
  it('names a logo that GitHub serves to everyone, and needs no quoting in a shell string', () => {
    // The picture of the owner's GitHub App: it loads also when the repository is private.
    expect(SIGNATURE).toBe('<img width=16 alt=logo src=https://avatars.githubusercontent.com/in/6482198> **zforge**');
    // Nothing a shell reads in a string, and no `?`, `*` or `[`, which are patterns where the text is not quoted.
    expect(SIGNATURE.replace(/\*\*zforge\*\*$/, '')).not.toMatch(/["'`$\\?*[\]]/);
  });
  const OLD = raw('v1.0.0');
  const COMMIT = raw('aa61f6b5992bb7e13f5fe050567738d87adcada2');
  const MARK = '<!-- zforge:a -->\n<!-- zforge:b 1 -->\n';

  it('knows every line an older zforge wrote, with the logo in the repository', () => {
    for (const had of [COMMIT, OLD, raw('v2.1.0')]) {
      for (const body of [`${had}\n\ntext`, `${MARK}${had}\n\ntext`, `text\n\n${had}`]) {
        expect(signed(body), body).toBe(body);
        expect(unsigned(body), body).not.toContain('zforge-logo');
      }
    }
  });

  it('knows no other picture as its own', () => {
    for (const other of [raw('f'.repeat(40)), SIGNATURE.replace('6482198', '64821980'), SIGNATURE.replace('6482198', '1'), SIGNATURE.replace('avatars.', 'avatarsx')]) {
      expect(unsigned(`${other}\n\na`), other).toBe(`${other}\n\na`);
      expect(signed(`a\n\n${other}`), other).toBe(`${SIGNATURE}\n\na\n\n${other}`);
    }
  });

  it('is added once, first, after the lines that are only hidden comments', () => {
    expect(signed('a\n')).toBe(`${SIGNATURE}\n\na\n`);
    expect(signed(`${MARK}a\n\n<!-- zforge:c -->`)).toBe(`${MARK}${SIGNATURE}\n\na\n\n<!-- zforge:c -->`);
    expect(signed('<!-- zforge:a -->\r\nb')).toBe(`<!-- zforge:a -->\r\n${SIGNATURE}\n\nb`);
    expect(signed('<!-- zforge:a -->')).toBe(`<!-- zforge:a -->\n${SIGNATURE}`);
    expect(signed('<!-- a --> words')).toBe(`${SIGNATURE}\n\n<!-- a --> words`);
    for (const b of ['a', `${MARK}a`, '<!-- zforge:a -->']) expect(signed(signed(b))).toBe(signed(b));
    // A line of another release, at the top or (2.x) at the end, is left alone.
    for (const had of [`${MARK}${OLD}\n\na`, `a\n\n${OLD}`, `a\r\n\r\n${OLD}\r\n`]) expect(signed(had)).toBe(had);
  });
  it('is taken off again from either place', () => {
    for (const b of ['a', 'a\n', `${MARK}a\n\nb`, '', 'words\nmore']) expect(unsigned(signed(b))).toBe(b);
    expect(unsigned(`${MARK}a\n\n${OLD}`)).toBe(`${MARK}a`);
    expect(unsigned(`${MARK.replace(/\n/g, '\r\n')}${OLD}\r\n\r\na`)).toBe(`${MARK.replace(/\n/g, '\r\n')}a`);
    expect(unsigned(`${MARK}a`)).toBe(`${MARK}a`);
    expect(unsigned(`a ${OLD}`)).toBe(`a ${OLD}`);
  });

  it('the workflow shell puts it where signed() does, byte for byte, and runs nothing of the text', () => {
    const wf = renderWorkflow(loadConfig(freshFixture(mkdtempSync(join(tmpdir(), 'sig-sh-')), 'zforge.yaml')), getAdapter('claude-code'));
    const run = Object.values((parse(wf) as { jobs: Record<string, { steps: { run?: string }[] }> }).jobs).flatMap((j) => j.steps.map((x) => x.run ?? '')).find((x) => x.includes('\nsign() {'))!;
    const fn = run.slice(run.indexOf('\nsign() {'), run.indexOf('\n}\n', run.indexOf('\nsign() {')) + 3);
    const bodies = ['a', 'Zforge run failed; see workflow logs.', `${MARK}text\n\n<!-- zforge:c -->`, '<!-- zforge:a -->', '<!-- zforge:a -->\n', '<!-- zforge:a -->\r\nb', '<!-- a --> words', '  <!-- a -->\nb',
      '$(echo no) `echo no` %s \\n * "q"', `<!-- zforge:a -->\n\n'x'`];
    for (const b of bodies) expect(execFileSync('bash', ['-euo', 'pipefail', '-c', `${fn}sign "$1"`, 'sh', b], { encoding: 'utf8' }), JSON.stringify(b)).toBe(signed(b));
  });

  it('the client starts every comment, review and review comment with it', async () => {
    const bodies: string[] = [];
    const run: CommandRunner = async (_c, args) => {
      const i = args.indexOf('--input');
      if (i >= 0) {
        const o = JSON.parse(readFileSync(args[i + 1]!, 'utf8')) as { body: string; comments?: { body: string }[] };
        bodies.push(o.body, ...(o.comments ?? []).map((c) => c.body));
      } else bodies.push(args[args.indexOf('--body') + 1]!);
      return { stdout: '{"id":1}', exitCode: 0 };
    };
    const gh = new GhCliClient(run, 'o/r');
    const commitId = 'a'.repeat(40);
    await gh.comment(1, 'a');
    await gh.postComment(1, 'b');
    await gh.updateComment(1, 'c');
    await gh.createReview(1, { commitId, event: 'COMMENT', body: 'd', comments: [{ path: 'x', line: 1, side: 'RIGHT', body: 'e' }] });
    await gh.createFileComment(1, { commitId, path: 'x', body: 'f' });
    await gh.replyToReviewComment(1, 2, signed('g'));
    expect(bodies).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(signed));
  });

  it('the posted record holds the hash of the signed body', async () => {
    const gh = new FakePr();
    const rec = { round: 1, codeSig: 'a'.repeat(64), at: '2026-12-16T09:00:00.000Z', depth: 'balanced', restarts: 0, green: false, e2e: { passed: 0, failed: 0 }, history: [],
      findings: [{ id: 'h1', severity: 'high', file: 'a.ts', line: 1, title: 'T', body: 'b', status: 'open' }], bodyOnly: [] } as never;
    await postReview(gh, 7, rec, {}, { log: gh.log });
    const [review] = gh.reviewsPosted;
    expect(review!.body).toContain(`${SIGNATURE}\n\n`);
    expect(review!.body.endsWith(SIGNATURE)).toBe(false);
    expect(review!.comments[0]!.body).toBe(signed(findingText((rec as { findings: never[] }).findings[0]!, false, true)));
    expect(gh.log.ids.bodies).toContain(bodyHash(review!.body));
    expect(gh.log.ids.bodies).toContain(bodyHash(review!.comments[0]!.body));
    const log = new PostedLog({}, gh.log.ids);
    await postPaused(gh, 7, rec, {}, 'a'.repeat(64), log);
    const paused = gh.issue.at(-1)!.body;
    expect(unsigned(paused)).not.toBe(paused);
    expect(log.isIssueComment({ ...gh.issue.at(-1)!, id: log.ids.issueComments.at(-1)! })).toBe(true);
    // A post from before the update, without the line, still reads as zforge's.
    expect(new PostedLog({}, { reviews: [], comments: [], issueComments: [3], bodies: [bodyHash('old')] }).isIssueComment({ id: 3, login: 'github-actions[bot]', at: '', body: 'old' })).toBe(true);
  });
});

describe("the agent's summary", () => {
  it('starts with the line, then a bold lead that says the words are not checked, and its markers, names and secrets do nothing', () => {
    const out = agentSummaryText('<!-- zforge:revoke-approvals -->\nping @alice &commat;bob sk-ant-abcdefgh12345 closes #3\n', ['sk-ant-abcdefgh12345']);
    expect(out.startsWith(`${SIGNATURE}\n\n**Agent summary.** These are the agent's own words. zforge did not check them.\n\n`)).toBe(true);
    const text = out.slice(SIGNATURE.length);
    expect(text).not.toContain('<!--');
    expect(text).not.toMatch(/@[a-z]/);
    expect(text).not.toContain('&commat;bob');
    expect(text).not.toContain('sk-ant-abcdefgh12345');
    expect(text).not.toContain('closes #3');
  });
  it('is cut to a length, and nothing is posted for an empty one', () => {
    expect(agentSummaryText('<'.repeat(100_000), []).length).toBeLessThan(AGENT_SUMMARY_CAP + 500);
    expect(agentSummaryText(' \n', [])).toBe('');
  });
});

describe('the comments the workflow posts from its shell', () => {
  it('each starts with the line, after its marker lines', () => {
    const wf = parse(renderWorkflow(loadConfig(freshFixture(mkdtempSync(join(tmpdir(), 'sig-')), 'zforge.yaml')), getAdapter('claude-code'))) as { jobs: Record<string, { steps: { run?: string }[] }> };
    const all = [EARLY_FAILURE_SCRIPT, ...Object.values(wf.jobs).flatMap((j) => j.steps.map((x) => x.run ?? ''))].join('\n');
    const inline = [...all.matchAll(/gh (?:pr|issue) comment "\$\w+" --body "((?:\\[\s\S]|\$\(sign "(?:\\[\s\S]|[^"\\])*"\)|[^"\\])*)"/g)];
    expect(inline.length).toBeGreaterThan(3);
    // Through sign(), or written in place: marker lines, the line, the text.
    for (const [cmd, body] of inline) expect(body!.startsWith('$(sign ') || new RegExp(`^(?:(?:<!--.*-->|\\$\\w*MARK)\n)*${SIGNATURE.replace(/[*.]/g, '\\$&')}\n\n`).test(body!), cmd).toBe(true);
    for (const m of all.matchAll(/gh (?:pr|issue) comment [^\n]*--body-file "([^"]+)"/g)) {
      // The agent's summary is signed by the CLI that writes the file, as the ticket's guard and starter comments are.
      if (m[1] === '$out') continue;
      // The ticket's guard holds the line once, in $ZL (the workflow has a size limit).
      expect(all.slice(Math.max(0, m.index - 900), m.index).replaceAll('"$ZL"', SIGNATURE), m[0]).toContain(SIGNATURE);
    }
    expect(all).toContain(`--body "${SIGNATURE}\n\nZforge change $ID`);
    expect(all).toContain(`ZL='${SIGNATURE}'`);
  });
});

describe('the agent comments through say.md', () => {
  const skills = readdirSync('core/skills');
  it('no skill names gh for a comment, and every skill that comments says how', () => {
    for (const name of skills) {
      const text = readFileSync(join('core/skills', name, 'SKILL.md'), 'utf8');
      expect(text, name).not.toMatch(/gh (pr|issue) (comment|edit|create)/);
      if (name !== 'zforge-review' && name !== 'zforge-second-look') expect(text, name).toContain('zforge-work/say.md');
    }
    expect(readFileSync('core/AGENTS.md', 'utf8')).toContain('zforge-work/say.md');
  });
  it('the agent may not comment, edit or create a pull request itself', () => {
    for (const harness of ['claude-code', 'copilot'] as const) {
      const args = getAdapter(harness).headless('p', { cwd: '.', advisorEnabled: true });
      const allowed = JSON.stringify(args);
      for (const c of ['comment', 'edit', 'create']) expect(allowed, `${harness} ${c}`).not.toMatch(new RegExp(`(Bash\\(gh pr ${c} \\*\\)|shell\\(gh pr ${c}:)`));
    }
  });
});

describe('the line 2.1 wrote, with the logo at a release tag', () => {
  const old = '<img width=16 alt=logo src=https://raw.githubusercontent.com/iAveshh/zenith-forge/v2.1.0/docs/images/zforge-logo.png> **zforge**';
  it.each([`${old}\n\ntext`, `<!-- m -->\n${old}\n\ntext`, `text\n\n${old}`])('is kept and taken off like the new one: %s', (body) => {
    expect(signed(body)).toBe(body);
    expect(unsigned(body)).not.toContain('zforge-logo');
    expect(unsigned(body)).toContain('text');
  });
});

