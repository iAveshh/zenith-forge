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

A scan that could not run, a second fix round, `securityScan.secrets: warn`, the typed answer to the question before a local push, and a key that is found by the deploy job or at a turn of the merge line. These are shown by tests.

## On Windows

Run on 2027-01-02 on the owner's computer (Windows 11, Claude Code 2.1.317 on a Claude licence, Haiku 5.5, git 2.47) with a package made from 863b6bc, version 2.4.0. Ticket: `zforge-trial-pastebin` issue 194, closed afterwards without a merge.

| Row | What was done | Expected | Result |
|---|---|---|---|
| SW1 | `zforge run` with a stand-in around the real Claude that commits a made-up token at the end, no terminal | the program is downloaded once, the token is found, nothing is pushed | Pass on the second try: file, line and commit named, the value not; "Nothing was pushed", exit code 1, no branch on GitHub. The first try ended earlier because the stand-in lost Claude's output, not because of zforge |
| SW2 | the same run without the stand-in | no second download, no finding, the spec is pushed | Pass: pull request 195 opened, exit code 0, 95 seconds. The program's sha256 is the pinned one |
| SW3 | a real agent is asked to commit a file with a made-up token, with the hook of 2.4.0 | the commit is refused | Pass: "zforge: commit refused: a key or password would be committed", no commit |

Worth about 0.05 USD at API prices for the runs that report a cost. Found on the way, not repaired:

- An agent run that gives no result line ends with `failed (exit status 0)`, which names no reason.
- The printed clean-up command `git worktree remove --force` may follow a folder link on Windows. Look for links in the kept folder first.
- The hook looks only at commands of the Bash tool. It was not tried with Claude's PowerShell tool.
- The hook lets a commit through without a word when it runs outside a zforge run (no change id), and in a repository without any commit.

# Acceptance: the scan for vulnerable packages on real GitHub

Plan: `docs/superpowers/plans/2027-01-01-security-scan-packages.md`. Run on 2027-01-01 in `zforge-trial-pastebin` (AI review on, medium tier, Sonnet 5.6 on a Claude licence) with builds of zenith-forge PR 130: first 6cbbbe8 (its pull request 187), later 7f958c3 (its pull request 192). A Claude session did what a person does. The project already had 15 packages with known problems.

- Ticket C: issue 188, pull request 191, asks for `semver` exactly at 7.3.7, which has a known problem (GHSA-c2qf-rxjj-qqgw, 7.5, repaired in 7.5.2).
- Ticket D: issue 189, pull request 190, asks for a helper with the package `ms`, an ordinary change.

## Rows

| Row | What was done | Expected | Result |
|---|---|---|---|
| SP1 | Ticket D, build to AI review | the scan runs because a package file changed, and holds nothing | Pass: "1 package file checked, nothing open", and a line that the project already had 15 packages with known problems |
| SP2 | Ticket C: the builder adds the package, but cannot change the lock file (`ERR_PNPM_OUTDATED_LOCKFILE`) | the scan says that it does not know the new package | Gap found: it said "nothing open". Repaired: see Found 1 |
| SP3 | Ticket C: the lock file is pushed | the package is found and holds the change | Pass: `pkg-c70c95`, 7.5, repaired in 7.5.2 |
| SP4 | Ticket C: the fix round | the agent does not go against the approved spec | Pass: it changed nothing and asked a person. A second paid round did the same. Repaired: see Found 2 |
| SP5 | Ticket C: `/zforge allow pkg-c70c95 <reason>` | allowed with name and reason, and the change goes on | Pass: verified, reviewed, and the deploy was asked for |
| SP6 | Ticket D: a person pushes `semver` 7.3.7 with its lock file | found before the AI review; the agent takes the repaired version | Pass, one round: the agent wrote 7.5.2 into `package.json` and the lock file, added a test, and the table says "1 found, 1 repaired, 0 open" |
| SP7 | Ticket D: after the round | the reviewer sees the package that nobody asked for | Pass: the AI review asked a person whether `semver` should stay. After `/decide d1 No ...` the agent took it out again with its test and its lock file entries |
| SP8 | Ticket C: deploy and merge | the scan holds nothing after the allow | Pass: deployed to the sandbox, then merged by hand after the project's own checks and the code owner's review (bf3ed74) |
| SP9 | Ticket D: deploy and merge | as an ordinary change | Pass: deployed to the sandbox and merged by hand (e7ea7c8), with `ms` only |

Worth 9.09 USD at API prices on a Claude licence, by `cost.json`: 4.14 for ticket C and 4.95 for ticket D. The detours of the try (two lock files pushed by hand, a second fix round, a package pushed on purpose) are in it.

## Found

1. **A lock file that does not fit its manifest ended clean.** Repaired (ed2369d, 7f958c3, 42eec78, af0f5a4, e3e1e31): a new or altered package that the lock file does not hold is a finding of its own. It was not seen live: in this project the install at the start of a run already fails when a person pushes such a state. Tests with real lock files of npm, pnpm, yarn and composer show it.
2. **A second fix round after one that changed nothing.** Repaired (7f958c3): the change then waits for a person at once. Shown by tests.
3. **pnpm refuses to change a lock file on a build server** unless `--no-frozen-lockfile` is given. The builder's skill and note now say so, for yarn 2 and later too. Ticket D's agent then changed the lock file twice and named the option in its comment.
4. **The agent suggested `/zforge fix` before the verification**, where it is refused. It belongs to the to-do "a reply does not reach a build run" in the master plan. Not repaired here.

## Not seen on real GitHub

A scan that could not run, `securityScan.packages: warn`, other languages than npm packages, and a lock file that is behind its manifest. These are shown by tests. The package scan was not run on Windows or macOS.
