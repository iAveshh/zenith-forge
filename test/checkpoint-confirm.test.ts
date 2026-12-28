import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { advisor, advisorResult, recordCall, reviewer, RESULT, stream } from './helpers/checkpoint-stream.js';
import { stopNote } from '../src/checkpoints/confirm.js';

let CLI: string;
let bundleDir: string;
let dir: string;
const FIXTURE = resolve('test/fixtures/zforge.valid.yaml');
const CODE = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

beforeAll(() => {
  bundleDir = mkdtempSync(join(tmpdir(), 'zforge-ckbundle-'));
  CLI = join(bundleDir, 'zforge.mjs');
  const r = spawnSync(process.execPath, ['scripts/bundle.mjs', CLI], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`bundle failed: ${r.stderr}`);
}, 120_000);
afterAll(() => rmSync(bundleDir, { recursive: true, force: true }));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zforge-ck-'));
  copyFileSync(FIXTURE, join(dir, 'zforge.yaml'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[], input = '') {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', input, env: { ...process.env, ZFORGE_STATE_DIR: dir, ZFORGE_CHANGE_ID: 'c1', ZFORGE_STAGE: 'verify' } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const init = (tier = 'low'): void => void expect(run(['evidence', 'init', '--change', 'c1', '--tier', tier]).code).toBe(0);
const file = () => join(dir, 'zforge-evidence', 'c1', 'checkpoints.json');
const records = (): any[] => (existsSync(file()) ? JSON.parse(readFileSync(file(), 'utf8')) : []);
const record = (id: string, source = 'advisor', verdict?: string): void =>
  void expect(run(['checkpoint', 'record', '--change', 'c1', '--id', id, '--source', source, '--summary', 's', ...(verdict ? ['--verdict', verdict] : [])]).code).toBe(0);
const before = (): void => writeFileSync(join(dir, 'before.json'), existsSync(file()) ? readFileSync(file()) : '[]');
function confirm(output: string, o: { stage?: string; code?: string } = {}) {
  writeFileSync(join(dir, 'run.json'), output);
  rmSync(join(dir, 'note'), { force: true });
  const r = run(['checkpoint', 'confirm', '--change', 'c1', '--from', 'run.json', '--before', 'before.json', '--stage', o.stage ?? 'verify', '--code', o.code ?? CODE, '--note-out', 'note']);
  expect(r.code, r.err).toBe(0);
  return { status: r.out.trim(), note: existsSync(join(dir, 'note')) ? readFileSync(join(dir, 'note'), 'utf8') : '' };
}
const check = (b = 'done') => run(['checkpoint', 'check', '--change', 'c1', '--before', b]);
const stops = (code: string, b = 'done') => run(['checkpoint', 'stops', '--change', 'c1', '--code', code, '--before', b, '--note-out', 'stop-note']);

describe('an advisor or reviewer answer counts only when the run shows it', () => {
  const both = (output: string) => {
    init();
    before();
    record('pre-design');
    record('pre-done');
    return confirm(output);
  };

  it('keeps records that have their own answer', () => {
    const r = both(stream(advisor(), recordCall('pre-design', 'advisor'), advisor(), recordCall('pre-done', 'advisor')));
    expect(r).toEqual({ status: 'ok', note: '' });
    expect(check().code).toBe(0);
  });

  it('a record with no advisor call does not count, and the comment says so', () => {
    const r = both(stream(recordCall('pre-design', 'advisor'), recordCall('pre-done', 'advisor')));
    expect(r.status).toBe('unconfirmed');
    expect(r.note).toContain('zforge saw no answer');
    expect(r.note).toContain('`pre-done` (advisor)');
    expect(r.note).toContain('comment `/zforge` to run verify again');
    expect(records().map((x) => x.unconfirmed)).toEqual(['zforge saw no answer', 'zforge saw no answer']);
    expect(check().out).toContain('checkpoint:pre-done');
  });

  it('an advisor error result is no answer; a redacted result is one', () => {
    both(stream(advisorResult({ type: 'advisor_tool_result_error', error_code: 'overloaded' }), recordCall('pre-design', 'advisor'),
      advisorResult({ type: 'advisor_redacted_result', encrypted_content: 'x' }), recordCall('pre-done', 'advisor')));
    expect(records().map((x) => x.unconfirmed ?? 'ok')).toEqual(['zforge saw no answer', 'ok']);
  });

  it('one answer does not serve two records', () => {
    both(stream(advisor(), recordCall('pre-design', 'advisor'), recordCall('pre-done', 'advisor')));
    expect(records().map((x) => x.unconfirmed ?? 'ok')).toEqual(['ok', 'zforge saw no answer']);
  });

  it('an answer after the record does not count', () => {
    both(stream(advisor(), recordCall('pre-design', 'advisor'), recordCall('pre-done', 'advisor'), advisor()));
    expect(records()[1].unconfirmed).toBe('zforge saw no answer');
  });

  it('a reviewer started in the background has not answered yet', () => {
    init();
    before();
    record('pre-design', 'reviewer-subagent');
    confirm(stream(reviewer('Async agent launched successfully.'), recordCall('pre-design', 'reviewer-subagent')));
    expect(records()[0].unconfirmed).toBe('zforge saw no answer');
  });

  it("a subagent's own advisor call, a failed reviewer and another agent type are no answer", () => {
    init();
    before();
    record('pre-design');
    record('pre-done', 'reviewer-subagent');
    confirm(stream(advisor('x', { parent_tool_use_id: 'toolu_parent' }), recordCall('pre-design', 'advisor'),
      reviewer('APPROVE', { error: true }), reviewer('APPROVE', { type: 'general-purpose' }), recordCall('pre-done', 'reviewer-subagent')));
    expect(records().map((x) => x.unconfirmed)).toEqual(['zforge saw no answer', 'zforge saw no answer']);
  });

  it('a reviewer answer counts for a reviewer record, and a failed record call is not the record', () => {
    init();
    before();
    record('pre-design', 'reviewer-subagent');
    confirm(stream(recordCall('pre-design', 'reviewer-subagent', { error: true }), reviewer('APPROVE\nfine'), recordCall('pre-design', 'reviewer-subagent')));
    expect(records()[0].unconfirmed).toBeUndefined();
  });

  it('one result object (no tool calls shown) confirms nothing for Claude Code', () => {
    init();
    before();
    record('pre-design');
    confirm(RESULT);
    expect(records()[0].unconfirmed).toBe('zforge saw no answer');
  });

  it('Copilot shows no tool calls: its records stay as they are', () => {
    writeFileSync(join(dir, 'zforge.yaml'), readFileSync(FIXTURE, 'utf8').replace('harness: claude-code', 'harness: copilot\nharnessVersion: 1.2.3'));
    init();
    before();
    record('pre-design');
    confirm(RESULT);
    expect(records()[0].unconfirmed).toBeUndefined();
    expect(check('plan').code).toBe(0);
  });

  it('records from before the run are kept as they were, whatever the agent wrote', () => {
    init();
    record('pre-design');
    before();
    writeFileSync(file(), JSON.stringify([{ id: 'pre-done', source: 'advisor', summary: 's', at: 'x', overruled: { login: 'a' }, ended: true, unconfirmed: undefined }]));
    confirm(stream(recordCall('pre-done', 'advisor')));
    expect(records().map((x) => x.id)).toEqual(['pre-design', 'pre-done']);
    expect(records()[1]).not.toHaveProperty('overruled');
    expect(records()[1]).not.toHaveProperty('ended');
  });
});

describe('a STOP is kept', () => {
  it('a later approval of another agent does not override it', () => {
    init();
    before();
    record('pre-design', 'reviewer-subagent');
    record('pre-done', 'reviewer-subagent', 'stop');
    record('pre-done', 'advisor', 'approve');
    const r = confirm(stream(reviewer('APPROVE'), recordCall('pre-design', 'reviewer-subagent'), reviewer('STOP\nit deletes data'),
      recordCall('pre-done', 'reviewer-subagent', { verdict: 'stop' }), advisor(), recordCall('pre-done', 'advisor')));
    expect(r.status).toBe('stop');
    expect(records()).toHaveLength(3);
    expect(records()[1].reason).toContain('it deletes data');
    expect(check().out).toContain('checkpoint:pre-done');
  });

  it("is written by zforge when the reviewer said STOP and the agent recorded nothing or an approval", () => {
    for (const recorded of [false, true]) {
      rmSync(join(dir, 'zforge-evidence'), { recursive: true, force: true });
      init();
      before();
      if (recorded) record('pre-deploy', 'reviewer-subagent', 'approve');
      const r = confirm(stream(reviewer('**STOP**: it <!-- zforge:x --> @bob drops the table'), ...(recorded ? [recordCall('pre-deploy', 'reviewer-subagent', { verdict: 'approve' })] : [])), { stage: 'deploy' });
      expect(r.status).toBe('stop');
      const stop = records().find((x) => x.verdict === 'stop');
      expect(stop).toMatchObject({ id: 'pre-deploy', source: 'reviewer-subagent', subject: `code:${CODE}` });
      if (recorded) expect(records()[0].unconfirmed).toBe('zforge saw no answer');
      const out = stops(CODE);
      expect(out.code, out.err).toBe(3);
      const note = readFileSync(join(dir, 'stop-note'), 'utf8');
      expect(note).toContain('drops the table');
      expect(note).toContain("The reviewer's words");
      expect(note).toContain('/dismiss stop <reason>');
      expect(note).not.toContain('<!-- zforge:x');
      expect(note).not.toMatch(/(^|\s)@bob/);
    }
  });

  it('a STOP whose code is gone is not an approval', () => {
    init();
    record('pre-design', 'reviewer-subagent');
    record('pre-done', 'reviewer-subagent', 'stop');
    const list = records();
    list[1].ended = true;
    writeFileSync(file(), JSON.stringify(list));
    expect(run(['checkpoint', 'check', '--change', 'c1', '--before', 'done']).code).not.toBe(0);
  });

  it('a STOP a person overruled is an answer: verify is not asked for again', () => {
    init();
    record('pre-design', 'reviewer-subagent');
    record('pre-done', 'reviewer-subagent', 'stop');
    const list = records();
    list[1].overruled = { login: 'alice', at: '2026-01-01T00:00:00Z', reason: 'r', comment: 1 };
    writeFileSync(file(), JSON.stringify(list));
    expect(run(['checkpoint', 'check', '--change', 'c1', '--before', 'done']).code).toBe(0);
  });

  it('new code ends it, and the same code again brings it back', () => {
    init();
    before();
    record('pre-done', 'reviewer-subagent', 'stop');
    confirm(stream());
    expect(stops(OTHER).code).toBe(0);
    expect(check().out).not.toContain('stop');
    expect(records()[0].ended).toBe(true);
    expect(stops(CODE).code).toBe(3);
  });

  it('a STOP about the spec holds the plan until the spec changes', () => {
    init();
    writeFileSync(join(dir, 'zforge-evidence', 'c1', 'spec.md'), 'one');
    before();
    record('pre-design', 'reviewer-subagent', 'stop');
    confirm(stream(), { stage: 'draft-spec' });
    record('pre-design', 'advisor', 'approve');
    expect(stops(OTHER, 'plan').code).toBe(3);
    expect(check('plan').code).not.toBe(0);
    writeFileSync(join(dir, 'zforge-evidence', 'c1', 'spec.md'), 'two');
    expect(stops(OTHER, 'plan').code).toBe(0);
    expect(check('plan').code).toBe(0);
  });

  it('checkpoint drop keeps a STOP', () => {
    init();
    record('pre-deploy', 'reviewer-subagent', 'stop');
    record('pre-deploy', 'reviewer-subagent', 'approve');
    expect(run(['checkpoint', 'drop', '--change', 'c1', '--id', 'pre-deploy']).code).toBe(0);
    expect(records().map((x) => x.verdict)).toEqual(['stop']);
  });

  it('checkpoint drop takes pre-done too (a change accepted as built), no other record', () => {
    init();
    record('pre-design');
    record('pre-done');
    expect(run(['checkpoint', 'drop', '--change', 'c1', '--id', 'pre-done']).code).toBe(0);
    expect(records().map((x) => x.id)).toEqual(['pre-design']);
    expect(run(['checkpoint', 'drop', '--change', 'c1', '--id', 'pre-design']).code).not.toBe(0);
  });
});

describe('the Stop hook reads the transcript', () => {
  const hook = (transcript: string | null) => {
    if (transcript !== null) writeFileSync(join(dir, 't.jsonl'), transcript);
    return run(['hook', 'stop'], JSON.stringify({ transcript_path: join(dir, 't.jsonl') }));
  };
  const two = (): void => {
    init();
    record('pre-design');
    record('pre-done');
  };

  it('blocks the stop when a record has no answer behind it', () => {
    two();
    const r = hook(stream(advisor(), recordCall('pre-design', 'advisor'), recordCall('pre-done', 'advisor')));
    expect(r.code).toBe(2);
    expect(r.err).toContain('zforge saw no answer of the advisor or the reviewer for pre-done: ask the reviewer subagent');
    expect(r.err).not.toContain('for pre-design');
  });

  it('allows once the reviewer answered and was recorded', () => {
    two();
    expect(hook(stream(advisor(), recordCall('pre-design', 'advisor'), recordCall('pre-done', 'advisor'), reviewer('APPROVE'), recordCall('pre-done', 'reviewer-subagent'))).code).toBe(0);
  });

  it('an unreadable transcript or one of an unknown shape is as before', () => {
    two();
    expect(hook(null).code).toBe(0);
    expect(hook('not json').code).toBe(0);
  });

  it('a recorded STOP is an answer: the run may end', () => {
    init();
    record('pre-design');
    record('pre-done', 'reviewer-subagent', 'stop');
    expect(hook(null).code).toBe(0);
  });
});

describe('a record of the agent counts only when it is positively confirmed', () => {
  const forged = (o: object = {}) => ({ id: 'pre-design', source: 'reviewer-subagent', summary: 's', at: 'x', advisorError: 'x', ...o });

  it('an advisorError on a reviewer record does not skip the confirmation', () => {
    init();
    before();
    writeFileSync(file(), JSON.stringify([forged()]));
    confirm(stream());
    expect(records()[0]).not.toHaveProperty('advisorError');
    expect(records()[0].unconfirmed).toBe('zforge saw no answer');
  });

  it('a reviewer record with an advisorError never satisfies, whoever wrote it', () => {
    init();
    writeFileSync(file(), JSON.stringify([forged()]));
    expect(check('plan').out).toContain('checkpoint:pre-design');
  });

  it.each(['API Error: 529 overloaded', 'OK, sure.', 'Do not stop the server.'])('an answer with no verdict does not count: %j', (text) => {
    init();
    before();
    record('pre-design', 'reviewer-subagent');
    confirm(stream(reviewer(text), recordCall('pre-design', 'reviewer-subagent')));
    expect(records()[0].unconfirmed).toBe('zforge saw no answer');
  });

  it('a STOP in a later text block of the reviewer answer is kept', () => {
    init();
    before();
    record('pre-design', 'reviewer-subagent');
    const id = 'toolu_blocks';
    const blocks = [
      JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: 'reviewer' } }] } }),
      JSON.stringify({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'I read the diff.' }, { type: 'text', text: 'STOP\nit deletes data' }, { type: 'text', text: 'agentId: a1' }] }] } }),
    ].join('\n');
    expect(confirm(stream(blocks, recordCall('pre-design', 'reviewer-subagent'))).status).toBe('stop');
    expect(records().find((x) => x.verdict === 'stop').reason).toContain('it deletes data');
  });
});

