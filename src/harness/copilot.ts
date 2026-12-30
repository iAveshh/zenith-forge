import { EXACT_SEMVER, type AgentEntry } from '../config/schema.js';
import { AGENT_CLI_SUBCOMMANDS, ZFORGE_CLI, oneSecret } from './claude-code.js';
import { parseJsonLines } from './jsonl.js';
import type { HarnessAdapter, InstallFile } from './types.js';

/**
 * GitHub Copilot CLI adapter. Source: docs/harness-research/copilot.md (official docs, retrieved 2026-12-09).
 * Everything the research marks as unverified stays unverified here (UNVERIFIED(cp-legend)) and is NOT relied on for security; the workflow's
 * protected-path guard (identity check, chmod lock, rewind) is the enforcement. The step-0 table in
 * acceptance/phase1b.md lists every item below to verify before a real client run.
 */

/**
 * Allow rules. Syntax is only what the research documents: `read`, `write`, `shell(git show:*)` (subcommand prefix
 * wildcard, the only documented shell wildcard form) and `shell(npm test)` (exact). UNVERIFIED(cp-shell-match, cp-allow-sep): how the shell
 * matcher tokenises (a prefix rule such as `shell(git commit:*)` is as broad as every `git commit ...` invocation,
 * including `git commit --amend`; accepted, the guard is the backstop), and whether the comma-joined single
 * `--allow-tool` argument is accepted in this space-separated form (the docs show `--allow-tool=T`).
 *
 * `write` CANNOT be path-scoped: `write(<path>)` is documented only as a suffix match, with no glob or directory
 * form. So there is NO agent-side write deny for `.git`, `.zforge`, workflows, CODEOWNERS etc. Enforcement is the
 * workflow guard: protected-path identity check before and after each run, the chmod lock on `.zforge` and the
 * protected directories, and the rewind of the run's own branch (docs/workflow.md layers 2 to 6).
 */
const PUSH_ALLOW = 'shell(git push origin HEAD)';
const BASE_ALLOWED = [
  'read', 'write',
  'shell(git status:*)', 'shell(git diff:*)', 'shell(git log:*)', 'shell(git show:*)',
  'shell(git add:*)', 'shell(git rm:*)', 'shell(git commit:*)', 'shell(git checkout:*)', 'shell(git switch:*)',
  'shell(git branch:*)', 'shell(git push origin HEAD)',
  // No gh pr comment, edit or create: the agent writes zforge-work/say.md and trusted code posts it.
  'shell(gh pr view:*)', 'shell(gh pr checks:*)',
  ...AGENT_CLI_SUBCOMMANDS.map((s) => `shell(${ZFORGE_CLI} ${s}:*)`),
];

/**
 * Deny rules (`--deny-tool` overrides `--allow-tool`, documented). In `-p` mode anything not allowed is already
 * auto-denied, so these mainly protect against a broader allow rule being added through allowedShellPrefixes.
 * UNVERIFIED(cp-shell-match): prefix matching is by leading tokens, so `git push origin --force` is not matched by
 * `shell(git push --force:*)`; that case is covered because the allow rule is the exact `git push origin HEAD`.
 * The `--output` rules only match when the flag directly follows the subcommand (mid-pattern wildcards are not
 * documented), and `git show/diff/log` stay allowed otherwise, so `git show HEAD --output=x` is not blocked here:
 * the workflow guard is the backstop; next to the unscoped `write` tool this rule is nearly irrelevant.
 * `git rm` is meant as a plain `git rm <files>`: without -r and -f git itself refuses a folder and a file with changes
 * that are not committed, so everything removed can be brought back from git. The rules below match a flag only as the
 * first argument and only as written there (not after a file name, not joined as in `-qrf`, not `--pathspec-from-file=<f>`);
 * the workflow guard is the backstop. No `--deny-url` or `--allow-url` rules are emitted (none documented as needed).
 */
