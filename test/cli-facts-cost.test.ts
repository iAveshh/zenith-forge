import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOD_PR, GOOD_SPEC, jiraSpec } from './helpers/docs.js';
import { withoutAiOff } from './helpers/fresh-fixture.js';

const CLI = resolve('src/cli.ts');
const FIXTURE = resolve('test/fixtures/zforge.valid.yaml');
const OK_RUN = 'ok-run.json';
const ERR_RUN = 'err-run.json';
let dir: string;

function run(args: string[], input = '') {
  const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, ...args], {
    cwd: dir, encoding: 'utf8', input, env: { ...process.env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const git = (...a: string[]) => {
  const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zforge-facts-'));
  copyFileSync(FIXTURE, join(dir, 'zforge.yaml'));
  copyFileSync(resolve('test/fixtures/claude-run.json'), join(dir, OK_RUN));
  copyFileSync(resolve('test/fixtures/claude-run-real-error.json'), join(dir, ERR_RUN));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const ev = (id: string, f: string) => join(dir, 'zforge-evidence', id, f);
const gitInit = () => { git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); };
const init = (id: string, tier = 'low') => expect(run(['evidence', 'init', '--change', id, '--tier', tier]).code).toBe(0);
const wr = (id: string, name: string, input = 'content') => expect(run(['evidence', 'write', '--change', id, '--name', name], input).code).toBe(0);
const facts = (id: string) => {
  const r = run(['facts', '--change', id]);
  expect(r.code, r.err).toBe(0);
  expect(r.out.trim().split('\n').length).toBe(1);
  return JSON.parse(r.out) as Record<string, unknown>;
};

describe('documentation standard', () => {
  const meta = (id: string) => JSON.parse(readFileSync(ev(id, 'meta.json'), 'utf8')) as Record<string, unknown>;
  it('evidence init marks new changes docStandard 3', () => {
    init('m');
    expect(meta('m')['docStandard']).toBe(3);
  });
  it('evidence write refuses a question without a form under standard 3 only', () => {
    init('q');
    const open = GOOD_SPEC.replace(/## Open questions\n[\s\S]*$/, '## Open questions\n- Which colour?\n- Which size? **If you approve:**\n');
    const r = run(['evidence', 'write', '--change', 'q', '--name', 'spec.md'], open);
    expect(r.code).toBe(1);
    expect(r.err).toContain('spec.md: open question 1 needs one of the forms');
    expect(r.err).toContain('spec.md: open question 2: nothing after "If you approve"');
    expect(existsSync(ev('q', 'spec.md'))).toBe(false);
    writeFileSync(ev('q', 'meta.json'), JSON.stringify({ ...meta('q'), docStandard: 2 }));
    wr('q', 'spec.md', open);
  });
  it('evidence write refuses an "Answered" line in another form under standard 3 only', () => {
    init('n');
    const bad = GOOD_SPEC.replace(/## Assumptions\n[\s\S]*?(?=## Open questions)/, '## Assumptions\n**Answered:** everybody (ticket)\n\n');
    const r = run(['evidence', 'write', '--change', 'n', '--name', 'spec.md'], bad);
    expect(r.code).toBe(1);
    expect(r.err).toContain('- **Answered:** <answer> (<where it stands>)');
    expect(existsSync(ev('n', 'spec.md'))).toBe(false);
    writeFileSync(ev('n', 'meta.json'), JSON.stringify({ ...meta('n'), docStandard: 2 }));
    wr('n', 'spec.md', bad);
  });
  it('a hand-edited spec with a formless question stays drafted', () => {
    gitInit(); init('h');
    writeFileSync(ev('h', 'spec.md'), GOOD_SPEC.replace(/## Open questions\n[\s\S]*$/, '## Open questions\n- Which colour?\n'));
    expect(facts('h')['specDrafted']).toBe(true);
  });
  it('evidence write takes a pr.md without AC lines; evidence verify names the missing ones (standard 2 only)', () => {
    init('ac');
    const spec = GOOD_SPEC.replace('## Acceptance criteria\nThe thing works.\n', '## Acceptance criteria\n- The thing works.\n- It is logged.\n');
    wr('ac', 'spec.md', spec);
    wr('ac', 'pr.md', GOOD_PR);
    const v = run(['evidence', 'verify', '--change', 'ac']);
    expect(v.code).toBe(1);
    expect(v.err).toContain('pr.md (How verified: no line for AC1)');
    expect(v.err).toContain('pr.md (How verified: no line for AC2)');
    writeFileSync(ev('ac', 'meta.json'), JSON.stringify({ ...meta('ac'), docStandard: 1 }));
    expect(run(['evidence', 'verify', '--change', 'ac']).err).not.toContain('no line for AC');
  });
  it('evidence write refuses a malformed spec.md and names the problems', () => {
    init('w');
    const r = run(['evidence', 'write', '--change', 'w', '--name', 'spec.md'], '# Spec\n\n## Problem\nx\n');
    expect(r.code).toBe(1);
    expect(r.err).toContain('missing section: Design');
    expect(existsSync(ev('w', 'spec.md'))).toBe(false);
    const p = run(['evidence', 'write', '--change', 'w', '--name', 'pr.md'], '# PR\n');
    expect(p.code).toBe(1);
    expect(p.err).toContain('missing section: Why');
    wr('w', 'spec.md', GOOD_SPEC);
    wr('w', 'pr.md', GOOD_PR);
  });
  it('evidence write takes any spec for an unmarked (older) change', () => {
    init('u');
    writeFileSync(ev('u', 'meta.json'), JSON.stringify({ ...meta('u'), docStandard: undefined }));
    wr('u', 'spec.md', '# Spec');
  });
  it('a malformed spec does not count as drafted when marked; an unmarked old spec still does', () => {
    gitInit(); init('s');
    writeFileSync(ev('s', 'spec.md'), '# Spec\n');
    expect(facts('s')['specDrafted']).toBe(false);
    writeFileSync(ev('s', 'meta.json'), JSON.stringify({ ...meta('s'), docStandard: undefined }));
    expect(facts('s')['specDrafted']).toBe(true);
    init('s2'); wr('s2', 'spec.md', GOOD_SPEC);
    expect(facts('s2')['specDrafted']).toBe(true);
  });
  it('Jira configured, spec title without an id: not drafted, problem named', () => {
    gitInit();
    writeFileSync(join(dir, 'zforge.yaml'), readFileSync(join(dir, 'zforge.yaml'), 'utf8') + 'jira:\n  projectKey: ABC\n');
    init('j');
    const r = run(['evidence', 'write', '--change', 'j', '--name', 'spec.md'], GOOD_SPEC);
    expect(r.code).toBe(1);
    expect(r.err).toContain('spec title needs a Jira id like ABC-123');
    writeFileSync(ev('j', 'spec.md'), GOOD_SPEC);
    expect(facts('j')['specDrafted']).toBe(false);
    wr('j', 'spec.md', jiraSpec('ABC-12'));
    expect(facts('j')['specDrafted']).toBe(true);
  });
  it('raise-tier keeps docStandard', () => {
    init('r');
    expect(run(['evidence', 'raise-tier', '--change', 'r', '--tier', 'high']).code).toBe(0);
    expect(meta('r')).toMatchObject({ tier: 'high', docStandard: 3 });
    init('r1');
    writeFileSync(ev('r1', 'meta.json'), JSON.stringify({ ...meta('r1'), docStandard: 1 }));
    expect(run(['evidence', 'raise-tier', '--change', 'r1', '--tier', 'high']).code).toBe(0);
    expect(meta('r1')).toMatchObject({ tier: 'high', docStandard: 1 });
    init('r0');
    writeFileSync(ev('r0', 'meta.json'), JSON.stringify({ ...meta('r0'), docStandard: undefined }));
    expect(run(['evidence', 'raise-tier', '--change', 'r0', '--tier', 'high']).code).toBe(0);
    expect('docStandard' in meta('r0')).toBe(false);
  });
});

/** A spec that differs by version in its design; text after "None" under Open questions would be a question. */
const VERSIONED = (v: string): string => GOOD_SPEC.replace('A small change.', `A small change, ${v}.`);

describe('facts', () => {
  it('fresh folder: all false, no timestamps', () => {
    init('a');
    expect(facts('a')).toEqual({ specDrafted: false, planDrafted: false, built: false, verified: false, deployed: false });
  });
  it('reflects spec/plan/test-output written through the CLI', () => {
    gitInit(); init('b');
    wr('b', 'spec.md', GOOD_SPEC); wr('b', 'plan.md'); wr('b', 'test-output.txt');
    const f = facts('b');
    expect(f).toMatchObject({ specDrafted: true, planDrafted: true, built: true, verified: false, deployed: false });
    expect(f['specUpdatedAt']).toBe(new Date(statSync(ev('b', 'spec.md')).mtimeMs).toISOString());
    expect(typeof f['planUpdatedAt']).toBe('string');
  });
  it('blank spec is not drafted', () => {
    gitInit(); init('c');
    writeFileSync(ev('c', 'spec.md'), '  \n'); // evidence write refuses it under the documentation standard
    expect(facts('c')['specDrafted']).toBe(false);
  });
  it('uses the committer date for committed files and flips approvals stale when changed after', () => {
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    init('d'); wr('d', 'spec.md', VERSIONED('v1'));
    git('add', '.'); git('commit', '-q', '-m', 'spec', '--date=2020-01-01T00:00:00Z');
    const f1 = facts('d');
    expect(f1['specUpdatedAt']).toBe(git('log', '-1', '--format=%cI', '--', 'zforge-evidence/d/spec.md'));
    const approval = JSON.stringify([{ gate: 'spec', actor: 'alice', at: new Date(Date.parse(f1['specUpdatedAt'] as string) + 60_000).toISOString() }]);
    const ns = (f: unknown, ap: string) => run(['next-stage', '--tier', 'low', '--facts', JSON.stringify(f), '--approvals', ap]);
    expect(ns(f1, approval).out.trim()).not.toBe('await-spec-approval');
    // edit and recommit later than the approval
    const later = new Date(Date.now() + 3600_000).toISOString();
    wr('d', 'spec.md', VERSIONED('v2'));
    spawnSync('git', ['add', '.'], { cwd: dir });
    const c = spawnSync('git', ['commit', '-q', '-m', 'spec2'], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: later, GIT_AUTHOR_DATE: later } });
    expect(c.status).toBe(0);
    const f2 = facts('d');
    expect(f2['specUpdatedAt']).toBe(git('log', '-1', '--format=%cI', '--', 'zforge-evidence/d/spec.md'));
    expect(Date.parse(f2['specUpdatedAt'] as string)).toBeGreaterThan(Date.parse(JSON.parse(approval)[0].at));
    expect(ns(f2, approval).out.trim()).toBe('await-spec-approval');
  });
  it('--ticket-changed-at is a fact; flaky tests and a red baseline are facts from their records', () => {
    gitInit(); init('tk');
    const r = run(['facts', '--change', 'tk', '--ticket-changed-at', '2026-01-03T00:00:00Z']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)['ticketChangedAt']).toBe('2026-01-03T00:00:00.000Z');
    expect(run(['facts', '--change', 'tk', '--ticket-changed-at', 'soon']).code).toBe(2);
    expect(facts('tk')['testsFlaky']).toBeUndefined();
    writeFileSync(ev('tk', 'test-result.json'), JSON.stringify({ command: 'npm test', exitCode: 0, exitCodes: [1, 0], flaky: true }));
    writeFileSync(ev('tk', 'baseline.json'), JSON.stringify({ measured: true, exitCode: 1 }));
    expect(facts('tk')).toMatchObject({ testsFlaky: true, baselineRed: true });
    writeFileSync(ev('tk', 'baseline.json'), JSON.stringify({ measured: false, reason: 'x' }));
    writeFileSync(ev('tk', 'test-result.json'), 'not json');
    const f = facts('tk');
    expect(f['baselineRed']).toBeUndefined();
    expect(f['testsFlaky']).toBeUndefined();
    // next-stage takes the fact: a spec approval before it is stale.
    const ap = JSON.stringify([{ gate: 'spec', actor: 'alice', at: '2026-01-02T00:00:00Z' }]);
    const g = { specDrafted: true, planDrafted: false, built: false, verified: false, deployed: false, ticketChangedAt: '2026-01-03T00:00:00Z' };
    expect(run(['next-stage', '--tier', 'low', '--facts', JSON.stringify(g), '--approvals', ap]).out.trim()).toBe('await-spec-approval');
    expect(run(['next-stage', '--tier', 'low', '--facts', JSON.stringify({ ...g, ticketChangedAt: 'x' }), '--approvals', ap]).code).toBe(2);
  });
  it('uses mtime for an uncommitted file inside a git repo', () => {
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    init('e'); wr('e', 'plan.md');
    expect(facts('e')['planUpdatedAt']).toBe(new Date(statSync(ev('e', 'plan.md')).mtimeMs).toISOString());
  });
  it('tracked file edited after commit without committing: max(commit, mtime) makes approval stale', () => {
    gitInit();
    init('t'); wr('t', 'spec.md', VERSIONED('v1'));
    git('add', '.'); git('commit', '-q', '-m', 's', '--date=2020-01-01T00:00:00Z');
    const f1 = facts('t');
    const approvalAt = new Date(Date.parse(f1['specUpdatedAt'] as string) + 1000).toISOString();
    const approval = JSON.stringify([{ gate: 'spec', actor: 'alice', at: approvalAt }]);
    const ns = (f: unknown) => run(['next-stage', '--tier', 'low', '--facts', JSON.stringify(f), '--approvals', approval]).out.trim();
    expect(ns(f1)).not.toBe('await-spec-approval');
    const t = new Date(Date.now() + 3600_000);
    wr('t', 'spec.md', VERSIONED('v2'));
    utimesSync(ev('t', 'spec.md'), t, t);
    const f2 = facts('t');
    expect(Date.parse(f2['specUpdatedAt'] as string)).toBeGreaterThan(Date.parse(approvalAt));
    expect(ns(f2)).toBe('await-spec-approval');
  });
  it('fails closed outside a git work tree when spec/plan exists', () => {
    init('n'); wr('n', 'spec.md', GOOD_SPEC);
    const r = run(['facts', '--change', 'n']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('cannot determine spec/plan timestamp: not a git work tree');
  });
  it('no spec/plan: works outside a git work tree with fields omitted', () => {
    init('o');
    expect(facts('o')['specUpdatedAt']).toBeUndefined();
  });
  it('verified only when evidence is complete', () => {
    gitInit(); init('v');
    wr('v', 'spec.md', GOOD_SPEC); wr('v', 'pr.md', GOOD_PR); wr('v', 'plan.md'); wr('v', 'test-output.txt'); wr('v', 'review.md');
    wr('v', 'cost.json', '{"costUsd":1}');
    writeFileSync(ev('v', 'test-result.json'), '{"exitCode":0}');
    expect(facts('v')['verified']).toBe(false);
    expect(run(['checkpoint', 'record', '--change', 'v', '--id', 'pre-design', '--source', 'reviewer-subagent', '--summary', 's']).code).toBe(0);
    expect(run(['checkpoint', 'record', '--change', 'v', '--id', 'pre-done', '--source', 'reviewer-subagent', '--summary', 's']).code).toBe(0);
    // W3 (M-5): without the workflow's trusted code check, verified is false (fail closed).
    expect(facts('v')['verified']).toBe(false);
    // The trusted code check: the newest Zforge-Verified-Code trailer equals the tip's CODE SIG.
    const withCode = (val: string) => run(['facts', '--change', 'v', '--code-verified', val]);
    expect(JSON.parse(withCode('yes').out)['verified']).toBe(true);
    expect(JSON.parse(withCode('no').out)['verified']).toBe(false);
    expect(withCode('maybe').code).toBe(2);
  });
  it('deployed from deploy.json success', () => {
    init('p');
    writeFileSync(ev('p', 'deploy.json'), '{"success":false}');
    expect(facts('p')['deployed']).toBe(false);
    writeFileSync(ev('p', 'deploy.json'), '{"success":true}');
    expect(facts('p')['deployed']).toBe(true);
    writeFileSync(ev('p', 'deploy.json'), 'garbage');
    expect(facts('p')['deployed']).toBe(false);
  });
  it('exit 1 meta.json (unreadable) without meta; 2 without --change', () => {
    const r = run(['facts', '--change', 'nope']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('meta.json (unreadable)');
    expect(run(['facts']).code).toBe(2);
  });
});

describe('deploy approval facts', () => {
  const factsAt = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, 'facts', '--change', 'd1', ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, ...env },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const at = (args: string[], env?: Record<string, string>) => {
    const r = factsAt(args, env);
    expect(r.code, r.err).toBe(0);
    return (JSON.parse(r.out) as Record<string, unknown>)['deployUpdatedAt'];
  };
  // A gh that answers: no reviews, and one workflow revocation comment at `revokedAt`.
  const stubGh = (revokedAt: string) => {
    const comments = JSON.stringify([[{ body: '<!-- zforge:revoke-approvals -->', user: { login: 'github-actions[bot]' }, created_at: revokedAt }]]);
    writeFileSync(join(dir, 'gh'), `#!/bin/sh\ncase "$2" in */comments) echo '${comments}' ;; *) echo '[[]]' ;; esac\n`, { mode: 0o755 });
    return { PATH: `${dir}:${process.env['PATH']}` };
  };
  const PR = ['--pr', '9', '--repo', 'o/r'];

  it('deployUpdatedAt comes from --code-verified-at and is absent without it', () => {
    init('d1');
    expect(at([])).toBeUndefined();
    expect(at(['--code-verified-at', '2026-01-02T01:00:00+01:00'])).toBe('2026-01-02T00:00:00.000Z');
  });
  it('is raised to a newer revocation comment, never lowered by an older one', () => {
    init('d1');
    const since = ['--code-verified-at', '2026-01-02T00:00:00Z', ...PR];
    expect(at(since, stubGh('2026-01-03T00:00:00Z'))).toBe('2026-01-03T00:00:00.000Z');
    expect(at(since, stubGh('2026-01-01T00:00:00Z'))).toBe('2026-01-02T00:00:00.000Z');
  });
  it('stays absent with a revocation but no --code-verified-at', () => {
    init('d1');
    expect(at(PR, stubGh('2026-01-03T00:00:00Z'))).toBeUndefined();
  });
  it('an invalid or empty --code-verified-at is a usage error', () => {
    init('d1');
    for (const bad of ['yesterday', '']) {
      const r = factsAt(['--code-verified-at', bad]);
      expect(r.code, bad).toBe(2);
      expect(r.err).toContain('--code-verified-at must be an ISO timestamp');
    }
  });
});

describe('next-stage deploy approval mode', () => {
  const F = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false, deployUpdatedAt: '2026-01-02T00:00:00Z' };
  const gates = [{ gate: 'spec', actor: 'alice' }, { gate: 'plan', actor: 'alice' }];
  const ns = (approvals: unknown[], facts: unknown = F) =>
    run(['next-stage', '--tier', 'medium', '--facts', JSON.stringify(facts), '--approvals', JSON.stringify(approvals)]);
  const labelMode = () =>
    writeFileSync(join(dir, 'zforge.yaml'), readFileSync(FIXTURE, 'utf8').replace('  environment: staging', '  environment: staging\n  approval: label'));

  it('reads the mode from config', () => {
    expect(ns(gates).out.trim()).toBe('deploy');
    labelMode();
    expect(ns(gates).out.trim()).toBe('await-deploy-approval');
    expect(ns([...gates, { gate: 'deploy', actor: 'alice', at: '2026-01-02T00:00:01Z' }]).out.trim()).toBe('deploy');
  });
  it('rejects a deployUpdatedAt that is not a timestamp', () => {
    const r = ns(gates, { ...F, deployUpdatedAt: 'soon' });
    expect(r.code).toBe(2);
    expect(r.err).toContain('--facts.deployUpdatedAt');
  });
});

describe('ai review facts', () => {
  const SIG = 'a'.repeat(64);
  const OLD = 'b'.repeat(64);
  const SHA = 'c'.repeat(40);
  const AT = '2026-01-03T00:00:00.000Z';
  const enable = () => writeFileSync(join(dir, 'zforge.yaml'), withoutAiOff(readFileSync(FIXTURE, 'utf8')) + 'aiReview:\n  enabled: true\n');
  type F = { id: string; severity: string; file: string; title: string; body: string; status: string };
  const finding = (id: string, severity: string, status = 'open'): F => ({ id, severity, file: 'src/a.ts', title: `t-${id}`, body: 'b', status });
  const round = (n: number, codeSig: string, open: string[], serious: string[]) =>
    ({ round: n, codeSig, at: AT, open, serious, counts: { high: 0, medium: 0, low: 0, decision: 0 } });
  const record = (id: string, o: { codeSig?: string; findings?: F[]; green?: boolean; history?: ReturnType<typeof round>[]; fixNoop?: { codeSig: string; at: string } } = {}) => {
    const codeSig = o.codeSig ?? SIG;
    writeFileSync(ev(id, 'ai-review.json'), JSON.stringify({
      round: (o.history ?? []).length || 1, codeSig, at: AT, depth: 'balanced', restarts: 0, findings: o.findings ?? [], bodyOnly: [],
      e2e: { passed: 0, failed: 0 }, green: o.green ?? false, history: o.history ?? [round(1, codeSig, [], [])],
      ...(o.fixNoop === undefined ? {} : { fixNoop: o.fixNoop }),
    }));
  };
  const ai = (id: string, extra: string[] = [], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, 'facts', '--change', id, ...extra], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, ...env },
    });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as Record<string, unknown> & { aiReview?: Record<string, unknown> };
  };
  const CODE = ['--code', SIG];
  // A gh that answers from files: issue events, reviews; every login has write, except a login named nobody.
  const stubGh = (events: unknown[], reviews: unknown[] = [], comments: unknown[] = []) => {
    writeFileSync(join(dir, 'events.json'), JSON.stringify([events]));
    writeFileSync(join(dir, 'reviews.json'), JSON.stringify([reviews]));
    writeFileSync(join(dir, 'comments.json'), JSON.stringify([comments]));
    writeFileSync(join(dir, 'gh'), [
      '#!/bin/sh',
      'case "$2" in',
      `  */issues/*/events) cat '${join(dir, 'events.json')}' ;;`,
      `  */pulls/*/reviews) cat '${join(dir, 'reviews.json')}' ;;`,
      `  */issues/*/comments) cat '${join(dir, 'comments.json')}' ;;`,
      `  */collaborators/nobody/permission) echo '{"permission":"read"}' ;;`,
      `  */collaborators/*/permission) echo '{"permission":"write"}' ;;`,
      `  *) echo '[[]]' ;;`,
      'esac', '',
    ].join('\n'), { mode: 0o755 });
    return { PATH: `${dir}:${process.env['PATH']}` };
  };
  const PR = ['--pr', '9', '--repo', 'o/r', '--review-commits', SHA];
  const label = (actor: string, at: string, event = 'labeled') => ({ event, label: { name: 'zforge:ai-review-override' }, actor: { login: actor }, created_at: at });

  it('off: no aiReview fact, even with a record', () => {
    init('x'); record('x', { green: true });
    expect(ai('x', CODE)['aiReview']).toBeUndefined();
  });
  it('on, no record: nothing reviewed', () => {
    enable(); init('x');
    expect(ai('x', CODE)['aiReview']).toEqual({
      enabled: true, reviewedCode: false, green: false, repliesNewer: false, onlyDecisionsOpen: false, onlyAnsweredDecisions: false, fixNoop: false,
      resumeRequested: false, paused: false, overridden: false,
    });
  });
  it('a record for the current code that is not green', () => {
    enable(); init('x'); record('x', { findings: [finding('h1', 'high')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ reviewedCode: true, green: false, onlyDecisionsOpen: false });
  });
  it('a record for an older code (or no --code) is stale and never green', () => {
    enable(); init('x'); record('x', { codeSig: OLD, green: true });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ reviewedCode: false, green: false });
    record('x', { green: true });
    expect(ai('x')['aiReview']).toMatchObject({ reviewedCode: false, green: false });
  });
  it('green: greenAt is the record time', () => {
    enable(); init('x'); record('x', { green: true, findings: [finding('l1', 'low', 'accepted')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ reviewedCode: true, green: true, greenAt: AT });
  });
  it('only an unanswered decision open; an answer recorded after the record is newer', () => {
    enable(); init('x');
    const d = finding('d1', 'decision');
    record('x', { findings: [d, finding('l1', 'low', 'fixed'), finding('h1', 'high', 'fixed')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ onlyDecisionsOpen: true, repliesNewer: false });
    writeFileSync(ev('x', 'ai-review-decisions.json'), JSON.stringify({ d1: { login: 'alice', at: '2026-01-04T00:00:00Z', text: 'yes', fingerprint: `${d.file}\u0000${d.title}` } }));
    expect(ai('x', CODE)['aiReview']).toMatchObject({ onlyDecisionsOpen: false, repliesNewer: true, onlyAnsweredDecisions: true });
  });
  it('every decision answered before the record was computed: onlyAnsweredDecisions (a new round, not a fix)', () => {
    enable(); init('x');
    const d = finding('d1', 'decision');
    record('x', { findings: [d, finding('l1', 'low', 'accepted')] });
    writeFileSync(ev('x', 'ai-review-decisions.json'), JSON.stringify({ d1: { login: 'alice', at: '2026-01-02T00:00:00Z', text: 'yes', fingerprint: `${d.file}\u0000${d.title}` } }));
    expect(ai('x', CODE)['aiReview']).toMatchObject({ onlyDecisionsOpen: false, repliesNewer: false, onlyAnsweredDecisions: true });
    // An answer to another fingerprint (the id now means something else) does not count.
    writeFileSync(ev('x', 'ai-review-decisions.json'), JSON.stringify({ d1: { login: 'alice', at: '2026-01-02T00:00:00Z', text: 'yes', fingerprint: 'other' } }));
    expect(ai('x', CODE)['aiReview']).toMatchObject({ onlyDecisionsOpen: true, onlyAnsweredDecisions: false });
    // An open high is not only decisions.
    record('x', { findings: [d, finding('h1', 'high')] });
    writeFileSync(ev('x', 'ai-review-decisions.json'), JSON.stringify({ d1: { login: 'alice', at: '2026-01-02T00:00:00Z', text: 'yes', fingerprint: `${d.file}\u0000${d.title}` } }));
    expect(ai('x', CODE)['aiReview']).toMatchObject({ onlyAnsweredDecisions: false });
  });
  it('a decision answered while a round was running: next-stage is ai-review, and that round is green (no ai-fix loop)', () => {
    enable(); init('x');
    const d = finding('d1', 'decision');
    record('x', { findings: [d] });
    writeFileSync(ev('x', 'ai-review-decisions.json'), JSON.stringify({ d1: { login: 'alice', at: '2026-01-02T00:00:00Z', text: 'yes', fingerprint: `${d.file}\u0000${d.title}` } }));
    const facts = { ...ai('x', CODE), specDrafted: true, planDrafted: true, built: true, verified: true, deployUpdatedAt: '2026-01-01T00:00:00Z' };
    const ns = run(['next-stage', '--tier', 'low', '--facts', JSON.stringify(facts), '--approvals', JSON.stringify([{ gate: 'spec', actor: 'alice' }, { gate: 'plan', actor: 'alice' }])]);
    expect(ns.out.trim()).toBe('ai-review');
    // The reviewer repeats the decision: the round counts the answer and is green.
    writeFileSync(join(dir, 'f.json'), JSON.stringify({ findings: [{ id: 'd1', severity: 'decision', file: d.file, title: d.title, body: 'b' }] }));
    writeFileSync(join(dir, 'e.json'), '{"passed":0,"failed":0}');
    writeFileSync(join(dir, 'd.patch'), '');
    writeFileSync(join(dir, 'c.txt'), `${d.file}\n`);
    const r = run(['review', 'record', '--change', 'x', '--findings', 'f.json', '--e2e', 'e.json', '--diff', 'd.patch', '--changed-files', 'c.txt', '--code', SIG]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('green');
    expect(r.out).not.toContain('not green');
    expect(ai('x', CODE)['aiReview']).toMatchObject({ green: true, onlyAnsweredDecisions: false });
  });
  it('reviewerOwed: only the reviewer\'s own omissions open, for the record\'s code; a mixed or green record is not', () => {
    enable(); init('x');
    record('x', { findings: [finding('criteria-unverified', 'high')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ reviewedCode: true, green: false, reviewerOwed: true });
    record('x', { codeSig: OLD, findings: [finding('criteria-unverified', 'high')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ reviewedCode: false, reviewerOwed: false });
    record('x', { findings: [finding('findings-dropped', 'high'), finding('h1', 'high')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ reviewerOwed: false });
    record('x', { green: true, findings: [finding('l1', 'low', 'accepted')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ green: true, reviewerOwed: false });
  });
  it('fixNoop: set by review fix-noop for the reviewed code only; a stale record or a new round drops it', () => {
    enable(); init('x'); record('x', { findings: [finding('h1', 'high')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ fixNoop: false });
    expect(run(['review', 'fix-noop', '--change', 'x', '--code', OLD]).out).toContain('nothing marked');
    expect(ai('x', CODE)['aiReview']).toMatchObject({ fixNoop: false });
    expect(run(['review', 'fix-noop', '--change', 'x', '--code', SIG]).code).toBe(0);
    expect(ai('x', CODE)['aiReview']).toMatchObject({ fixNoop: true });
    // The tip's code moved on: the mark is for older code.
    expect(ai('x', ['--code', OLD])['aiReview']).toMatchObject({ fixNoop: false, reviewedCode: false });
    record('x', { findings: [finding('h1', 'high')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ fixNoop: false });
  });
  it('rerunReviewOnResume: only start findings at the pause; absent otherwise', () => {
    enable(); init('x'); record('x', { findings: [finding('e2e-port-in-use', 'high')] });
    expect(ai('x', CODE)['aiReview']).not.toHaveProperty('rerunReviewOnResume');
    expect(run(['review', 'fix-noop', '--change', 'x', '--code', SIG]).code).toBe(0);
    expect(ai('x', CODE)['aiReview']).toMatchObject({ fixNoop: true, rerunReviewOnResume: true });
  });
  it('an open low is not only decisions; a newer builder reply counts as newer, an older one does not', () => {
    enable(); init('x'); record('x', { findings: [finding('d1', 'decision'), finding('l1', 'low')] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ onlyDecisionsOpen: false, repliesNewer: false });
    writeFileSync(ev('x', 'ai-review-replies.json'), JSON.stringify({ l1: { text: 'ok', at: '2026-01-02T00:00:00Z' } }));
    expect(ai('x', CODE)['aiReview']).toMatchObject({ repliesNewer: false });
    writeFileSync(ev('x', 'ai-review-replies.json'), JSON.stringify({ l1: { text: 'ok', at: '2026-01-04T00:00:00Z' } }));
    expect(ai('x', CODE)['aiReview']).toMatchObject({ repliesNewer: true });
  });
  it('paused on no progress; a green record never pauses', () => {
    enable(); init('x');
    const same = [round(1, SIG, ['f'], ['f']), round(2, SIG, ['f'], ['f'])];
    record('x', { findings: [finding('h1', 'high')], history: same });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ paused: true });
    record('x', { green: true, history: same });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ paused: false });
  });
  it('high tier: only a review approval submitted after greenAt counts', () => {
    enable(); init('x', 'high'); record('x', { green: true });
    const review = (at: string) => [{ user: { login: 'octocat' }, state: 'APPROVED', submitted_at: at, commit_id: SHA }];
    expect(ai('x', [...CODE, ...PR], stubGh([], review('2026-01-02T00:00:00Z')))['reviewApproved']).toBe(false);
    expect(ai('x', [...CODE, ...PR], stubGh([], review(AT)))['reviewApproved']).toBe(false);
    expect(ai('x', [...CODE, ...PR], stubGh([], review('2026-01-04T00:00:00Z')))['reviewApproved']).toBe(true);
  });
  it('off: a review approval before any record still counts', () => {
    init('x', 'high');
    const review = [{ user: { login: 'octocat' }, state: 'APPROVED', submitted_at: '2026-01-02T00:00:00Z', commit_id: SHA }];
    expect(ai('x', PR, stubGh([], review))['reviewApproved']).toBe(true);
  });
  it('overridden only by a human with write access, labelled after the latest record', () => {
    enable(); init('x'); record('x', { findings: [finding('h1', 'high')] });
    const over = (events: unknown[]) => ai('x', [...CODE, ...PR], stubGh(events))['aiReview']!['overridden'];
    expect(over([label('alice', '2026-01-04T00:00:00Z')])).toBe(true);
    expect(over([label('github-actions[bot]', '2026-01-04T00:00:00Z')])).toBe(false);
    expect(over([label('other[bot]', '2026-01-04T00:00:00Z')])).toBe(false);
    expect(over([label('nobody', '2026-01-04T00:00:00Z')])).toBe(false);
    expect(over([label('alice', '2026-01-02T00:00:00Z')])).toBe(false);
    expect(over([label('alice', '2026-01-04T00:00:00Z'), label('alice', '2026-01-05T00:00:00Z', 'unlabeled')])).toBe(false);
    // Without a pull request there are no labels.
    expect(ai('x', CODE)['aiReview']!['overridden']).toBe(false);
  });
  it('an override is bound to the reviewed code: a later code change needs a fresh review', () => {
    enable(); init('x'); record('x', { codeSig: OLD, findings: [finding('h1', 'high')] });
    expect(ai('x', [...CODE, ...PR], stubGh([label('alice', '2026-01-04T00:00:00Z')]))['aiReview']).toMatchObject({ reviewedCode: false, overridden: false });
  });
  it('paused: a push (record for older code) leaves the pause to a fresh review', () => {
    enable(); init('x');
    record('x', { codeSig: OLD, findings: [finding('h1', 'high')], history: [round(1, OLD, ['f'], ['f']), round(2, OLD, ['f'], ['f'])] });
    expect(ai('x', CODE)['aiReview']).toMatchObject({ reviewedCode: false, paused: true });
  });
  it('resumeRequested: a /zforge comment after the record by a person with write access; bots, read-only and older ones are ignored', () => {
    enable(); init('x');
    record('x', { findings: [finding('h1', 'high')], history: [round(1, SIG, ['f'], ['f']), round(2, SIG, ['f'], ['f'])] });
    const c = (login: string, at: string, body = '/zforge') => ({ body, user: { login }, created_at: at });
    const resume = (comments: unknown[]) => ai('x', [...CODE, ...PR], stubGh([], [], comments))['aiReview']!['resumeRequested'];
    expect(resume([c('alice', '2026-01-04T00:00:00Z')])).toBe(true);
    expect(resume([c('github-actions[bot]', '2026-01-04T00:00:00Z')])).toBe(false);
    expect(resume([c('other[bot]', '2026-01-04T00:00:00Z')])).toBe(false);
    expect(resume([c('nobody', '2026-01-04T00:00:00Z')])).toBe(false);
    expect(resume([c('alice', '2026-01-02T00:00:00Z')])).toBe(false);
    expect(resume([c('alice', '2026-01-04T00:00:00Z', 'thanks /zforge')])).toBe(false);
    expect(ai('x', CODE)['aiReview']!['resumeRequested']).toBe(false);
  });
  it('a resume after a fix that changed nothing must come after that fix (else the pause stands)', () => {
    enable(); init('x');
    record('x', { findings: [finding('h1', 'high')], fixNoop: { codeSig: SIG, at: '2026-01-05T00:00:00Z' } });
    const c = (at: string) => ({ body: '/zforge', user: { login: 'alice' }, created_at: at });
    const facts = (comments: unknown[]) => ai('x', [...CODE, ...PR], stubGh([], [], comments))['aiReview']!;
    expect(facts([c('2026-01-04T00:00:00Z')])).toMatchObject({ fixNoop: true, resumeRequested: false });
    expect(facts([c('2026-01-06T00:00:00Z')])).toMatchObject({ fixNoop: true, resumeRequested: true });
  });
  it('the no-progress pause ignores the rounds before the latest /zforge of a person', () => {
    enable(); init('x');
    const rounds = [round(1, SIG, ['f'], ['f']), round(2, SIG, ['f'], ['f'])];
    record('x', { findings: [finding('h1', 'high')], history: rounds });
    const c = (login: string, at: string) => ({ body: '/zforge', user: { login }, created_at: at });
    const paused = (comments: unknown[]) => ai('x', [...CODE, ...PR], stubGh([], [], comments))['aiReview']!['paused'];
    expect(paused([])).toBe(true);
    // A person's resume after both rounds: the pause starts afresh (the next stage is one more ai-fix).
    expect(paused([c('alice', '2026-01-04T00:00:00Z')])).toBe(false);
    // A bot's or a read-only login's /zforge is no resume.
    expect(paused([c('github-actions[bot]', '2026-01-04T00:00:00Z'), c('nobody', '2026-01-04T00:00:00Z')])).toBe(true);
    // A resume before the rounds changes nothing.
    expect(paused([c('alice', '2025-12-01T00:00:00Z')])).toBe(true);
  });
  it('next-stage: ai-review stages only when the config enables the reviewer', () => {
    const F = { specDrafted: true, planDrafted: true, built: true, verified: true, deployed: false, deployUpdatedAt: '2026-01-02T00:00:00Z',
      aiReview: { enabled: true, reviewedCode: true, green: false, repliesNewer: false, onlyDecisionsOpen: true, onlyAnsweredDecisions: false, fixNoop: false, resumeRequested: false, paused: false, overridden: false } };
    const ns = (facts: unknown) => run(['next-stage', '--tier', 'medium', '--facts', JSON.stringify(facts), '--approvals', JSON.stringify([{ gate: 'spec', actor: 'alice' }, { gate: 'plan', actor: 'alice' }])]);
    expect(ns(F).out.trim()).toBe('deploy');
    enable();
    expect(ns(F).out.trim()).toBe('await-decision');
    // Enabled in the config but no aiReview fact (fail closed): review first.
    const { aiReview: _, ...bare } = F;
    expect(ns(bare).out.trim()).toBe('ai-review');
    const bad = ns({ ...F, aiReview: { ...F.aiReview, green: 'yes' } });
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--facts.aiReview');
    // reviewerOwed is optional; when given it must be a boolean.
    const owed = ns({ ...F, aiReview: { ...F.aiReview, reviewerOwed: 'yes' } });
    expect(owed.code).toBe(2);
    expect(owed.err).toContain('--facts.aiReview.reviewerOwed must be a boolean');
    const rerun = ns({ ...F, aiReview: { ...F.aiReview, rerunReviewOnResume: 'yes' } });
    expect(rerun.code).toBe(2);
    expect(rerun.err).toContain('--facts.aiReview.rerunReviewOnResume must be a boolean');
    expect(ns({ ...F, aiReview: { ...F.aiReview, onlyDecisionsOpen: false, rerunReviewOnResume: true, resumeRequested: true } }).out.trim()).toBe('ai-review');
    expect(ns({ ...F, aiReview: { ...F.aiReview, onlyDecisionsOpen: false, reviewerOwed: true } }).out.trim()).toBe('await-ai-review-help');
    expect(ns({ ...F, aiReview: { ...F.aiReview, onlyDecisionsOpen: false, reviewerOwed: true, resumeRequested: true } }).out.trim()).toBe('ai-review');
  });
});

describe('cost record', () => {
  const rec = (id: string, from: string) => run(['cost', 'record', '--change', id, '--from', from]);
  const cost = (id: string) => JSON.parse(readFileSync(ev(id, 'cost.json'), 'utf8')) as { costUsd: number };
  it('accepts claude-run.json and sums two runs', () => {
    init('c1');
    const one = rec('c1', OK_RUN);
    expect(one.code, one.err).toBe(0);
    const first = cost('c1').costUsd;
    expect(first).toBeGreaterThan(0);
    expect(rec('c1', OK_RUN).code).toBe(0);
    expect(cost('c1').costUsd).toBeCloseTo(first * 2, 10);
  });
  // GitHub's RUNNER_TEMP is neither the working directory nor the system temp directory.
  it('accepts the run result from RUNNER_TEMP; evidence write still refuses it', () => {
    init('c1r');
    const runnerTemp = mkdtempSync(join(tmpdir(), 'runner-'));
    const elsewhere = mkdtempSync(join(tmpdir(), 'system-tmp-'));
    const from = join(runnerTemp, 'run.json');
    copyFileSync(resolve(dir, OK_RUN), from);
    vi.stubEnv('TMPDIR', elsewhere);
    try {
      expect(rec('c1r', from).code).toBe(1);
      vi.stubEnv('RUNNER_TEMP', runnerTemp);
      const r = rec('c1r', from);
      expect(r.code, r.err).toBe(0);
      const w = run(['evidence', 'write', '--change', 'c1r', '--name', 'spec.md', '--from', from]);
      expect(w.code).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  // Without this a run that stops early leaves nothing to explain why.
  it('reports what the agent said and was denied, scrubbed and safe for an Actions log', () => {
    init('c1d');
    writeFileSync(join(dir, 'denied.json'), JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, num_turns: 4, total_cost_usd: 0.01,
      result: 'I stopped.\n::set-env name=X::y\r::error::forged\nkey sk-or-plain-value-123456',
      permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'node .zforge/zforge.mjs facts' } }],
    }));
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'sk-or-plain-value-123456');
    try {
      const r = rec('c1d', 'denied.json');
      expect(r.code, r.err).toBe(0);
      expect(r.err).toContain('agent> turns 4, success');
      expect(r.err).toContain('agent> denied Bash {"command":"node .zforge/zforge.mjs facts"}');
      expect(r.err).toContain('agent> I stopped.');
      expect(r.err).not.toContain('sk-or-plain-value-123456');
      for (const line of r.err.split(/[\r\n]+/).filter(Boolean)) expect(line.startsWith('agent> '), line).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  // A failed run was still billed (seen on a real run that ran out of credit).
  const failedRun = (extra: Record<string, unknown>) =>
    writeFileSync(join(dir, 'failed.json'), JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 402', ...extra }));
  it('adds the cost of an is_error result and still refuses it', () => {
    init('c2');
    failedRun({ total_cost_usd: 0.25 });
    const r = rec('c2', 'failed.json');
    expect(r.code).toBe(1);
    expect(r.err).toContain('run result is an error; its cost was recorded');
    expect(r.out).toContain('"ok":false');
    expect(cost('c2')).toEqual({ costUsd: 0.25 });
    expect(rec('c2', OK_RUN).code).toBe(0);
    expect(rec('c2', 'failed.json').code).toBe(1);
    expect(cost('c2')).toEqual({ costUsd: 0.5123 });
  });
  it('records a zero cost from a real error result', () => {
    init('c2z');
    expect(rec('c2z', ERR_RUN).code).toBe(1);
    expect(cost('c2z')).toEqual({ costUsd: 0 });
  });
  it.each([
    ['no cost', {}],
    ['a non-numeric cost', { total_cost_usd: '1' }],
    ['a negative cost', { total_cost_usd: -1 }],
  ])('writes nothing for an is_error result with %s', (_n, extra) => {
    init('c2n');
    failedRun(extra);
    const r = rec('c2n', 'failed.json');
    expect(r.code).toBe(1);
    expect(r.err).toContain('cost not recorded');
    expect(existsSync(ev('c2n', 'cost.json'))).toBe(false);
  });
  it('leaves a corrupt cost.json alone on an is_error result', () => {
    init('c2c');
    writeFileSync(ev('c2c', 'cost.json'), 'garbage');
    failedRun({ total_cost_usd: 0.25 });
    const r = rec('c2c', 'failed.json');
    expect(r.code).toBe(1);
    expect(r.err).toContain('cost.json is corrupt');
    expect(readFileSync(ev('c2c', 'cost.json'), 'utf8')).toBe('garbage');
  });
  it('rejects costUsd null', () => {
    init('c3');
    writeFileSync(join(dir, 'nocost.json'), JSON.stringify({ type: 'result', is_error: false, result: 'x' }));
    const r = rec('c3', 'nocost.json');
    expect(r.code).toBe(1);
    expect(existsSync(ev('c3', 'cost.json'))).toBe(false);
  });
  it('rejects --from outside roots', () => {
    init('c4');
    expect(rec('c4', '/etc/passwd').code).toBe(1);
    expect(existsSync(ev('c4', 'cost.json'))).toBe(false);
  });
  it('refuses an uninitialised change', () => {
    const r = rec('zzz', OK_RUN);
    expect(r.code).toBe(1);
    expect(r.err).toContain('change not initialised');
  });
  describe('copilot (no cost reporting)', () => {
    const COPILOT_RUN = 'copilot-run.jsonl';
    const useCopilot = () => {
      writeFileSync(join(dir, 'zforge.yaml'), readFileSync(FIXTURE, 'utf8').replace('harness: claude-code', 'harness: copilot\nharnessVersion: 1.2.3'));
      writeFileSync(join(dir, COPILOT_RUN), '{"type":"assistant.message","content":"ok"}\n');
    };
    const raw = (id: string) => readFileSync(ev(id, 'cost.json'), 'utf8');
    it('records costUsd 0 and reported false, and keeps reported false across runs', () => {
      useCopilot(); init('p1');
      const r = rec('p1', COPILOT_RUN);
      expect(r.code, r.err).toBe(0);
      expect(JSON.parse(raw('p1'))).toEqual({ costUsd: 0, reported: false });
      expect(rec('p1', COPILOT_RUN).code).toBe(0);
      expect(JSON.parse(raw('p1'))).toEqual({ costUsd: 0, reported: false });
    });
    it('an error run still fails with exit 1 and writes nothing', () => {
      useCopilot(); init('p2');
      writeFileSync(join(dir, 'bad.jsonl'), '{"type":"error","message":"x"}\n');
      expect(rec('p2', 'bad.jsonl').code).toBe(1);
      writeFileSync(join(dir, 'empty.jsonl'), '');
      expect(rec('p2', 'empty.jsonl').code).toBe(1);
      expect(existsSync(ev('p2', 'cost.json'))).toBe(false);
    });
    it('a prior reported cost keeps reporting; a corrupt reported flag fails closed', () => {
      useCopilot(); init('p3');
      writeFileSync(ev('p3', 'cost.json'), '{"costUsd":2}');
      expect(rec('p3', COPILOT_RUN).code).toBe(0);
      expect(JSON.parse(raw('p3'))).toEqual({ costUsd: 2 });
      writeFileSync(ev('p3', 'cost.json'), '{"costUsd":0,"reported":"no"}');
      const r = rec('p3', COPILOT_RUN);
      expect(r.code).toBe(1);
      expect(r.err).toContain('cost.json is corrupt');
    });
    it('a later reporting run after an unreported one drops the flag', () => {
      init('p4');
      writeFileSync(ev('p4', 'cost.json'), '{"costUsd":0,"reported":false}');
      expect(rec('p4', OK_RUN).code).toBe(0);
      expect(JSON.parse(raw('p4'))).toEqual({ costUsd: 0.0123 });
    });
    it('a copilot config without harnessVersion is a config error (exit 1)', () => {
      init('p5');
      writeFileSync(join(dir, 'zforge.yaml'), readFileSync(FIXTURE, 'utf8').replace('harness: claude-code', 'harness: copilot'));
      const r = rec('p5', OK_RUN);
      expect(r.code).toBe(1);
    });
  });
  it('fails closed on a corrupt existing cost.json, file untouched', () => {
    for (const [i, bad] of ['{nope', '{"costUsd":-1}', '{"costUsd":"1"}', '[1]'].entries()) {
      const id = `k${i}`;
      init(id);
      writeFileSync(ev(id, 'cost.json'), bad);
      const r = rec(id, OK_RUN);
      expect(r.code, bad).toBe(1);
      expect(r.err).toContain('cost.json is corrupt');
      expect(readFileSync(ev(id, 'cost.json'), 'utf8')).toBe(bad);
    }
  });
  describe('the list of runs', () => {
    type Run = { stage: string; model: string | null; costUsd: number | null };
    const file = (id: string) => JSON.parse(readFileSync(ev(id, 'cost.json'), 'utf8')) as { costUsd: number; reported?: false; runs?: Run[] };
    const record = (id: string, stage: string, extra: string[] = [], from = OK_RUN) => run(['cost', 'record', '--change', id, '--from', from, '--stage', stage, ...extra]);
    const config = (agent: string, aiReview?: string) => {
      const yaml = readFileSync(FIXTURE, 'utf8').replace(/^harness: claude-code$/m, `agents:\n  - harness: claude-code\n    auth: anthropic-key\n${agent}`);
      writeFileSync(join(dir, 'zforge.yaml'), aiReview === undefined ? yaml : `${withoutAiOff(yaml)}aiReview:\n  enabled: true\n${aiReview}`);
    };
    it('cost record --stage adds the run and its model, and a second run keeps the first', () => {
      init('r1');
      config('    model: claude-a');
      expect(record('r1', 'build').code).toBe(0);
      config('    model: claude-b');
      expect(record('r1', 'verify').code).toBe(0);
      expect(file('r1')).toEqual({ costUsd: 0.0246, runs: [{ stage: 'build', model: 'claude-a', costUsd: 0.0123, billing: 'api' }, { stage: 'verify', model: 'claude-b', costUsd: 0.0123, billing: 'api' }] });
    });
    it('a review run records the model of its review level, and the second look the model of its own', () => {
      init('r2');
      config('    model: claude-agent', '  level: max\n  levels:\n    max:\n      model: claude-max\n    low:\n      model: claude-low\n  secondLook:\n    enabled: true\n    level: low\n');
      for (const stage of ['ai-review', 'second-look', 'ai-fix']) {
        const r = record('r2', stage);
        expect(r.code, r.err).toBe(0);
      }
      expect(file('r2').runs!.map((r) => [r.stage, r.model])).toEqual([['ai-review', 'claude-max'], ['second-look', 'claude-low'], ['ai-fix', 'claude-agent']]);
    });
    it('--tier picks the level of aiReview.levelByTier', () => {
      init('r3');
      config('    model: claude-agent', '  levelByTier:\n    high: max\n  levels:\n    max:\n      model: claude-max\n    balanced:\n      model: claude-bal\n');
      expect(record('r3', 'ai-review', ['--tier', 'high']).code).toBe(0);
      expect(record('r3', 'ai-review', ['--tier', 'low']).code).toBe(0);
      expect(file('r3').runs!.map((r) => r.model)).toEqual(['claude-max', 'claude-bal']);
      expect(record('r3', 'ai-review', ['--tier', 'huge']).code).not.toBe(0);
    });
    it('a failed run that stated its cost is in the list; no model set gives null', () => {
      init('r4');
      writeFileSync(join(dir, 'failed.json'), JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 402', total_cost_usd: 0.25 }));
      expect(record('r4', 'build', [], 'failed.json').code).toBe(1);
      expect(file('r4')).toEqual({ costUsd: 0.25, runs: [{ stage: 'build', model: null, costUsd: 0.25, billing: 'api', failed: true }] });
    });
    it('without --stage it adds the cost and keeps the list that is there', () => {
      init('r5');
      writeFileSync(ev('r5', 'cost.json'), '{"costUsd":1,"runs":[{"stage":"build","model":"claude-a","costUsd":1}]}');
      expect(rec('r5', OK_RUN).code).toBe(0);
      expect(file('r5')).toEqual({ costUsd: 1.0123, runs: [{ stage: 'build', model: 'claude-a', costUsd: 1 }] });
    });
    it('a cost.json without a list still reads', () => {
      init('r6');
      writeFileSync(ev('r6', 'cost.json'), '{"costUsd":1}');
      expect(record('r6', 'verify').code).toBe(0);
      expect(file('r6')).toEqual({ costUsd: 1.0123, runs: [{ stage: 'verify', model: null, costUsd: 0.0123, billing: 'api' }] });
    });
    it('records the tokens, and licence billing from the auth of the agent', () => {
      writeFileSync(join(dir, 'zforge.yaml'), readFileSync(FIXTURE, 'utf8').replace(/^harness: claude-code$/m, 'agents:\n  - harness: claude-code\n    auth: claude-licence'));
      writeFileSync(join(dir, 'u.json'), JSON.stringify({ type: 'result', is_error: false, total_cost_usd: 0.5, modelUsage: { m: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 } } }));
      init('t1');
      expect(record('t1', 'build', [], 'u.json').code).toBe(0);
      expect(file('t1').runs).toEqual([{ stage: 'build', model: null, costUsd: 0.5, tokens: { input: 1, cacheWrite: 4, cacheRead: 3, output: 2 }, billing: 'licence' }]);
    });
    it('with --stage a run that states no cost is added with costUsd null, and still refused', () => {
      writeFileSync(join(dir, 'empty.json'), '');
      writeFileSync(join(dir, 'nocost.json'), '{"type":"result","is_error":false,"result":"ok"}');
      writeFileSync(join(dir, 'crash.json'), '{"type":"result","subtype":"error_during_execution","is_error":true,"total_cost_usd":0,"modelUsage":{}}');
      init('t2');
      for (const from of ['empty.json', 'nocost.json', 'crash.json', 'no-such-file.json']) expect(record('t2', 'build', [], from).code, from).toBe(1);
      const lost = { stage: 'build', model: null, costUsd: null, billing: 'api' };
      expect(file('t2')).toEqual({ costUsd: 0, runs: [{ ...lost, failed: true }, lost, { ...lost, failed: true }, { ...lost, failed: true }] });
    });
    it('without --stage a run that states no cost changes nothing', () => {
      writeFileSync(join(dir, 'empty.json'), '');
      init('t3');
      expect(rec('t3', 'empty.json').code).toBe(1);
      expect(rec('t3', 'no-such-file.json').code).toBe(1);
      expect(existsSync(ev('t3', 'cost.json'))).toBe(false);
    });
    it('--agent lists the run under that name, with the model of --stage', () => {
      init('a1');
      config('    model: claude-agent', '  level: max\n  levels:\n    max:\n      model: claude-max\n');
      expect(record('a1', 'ai-fix', ['--agent', 'human-fix']).code).toBe(0);
      expect(record('a1', 'ai-review', ['--agent', 'ci-fix']).code).toBe(0);
      expect(file('a1').runs!.map((r) => [r.stage, r.model])).toEqual([['human-fix', 'claude-agent'], ['ci-fix', 'claude-max']]);
    });
    it('refuses --agent without --stage, or one that is no name', () => {
      init('a2');
      for (const argv of [['--agent', 'ci-fix'], ['--stage', 'ai-fix', '--agent', 'CI fix']]) {
        const r = run(['cost', 'record', '--change', 'a2', '--from', OK_RUN, ...argv]);
        expect(r.code, argv.join(' ')).not.toBe(0);
        expect(r.err).toContain('--agent');
      }
      expect(existsSync(ev('a2', 'cost.json'))).toBe(false);
    });
    it('cost show prints the spend line, and nothing without a record', () => {
      init('s1');
      const show = () => run(['cost', 'show', '--change', 's1']);
      expect(show()).toMatchObject({ code: 0, out: '' });
      expect(record('s1', 'build').code).toBe(0);
      expect(show()).toMatchObject({ code: 0, out: expect.stringMatching(/^Spend: about \$0\.01 by API key; tokens not recorded; 1 agent run\n\n\| Agent \|[\s\S]*\| \*\*Total\*\* \| 1 \|.*\n$/) });
      writeFileSync(ev('s1', 'cost.json'), '{"costUsd":"@all"}');
      expect(show()).toMatchObject({ code: 0, out: 'Spend: unknown (cost.json could not be read)\n' });
    });
    it('a run of a harness without cost reporting is listed with no cost', () => {
      writeFileSync(join(dir, 'zforge.yaml'), readFileSync(FIXTURE, 'utf8').replace('harness: claude-code', 'harness: copilot\nharnessVersion: 1.2.3'));
      writeFileSync(join(dir, 'c.jsonl'), '{"type":"assistant.message","content":"ok"}\n');
      init('r7');
      expect(record('r7', 'build', [], 'c.jsonl').code).toBe(0);
      expect(file('r7')).toEqual({ costUsd: 0, reported: false, runs: [{ stage: 'build', model: null, costUsd: null }] });
    });
    it('a list that is not a list of runs is corrupt, file untouched', () => {
      const bad = [
        '{}', '{"stage":"build"}', '"x"', 'null', '[1]', '[null]', '[{"model":null,"costUsd":1}]', '[{"stage":"","model":null,"costUsd":1}]',
        '[{"stage":"build","costUsd":1}]', '[{"stage":"build","model":1,"costUsd":1}]', '[{"stage":"build","model":null}]', '[{"stage":"build","model":null,"costUsd":-1}]',
      ].map((r) => `{"costUsd":1,"runs":${r}}`);
      init('r8');
      for (const text of bad) {
        writeFileSync(ev('r8', 'cost.json'), text);
        const r = record('r8', 'build');
        expect(r.code, text).toBe(1);
        expect(r.err, text).toContain('cost.json is corrupt');
        expect(readFileSync(ev('r8', 'cost.json'), 'utf8')).toBe(text);
      }
    }, 60_000);
    it('refuses a --stage that is no stage name', () => {
      init('r9');
      const r = record('r9', 'Build now');
      expect(r.code).not.toBe(0);
      expect(r.err).toContain('--stage');
      expect(existsSync(ev('r9', 'cost.json'))).toBe(false);
    });
  });
  it('rounds the sum to 6 decimals', () => {
    init('r');
    const mk = (n: string, c: number) => writeFileSync(join(dir, n), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'x', total_cost_usd: c }));
    mk('a.json', 0.1); mk('b.json', 0.2);
    expect(rec('r', 'a.json').code).toBe(0);
    expect(rec('r', 'b.json').code).toBe(0);
    expect(cost('r').costUsd).toBe(0.3);
  });
  it('requires --from', () => {
    init('c6');
    expect(run(['cost', 'record', '--change', 'c6']).code).toBe(2);
  });
});

describe('facts: the road of a small ticket', () => {
  const spec = '2099-01-02T00:00:00Z';
  const label = (name: string, at: string, actor = 'alice', event = 'labeled') => ({ event, label: { name }, actor: { login: actor }, created_at: at });
  // A gh that answers: label events of the pull request 7 and the ticket 5, alice writes, no reviews, no comments.
  const fakeGh = (pr: object[], issue: object[] = [], broken = false, bob = `echo '{"permission":"write","role_name":"write"}'`) => {
    writeFileSync(join(dir, 'pr.json'), JSON.stringify([pr]));
    writeFileSync(join(dir, 'issue.json'), JSON.stringify([issue]));
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
echo "$*" >> '${join(dir, 'gh.log')}'
case "$*" in
  */issues/7/events*) ${broken ? 'exit 1' : `cat '${join(dir, 'pr.json')}'`} ;;
  */issues/5/events*) cat '${join(dir, 'issue.json')}' ;;
  */issues/7/comments*) cat '${join(dir, 'comments.json')}' 2> /dev/null || echo '[[]]' ;;
  */collaborators/alice/permission*) echo '{"permission":"write","role_name":"write"}' ;;
  */collaborators/bob/permission*) ${bob} ;;
  *) echo '[[]]' ;;
