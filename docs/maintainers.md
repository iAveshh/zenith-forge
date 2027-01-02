<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# Maintain zenith-forge

This page is for people who change zenith-forge itself. If you want to use it in a project, start with the [README](../README.md).

Read [`handoff.md`](handoff.md) first if the project is new to you. [`status.md`](status.md) says what is proven and what is not.

## Work on the code

You need Node 22 or later and git.

```bash
npm ci
npm test                  # the whole offline suite; expect it to take a long time
npm run typecheck
npm run bundle            # builds the single-file programs in dist/
npm run check:third-party # run after the bundle
```

`npx vitest run test/<file>` runs one test file.

zenith-forge is written in TypeScript and bundled, so a workflow can run it with Node alone. Much of the protection logic is shell script that the generator writes into the workflow.

| Path | What is there |
|---|---|
| `src/` | the `zforge` program: commands, config, risk, gates, evidence, agent adapters, workflow generator, installer |
| `src/member/` | the commands a person runs: `setup`, `check`, `settings`, `update` |
| `src/assistant/`, `src/status-app/` | the assistant and the status app |
| `core/` | stage skills, the reviewer agent, `AGENTS.md`, service packs, profiles and action pins |
| `test/` | offline tests, including the whole pipeline against local repositories, and `test/bench/` |
| `sample-app/` | a small TypeScript app used as a trial project |
| `acceptance/` | runbooks that prove the product on real GitHub, and their results |
| `scripts/` | bundle, release check, and helpers such as `draw-architecture.mjs` |
| `docs/` | user pages, references, status, decisions, designs |

zenith-forge's own CI is `.github/workflows/ci.yml`. The long pipeline tests (`test/workflow-exec-pipeline-*.test.ts`) do not run on every pull request. They run when workflow code changes, with the label `full-tests`, by hand, and once a week.

The docs use zforge's own look: the logo, navy `#16283F`, ember `#E8743B`, cream `#F4F1EA` and IBM Plex. Every page for readers starts with the same small header, and `docs/README.md` lists it. A new page needs both.

To draw the banner and the two architecture pictures again, read the comment at the top of `scripts/draw-architecture.mjs`.

## The known-bug set (for a maintainer of zforge, not for a client)

The set measures the AI reviewer. It holds 51 small changes to a toy app:

- 25 base cases: 20 with one planted bug, 5 clean.
- 26 hard cases: 20 with a bug, 6 clean traps. 10 of the hard cases (c42 to c51) break code that the change does not touch.

A runner runs only the reviewer on each case. It counts what the reviewer found and what it reported wrongly. The code is in `test/bench/review/`, the cases in `test/bench/review/set/`. Nothing of it is in the program or in a client's install. The normal tests and type check leave the set out.

Figures are reported per tier, never as one mixed number. A hard case has `tier: "hard"` and a `hardness` in its `case.json`; the reviewer never sees either. Each hard case has a proof in `set/proofs/<id>/`: it fails on a bug case and passes after `fix.patch`. Scoring rules are in `test/bench/review/match.ts`.

### Free commands

| Command | What it does |
|---|---|
| `npm run bench:review:set` | checks the set: each case applies, typechecks, passes its own tests, and the proofs run |
| `npm run bench:review:probe` | checks that the agent's account cannot read the answer keys; run it before you pay |
| `npm run bench:review` with `BENCH_STUB=1` and `REVIEW_BENCH_FAKE` | a dry run with a fake reviewer; its numbers are no result |

Every pass needs `REVIEW_BENCH_OUT` (a new or empty folder), `REVIEW_BENCH_TRIALS` (repeats per case) and `REVIEW_BENCH_CEILING_USD`. `REVIEW_BENCH_CASES` (case ids, `base` or `hard`) and `REVIEW_BENCH_MATRIX` (a JSON list of cells) are optional.

### Paid runs in CI (preferred)

The workflow `.github/workflows/review-bench.yml` runs the set. It never starts by itself. Start it in one of two ways:

- By hand: Actions, `review-bench`, Run workflow. `model` and `ceiling_usd` are required. Optional: `credential` (`api-key`, the default, or `licence`), `cases` (default `all`), `trials` (default 1) and `level` (default `balanced`).
- With a label on a pull request of this repository (not a fork):

