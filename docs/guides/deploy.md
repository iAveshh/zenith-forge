<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Deploy a change before you merge it

This page turns deploy on or off, and sets who approves it.

zforge can run your deploy command on a verified change, before you merge it. Use a place for trying things out, such as staging or a sandbox. zforge does not deploy to production after a merge, and it has no rollback or promotion step.

## When a deploy happens

A deploy needs two things: a deploy command, and the `deploy` gate for the change's risk level. A gate is a point where zforge waits for approval. By default medium and high risk changes have it, and low risk changes are never deployed. Without a deploy command, `zforge setup` writes no deploy gate, so you see no deploy step.

The deploy comes after tests, and after review where your project has it. High-risk changes need the reviewer's approval first. Only the code that was verified is deployed.

## Turn deploy on

In a new project, `zforge setup` asks for the command. For an existing project:

1. Change the settings in one command:

   ```bash
   zforge settings set deploy.command 'node scripts/deploy.mjs' gates.medium '["spec","plan","deploy"]' gates.high '["spec","plan","deploy"]'
   ```

   You should see the address of a pull request. If `reviewers` in `zforge.yaml` is empty, add `reviewers '["<login>"]'` to the command. They approve the deploys.
2. Merge it.
3. Run `zforge setup`. It lists the missing environment and secrets and asks before it adds them.

A GitHub environment is a named target that can ask for approval and hold secrets. Its name is `deploy.environment`, `staging` unless you change it.

Your command runs with `sh`, from the change's branch. The variable `ZFORGE_ENVIRONMENT` holds the environment's name. It is stopped after `deploy.timeoutSeconds` (600).

## Approve a deploy

`deploy.approval` chooses how.

### With the environment (default)

Required reviewers of the environment approve the `deploy` job in the Actions run. The job first checks that the environment has a required-reviewers rule, and refuses without one. It does not check whether people can approve their own run, or whether admins can bypass the rule. Set those on the environment yourself.

When zforge hands over to the deploy job, a comment names the environment and links the run. While a deploy request is open, runs for newer pushes to that change wait behind it. Rejecting the request frees them.

An extra run of the same change does not ask twice. When an earlier run already waits for this approval with the same code, the job `deploy-check` links that run and the `deploy` job of the new one is skipped.

No approval is asked for either when the deploy could only stop: the pull request is closed or merged, or the protected files (workflows, `zforge.yaml`, ...) on the change's branch differ from the default branch as it is now. In the second case a comment on the pull request names the files and the next step: `/zforge update`, or `gh pr update-branch` when workflow files changed. The merged code is verified again and then the deploy is asked for.

### With a label (weaker)

Some GitHub plans have no required reviewers for private repositories. Then use a label:

1. `zforge settings set deploy.approval label`, and merge the pull request.
2. `gh label create zforge:deploy-approved --repo <owner>/<repo>`
3. When zforge says it waits for deploy approval, a person with write access adds `zforge:deploy-approved` to the pull request.

The approval counts only if it comes after the current code was verified. After a new push, remove the label and add it again.

The label is weaker than an environment:

- zforge's own workflow checks it. It is only as safe as the default branch that holds the workflow, the tool and `zforge.yaml`.
- The time it is compared with comes from commits on `zforge/<id>`. Anyone who can push there, or code holding a job token, can forge and backdate that record. Unreviewed code could then deploy under an earlier label. For low and medium risk nothing else stands behind it.
- Anything that holds a writer's GitHub token can add the label in their name.
- Without environment secrets, `deploy.secrets` can only be repository secrets, which other workflows can read.

## Give the deploy command secrets

1. List the names: `zforge settings set deploy.secrets '["DEPLOY_TOKEN"]'`, and merge.
2. Store each value in the environment:

   ```bash
   gh secret set DEPLOY_TOKEN --env staging --repo <owner>/<repo>
   ```

The command reads them as environment variables. They go only to the deploy job's deploy step, never to the agent, and their values are removed from the deploy record. The agent's secret and the Jira secrets are not allowed here.

**Code from the change branch can reach these secrets.** The deploy command and the tests run before it come from the pull request. Use secrets that only work on your test target. Review changes before you approve a deploy.

## After the deploy

zforge comments on the pull request and records the result in `zforge-evidence/<id>/deploy.json`. If it failed, the comment quotes the end of the command's output. zforge does not know whether the version from before still runs, so check it. Then comment `/zforge` to deploy the same code again, or `/zforge fix <what to do>` to change the code first.

A change deploys once. A fix made after a deploy is verified, but not deployed. The deploy adds a commit, so if your branch rule dismisses old approvals, approve once more before you merge.

## Numbered files and deploys

With [`numberedFiles`](numbered-files.md), zforge looks at the numbers of a change once more right before a deploy. If another change or the default branch has taken one, nothing is deployed: comment `/zforge update`. Otherwise zforge first records on the branch that a deploy begins. From then on the change's numbered files count as deployed, also when your command fails, and zforge renames them only after you comment `/zforge update renumber`. If your test database is built anew at each deploy, set `afterDeploy: renumber`.

## Turn deploy off

```bash
zforge settings set gates.medium '["spec","plan"]' gates.high '["spec","plan"]'
```

Merge the pull request. It says that it can lower a protection.

## See also

- [Daily use](../daily-use.md)
- [Security](../security.md)
- [Use your own CI](your-ci.md)
- [Settings](../settings.md)
