// A cycle of imports leaves a constant undefined, or crashes, only for some first import: each entry point is tried first.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { buildAssistant, buildCli, buildMember, buildStatusApp } from '../scripts/bundle.mjs';

const run = promisify(execFile);
const url = (file: string): string => pathToFileURL(join(process.cwd(), file)).href;

describe('the order of imports', { timeout: 120_000 }, () => {
  it.each(['src/ci/workflow.ts', 'src/github/gate.ts', 'src/status-app/change.ts', 'src/status-app/main.ts', 'src/local/run.ts', 'src/review/findings.ts', 'src/review/records.ts', 'src/cli/pr-body.ts'])('%s imports first', async (entry) => {
    const code = `await import(${JSON.stringify(url(entry))});
const r = await import(${JSON.stringify(url('src/review/records.ts'))});
if (r.REVIEWER_OWED_IDS.some((id) => typeof id !== 'string')) throw new Error('REVIEWER_OWED_IDS holds undefined');
process.exit(0);`;
    await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { env: { ...process.env, GH_TOKEN: 'none' } });
  });

  it('every bundle declares the ids before the list of them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zforge-order-'));
    try {
      let lists = 0;
      for (const [name, build] of Object.entries({ cli: buildCli, member: buildMember, assistant: buildAssistant, status: buildStatusApp })) {
        const file = join(dir, `${name}.mjs`);
        await build(file);
        const text = readFileSync(file, 'utf8');
        const list = /REVIEWER_OWED_IDS = \[([^\]]*)\]/.exec(text);
        if (list === null) continue;
        lists++;
        for (const id of list[1]!.split(',').map((s) => s.trim())) {
          const at = text.search(new RegExp(`(?:var|const|let) ${id.replace(/\$/g, '\\$')} = `));
          expect(at >= 0 && at < list.index, `${name}: ${id}`).toBe(true);
        }
      }
      expect(lists).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
