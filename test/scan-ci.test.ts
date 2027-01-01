// zforge's own CI runs the tests of the key scan with the real program: in one Linux job and on Windows.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step { run?: string }
const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as { jobs: Record<string, { steps: Step[] }> };
const runs = (job: string): string[] => ci.jobs[job]!.steps.flatMap((s) => (s.run === undefined ? [] : [s.run]));
const INSTALL = 'program="$(node dist/zforge.mjs scan install --dir "$RUNNER_TEMP/zforge-scan")"';
/** The test files that start the real program when ZFORGE_BETTERLEAKS names it. */
const REAL = readdirSync('test', { recursive: true, encoding: 'utf8' })
  .map((f) => `test/${f.replace(/\\/g, '/')}`)
  .filter((f) => f.endsWith('.test.ts') && f !== 'test/scan-ci.test.ts' && readFileSync(f, 'utf8').includes("env['ZFORGE_BETTERLEAKS']"));

describe('.github/workflows/ci.yml: the real scan program', () => {
  it.each(['checks', 'windows'])('job %s installs it with zforge itself, tries once more, and requires it', (job) => {
    const all = runs(job);
    const install = all.findIndex((r) => r.includes(INSTALL));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(all[install]).toContain(`${INSTALL} || ${INSTALL}`);
    expect(all[install]).toContain('echo "ZFORGE_BETTERLEAKS=$program" >> "$GITHUB_ENV"');
    expect(all[install]).toContain('echo ZFORGE_BETTERLEAKS_REQUIRED=1 >> "$GITHUB_ENV"');
    expect(install).toBeLessThan(all.findIndex((r) => r.includes('npx vitest run')));
  });

  it('no other job downloads it', () => {
    const downloading = Object.keys(ci.jobs).filter((j) => runs(j).some((r) => r.includes('scan install')));
    expect(downloading.sort()).toEqual(['checks', 'windows']);
  });

  it('runs every test file with a real-program test in the Linux job', () => {
    expect(REAL).toEqual(expect.arrayContaining(['test/scan-keys.test.ts', 'test/precommit-hook.test.ts', 'test/local-run.test.ts', 'test/workflow-exec-pipeline-scan-2.test.ts']));
    const named = runs('checks').join('\n').split(/\s+/);
    for (const f of REAL) expect(named, f).toContain(f);
  });

  it('runs the scan files on Windows, for a change of the scan or of its tests', () => {
    const windows = runs('windows').join('\n');
    expect(windows).toContain('npx vitest run test/scan-keys.test.ts test/scan-tool.test.ts');
    expect(windows).toContain("npx vitest run test/precommit-hook.test.ts -t 'with the real program'");
    const pattern = /grep -qE '(\^\(src\/[^']+)'/.exec(runs('changes').join('\n'))![1]!;
    for (const f of ['src/scan/keys.ts', 'test/scan-keys.test.ts', 'test/helpers/scan.ts', 'test/precommit-hook.test.ts']) expect(f, pattern).toMatch(new RegExp(pattern));
  });

  // `-t 'with the real program'` picks tests by their names: a renamed test would be left out without a word.
  it.each(REAL)('%s has a test "with the real program" that fails without it when required', (f) => {
    const text = readFileSync(f, 'utf8');
    expect(text).toContain('with the real program');
    expect(text).toContain('ZFORGE_BETTERLEAKS_REQUIRED');
  });
});