const DENIED = [
  'shell(git push --force:*)', 'shell(git push -f:*)', 'shell(git reset:*)', 'shell(git config:*)',
  'shell(gh pr merge:*)', 'shell(gh api:*)', 'shell(gh secret:*)', 'shell(gh pr review:*)',
  'shell(git worktree:*)', 'shell(git fetch:*)', 'shell(git pull:*)', 'shell(git merge:*)',
  'shell(git rebase:*)', 'shell(git stash:*)', 'shell(git restore:*)', 'shell(git clean:*)',
  'shell(git show --output:*)', 'shell(git diff --output:*)', 'shell(git log --output:*)',
  // Parity with the Claude deny list: branch deletion/renaming/creation and history rewriting. Prefix matching only.
  'shell(git branch -D:*)', 'shell(git branch -d:*)', 'shell(git branch -m:*)', 'shell(git branch --delete:*)',
  'shell(git commit --amend:*)', 'shell(git checkout --:*)', 'shell(git push --delete:*)',
  'shell(git switch -c:*)', 'shell(git checkout -b:*)', 'shell(git switch --create:*)',
  'shell(git rm -r:*)', 'shell(git rm -f:*)', 'shell(git rm -rf:*)', 'shell(git rm -fr:*)', 'shell(git rm --force:*)',
  'shell(git rm --cached:*)', 'shell(git rm --pathspec-from-file:*)',
];

/** Variables the Copilot CLI redacts from its output without being asked (research: "Tokens redacted"). */
const REDACTED_BY_DEFAULT = ['GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN'];

function validatePrefix(p: string): string {
  if (p.trim() === '' || /[,()*]/.test(p)) throw new Error(`invalid allowedShellPrefixes entry: ${JSON.stringify(p)}`);
  return p;
}

function required(entry: AgentEntry, key: 'model' | 'baseUrl' | 'secret'): string {
  const v = entry[key];
  if (!v) throw new Error(`${key} is required for ${entry.auth}`);
  return v;
}

/**
 * Copilot on another provider's endpoint (bring your own key).
 * UNVERIFIED(cp-byok): these three variables point Copilot CLI at an OpenAI-compatible endpoint.
 */
const byok = (entry: AgentEntry, baseUrl: string, secretName: string) =>
  oneSecret('COPILOT_PROVIDER_API_KEY', secretName, false, {
    COPILOT_PROVIDER_BASE_URL: baseUrl, COPILOT_MODEL: required(entry, 'model'),
  });

function frontmatterKey(block: string, key: string): boolean {
  return new RegExp(`^${key}:`, 'm').test(block);
}

/** Copilot custom agents require `name` and `description` frontmatter; add what the core agent lacks. */
function withAgentFrontmatter(name: string, content: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content);
  const body = m ? content.slice(m[0].length) : content;
  const block = m ? m[1]! : '';
  const firstLine = body.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find((l) => l !== '');
  const add: string[] = [];
  if (!frontmatterKey(block, 'name')) add.push(`name: ${name}`);
  if (!frontmatterKey(block, 'description')) add.push(`description: ${JSON.stringify(firstLine ?? name)}`);
  if (m && add.length === 0) return content;
  const lines = [...add, ...(block === '' ? [] : [block])];
  return `---\n${lines.join('\n')}\n---\n${body}`;
}

