import { commandsFingerprint, signInFingerprint } from '../ci/sign-in.js';
import { Blocked, config, parse } from './context.js';

/**
 * Trusted, workflow only, before every agent run. `--fingerprint` is the sign-in the harness step was rendered with;
 * `agents` / `harness` is read from the default branch at run time. When they differ (or there is no fingerprint) the
 * agent would run with the installed sign-in while the evidence names the configured one: refused. The Claude Code
 * model is not part of it (read when a run starts), whether `model` or `agents[].model` sets it. The Claude Code version
 * zforge installs is part of it.
 */
export async function signInCheckCmd(argv: string[]): Promise<number> {
  const v = parse(argv, { fingerprint: { type: 'string' }, commands: { type: 'string' } });
  const cfg = config(v);
  if (typeof v['commands'] === 'string') {
    if (v['commands'] !== commandsFingerprint(cfg)) {
      const m =
        'this workflow was not installed for the stack commands zforge.yaml configures now (testCommand, buildCommand, ' +
        'installCommand, formatCommand, lintCommand or typeCommand, stack.tools, aiReview: on, e2e start, command, browser, secondLook or levelByTier, environments, network, or ci.enabled), or zforge was updated since; ' +
        're-run the zforge install and commit the workflow';
      throw new Blocked(m, [m]);
    }
    process.stdout.write('ok: the workflow was installed for the configured stack commands\n');
    return 0;
  }
  if (v['fingerprint'] !== signInFingerprint(cfg)) {
    const copilot = cfg.agents[0]?.harness === 'copilot';
    const m =
      `this workflow was not installed for the sign-in zforge.yaml configures now (${copilot ? 'model, ' : ''}agents or harness: harness, auth, ` +
      `${copilot ? 'model, ' : ''}version, baseUrl or secret name)${copilot ? '' : ', or zforge now installs another Claude Code'}; ` +
      're-run the zforge install and commit the workflow';
    throw new Blocked(m, [m]);
  }
  process.stdout.write('ok: the workflow was installed for the configured sign-in\n');
  return 0;
}