| Label | What runs | Ceiling |
|---|---|---|
| `review-bench-pilot` | cases c01, c02, c05 once, first with the API key, then with the licence | 3 USD each |
| `review-bench-hard` | the 26 hard cases, 3 repeats, API key | 78 USD |
| `review-bench-full` | all 51 cases, 3 repeats, API key | 155 USD |

Store the secrets once with `gh secret set ANTHROPIC_API_KEY` and `gh secret set CLAUDE_CODE_OAUTH_TOKEN`. Type or pipe the value in; never put it in a file or a message. A job whose secret is empty says so and ends green.

Only one pass runs at a time, and GitHub keeps only one pending job. A second label while a pass runs cancels the pending job, so wait.

The job runs a probe and a free dry run before it spends anything. It uploads the result folder as an artifact and also prints it into the job log as base64 of a `tar.gz`, unless that is over 3 MB.

### Paid runs on your own machine

Before you pay, know these rules. The runner refuses a pass that breaks them.

1. Set `BENCH_STUB` off. Set `REVIEW_BENCH_PAID=1`, `REVIEW_BENCH_REAL_CLAUDE=<path of claude>`, `REVIEW_BENCH_MODEL` and a ceiling above 0.
2. Set exactly one of `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`. Never write a key into a file, a chat or a command line.
3. Run the agent as another account with `REVIEW_BENCH_AGENT_USER`. You must be root or have passwordless `sudo -n`.
4. Set `REVIEW_BENCH_AGENT_USER_DEDICATED=1`, and only for an account the bench alone uses. The runner kills every process of that account after each run.
5. Close the whole checkout to that account, for example with `chmod go-rwx <checkout>`. The keys are also readable through other copies of the repository.

The probe also checks that the agent's account cannot write `node`, `claude` or the folders on the runner's `PATH`. Without a separate account you need `REVIEW_BENCH_SAME_USER_OK=1`, and the pass is then no result. No single run gets more than 1 USD. The limit this does not close: the real `claude` can still be started by its path without the budget wrapper. The 20-minute limit per run and the spend limit of the credential bound that.

### How a pass is judged

The keyword figures in `summary.md` are a first filter, and they run low. The reviewer often quotes a line of `diff.patch`, so a correct finding can count as "extra". Do not read them as the result.

First read the `models that answered` line of each cell. A cell marked `MODEL NOT SEEN` or `not recorded` does not prove which model answered. Then judge every open finding of each bug case, and every open high or medium finding of each clean case.

1. Pick a judge: a person, or a model that is not the model under test.
2. Give the judge the folder `<pass folder>/judge/` and read access to the cases (`patch`, `base.patch`, `spec`). Give nothing else of the pass.
3. The judge writes `verdicts.json`, one entry per `ref` in `to-confirm.json`: `[{ "ref": "<ref>", "verdict": "bug" }]`.
4. Run `npm run bench:review:confirm -- <pass folder> verdicts.json --judge "<who judged, and the model if any>"`.

A verdict is `bug` (the planted bug, in any words), `other-real` (a different real defect) or `not` (wrong, noise or style). You get `summary-confirmed.md` and `summary-confirmed.json`. Add `--allow-incomplete` to see an incomplete pass. Results so far are in [`../acceptance/review-bench-results.md`](../acceptance/review-bench-results.md).

## The test-ticket bench

`npm run bench` runs whole tickets and `npm run bench:grade` grades them with hidden checks. The inputs are environment variables, listed at the top of `test/bench/run.bench.ts`. It needs a separate checkout of the ticket set. Results are in [`../acceptance/test-ticket-set.md`](../acceptance/test-ticket-set.md).

## Proving the install

What is built, tested offline and still unverified: [`status.md`](status.md).

- Before you onboard a real client, run [`../acceptance/phase1.md`](../acceptance/phase1.md) and record it in `acceptance/phase1-results.md`. It checks the assumptions marked unverified, then drives the sample app through the whole flow.
- Before a client on Copilot, also run [`../acceptance/phase1b.md`](../acceptance/phase1b.md) and record it in `acceptance/phase1b-results.md`.

`scripts/acceptance-check.ts` checks the evidence folder of a finished change:

```bash
node --import tsx scripts/acceptance-check.ts --change issue-<n> [--evidence-dir zforge-evidence] [--config zforge.yaml] [--road short|full]
```

The folder does not say which road a change took. For a small ticket the pull request does: give `--road short`, or `--road full` for a change that was accepted as built. The check then asks for no plan, and on the short road for no `review.md` and no `security.md`, but it asks for the AI review's record and that this is green.