export const copilotAdapter: HarnessAdapter = {
  id: 'copilot',
  advisor: 'fallback',
  minVersion: null,
  costReporting: false,

  /**
   * The version must be pinned by the client in zforge.yaml (`harnessVersion`); the research names none. The
   * `copilot version` output format is UNVERIFIED(cp-version-output), so it is printed but never compared numerically.
   */
  ciSetup(config) {
    const v = config.harnessVersion;
    if (v === undefined || !EXACT_SEMVER.test(v)) {
      throw new Error('harnessVersion must be an exact semver version for the copilot harness');
    }
    return [`npm install -g @github/copilot@${v}`, 'copilot version'];
  },

  ciAuth(entry) {
    switch (entry.auth) {
      case 'copilot-licence':
        return oneSecret('COPILOT_GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', false);
      case 'copilot-org':
        // UNVERIFIED(cp-org-token): the job token (the harness step's GH_TOKEN) with this permission signs Copilot CLI
        // in, billed to the organisation; no secret.
        return { env: {}, secretName: null, permissions: { 'copilot-requests': 'write' }, advisor: false };
      case 'openrouter-key':
        return byok(entry, 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY');
      case 'openai-compatible':
        return byok(entry, required(entry, 'baseUrl'), required(entry, 'secret'));
      default:
        throw new Error(`auth ${entry.auth} is not supported for harness copilot`);
    }
  },

  headless(prompt, opts) {
    // A local run: no push and no gh (it would act with the member's own login, which can add approval labels).
    // No reviewer mode: Copilot documents no path-scoped read deny (only `read`, and `write(<path>)` as a suffix match),
    // so a reviewer could read /proc/self/environ, which holds the agent credential.
    if (opts.reviewer) throw new Error('copilot has no reviewer allowance: it cannot deny reads of /proc or ~/.ssh');
    const base = opts.local ? BASE_ALLOWED.filter((r) => r !== PUSH_ALLOW && !r.startsWith('shell(gh ')) : BASE_ALLOWED;
    const denied = opts.local ? [...DENIED, 'shell(git push:*)', 'shell(gh:*)'] : DENIED;
    const allowed = [...base, ...(opts.allowedShellPrefixes ?? []).map((p) => `shell(${validatePrefix(p)}:*)`)];
    // `--trust-folder` is deliberately NOT passed: it would admit workspace hooks, MCP servers and plugins, which
    // the agent can write. No max-turns or budget flag is documented (UNVERIFIED(cp-no-budget-flag)), so none is passed; the workflow's
    // `timeout` bounds a run. No credential is ever placed in args or env here: the workflow supplies the sign-in
    // from `ciAuth` (COPILOT_GITHUB_TOKEN, the provider key, or for copilot-org the step's GH_TOKEN) through the
    // harness step's env only. Only variable NAMES reach args, for redaction.
    const args = [
      '-p', prompt,
      '--output-format', 'json',
      '--no-ask-user',
      '--no-auto-update',
      '--allow-tool', allowed.join(','),
      '--deny-tool', denied.join(','),
    ];
    if (opts.model) args.push('--model', opts.model);
    // The CLI redacts GITHUB_TOKEN and COPILOT_GITHUB_TOKEN by default; `--secret-env-vars=VAR` redacts others
    // (docs/harness-research/copilot.md, "Tokens redacted"). Used in the documented `=` form, one variable per flag.
    for (const name of opts.local ? [] : opts.secretEnvVars ?? []) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`invalid secretEnvVars entry: ${JSON.stringify(name)}`);
      if (!REDACTED_BY_DEFAULT.includes(name)) args.push(`--secret-env-vars=${name}`);
    }
    return { command: 'copilot', args, env: { COPILOT_AUTO_UPDATE: 'false' } };
  },

  /**
   * The JSONL event schema of `--output-format json` is undocumented (UNVERIFIED(cp-jsonl-schema)), so this is defensive: an error
   * when no line parses as a JSON object, or when any parsed object has `type` or `level` equal to `error`. No USD
   * cost is documented either, so costUsd is always null.
   */
  parseRun(stdout) {
    const { objects, hasError } = parseJsonLines(stdout);
    return { costUsd: null, tokens: null, billing: null, raw: stdout, isError: objects.length === 0 || hasError };
  },

  // The event schema is not verified: until one line gives text, the member sees the raw output.
  echoUntilRecognised: true,

  /**
   * UNVERIFIED(cp-jsonl-schema): defensive like parseRun. An event whose `type` contains `assistant` gives its text from
   * a string `content`, `text` or `message`, or from `content` / `message.content` / `data.content` (a string, or an
   * array of `{type:'text', text}` parts); anything else is null.
   */
  streamLine(line) {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      return null;
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    const o = v as Record<string, unknown>;
    if (typeof o['type'] !== 'string' || !o['type'].toLowerCase().includes('assistant')) return null;
    const rec = (x: unknown): Record<string, unknown> => (typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {});
    const textOf = (x: unknown): string | null => {
      if (typeof x === 'string') return x !== '' ? x : null;
      if (!Array.isArray(x)) return null;
      const parts = x.flatMap((c: unknown) => (typeof rec(c)['text'] === 'string' && rec(c)['text'] !== '' ? [rec(c)['text'] as string] : []));
      return parts.length > 0 ? parts.join('\n') : null;
    };
    const msg = rec(o['message']);
    for (const c of [o['content'], o['text'], o['message'], msg['content'], rec(o['data'])['content']]) {
      const t = textOf(c);
      if (t !== null) return t;
    }
    return null;
  },

  /**
   * No hooks file and no `.github/copilot/settings.json`: the hook payload shape and matcher support are UNVERIFIED(cp-hooks).
   * Documented gap: checkpoints are enforced by the skills' `checkpoint check` calls, by `zforge deploy` itself and
   * by the workflow guard, not by agent-side hooks. Skills are the same bytes as the Claude install.
   */
  installFiles(core, _config) {
    const files: InstallFile[] = [
      ...core.skills.map((s) => ({ path: `.github/skills/${s.name}/SKILL.md`, content: s.content })),
      ...core.agents.map((a) => ({ path: `.github/agents/${a.name}.agent.md`, content: withAgentFrontmatter(a.name, a.content) })),
      { path: 'AGENTS.md', content: core.agentsMd },
      { path: '.github/copilot-instructions.md', content: 'Follow the instructions in AGENTS.md at the repository root.\n' },
    ];
    return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  },
};
