import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runHarnessScript } from '../src/ci/script.js';
import { loadConfig } from '../src/config/load.js';
import type { BranchPush, GithubClient, LabelEvent, Review, ReviewClient } from '../src/github/client.js';
import { handledFromLog } from '../src/github/command.js';
import { MAX_INPUT } from '../src/cli/input.js';
import { bareGit } from '../src/git/branch-update.js';
import { DIFF_TOO_LARGE } from '../src/road/road.js';
import { ciCommits, codeSig, isZforgeMessage, localStage, ownSubject, pathTime, readRoad, ticketSnap, RECORD_NAMES, RECORD_PATTERNS, verifiedAt, type Git } from '../src/local/trusted-facts.js';

const ID = 'issue-1';
const EV = `zforge-evidence/${ID}`;
let dir: string;
let clock: number;

const env = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_AUTHOR_DATE: `@${clock} +0000`,
  GIT_COMMITTER_DATE: `@${clock} +0000`,
});
const run = (args: string[]): string => execFileSync('git', args, { cwd: dir, env: env(), encoding: 'utf8', maxBuffer: 64 << 20 });
const git: Git = async (args) => run(args);

function write(path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}
/** Commits everything staged under an advancing clock; returns the commit sha. */
function commit(message: string, files: Record<string, string> = {}): string {
  for (const [p, t] of Object.entries(files)) write(p, t);
  clock += 100;
  run(['add', '-A']);
  run(['commit', '-q', '--allow-empty', '-m', message]);
  return run(['rev-parse', 'HEAD']).trim();
}
/** The default branch tip of these fixtures: the root commit (the scans exclude it and its history). */
const root = (): string => run(['rev-list', '--max-parents=0', 'HEAD']).trim().split('\n').pop()!;
const iso = (t: number): string => new Date(t * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** One shell function (name() { ... }) from the rendered workflow script. */
function fragment(script: string, name: string): string {
  const start = script.indexOf(`\n${name}() {\n`);
  expect(start, `${name}() not found in the harness script`).toBeGreaterThan(-1);
  const end = script.indexOf('\n}\n', start + 1);
  return script.slice(start + 1, end + 3);
}
/** Runs the workflow's own code_sig / verified_trailer / verified_since on the fixture repo. */
function shell(command: string, tip?: string): string {
  const script = runHarnessScript('cmd');
  const rec = /\nRECORD_NAMES='[^'\n]*'\n/.exec(script);
  expect(rec, 'RECORD_NAMES not found in the harness script').not.toBeNull();
  if (tip !== undefined) run(['update-ref', 'refs/remotes/tip', tip]);
  const body = [
    'set -euo pipefail',
    'fgit() { git "$@"; }',
    'base_full() { :; }',
    // M1: the trailer scans read only the change's own commits (--not the default branch tip): here the root commit.
    `BASE_SHA="\${BASE_SHA:-$(git rev-list --max-parents=0 HEAD | tail -1)}"`,
    `ID='${ID}'`,
    'EV="zforge-evidence/$ID"',
    rec![0].trim(),
    ...['code_sig', 'own_re', 'own_log', 'verified_trailer', 'verified_since', 'ticket_snap', 'ci_rounds', 'spec_plan_ok'].map((n) => fragment(script, n)),
    command,
  ].join('\n');
  // As the workflow's $(...): trailing newlines stripped.
  return execFileSync('bash', ['-c', body], { cwd: dir, env: { ...env(), TZ: 'UTC' }, encoding: 'utf8' }).replace(/\n+$/, '');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ltf-'));
  clock = 1_800_000_000;
  run(['init', '-q', '-b', 'main']);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('RECORD_NAMES', () => {
  it('is exactly the workflow list', () => {
    const m = /\nRECORD_NAMES='([^'\n]*)'\n/.exec(runHarnessScript('cmd'));
    expect(m).not.toBeNull();
    expect(m![1]!.split('|')).toEqual([...RECORD_NAMES.map((s) => s.replace(/\./g, '\\.')), ...RECORD_PATTERNS]);
    expect([...RECORD_NAMES]).toEqual([
      'meta.json', 'spec.md', 'plan.md', 'review.md', 'security.md', 'test-output.txt', 'test-result.json', 'cost.json', 'checkpoints.json',
      'deploy.json', 'pr.md', 'ticket.md', 'baseline.json', 'ai-review.json', 'ai-review-replies.json', 'ai-review-decisions.json', 'ai-review-posted.json', 'review-findings.json', 'review-e2e.md', 'review-e2e.json', 'review-e2e-log.jsonl',
      'review-replies-input.json', 'review-fix-empty.json', 'network.json', 'security-scan.json', 'checks.json',
    ]);
    expect([...RECORD_PATTERNS]).toEqual(['review-e2e-[0-9]+\\.png']);
  });
});

describe('codeSig', () => {
  it('codeSig equals the workflow code_sig', async () => {
    const c1 = commit('base', { 'src/a.ts': 'a\n', 'README.md': 'r\n' });
    const c2 = commit('spec', { [`${EV}/spec.md`]: 'spec\n', [`${EV}/meta.json`]: '{"tier":"low"}' });
    const c3 = commit('odd names', { 'src/sp ace.ts': 'x', 'src/ünï.ts': 'y', [`${EV}/sub/spec.md`]: 's', 'zforge-evidence/issue-2/spec.md': 'o' });
    chmodSync(join(dir, `${EV}/spec.md`), 0o755);
    const c4 = commit('exec record');
    const c5 = commit('review records', {
      [`${EV}/ai-review.json`]: '{}', [`${EV}/review-e2e-12.png`]: 'p', [`${EV}/review-e2e-x.png`]: 'p', [`${EV}/review-e2e-1.pngx`]: 'p',
    });
    for (const c of [c1, c2, c3, c4, c5]) expect(await codeSig(git, c, ID)).toBe(shell(`code_sig ${c}`));
  });

  it('codeSig ignores record files but not other evidence', async () => {
    const c1 = commit('base', { 'src/a.ts': 'a\n', [`${EV}/review.md`]: 'one' });
    const c2 = commit('review', { [`${EV}/review.md`]: 'two', [`${EV}/cost.json`]: '{}' });
    const c3 = commit('notes', { [`${EV}/notes.md`]: 'n' });
    const c4 = commit('other id', { 'zforge-evidence/issue-2/review.md': 'n' });
    const s1 = await codeSig(git, c1, ID);
    expect(s1).toMatch(/^[0-9a-f]{64}$/);
    expect(await codeSig(git, c2, ID)).toBe(s1);
    expect(await codeSig(git, c3, ID)).not.toBe(s1);
    expect(await codeSig(git, c4, ID)).not.toBe(await codeSig(git, c3, ID));
    // A dot in the change id is literal: issue-1 records are not issue_1's.
    expect(await codeSig(git, c2, 'issue.1')).toBe(shell(`ID=issue.1; code_sig ${c2}`));
  });

  it('a path name that is not UTF-8 is never verified (throws in codeSig)', async () => {
    commit('base', { 'src/a.ts': 'a' });
    writeFileSync(Buffer.concat([Buffer.from(join(dir, 'src') + '/'), Buffer.from([0x66, 0xff, 0x2e, 0x74])]), 'x');
    const c = commit('latin1 name');
    const v = commit(`verify\n\nZforge-Verified-Code: ${shell(`code_sig ${c}`)}`);
    await expect(codeSig(git, v, ID)).rejects.toThrow(/UTF-8/);
    expect(await verifiedAt(git, v, ID, root())).toEqual({ verified: false, at: null });
  });

  it('throws for a commit that does not exist', async () => {
    commit('base', { 'a': 'a' });
    await expect(codeSig(git, '0'.repeat(40), ID)).rejects.toThrow();
  });
});

