<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Run changes on your own computer

`zforge run` runs the agent stages with your own signed-in agent. CI then needs no model key for that change, and still does the trusted parts.

The stages are spec, plan, build, verify, AI review and AI fix. A spec says what to build and a plan says how. CI still runs your tests, records the evidence and deploys.

Read [the limits](#limits) first. The agent runs with your access.

## What you need

- A clone of the project, on the default branch and up to date.
- `gh` signed in, with write access.
- Claude Code 2.1.300 or later, or Copilot. Claude Sonnet 5.6 needs Claude Code 2.1.354 or later.
- Git 2.38 or later.
- The `zforge` command, or Node to run `node .zforge/zforge.mjs`.

## Allow local runs

A harness is the agent program: `claude-code` or `copilot`.

1. Name the agents members may use. The command opens a pull request with `zforge.yaml` and any new files.

   ```bash
   zforge settings set localHarnesses claude-code
   ```

2. Merge the pull request.
3. Create the label once: `gh label create zforge:local --repo <owner>/<repo>`.

`validate-config` refuses `copilot` in `localHarnesses` while `aiReview.enabled` is `true` or network limits are on. A new install can have both. See [Use GitHub Copilot](copilot.md).

To run everything locally, CI must have no agent. The command cannot set this, so edit by hand:

1. Set `agents: []` in `zforge.yaml`.
2. Run `zforge install --target .` ([Set up by hand](set-up-by-hand.md)).
3. Commit every file the install wrote (`zforge.yaml`, `.github/workflows/zforge.yml` and the files in `.zforge/`) and merge the pull request.

## Run a change

1. Run the next stage for issue 12:

   ```
   zforge run --issue 12
   ```

2. You see the agent's progress. zforge then pushes the branch `zforge/issue-12`. After the spec it opens the pull request. `zforge run` puts the label `zforge:local` on the change itself.
3. Read the result. Approve on the pull request with `zforge:spec-approved` or `zforge:plan-approved`. You need not wait for CI: it takes the time your push reached GitHub, so an approval given after the push counts. If `zforge run` says the label is on but does not count, remove it and add it again.

   For a spec with [open questions](../daily-use.md#open-questions-of-a-spec), wait for CI's comment before you approve. Your approval answers only the questions that the comment showed. A question under "Needs an answer" holds the change: comment `/zforge revise <answer>`, then run `zforge run` again. No label is needed.
4. Run `zforge run --issue 12` again for the next stage.

With more than one agent allowed, `--harness` picks one. In a clone of a fork, pass `--repo <owner>/<name>`.

zforge works in a temporary copy of your checkout. Use `--keep` to keep it, and `--timeout <minutes>` to change the 30 minute limit.

### Choose a model

Set `localModel` in `zforge.yaml`, or pass `--model`:

```
zforge run --issue 12 --model claude-haiku-5-5
```

Without either, or `model`, your agent's own default is used. That can be an expensive one.

### Small tickets

A local change can take the [short road](small-tickets.md) too. It needs Git 2.41 or later.

After each local build or repair, CI runs the tests and records the result. Your own test result is never the record.

1. Until CI has finished its check, `zforge run` says that it waits and ends.
2. Run it again when the workflow run has finished.
3. When CI verified the change, the next step is the review. When it could not (a failed or unfinished test run, or a missing record), it is verify, with your agent.

When the change turns out larger than small, `zforge run` says what the comment on the pull request says and runs nothing.

### Comments on the pull request

For a local change, CI does not act on `/zforge` commands. Comment as usual, then run `zforge run issue-12`. When a stage waits for you, CI posts a comment with the command.

### AI review

The AI review stages run locally with Claude Code only. If your tests or review need services, start them yourself first. See [Services](services.md).

For browser screenshots, install Playwright outside the repository and point to it:

```
npm install --prefix ~/zforge-tools playwright
npx --prefix ~/zforge-tools playwright install chromium
export ZFORGE_PLAYWRIGHT_DIR=~/zforge-tools/node_modules/playwright
```

Without it, the review skips browser checks and says so.

### Numbered files

With [`numberedFiles`](numbered-files.md), `zforge run` renames a taken number before it merges the default branch in, and tells the agent. When a deployed file needs a person, it posts the question, runs nothing and ends; do what the comment asks, then run it again.

### Keys and passwords

Before zforge pushes, it scans for keys. When it finds one, it asks you in the terminal. If the scan cannot run on your computer, zforge says so and pushes anyway, and GitHub scans after the push. With `securityScan.secrets: warn` it lists what it found and pushes. See [the security scan](security-scan.md#in-a-local-run). Packages are not scanned on your computer.

## Hand a change back to CI

1. Remove the label `zforge:local` from the pull request and the issue.
2. Comment `/zforge`.

CI needs an agent under `agents` for this. You approve the spec and plan once more after a change moves either way.

## When zforge refuses to push

zforge pushes nothing, and keeps the temporary copy, when:

- the agent run fails or times out
- a protected file changed, such as the workflow, `.zforge` or `zforge.yaml`
- your git configuration or hooks changed
- history was rewritten, or the branch moved on GitHub
- the agent changed records only CI may write

A baseline that CI records during your run (and, with `network.mode` on, its network record) does not stop the push. When something else moved the branch, the message says whether it was zforge's own commit or a push.

Your commits stay in the kept folder and on your local branch. zforge does not push them, and the next run does the stage again. The message, and the next start, print the commands that save the commits as `kept/<id>-<commit>` and free the branch. They do not delete the folder.

**At your Claude usage limit,** zforge says so, and when the limit resets. The limit is what stopped it, not this change. Run the same command again after the reset.

The temporary copy is then removed only when the agent changed nothing. It is kept when there is a commit or any uncommitted file outside `zforge-work/` (ignored files do not count), also a half-written document under `zforge-evidence/`. Copy what you want to keep, then remove it as the message says before you run again.

It also refuses to start when your `zforge.yaml` differs from the default branch. Pull first.

## On Windows

Use Git for Windows. Runs with a Claude licence have worked on Windows 11. Do these first.

1. **Stay on the default branch.** Git refuses when your checkout already has the change's branch ("is already used by worktree").
2. **Put `sh` on the PATH.** In PowerShell, before the run:

   ```
   $env:Path += ';C:\Program Files\Git\bin'
   ```

   Without it, the AI review's install fails with "spawn sh ENOENT".

3. **Stop path rewriting.** Run `$env:MSYS_NO_PATHCONV = '1'`. Without it, the reviewer's requests to your app never arrive.
4. **Prefer `zforge run`.** `node .zforge/zforge.mjs run` refuses a checkout with Windows line endings ("zforge on main changed"). If you use it, clone with `git clone -c core.autocrlf=false <url>`.

For browser checks, in PowerShell:

```
npm install --prefix $HOME\zforge-tools playwright
npx --prefix $HOME\zforge-tools playwright install chromium
$env:ZFORGE_PLAYWRIGHT_DIR = "$HOME\zforge-tools\node_modules\playwright"
```

After an AI review, zforge stops your app. If a later review says the port is already in use, find and stop the process:

```
netstat -ano | findstr :<port>
taskkill /PID <pid> /T /F
```

During a review, do not open the app's port or the run folder with other programs. zforge may close them.

## Limits

- There is no sandbox. The agent has your access, and a process it leaves behind can act later. Run `zforge run` in a container or a virtual machine.
- Limit which hosts that container can reach.
- zforge cannot see what the agent's code changed elsewhere on your computer, such as your shell profile or other repositories.
- Rules that stop the agent from using `gh` or `git push` bind only its own tool calls. Code it writes and runs through your test command runs as you. It can push, and it can add approval labels in your name.
- So for low and medium risk changes, the gates rest on you alone. Set `deploy.approval: environment`. High risk changes still need a second reviewer.
- A container does not stop that, because `zforge run` needs your GitHub credentials inside it.
- There is no network limit on local runs.
- Spec, plan and review records are only as trustworthy as your computer. CI checks the tests and the code again.
- Claude Code runs load only the project's settings and no MCP servers. An `apiKeyHelper` in your user settings is ignored.

Copilot local runs are not tested on real GitHub. See [status](../status.md).

## See also

- [Daily use](../daily-use.md)
- [Sign-in](sign-in.md)
- [Security](../security.md)
- [Command reference](../cli.md)
