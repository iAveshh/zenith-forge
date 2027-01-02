# Team trial, round 2: preparation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development. Sonnet 5.6 builds, another agent on Opus 5.6 reviews. Steps use checkboxes.

**Goal:** everything is ready so that two real developers can use zforge for one week, and their time can be measured.

**Spec:** the trial plan that the owner chose on 2027-01-02, "Full week, API key". Its rows and pass marks are copied into `acceptance/team-trial-round-2.md` before the first day.

**Architecture:** the trial runs in [zforge-trial-leave](https://github.com/iAveshh/zforge-trial-leave) on zforge 2.4.1. A second, private copy without zforge takes the tickets that are built the usual way. The requests, hidden tests and review checklist stay outside both repositories until the trial ends, because both developers and the agents could read them there. The developers get the clock directly.

## Global constraints

- Agents: Sonnet 5.6 builds, Opus 5.6 reviews. The practice run uses the owner's Claude licence. The trial week uses an API key made for it, with 150 USD of credit at most.
- Nobody's name stands in a public text: Developer A and Developer B.
- The owner alone invites people, stores the key and changes GitHub settings.
- Pass marks are fixed before the first day and not moved.

## What was found on 2027-01-02

| Setting of zforge-trial-leave | Now | Needed |
|---|---|---|
| zforge | 2.1.0 | 2.4.1 |
| Approvals that GitHub asks for before a merge | 0 | 1, with a code owner's approval where a file has one |
| Old approvals after new commits | stay valid | dismissed |
| Code owner | only zforge's own files | the owner, for every file: a bot opens zforge's pull requests, so without this a developer could approve their own ticket |
| Required check `test` | on | off: GitHub does not start it for commits that zforge pushes, and zforge runs the same tests itself |
| Deploy approver | not readable from a cloud session | the owner only, and administrators cannot skip it |
| Open changes | none before PR 109 | none |

## Review focus

1. A developer merges the high-risk change with GitHub's button: refused.
2. A developer forgets to stop the clock overnight: the clock says so, and the time can be corrected without losing the record.
3. A hidden test that depends on wording or layout fails a correct solution: tests check behaviour that the request names, nothing else.
4. The agent files of zforge remain in the second copy and steer the developer's own AI tool: none may remain.
5. The approval that GitHub asks for is dismissed when `/zforge merge` brings in main: the practice run tries this before the developers do.

## Tasks

### Task 1: the app on zforge 2.4.1

Files in zforge-trial-leave: everything `zforge install` writes, `zforge.yaml`, `.github/CODEOWNERS`.

- [x] Install 2.4.1, and set `aiReview.model` and `advisor.model` to `claude-opus-5-6`, and `numberedFiles` for `db/migrations/*.sql`.
- [x] Make the owner code owner of every file, outside zforge's block.
- [x] `validate-config` says ok, and `npm run typecheck`, `npm test` and `npm run build` pass.
- [ ] Open the pull request ([PR 109](https://github.com/iAveshh/zforge-trial-leave/pull/109)), have it reviewed, and merge it after the owner's yes and before the new branch rule.
- [x] Create the label `zforge:small`.

### Task 2: the trial kit (not in a public repository)

- [x] Requests: 2 first wishes, 4 comparison requests, 2 changes to one page, 1 high-risk change, 1 practice change.
- [x] Hidden tests for the four comparison requests. They start the built app and speak HTTP only. They fail on the app as it is and pass on a reference solution.
- [x] `clock.mjs`: starts, stops, switches between tickets, takes guesses, corrects a forgotten stop, and prints one table. With tests.
- [x] One page for the developers, one review checklist, one script for the two calls.
- [x] A script that makes the second copy from a commit of the app, with zforge removed. The copy is made again after day 1, so that both start from the same code.

### Task 3: GitHub settings (the owner)

- [ ] Import the prepared branch rule, switch the old rule off, and check the deploy approver.

### Task 4: practice run on the licence

- [ ] One high-risk change from ticket to merge with `/zforge merge`, with the new rule on.
- [ ] Write down each step that a person needed, and the minutes zforge took.
- [ ] Repair the one-page guide with what was learned.

### Task 5: before the first day

- [ ] The owner stores the new API key, and the sign-in is switched with `zforge settings set 'agents[0].auth' anthropic-key`. One small ticket proves the key.
- [ ] Check each refusal that the owner's account can show. The rest is first seen with the developers.
- [ ] The owner invites both developers to both repositories.
- [ ] Write `acceptance/team-trial-round-2.md` with the rows and the fixed pass marks.