describe('verifiedAt', () => {
  const both = async (tip: string): Promise<{ verified: boolean; at: string | null }> => {
    const ts = await verifiedAt(git, tip, ID, root());
    const sig = shell(`code_sig ${tip}`, tip);
    const trailer = shell(`verified_trailer ${tip}`, tip);
    const ok = trailer === sig;
    expect(ts.verified).toBe(ok);
    expect(ts.at).toBe(ok ? shell(`verified_since ${sig}`, tip) || null : null);
    return ts;
  };

  it('verified when the newest trailer equals the tip sig', async () => {
    commit('base', { 'src/a.ts': 'a' });
    const built = commit('build', { 'src/a.ts': 'b', [`${EV}/test-output.txt`]: 'ok' });
    expect(await both(built)).toEqual({ verified: false, at: null });
    const sig = await codeSig(git, built, ID);
    const v1 = commit(`evidence: verify\n\nZforge-Verified-Code: ${sig}`, { [`${EV}/review.md`]: 'r' });
    const at1 = iso(clock);
    expect(await both(v1)).toEqual({ verified: true, at: at1 });
    // Evidence-only commits keep it; a later trailer of the same sig keeps the OLDEST time of the run.
    const e1 = commit('evidence only', { [`${EV}/security.md`]: 's' });
    expect(await both(e1)).toEqual({ verified: true, at: at1 });
    const v2 = commit(`evidence: review\n\nZforge-Verified-Code: ${sig}`, { [`${EV}/cost.json`]: '{}' });
    expect(await both(v2)).toEqual({ verified: true, at: at1 });
  });

  it('a code commit after verification makes it unverified', async () => {
    commit('base', { 'src/a.ts': 'a' });
    const built = commit('build', { 'src/a.ts': 'b' });
    const sig = await codeSig(git, built, ID);
    commit(`verify\n\nZforge-Verified-Code: ${sig}`, { [`${EV}/review.md`]: 'r' });
    const code = commit('more code', { 'src/a.ts': 'c' });
    expect(await both(code)).toEqual({ verified: false, at: null });
    // A newer "none" trailer also ends it, and so does a malformed one (valued none).
    const sig2 = await codeSig(git, code, ID);
    commit(`verify\n\nZforge-Verified-Code: ${sig2}`);
    const none = commit('build\n\nZforge-Verified-Code: none');
    expect(await both(none)).toEqual({ verified: false, at: null });
    const bad = commit('x\n\nZforge-Verified-Code: nothex');
    expect(await both(bad)).toEqual({ verified: false, at: null });
  });

  it('re-verifying changed code starts a new run (later time)', async () => {
    commit('base', { 'src/a.ts': 'a' });
    const c1 = commit('build', { 'src/a.ts': 'b' });
    commit(`verify\n\nZforge-Verified-Code: ${await codeSig(git, c1, ID)}`);
    const c2 = commit('code', { 'src/a.ts': 'c' });
    const v = commit(`verify\n\nZforge-Verified-Code: ${await codeSig(git, c2, ID)}`);
    expect(await both(v)).toEqual({ verified: true, at: iso(clock) });
  });
});

describe('pathTime', () => {
  it('pathTime picks the newest commit touching spec.md or naming it in Zforge-Evidence-Changed', async () => {
    commit('base', { 'src/a.ts': 'a' });
    const tip0 = run(['rev-parse', 'HEAD']).trim();
    expect(await pathTime(git, tip0, ID, 'spec.md')).toBeNull();
    commit('spec', { [`${EV}/spec.md`]: 'one' });
    const tSpec = clock;
    commit('code', { 'src/a.ts': 'b' });
    const t1 = run(['rev-parse', 'HEAD']).trim();
    expect(await pathTime(git, t1, ID, 'spec.md')).toBe(iso(tSpec));
    commit(`zforge: evidence for ${ID} (draft-plan)\n\nZforge-Evidence-Changed: plan.md spec.md`);
    const tTrailer = clock;
    commit(`zforge: evidence for ${ID} (draft-spec)\n\nZforge-Evidence-Changed: spec.md.bak`);
    commit('code2', { 'src/a.ts': 'c' });
    const tip = run(['rev-parse', 'HEAD']).trim();
    for (const f of ['spec.md', 'plan.md'] as const) expect(await pathTime(git, tip, ID, f, root())).toBe(iso(tTrailer));
    expect(await pathTime(git, tip, ID, 'spec.md')).toBe(iso(tTrailer));
    expect(await pathTime(git, tip, ID, 'plan.md')).toBe(iso(tTrailer));
  });
});

