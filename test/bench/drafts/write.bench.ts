// The write job of the draft test: `npm run bench:drafts:write`. One ticket, one version of core/skills/ (put in place
// before this starts; its name is never given to this job), the real zforge up to the plan.
// Inputs come from the environment:
//   DRAFTS_TICKET  the ticket's file
//   DRAFTS_SEED    the seed folder, with its zforge.yaml in the fixed form (fixedForm)
//   DRAFTS_ID      the ticket's id
//   DRAFTS_RUNS    drafts to write
//   BENCH_CEILING_USD  spend ceiling of this job
//   DRAFTS_SHARE_USD  what each agent run may spend, at most 1; the same on both sides
//   BENCH_OUT      folder for the results of this side
//   BENCH_MODEL    the writing model
// The credential, the proxy and the real binary (BENCH_REAL_CLAUDE, or BENCH_STUB=1) are those of run.bench.ts.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLAUDE, root, usePipelineBundle } from '../../helpers/workflow-exec-pipeline.js';
import { realBinFor, wrapperLauncher } from '../budget.js';
import { safeName } from '../grade.js';
import { runTrial } from '../trial.js';
import { runDrafts } from './passes.js';
import { fixedForm, labelledSmall, saveDraft, type DraftRun } from './save.js';

usePipelineBundle();

const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`drafts: ${name} is not set`);
  return v;
};

const fromEnv = (names: string[]): Record<string, string> => Object.fromEntries(names.flatMap((n) => (process.env[n] ? [[n, process.env[n]]] : [])));

describe('draft test, write job', () => {
  it('writes the drafts of one ticket', () => {
    const id = safeName('ticket id', need('DRAFTS_ID'));
    const ticket = readFileSync(resolve(need('DRAFTS_TICKET')), 'utf8');
    const seedDir = resolve(need('DRAFTS_SEED'));
    const runs = Number(need('DRAFTS_RUNS'));
    const ceiling = Number(need('BENCH_CEILING_USD'));
    const share = Number(need('DRAFTS_SHARE_USD'));
    const out = resolve(need('BENCH_OUT'));
    const model = need('BENCH_MODEL');
    expect(Number.isInteger(runs) && runs > 0).toBe(true);
    expect(ceiling > 0).toBe(true);
    const yaml = readFileSync(join(seedDir, 'zforge.yaml'), 'utf8');
    expect(fixedForm(yaml), 'the zforge.yaml of the seed').toEqual([]);
    expect(labelledSmall(ticket), 'a small ticket has no plan').toBe(false);

    const stub = join(root, 'drafts-agent-claude');
    writeFileSync(stub, CLAUDE, { mode: 0o755 });
    const realBin = realBinFor(process.env, stub);
    const agent = wrapperLauncher(root);
    const credential = fromEnv(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']);
    const proxy = fromEnv(['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']);
    const real = Boolean(process.env['BENCH_REAL_CLAUDE']);

    const saved: DraftRun[] = [];
    const pass = runDrafts({
      runs,
      ceilingUsd: ceiling,
      shareUsd: share,
      runOne: (run, shareUsd) => {
        const r = runTrial({ seedDir, yaml, ticket, agentBin: agent, maxJobs: 6, approve: 'spec', env: { ...credential, ...proxy, ...(real ? { ANTHROPIC_MODEL: model } : {}), BENCH_REAL_CLAUDE: realBin, BENCH_SHARE_USD: shareUsd.toFixed(2) } });
        const draft = saveDraft(out, id, run, r, Object.values(credential));
        saved.push(draft);
        return { end: draft.end, resultFiles: r.resultFiles };
      },
    });
    mkdirSync(join(out, id), { recursive: true });
    writeFileSync(join(out, id, 'pass.json'), JSON.stringify({ complete: pass.complete, why: pass.why, spentUsd: pass.spentUsd, runs: saved }, null, 2));
    expect(pass.complete, `INCOMPLETE: ${pass.why}`).toBe(true);
  });
});