It prints `ACCEPTANCE: PASS` and exits 0 only if all of these are there: the evidence, the checkpoints, a passing trusted test result, a successful deploy, and a cost above zero (or `reported:false` for an agent that reports no cost).

The deploy job deploys the pull request branch, before merge, to the environment in `deploy.environment` (a staging or sandbox). A production deploy after merge is not part of the product, so do not point it at production.

## Make a release

For a maintainer of zforge.

1. In one pull request, set the new version in `package.json`, `package-lock.json` and `src/version.ts`. Add `## <version> (<date>)` to `CHANGELOG.md` with a "### Needs your attention" part. Every `reviewedAt` in `third-party.json` and `core/action-pins.json` must be at most 90 days old. `node scripts/release-check.mjs v<version>` lists what is missing.
2. After the merge, start the `ci` workflow by hand on `main` (it then runs all tests) and wait until it is green.
3. Tag that commit `v<version>`. Push the tag from an admin's own computer; a cloud session is refused. The `release` workflow checks the same things, tests and packs. A job of its own signs the package with the public Sigstore service and writes the signed file `zenith-forge-<version>.tgz.sigstore.json`. The publish job checks that file with `gh attestation verify --bundle`, as `zforge update` does, and publishes the release with three files: the package, its sha256 and the signed file. While the repository is public it also stores the proof at GitHub, where zforge 2.4.0 and older ask. It never overwrites a release. Each signing leaves a permanent entry in a public log: repository name, workflow, tag, commit id and the link of the run. No code and no package.
4. When the release is there, check on a trial project that `zforge update` moves to it. Then put its version into the install lines of the README, `docs/get-started.md` and `docs/guides/set-up-by-hand.md`, and into `PUBLISHED` in `test/doc-setup.test.ts`. From 2.4.1 on, also add `--bundle ./zforge-<version>/zenith-forge-<version>.tgz.sigstore.json` to the `gh attestation verify` line of the checked block in `set-up-by-hand.md`; the test demands it.

A tag runs the release workflow of its own commit, so only the repository's settings stop a person who may push tags. So a tag rule for `v*` (only repository admins create, move or delete) and immutable releases are on since 2026-12-23. Do not tag while one of them is off.

When a release run fails: if only the green `ci` run on `main` was missing, get it green, then re-run the failed release run. Otherwise, correct the cause on `main` and release under a new version.

## When the repository is private

The repository was private for a short time on 2027-01-02 and is public again. Seen while it was private: releases stay immutable, the `v*` tag rule stays on, the logo loads without a login, and two test groups took 1.3 and 2.2 times as long on those runners. Not tried: a release from a private repository.

- **Releases.** The signing is the same. GitHub's own proof is not stored, because a private repository needs Enterprise Cloud for it. The first release shows whether signing works from a private repository. If it does not, nothing is published.
- **Users.** Their `gh` login must be able to read this repository: to install, to update and to open the documentation links in comments. `zforge update` of 2.4.0 and older does not work then; those computers install a newer zforge with the two commands of [updating](guides/updating.md#when-the-zenith-forge-repository-is-private). The logo in comments that those versions wrote is gone.
- **Logo.** zforge's comments load the picture of the owner's GitHub App. Do not delete that App or change its picture.
- **Actions minutes.** A full test run takes about 350 minutes on the public runners. The runners for private repositories have half the cores, so expect more. GitHub Pro includes 3,000 a month. For the same reason the time limits in `ci.yml` are about double what a job takes on the public runners: a pipeline shard of 66 minutes there could pass 90 here, and no release could be made.
- **The weekly run** does nothing on a commit that already has a green run. So while `main` stands still it no longer finds changes from outside, such as a new version of a runner or a tool.
- **The bench repository** (`zforge-bench`) needs a token that can read this repository. Only the owner can store it.
- **Settings.** Check that the `v*` tag rule and immutable releases are still on.
- **Going back.** Make the repository public again. Releases made while it was private have no proof stored at GitHub: 2.4.1 and later check their signed file, 2.4.0 and older cannot update to them.

## See also

- [`handoff.md`](handoff.md): where the project stands
- [`decisions.md`](decisions.md): why things are as they are
- [`workflow.md`](workflow.md): every rule of the generated workflow
- [`../acceptance/`](../acceptance/): runbooks and results
