import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkAcceptance, type CheckResult } from '../src/acceptance/check.js';
import { loadConfig } from '../src/config/load.js';
import { GOOD_PR, GOOD_SPEC } from './helpers/docs.js';
import { freshFixture } from './helpers/fresh-fixture.js';

const SCRIPT = fileURLToPath(new URL('../scripts/acceptance-check.ts', import.meta.url));
let tmp: string;
let cfgPath: string;
const cfg = () => loadConfig(cfgPath);

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'zforge-accept-'));
  cfgPath = freshFixture(tmp);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type Tier = 'low' | 'medium' | 'high';
const GATES: Record<Tier, string[]> = { low: ['spec'], medium: ['spec', 'plan', 'deploy'], high: ['spec', 'plan', 'deploy'] };
let n = 0;

/** Hand-built complete evidence folder. */
function complete(tier: Tier): string {
  const dir = join(tmp, `ev-${n++}`);
  mkdirSync(dir, { recursive: true });
  const w = (f: string, c: string) => writeFileSync(join(dir, f), c);
  w('meta.json', JSON.stringify({ zforgeVersion: '1', harness: 'claude-code', tier, gates: GATES[tier] }));
  for (const f of ['spec.md', 'plan.md', 'test-output.txt', 'review.md']) w(f, 'content');
  w('cost.json', '{"costUsd":0.5}');
  w('test-result.json', '{"command":"npm test","exitCode":0,"durationMs":1,"at":"2026-12-09T00:00:00Z"}');
  const ids = tier === 'low' ? ['pre-design', 'pre-done'] : ['pre-design', 'post-plan', 'pre-done', 'pre-deploy'];
  w('checkpoints.json', JSON.stringify(ids.map((id) => ({ id, source: 'advisor', summary: 's', at: 'x' }))));
  if (tier !== 'low') {
    w('security.md', 'scan performed\n- none');
    w('deploy.json', JSON.stringify({ success: true }));
  }
  return dir;
}
const failing = (r: CheckResult[]) => r.filter((x) => !x.ok);
const run = (dir: string) => checkAcceptance({ folder: dir, config: cfg() });

describe('checkAcceptance: cost for a harness without cost reporting', () => {
  const copilot = (cost: string): string => {
    const d = complete('medium');
    const m = JSON.parse(readFileSync(join(d, 'meta.json'), 'utf8'));
    writeFileSync(join(d, 'meta.json'), JSON.stringify({ ...m, harness: 'copilot' }));
    writeFileSync(join(d, 'cost.json'), cost);
    return d;
  };
  it('passes with reported:false and says where to find the cost', () => {
    const r = run(copilot('{"costUsd":0,"reported":false}'));
    expect(failing(r)).toEqual([]);
    expect(r.find((x) => x.name === 'cost.json > 0')!.detail).toBe('cost not reported by copilot; record usage from the provider billing UI');
  });
  it('still fails when cost.json is missing, malformed or lacks reported:false', () => {
    for (const c of ['{"costUsd":0}', '{"costUsd":"0","reported":false}', '{"costUsd":-1,"reported":false}', 'nope', '{"reported":false}']) {
      expect(failing(run(copilot(c))).some((x) => x.name === 'cost.json > 0'), c).toBe(true);
    }
  });
  it('claude-code still needs cost > 0, and reported:false does not rescue it', () => {
    const d = complete('medium');
    writeFileSync(join(d, 'cost.json'), '{"costUsd":0,"reported":false}');
    expect(failing(run(d)).some((x) => x.name === 'cost.json > 0')).toBe(true);
  });
  it('an unknown or missing harness in meta.json is treated as cost-reporting', () => {
    const d = complete('medium');
    const m = JSON.parse(readFileSync(join(d, 'meta.json'), 'utf8'));
    delete m.harness;
    writeFileSync(join(d, 'meta.json'), JSON.stringify(m));
    writeFileSync(join(d, 'cost.json'), '{"costUsd":0,"reported":false}');
    expect(failing(run(d)).some((x) => x.name === 'cost.json > 0')).toBe(true);
  });
  it('with no CI agent (harness null) the harness of the local run in meta.json counts; null alone is cost-reporting', () => {
    const d = complete('medium');
    const m = JSON.parse(readFileSync(join(d, 'meta.json'), 'utf8'));
    writeFileSync(join(d, 'cost.json'), '{"costUsd":0,"reported":false}');
    writeFileSync(join(d, 'meta.json'), JSON.stringify({ ...m, harness: null, auth: null }));
    expect(failing(run(d)).some((x) => x.name === 'cost.json > 0')).toBe(true);
    writeFileSync(join(d, 'meta.json'), JSON.stringify({ ...m, harness: null, auth: null, localRun: { harness: 'copilot', version: '1.2.3', model: null } }));
    expect(failing(run(d))).toEqual([]);
    writeFileSync(join(d, 'meta.json'), JSON.stringify({ ...m, harness: null, auth: null, localRun: { harness: 'claude-code', version: '2.1.0', model: null } }));
    expect(failing(run(d)).some((x) => x.name === 'cost.json > 0')).toBe(true);
  });
});

