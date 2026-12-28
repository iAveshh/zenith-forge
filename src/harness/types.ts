import type { AgentEntry, Effort, ZforgeConfig, Harness } from '../config/schema.js';
import type { Billing, Tokens } from '../evidence/cost.js';

export interface InstallFile { path: string; content: string }

export interface CoreBundle {
  skills: { name: string; content: string }[];
  agents: { name: string; content: string }[];
  agentsMd: string;
}

export interface HeadlessOpts {
  /** The caller applies this when spawning; the adapter does not use it. */
  cwd: string;
  model?: string;
  /** The thinking effort; a harness with no such option ignores it. */
  effort?: Effort;
  advisorEnabled: boolean;
  maxTurns?: number;
  maxBudgetUsd?: number;
  allowedBashPrefixes?: string[];
  /** Copilot equivalent of allowedBashPrefixes. */
  allowedShellPrefixes?: string[];
  /** Names (never values) of the env variables that hold the agent credential; a harness that redacts by name is told to. */
  secretEnvVars?: string[];
  /** A local run: `git push` is denied and no credential or secret name is set (the member's own sign-in is used). */
  local?: boolean;
  /**
   * The AI reviewer's run (stage ai-review): read tools, `git diff` and `git show`, writes only under
   * `zforge-work/review/`, HTTP to `host` only (when given) and the headless browser commands (when `browser`). No
   * builder allowance, no push, no gh; the prefix lists above are ignored.
   */
  reviewer?: { host?: string; browser: boolean };
}

/** How the CI harness step signs in for one agent entry. */
export interface CiAuth {
  /** Env of the harness step; a credential appears only as a `${{ secrets.NAME }}` reference. */
  env: Record<string, string>;
  /** The one repository secret the step needs; null when the job token is enough. */
  secretName: string | null;
  /** Job permissions needed on top of the workflow's own. */
  permissions: Record<string, string>;
  /** False when this sign-in has no native advisor. */
  advisor: boolean;
}

/** A usage limit of the account that stopped a run. Both parts go into a comment, so each matches a strict pattern or is null. */
export interface UsageLimit {
  /** `5-hour`, `weekly`, a model name; null when the output does not say. */
  name: string | null;
  /** When the limit resets, `3:20am (UTC)` or `Dec 27, 6:11am (UTC)`; null when the output does not say. */
  resets: string | null;
}

export interface HarnessAdapter {
  id: Harness;
  advisor: 'native' | 'fallback';
  minVersion: string | null;
  /** Throws for a sign-in the harness does not support or an entry missing what it needs. */
  ciAuth(entry: AgentEntry): CiAuth;
  /** False when the harness reports no USD cost; `cost record` then stores `{costUsd:0,reported:false}`. */
  costReporting: boolean;
  /** True when a builder run's output shows its tool calls, so checkpoint records can be confirmed against it. */
  showsToolCalls?: boolean;
  /** Shell lines the CI workflow runs before the harness step (install, version check); may depend on the config. */
  ciSetup?: string[] | ((config: ZforgeConfig) => string[]);
  headless(prompt: string, opts: HeadlessOpts): { command: string; args: string[]; env: Record<string, string> };
  /**
   * `tokens` and `billing` are null when the output does not say. `env`: the environment the agent process got; it
   * tells a licence from a cloud provider or another token where the output says neither.
   */
  parseRun(stdout: string, env?: NodeJS.ProcessEnv): { costUsd: number | null; tokens: Tokens | null; billing: Billing | null; raw: string; isError: boolean };
  /**
   * Local runs only: given one stdout line, the assistant text it carries, or null (a tool call, a system event, a line
   * that is not JSON). Absent: the harness's output is shown raw.
   */
  streamLine?(line: string): string | null;
  /**
   * Local runs only: echo every output line raw until streamLine first recognises one (an output schema that is not
   * verified may give no text at all; the member then still sees the run). Lines that are not JSON are always echoed.
   */
  echoUntilRecognised?: boolean;
  /**
   * Local runs only: why a failed run failed, from its output (the final result event's subtype and text), raw (the
   * caller cleans it before showing it); null when the output does not say.
   */
  runFailure?(stdout: string): string | null;
  /** The usage limit a failed run stopped at, from its output; null when it stopped for another reason. Absent: never. */
  usageLimit?(stdout: string): UsageLimit | null;
  installFiles(core: CoreBundle, config: ZforgeConfig): InstallFile[];
}