describe('M1: commits merged in from the default branch never count for this change', () => {
  it('another change\'s persist commits arriving through an update merge stale no approval; the merge commit drops the verification', async () => {
    const b = commit('base', { 'src/a.ts': 'a' });
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    commit('spec', { [`${EV}/spec.md`]: 'spec\n' });
    const tSpec = clock;
    commit('plan', { [`${EV}/plan.md`]: 'plan\n' });
    const tPlan = clock;
    const built = commit('build', { 'src/b.ts': 'b' });
    const sig = await codeSig(git, built, ID);
    const verified = commit(`zforge: evidence for ${ID} (verify)\n\nZforge-Verified-Code: ${sig}`, { [`${EV}/review.md`]: 'r' });
    const tVerified = clock;
    // The default branch moves on: another change's persist commits, dated after this change's approvals, naming the
    // same file names in their trailers (the trailer names files, not changes), and a verified-code line of their own.
    run(['switch', '-q', 'main']);
    commit('zforge: evidence for issue-9 (draft-spec)\n\nZforge-Evidence-Changed: spec.md plan.md\nZforge-Verified-Code: none', { 'zforge-evidence/issue-9/spec.md': 's9' });
    const other = commit('merge of issue-9 into main\n\nZforge-Evidence-Changed: spec.md plan.md', { 'src/c.ts': 'c' });
    commit(`zforge: evidence for issue-9 (verify)\n\nZforge-Verified-Code: ${'d'.repeat(64)}`, { 'zforge-evidence/issue-9/plan.md': 'p9' });
    const main = run(['rev-parse', 'HEAD']).trim();
    expect(other).not.toBe('');
    // Before the update the change is verified.
    run(['switch', '-q', 'zforge/issue-1']);
    expect(await verifiedAt(git, verified, ID, main)).toEqual({ verified: true, at: iso(tVerified) });
    // zforge's update merge: two parents, Zforge-Verified-Code: none.
    clock += 100;
    run(['merge', '-q', '--no-ff', '--no-edit', '-m', `zforge: update zforge/issue-1 from main\n\nZforge-Verified-Code: none`, 'main']);
    const merged = run(['rev-parse', 'HEAD']).trim();
    // The approvals' bars stay this change's own times, though the other change's commits are newer.
    expect(await pathTime(git, merged, ID, 'spec.md', main)).toBe(iso(tSpec));
    expect(await pathTime(git, merged, ID, 'plan.md', main)).toBe(iso(tPlan));
    // Unscoped (as before M1) the other change's commits would have moved both.
    expect(await pathTime(git, merged, ID, 'spec.md')).toBe(iso(tSpec));
    // The verification goes (new code arrived), and another change's verified-code line never stands for this change.
    expect(await verifiedAt(git, merged, ID, main)).toEqual({ verified: false, at: null });
    expect(shell(`verified_trailer ${merged}`, merged).length).toBeGreaterThan(0);
    expect(shell(`BASE_SHA=${main}; verified_trailer ${merged}`, merged)).toBe('none');
    expect(shell(`BASE_SHA=${main}; verified_trailer ${main}`, merged)).toBe('none');
    expect(b).not.toBe(main);
  });
});

