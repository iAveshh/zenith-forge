import { createHash } from 'node:crypto';
import { networkLists } from '../net/hosts.js';
import { agentSecretName, hasCiAgent, type ZforgeConfig } from '../config/schema.js';
import { hasLocalResources } from '../env/schema.js';
import { CLAUDE_CODE_VERSION } from '../harness/claude-code.js';

/**
 * What the workflow fixes at install from `agents[0]`: the harness step's env and secret, the base URL and the version
 * pin, and for Copilot the model (`--model`, `COPILOT_MODEL`). The Claude Code model is not fixed: the trusted shell
 * reads it when a run starts (agent-model), so it is left out. zforge reads zforge.yaml again at run time (and
 * records that in meta.json), so the render puts this fingerprint into every harness step and `sign-in-check` compares
 * it before the agent starts. It covers the secret's NAME only, never a value. The legacy `harness` / `harnessVersion`
 * form is already normalised into `agents` by the schema. With no CI agent (`agents: []`) it is the hash of `["none"]`.
 *
 * For Claude Code it also covers the version zforge installs (`pin`): the model is read at run time and checked
 * against the running CLI's pin, while an older workflow still installs its own older Claude Code.
 */
export function signInFingerprint(config: ZforgeConfig, pin: string = CLAUDE_CODE_VERSION): string {
  if (!hasCiAgent(config)) return createHash('sha256').update(JSON.stringify(['none'])).digest('hex');
  const a = config.agents[0]!;
  const parts = [a.harness, a.auth, a.harness === 'copilot' ? (a.model ?? null) : pin, a.version ?? null, a.baseUrl ?? null, agentSecretName(a)];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/**
 * The stack commands are also fixed at install: the deps step, the agent's allow list, its prompt and the format step
 * are rendered with them (and, when on, the AI reviewer's steps). Editing zforge.yaml without re-installing ran the old
 * ones, so the config step compares this first.
 */
export function commandsFingerprint(config: ZforgeConfig): string {
  const { testCommand, buildCommand, installCommand, formatCommand, lintCommand, typeCommand } = config.stack;
  // formatCommand only when set: the workflow renders the format step (and its prompt note) for it, and an install
  // without it keeps the fingerprint it had before the field existed.
  const parts: unknown[] = [testCommand, buildCommand ?? null, installCommand ?? null, ...(formatCommand === undefined ? [] : [formatCommand])];
  // The checks join the agent's commands and the workflow's steps; neither set adds nothing, as above.
  if (lintCommand !== undefined || typeCommand !== undefined) parts.push({ checks: [lintCommand ?? null, typeCommand ?? null] });
  // Declared tools are rendered as setup steps. Absent adds nothing.
  const tools = config.stack.tools;
  if (tools !== undefined) parts.push({ tools: [tools.node ?? null, tools.python ?? null, tools.java ?? null, tools.go ?? null, tools.dotnet ?? null] });
  // With the AI reviewer on, the render also fixes the review loop, the restart job and which e2e steps run (and the
  // Playwright install for browser checks). Off adds nothing, so the fingerprint of a workflow without it is unchanged.
  const r = config.aiReview;
  if (r.enabled) {
    // The second look adds a shell function and a step to the reviewer's run, so it needs a fresh install; a level setting does not.
    parts.push({ aiReview: [r.e2e?.start !== undefined, r.e2e?.command !== undefined, r.e2e?.use.includes('browser') === true, ...(r.secondLook?.enabled === true ? ['second-look'] : []), ...(r.levelByTier !== undefined ? ['tier-level'] : [])] });
  }
  // With a network section the render fixes the limit's set-up, so its mode and lists (with the default registry) are
  // covered. Absent adds nothing, so an install without it keeps its fingerprint.
  if (config.network !== undefined) parts.push({ network: [config.network.mode, networkLists(config)] });
  // The local resources are rendered as services and variables: with at least one, they join the fingerprint with their
  // keys sorted, so a changed value is caught and a reordered file is not. Absent (or empty) adds nothing.
  const env = config.environments;
  if (env !== undefined && hasLocalResources(env)) parts.push({ environments: sortDeep(env) });
  // The client's CI adds the ci stages and the read permissions to the render; waitMinutes and requiredChecks are read at run time.
  if (config.ci.enabled) parts.push({ ci: true });
  // The App's token step and the commits' author are rendered from it.
  const app = config.github?.app;
  if (app !== undefined) parts.push({ githubApp: [app.enabled, app.slug, app.clientId, app.botId] });
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, sortDeep(x)]));
  return v;
}
