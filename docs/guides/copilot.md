<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Use GitHub Copilot

This page sets up zforge with GitHub Copilot CLI instead of Claude Code.

Copilot support is early: it is tested offline only, and has not run against a real Copilot account. See [Status](../status.md). Try it on a test repository first.

## Before you start

- `zforge setup` installs Claude Code only. For Copilot you run the install yourself.
- The AI reviewer, a second agent that reviews changes, is not available with Copilot.
- Network limits work with Claude Code only.

## Set up a project

1. Follow [Set up zforge by hand](set-up-by-hand.md) up to the install command, and use this one instead:

   ```bash
   zforge install --harness copilot --target . --client "<project name>" --owner @<org>/<team>
   ```

   The default sign-in is `copilot-licence`. Add `--auth copilot-org` to bill your organisation.
2. In `zforge.yaml`, replace `version: "TODO-pin-the-version"` with the exact Copilot CLI version you tested, such as `1.2.3`. No ranges and no `v`.
3. Then go on with that page at `# TODO`: fill in the rest, install again, check with `validate-config`, commit and merge. The second install writes your version into the workflow.
4. Set the sign-in secret. See [Choose how the agent signs in](sign-in.md).

The token for `copilot-licence` must have NO repository permissions beyond Copilot Requests. The agent can read it. With write access to issues or pull requests, the agent could add an approval label as you, and zforge would accept it. Use a token made only for zforge, and replace it from time to time.

## Switch a project from Claude Code

```bash
zforge settings set 'agents[0].harness' copilot 'agents[0].auth' copilot-licence 'agents[0].version' 1.2.3 aiReview.enabled false network.mode off
```

It opens one pull request with the settings and the new files. Set the Copilot secret before you merge.

The command turns AI review and network limits off, because neither works with Copilot. `validate-config` refuses them when they are on.

A `model` or `agents[0].model` that you set is passed to Copilot too. Set one that Copilot offers, or run `zforge settings unset model`.

## What you get

- Skills in `.github/skills/`, agents in `.github/agents/`, a block in `AGENTS.md` and one line in `.github/copilot-instructions.md`.
- No hooks. zforge's checkpoints (checks the agent records before it moves on) rely on the skills, on the deploy command's own check and on the workflow guard. A checkpoint goes to the reviewer subagent, because Copilot has no built-in advisor (a second model the agent may ask). Copilot also shows no tool calls in its output, so zforge cannot check that the reviewer really answered: its records are taken as written. A reviewer's STOP holds only when the agent records it.

## Limits to accept

- **Weaker protection than Claude Code.** Copilot cannot limit writes to certain paths. The agent can try to write `.git`, workflows or CODEOWNERS. Only the workflow guard stops it: it checks protected paths before and after each run and rewinds the branch. Keep branch protection and CODEOWNERS on, and use only runners that are thrown away after one job.
- **No cost report.** Copilot CLI reports no cost, so zforge records none. Watch usage on GitHub's billing page. There is no budget limit per run, only time limits.
- **Your GitHub token and other providers.** With `openrouter-key` or `openai-compatible`, the job's GitHub token can reach the provider if the agent prints its environment. Copilot CLI does not redact it.

## Moving off OpenCode

zforge no longer supports OpenCode, another agent program. A `zforge.yaml` that names it makes the install, `validate-config` and the workflow fail.

1. On a branch, replace `opencode` in `agents` and `localHarnesses` with `claude-code` or `copilot`.
2. Set a matching `auth` too, and `version` for Copilot. Then set the matching secret.
3. Run `zforge install --harness <claude-code or copilot> --target .` and commit the result.
4. Merge the pull request.
5. When nobody uses OpenCode locally any more, delete `opencode.json`, `opencode.jsonc` and `.opencode/` in a reviewed pull request. The install leaves them, and the agent cannot change them.

A change that was in progress continues with the new agent. You can also start it again.

## See also

- [Choose how the agent signs in](sign-in.md)
- [Set up zforge by hand](set-up-by-hand.md)
- [Security](../security.md)
- [Settings](../settings.md)