describe('localStage', () => {
  const cfg = () => loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
  function fakeGh(o: { events?: LabelEvent[]; reviews?: Review[]; paths?: string[]; issueLabels?: string[] } = {}): GithubClient & Pick<ReviewClient, 'permissionStrict' | 'issueComments'> & { calls: string[]; branchActivity(branch: string): Promise<BranchPush[]>; fileSha(path: string, ref: string): Promise<string> } {
    const calls: string[] = [];
    return {
      calls,
      labelEvents: async (n) => (calls.push(`labelEvents ${n}`), o.events ?? []),
      changedPaths: async (n) => (calls.push(`changedPaths ${n}`), o.paths ?? []),
      labels: async (n) => (calls.push(`labels ${n}`), []),
      issueLabels: async (n) => (calls.push(`issueLabels ${n}`), o.issueLabels ?? []),
      permission: async () => 'write',
      reviews: async () => o.reviews ?? [],
      comment: async () => {},
      revocations: async () => [],
      zforgeComments: async () => [],
      environmentHasReviewers: async () => false,
      branchActivity: async () => pushLog(),
      fileSha: async () => '',
      permissionStrict: async () => 'write',
      issueComments: async () => [],
    };
  }
  /** Each first-parent commit of HEAD was pushed alone, at its commit date. */
  const pushLog = () => run(['log', '--first-parent', '--format=%H %P %ct', 'HEAD']).trim().split('\n').map((l) => {
    const [after, ...rest] = l.split(' ');
    const at = Number(rest.pop());
    return { actor: null, after: after!, before: rest[0] ?? '0'.repeat(40), at: iso(at) };
  });
  const base = (): string => commit('base', { 'src/a.ts': 'a' });

  it('localStage: spec drafted, no PR → await-spec-approval', async () => {
    const b = base();
    const tip = commit('spec', { [`${EV}/spec.md`]: 'spec\n', [`${EV}/meta.json`]: '{"tier":"low"}' });
    const gh = fakeGh();
    const r = await localStage({ git, gh, tip, base: b, changeId: ID, pr: null, config: { ...cfg(), tiers: { ...cfg().tiers, default: 'low' } }, evidenceDir: join(dir, 'zforge-evidence') });
    expect(r.stage).toBe('await-spec-approval');
    expect(r.tier).toBe('low');
    expect(r.facts.specDrafted).toBe(true);
    expect(r.facts.specUpdatedAt).toBe(iso(clock));
    expect(r.facts.verified).toBe(false);
    expect(gh.calls).toEqual(['issueLabels 1']);
  });

  it('localStage: a human spec approval after the spec on the PR → draft-plan', async () => {
    const b = base();
    const tip = commit('spec', { [`${EV}/spec.md`]: 'spec\n', [`${EV}/meta.json`]: '{"tier":"low"}' });
    const at = new Date((clock + 50) * 1000).toISOString();
    const gh = fakeGh({ events: [{ label: 'zforge:spec-approved', actor: 'alice', action: 'labeled', createdAt: at }] });
    const c = { ...cfg(), tiers: { ...cfg().tiers, default: 'low' as const } };
    const r = await localStage({ git, gh, tip, base: b, changeId: ID, pr: 7, config: c, evidenceDir: join(dir, 'zforge-evidence') });
    expect(r.stage).toBe('draft-plan');
    // An approval in the same second as the spec commit is stale.
    const stale = fakeGh({ events: [{ label: 'zforge:spec-approved', actor: 'alice', action: 'labeled', createdAt: iso(clock) }] });
    expect((await localStage({ git, gh: stale, tip, base: b, changeId: ID, pr: 7, config: c, evidenceDir: join(dir, 'zforge-evidence') })).stage).toBe('await-spec-approval');
  });

  it('localStage: a question that needs an answer holds the change, whoever approves; under standard 2 it goes on', async () => {
    const b = base();
    const spec = '# T\n\n## Problem\nx\n\n## Goals\nx\n\n## Non-goals\nx\n\n## Design\nx\n\n## Alternatives\nx\n\n## Acceptance criteria\nx\n\n## Risks and rollback\nx\n\n## Assumptions\nNone\n\n## Open questions\n- **Needs an answer:** which system?\n';
    const tip = commit('spec', { [`${EV}/spec.md`]: spec, [`${EV}/meta.json`]: '{"tier":"low","docStandard":3}' });
    const at = new Date((clock + 50) * 1000).toISOString();
    const gh = fakeGh({ events: [{ label: 'zforge:spec-approved', actor: 'alice', action: 'labeled', createdAt: at }] });
    const c = { ...cfg(), tiers: { ...cfg().tiers, default: 'low' as const }, reviewers: ['alice'], approvals: { ...cfg().approvals, reviewersOnly: true } };
    const o = { git, gh, base: b, changeId: ID, pr: 7, config: c, evidenceDir: join(dir, 'zforge-evidence') };
    expect((await localStage({ ...o, tip })).stage).toBe('await-spec-answer');
    const old = commit('older standard', { [`${EV}/meta.json`]: '{"tier":"low","docStandard":2}' });
    expect((await localStage({ ...o, tip: old })).stage).toBe('draft-plan');
  });

  it('localStage: with approvals.reviewersOnly a writer outside reviewers approves nothing, a listed one does', async () => {
    const b = base();
    const tip = commit('spec', { [`${EV}/spec.md`]: 'spec\n', [`${EV}/meta.json`]: '{"tier":"low"}' });
    const at = new Date((clock + 50) * 1000).toISOString();
    const c = { ...cfg(), tiers: { ...cfg().tiers, default: 'low' as const }, reviewers: ['Alice'], approvals: { reviewersOnly: true } };
    const stageFor = async (actor: string) => (await localStage({
      git, gh: fakeGh({ events: [{ label: 'zforge:spec-approved', actor, action: 'labeled', createdAt: at }] }), tip, base: b, changeId: ID, pr: 7, config: c, evidenceDir: join(dir, 'zforge-evidence'),
    })).stage;
    expect(await stageFor('dev')).toBe('await-spec-approval');
    expect(await stageFor('alice')).toBe('draft-plan');
  });

  it('localStage: without a PR a file renamed out of a high-risk folder still counts', async () => {
    const b = commit('base', { 'src/payments/x.ts': 'export const x = 1;\nexport const y = 2;\n' });
    mkdirSync(join(dir, 'src/util'), { recursive: true });
    run(['mv', 'src/payments/x.ts', 'src/util/x.ts']);
    const tip = commit('move', { [`${EV}/spec.md`]: 's', [`${EV}/meta.json`]: '{"tier":"low"}' });
    const c = { ...cfg(), tiers: { ...cfg().tiers, default: 'low' as const } };
    expect((await localStage({ git, gh: fakeGh(), tip, base: b, changeId: ID, pr: null, config: c, evidenceDir: join(dir, 'zforge-evidence') })).tier).toBe('high');
  });

  it('localStage: with a PR whose files cannot all be read the tier is high', async () => {
    const b = base();
    const tip = commit('spec', { [`${EV}/spec.md`]: 's', [`${EV}/meta.json`]: '{"tier":"low"}' });
    const gh = { ...fakeGh(), changedPaths: async () => null };
    const c = { ...cfg(), tiers: { ...cfg().tiers, default: 'low' as const } };
    expect((await localStage({ git, gh, tip, base: b, changeId: ID, pr: 3, config: c, evidenceDir: join(dir, 'zforge-evidence') })).tier).toBe('high');
  });

  it('localStage: tier floor from meta.json and raised by the changed paths', async () => {
    const b = base();
    const tip = commit('pay', { 'src/payments/x.ts': 'p', [`${EV}/spec.md`]: 's', [`${EV}/meta.json`]: '{"tier":"low"}' });
    const ev = join(dir, 'zforge-evidence');
    const c = { ...cfg(), tiers: { ...cfg().tiers, default: 'low' as const } };
    // No PR: the branch's own changed paths (base...tip).
    expect((await localStage({ git, gh: fakeGh(), tip, base: b, changeId: ID, pr: null, config: c, evidenceDir: ev })).tier).toBe('high');
    // With a PR: the PR's changed paths, as the workflow's classify --pr.
    expect((await localStage({ git, gh: fakeGh({ paths: ['docs/x.md'] }), tip, base: b, changeId: ID, pr: 3, config: c, evidenceDir: ev })).tier).toBe('low');
    const tip2 = commit('meta', { [`${EV}/meta.json`]: '{"tier":"medium"}' });
    expect((await localStage({ git, gh: fakeGh({ paths: ['docs/x.md'] }), tip: tip2, base: b, changeId: ID, pr: 3, config: c, evidenceDir: ev })).tier).toBe('medium');
  });

  it('localStage: without a PR the diff paths never lower the tier below the workflow (no paths)', async () => {
    const b = base();
    const tip = commit('docs', { 'docs/x.md': 'd' });
    const c = { ...cfg(), tiers: { default: 'medium' as const, rules: [{ tier: 'low' as const, paths: ['docs/**'] }] } };
    expect((await localStage({ git, gh: fakeGh(), tip, base: b, changeId: ID, pr: null, config: c, evidenceDir: join(dir, 'zforge-evidence') })).tier).toBe('medium');
  });

  it('localStage: refuses uncommitted evidence changes or a work tree not at tip', async () => {
    const b = base();
    const tip = commit('spec', { [`${EV}/spec.md`]: 's', [`${EV}/meta.json`]: '{"tier":"low"}' });
    const o = { git, gh: fakeGh(), tip, base: b, changeId: ID, pr: null, config: cfg(), evidenceDir: join(dir, 'zforge-evidence') };
    write(`${EV}/spec.md`, 'edited');
    await expect(localStage(o)).rejects.toThrow(/uncommitted/);
    run(['checkout', '-q', '--', '.']);
    write(`${EV}/plan.md`, 'new');
    await expect(localStage(o)).rejects.toThrow(/uncommitted/);
    rmSync(join(dir, EV, 'plan.md'));
    await expect(localStage({ ...o, tip: b })).rejects.toThrow(/not at/);
    await expect(localStage(o)).resolves.toBeDefined();
  });

  it('localStage: spec.md/plan.md on tip must be regular files of at most 5 MiB (as spec_plan_ok)', async () => {
    const b = base();
    const ok = commit('spec', { [`${EV}/spec.md`]: 's', [`${EV}/meta.json`]: '{"tier":"low"}' });
    expect(shell('spec_plan_ok && echo ok || echo bad', ok)).toBe('ok');
    const o = { git, gh: fakeGh(), base: b, changeId: ID, pr: null, config: cfg(), evidenceDir: join(dir, 'zforge-evidence') };
    rmSync(join(dir, EV, 'spec.md'));
    symlinkSync('../../src/a.ts', join(dir, EV, 'spec.md'));
    const link = commit('link');
    expect(shell('spec_plan_ok && echo ok || echo bad', link)).toMatch(/bad$/);
    await expect(localStage({ ...o, tip: link })).rejects.toThrow(/spec\.md .*regular file/);
    rmSync(join(dir, EV, 'spec.md'));
    const big = commit('big', { [`${EV}/spec.md`]: 's', [`${EV}/plan.md`]: 'x'.repeat(5242881) });
    expect(shell('spec_plan_ok && echo ok || echo bad', big)).toMatch(/bad$/);
    await expect(localStage({ ...o, tip: big })).rejects.toThrow(/plan\.md .*5 MiB/);
    const edge = commit('edge', { [`${EV}/plan.md`]: 'x'.repeat(5242880) });
    expect(shell('spec_plan_ok && echo ok || echo bad', edge)).toBe('ok');
    await expect(localStage({ ...o, tip: edge })).resolves.toBeDefined();
  });

  it('localStage: fetches the PR reviews once', async () => {
    const b = base();
    const tip = commit('spec', { [`${EV}/spec.md`]: 's', [`${EV}/meta.json`]: '{"tier":"low"}' });
    const gh = fakeGh();
    let n = 0;
    gh.reviews = async () => (n++, []);
    await localStage({ git, gh, tip, base: b, changeId: ID, pr: 2, config: cfg(), evidenceDir: join(dir, 'zforge-evidence') });
    expect(n).toBe(1);
  });

  it('localStage: verified only with the trusted trailer, and high tier needs a review on current code', async () => {
    const b = base();
    const ev = join(dir, 'zforge-evidence');
    const files = {
      [`${EV}/meta.json`]: '{"tier":"high"}',
      [`${EV}/spec.md`]: 's',
      [`${EV}/plan.md`]: 'p',
      [`${EV}/test-output.txt`]: 'ok',
      [`${EV}/test-result.json`]: '{"exitCode":0}',
      [`${EV}/review.md`]: 'r',
      [`${EV}/security.md`]: 's',
      [`${EV}/cost.json`]: '{"costUsd":1}',
      [`${EV}/checkpoints.json`]: JSON.stringify(['pre-design', 'post-plan', 'pre-done'].map((id) => ({ id, source: 'reviewer-subagent', summary: 'ok', at: '2026-01-01T00:00:00Z' }))),
    };
    const built = commit('build', { ...files, 'src/a.ts': 'b' });
    const later = new Date((clock + 1000) * 1000).toISOString();
    const events: LabelEvent[] = [
      { label: 'zforge:spec-approved', actor: 'alice', action: 'labeled', createdAt: later },
      { label: 'zforge:plan-approved', actor: 'alice', action: 'labeled', createdAt: later },
    ];
    const r0 = await localStage({ git, gh: fakeGh({ events }), tip: built, base: b, changeId: ID, pr: 5, config: cfg(), evidenceDir: ev });
    expect(r0.facts.verified).toBe(false);
    expect(r0.stage).toBe('verify');
    const tip = commit(`verify\n\nZforge-Verified-Code: ${await codeSig(git, built, ID)}`);
    const r1 = await localStage({ git, gh: fakeGh({ events, reviews: [{ login: 'octocat', state: 'APPROVED', commitId: built }] }), tip, base: b, changeId: ID, pr: 5, config: cfg(), evidenceDir: ev });
    expect(r1.facts.deployUpdatedAt).toBe(iso(clock));
    expect(r1.facts.reviewApproved).toBe(true);
    expect(r1.facts.verified).toBe(true);
    expect(r1.stage).toBe('deploy');
    // A review on other code does not count.
    const r2 = await localStage({ git, gh: fakeGh({ events, reviews: [{ login: 'octocat', state: 'APPROVED', commitId: b }] }), tip, base: b, changeId: ID, pr: 5, config: cfg(), evidenceDir: ev });
    expect(r2.stage).toBe('await-review');
  });

  it('localStage: with ci.enabled a local run skips the CI fact (CI gates on it), so it never computes ci or await-ci', async () => {
    const b = base();
    const ev = join(dir, 'zforge-evidence');
    const files = {
      [`${EV}/meta.json`]: '{"tier":"low"}',
      [`${EV}/spec.md`]: 's',
      [`${EV}/plan.md`]: 'p',
      [`${EV}/test-output.txt`]: 'ok',
      [`${EV}/test-result.json`]: '{"exitCode":0}',
      [`${EV}/review.md`]: 'r',
      [`${EV}/security.md`]: 's',
      [`${EV}/cost.json`]: '{"costUsd":1}',
      [`${EV}/checkpoints.json`]: JSON.stringify(['pre-design', 'post-plan', 'pre-done'].map((id) => ({ id, source: 'reviewer-subagent', summary: 'ok', at: '2026-01-01T00:00:00Z' }))),
    };
    const built = commit('build', { ...files, 'src/a.ts': 'b' });
    const later = new Date((clock + 1000) * 1000).toISOString();
    const events: LabelEvent[] = [
      { label: 'zforge:spec-approved', actor: 'alice', action: 'labeled', createdAt: later },
      { label: 'zforge:plan-approved', actor: 'alice', action: 'labeled', createdAt: later },
    ];
    const tip = commit(`verify\n\nZforge-Verified-Code: ${await codeSig(git, built, ID)}`);
    const config = { ...cfg(), tiers: { ...cfg().tiers, default: 'low' as const }, ci: { ...cfg().ci, enabled: true } };
    const r = await localStage({ git, gh: fakeGh({ events }), tip, base: b, changeId: ID, pr: 5, config, evidenceDir: ev });
    expect(r.facts.verified).toBe(true);
    expect(r.facts.ci).toBeUndefined();
    expect(['ci', 'ci-fix', 'await-ci']).not.toContain(r.stage);
  });
  it('ciCommits: the same list as the workflow\'s ci_commits (newest first, same code only, zforge commits flagged :f)', async () => {
    commit('init', { 'code.txt': '1\n' });
    const base = run(['rev-parse', 'HEAD']).trim();
    commit('other code', { 'code.txt': '2\n' });
    const built = commit('built', { 'code.txt': '3\n' });
    const evidence = commit(`zforge: evidence for ${ID} (verify)\n\nZforge-Verified-Code: ${'a'.repeat(64)}`, { [`${EV}/spec.md`]: 'x' });
    const claim = commit(`zforge: command for ${ID}\n\nZforge-Command-Handled: fix 5`);
    const fmt = commit('format: files of the change');
    const person = commit('empty retry');
    const tip = person;
    const mine = await ciCommits(git, tip, base, ID);
    expect(mine).toEqual([{ sha: person }, { sha: fmt, zforge: true }, { sha: claim, zforge: true }, { sha: evidence, zforge: true }, { sha: built }]);
    const script = runHarnessScript('cmd', '', null, [], 'agent', false, null, [], true);
    expect(script).toContain('ci_commits() {');
    const out = shell(`TIP_CODE="$(code_sig refs/remotes/tip)"\n${fragment(script, 'ci_commits')}\nci_commits\nprintf '%s' "$CI_COMMITS"`, tip);
    expect(out).toBe(mine.map((c) => (c.zforge === true ? `${c.sha}:f` : c.sha)).join(','));
  });
  it('isZforgeMessage: a trailer or a zforge/format subject; a person\'s subject about zforge is not', () => {
    expect(isZforgeMessage('x\n\nZforge-Ci-Fix: ' + 'a'.repeat(64))).toBe(true);
    expect(isZforgeMessage('zforge: command for issue-1')).toBe(true);
    expect(isZforgeMessage('format: files')).toBe(true);
    expect(isZforgeMessage('fix the zforge: thing')).toBe(false);
    expect(isZforgeMessage('retry CI')).toBe(false);
  });
});

