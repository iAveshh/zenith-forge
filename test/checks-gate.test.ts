import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseFacts } from '../src/cli/stage.js';
import { checksText, mergePart, type CheckPart, type ChecksRecord } from '../src/checks/record.js';
import { checksWaitText } from '../src/checks/text.js';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { STAGES, nextStage, type RunFacts } from '../src/gates/gates.js';
import { postGate, type GateInput } from '../src/github/gate.js';
import { stateBox, type PrState, type StateFacts } from '../src/cli/pr-state.js';
import { notFinishedComment } from '../src/line/comments.js';

const built: RunFacts = { specDrafted: true, planDrafted: true, built: true, verified: false, deployed: false };
const stage = (facts: Partial<RunFacts>): string => nextStage([], [], [], { ...built, ...facts });

const problem = (message = 'Unexpected any', o: Partial<CheckPart['new'][number]> = {}): CheckPart['new'][number] =>
  ({ file: 'src/a.ts', line: 3, level: 'error', message, rule: 'no-explicit-any', ...o });
const found = (kind: 'lint' | 'types', problems: CheckPart['new']): CheckPart =>
  mergePart(undefined, kind, `npm run ${kind}`, 1, { state: 'compared', new: problems, old: 0 }, 'sig');
const noResult = (kind: 'lint' | 'types', why: string): CheckPart =>
  mergePart(undefined, kind, `npm run ${kind}`, 127, { state: 'none', new: [], old: null, why }, 'sig');
const record = (o: Partial<ChecksRecord> = {}): ChecksRecord => ({
  version: 1, codeSig: 'sig', tip: 'a'.repeat(40), base: 'b'.repeat(40), fixRounds: 2, restarts: 0, readTo: 0, parts: { lint: found('lint', [problem()]) }, bases: {},
  switched: { comments: [], more: 0, rules: [] }, ...o,
});
const text = (r: ChecksRecord | null, o: { unchecked?: boolean } = {}): string => checksWaitText(r, { secrets: [], ...o }).text;

describe('the stages of the checks', () => {
  it('come after the scan and before verify', () => {
    const at = STAGES.indexOf('await-scan');
    expect(STAGES.slice(at + 1, at + 4)).toEqual(['checks-fix', 'await-checks', 'verify']);
  });
  it('have nothing to say without the fact, or when the change is clean', () => {
    expect(stage({})).toBe('verify');
    expect(stage({ checks: { state: 'clean', rounds: 2 } })).toBe('verify');
  });
  it('wait for the build and for the scan', () => {
    const checks = { state: 'fix' as const, rounds: 0 };
    expect(stage({ built: false, checks })).toBe('build');
    expect(stage({ checks, scan: { state: 'person', rounds: 0 } })).toBe('await-scan');
    expect(stage({ checks, scan: { state: 'clean', rounds: 0 } })).toBe('checks-fix');
  });
  it('give the builder two rounds', () => {
    expect(stage({ checks: { state: 'fix', rounds: 0 } })).toBe('checks-fix');
    expect(stage({ checks: { state: 'fix', rounds: 1 } })).toBe('checks-fix');
    expect(stage({ checks: { state: 'fix', rounds: 2 } })).toBe('await-checks');
  });
  it.each(['person', 'none', 'unfinished', 'unchecked'] as const)('wait for a person at %s', (state) => {
    expect(stage({ checks: { state, rounds: 0 } })).toBe('await-checks');
  });
  it('hold a verified and deployed change too, and the short road', () => {
    const checks = { state: 'unchecked' as const, rounds: 0 };
    expect(stage({ verified: true, deployed: true, checks })).toBe('await-checks');
    const road = { road: 'short' as const, maxLines: 1, maxFiles: 1 };
    expect(stage({ planDrafted: false, road, checks: { state: 'fix', rounds: 0 } })).toBe('checks-fix');
    expect(stage({ planDrafted: false, road, checks })).toBe('await-checks');
  });
  it('next-stage takes only a fact of the right shape', () => {
    expect(parseFacts(JSON.stringify({ ...built, checks: { state: 'none', rounds: 1 } })).checks).toEqual({ state: 'none', rounds: 1 });
    for (const checks of [1, {}, { state: 'ok', rounds: 0 }, { state: 'clean', rounds: -1 }, { state: 'clean' }]) {
      expect(() => parseFacts(JSON.stringify({ ...built, checks }))).toThrow(/checks/);
    }
  });
});

