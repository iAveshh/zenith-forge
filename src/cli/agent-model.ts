import { hasCiAgent } from '../config/schema.js';
import { Blocked, config, parse } from './context.js';

/**
 * Trusted, workflow only, right before a Claude Code agent run: prints `model=<id>` of the CI agent (`agents[0]`), or
 * `model=` when zforge.yaml sets none. The prefix tells an answer from the silence of an empty or broken CLI file,
 * which also exits 0. `--config` is the copy of the default branch's zforge.yaml; loading it checks the id (modelId).
 * `--effort` prints `effort=<word>` instead (the `effort` setting), or `effort=` when none is set.
 */
export async function agentModelCmd(argv: string[]): Promise<number> {
  const flags = parse(argv, { effort: { type: 'boolean' } });
  const cfg = config(flags);
  if (!hasCiAgent(cfg)) {
    const m = 'zforge.yaml configures no CI agent (agents: []), so there is no model to run';
    throw new Blocked(m, [m]);
  }
  process.stdout.write(flags['effort'] === true ? `effort=${cfg.effort ?? ''}\n` : `model=${cfg.agents[0]!.model ?? ''}\n`);
  return 0;
}
