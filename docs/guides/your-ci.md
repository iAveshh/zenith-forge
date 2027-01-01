<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Make your own CI part of the gate

zforge can read your repository's CI results before a change goes to review and deploy. A failed check gets an automatic fix attempt.

A check is one pass or fail result that GitHub shows on a commit. A gate is a point where zforge waits. Without this setting, zforge never reads your checks. It always runs your test command itself.

Turn it on when your CI checks things that zforge does not run. It works with GitHub Actions and with any system that reports checks or commit statuses to GitHub.

## Turn it on

1. Run this with your own check names. It opens a pull request with `zforge.yaml` and the new workflow.

   ```bash
   zforge settings set ci.enabled true ci.requiredChecks '["build","test"]'
   ```

2. Merge the pull request.

To edit by hand instead:

1. Add this to `zforge.yaml`, with your own check names:

   ```yaml
   ci:
     enabled: true
     requiredChecks: [build, test]
     waitMinutes: 10
   ```

2. Run `zforge install --target .`, so the workflow may read checks ([Set up by hand](set-up-by-hand.md)). You see a changed `.github/workflows/zforge.yml`.
3. Run `node .zforge/zforge.mjs validate-config`. You see `ok`, plus warnings about risky workflows of yours.
4. Commit every file the install wrote (`zforge.yaml`, `.github/workflows/zforge.yml` and the files in `.zforge/`) and merge the pull request.

## Name your required checks

Set `requiredChecks`. Without it, zforge asks GitHub which checks your default branch requires. The workflow's token often cannot read that. Then the change stops and never counts as green.

- `{ name: build, app: 15368 }` accepts only a check from that GitHub App.
- Do not name a job of zforge's own workflow, such as `run` or `deploy`. `validate-config` refuses it.
- Leave out a check that runs only for some paths. It never starts when a change touches none of them.

zforge reads `requiredChecks` and `waitMinutes` (0 to 30, default 10) from the default branch at run time. Changing them needs no new install.

## Start your checks

zforge pushes with the workflow's token, and GitHub starts no workflow for such a push. So a person starts your CI:

1. Check out the change's branch (`zforge/<id>`), then run `git commit --allow-empty -m "start CI"` and `git push`.
2. Or close and reopen the pull request.
3. If your CI is another system, let it run, then comment `/zforge`.

Where your default branch requires status checks, the comment that says a change is ready or deployed reminds you of this.

Do not start the commit subject with `zforge: ` or `format: `, and add no `Zforge-` line. zforge treats such a commit as its own, and it does not clear an earlier failure.

## When zforge waits or a check fails

zforge posts a comment that says what is missing.

| Comment says | You do |
|---|---|
| the checks have not started | Start your CI as above |
| the checks have not finished | Wait, then comment `/zforge` |
| This run had too little time left to fix it | Comment `/zforge`. The next run starts the fix round |
| zforge will not try again by itself (no fix rounds left) | Comment `/zforge fix <what to do>`, or push a fix |
| zforge could not read which checks your branch requires | Set `ci.requiredChecks`, then comment `/zforge` |

Re-running a failed check on the same commit does not clear it. zforge takes the worst result for a name on a commit. Push a new commit.

A skipped check passes. It counts as failed when another job in the same workflow run failed, was cancelled or timed out.

## The fix round

With a CI agent, a failed required check starts a fix round, at most two for a change. The builder gets the check names, results and annotations, never raw logs. After the fix, zforge verifies and checks again. A round that changes no code is not repeated.

A change that runs on a member's computer gets no automatic round. Comment `/zforge fix`, then run `zforge run`. See [Local runs](local-runs.md).

## Keep your CI safe

An agent wrote the code on `zforge/*` branches. Treat them like pull requests from a fork:

- Run their jobs without secrets.
- Set `persist-credentials: false` on the checkout.
- Use `permissions: contents: read`.
- Never let a check that deploys, or holds a credential, run for them.

`validate-config` warns when a workflow of yours looks risky here: secrets, `id-token: write`, self-hosted runners or write permissions. It is a text search, so it can miss things.

## Limits

- If you use local services under `environments`, your CI must provide the same ones. See [Services](services.md). The builder is told not to skip or mock tests to get around it.
- With `environments`, an image that cannot be pulled fails the job before zforge's steps. See [When a service fails](services.md#when-a-service-fails).
- [The merge line](merge-line.md) does not start your CI. With `ci.enabled` or required checks, a turn stops until a person starts them.
- A deploy adds an evidence commit after your checks ran. A branch protection rule that requires checks needs one more run before you merge.
- If a required check turns red before the deploy, the deploy refuses.

## See also

- [Test against databases and other services](services.md)
- [Daily use](../daily-use.md)
- [Set up by hand](set-up-by-hand.md)
- [Workflow reference](../workflow.md)