describe('the comment of await-checks', () => {
  it('after two rounds: what is open, why no agent goes on, the allow line of each check and /zforge', () => {
    const r = record({ parts: { lint: found('lint', [problem()]), types: found('types', [problem('Type error', { file: 'src/b.ts', rule: 'TS2322' })]) } });
    const out = text(r);
    expect(out).toContain('<!-- zforge:await-checks ');
    expect(out).toContain('**zforge stopped: the lint and type checks find new problems in this change.**');
    expect(out).toContain('the two repair rounds of this change are used up');
    expect(out).toContain(`\`/zforge allow ${r.parts.lint!.id} <reason>\``);
    expect(out).toContain(`\`/zforge allow ${r.parts.types!.id} <reason>\``);
    expect(out).toContain('comment `/zforge`');
    expect(out).toContain('src&#47;a&#46;ts');
    expect(out).toContain('line 3');
    expect(out).toContain('Unexpected any');
    expect(out).toContain('no&#45;explicit&#45;any');
  });
  it('a check without a result: why no agent goes on, and its id', () => {
    const r = record({ fixRounds: 0, parts: { lint: noResult('lint', 'the command was not found (exit code 127)') } });
    const out = text(r);
    expect(out).toContain('the lint check gave no result');
    expect(out).toContain('the command was not found');
    expect(out).toContain('nothing for an agent to repair');
    expect(out).toContain(`\`/zforge allow ${r.parts.lint!.id} <reason>\``);
  });
  it('output that cannot be read says so', () => {
    const out = text(record({ fixRounds: 0, parts: { types: noResult('types', 'the output could not be read: a line is not understood') } }));
    expect(out).toContain('the type check gave no result');
    expect(out).toContain('the output could not be read');
  });
  it('unfinished after two restarts offers no allow', () => {
    const out = text(record({ unfinished: true, restarts: 2, parts: {} }));
    expect(out).toContain('did not finish');
    expect(out).toContain('comment `/zforge`');
    expect(out).not.toContain('/zforge allow');
  });
  it('done checks in a run with no time left for the verification say so, not that they did not finish', () => {
    const out = text(record({ unfinished: true, late: true, restarts: 4, parts: {} }));
    expect(out).toContain('the checks are done, but each run has too little time left for the verification');
    expect(out).not.toContain('did not finish');
    expect(out).toContain('comment `/zforge`');
    expect(out).not.toBe(text(record({ unfinished: true, restarts: 4, parts: {} })));
  });
  it('code that was not checked, with or without a record, says nothing of the old list', () => {
    for (const r of [null, record()]) {
      const out = text(r, { unchecked: true });
      expect(out).toContain('have not run on the newest code');
      expect(out).not.toContain('/zforge allow');
    }
  });
  it('names only the checks that hold: a passed and an allowed one are left out', () => {
    const lint = found('lint', [problem()]);
    const allowed = { ...lint, allowed: { by: 'a', at: 'x', reason: 'r', comment: 1, id: lint.id!, keys: {} } };
    const types = found('types', [problem('Type error')]);
    const out = text(record({ parts: { lint: allowed, types } }));
    expect(out).toContain('the type check finds new problems');
    expect(out).not.toContain(lint.id!);
    expect(out).not.toContain('Unexpected any');
  });
  it('lists at most 20, each cut at 150 characters, and counts the rest', () => {
    const many = Array.from({ length: 130 }, (_, i) => problem(`m${i} ${'x'.repeat(400)}`));
    const out = text(record({ parts: { lint: found('lint', many) } }));
    expect(out.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(21);
    expect(out).toContain('- and 110 more');
    expect(out).not.toContain('x'.repeat(151));
  });
  it('a file name, a message and a reason of no result are data, and a secret is scrubbed', () => {
    const hostile = 'a`\n@octo <!-- zforge:x --> |b hunter2secret';
    const out = checksWaitText(record({ parts: { lint: found('lint', [problem(hostile, { file: hostile, rule: hostile })]), types: noResult('types', hostile) } }), { secrets: ['hunter2secret'] }).text;
    expect(out).not.toContain('@octo');
    expect(out).not.toContain('<!-- zforge:x');
    expect(out).not.toContain('hunter2secret');
  });
});

describe('the words of the comment', () => {
  it('says the two repair rounds of this change are used up only when the rounds are spent', () => {
    expect(text(record())).toContain('No agent goes on: the two repair rounds of this change are used up.');
    const early = text(record({ fixRounds: 1 }));
    expect(early).toContain('A person decides now.');
    expect(early).not.toContain('used up');
    expect(early).not.toContain('twice');
  });
  it('counts no allowed problem among the rest', () => {
    const many = (n: number): CheckPart['new'] => Array.from({ length: n }, (_, i) => problem(`m${i}`));
    const first = found('lint', many(130));
    const allowed = { by: 'a', at: 'x', reason: 'r', comment: 1, id: first.id!, keys: first.keys! };
    const part = mergePart({ ...first, allowed }, 'lint', 'npm run lint', 1, { state: 'compared', new: many(160), old: 0 }, 'sig');
    const out = text(record({ parts: { lint: part } }));
    expect(out).toContain('- and 10 more');
  });
  it('a check without a result is allowed to go on without it, not as a list', () => {
    const r = record({ parts: { lint: noResult('lint', 'gone') } });
    const out = text(r);
    expect(out).toContain('lets the change go on without this check');
    expect(out).not.toMatch(/\blist\b/);
    const both = text(record({ parts: { lint: noResult('lint', 'gone'), types: found('types', [problem('Type error')]) } }));
    expect(both).toContain('lets the change go on without this check');
    expect(both).toContain('When the list is right as it is');
  });
  it('a failing command and a failing build are said in plain words, without what they printed', () => {
    const fails = (kind: 'lint' | 'types', why: string): CheckPart =>
      mergePart(undefined, kind, `npm run ${kind}`, 1, { state: 'none', fixable: true, new: [], old: null, why, output: 'SECRETLY-PRINTED' }, 'sig');
    const check = text(record({ parts: { lint: fails('lint', 'the command fails on this change and passes on the default branch') } }));
    expect(check).toContain('**zforge stopped: the lint check fails on this change.**');
    expect(check).toContain('the two repair rounds of this change are used up');
    expect(check).not.toContain('SECRETLY-PRINTED');
    expect(check).not.toContain('gave no result');
    const build = text(record({ fixRounds: 1, parts: { lint: fails('lint', 'the build fails on this change and passes on the default branch'), types: fails('types', 'the build fails on this change and passes on the default branch') } }));
    expect(build).toContain('**zforge stopped: the build fails on this change.**');
    expect(build).toContain('A person decides now.');
    expect(build).not.toContain('SECRETLY-PRINTED');
  });
  it('a command that ran into its limit: the limit and the two ways out', () => {
    const out = text(record({ fixRounds: 0, parts: { lint: noResult('lint', 'the command did not finish in time') } }));
    expect(out).toContain('10 minutes');
    expect(out).toContain('make the command faster');
    expect(out).toContain('take `stack.lintCommand` out');
    expect(text(record({ parts: { lint: noResult('lint', 'gone') } }))).not.toContain('10 minutes');
  });
  it('an allow of a missing result says that it ends with the next version of the code', () => {
    expect(text(record({ parts: { lint: noResult('lint', 'gone') } }))).toContain('ends with the next version of the code');
    expect(text(record())).not.toContain('next version of the code');
  });
  it('links the run when the workflow says where it is', () => {
    vi.stubEnv('GITHUB_SERVER_URL', 'https://github.com');
    vi.stubEnv('GITHUB_REPOSITORY', 'o/r');
    vi.stubEnv('GITHUB_RUN_ID', '123');
    expect(text(record())).toContain('(https://github.com/o/r/actions/runs/123)');
    vi.stubEnv('GITHUB_RUN_ID', '');
    expect(text(record())).not.toContain('actions/runs');
    vi.unstubAllEnvs();
  });
  it('with nothing open says what holds the change', () => {
    const out = text(record({ parts: {} }));
    expect(out).toContain('**zforge stopped: this change is held by the lint and type checks.**');
    expect(out).toContain('comment `/zforge`');
    expect(out).not.toContain('stopped: .');
    expect(out).not.toContain('/zforge allow');
  });
});

describe('gate checks', () => {
  const posts: string[] = [];
  const gh = {
    issueComments: async () => posts.map((body, i) => ({ id: i + 1, login: 'github-actions[bot]', at: '2027-01-02T10:00:00Z', body })),
    comment: async (_: number, body: string) => void posts.push(body),
  } as never;
  const post = async (o: Partial<GateInput>): Promise<string | null> => {
    const before = posts.length;
    await postGate(gh, { kind: 'checks', pr: 1, requesters: [], ...o });
    return posts[before] ?? null;
  };

  it('is said once for each set of open lists', async () => {
    posts.length = 0;
    expect(await post({ checks: record() })).not.toBeNull();
    expect(await post({ checks: record() })).toBeNull();
    expect(await post({ checks: record(), asked: true })).toBeNull();
    expect(await post({ checks: record({ parts: { lint: found('lint', [problem(), problem('Other')]) } }) })).not.toBeNull();
  });
  it('says a list again when another one was said since', async () => {
    posts.length = 0;
    const a = record();
    const b = record({ parts: { lint: found('lint', [problem('Other')]) } });
    for (const checks of [a, b, a]) expect(await post({ checks })).not.toBeNull();
    expect(await post({ checks: a })).toBeNull();
    expect(posts.at(-1)).toContain(a.parts.lint!.id);
  });
  it('a missing result, an unfinished run and unchecked code are said again to a person who asks', async () => {
    for (const o of [{ checks: record({ parts: { lint: noResult('lint', 'gone') } }) }, { checks: record({ unfinished: true, parts: {} }) }, { unchecked: true }]) {
      posts.length = 0;
      expect(await post(o)).not.toBeNull();
      expect(await post(o)).toBeNull();
      expect(await post({ ...o, asked: true })).not.toBeNull();
    }
  });
  it('says nothing without a record', async () => {
    posts.length = 0;
    expect(await post({})).toBeNull();
  });
});

describe('what a person sees elsewhere', () => {
  const config = zforgeConfigSchema.parse({
    client: 'a', harness: 'claude-code', stack: { language: 'typescript', testCommand: 'npm test' }, codeHost: { kind: 'github', defaultBranch: 'main' },
    deploy: { adapter: 'command', command: 'x', environment: 'staging' }, reviewers: ['a'], aiReview: { enabled: false },
  });
  const facts: StateFacts = { id: 'issue-1', tested: false, reviewed: false, deployed: 'no', link: () => null };
  const box = (s: string): string => stateBox({ stage: s, failed: false } as PrState, config, facts);
  it('the description says who has to act', () => {
    expect(box('checks-fix')).toContain('zforge is working on this');
    expect(box('await-checks')).toContain('the lint or type check holds this change');
  });
  it('a merge comment on a held change says what to do', () => {
    expect(notFinishedComment({ id: 1, stage: 'await-checks' })).toContain('comment `/zforge`, which says what is left to do');
  });
});

describe('zforge gate --kind checks', () => {
  it('knows its own newest comment when the GitHub App wrote it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zforge-checks-gate-'));
    try {
      const log = join(dir, 'gh.log');
      const r0 = record({ codeSig: 'c'.repeat(64) });
      const said = { id: 1, body: checksWaitText(r0, { secrets: [] }).text, created_at: '2027-01-02T10:00:00Z', user: { login: 'zforge-acme[bot]', id: 5, type: 'Bot' } };
      writeFileSync(join(dir, 'comments.json'), JSON.stringify([[said]]));
      writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncase "$*" in *--paginate*) cat ${JSON.stringify(join(dir, 'comments.json'))};; *) echo '{}';; esac\n`, { mode: 0o755 });
      const yaml = readFileSync(resolve('test/fixtures/zforge.valid.yaml'), 'utf8').replace('stack:\n', 'stack:\n  lintCommand: npm run lint\n');
      writeFileSync(join(dir, 'zforge.yaml'), `${yaml}\ngithub: { app: { slug: zforge-acme, clientId: Iv1.abcdef, botId: 5 } }\nnetwork: { mode: report }\n`);
      writeFileSync(join(dir, 'checks.json'), checksText(r0));
      const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('src/cli.ts'), 'gate', '--kind', 'checks', '--repo', 'o/r', '--pr', '4', '--record', 'checks.json', '--config', 'zforge.yaml'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env['PATH']}` } });
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(log, 'utf8')).not.toContain('zforge stopped');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('posts the comment of the record, without a check that is not set any more', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zforge-checks-gate-'));
    try {
      const log = join(dir, 'gh.log');
      writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncase "$*" in *--paginate*) echo '[]';; *) echo '{}';; esac\ncat >> ${JSON.stringify(log)} 2>/dev/null\n`, { mode: 0o755 });
      writeFileSync(join(dir, 'zforge.yaml'), readFileSync(resolve('test/fixtures/zforge.valid.yaml'), 'utf8').replace('stack:\n', 'stack:\n  lintCommand: npm run lint\n'));
      writeFileSync(join(dir, 'checks.json'), checksText(record({ codeSig: 'c'.repeat(64), parts: { lint: found('lint', [problem()]), types: found('types', [problem('Old type error')]) } })));
      const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('src/cli.ts'), 'gate', '--kind', 'checks', '--repo', 'o/r', '--pr', '4', '--record', 'checks.json', '--config', 'zforge.yaml'], { cwd: dir, encoding: 'utf8', input: '', env: { ...process.env, PATH: `${dir}:${process.env['PATH']}` } });
      expect(r.status, r.stderr).toBe(0);
      const sent = readFileSync(log, 'utf8');
      expect(sent).toContain('the lint check finds new problems');
      expect(sent).not.toContain('Old type error');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
