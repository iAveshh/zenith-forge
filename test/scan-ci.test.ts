// zforge's own CI runs the tests of the key scan with the real program, on Linux and on Windows.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step { run?: string }
const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as { jobs: Record<string, { steps: Step[] }> };
const runs = (job: string): string[] => ci.jobs[job]!.steps.flatMap((s) => (s.run === undefined ? [] : [s.run]));

describe('.github/workflows/ci.yml: the real scan program', () => {
  it.each(['test', 'pipeline', 'windows'])('job %s installs it with zforge itself, and requires it', (job) => {
    const all = runs(job);
    const install = all.findIndex((r) => r.includes('node dist/zforge.mjs scan install --dir'));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(all[install]).toContain('echo "ZFORGE_BETTERLEAKS=$program" >> "$GITHUB_ENV"');
    expect(all[install]).toContain('echo ZFORGE_BETTERLEAKS_REQUIRED=1 >> "$GITHUB_ENV"');
    expect(install).toBeLessThan(all.findIndex((r) => r.includes('npx vitest run')));
  });

  it('runs the scan files on Windows, for a change of the scan or of its tests', () => {
    const windows = runs('windows').join('\n');
    expect(windows).toContain('npx vitest run test/scan-keys.test.ts test/scan-tool.test.ts');
    expect(windows).toContain("npx vitest run test/precommit-hook.test.ts -t 'real program'");
    const pattern = /grep -qE '(\^\(src\/[^']+)'/.exec(runs('changes').join('\n'))![1]!;
    for (const f of ['src/scan/keys.ts', 'test/scan-keys.test.ts', 'test/helpers/scan.ts', 'test/precommit-hook.test.ts']) expect(f, pattern).toMatch(new RegExp(pattern));
  });

  // `-t 'real program'` picks these by their names: a renamed test would be left out without a word.
  it.each(['test/precommit-hook.test.ts', 'test/local-run.test.ts', 'test/workflow-exec-pipeline-scan-2.test.ts'])('%s has a test "with the real program" that fails without it when required', (f) => {
    const text = readFileSync(f, 'utf8');
    expect(text).toContain('with the real program');
    expect(text).toContain('ZFORGE_BETTERLEAKS_REQUIRED');
  });
});