describe("an advisor's STOP", () => {
  it('is kept and is never the answer behind an approval', () => {
    init();
    before();
    record('pre-design', 'advisor', 'approve');
    const r = confirm(stream(advisor('STOP. This deletes user data.'), recordCall('pre-design', 'advisor', { verdict: 'approve' })));
    expect(r.status).toBe('stop');
    expect(records()[0].unconfirmed).toBe('zforge saw no answer');
    expect(records().find((x) => x.verdict === 'stop')).toMatchObject({ id: 'pre-design', source: 'advisor' });
    expect(stops(CODE, 'plan').code).toBe(3);
    const note = readFileSync(join(dir, 'stop-note'), 'utf8');
    expect(note).toContain("The advisor's words");
    expect(note).toContain('deletes user data');
  });

  it('gives its reason to a STOP the agent recorded, once', () => {
    init();
    before();
    record('pre-design', 'advisor', 'stop');
    expect(confirm(stream(advisor('**STOP**: data loss'), recordCall('pre-design', 'advisor', { verdict: 'stop' }))).status).toBe('stop');
    expect(records()).toHaveLength(1);
    expect(records()[0].reason).toContain('data loss');
  });

  it('keeps its own words apart from the reviewer\'s', () => {
    init();
    before();
    record('pre-design', 'reviewer-subagent', 'stop');
    confirm(stream(advisor('STOP. first words'), reviewer('STOP\nsecond words'), recordCall('pre-design', 'reviewer-subagent', { verdict: 'stop' })));
    expect(records().map((x) => [x.source, /(first|second) words/.exec(x.reason)?.[1]])).toEqual([['reviewer-subagent', 'second'], ['advisor', 'first']]);
  });

  it('is not read from a later line', () => {
    init();
    before();
    record('pre-design');
    expect(confirm(stream(advisor('Looks fine.\n\nSTOP using the old helper later.'), recordCall('pre-design', 'advisor'))).status).toBe('ok');
  });

  it('is only a STOP at the start of its first line', () => {
    init();
    before();
    record('pre-design');
    expect(confirm(stream(advisor('Looks fine.\n\nDo not STOP here.'), recordCall('pre-design', 'advisor'))).status).toBe('ok');
    expect(records()[0].unconfirmed).toBeUndefined();
  });
});