describe('localStage: the road of a small ticket', () => {
  const cfg = () => loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
  const config = () => ({ ...cfg(), aiReview: { ...cfg().aiReview, enabled: true } });
  const events = (specAt: number): LabelEvent[] => [
    { label: 'zforge:small', actor: 'alice', action: 'labeled', createdAt: iso(specAt - 5) },
    { label: 'zforge:spec-approved', actor: 'alice', action: 'labeled', createdAt: iso(specAt) },
  ];
  const gh = (e: LabelEvent[], fail = false) => ({
    labelEvents: async () => e,
    changedPaths: async () => [], labels: async () => [], issueLabels: async () => [],
    permission: async () => 'write',
    permissionStrict: async () => { if (fail) throw new Error('502'); return 'write'; },
    issueComments: async () => [],
    reviews: async () => [], revocations: async () => [], zforgeComments: async () => [], environmentHasReviewers: async () => false,
    branchActivity: async () => run(['log', '--first-parent', '--format=%H %P %ct', 'HEAD']).trim().split('\n').map((l) => {
      const [after, ...rest] = l.split(' ');
      const at = Number(rest.pop());
      return { actor: null, after: after!, before: rest[0] ?? '0'.repeat(40), at: iso(at) };
    }),
    fileSha: async () => '',
  }) as never;
  const spec = (): { b: string; tip: string; at: number } => {
    const b = commit('base', { 'src/a.ts': 'a' });
    const tip = commit('spec', { [`${EV}/spec.md`]: 'spec\n', [`${EV}/meta.json`]: '{"tier":"medium"}' });
    return { b, tip, at: clock + 50 };
  };
  const stage = (tip: string, base: string, client: never) => localStage({ git, gh: client, tip, base, changeId: ID, pr: 7, config: config(), evidenceDir: join(dir, 'zforge-evidence') });

  it('the label before the approval: short, so no plan is drafted', async () => {
    const { b, tip, at } = spec();
    const r = await stage(tip, b, gh(events(at)));
    expect(r.stage).toBe('build');
    expect(r.facts.road).toMatchObject({ road: 'short', by: 'alice' });
  });
  it('a short change with a review.md of a verify agent says that it was checked', async () => {
    const { b, at } = spec();
    const built = commit('zforge: evidence for issue-1 (build)\n\nZforge-Road: short', { 'src/c.ts': 'c\n' });
    expect((await stage(built, b, gh(events(at)))).facts.road).not.toHaveProperty('checked');
    const tip = commit('verify', { [`${EV}/review.md`]: 'ok\n' });
    expect((await stage(tip, b, gh(events(at)))).facts.road).toMatchObject({ road: 'short', checked: true });
  });
  it('a change that grew is over, with the diff taken from the commits and not the work tree', async () => {
    const { b, at } = spec();
    const tip = commit('zforge: evidence for issue-1 (build)\n\nZforge-Road: short', { 'src/big.ts': 'x\n'.repeat(40) });
    write('src/big.ts', 'x\n');
    const r = await stage(tip, b, gh(events(at)));
    expect(r.facts.road).toMatchObject({ road: 'over', why: 'size', lines: 40 });
    expect(r.stage).toBe('await-plan-approval');
    expect(r.road.diff).toContain('src/big.ts');
  });
  it('the git settings of the member do not change the count', async () => {
    const { b, at } = spec();
    write('.git/info/attributes', 'src/** diff=x\n');
    run(['config', 'diff.x.binary', 'false']);
    run(['config', 'diff.noprefix', 'true']);
    run(['config', 'diff.renames', 'copies']);
    const tip = commit('zforge: evidence for issue-1 (build)\n\nZforge-Road: short', { 'src/big.ts': 'x\n'.repeat(40) });
    expect((await stage(tip, b, gh(events(at)))).facts.road).toMatchObject({ road: 'over', lines: 40 });
  });
  /** A built short change of 40 lines on top of the spec. */
  const big = (): { b: string; tip: string; at: number } => {
    const s = spec();
    return { ...s, tip: commit('zforge: evidence for issue-1 (build)\n\nZforge-Road: short', { 'src/big.ts': 'x\n'.repeat(40) }) };
  };
  const over = async (s: { b: string; tip: string; at: number }, g: Git = git) =>
    (await localStage({ git: g, gh: gh(events(s.at)), tip: s.tip, base: s.b, changeId: ID, pr: 7, config: config(), evidenceDir: join(dir, 'zforge-evidence') })).facts.road;
  const SIZE = { road: 'over', why: 'size', lines: 40 };
  it('.git/info/attributes does not change the count', async () => {
    const s = big();
    write('.git/info/attributes', '* -diff\n');
    expect(await over(s)).toMatchObject(SIZE);
  });
  it.each([
    ['core.attributesFile', 'attrs'], ['diff.orderFile', 'no-such-file'], ['core.bigFileThreshold', '1'],
  ])('the setting %s, of the checkout or of the person, does not change the count', async (key, value) => {
    const s = big();
    write('.git/attrs', '* -diff\n');
    const set = key === 'core.attributesFile' ? join(dir, '.git', value) : value;
    run(['config', key, set]);
    expect(await over(s)).toMatchObject(SIZE);
    run(['config', '--unset', key]);
    const global = join(dir, '.git', 'person');
    run(['config', '--file', global, key, set]);
    const theirs: Git = async (args) => execFileSync('git', args, { cwd: dir, env: { ...env(), GIT_CONFIG_GLOBAL: global }, encoding: 'utf8', maxBuffer: 64 << 20 });
    expect(await over(s, theirs)).toMatchObject(SIZE);
  });
  it('a replace ref does not change the count', async () => {
    const s = big();
    run(['replace', run(['rev-parse', `${s.tip}:src/big.ts`]).trim(), run(['rev-parse', `${s.b}:src/a.ts`]).trim()]);
    expect(await over(s)).toMatchObject(SIZE);
  });
  it('a clone that fetches files only when they are needed can still be measured', async () => {
    const s = big();
    run(['config', 'uploadpack.allowFilter', 'true']);
    const clone = mkdtempSync(join(tmpdir(), 'partial-'));
    try {
      execFileSync('git', ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${dir}`, clone], { env: env() });
      const there: Git = async (args) => execFileSync('git', args, { cwd: clone, env: { ...env(), GIT_ALLOW_PROTOCOL: 'file' }, encoding: 'utf8', maxBuffer: 64 << 20 });
      expect((await readRoad(there, { tip: s.tip, base: s.b, changeId: ID })).diff).toContain('40\t0\tsrc/big.ts');
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });
  it('the merge line, whose git has GIT_DIR set, measures the same', async () => {
    const s = big();
    const line = bareGit(join(dir, '.git'));
    const there: Git = async (args) => {
      const r = await line(args);
      if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed`);
      return r.stdout;
    };
    expect((await readRoad(there, { tip: s.tip, base: s.b, changeId: ID })).diff).toContain('40\t0\tsrc/big.ts');
  });
  it('a diff too large to read is said to be that, not cut', async () => {
    const s = big();
    const huge: Git = async (args) => (args.includes('--numstat') && args.includes('-z') ? `${'x'.repeat(MAX_INPUT)}\0` : run(args));
    expect((await readRoad(huge, { tip: s.tip, base: s.b, changeId: ID })).diff).toBe(DIFF_TOO_LARGE);
  });
  it('a shallow clone says how to fetch what is missing', async () => {
    const s = big();
    const clone = mkdtempSync(join(tmpdir(), 'shallow-'));
    try {
      run(['branch', 'base', s.b]);
      run(['branch', 'change', s.tip]);
      execFileSync('git', ['clone', '-q', '--depth=1', '--no-single-branch', `file://${dir}`, clone], { env: env() });
      const there: Git = async (args) => execFileSync('git', args, { cwd: clone, env: env(), encoding: 'utf8', stdio: 'pipe' });
      await expect(readRoad(there, { tip: s.tip, base: s.b, changeId: ID })).rejects.toThrow('This clone is shallow, so zforge cannot measure the change. Run git fetch --unshallow, then run again.');
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });
  it.each([
    ['the setting is off', (c: ReturnType<typeof config>) => ({ ...c, smallTickets: { ...c.smallTickets, enabled: false } }), () => {}],
    ['the AI review is off', (c: ReturnType<typeof config>) => ({ ...c, aiReview: { ...c.aiReview, enabled: false } }), () => {}],
    ['a plan is written', (c: ReturnType<typeof config>) => c, () => void commit('plan', { [`${EV}/plan.md`]: 'p\n' })],
  ])('the labels of the ticket are not read when %s', async (_n, change, more) => {
    const { b, at } = spec();
    more();
    const read: number[] = [];
    const g = gh(events(at)) as unknown as { labelEvents: (n: number) => Promise<LabelEvent[]> };
    const labelEvents = g.labelEvents;
    g.labelEvents = async (n) => (read.push(n), labelEvents(n));
    await localStage({ git, gh: g as never, tip: run(['rev-parse', 'HEAD']).trim(), base: b, changeId: ID, pr: 7, config: change(config()), evidenceDir: join(dir, 'zforge-evidence') });
    expect(read).toContain(7);
    expect(read).not.toContain(1);
  });
  it('a read that fails is an error, never a road', async () => {
    const { b, tip, at } = spec();
    await expect(stage(tip, b, gh(events(at), true))).rejects.toThrow('502');
  });
  it('a Git without --attr-source: says to update Git, only for a change on the short road', async () => {
    const { b, tip, at } = spec();
    const old: Git = async (args) => {
      const flag = args.find((a) => a.startsWith('--attr-source'));
      if (flag !== undefined) throw new Error(`git ${args[0]} failed: unknown option: ${flag}`);
      return run(args);
    };
    const go = (t: string) => localStage({ git: old, gh: gh(events(at)), tip: t, base: b, changeId: ID, pr: 7, config: config(), evidenceDir: join(dir, 'zforge-evidence') });
    expect((await go(tip)).stage).toBe('build');
    const built = commit('zforge: evidence for issue-1 (build)\n\nZforge-Road: short', { 'src/b.ts': 'b\n' });
    await expect(go(built)).rejects.toThrow('This change is on the short road, and zforge needs Git 2.41 or later to measure it. Update Git and run again.');
  });
});

describe('deploy_tree_ok: only evidence files may change after verification', () => {
  it('a code file renamed into the evidence folder is refused (rename detection would list the new name only)', () => {
    const verified = commit('verified', { 'src/a.ts': 'export const a = 1;\nexport const b = 2;\n', [`${EV}/meta.json`]: '{}' });
    run(['mv', 'src/a.ts', `${EV}/a.ts`]);
    const tip = commit('move');
    const script = runHarnessScript('cmd');
    const body = [
      'set -euo pipefail',
      'fgit() { git "$@"; }',
      `fetch_tip() { RTIP=${tip}; }`,
      // Reached only when the rename got past the check.
      'protected_as_default() { echo past-the-outside-check; return 1; }',
      'comment() { :; }',
      `ID='${ID}'; ZFORGE_VERIFIED_TIP=${verified}; ZFORGE_VERIFIED_CODE=${'a'.repeat(64)}; MERGE_DEFAULT=x`,
      fragment(script, 'deploy_tree_ok'),
      'deploy_tree_ok || true',
    ].join('\n');
    const out = execFileSync('bash', ['-c', body], { cwd: dir, env: env(), encoding: 'utf8' });
    expect(out).toContain('outside the evidence folder');
  });
});

describe('another open change merged into this branch (its commits are not on the default branch)', () => {
  const sigA = 'a'.repeat(64);
  const sigB = 'b'.repeat(64);
  /** This change (issue-1) with its own records, then a person merges the open change issue-10, whose records are newer. */
  function mergedOtherChange(): { base: string; tip: string; tOwn: number } {
    const base = commit('base', { 'src/a.ts': 'a' });
    run(['switch', '-q', '-c', 'zforge/issue-1']);
    commit(`zforge: evidence for ${ID} (ticket)\n\nZforge-Evidence-Changed: spec.md ticket.md\nZforge-Ticket-Sig: ${sigA}`);
    const tOwn = clock;
    commit(`zforge: command for ${ID}\n\nZforge-Command-Handled: revise-spec 11`);
    commit(`zforge: ci fix for ${ID}\n\nZforge-Ci-Fix: ${sigA}`);
    run(['switch', '-q', '-c', 'zforge/issue-10', base]);
    commit('zforge: evidence for issue-10 (ticket)\n\nZforge-Evidence-Changed: spec.md ticket.md\nZforge-Ticket-Sig: ' + sigB);
    commit('zforge: command for issue-10\n\nZforge-Command-Handled: revise-spec 22');
    const claim = commit('zforge: ci fix for issue-10\n\nZforge-Ci-Fix: ' + sigB, { 'src/b.ts': 'b' });
    // Its round stopped at a usage limit: that line must not give back a round of this change.
    commit(`zforge: usage limit for issue-10\n\nZforge-Usage-Limit: ci-fix ${claim}`);
    commit('zforge: stamp for issue-10\n\nZforge-Evidence-Changed: spec.md ticket.md');
    run(['switch', '-q', 'zforge/issue-1']);
    clock += 100;
    run(['merge', '-q', '--no-ff', '-m', 'Merge zforge/issue-10', 'zforge/issue-10']);
    const tip = run(['rev-parse', 'HEAD']).trim();
    run(['update-ref', 'refs/remotes/tip', tip]);
    return { base, tip, tOwn };
  }
  const inShell = (command: string, tip: string, base: string): string => shell(`BASE_SHA=${base}; TIP_CODE=; LOCAL_MODE=; ${command}`, tip);

  it('the ticket record is this change\'s own', async () => {
    const { base, tip } = mergedOtherChange();
    expect(await ticketSnap(git, tip, base, ID)).toBe(sigA);
    expect(inShell('ticket_snap', tip, base)).toBe(sigA);
  });

  it('the times of spec.md and ticket.md are not moved by the other change\'s trailers', async () => {
    const { base, tip, tOwn } = mergedOtherChange();
    for (const f of ['spec.md', 'ticket.md'] as const) {
      expect(await pathTime(git, tip, ID, f, base)).toBe(iso(tOwn));
    }
  });

  it('the CI fix rounds are this change\'s own claims', () => {
    const { base, tip } = mergedOtherChange();
    expect(inShell('ci_rounds; echo "$CI_ROUNDS"', tip, base)).toBe('1');
  });

  it('the handled commands are read from this change\'s own commits, in CI and locally', async () => {
    const { base, tip } = mergedOtherChange();
    for (const log of [inShell('own_log "$BASE_SHA..refs/remotes/tip"', tip, base), await git(['log', '-E', `--grep=${ownSubject(ID)}`, '--format=%B', tip, '--not', base])]) {
      expect(handledFromLog(log)).toEqual([{ kind: 'revise-spec', id: 11 }]);
    }
  });

  it('every subject zforge gives a change\'s commit counts, also one a later version adds', async () => {
    const sources = ['src/ci/script.ts', 'src/local/run.ts', 'src/local/run-steps.ts'].map((f) => readFileSync(join(import.meta.dirname, '..', f), 'utf8')).join('\n');
    const written = [...sources.matchAll(/["'`]zforge: ([a-z][a-z ]* for) (?=%s|\$)/g)].map((m) => m[1]!);
    expect(written).toEqual(expect.arrayContaining(['command for', 'evidence for', 'stamp for', 'usage limit for', 'ci fix for']));
    const kinds = [...new Set([...written, 'unanswered fix for', 'stopped fix for'])];
    commit('base', { 'src/a.ts': 'a' });
    const base = run(['rev-parse', 'HEAD']).trim();
    const subjects = [...kinds.map((k) => `zforge: ${k} ${ID}`), `zforge: update zforge/${ID} from main`];
    for (const [n, subject] of subjects.entries()) {
      commit(`${subject}\n\nMark: ${n}`);
      commit(`${subject.replace(ID, `${ID}0`)}\n\nMark: other`);
    }
    const tip = run(['rev-parse', 'HEAD']).trim();
    run(['update-ref', 'refs/remotes/tip', tip]);
    const marks = subjects.map((_, n) => `Mark: ${n}`).reverse();
    for (const log of [inShell('own_log "$BASE_SHA..refs/remotes/tip"', tip, base), await git(['log', '-E', `--grep=${ownSubject(ID)}`, '--format=%B', tip, '--not', base])]) {
      expect(log.split('\n').filter((l) => l.startsWith('Mark: '))).toEqual(marks);
    }
  });
});
