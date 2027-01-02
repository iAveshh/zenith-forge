<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# Decisions

Every ruling and decision taken while building Phase 1 and 1b, in the order they were made, each with its cost if wrong. Source: the build ledger (kept outside the repository). The fixes after the final review are listed last.

## Owner decisions (before and during the build)

1. Approach C (design spec section 4): a contained per-client install (approach A) plus a learning loop in the consultant's own lab that ships improved versions; no hosted central service and no client code in the consultant's infrastructure. Phase 1 builds the client plane. Cost if wrong: rework of the delivery model.
2. The client's own API key and licences; scope is Claude Code, GitHub Copilot and Cursor. (Extended by the 2026-12-10 design, last section.) Cost if wrong: billing and licensing model change.
3. TypeScript is the proof stack (the factory and the sample app). Cost if wrong: a port of the CLI.
4. Node is installed to `~/.local` on the build machine (no system install). Cost if wrong: none for clients; build-machine setup only.
5. Cursor adapter DEFERRED (Phase 1b): its official CLI docs were unreachable, so its headless permission model is unverified; `getAdapter('cursor')` refuses. Cost if wrong: Cursor clients wait for an adapter (a small task once the owner confirms the real CLI; checklist in `docs/harness-research/cursor.md`).

## Build rulings

1. Work on branch `build/phase1` with a repo-local git identity; `main` holds docs only. Cost: rename the branch if wrong.
2. The root `vitest.config.ts` excludes `sample-app/**` (avoids the root and sample-app suites colliding). Cost: none.
3. The real `claude` JSON capture was replaced by a hand-written fixture using `total_cost_usd`, marked as not yet verified; verification is part of the owner acceptance run. Cost: `extractCost` returns null and acceptance fails loudly if the field name is wrong.
4. The acceptance runbooks are written and their code parts (acceptance check, conformance) built and tested; EXECUTING them needs owner infrastructure and is an owner action. Cost: the "proven" claim waits on the owner run.
5. `evidence verify` gets `--exclude deploy.json` so `deploy` can pre-check without `deploy.json`. Cost: a small API addition.
6. Commits carry the `Co-Authored-By` trailer of the implementing model. Cost: none.
7. After the evidence/gates tasks, an extra hardening task (gate integrity is the factory's core promise). Cost: one extra task.
8. Accept the scrubber's over-redaction of `Basic`/`Bearer` prose: it fails safe. Cost: noisier evidence text.
9. `verifyEvidence(folder, tier, gates)` keeps its signature; gates derive from `config.gates[tier]`; the real defence is governance: `factory.yaml` changes go through PR review and branch protection, CI reads `factory.yaml` from the BASE branch, the CLI derives gates from config only, CODEOWNERS covers `factory.yaml` and the workflow; `meta.json` records the gates at init and they are cross-checked. Cost: until then a PR weakening `factory.yaml` relied on human review.
10. Harness research is done by the controller, not by implementers (who may not dispatch subagents). Cost: none.
11. The Claude Code adapter installs PROJECT FILES (`.claude/skills`, `.claude/agents`, `.claude/settings.json` hooks and `advisorModel`, `CLAUDE.md` pointing at `AGENTS.md`), vendored in the client repo and reviewable in PRs, instead of a marketplace plugin. Deviation from the spec ("plugin"). Cost: no auto-update; updates arrive by re-running `factory install` as a PR.
12. Adapter `minVersion` is 2.1.300 (the documented version for the `advisorModel` setting), stricter than the spec's 2.1.260. Cost: clients on 2.1.260 to 2.1.299 must upgrade.
13. `headless()` does NOT pass `--bare` (it would skip hooks and `CLAUDE.md`); it uses `-p --output-format json --permission-mode dontAsk --allowedTools ... --max-turns ... --max-budget-usd ...`. CLI path convention: `node .factory/factory.mjs`, a bundled single-file CLI vendored by `factory install`. Cost: later tasks must honour this path.
14. `parseRun` returns `{ costUsd, raw, isError }`; an errored run never counts as a successful run. Cost: a small extension of the planned signature.
15. Hook contract: `factory hook stop` and `factory hook pre-deploy` read the hook JSON on stdin; exit 2 blocks, 0 allows (exit 1 is non-blocking and never used); `hook stop` honours `stop_hook_active` and allows the stop after 2 blocks per change, so it can never loop. Cost: an unverified hook field would weaken the Stop gate (checkpoints are re-checked elsewhere).
16. All CLI evidence writes go through `evidence write` / `writeEvidence` with secret values from the environment scrubbed; skills never write evidence ad hoc. Cost: none.
17. The CI checkout is the isolated, disposable workspace; `git worktree` is not on the allow list. Cost: no worktree isolation inside CI.
18. Evidence lives in `factory-evidence/<change-id>/` at the repository root (not under `.factory/**`, which the guardrails forbid editing, and not `evidence/`, which `.gitignore` ignored). Deviation from the spec's `evidence/<id>/`. Cost: path differs from the spec.
19. The CLI task was split into core commands and hooks/bundle/skill-text, each with its own test cycle. Cost: none.
20. The WORKFLOW records cost after every harness run (`cost record`), never the agent; `facts` derives run facts from the evidence folder. Cost: none.
21. Stale approvals: timestamp-based staleness is agent-forgeable, so the workflow removes approval labels on `synchronize` when the spec or plan evidence changed. (Superseded in part by final-fix A3, see below.) Cost: agent pushes do not trigger `synchronize`.
22. Workflow rulings: config from the DEFAULT branch; the workflow creates and checks out `factory/<change-id>`; ticket text is fetched to a file and referenced by path; no `${{ }}` inside `run:`; secrets only in the harness step env; the deploy job runs on the PR branch in the protected environment (staging semantics; post-merge production is out of scope); a schedule trigger runs only the health job; adapters gain `ciSetup`. Cost: Phase 1 deploys before merge.
23. The workflow never deletes or rewrites any ref except the run's own `refs/heads/factory/<id>`; every other suspicious ref is REPORT-ONLY (fail plus a comment); a failed post-run `ls-remote` fails closed. Cost: a stray agent branch stays on origin until a human deletes it.
24. The third-party registry was built before the installer, so the installer pins from `third-party.json`. Cost: none.
25. The acceptance runbook round 2 was accepted without a third re-review because a new lint guards the previously missed class (uncovered unverified items). Cost: a wrong runbook command surfaces at execution.
26. Copilot adapter: no hooks shipped (payload shape unverified), no `--trust-folder`, no cost reporting (`{costUsd:0, reported:false}`), `harnessVersion` required, `ciSetup` as a function of the config, and the Copilot customisation paths protected for every harness. Cost: weaker posture than Claude Code; the guard is the enforcement.
27. Final review: ONE fix wave by ONE fixer with designs decided by the controller, then ONE scoped re-review; no second wave; residual findings surface to the owner. Cost: the size of the wave; anything unfinished is reported, not hidden.

## Final-review fix decisions (designs decided by the controller)

- A1: effective tier = max(`meta.json`, trusted classify of the PR's paths and labels and the issue's labels), every iteration; raise-only `evidence raise-tier`. Cost: a label removed by a human no longer lowers the tier (raise-only by design).
- A2: the agent may run the configured test/build/install commands; the trusted `run-tests` produces the authoritative test evidence with a minimal environment; `deps` installs with no secrets. Cost: install scripts and tests run repository code (documented; not a sandbox).
- A3: the trusted workflow persists evidence (fresh repo, lease push) and uploads it as an artifact; spec/plan timestamps come from these trusted commits; own-branch history rewrites are violations. Cost: one extra commit per run.
- A4: `reviewers` config, `await-review` stage, `factory-ship` deleted (its duties are trusted workflow code). Cost: high tier needs a configured reviewer and a `/factory` comment after the review.
- A5: the agent may call only `evidence write/verify` and `checkpoint record/check`; `deploy` needs `FACTORY_DEPLOY_ALLOWED=1` (trusted deploy step only) and gets only `deploy.secrets`; evidence files are documented as records, not gates. Cost: none.
- A6: approvals ignore any `[bot]` login and need write, maintain or admin permission (failed lookup: not an approver). Cost: one API call per approver per run.

## Second fix wave (owner-authorised; designs per the wave-2 brief)

- E: the trusted `run-tests` runs after every build/verify run regardless of the agent's exit status (agent copies deleted first, a missing result recorded as failed, only trusted results persisted) and again in the deploy step immediately before the deploy, refusing on failure. Cost: one more test run per deploy.
- D: untrusted code inside a step (install, agent, tests, deploy command) is bracketed by a snapshot/restore of the step's runner command files; `deps` runs in its own killed session without the runner-file variables; every `run:` step uses `shell: env -u BASH_ENV -u ENV bash --noprofile --norc -eo pipefail {0}`. Cost: a daemon escaping the session can still write a later step's file (documented).
- I-1 (fix round 1): any failure after an agent run and before its evidence is persisted (persist failure, an uncontained run, or any exit while a run is pending via the EXIT trap) rewinds the own `factory/<id>` branch to its pre-run tip. Cost: the work of a failed run is lost on the remote (it is still in the logs and artifact).
- I-2 (fix round 1): trusted tools pinned in the config step (absolute gh/git/node, sha256, trusted PATH with system directories first, no ~/.local/bin); every later step resets PATH and checks the hashes. Same-UID code with passwordless sudo can still replace system binaries within the job (documented; only a separate user, container or job closes it). Cost: a hash pass over three binaries per step.
- B: chosen design is clean tree plus SHA check plus record (not dropping the deploy agent): predeploy outputs the verified tip, the tree is rewritten from the authenticated tip after the deploy agent, `deps` moved after the agent in the deploy job, and `deploy --commit` records the SHA. Cost: evidence-only commits after the verified tip are allowed; ignored files created by `deps`/tests are not inspected.
- C: persist trailers name remote evidence changes too; symlinked/non-regular/oversized spec/plan fail persist and fail `evidence_times`; a symlinked evidence folder fails persist. Cost: a legitimately huge spec/plan (over 5 MiB) stops the factory.
- A: the trusted test run is documented as a quality control, not a security gate; `/proc` token exposure, surviving daemons and `deploy.secrets` reaching agent-authored code are documented residuals.
- Minor: an approval in the same second as the trusted spec/plan timestamp is stale (strict comparison); the pipeline test's approval clock is deterministic.
- M-1 (fix round 1): the deploy job's work-tree restore drops the workspace index before cleaning, and a trusted `restore` step checks that no untracked OR ignored file is left before `deps`. Cost: one extra step.
- I-1 (fix round 2): a run stays pending until the remote is provably covered (unchanged, or tip == the commit persist created; persist commits whenever the remote moved); no enumeration of failure paths. A missing evidence folder fails persist. Cost: an extra (possibly empty-trailer) evidence commit after agent pushes that changed no evidence.
- I-2 (fix round 2): gh/git/node are re-hashed before their next use after every untrusted execution inside a step. Cost: one sha256 pass per tool after each untrusted run; a concurrent daemon and sudo remain residuals.
- N-1 (fix round 2): a rewind names the commits it drops; a persist lease lost to a concurrent push is never forced over (approval labels removed instead), and a failed rewind removes the approval labels. Choice when the goals conflict: fail closed on approval freshness rather than delete commits. Cost: a human push racing a run costs a re-approval.
- m-1 (fix round 3): a lost persist lease is retried on top of the new tip (never forcing), so a trusted commit covers the racing push; if every attempt loses, or a rewind fails, the run records a durable revocation (a workflow comment with `<!-- factory:revoke-approvals -->` that `facts --pr` honours) besides trying to remove the labels, and the comment says what happened to the labels. Cost: one extra comments API read per `facts --pr`; a comments read failure stops the job.

## Third fix wave (owner-authorised; designs per the wave-3 brief)

- Verified code: "verified" now means a commit's code, not evidence files. CODE SIG = sha256 of a commit's `ls-tree -r -z` records outside `factory-evidence/`. (1) `deploy_tree_ok` refuses a tip whose protected paths differ from `BASE_SHA`, agent step or not. (2) Persist commits carry `Factory-Verified-Code: <codesig|none>`; only a `verify` run whose trusted tests passed on a work tree equal to the pushed code records a signature (chosen: verify only, because `review.md` is produced there; `build` records `none`, other stages carry the record forward while the code is unchanged); `verified` needs the newest trailer to equal the tip's CODE SIG, else the next stage is `verify` again. (3) The run job outputs the verified CODE SIG; the deploy job refuses any other code. (4) High tier: an approval counts only for a review `commit_id` with the tip's CODE SIG. Cost: a human code push after verify costs a re-verification (and, high tier, a new approval); a protected-file change on the default branch needs the factory branch updated before deploy; one REST reviews read and a CODE SIG per review commit per iteration. Honest limit: the trailer is a record that anyone with push access (or code holding the job token) can forge, so it is not a boundary against them: for low/medium only the environment approval is (the run-job output only pins the code between the run job and the deploy job, and a trailer forged before the run job makes the run job output that code); for high tier also the review bound to the reviewed `commit_id`.
- Wave 3 fix round 1, I-1: the whole `factory-evidence/` folder is hidden (moved into a mode-000 directory under `$RUNNER_TEMP`) while the trusted tests, the deploy command and the dependency install run; the CLI writes its outputs into a fresh output directory and the deploy is split into `deploy --check-only` (on the real folder) and `deploy --checked` (no evidence read). Chosen over narrowing the CODE SIG exclusion because the records must stay changeable after verification. Cost: a project whose build or deploy legitimately reads `factory-evidence/` no longer can; same-UID code that deliberately searches `$RUNNER_TEMP` or reads `.git` objects is a documented residual.
- Wave 3 fix round 1, I-2: the trusted tests of build and verify run on the pushed code (tracked files rewritten from the remote tip, untracked non-ignored files removed, dependencies kept); discarded files are named in a PR comment, and an unrecorded verification comments why. Cost: unpushed agent work is discarded (the comment says so).
- Wave 3 fix round 1, M-3: when the protected paths of the factory branch differ from the default branch, the run job does not announce stage deploy, and every refusal tells the user to merge the default branch. Cost: one protected-path diff per deploy-stage iteration.
- Wave 3 fix round 1, M-5: `facts` fails closed without the workflow's flags: no `--code-verified yes` means not verified, and with `--pr` no `--review-commits` means no approval counts. Cost: a manual `facts` call must pass them.
- Wave 3 fix round 1, M-6: a stale-commit approval is ignored, so it does not clear the same reviewer's earlier changes-requested. Cost: a reviewer who requested changes must approve the CURRENT code to lift the block.
- Wave 3 fix round 2, I-1: the CODE SIG excludes only the known record files (regular, non-executable, directly in `factory-evidence/<id>/`); everything else under `factory-evidence/` is signed, and a tree with a symlink into or inside `factory-evidence/` is never recorded as verified and never deployed. The hiding stays as defence in depth. Cost: a project cannot keep its own files or symlinks there; a deliberate in-code read of a record file is a review-time residual. N-1/N-2: a planted, non-removable folder fails the step closed (`mv -T` everywhere), and a failed hide never removes the live folder.

## Sign-in options and deploy approval (2026-12-10)

Design: `docs/superpowers/specs/2026-12-10-any-provider-any-harness-design.md`, which replaces "the client's own API key" (owner decision 2 above). Only its build step 1 is done.

Owner decisions:

- Harness and sign-in are separate settings; one adapter per harness. A model proxy and OpenCode-only were rejected. Cost if wrong: three harnesses to test and secure.
- Members' personal licences are to be used on their own machines, not stored per member in GitHub (not built yet). Cost if wrong: a local-run command nobody wants.
- `deploy.approval: label` for plans without required reviewers, knowing it is weaker than a protected environment. Cost if wrong: a deploy approved by something other than the intended person.

Build rulings:

- `agents` has exactly one entry until fallback is built; the old `harness:`/`harnessVersion:` keys still work. Cost: a config change later.
- Legacy `harness: cursor` is still accepted by the schema and refused by `getAdapter`. Cost: an odd placeholder sign-in value.
- The agent `secret` may not be a reserved GitHub, Actions, runner or loader name, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` or `COPILOT_GITHUB_TOKEN` (`OPENROUTER_API_KEY` is accepted, meant for a `baseUrl` that is OpenRouter), and no agent secret may be in `deploy.secrets`: otherwise a credential could be sent to a third-party endpoint or to the deploy command. Cost: a rejected exotic name; configs that did list it now fail.
- The harness step refuses an empty agent secret. Cost: none.
- A deploy approval label needs a verification time to post-date; without one it never counts, and a revocation alone creates none. Cost: a failed read means waiting.
- A `Factory-Verified-Code` line pushed during a run, or a range that cannot be read, makes the run record no verification. Cost: a rare extra verify run.
- The await-deploy-approval comment is posted per code and verification time, not once per change. Cost: more comments.
- `environment` mode refuses unless required reviewers are confirmed (`deploy-gate`), and the environment the job was rendered with must equal `deploy.environment`. Cost: plans without reviewers must opt into `label`; a rename needs a re-install; if the job token cannot read the rules (unverified), every deploy in this mode is refused.


## OpenCode support removed (2026-12-16)

Owner decision:

- The factory no longer supports OpenCode, in CI or in local runs. Only Claude Code and Copilot remain; Cursor stays deferred. Reason: the OpenCode CI workflow had reached 495 KB of GitHub's 500 KB limit (Claude Code and Copilot were at about 376 KB), and the owner chose to drop OpenCode rather than shrink it. Cost if wrong: re-adding an adapter, its self-test (D7) and its runbook later; the code is in git history before this change.

Build rulings:

- A `factory.yaml` that names `opencode` (as `harness`, in `agents` or in `localHarnesses`), `install --harness opencode` and `factory run --harness opencode` fail with "OpenCode support was removed (2026-12-16); use claude-code or copilot", not a list of allowed values. Cost: none.
- `.opencode/`, `opencode.json` and `opencode.jsonc` stay protected (workflow guard, local run, CODEOWNERS), because a member may still have OpenCode installed locally and it would read them. Cost: none.
- The install neither updates nor deletes those files over an earlier OpenCode install: it warns, and a person deletes them in a reviewed commit. They may hold a client's own changes. Cost: a stale file until someone deletes it.
- Kept although OpenCode added them, because Claude Code and Copilot also pass through them: the `factory-work/` folder, the credential redaction by `FACTORY_CREDENTIAL_ENV`, and the agent action report's `tool_use`/`part` reading (Copilot's output schema is unverified, `cp-jsonl-schema`). Removed: the output check's retry exemption, which only OpenCode's adapter used. The Claude Code and Copilot workflows render byte for byte as before.
- History stays: `docs/harness-research/opencode.md`, `acceptance/phase1c.md` (rows marked "removed with OpenCode support") and `acceptance/phase1c-results.md`.

## 2026-12-19: one queue per change, and `pre-deploy` before the approval

Decided by the agent while the owner was away (owner: "finish whatever is pending take your decisions"); found in the CI agent trial.

- Every event of a change queues under its change id. A small `gate` job finds the id, and the `run` and `deploy` jobs share the group `factory/<id>` with `queue: max`. Before, a comment run was keyed on the pull request number and could run beside a push run of the same change: each took the other's commits for tampering and rewound them (trial PR 57). Alternatives: keying everything on the pull request number (the run started by the ticket label has none yet), or waiting inside the job (two runs can both see a free slot). Cost if wrong: a few seconds and one small job more per event; a GitHub Enterprise Server without `queue: max` refuses the workflow.
- CI records `pre-deploy` in the verify stage, as local runs do. Before, the deploy job's agent recorded it, so evidence was pushed between a reviewer's approval and the deploy; with "dismiss stale approvals" on, GitHub then dropped the approval and the deploy refused (trial PR 60). The deploy job's agent stays as the fallback when the record is missing. Cost if wrong: one more checkpoint for a change that is never deployed.
- Known limit: the deploy writes `deploy.json` to the branch, so with "dismiss stale approvals" on, the merge needs one more approval after the deploy.

## 2026-12-19: who may start a run (Q4)

Asked by the owner (the quality must-haves plan, Task 1).

- Only a person with write, maintain or admin access starts a run with the `factory` label. Before, anyone who could label an issue (the triage role) could start the agent, which costs money and runs repository code. The check runs in `resolve`, first for an `issues` event, through the trusted CLI (`ticket starter`) with the same rule as approval labels. A failed lookup or a failed CLI stops the run with one comment (fail closed). Alternatives: a check in the `gate` job (it has no CLI and runs on every event), or `author_association` from the event (MEMBER is not write access). Cost if wrong: a person with write access whose lookup fails must add the label again.
- Known limits: the `gate` job queues the event before the check, so such a label still takes a place in the change's queue; a custom organisation role based on write is refused, as for approvals.

## 2026-12-19: the AI reviewer is on by default where the harness can run it

Decided by the owner ("ai reviewer will be on"). Replaces "off by default" of the AI reviewer design (2026-12-16).

- When `factory.yaml` does not set `aiReview.enabled`, the reviewer is on if every harness it would run on can run it, else off. Those harnesses are the CI agent's and every local harness (`reviewerHarnesses` in `src/config/schema.ts`); the ones that can run it are `REVIEWER_HARNESSES` (Claude Code only). So Claude Code alone: on. Copilot as the CI agent or as a local harness: off. No harness at all: off. An explicit `true` or `false` always wins; an explicit `true` with Copilot is still refused by `validate-config`.
- The value is worked out when the config is parsed, so every reader of the same factory version (CI render, CLI, local runs, installer, status app) sees the same value. Across versions it can differ: each copy of the schema has its own default. A new status app reading a Claude Code repository that has not re-installed (no `aiReview` key) shows the reviewer as on while that repository's workflow runs without it; an old status app against a new install shows it as off. The status card is right once the repository has re-installed and the status app is the same version. Setting `aiReview.enabled` explicitly removes the doubt.
- The installer writes the value into a new `factory.yaml` with a comment (`true` for Claude Code, `false` for Copilot).
- No switch per tier.
- Cost if wrong: an existing Claude Code install without the key gets the reviewer on its next install: more agent runs (cost) per change, a `workflow_dispatch` trigger and the restart job. Set `aiReview.enabled: false` to keep it off.
- Changes in flight when updating a Claude Code install without the key: the commands fingerprint changes with no edit to `factory.yaml`, so a run of the old workflow with the new CLI stops at the commands check (fails closed). With the new workflow, a change that is verified but not yet deployed gets `ai-review` next, and a high-tier review approval or a `factory:deploy-approved` label given before then counts only after the green AI review record, so people may need to approve again. Before updating: let runs finish, approve or cancel waiting deploys, then re-install; set `aiReview.enabled: false` first to keep the reviewer off.
- Not yet seen on real GitHub with the new default.

## 2026-12-20: a person's `/dismiss` of an AI reviewer finding

An Opus agent decided these points on 2026-12-20, because the owner asked for that where they left no comment. The full list of nine decisions is at the top of `docs/superpowers/specs/2026-12-20-ai-reviewer-dismiss-design.md`.

- A dismissal survives code changes. Cost if wrong: a later real problem at the same place needs the reviewer to raise a new finding.
- With a CI agent a `/dismiss` run only reads and records dismissals and never starts an agent stage; in local mode it goes through the loop. Cost if wrong: a dismissal that turns the review green does not move the change on by itself; a person comments `/factory`, and until then nothing new says what the change waits for.
- A dismissal cannot be taken back (no `/undismiss`). Cost if wrong: `/factory fix` is the way to have the problem looked at again.

## 2026-12-20: AI reviewer round 2 (lows, a reviewer model per level, the second look)

Design `docs/superpowers/specs/2026-12-20-ai-reviewer-round2-design.md`, plan `docs/superpowers/plans/2026-12-20-ai-reviewer-round2.md`. Built, tested offline only, not run on real GitHub.

Owner decisions on 2026-12-20:

- Lows: "sure middle it is." A low the builder replied to is closed by the reply; the reviewer cannot keep it open. Cost if wrong: a thin reason can close a nit; a real defect has to be raised as a new medium or high.
- Reviewer model: "there should be an option to choose the reviewer model for each review type - low effort review, medium/balanced effort review and max effort review". Done as `aiReview.level` and `aiReview.levels.<level>.model`. Cost if wrong: none while unset.
- Second look: "add an option in the factory settings, defaults to off". Done as `aiReview.secondLook`. Cost if wrong: when it is on, one more agent run in each round that has a new high or medium finding.
- Owner rule for all threads: plan with Fable 5.2, build with Sonnet, review and validate with Opus.

An Opus validator decided the 14 points the owner's words do not settle, because the owner asked for that where they left no comment (the table is in the round 2 design, "Decisions (Opus validator, 2026-12-20)"). Twelve keep the planner's default; two changed (2 and 5).

1. A low closes at the next `review answers`, not at the next reviewer round. A reply-only fix then needs no reviewer round.
2. Changed: no matching of a new low to a replied one. A new low is open, whatever its file and title. Cost if wrong: the same nit under a new id needs a new reply; the five-round backstop limits a loop.
3. The reviewer may escalate a replied low only as a new medium or high with a new id, never by reopening the old id.
4. `closedBy` stays `'reply'`.
5. Changed: choosing the level by risk tier (`levelByTier`) is dropped. `aiReview.level` alone. It waits for the owner's word.
6. Model only, no effort value (an effort value needs `src/harness/*`).
7. `low` does nothing beyond its model: one pass, as `balanced`.
8. The level line in the review is shown only when a level setting is used.
9. The second look uses the review's level for its model; `secondLook.level` overrides.
10. A finding with a `criterion` is not a candidate for the second look.
11. The reviewer may reopen a not-confirmed finding once, with the same id.
12. The second look's output file is `factory-work/review/data/second-look.json`, inside the reviewer's existing write paths.
13. The second look's limits: 20 candidates, 600 seconds, 60 turns, 5 USD. Guesses until a first real run.
14. The app is stopped before the second look.

Also taken from the validator: the second look's cost is recorded after the tamper check; a factory-computed finding is never closed by a reply; `level` and `model` are in the record only when a level setting is used; only the `{ "verdicts": [...] }` shape is read; the reviewer-on workflow is pinned in its own commit before round 2.

## 2026-12-21: AI reviewer round 3 (factory findings, `/decide` only, level by tier, a known-bug set)

Design `docs/superpowers/specs/2026-12-21-ai-reviewer-round3-design.md`, plan `docs/superpowers/plans/2026-12-21-ai-reviewer-round3.md`. Built, tested offline only. Nothing of it has run on real GitHub or with a paid agent, except the free comment-time check (`docs/status.md`). The owner said "go ahead" on 2026-12-21 to the four items below. The builder disputing a high or medium still waits (decided 2026-12-21): it waits for the known-bug figures.

- **A. The four factory findings (SC1).** `e2e-app-start`, `e2e-port-in-use`, `e2e-install-failed` and `reviewer-changed-files` are opened and closed by trusted code alone, from the facts of the round. Cost if wrong: a round that wrongly says the app did not start, or that files changed, is not green until a person runs the reviewer again. Whether the app started is taken from the trusted command's own output, not from a file the change's code can delete.
- **B. Only `/decide` answers a decision; an edited comment is refused.** A plain reply no longer answers a decision: write `/decide`, and do not edit the comment; write a new one. An edited `/decide`, `/factory revise` or `/factory fix` is refused. Cost if wrong: a person who answers with a plain reply gets a short note and must write the answer again. A person who edits a typo must write it again.
- **C. `aiReview.levelByTier`.** The review level follows the risk tier (the owner's earlier ask, dropped from round 2 only because it was not yet asked for). Cost if wrong: a risky change in a path the rules call low gets the low level. Setting or removing it needs a fresh install.
- **D. A known-bug set for the reviewer.** Built and tested with a fake reviewer. Running it with a real model is a separate step.

**Owner decision of 2026-12-21 on cost.** The owner said: "dont worry about cost, use claude API as well as licence.. both should be tested and work properly e2e". This lifts the 40 USD cap on trial API spend (handoff, section 8) for the AI reviewer's first real runs and the passes of the known-bug set. An explicit ceiling (`REVIEW_BENCH_CEILING_USD`) is still required for every pass, and the expected cost is still said before a run. Both ways of paying are to be tested end to end: the API key (`ANTHROPIC_API_KEY`, as in CI) and the licence (`CLAUDE_CODE_OAUTH_TOKEN`, as in a local run). Cost if wrong: money spent, up to the ceiling of a pass.

**An Opus validator decided the 25 points** the owner's words do not settle (the table is at the end of the design, "Decided (Opus, 2026-12-21)"). One line each:

1. A call of `review record` without the facts opens and closes nothing, and a file with one of the four ids stops it.
2. Only `reviewer-changed-files` is reviewer-owed.
3. The start finding's id and body come from the trusted step; the title, severity and file are fixed in code.
4. A local round carries its facts in a `factory` object of `review-findings.json`; a file without it is refused.
5. The fingerprint gets no new part for A (the install writes the CLI and the workflow together).
6. The id may be left out in a thread reply; the thread's own id is dropped; another decision's id is refused with a pointer.
7. `/decide <id> <answer>` as an issue comment works for a decision posted in a thread too.
8. Notes for refused comments, with the access lookup read strictly and the read stopping at a failed lookup; the "unknown decision" note only for comments after the latest record; a comment with a factory marker is never an answer.
9. A recorded answer is replaced only by a later one.
10. An edited `/factory revise` or `/factory fix` is refused once; nothing else is checked.
11. Edited review replies: REST `updated_at`, after a free check on the trial repository. The check found that a reply sent through a pending review gets `updated_at` equal to the review's `submitted_at`, so that counts as unedited too.
12. A comment with no `updated_at` counts as edited.
13. An empty `levelByTier: {}` counts as set.
14. The tier is not recorded and not shown.
15. The second look's level is `secondLook.level`, else the level of the change.
16. A local run uses the tier it computes; CI records its own.
17. The known-bug set lives in this repository, `test/bench/review/set/`, synthetic.
18. A case runs the reviewer step built from the trusted functions, with no GitHub.
19. Matching by file, line region and keywords; no LLM judge; near misses are listed.
20. The key is hidden by a `PATH` with no entry inside the checkout, a neutral temp folder and neutral commit messages; the same-user limit is accepted.
21. A paid pass may run on any machine with `REVIEW_BENCH_PAID=1`; a cloud container is preferred to the owner's laptop.
22. The runner gives each case the trusted test results (changed from the first draft).
23. Money per run: the shared wrapper's 1 USD share; look again after the pilot.
24. Counts only, no percent sign; both numbers in the JSON.
25. The cases are tier `low` with no app.

Round 2's decision 5 (level by tier dropped) is replaced by C above.

## 2026-12-21: first real figures of the known-bug set; the builder dispute is not built now

Claude decided this on 2026-12-21 under the owner's "you decide". Figures: `acceptance/review-bench-results.md`.

- **The builder disputing a high or medium finding is not built now.** The first full pass (API key, `claude-sonnet-5-5`, `balanced`, 75 runs) showed no false alarm to dispute: 0 high and 0 medium on 15 clean runs, and the judge found 0 "not" among 109 findings. A person's `/dismiss` already closes a wrong finding. A dispute would give the builder agent more rights. Revisit when a harder set or real trial runs show false alarms. Cost if wrong: a wrong high or medium waits for a person's `/dismiss`, and until then the change is held; if false alarms are common on real changes, that wait repeats on each of them.
- **Only confirmed figures count.** Keyword grading ran well below the judged figure (14 of 20 against 20 of 20). Cost if wrong: none for the product; a figure quoted by words would understate the reviewer.
- **Next for the set:** harder cases (multi-file, subtle, larger diffs), a pass for each level and with second look on, and the licence pass. Cost if wrong: until then the set cannot tell levels or models apart (a ceiling).

## 2026-12-21: harder cases join the set as a tier

Claude decided this on 2026-12-21 under the owner's "go ahead" (option A). Plan: `docs/superpowers/plans/2026-12-21-ai-reviewer-harder-cases.md`. The same set, version 4, with a hard tier; figures per tier. The full pass ceiling is 125 USD (123 runs), the hard pass 48 USD (48 runs).

1. **Same set, version 4, field `tier`.** Cost if wrong: the old figures could not be compared with new ones; the old 25 cases are byte for byte the same, so this is low.
2. **Per-case `base.patch`, not a bigger app.** Cost if wrong: a few cases carry more patch text; a bigger app would have changed every old run.
3. **Proofs are files of the set.** Cost if wrong: a wrong proof wastes a paid pass; an Opus agent checks each one first.
4. **Hard limits** (260 changed lines, `base.patch` at most 150). Cost if wrong: a case may be too large for a fair read; the proof step would show it.
5. **Workflow labels and ceilings** (`review-bench-hard` 48 USD; `review-bench-full` 125 USD). Cost if wrong: a pass can cost up to its ceiling; the expected cost is much lower (5 to 10 USD for the hard pass).
6. **The low-tier warning is a warning only.** Cost if wrong: an owner who sets `levelByTier.low` may not see it apply; the tier rules are not changed.

Seen 2026-12-21: still at the ceiling for Sonnet 5.5 at balanced (first hard pass, 12 of 12 confirmed in every repeat, 3.90 USD); builder dispute stays not built (still no false alarms).

## 2026-12-21: more outside-the-diff cases (set version 5)

Claude decided this on 2026-12-21 under the owner's standing "go ahead". Plan: `docs/superpowers/plans/2026-12-21-ai-reviewer-outside-diff-cases.md`. Set version 5 adds 10 outside-the-diff cases (c42 to c51) to see whether the Haiku/Sonnet gap seen on c26 and c27 is real. 5 repeats; ceilings 78 USD (hard label), 155 USD (full label), 130 USD for each by-hand pass of 130 runs.

1. **No new hardness value; the distance grade lives in the plan and the results file.** Cost if wrong: `case.json` cannot be filtered by distance; the table has to be read by hand.
2. **Set version 5, one task for counts and hash.** Cost if wrong: figures of version 4 are not comparable with version 5 as a whole; the old 41 cases are byte for byte the same, so per-case figures still are.
3. **Ceilings follow the case count at 1 USD a run (78 and 155).** Cost if wrong: a pass can cost up to its ceiling; the expected cost is about 10 USD for Sonnet and 1 USD for Haiku.
4. **Model and tokens kept per trial (`modelUsage`, names and counts only).** Cost if wrong: a trial file holds a model name the pattern lets through; the pattern is strict and a credential is redacted.
5. **Paid runs by hand, 5 repeats, one setting at a time.** Cost if wrong: 5 repeats are still weak evidence for a gap of a few runs; if both settings find every bug, the cases did not separate them.
6. **c47 and c51 share one change; c50 is c26's change on its own base.** Cost if wrong: the twins may differ in more than the unchanged reader (c50's base already has `nameKey`, so its change is not c26's byte for byte); a gap between a bug case and its twin is then not purely the reader.

Seen 2026-12-21: Haiku 5.5 at `low` (run 50887886022, 1.12 USD): confirmed 96 of 100 bug runs, only 2 of 20 cases differ from Sonnet, so no real difference is shown. The set does not separate the two settings. Sonnet 5.6 at `balanced` (run 50913773400, 16.76 USD): confirmed 100 of 100 bug runs; 7 of 30 clean runs have a high or medium finding (true, but rated too high), and it rates more side findings high (50 against 2 for Sonnet 5.5). Most of those follow the review skill's own rule (a pull-request line that names the wrong test is high), which Sonnet 5.5 mostly rated medium. Next: decide if that rule stays high, and fix four small case faults (`acceptance/review-bench-results.md`, "Next").

## 2026-12-21: the factory's models are Sonnet 5.6 and Haiku 5.5

Owner decision of 2026-12-21: Sonnet 5.6 (`claude-sonnet-5-6`) and Haiku 5.5 (`claude-haiku-5-5`). Merged (factory PR 22, 2026-12-21).

1. **The Claude Code pin is 2.1.354** (was 2.1.319): the first release whose changelog and binary list Sonnet 5.6. The minimum version stays 2.1.300; a member who uses Sonnet 5.6 in a local run needs 2.1.354 or later.
2. **Past figures keep the model they were measured on.** Results and evidence so far stay labelled Sonnet 5.5. The review bench's default model is `claude-sonnet-5-6` since factory PR 21. It reads the Claude Code pin from the source, so its later runs use 2.1.354 and differ from old figures in that too.
3. **Clients still choose any model.** The factory forces none.
4. **Effort.** The default effort is medium on Sonnet 5.6 where Sonnet 5.5 used high. The factory sets no effort, so cost and depth can differ from old figures.

## 2026-12-21: network limits, the agent as `factory-agent` and the report (Tasks 13 and 14)

Made by the builder where the plan did not decide; each is the most conservative choice and open for the owner to change.

1. The agent gets its own proxy port (8898) and a list fixed in code: the model provider, `github.com`, `api.github.com`. There is no `agent` key in `factory.yaml` (the plan's rule), so a repository cannot widen it. Cost: a client whose agent needs another host (a package registry in an agent's own shell, a documentation site) fails that call until the owner adds a key later.
2. Claude Code's telemetry host (`http-intake.logs.us5.datadoghq.com`, seen in row N13) is NOT on the agent's list. Refusing it is harmless (the call succeeds without it) and every refused telemetry call shows in the facts as an `agent` call. Allowing it would send usage data to a third party from the client's runner. To change it: add the host to `agentHosts` in `src/net/hosts.ts` and re-render.
3. In enforce mode every other call of the agent is refused by the firewall (loopback is open, as for `factory-code`). The plan said "the agent's network stays open in version 1"; the task asked for model traffic through the proxy only, so this follows the task. A tool of the agent that ignores `HTTPS_PROXY` has no route and fails (Node's `fetch`, row N5).
4. The reviewer's run (stage `ai-review`) and the second look keep running as the runner's user (see the Task 15 entry below).
5. A new Claude Code install writes `network: { mode: report }` (the owner's approved default); a Copilot install writes no `network` key; a re-install never touches it.
6. A failed network report records the run as unknown (`--unknown`), and if that fails the record is removed: never a count that is not true. The text of the unknown line changed to `Network: unknown (a run's log could not be read in full)`.
7. The first `deps` run of a change with no evidence folder yet is not recorded in `network.json` (no folder is made for it).

## 2026-12-21: Task 15 (the app under AI review) reverted after review

Commit ec816ae ran the app and `aiReview.e2e.command` as `factory-code`; an Opus review found that the app could get back to the runner's user (git `safe.directory=*` for the reviewer on a tree owned by `factory-code`, and the review CLI writing through links the app planted). It was reverted (fe34d83): the app under review runs as the runner's user and is not limited.

Redesign: the next entry.

## 2026-12-21: the app under AI review runs in its own copy of the tree (Task 15, second try)

Plan `docs/superpowers/plans/2026-12-22-app-under-review-sandbox.md`. Built offline. Rows N15 (re-run), N20 and N22 to N26 of `acceptance/network-limits.md` passed on a real runner (2026-12-22; N25 written down, no new finding); N21 failed in part first (the app could list and read the run's folder under `RUNNER_TEMP`), and passed on its re-run after the fix (422f457). With `network.mode` `report` or `enforce`, `aiReview.e2e.start` and `aiReview.e2e.command` run as `factory-code` in that copy. In `enforce` it has loopback only; `report` refuses no host (calls outside the list are only recorded).

1. No hand-over and no `safe.directory`: the work tree never changes owner for the review.
2. The copy is a `tar` pipe (the runner's user reads, `factory-code` unpacks into its own home), without `./.git` and `./factory-work`. No root. Cost if wrong: an app that needs `.git` (a version from `git describe`) does not start and gives the `e2e-app-start` finding.
3. A file with more than one hard link that the take-back skipped gets a new inode before the app starts (`factory net own`), and the tree is then checked: nothing in it is another account's or writable by group or others.
4. `.git/config` is put back before the reviewer. Also, in every render, `guard_before` now puts back a `.git/config` that differs from the start of the step (a new file moved over it, with a warning; the run goes on). Before, only `guard_after` compared it. A difference at that point could not have been legitimate: `guard_after` already failed on it. A later security review found that this was not enough: `factory-code` owns the whole tree, `.git` included, during `deps` and the trusted runs, and the next step read its "snapshot" from the file the account had written (a `filter` there plus a nested `.gitattributes` runs as the runner's user). So, with the limit on, the set-up step keeps `.git/config` and the default-branch commit in `$RUNNER_TEMP/factory-gitcfg` (mode 700, the runner's user's) before any code of the pull request runs; every later step takes those two and the origin URL from that copy and puts `.git/config` back when it starts; every take-back of the tree (`net_take`) puts it back and removes git's side files before any git command of the runner's user; a `.git` that is no longer the work tree's own folder stops the step; and `guard_after` treats a link there as a change and replaces the file instead of writing through it. Cost: a change to `.git/config` that an install or test script makes on purpose (a hooks path, for example) does not survive the run. With the limit off nothing of this applies, and none is claimed: the install and the tests run as the runner's user, so they are already code as that user. The deploy command is not limited either way.
5. The reviewer's browser goes through the code proxy port, whose list is empty (WebSocket included, seen offline with Playwright 1.63.0 and 1.65.2). Loopback stays direct.
6. `review e2e stop` stays pid-only; with the limit on the shell stops the app by account and no pid file is written.
7. With the limit off, and in local runs, nothing of this runs.
8. Builder: the copy is removed through `find` (folders without write permission are opened first), not a bare `rm -rf`: the protected paths are read-only when the copy is made, so the next review of the same job could not have removed it.
9. Builder: the step stops if `.git` of the work tree is a link or not a folder (`factory net own` does not follow links, so a `.git` that leads into the account's home would pass its check).

What stays open: loopback is open to the app (every port the runner's user listens on, row N25); the app's pages and answers still reach the reviewer as text (prompt injection is unchanged); an ignored link in the work tree that leads to a place the account can write (for example under `/tmp`) is not looked for; the reviewer stays the runner's user, with `sudo`.

## 2026-12-22: network limits, nested repositories and submodules

A security review found that git, run by the runner's user, looks into a nested repository named by a gitlink and runs that repository's filters and `core.fsmonitor`. With the limit on: a gitlink on the branch is refused (submodules are not supported), every nested `.git` and `.git/modules` are removed at each take-back and step start, `.git/index` is rebuilt, `.git/logs` is removed by `scrub_git`, `diff-files` gets `--ignore-submodules=all` (`diff.ignoreSubmodules` has no effect on it or on `git add`, git 2.43), and `tgit` / `fgit` never fetch into submodules (also with the limit off). Cost if wrong: a client with submodules must keep `network.mode: off`; a dependency that needs its nested `.git` at test time breaks. A later review added: `scrub_git` opens closed folders in `.git` first, removes `FETCH_HEAD` and every link in `.git`, and stops the step when something cannot be removed or made (also with the limit off); with the limit on the reviewer's git has `safe.bareRepository=explicit`, with or without an app under review.

## 2026-12-22: network limits, the run's folders are closed to the accounts (row N21)

With the limit on, `$RUNNER_TEMP/factory-runs` is made mode 700 by the shared prelude of every trusted step, and the review folder (`review-<n>`) mode 700 where it is made. Everything in them (the reviewer's command line and prompt, the review log, the agents' results) is read by the runner's user only: the app's log is written through a handle the CLI opens, and the evidence artifact comes from another folder. Files keep the default mode (a closed folder is enough, and a umask would also change files of the work tree). With the limit off nothing changes. Cost if wrong: a step that reads these files as another account fails with `Permission denied`.

## 2026-12-21: fitting into a project's own `.github` folder

Owner decision of 2026-12-21: first stop the install from breaking a project's own files, then read `.github` and suggest settings; no starter files. The rest was decided by Claude the same day under the owner's "decide for yourself". Plan: `docs/superpowers/plans/2026-12-21-github-files.md`.

1. **Suggestions are printed, never written.** Cost if wrong: a person pastes a few lines by hand.
2. **The managed CODEOWNERS block goes into the file GitHub already reads.** Before, a new `.github/CODEOWNERS` silently switched off a client's `CODEOWNERS` in the root or `docs/`.
3. **A symlinked `CODEOWNERS` is not written; the install goes on with a warning.** Cost if wrong: the owner rules are missing until a person adds them; the workflow guard still protects the paths.
4. **A version bump of the factory's three actions is not a local edit, and a pinned SHA is kept without `--pins`.** A tag can be moved, so it never replaces a SHA silently. Cost if wrong: an older SHA stays until `--pins` is passed. Note (2026-12-22): the install now ships reviewed SHAs, so this holds only for a team's own pins; `--pins shipped` drops them.
5. **13 more protected paths** (`.github/scripts/`, and the Renovate, zizmor and actionlint configs). Cost if wrong: a ticket that must change one needs a person. A factory pull request already open that changed one stops at the guard after the update.
6. **Conventional titles fall back to `chore`,** the type that never triggers a release.
7. **A check that may not report is not suggested, and a filter the factory cannot judge is said to be unknown.** Cost if wrong: a good check is added by hand.

## 2026-12-22: `/factory` after a failed app start runs the reviewer again

Decided by Claude under the owner's "decide for yourself". Seen on the local round of 2026-12-22 (trial PR 122): the app's port was taken, the builder rightly changed no code, the review paused, and `/factory` started the builder again. The code never changed, so no review round could start and trusted code could never close the finding.

1. **The builder still gets the first try.** A failed start is often the change's own fault. `REVIEWER_OWED_IDS` stays as decided on 2026-12-21.
2. **At the pause, `/factory` runs the reviewer again** when the start findings (`e2e-app-start`, `e2e-port-in-use`, `e2e-install-failed`) block and nothing else does, except decisions and reviewer-owed findings. The paused comment says to remove the cause first. Cost if wrong: one review round before the builder's next try, when the change itself broke the start.

A client gets this with a fresh install. The agent gets no new right.

## 2026-12-22: installs where agent files are links

Decided by Claude, following the owner's rule that the factory drops into any project. Plan: `docs/superpowers/plans/2026-12-22-linked-agent-files.md`.

1. **A link is followed only when its target is a protected path of the same kind.** The agent can then not change the factory's own instructions through it. Cost if wrong: a repository with another layout (cal.com's `agents/skills`) has to move a folder first.
2. **The protected list does not grow with a client's links.** Cost if wrong: the same as 1; the gain is one fixed list in the installer, the workflow and local runs.
3. **`CLAUDE.md` linked to `.github/copilot-instructions.md` needs `AGENTS.md` linked there too.** An `@AGENTS.md` import could resolve from `.github/`; not tried with the real Claude Code.

## 2026-12-22: main PRs 21 to 32 merged into the network limits branch

1. A command run as `factory-code` (install, tests, format, the app under review) gets the stack PATH and the toolchain variables, but not the runner's package folders, which that account cannot write: they default to its own home, and its `.local/bin` and `.cargo/bin` are added to the PATH. Cost if wrong: a package the job put in the runner's home before the limit (a setup step's global install) is not seen through those variables.
2. The agent as `factory-agent` is started like the agent without the limit: the program from the trusted PATH (`agent_program`), its environment with the stack PATH.
3. `/bin/sh` runs project commands also under an account (`sudo ... env -i`).
4. A new install writes `network: { mode: report }` only when the detected stack has a default package registry (TypeScript, JavaScript). Before this merge every new Claude Code install did; with main's stack detection a `python`, `go` or `other` install would then fail `validate-config`. Cost if wrong: those clients start without the report until someone adds the section.
5. `sudo` for an account's command is found on the step's own PATH, never on the stack PATH the command gets (a tool or user folder there could hold a planted `sudo` that would run as the runner's user). Found by test NA1 during the merge.

## 2026-12-22: a changed copy of the trusted CLI is never run

Decided by Claude under the owner's "decide for yourself". Agents, repository tests, the format command and the reviewed app run as the same user as the factory, so they can rewrite the factory's copy of its CLI and `factory.yaml`. Seen in the code, not on a real run.

1. **One check in front of every trusted command**, not only a new copy at the places known today: a place somebody forgets then stops instead of running planted code. This also covers the deploy step, where planted code would have had the deploy secrets.
2. **A changed copy stops that command.** In the second look, after the baseline tests, after an install, after the format command and before the deploy the factory first takes a new copy, so honest work goes on.
3. **Not closed:** a process that outlives its run and swaps the file between the check and its use. That needs another user account for untrusted code.

A client gets this with a fresh install. The agent gets no new right.

With the network limit on (merge of this change into that branch): the proxy and the self-check start the copy without `tcli`, so they make the same check (`trusted_ok`) and do not start a changed one.

## 2026-12-22: one client-CI mechanism, `clientCi` removed (approved by the owner 2026-12-23)

Built by Claude from `docs/superpowers/plans/2026-12-23-client-ci-one-mechanism.md`. The owner approved it on 2026-12-23; it drops the `clientCi` design they approved on 2026-12-20.

1. `ci.enabled` stays the only way the client's CI is read. The `clientCi` key, `factory client-ci read` and their code are removed: the key never changed a run. Cost if wrong: revert the commit.
2. A `factory.yaml` that still sets `clientCi` is refused, with a message that names `ci.enabled` and `ci.requiredChecks`. Cost if wrong: a project that set it stops after an update until it deletes the key.
3. The warnings on secrets, `secrets: inherit`, `id-token: write` and self-hosted runners now come with `ci.enabled`, for the client's workflows that name `pull_request` or that a push to `factory/*` may start. A called local workflow (`workflow_call` only) is not scanned. Cost if wrong: its `id-token: write` or self-hosted runner is not warned about.
4. Not ported: the job with no agent for reading checks, the override label, `workflow_run`, and the warning for a check name with no result. Cost if wrong: each can be added to `ci.enabled` on its own.

## 2026-12-22: a limit on one answer of the AI reviewer

Decided by Claude. Seen on the trial repo: about half of the AI reviews gave no output until their 1200 s limit. The cause is seen in run 51189009755: after some normal steps the model writes one answer without end. Claude Code 2.1.354 allows 128,000 output tokens for one answer of `claude-sonnet-5-6`; at the measured speed (about 229 tokens a second) that takes about 9.5 minutes, and a second such answer fills the 20 minutes. Figures: `acceptance/trusted-copy.md`, "Found on the way".

1. **The reviewer and the second look run with `CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000`,** in CI and in a local run (there it replaces the member's own value). The endless answer is then cut after about 140 s, Claude Code tells the model to go on, and the review can finish. The 130 reviews of the known-bug set used about 2,500 to 6,500 output tokens for a whole review, so the limit leaves room. Cost if wrong: a very long findings file is written in more than one piece.
2. **Not for the other stages.** The endless answer was only seen in reviews, and a builder can need a long answer for a big file. Look again if a build or verify run uses up its time without output.
3. **An earlier explanation was wrong and its change is dropped:** a silent Claude API, with shorter waits (`CLAUDE_ENABLE_BYTE_WATCHDOG=0`, `API_TIMEOUT_MS=180000`). Two real reviews hung with it. It was never on `main`.
4. **Not done:** one more try by the factory when a review ends without output. Several endless answers in one review could still use up its time, and more easily the second look's 10 minutes (then every finding stands).

A client gets this with a fresh install. The agent gets no new right.

## 2026-12-23: the name zenith-forge

Decided by the owner on decision cards. Design: `docs/superpowers/specs/2026-12-23-zenith-forge-rename-design.md`, section 9.

1. **The present repository is renamed;** there is no new one. It stays public and keeps its history, releases and settings.
2. **The two trial repositories in use and the bench get new names too,** last: `zforge-trial-pastebin`, `zforge-trial-python`, `zforge-bench`. The older acceptance repositories keep theirs.
3. **The first version under the new name is 2.0.0.**
4. **No support for the old names.** Our own projects are moved with a one-time script.

## 2026-12-23: tokens and spend for each agent and each pull request

Asked by the owner; decided by Claude. Design: `docs/superpowers/specs/2026-12-23-spend-counter-design.md`. The merge needs the owner's yes.

1. **One counter:** `cost.json` is extended with `tokens`, `billing` and `failed` for each run. Cost if wrong: an older zforge ignores the new keys.
2. **The dollar figure is Claude Code's estimate at API prices,** also for a licence, where the text says it is an estimate, not a bill. Cost if wrong: the estimate differs from the bill.
3. **A run without a figure is listed, not left out,** and the total then says "at least".
4. **A failed local run keeps its figures on the member's machine** until that member's next pushed run of the change. Cost if wrong: they are never counted if there is none.
5. **No setting and no budget.** Limits that stop a run were not asked for.

## 2026-12-24: the merge line, and zforge may merge

Decided by the owner on decision cards ("Fix the two biggest gaps the team trial found": yes to both; and zforge merges itself after a person comments `/zforge merge`). Design: `docs/superpowers/specs/2026-12-24-merge-line-design.md`.

1. **"A person merges" is changed:** a person asks, zforge merges. Cost: a trusted job now has the right to merge, and a merge by a person in the same second is noticed only afterwards.
2. **One change at a time,** not batches: about 10 to 25 minutes a turn (an estimate).
3. **On by default** (`mergeLine.enabled: true`). Cost: every closed zforge pull request and the weekly schedule start one short job, also where nobody uses the command.
4. **zforge's merge starts no workflow on the default branch** (GitHub's rule for the job token). A project that deploys on push must start that itself.


## 2026-12-28: small repairs at a turn, and accepted criteria stay accepted

The owner said yes to the design on 2026-12-27 (`docs/superpowers/specs/2026-12-27-changes-that-meet-design.md`, parts 2 and 3). Decided by Claude while building it:

1. **Only changed files are a repair.** An added file, for example one that the default branch had deleted, asks a person.
2. **A migration** is a path of zforge's migration patterns or one that a `tiers` rule makes high risk, until a project can name its numbered files.
3. **Deployed** means that a commit of the branch ever held a deploy record.
4. **100 characters for each allowed line**, so 4,000 for 40.
5. **The code at the first `/zforge merge` must be the code the label was given for.** Cost if wrong: one more question.
6. **A `/dismiss` that came after the round does not make a repair land.** Cost if wrong: one more `/zforge merge`.
7. **A repair removes no test and changes no file that steers the agents or zforge,** in any folder. Cost if wrong: one more `/zforge merge`.

## 2026-12-30: numbered files

The owner approved the design on 2026-12-27; these points were left open and Claude chose the careful reading. Design: part 1 of `docs/superpowers/specs/2026-12-27-changes-that-meet-design.md`.

1. **A record of a deploy** that a killed run leaves cannot be told from a real one. It can only cause a question or a higher number.
2. **Two deploys that begin at the same moment** with one number both stop. Cost: both files then count as deployed, so both ask a person.
3. **`branchUpdate.auto: false`:** zforge renames only at a turn or for a command.
4. **A turn that ends with a number that was wrong when it began** is given up, so that no change gets turns for ever.
5. **A new name that meets another file,** also only by upper and lower case, or a protected path, goes to a person. zforge does not skip the number, because the check before a merge must come to the same one.
6. **Versions and dates in parts** are not supported, and `zforge setup` does not propose the setting for them.
7. **A yes to renaming a deployed file** counts while its comment is there and unedited.
8. **What setup proposes:** nothing in test, example, vendor or docs folders, nothing for Markdown files, and nothing where a journal, snapshot, checksum or `.py` file is beside the migrations. A numbered `.sql` file with such a word in its name is a migration. Cost if wrong: you add or remove the setting by hand.

## 2027-01-02: packages for the agent's account

The agent can reach no package host, and the install step fills the home of another account. zforge copies a fixed list of package folders from that home to the agent's, one way only, before each builder run.

1. **Copied, not shared.** A shared folder would let the agent change what the tests run. Cost: the packages take the disk space and the time twice.
2. **A fixed list of folders,** with no settings or login files and without `.cargo/bin` and `.local/bin`. The wrapper folders and `.local/share/uv` do hold programs. Cost if wrong: a tool that keeps its downloads elsewhere still cannot build offline for the agent, and a folder must be added.
3. **A Python environment made outside the work tree** is copied, but its commands still point to the other account's home. Cost if wrong: the agent must call `python -m` or cannot run that project's tests.
4. **A failed copy only warns.** Cost: the run goes on, and the agent may be unable to test.
5. **An install script can run code in the agent's account** without a test being run: `.local/lib` can carry a `.pth` file, which Python runs at every start. Accepted, because packages in the work tree can do so already once the agent runs tests. Cost if wrong: code of a dependency acts with what the agent's account can reach.
6. **Nothing is copied that would leave less than 2 GB free,** and each command of the copy has a time limit of five minutes. Cost: with very large caches the agent gets no packages.