describe('checkAcceptance', () => {
  it('passes a complete medium and low folder', () => {
    expect(failing(run(complete('medium')))).toEqual([]);
    expect(failing(run(complete('low')))).toEqual([]);
  });
  it('reports one line per required file, checkpoint and the extra checks', () => {
    const names = run(complete('medium')).map((r) => r.name);
    for (const f of ['review.md', 'security.md', 'deploy.json', 'cost.json']) expect(names.some((x) => x.includes(f))).toBe(true);
    for (const c of ['pre-design', 'post-plan', 'pre-done', 'pre-deploy']) expect(names).toContain(`checkpoint ${c}`);
  });
  it.each(['review.md', 'spec.md', 'security.md', 'test-output.txt'])('fails when %s is missing', (f) => {
    const d = complete('medium');
    rmSync(join(d, f));
    const bad = failing(run(d));
    expect(bad.some((x) => x.name.includes(f))).toBe(true);
    expect(bad.some((x) => x.name === 'verifyEvidence')).toBe(true);
  });
  it('reports the trusted test result: missing or a non-zero exitCode fails (A2)', () => {
    const d = complete('medium');
    expect(run(d).find((x) => x.name === 'test-result.json exitCode 0')?.ok).toBe(true);
    writeFileSync(join(d, 'test-result.json'), JSON.stringify({ command: 'npm test', exitCode: 1 }));
    const bad = failing(run(d));
    expect(bad.some((x) => x.name === 'test-result.json exitCode 0')).toBe(true);
    expect(bad.some((x) => x.name === 'verifyEvidence' && x.detail.includes('test-result.json (failed)'))).toBe(true);
    rmSync(join(d, 'test-result.json'));
    expect(failing(run(d)).some((x) => x.name === 'evidence test-result.json')).toBe(true);
  });
  it('fails on empty evidence file', () => {
    const d = complete('medium');
    writeFileSync(join(d, 'review.md'), '');
    expect(failing(run(d)).length).toBeGreaterThan(0);
  });
  it('fails when deploy did not succeed', () => {
    const d = complete('medium');
    writeFileSync(join(d, 'deploy.json'), '{"success":false}');
    expect(failing(run(d)).some((x) => x.name === 'deploy.json success')).toBe(true);
  });
  it.each(['{"costUsd":0}', '{"costUsd":null}', '{"costUsd":"5"}', 'nope'])('fails cost %s', (c) => {
    const d = complete('medium');
    writeFileSync(join(d, 'cost.json'), c);
    expect(failing(run(d)).some((x) => x.name === 'cost.json > 0')).toBe(true);
  });
  it('fails success "true" (truthy but not true)', () => {
    const d = complete('medium');
    writeFileSync(join(d, 'deploy.json'), '{"success":"true"}');
    expect(failing(run(d)).some((x) => x.name === 'deploy.json success')).toBe(true);
  });
  it('rejects a checkpoint record with a bogus source', () => {
    const d = complete('medium');
    const recs = JSON.parse(readFileSync(join(d, 'checkpoints.json'), 'utf8'));
    recs.forEach((r: { id: string; source: string }) => { if (r.id === 'pre-done') r.source = 'trust-me'; });
    writeFileSync(join(d, 'checkpoints.json'), JSON.stringify(recs));
    const bad = failing(run(d));
    expect(bad.map((x) => x.name)).toContain('checkpoint pre-done');
    expect(bad.map((x) => x.name)).toContain('verifyEvidence');
  });
  it('fails a missing checkpoint, and an advisor error without fallback; shows source', () => {
    const d = complete('medium');
    const recs = JSON.parse(readFileSync(join(d, 'checkpoints.json'), 'utf8')).filter((r: { id: string }) => r.id !== 'pre-deploy');
    writeFileSync(join(d, 'checkpoints.json'), JSON.stringify(recs));
    expect(failing(run(d)).map((x) => x.name)).toContain('checkpoint pre-deploy');
    recs.push({ id: 'pre-deploy', source: 'advisor', advisorError: 'boom', summary: '', at: 'x' });
    writeFileSync(join(d, 'checkpoints.json'), JSON.stringify(recs));
    const f = failing(run(d)).find((x) => x.name === 'checkpoint pre-deploy');
    expect(f?.detail).toContain('boom');
    recs.push({ id: 'pre-deploy', source: 'reviewer-subagent', summary: 'ok', at: 'x' });
    writeFileSync(join(d, 'checkpoints.json'), JSON.stringify(recs));
    const ok = run(d).find((x) => x.name === 'checkpoint pre-deploy');
    expect(ok?.ok).toBe(true);
    expect(ok?.detail).toContain('reviewer-subagent');
    expect(ok?.detail).toContain('boom');
  });
  it('fails on missing folder and unreadable meta', () => {
    expect(failing(run(join(tmp, 'nope'))).length).toBeGreaterThan(0);
    const d = complete('medium');
    writeFileSync(join(d, 'meta.json'), '{');
    const bad = failing(run(d));
    expect(bad.some((x) => x.name === 'meta.json tier/gates')).toBe(true);
  });
  it('tampered tier (medium -> low) fails on gate inconsistency but still requires deploy evidence', () => {
    const d = complete('medium');
    const m = JSON.parse(readFileSync(join(d, 'meta.json'), 'utf8'));
    m.tier = 'low';
    writeFileSync(join(d, 'meta.json'), JSON.stringify(m));
    rmSync(join(d, 'deploy.json'));
    const bad = failing(run(d));
    expect(bad.some((x) => x.name === 'meta.json tier/gates')).toBe(true);
    expect(bad.some((x) => x.name.includes('deploy.json'))).toBe(true);
  });
});

