# Acceptance: the scan for leaked keys on real GitHub

Design: `docs/superpowers/specs/2026-12-31-security-scans-design.md`, plan: `docs/superpowers/plans/2026-12-31-security-scan-keys.md`. Run on 2027-01-01 in `zforge-trial-pastebin` (AI review on, medium tier, Sonnet 5.6 on a Claude licence, approvals by label) with a build of zenith-forge PR 129: first 155dcb5 (its pull request 181), later 2aa51d0 (its pull request 186). A Claude session did what a person does here, in the owner's name and with the owner's yes: the approvals, the push of the key, the `/zforge allow`, the deploys to the sandbox and the merges. Every key was made up. A result is recorded only if observed.

- Ticket A: issue 182, pull request 184, "count words", an ordinary change.
- Ticket B: issue 183, pull request 185, "mask GitHub tokens", whose tests need made-up tokens.

## Rows

| Row | What was done | Expected | Result |
|---|---|---|---|
| SS1 | Ticket A and B, first run | the job gets the program from its release and the scan runs | Pass: the install step ended well in 0 to 1 second, and the scan gave a result. That a wrong sum is refused is shown by tests, not here |
| SS2 | Ticket A, from the spec to the deploy | the row "Security scan" and the table from the first pull request text on; no `(scan)` commit | Pass: "nothing open" in the text from the spec on (read while the run went on, GitHub keeps only the newest text), 7 commits checked when the deploy was asked for; no `(scan)` commit |
| SS3 | Ticket A: the project's own CI | the scan never moves the tip away from the commit that the checks ran on | Pass up to the deploy: zforge verified the code, the check `test` was then started by hand and ran on the tip 852020d, and that commit was deployed. The deploy's own record commit has no checks until someone starts them, as documented |
| SS4 | Ticket B, its first two builds: the spec and plan asked for whole made-up tokens in the test | the check before the commit refuses it | Pass, and a gap found: refused once in each build (the first is in the run log as a denied `git commit`, the second in the agent's words), and the agent did not go around it. But each build ended without progress, and a person's plain reply does not reach a build run. See "Found" 1 |
| SS5 | The same ticket with the repaired rule (2aa51d0) | the builder makes the tokens when the test runs and says so | Pass: random tokens in the test, commit and push accepted, 392 tests green, the difference to the plan named in the summary |
| SS6 | A new private key file is pushed to the change while a run is at work | found at the next scan, before the AI review and the deploy | Pass: pushed at 08:57:35, `leak-ac2d5f` recorded at 09:02:16 (high, with file, line and commit). The verify step that was already running had tested that code and recorded it 7 seconds earlier |
| SS7 | The fix round | the agent takes the key out, and writes its value nowhere | Pass, round 1: the file was deleted, its summary names the finding and says that the key stays in the history |
| SS8 | After the round | the change waits for a person, and the numbers show it | Pass: comment "this change contains a leaked key" with what to do; the row says "1 open" and the table "open (taken out of the file, still in the history)" |
| SS9 | `/zforge allow leak-ac2d5f <reason>` is commented | the finding is allowed with name and reason, and the change goes on | Pass: table "1 allowed by a person, 0 open" with name and reason; zforge verified and reviewed the code and asked for the deploy. The verify step also repaired a real fault in the helper |
| SS10 | Ticket A: `/zforge merge` after another change landed | the turn scans the joined code and merges | Pass: joined with the default branch, tested, reviewed and merged by zforge (5148e3b), no finding. GitHub first asked for the code owner's review, as the branch rule says |
| SS11 | Ticket B: deploy and merge | the scan holds nothing after the allow | Pass: deployed to the sandbox; then merged by hand as one commit (412bf65), so the made-up key is not in the default branch's history. A second run that had waited behind the first failed in its deploy job, because the project's own checks had not run on the new tip yet: not the scan |

## Found

1. **Whole made-up keys in a spec or plan.** The skills did not say how to write one, so the spec asked for whole tokens and called anything else a way around the scan. The commit check refused them and the change was stuck. Repaired (244bf42, 82a4667, 2aa51d0): a made-up key is invented new and made when the test runs, also when the plan shows a whole one, and a value from a ticket, file or the environment is never split. Seen working in SS5.
2. **A reply does not reach a build.** The agent wrote "reply here, then start the build again", but a build run does not read replies; only the spec and plan commands do. Older than this work. Not repaired here.
3. **The text of the pull request is renewed at the end of a run.** While a run was repairing the key, the table still said "nothing open". The comment and the table were right when the run ended.

## Not seen on real GitHub

A scan that could not run, a second fix round, `securityScan.secrets: warn`, a local run with its question before the push, and a key that is found by the deploy job or at a turn of the merge line. These are shown by tests.
