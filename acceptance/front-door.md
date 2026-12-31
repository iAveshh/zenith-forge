# Front door: rows on real GitHub

Batch 1 (the foundation), plan `docs/superpowers/plans/2026-12-21-front-door-foundation.md`. They run on the trial repository; the owner said cost is no concern (2026-12-21).

| Row | What | Passes when | Seen |
|---|---|---|---|
| FD1 | Re-install the trial with only `--target` | owner and pins unchanged, the pull request holds only the new version | not run |
| FD2 | A change after its spec, then `agents[0].model` changed by one line on the default branch, no re-install | the next run uses the new model, and `cost.json` names both | passed 2026-12-23 with the licence: spec on Sonnet 5.6, then trial PR 145 (one line), plan, build and review on Opus 5.6; `cost.json` names both (trial PR 144). Not run with the API key |
| FD3 | A ticket to merge with the API key | done, each run in `cost.json` has a stage and a model | passed 2026-12-31, `iAveshh/zforge-trial-key`, zforge 2.3.0, Haiku 5.5: [issue 3](https://github.com/iAveshh/zforge-trial-key/issues/3), [PR 5](https://github.com/iAveshh/zforge-trial-key/pull/5), merged as b06198a; `cost.json` has 5 runs, each with its stage, model and `billing: api`, 0.07 USD together |
| FD4 | The same with the licence, in CI (`claude-licence`) and in a local run | done, the local run keeps the CI entries | not run |
| FD5 | `auth` changed without a re-install | the run stops before the agent and says to re-install | not run |

FD4's local run needs a computer where the member is signed in to Claude Code.

Batch 2 (releases and `factory check`), plan `docs/superpowers/plans/2026-12-22-front-door-check-and-releases.md`, Task 4. `factory check` was run read-only on the trial repository on 2026-12-22 with a limited login; that is not FC1 or FC2, and nobody compared it with the settings pages.

| Row | What | Passes when | Seen |
|---|---|---|---|
| FC1 | `factory check` on the trial repository, admin login | every line agrees with the GitHub settings pages | not run |
| FC2 | The same with a login that is not admin | the admin facts are `unknown`, nothing is wrongly `ok` | not run |
| FC3 | One label and the secret removed, then put back | both `missing`, exit 1, then `ok` | not run |
| FC4 | On Windows (the owner's computer) | install and check work in PowerShell | passed 2026-12-23 with the published 1.3.0: checksum, `gh attestation verify`, install and `check` with an admin login (Node 24.19, npm 11.17, gh 2.98) |
| FC5 | The release check with a tag that does not match the version (in a scratch repository, because the tag rule keeps tags) | no release appears, and the log shows the version message, not another stop | not run |

Batch 3 (`factory update` and `factory settings set`), plan `docs/superpowers/plans/2026-12-22-front-door-update-and-set.md`, Task 5.

| Row | What | Passes when | Seen |
|---|---|---|---|
| FU1 | `settings set model <other>` and merge | the next CI run uses it (`cost.json`), no other file changed | passed 2026-12-23 with `agents[0].model`, which is the setting that counts there (trial PR 145) |
| FU2 | `settings set` of a setting that is in the workflow | one pull request with the workflow; a run after the merge is not stopped | passed 2026-12-23: `agents[0].auth` changed `factory.yaml`, the workflow and the manifest in one pull request (trial PR 142); the next run accepted the new workflow (run 51256713831) |
| FU3 | a 1.1.0 project updated with the 1.2.0 package, then to 1.2.1 with the 1.2.0 package | one pull request each, the second after download and attestation; a run after each merge works | in part, 2026-12-23: 1.3.0 to 1.4.0 with a 1.4.0 test build (trial PR 146, four files); the runs after it work. The download with its attestation was not run |
| FU4 | `update --open-changes` with one open change | the branch is updated by the member's login, its run starts and is verified again | in part, 2026-12-23: the branch of trial PR 144 was updated by the member's login while it waited for its plan approval, and its run was green (51272862166); two deployed changes were left out. A verified change was updated through the same GitHub call, not by the command, because the workflow files had not changed |
| FU5 | a login without the `workflow` permission | stops before anything is pushed, with the right advice | not run |
| FU6 | FU2 and FU3 on Windows (the owner's computer) | the same | not run |

Batch 4 (`factory setup`), plan `docs/superpowers/plans/2026-12-22-front-door-setup.md`, Task 5. They change repository settings, so they run on the owner's computer. **Run on 2026-12-27 there** (Windows PowerShell 5.1, a build of main 3c5ca5b, two new private repositories of a personal account on GitHub Pro): FS1 and FS5 passed, FS3 and FS4 in part. FS2 followed on 2026-12-31.

| Row | What | Passes when | Seen |
|---|---|---|---|
| FS1 | `setup` on a new private repository, API key | pull request, labels, switch and secret are there; after the merge the second run finishes | passed: the owner typed every answer (`iAveshh/zforge-trial-key`, PR 1). The second run added the branch rule and ended with "zforge is set up"; `zforge check`: 16 ok. The key was made up, so no agent could run there |
| FS2 | the first ticket there | reaches a merged change | passed 2026-12-31: the ticket of row FD3. Before it the owner stored a real key and made the project public (GitHub had stopped its runs over a payment or spending limit), and the project moved to 2.3.0 with `install --target .` |
| FS3 | `setup` with the licence on another repository, and its first ticket | the same | in part: `iAveshh/zforge-trial-licence`. A first try with answer `1` by mistake was closed; setup was started over by Claude, without a terminal, and went well with the labels and environment already there. The second run named the left branch, added the rule and ended cleanly; `zforge check`: 16 ok. Ticket: issue 3, PR 4, deployed with the label and merged as b5e2393: 30 minutes from the label to "Deployed", about 19 of them waiting for the three approvals; five agent runs, one AI review round without findings, about 1.05 USD at API prices, on the licence. The owner let Claude approve and merge. GitHub's rule holds `require_extra_approval_for_unattributed_changes: true`, which `setup` does not send; it did not stop the merge. Not seen: answer `2` typed, and the token pasted at the prompt of `setup` (the owner set it with `gh secret set`) |
| FS4 | deploy with an environment on a plan without reviewers | the `label` question comes before the list; if GitHub made anything before refusing, it is named. With a deploy secret and a plan without environments: a refused environment is named, `deploy.secrets` can only be repository secrets there, and the rest is made | in part: GitHub refused the reviewers (422), `setup` named the environment that was left, asked for the label and went on. **Fault:** the label question came after the list, because GitHub names no plan (`plan: null`) to a normal `gh` sign-in. Repaired, and seen on real GitHub the same day with `--dry-run` on a private repository without zforge (`iAveshh/zforge-bench`): the question came before the list, and nothing was changed. Not run: a deploy secret on a plan without environments |
| FS5 | `setup` on the trial repository | nothing existing is changed | passed with `--dry-run` on `iAveshh/zforge-trial-setup` (zforge 2.1.0): it lists no change and names the left branch |

Batch 5 (the assistant): rows FA1 to FA6 are in [`assistant.md`](assistant.md). **FA2 to FA5 passed on 2026-12-23; FA6 (Windows) passed later that day, and FA1 (API key) on 2026-12-31.**

## Read-only run on the trial repository, 2026-12-23

Not a pass of any row: nothing was pushed or changed, and Claude's limited login was used. The trial has version 1.2.0 (a build of main plus factory PR 41).

- `factory check`: 12 ok, 0 missing, 3 warnings about open changes, 8 `unknown` (secrets, environment, Actions switch, branch rules). Nothing this login cannot read was called ok. For FC2 the comparison with the settings pages is still missing.
- `settings set --dry-run`: `model` changes one line of `factory.yaml` and warns that `agents[0].model` and `localModel` win; `agents[0].auth` changes `factory.yaml`, the workflow and the manifest together.
- `update --dry-run` with the 1.3.0 package: only `factory.mjs` and the manifest change.
- `setup --dry-run` (1.3.0): finds the installed factory, proposes no change, and lists 5 things it could not read.

## Real runs on the trial repository, 2026-12-23

The owner allowed them with the Claude licence, on the trial repository only. The API key row FD3 followed on 2026-12-31. One ticket (trial issue 143, a checksum endpoint) went from start to merge (trial PR 144, 5.75 USD in `cost.json`) while the model and the factory version of its project were changed. The five trial pull requests were merged with the owner's admin login and without an approving review; the required `test` check was green on each.

Two faults were seen, and both are repaired (factory PR 47):

- A login that GitHub lists no permissions for was refused by `settings set`, though it can push workflow files. So row FU5 is not proven by that stop.
- With Jira on, a ticket without a Jira id cost an agent run, and the stop did not say why. The repaired check was seen on real GitHub (trial issue 148, run 51278346088): it stopped before the agent, named the id and said how to start again.

Also seen: a verified change waits for the project's own CI, which GitHub does not start for the factory's pushes. A person has to push to the branch or reopen the pull request, as the comment there says.