describe('W86: the STOP comment names what brings a fix from the default branch in', () => {
  const stop = (id: 'pre-done' | 'pre-design') => ({ id, source: 'reviewer-subagent' as const, verdict: 'stop' as const, summary: 'broken on main', at: '2026-01-01T00:00:00Z' });
  it('a STOP about the code: /zforge update, then the checkpoint is asked again', () => {
    const n = stopNote([stop('pre-done')], [], 'trunk');
    expect(n).toContain('If the cause is on `trunk`, not in this change: once it is fixed there, comment `/zforge update`.');
    expect(n).toContain('the next verify asks for the checkpoint again');
    expect(n).not.toContain('one of the two');
    expect(n).toContain('The STOP holds until the code changes (by a fix, a push or a merge of `trunk`) or it is overruled.');
  });
  it('a STOP about the spec alone does not end with a merge', () => {
    const n = stopNote([stop('pre-design')], [], 'trunk');
    expect(n).not.toContain('/zforge update');
    expect(n).toContain('The STOP holds until what it is about changes or it is overruled.');
  });
});

describe('confirm on the short road', () => {
  const confirmShort = (output: string) => {
    writeFileSync(join(dir, 'run.json'), output);
    const r = spawnSync(process.execPath, [CLI, 'checkpoint', 'confirm', '--change', 'c1', '--from', 'run.json', '--before', 'before.json', '--stage', 'verify', '--code', CODE],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, ZFORGE_ROAD: 'short' } });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  it('a verify run is not stopped for a record it did not need, only for a STOP', () => {
    init();
    before();
    record('pre-done');
    expect(confirmShort(stream(recordCall('pre-done', 'advisor')))).toBe('ok');
    before();
    record('stuck', 'advisor', 'stop');
    expect(confirmShort(stream(advisor(), recordCall('stuck', 'advisor')))).toBe('stop');
  });
  it('a STOP at post-plan given while the change waits as too large is about the code: the next change of the code ends it', () => {
    init('medium');
    before();
    record('post-plan', 'advisor', 'stop');
    writeFileSync(join(dir, 'run.json'), stream(advisor(), recordCall('post-plan', 'advisor')));
    const over = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ZFORGE_ROAD: 'over' } });
    expect(over(['checkpoint', 'confirm', '--change', 'c1', '--from', 'run.json', '--before', 'before.json', '--stage', 'ai-fix', '--code', CODE]).status).toBe(0);
    expect(records()[0].subject).toBe(`code:${CODE}`);
    const later = spawnSync(process.execPath, [CLI, 'checkpoint', 'stops', '--change', 'c1', '--code', 'e'.repeat(64), '--before', 'done'],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, ZFORGE_ROAD: 'short' } });
    expect(later.status, later.stderr + later.stdout).toBe(0);
  });
  it('a STOP refreshed while the change waits as too large is about the code', () => {
    init('medium');
    before();
    record('post-plan', 'advisor', 'stop');
    const r = spawnSync(process.execPath, [CLI, 'checkpoint', 'stops', '--change', 'c1', '--code', CODE], { cwd: dir, encoding: 'utf8', env: { ...process.env, ZFORGE_ROAD: 'over' } });
    expect(r.status, r.stderr).toBe(0);
    expect(records()[0].subject).toBe(`code:${CODE}`);
  });
  it('drops a record of zforge that an agent run wrote', () => {
    init();
    before();
    const path = join(dir, 'zforge-evidence', 'c1', 'checkpoints.json');
    writeFileSync(path, JSON.stringify([{ id: 'pre-deploy', source: 'zforge', summary: 's', at: 'now' }]));
    expect(confirmShort(stream())).toBe('ok');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([]);
  });
});
