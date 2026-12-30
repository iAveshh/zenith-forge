# After a run that died, its records do not count (W128)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Tests first for every task.

**Goal:** what an agent pushed in a job that was killed cannot count as verified or as reviewed in the next run.

## The fault

zforge's own records on the branch are the trailer `Zforge-Verified-Code` and the trusted records in `zforge-evidence/<id>/` (`ai-review.json` and others). The agent holds the job token, so it can push both. When a run ends in order, `persist_evidence` finds and removes what the agent pushed, or the branch is rewound. When the job is killed (cancelled, out of time, the machine lost, or the agent kills the shell it runs under), nobody does. The next run then reads the forged records: `CODE_OK=yes` skips the verify stage, and a green `ai-review.json` for the tip's code skips the AI review as well. The docs so far say that the AI review still runs; that is only true when just the trailer is forged. The tests before the deploy, a person's approvals and the merge line (`line_verified`) do not rest on these records.

## Decision

A small trusted job, `settle`, runs after every `run` job that did not end with success, and a second one after such a `deploy` job. No agent, no secret, only the default branch's CLI. It pushes one commit of zforge on top of the branch that takes trust back to where it was before the dead job began. Work (code, spec, plan) stays.

Not chosen: a check at the start of the next run (it needs `actions: read` for the agent's token); a marker on the branch (the agent can write it); a rewind (throws paid work and people's pushes away); trusting a sign that the job "ended in order" (an agent that can kill the shell can also write that sign).

A job that failed in order (a red deploy, a usage limit) is treated the same. The cost is at most one more verify and one more AI review, only when they were made in that same job.

## Global constraints

- No new right for a job in which an agent runs. No new setting.
- `settle` never rewrites history (lease on the tip it read, always on top), never moves an approval forward: every spec, plan or ticket file is left as it is, and a `Zforge-Evidence-Changed` line names spec.md, plan.md and ticket.md when they differ between the old tip and the tip, so approvals given before must be given again.
- In doubt: not verified and not reviewed.

## Task 1: `zforge settle` (src/cli/settle.ts, src/cli/{main,subcommands}.ts, docs/cli.md, test/settle.test.ts)

`zforge settle --change <id> --job run|deploy --repo o/r --run <run id> --attempt <n> --git-dir <bare repo> --tip <sha> --base <sha>` makes the commit in the repo and prints its sha, or prints nothing when nothing has to change. Follow `src/cli/stamp.ts` (gitDirRunner, readAgain, BOT_NAME, branchActivity).

- The job's start: `started_at` of the job with that name in `repos/o/r/actions/runs/<run>/attempts/<n>/jobs?per_page=100` (own run: the agent cannot change it).
- The old tip: `after` of the newest entry of the branch's activity that is older than the job's start (whole seconds: an entry in the same second counts as later). It must be an ancestor of the tip.
- Nothing on the branch since then (old tip = tip): print nothing.
- Trailer: `Zforge-Verified-Code: <CODE SIG of the tip>` only when the old tip's own newest trailer (the same reading as `verified_trailer`: newest in topological order, --not base, last valid value) equals that CODE SIG; else `none`. Use `codeSig` of src/local/trusted-facts.ts.
- Records: `ai-review.json`, `ai-review-replies.json`, `ai-review-decisions.json`, `ai-review-posted.json`, `baseline.json`, `network.json`, `checkpoints.json` get the blob of the old tip, or are removed when it had none. Check first what re-reads each from GitHub at the next run, and keep a file (with the reason in a comment) when losing its newer lines would lose a person's words or post something twice while keeping it gives no trust. `cost.json` stays (money that was spent), `ticket.md`, `spec.md`, `plan.md` stay and are named as above.
- No old tip (the branch began in this job), the activity or the job cannot be read, or the old tip is no ancestor: trailer `none`, `ai-review.json` and `checkpoints.json` removed, all three texts named.
- Nothing differs (records equal, the newest trailer on the tip already gives the same value and no text changed): print nothing.
- Subject: must match `own_re` in src/ci/script.ts (`zforge: settle for <id>`), so that readers count it as zforge's.

Tests: real git repositories as in test/review-accepted.test.ts; forged trailer; forged green record; both; a trailer that was already true before the job is carried; a review from before the job is kept while the code is the same; a person's push in the window; every "in doubt" case; two entries in one second; a deploy job; nothing to do.

## Task 2: the job (src/ci/workflow.ts, src/ci/script.ts, test/workflow.test.ts)

- `settle` (needs gate, run) and `settle-deploy` (needs gate, deploy): `if: always() && needs.gate.outputs.change != '' && needs.<job>.result != 'success' && needs.<job>.result != 'skipped'`; permissions `contents: write`, `actions: read`, `pull-requests: write`; 5 minutes; checkout of the default branch, setup-node, the `config` step, then one script. No concurrency group: it must not wait behind the change's next run.
- The script: a fresh bare repo, fetch of branch and base with full history, `zforge settle`, push with a lease; up to five tries when the branch moves; no branch: nothing. A failed settle fails the job with an `::error::`.
- One comment on the pull request when a commit was pushed, in the layout of the other texts: the run ended early, so zforge checks this code again; nothing to do for the person.
- `restart` and `line` wait for `settle` (`needs`), and still run when it was skipped; when it failed, `restart` does not start a run.
- With `agents: []` no agent runs in CI: render neither job.
- Sizes and render pins: re-pin only after reading the render diff.

## Task 3: the next run and the race (test/workflow-exec-*.test.ts)

- Exec test: a run whose agent pushes code, a forged trailer and a forged green `ai-review.json` and then kills its shell; the settle script; the next run goes to `verify`, then to `ai-review`. The same without the settle script shows the fault.
- The next run may start before `settle` has pushed. Then: its persist sees a pushed `Zforge-Verified-Code` line and records none (today's rule), and the deploy job reads the branch again. Show with a test that a settle commit pushed during an agent run neither stops that run nor leaves the forged records standing. The settle commit must not carry a line that fails the persist (Command-Handled, Ticket-Sig, Usage-Limit, Fix-Unanswered, Fix-Answer, Road).

## Task 4: docs

docs/workflow.md (jobs, limits: what is left, namely a force-cancelled workflow where no further job runs, and the seconds of the race), docs/status.md, docs/handoff.md, the master plan's W128 item, the row W128 in acceptance/stress-test.md, CHANGELOG.md, docs/how-it-works.md only if it lists the jobs. Correct every place that says the AI review still runs after a forged record.

## As built

Where the code differs from the tasks above, after two reviews:

- The job's start and the old tip as above, but one page of the activity log. A settle commit that is off the branch again (a rewind or a force push during the job) is doubt: at most 30 commits that the tip does not hold are looked up. `rewind` itself was left alone: every rewind ends its job without success, so `settle` follows and finds the commit; a rewind that wrote commits would no longer leave the branch as it was before the run.
- A job with no runner counts as never run only when it was cancelled.
- `deploy.json` goes back after a run job; STOP records stay.
- The `local` label at the start of the job, a second step that speaks when `settle` fails, and `zforge settle --held` for a run that was working when the settle commit arrived (src/review/settled.ts). It compares with the records of the commit the job started on, and copies nothing from a settle commit.
- The comment on the pull request says that zforge checks the code again in its next run.