esac
`, { mode: 0o755 });
    return { ...process.env, PATH: `${dir}:${process.env['PATH']}` };
  };
  const small = ':100644 100644 aaaaaaa bbbbbbb M\0src/a.ts\x001\t1\tsrc/a.ts\0';
  const read = (env: NodeJS.ProcessEnv, args: string[]) => {
    const r = exec(env, args);
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as { road?: Record<string, unknown>; verified: boolean };
  };
  const exec = (env: NodeJS.ProcessEnv, args: string[]) =>
    spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, 'facts', '--change', 'r', '--pr', '7', '--repo', 'o/r', ...args], { cwd: dir, encoding: 'utf8', env });
  const np = ['--road-planned', 'no'];
  /** Under standard 3 the approval of the spec is looked up too: these are the lookups of the road alone. */
  const roadOnly = () => {
    const meta = join(dir, 'zforge-evidence', 'r', 'meta.json');
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, 'utf8')), docStandard: 2 }));
  };
  const approved = [label('zforge:small', '2099-01-01T00:00:00Z'), label('zforge:spec-approved', spec)];
  const max = { maxLines: 25, maxFiles: 3 };
  const bobs = [label('zforge:small', '2099-01-03T00:00:00Z'), label('zforge:spec-approved', spec, 'bob')];
  const addedByBob = [label('zforge:small', '2099-01-01T00:00:00Z', 'bob'), approved[1]!];
  beforeEach(() => {
    // The AI review on: the short road needs it.
    writeFileSync(join(dir, 'zforge.yaml'), withoutAiOff(readFileSync(FIXTURE, 'utf8')));
    gitInit();
    init('r', 'medium');
    wr('r', 'spec.md', GOOD_SPEC);
  });
  const diffFile = (text: string) => {
    writeFileSync(join(dir, 'road.diff'), text);
    return ['--road-diff', 'road.diff'];
  };

  it('no road flag: no road fact', () => {
    expect(read(fakeGh(approved), []).road).toBeUndefined();
  });
  it('the label on the pull request or on the ticket', () => {
    expect(read(fakeGh(approved), ['--issue', '5', ...np]).road).toEqual({ road: 'short', by: 'alice', ...max });
    expect(read(fakeGh([approved[1]!], [approved[0]!]), ['--issue', '5', ...np]).road).toEqual({ road: 'short', by: 'alice', ...max });
  });
  it('built small stays short, built large is over until a later plan approval', () => {
    const env = fakeGh(approved);
    expect(read(env, ['--road-line', 'short', ...diffFile(small)]).road).toEqual({ road: 'short', by: 'alice', lines: 2, files: 1, ...max });
    const large = [...diffFile(':100644 100644 aaaaaaa bbbbbbb M\0src/a.ts\x0030\t0\tsrc/a.ts\0'), '--road-line', 'short', '--road-stop', '2099-01-03T00:00:00Z'];
    expect(read(env, large).road).toEqual({ road: 'over', why: 'size', by: 'alice', lines: 30, files: 1, accepted: false, ...max });
    expect(read(fakeGh([...approved, label('zforge:plan-approved', '2099-01-04T00:00:00Z')]), large).road).toMatchObject({ road: 'over', accepted: true });
  });
  it('a name in the diff that is not UTF-8 is not small', () => {
    const odd = Buffer.from(':100644 100644 aaaaaaa bbbbbbb M\0src/\xff\x001\t1\tsrc/\xff\0', 'latin1');
    writeFileSync(join(dir, 'road.diff'), odd);
    expect(read(fakeGh(approved), ['--road-line', 'short', '--road-diff', 'road.diff']).road).toMatchObject({ road: 'over', why: 'unreadable' });
  });
  it.each([
    ['no flag', null], ['a file that is not there', 'none'], ['an empty file', ''], ['a cut file', ':100644 100644 aaaaaaa bbbbbbb M\0src/a.ts\0'],
    ['a cut file that is too large', 'x'.repeat(5 * 1024 * 1024 + 1)],
  ])('built short, %s for the diff: an error, not a road', (_n, text) => {
    const args = text === null ? [] : text === 'none' ? ['--road-diff', 'none.diff'] : diffFile(text);
    const r = exec(fakeGh(approved), ['--road-line', 'short', ...args]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('diff of the change');
  });
  it('a whole diff over the size limit is too large to be small', () => {
    const args = ['--road-line', 'short', ...diffFile('x'.repeat(5 * 1024 * 1024 + 1) + '\0')];
    expect(read(fakeGh(approved), args).road).toEqual({ road: 'over', why: 'size', by: 'alice', accepted: false, ...max });
  });
  it('the setting switched off after a short build: a later plan approval still accepts the change', () => {
    writeFileSync(join(dir, 'zforge.yaml'), `${readFileSync(join(dir, 'zforge.yaml'), 'utf8')}\nsmallTickets:\n  enabled: false\n`);
    const env = fakeGh([...approved, label('zforge:plan-approved', '2099-01-04T00:00:00Z')]);
    const args = ['--road-line', 'short', ...diffFile(small), '--road-stop', '2099-01-03T00:00:00Z'];
    expect(read(env, args).road).toMatchObject({ road: 'over', why: 'disabled', accepted: true });
  });
  it('under standard 3 a failed lookup of the approver settles nothing and leaves the road', () => {
    const out = read(fakeGh([label('zforge:spec-approved', spec, 'bob')], [], false, 'exit 1'), ['--issue', '5', ...np]) as { road?: object; specQuestions?: object };
    expect(out.road).toEqual({ road: 'normal', why: 'no-label', ...max });
    expect(out.specQuestions).toEqual({ count: 0, needsAnswer: [], settled: [] });
  });
  it('a change without the label looks nobody up', () => {
    roadOnly();
    const unlabelled = [label('zforge:spec-approved', spec, 'bob')];
    expect(read(fakeGh(unlabelled, [], false, 'exit 1'), ['--issue', '5', ...np]).road).toEqual({ road: 'normal', why: 'no-label', ...max });
    expect(readFileSync(join(dir, 'gh.log'), 'utf8')).not.toContain('/permission');
  });
  it.each([
    ['a plan was drafted', [] as string[], ['--road-planned', 'yes']],
    ['the tier is high', ['--tier', 'high'], ['--road-planned', 'no']],
  ])('the road is closed (%s): a failed read for the label or an approval is no error', (_n, tier, planned) => {
    const noTicket = fakeGh([approved[1]!], [], false);
    writeFileSync(join(dir, 'issue.json'), 'not json');
    expect(read(noTicket, ['--issue', '5', ...tier, ...planned]).road).toMatchObject({ road: 'normal' });
    expect(read(fakeGh(addedByBob, [], false, 'exit 1'), [...tier, ...planned]).road).toMatchObject({ road: 'normal', asked: true });
    expect(read(fakeGh(bobs, [], false, 'exit 1'), [...tier, ...planned]).road).toMatchObject({ road: 'normal', asked: true });
    expect(read(fakeGh(approved, [], true), [...tier, ...planned]).road).toMatchObject({ road: 'normal' });
  });
  it('the diff is not read before the build', () => {
    expect(read(fakeGh(approved), [...np, '--road-diff', 'none.diff']).road).toMatchObject({ road: 'short' });
  });
  const down = 'exit 1';
  it.each([
    ['the label events', () => fakeGh(approved, [], true)],
    ['the permission of who added the label', () => fakeGh(addedByBob, [], false, down)],
    ['the permission of the spec approver', () => fakeGh(bobs, [], false, down)],
  ])('%s cannot be read: an error, not a road', (_n, env) => {
    const r = exec(env(), np);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe('');
  });
  it('the permission of a plan approver cannot be read: an error once the plan approval decides', () => {
    const env = fakeGh([...approved, label('zforge:plan-approved', '2099-01-04T00:00:00Z', 'bob')], [], false, down);
    expect(read(env, np).road).toMatchObject({ road: 'short' });
    const r = exec(env, ['--road-line', 'short', ...diffFile(small), '--road-stop', '2099-01-03T00:00:00Z']);
    expect(r.status).not.toBe(0);
  });
  it('a login with no access is a refusal, not an error', () => {
    const none = `echo '{"message":"Not Found","status":"404"}'; exit 1`;
    expect(read(fakeGh(addedByBob, [], false, none), np).road).toMatchObject({ road: 'normal', why: 'not-allowed' });
  });
  it('the setting off: no label event and no permission is read', () => {
    roadOnly();
    writeFileSync(join(dir, 'zforge.yaml'), `${readFileSync(join(dir, 'zforge.yaml'), 'utf8')}\nsmallTickets:\n  enabled: false\n`);
    expect(read(fakeGh(approved, [], true, down), ['--issue', '5']).road).toEqual({ road: 'normal', why: 'disabled', ...max });
    const log = readFileSync(join(dir, 'gh.log'), 'utf8');
    expect(log).not.toContain('/events');
    expect(log).not.toContain('/permission');
  });
  describe('the line full', () => {
    const stopped = '2099-01-03T00:00:00Z';
    const later = '2099-01-04T00:00:00Z';
    const full = () => ['--road-line', 'full', '--road-line', 'short', ...diffFile(small), '--road-full-stop', stopped];
    const comment = (login = 'github-actions[bot]', body = `<!-- zforge:road-accepted ${'c'.repeat(64)} -->\nx`) => writeFileSync(join(dir, 'comments.json'), JSON.stringify([[{ id: 1, body, user: { login }, created_at: later }]]));
    const plan = (at: string, actor = 'alice', event = 'labeled') => label('zforge:plan-approved', at, actor, event);

    it('counts with the stop, a later plan approval and the comment of zforge: also with the label taken off, the setting off and an approver who left', () => {
      roadOnly();
      writeFileSync(join(dir, 'zforge.yaml'), `${readFileSync(join(dir, 'zforge.yaml'), 'utf8')}\nsmallTickets:\n  enabled: false\n`);
      comment();
      const env = fakeGh([...approved, plan(later, 'bob'), plan('2099-01-05T00:00:00Z', 'bob', 'unlabeled')], [], false, down);
      expect(read(env, full()).road).toEqual({ road: 'full', ...max });
      expect(readFileSync(join(dir, 'gh.log'), 'utf8')).not.toContain('/permission');
    });
    it.each([
      ['no plan approval', [], 'github-actions[bot]', undefined],
      ['a plan approval from before the stop', [plan('2099-01-02T12:00:00Z')], 'github-actions[bot]', undefined],
      ['a plan label of a bot', [plan(later, 'some-app[bot]')], 'github-actions[bot]', undefined],
      ['no comment of zforge', [plan(later)], 'mallory', undefined],
      ['the comment of the project\'s App', [plan(later)], 'zforge-acme[bot]', undefined],
      ['the marker further down in the comment', [plan(later)], 'github-actions[bot]', `Title:\n<!-- zforge:road-accepted ${'c'.repeat(64)} -->`],
    ])('%s: the line is not believed', (_n, events, author, body) => {
      comment(author as string, body as string | undefined);
      expect(read(fakeGh([...approved, ...(events as object[])]), full()).road?.['road']).not.toBe('full');
    });
    it.each([
      ['no short line', ['--road-line', 'full', '--road-full-stop', stopped]],
      ['no stop record', ['--road-line', 'full', '--road-line', 'short', '--road-diff', 'road.diff']],
    ])('%s: the line is not believed', (_n, args) => {
      comment();
      diffFile(small);
      expect(read(fakeGh([...approved, plan(later)]), args).road?.['road']).not.toBe('full');
    });
    it('the label events cannot be read: an error, not a road', () => {
      comment();
      expect(exec(fakeGh(approved, [], true), full()).status).not.toBe(0);
    });
  });
  it('a plan was drafted: said by the workflow, by no flag, or by a plan.md on the branch', () => {
    const env = fakeGh(approved);
    const planned = { road: 'normal', why: 'plan-exists', by: 'alice', asked: true, ...max };
    expect(read(env, ['--road-planned', 'yes']).road).toEqual(planned);
    expect(read(env, ['--issue', '5']).road).toEqual(planned);
    wr('r', 'plan.md', '');
    expect(read(env, np).road).toEqual(planned);
    expect(run(['facts', '--change', 'r', '--road-planned', 'maybe']).code).toBe(2);
  });
  it('the override of the AI review does not count on the short road', () => {
    const code = 'a'.repeat(64);
    writeFileSync(ev('r', 'ai-review.json'), JSON.stringify({ codeSig: code, round: 1, green: false, at: '2099-01-03T00:00:00Z', depth: 'balanced', restarts: 0, e2e: { passed: 0, failed: 0 }, findings: [], bodyOnly: [], history: [] }));
    const env = fakeGh([...approved, label('zforge:ai-review-override', '2099-01-04T00:00:00Z')]);
    const over = (args: string[]) => (read(env, ['--code', code, ...args]) as unknown as { aiReview: { overridden: boolean } }).aiReview.overridden;
    expect(over([...np])).toBe(false);
    expect(over(['--road-planned', 'yes'])).toBe(true);
  });
  it('a label added again after the approval is late', () => {
    const again = [...approved, label('zforge:small', '2099-01-03T00:00:00Z', 'alice', 'unlabeled'), label('zforge:small', '2099-01-04T00:00:00Z')];
    expect(read(fakeGh(again), ['--issue', '5', ...np]).road).toEqual({ road: 'normal', why: 'late', asked: true, ...max });
  });
  it('an approval made stale by a changed ticket does not make the label late', () => {
    const late = [approved[1]!, label('zforge:small', '2099-01-04T00:00:00Z')];
    expect(read(fakeGh(late), ['--issue', '5', ...np]).road).toMatchObject({ why: 'late' });
    expect(read(fakeGh(late), ['--issue', '5', ...np, '--ticket-changed-at', '2099-01-05T00:00:00Z']).road).toMatchObject({ road: 'short' });
  });
  it('verified without a plan and a review on short only', () => {
    wr('r', 'test-output.txt', 'ok');
    writeFileSync(ev('r', 'test-result.json'), JSON.stringify({ exitCode: 0 }));
    wr('r', 'pr.md', GOOD_PR.replace('## How verified\n', '## How verified\n- AC1: test\n'));
    writeFileSync(ev('r', 'cost.json'), JSON.stringify({ costUsd: 1 }));
    expect(run(['checkpoint', 'record', '--change', 'r', '--id', 'pre-design', '--source', 'reviewer-subagent', '--summary', 's']).code).toBe(0);
    const env = fakeGh(approved);
    expect(read(env, ['--code-verified', 'yes', '--issue', '5', ...np]).verified).toBe(true);
    expect(read(env, ['--code-verified', 'yes']).verified).toBe(false);
  });
  it('a wrong --road-line is refused', () => {
    expect(run(['facts', '--change', 'r', '--road-line', 'over']).code).toBe(2);
  });
});