// ---------- end-to-end through the real bundle ----------
let bundle: string;
function cli(cwd: string, args: string[], input = '') {
  // ZFORGE_DEPLOY_ALLOWED: this test plays the deploy job's trusted step.
  const r = spawnSync(process.execPath, [bundle, ...args], { cwd, encoding: 'utf8', input, env: { ...process.env, ZFORGE_DEPLOY_ALLOWED: '1' } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function accept(cwd: string, change: string) {
  const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), SCRIPT, '--change', change], { cwd, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('checkAcceptance: the road of a small ticket', () => {
  const road = (dir: string, r: 'short' | 'full') => failing(checkAcceptance({ folder: dir, config: cfg(), road: r })).map((x) => x.name);
  const records = (dir: string, ids: [string, string][]) => writeFileSync(join(dir, 'checkpoints.json'), JSON.stringify(ids.map(([id, source]) => ({ id, source, summary: 's', at: 'x' }))));
  const short = (): string => {
    const d = complete('medium');
    for (const f of ['plan.md', 'review.md', 'security.md']) rmSync(join(d, f));
    records(d, [['pre-design', 'advisor'], ['pre-deploy', 'zforge']]);
    writeFileSync(join(d, 'ai-review.json'), '{"green":true}');
    return d;
  };

  it('a small ticket needs no plan and no own check, only when the road says so', () => {
    const d = short();
    expect(road(d, 'short')).toEqual([]);
    expect(failing(run(d)).map((x) => x.name)).toContain('evidence plan.md');
  });
  it('on the short road the AI review must be there', () => {
    const d = short();
    rmSync(join(d, 'ai-review.json'));
    expect(road(d, 'short')).toEqual(['evidence ai-review.json']);
  });
  it('on the short road the AI review is the only review: it must be read and green', () => {
    const d = short();
    for (const text of ['{}', '{"green":false}', 'no json', '{"green":"true"}']) {
      writeFileSync(join(d, 'ai-review.json'), text);
      expect(road(d, 'short'), text).toEqual(['AI review green']);
    }
  });
  it('on the short road the record before the deploy is zforge\'s own', () => {
    const d = short();
    records(d, [['pre-design', 'advisor'], ['pre-deploy', 'advisor']]);
    expect(road(d, 'short')).toContain('checkpoint pre-deploy');
  });
  it('accepted as built: the full check without the plan', () => {
    const d = complete('medium');
    rmSync(join(d, 'plan.md'));
    records(d, [['pre-design', 'advisor'], ['pre-done', 'advisor'], ['pre-deploy', 'advisor']]);
    expect(road(d, 'full')).toEqual([]);
    rmSync(join(d, 'review.md'));
    expect(road(d, 'full')).toContain('evidence review.md');
  });
});

describe('acceptance-check end to end (real CLI)', () => {
  let proj: string;
  beforeAll(() => {
    bundle = join(tmp, 'zforge.mjs');
    const r = spawnSync(process.execPath, ['scripts/bundle.mjs', bundle], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`bundle failed: ${r.stderr}`);
  }, 120_000);

  function build(id: string, tier: 'low' | 'medium'): string {
    proj = mkdtempSync(join(tmp, 'proj-'));
    freshFixture(proj);
    // deploy command: touch a marker file
    const y = readFileSync(join(proj, 'zforge.yaml'), 'utf8').replace('./scripts/deploy.sh', 'touch deployed.marker');
    writeFileSync(join(proj, 'zforge.yaml'), y);
    copyFileSync(resolve('test/fixtures/claude-run.json'), join(proj, 'run.json'));
    const ok = (a: string[], input = '') => { const r = cli(proj, a, input); expect(r.code, r.err + r.out).toBe(0); };
    ok(['evidence', 'init', '--change', id, '--tier', tier]);
    const wr = (name: string, c: string) => ok(['evidence', 'write', '--change', id, '--name', name], c);
    wr('spec.md', GOOD_SPEC); wr('pr.md', GOOD_PR); wr('test-output.txt', 'all pass'); wr('review.md', 'reviewed');
    // test-result.json is reserved (written only by the trusted run-tests): written directly here.
    writeFileSync(join(proj, 'zforge-evidence', id, 'test-result.json'), '{"command":"npm test","exitCode":0,"durationMs":1,"at":"2026-12-09T00:00:00Z"}');
    ok(['checkpoint', 'record', '--change', id, '--id', 'pre-design', '--source', 'advisor', '--summary', 'fine']);
    if (tier === 'medium') {
      wr('plan.md', '# plan'); wr('security.md', 'scan performed\n- no findings');
      ok(['checkpoint', 'record', '--change', id, '--id', 'post-plan', '--source', 'advisor', '--summary', 'plan ok']);
    } else wr('plan.md', '# plan');
    ok(['checkpoint', 'record', '--change', id, '--id', 'pre-done', '--source', 'advisor', '--advisor-error', 'advisor unavailable']);
    ok(['checkpoint', 'record', '--change', id, '--id', 'pre-done', '--source', 'reviewer-subagent', '--summary', 'fallback review']);
    ok(['cost', 'record', '--change', id, '--from', 'run.json']);
    if (tier === 'medium') {
      ok(['checkpoint', 'record', '--change', id, '--id', 'pre-deploy', '--source', 'advisor', '--summary', 'go']);
      ok(['deploy', '--change', id]);
    }
    return proj;
  }

  it('complete medium change passes, then each mutation fails', () => {
    const p = build('m1', 'medium');
    const ev = (f: string) => join(p, 'zforge-evidence', 'm1', f);
    expect(existsSync(join(p, 'deployed.marker'))).toBe(true);
    const good = accept(p, 'm1');
    expect(good.out, good.err).toContain('ACCEPTANCE: PASS');
    expect(good.code).toBe(0);
    expect(good.out).toContain('reviewer-subagent');
    expect(good.out).toContain('advisor unavailable');

    const mutate = (label: string, fn: () => void, restore: () => void) => {
      fn();
      const r = accept(p, 'm1');
      expect(r.code, label).toBe(1);
      expect(r.out, label).toMatch(/ACCEPTANCE: FAIL \(\d+ failing\)/);
      restore();
      expect(accept(p, 'm1').code, `restored ${label}`).toBe(0);
    };
    const keep = (f: string) => readFileSync(ev(f), 'utf8');
    for (const f of ['review.md', 'pr.md']) {
      const c = keep(f);
      mutate(`delete ${f}`, () => rmSync(ev(f)), () => writeFileSync(ev(f), c));
    }
    let c = keep('deploy.json');
    mutate('deploy failed', () => writeFileSync(ev('deploy.json'), JSON.stringify({ ...JSON.parse(c), success: false })), () => writeFileSync(ev('deploy.json'), c));
    c = keep('cost.json');
    mutate('cost 0', () => writeFileSync(ev('cost.json'), '{"costUsd":0}'), () => writeFileSync(ev('cost.json'), c));
    c = keep('checkpoints.json');
    mutate('no pre-deploy', () => writeFileSync(ev('checkpoints.json'), JSON.stringify(JSON.parse(c).filter((r: { id: string }) => r.id !== 'pre-deploy'))), () => writeFileSync(ev('checkpoints.json'), c));
    c = keep('meta.json');
    mutate('tier tampered to low', () => writeFileSync(ev('meta.json'), JSON.stringify({ ...JSON.parse(c), tier: 'low' })), () => writeFileSync(ev('meta.json'), c));
  }, 60_000);

  it('complete low change (spec gate only) passes without deploy.json / security.md', () => {
    const p = build('l1', 'low');
    const r = accept(p, 'l1');
    expect(r.out, r.err).toContain('ACCEPTANCE: PASS');
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('security.md');
  }, 60_000);

  it('usage errors exit 2', () => {
    expect(accept(tmp, '').code).toBe(2);
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), SCRIPT], { cwd: tmp, encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
});
