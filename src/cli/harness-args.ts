import type { ZforgeConfig, Harness, Tier } from '../config/schema.js';
import { PROMPT_PLACEHOLDER } from '../ci/script.js';
import { getAdapter, REVIEWER_HARNESSES } from '../harness/index.js';
import { parseArgs } from 'node:util';
import { runModel, SECOND_LOOK_BUDGET_USD } from '../review/level.js';
import { config, required, tierFlag, UsageError } from './context.js';

/**
 * The reviewer's harness command, from the adapter's reviewer allowance: what `harness-args` prints for CI and what a
 * local `zforge run` of stage ai-review starts. Throws for a harness not in REVIEWER_HARNESSES. The model is `model`
 * when given, else the model of the review level (`aiReview.levels`), else `aiReview.model`, else the harness's agent
 * entry's. `secondLook` builds the second look's command: the same allowance, the model of its level, a lower budget.
 */
export function reviewerCommand(cfg: ZforgeConfig, h: string, o: {
  prompt: string; cwd: string; browser: boolean; local?: boolean; model?: string; secondLook?: boolean; host?: string; secretEnvVars?: string[]; tier?: Tier;
}): { command: string; args: string[]; env: Record<string, string> } {
  if (!(REVIEWER_HARNESSES as readonly string[]).includes(h)) throw new Error(`harness ${h} has no reviewer allowance`);
  const adapter = getAdapter(h as Harness);
  const model = o.model ?? runModel(cfg, h, o.secondLook === true ? 'second-look' : 'ai-review', o.tier);
  return adapter.headless(o.prompt, {
    cwd: o.cwd,
    advisorEnabled: cfg.advisor.enabled && adapter.advisor === 'native',
    ...(model === undefined ? {} : { model }),
    ...(cfg.aiReview.effort === undefined ? {} : { effort: cfg.aiReview.effort }),
    ...(o.secondLook === true ? { maxBudgetUsd: SECOND_LOOK_BUDGET_USD } : {}),
    ...(o.local === true ? { local: true } : {}),
    // Names (never values) of the variables holding the agent credential, for a harness that redacts by name.
    secretEnvVars: o.secretEnvVars ?? [],
    reviewer: { ...(o.host === undefined ? {} : { host: o.host }), browser: o.browser },
  });
}

/**
 * `zforge harness-args --stage ai-review|second-look --harness <h> [--host <host:port>] [--browser] [--prompt <text>] [--secret-env NAME]...`: prints the
 * reviewer's harness command as JSON `{ command, args, env }`, from the adapter's reviewer allowance. Trusted workflow
 * code; the prompt defaults to the workflow's prompt placeholder. The model is the level's model
 * (`aiReview.levels.<level>.model`), else `aiReview.model`, else the agent entry's. `--stage` may be `ai-review` or
 * `second-look`.
 */
export async function harnessArgsCmd(argv: string[]): Promise<number> {
  let v: Record<string, unknown>;
  try {
    const p = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: {
        config: { type: 'string' }, stage: { type: 'string' }, harness: { type: 'string' }, host: { type: 'string' },
        browser: { type: 'boolean' }, prompt: { type: 'string' }, 'secret-env': { type: 'string', multiple: true }, tier: { type: 'string' },
      },
    });
    v = p.values;
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const stage = required(v, 'stage');
  if (stage !== 'ai-review' && stage !== 'second-look') throw new UsageError(`--stage must be ai-review or second-look, not ${JSON.stringify(stage)}`);
  const h = required(v, 'harness');
  if (!(REVIEWER_HARNESSES as readonly string[]).includes(h)) throw new Error(`harness ${h} has no reviewer allowance`);
  const secretEnvVars = (v['secret-env'] as string[] | undefined) ?? [];
  for (const n of secretEnvVars) if (!/^[A-Z][A-Z0-9_]*$/.test(n)) throw new UsageError(`invalid --secret-env ${JSON.stringify(n)}`);
  const tier = tierFlag(v['tier']);
  const out = reviewerCommand(config(v), h, {
    prompt: typeof v['prompt'] === 'string' ? v['prompt'] : PROMPT_PLACEHOLDER, cwd: '.', browser: v['browser'] === true, secretEnvVars, ...(stage === 'second-look' ? { secondLook: true } : {}),
    ...(typeof v['host'] === 'string' ? { host: v['host'] } : {}),
    ...(tier === undefined ? {} : { tier }),
  });
  process.stdout.write(JSON.stringify(out) + '\n');
  return 0;
}
