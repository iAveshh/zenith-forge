# Stress test: what each wave teaches

A bigger test than the team trial: 81 tickets in 5 waves on `iAveshh/zforge-trial-orders`, an order desk with a TypeScript app, Postgres and a small Python service. Every agent runs on a Claude licence, on Haiku 5.5 in waves 1 to 3, and with Sonnet 5.6 as builder and Opus 5.6 as reviewer from wave 4. Claude plays the runner, the approver and the product owner. Hidden tests, which the agents never see, check each merged ticket.

The owner's ruling of 2026-12-24: run all waves first, write down what each one teaches, and decide on the repairs together after the last wave. Only a gap that stops a wave is brought to the owner before that. Since 2026-12-25 the serious bugs are being repaired without waiting for the last wave; new features still wait. The State column says where each row stands.

Costs are zforge's own estimates at API prices.

## Wave 1: ten small tickets (2026-12-24)

All 10 merged, 24 of 24 hidden tests pass on the main branch. 100 recorded agent runs, 9.09 USD, of which 6.62 USD is the verify stage and 3.22 USD runs that failed. Not hands-off: main was repaired by hand once, conflicts with main were solved by hand in three changes, and main was merged by hand into three for the update of zforge.

| Id | What was seen | State |
| --- | --- | --- |
| W1 | Verify runs stopped at the limit of 60 steps, on four tickets. The comment did not say why. | Repaired, PR 71 (it paused the wave) |
| W2 | The stop hook could not write its counter, so it never told the agent which checkpoint was missing. | Repaired, PR 71 |
| W3 | In two tickets the agent recorded an answer of the advisor that never came, and zforge counted it. zforge takes the agent's word for `checkpoint record --source advisor`, so how many of the other advisor records are real is not known. | Repaired. In wave 4 the advisor was on again, with Sonnet 5.6 as builder and Opus 5.6 as advisor: a record counts only when zforge saw the answer in the run, and all records of the 16 tickets but one came from the advisor. For that one the advisor gave no answer and the reviewer took over |
| W4 | With Haiku the advisor gave no answer in 15 of 43 checkpoints, and one run ended in the middle of an advisor call. | Repaired, seen in wave 4: once the advisor gave no answer, this was recorded and the reviewer took over. a missing answer no longer counts and the reviewer is asked. A reviewer is told that test results from before the verify run are no reason for a STOP. Why the advisor gives no answer is not changed. Advisor off from wave 2 on |
| W5 | Two changes, each green alone and merged without a conflict, broke main together. | Open. The merge order work (`/zforge merge`, PR 73, merged after wave 1) is meant to cover it for changes merged that way |
| W6 | A person pushed a branch with a workflow change while an agent ran for another change. zforge stopped that change and dropped 20 minutes of work. | Repaired. Seen in wave 4 (PR 161): a branch with a changed workflow was pushed while its verify agent worked; the run went on and its work was recorded |
| W7 | An old deploy request holds the queue: the run for newer code waits until a person rejects it, and no comment says so. | Partly repaired, the sentence was seen in wave 5: the run that hands over to the deploy says that newer pushes wait behind the deploy request and that rejecting it frees them. The queue itself is unchanged. On PR 197 a person had to reject an old request by hand again, and `zforge update --open-changes` does not say so |
| W8 | Each answer (`/decide`) starts its own run. Four queued runs (three answers and one update) held one deploy request back for 20 minutes. | Partly repaired, seen in wave 5 (PR 184): of several answers of one kind, or before a plain `/zforge`, only the newest run works; a mix of `/decide` and `/dismiss` still gives one run of each |
| W9 | Questions that a person settled at the spec come back as blocking questions at the review. A section that says "None" is counted as a question too. | Repaired, seen in wave 5: no "None" came back as a question: a bare "None" is no longer counted (anything written after it still is), and the review reads what people settled |
| W10 | A deploy approval is asked for a change that conflicts with main. | Open |
| W11 | A wrong sentence in the pull request text is a finding that the builder may not repair, so only `/dismiss` helps. | Repaired, seen in wave 5 (PR 197): test counts and commit ids no longer stand in the text (PR 71), and a fix run repairs the text |
| W12 | A small finding costs a fix run, a whole second verify and a second review. | Open |
| W13 | `aiReview.e2e.start` runs without a build, so the review says "the app did not start" when it begins in a new run. | Open. The app's start command now builds |
| W14 | A person cannot see at a glance that zforge works: everything is signed `github-actions`. | Handled in the work on zforge's own GitHub identity |
| W15 | A run that zforge stopped for containment is in no cost record (seen once). | Open |
| W16 | The verify skill told the agent to use `/security-review`, which zforge's runs refuse. One ticket stopped there, and the comment asked a person to give the agent more rights. | Repaired, PR 71 |
| W17 | When the deploy is approved in the GitHub environment, no comment says that a person must approve it, or where. | Repaired, seen in wave 5: one comment names the environment, the run and who approves |
| W18 | Small things that confuse a person: the agents post comments of their own beside zforge's; `/zforge revise` shows nothing for 5 to 7 minutes; the pause comment lists an answered decision as open; a continued run does not name its ticket; each push of the bot leaves `action_required` runs. | Partly repaired, the rest is as before: the pause comment no longer lists answered decisions |

What went well: the hidden tests found no fault in Haiku's code, the repairs T8 and T9 of the team trial were seen working on several changes, and on the last ticket the AI review found a gap that only existed since another ticket had been merged.

First sign, one sample only: a verify run without the advisor cost 0.04 USD. The one good verify run of the same ticket with the advisor cost 0.14 USD, and its two failed ones 0.35 and 1.11 USD.

## Wave 2: 24 connected tickets (2026-12-24 and 25)

23 of 24 merged. One ticket (sending the e-mails) was closed as not planned by the product owner. Hidden tests on the main branch: 53 pass, none fails; 2 more wait for tickets of later waves. 206 recorded agent runs, at least 14.50 USD (two stopped runs gave no figure). The advisor was off. Every first spec and plan was read by a separate approver on Opus 5.6. The reviews of the high-risk changes were done by another Opus 5.6 agent and approved in the owner's login.

Not hands-off: main was merged by hand into 9 changes to solve conflicts, and two pull requests of a person helped the last ticket (faster tests, and signed-in sessions for the reviewer).

| Id | What was seen | State |
| --- | --- | --- |
| W19 | A finished spec was dropped because one read of the remote failed after the run (`shallow file has changed since we read it`). The comment does not say how to go on. | Repaired, was in the zforge of wave 4, the case did not come up |
| W20 | 19 of 23 first specs and 15 of 23 first plans were sent back, three of those plans mainly for a new migration number. In the plans the design was mostly right; the tests were not: they could not run as written, or existing tests that break were not named. The same mistakes (a test that needs the invoice service but does not start it, "revert the commit" for a change with a migration) come back in ticket after ticket, because nothing is carried over from one ticket to the next. | Open. Belongs to the question whether zforge learns from its own runs |
| W21 | "Set up the network limit" takes about 2.5 to 5 minutes in every run that was measured, longer than writing a spec or a plan. It is most of the waiting time, and `/zforge revise` shows nothing until it is over. | Partly repaired, but wave 5 shows no gain: 3:51, 3:52 and 4:40 minutes in three runs. Its three checks run at the same time and the log gives the seconds of each part |
| W22 | A long `/zforge revise` comment is cut at 2,000 characters without a word. The lost end held the owner's answers. | Repaired, was in the zforge of wave 4, the case did not come up: the command's own text is passed on up to 16,000 characters, and zforge says when something was cut |
| W23 | A question that the spec calls blocking does not block: the comment says "or approve if they can stay open", and the label is taken. | Open |
| W24 | The reviewer does not see what a person said in a revise comment or an answer. It asks answered questions again, and once it judged three times "high" what the person had asked for; the fix run then did the opposite of the person's words. | Repaired, seen in wave 5 (PR 184): the review named the answers of two people: the review and the build read what people wrote |
| W25 | Two changes merge without a conflict in git and would still break main: one renamed a field, the other brought a new test with the old name. Only running all tests after the merge shows it. | Repaired, seen in wave 4 (PRs 152, 153, 157) for changes merged with `/zforge merge`: at its turn a change is tested again with main |
| W26 | The one table of error codes in `docs/api.md` is a conflict for almost every two changes with a new call. Each neighbour that lands first costs a merge by hand and a full new check and review. | Partly repaired, seen in wave 4 (PRs 152, 153, 157): at its turn the line solves the conflict. The new check and review stay |
| W27 | After main is merged into a deployed change, the new code is not deployed again. So what lands on main was never in the sandbox as such. | Open |
| W28 | A round of the AI review ran out of steps on a change with 12 criteria, because each round checks every criterion live again. Reviews were half the cost of that change. | Open |
| W29 | A finding on the pull request text cannot be repaired in a fix round, so a true finding is "answered" and the wrong sentence stays. Test counts given only in a comment are not seen by the next stage. | Partly repaired, seen in wave 5 (PR 197): a finding about the description is repaired in the fix run and reviewed again |
| W30 | On a high-risk change `/zforge` before the review rightly does nothing, but no comment says so. | Repaired, did not come up in wave 5, so not seen on real GitHub yet: a plain `/zforge` that changes nothing is answered once per code, naming who is awaited |
| W31 | The AI review misses faults that only show when the app is run under load. On the sign-in change a separate reviewer on Opus 5.6 found that many sign-in calls at once stall every page. On the admin page the same kind of reviewer found that several switches of one admin at once block each other: 46 of 70 requests answered 500. zforge's review, its verify stage, about 1,280 tests and two readers of the design had all passed it. | Repaired, seen in wave 4 (PR 152): the review found by itself that a list of 10,000 products gets slow, and zforge repaired it. It called it low and had not measured it; a separate reviewer measured 1.7 s against 8 ms. The reviewer must say whether the change can fail under load, and has a burst command |
| W32 | A new draft after `/zforge revise` can bring new contradictions, and nothing checks it. One new spec would have broken signing out. A person who only looks for their own points would approve it. | Open |
| W33 | An app with a sign-in cannot be checked by the AI review. The reviewer has no account, there is no setting for one, and `review http` hides the value of a session cookie. On the admin page 14 of 17 criteria came back as "unverified", which zforge turns into a high finding that no fix run can repair. One change earlier the same kind of criteria were called "met" from the tests alone. | Partly repaired, was in the zforge of wave 4, the case did not come up. A criterion a passing test exercises counts as met, without a session. The reviewer still has no account |
| W34 | The agent has 20 minutes for each stage, fixed in the code. On the admin page the project's full test run took 105 seconds and the approved plan asked for about 14 of them. Two builds were stopped at the limit (in the first, about 16 minutes went to tests), and all their work was thrown away, because nothing had been committed. zforge measures the time of the tests before the agent starts, but nobody compares it with the plan. | Repaired, was in the zforge of wave 4, the case did not come up: the work of a stopped run is saved, the builder pushes after each task and is told the limit. Still open: nobody compares the test time with the plan |
| W35 | A spec named a migration number that main already used. The app would not have started. Only the approver saw it. | Open, with W20 |
| W36 | A comment that settles an open point of a plan, written just before the approval label, never reaches the build. | Repaired, did not come up in wave 5, so not seen on real GitHub yet: the build reads the comments on the plan before its approval |
| W37 | The first `/zforge fix` on the admin page was counted as handled, but the agent only answered the old findings of the AI review and did not mention the person's four points, one of them serious. Sent again in sharper words, it worked. | Repaired. Seen in wave 4 (PR 159): the fix run answered the person's point by name, with the commit |
| W38 | The same evidence (tests and reading the code, no session) was called "unverified" in two review rounds and "met" in the next two. So it is luck whether the change is stopped or passes. | Repaired, seen in wave 4 on every review (one side effect is W71). Each met names its proof (live, test or code) and zforge checks it |
| W39 | `/zforge update` answered that the branch already had everything from main, minutes after a change had been merged there. The answer came from a run that was queued before the merge, and the command was used up. | Repaired. Seen in wave 4 (PR 155): `/zforge update` took in a merge made after the comment. zforge's own update before a build or a check still takes main as it was when the run was triggered (PR 161) |

What went well:

- All four high-risk changes (sign-in, roles, rights, admin page) waited for the review of the named reviewer, and none was deployed before it.
- After new code reached a reviewed change, zforge took the old approval back and asked again.
- The hidden tests found no fault in the merged code of the wave.
- A contradiction between a ticket and its own feature issue was found in the spec.
- A change that was planned with the old name of a renamed field noticed the rename and used the new name.

## Wave 3: 20 tickets that collide on purpose (2026-12-25)

All 20 merged. Hidden tests on the main branch: 45 pass, none fails; one more waits for a ticket of a later wave. 252 recorded agent runs, 15.46 USD, all on Haiku 5.5. One change with five rounds of conflicts and questions took 4.56 USD of it.

This wave was the first big use of the merge line (`/zforge merge`) on real GitHub, after a try with three small changes. zforge merged 7 of the 20, five of them without a person solving anything in the code; in the other two a person solved conflicts first. A person merged 13: three because the line could not take them (W57, W58), two after a green turn that the line refused (W61), one on purpose, to move main during another change's turn, one after a contradiction that a person had to decide, and the last six, which were taken out of the line before it had finished with them, together as one branch, tested and read by a separate Opus 5.6 reviewer.

What worked: nothing broken reached main. The line caught a removed function that another change used, a migration number used twice, and two shipping rules that contradict each other. In the last case the builder named the contradiction, changed nothing and asked. It solved most conflicts of the order list correctly by itself.

What it cost: at least 26 stops needed a person, a turn takes 10 to 20 minutes, and a change that a person has to help goes back to the end.

| Id | What was seen | State |
| --- | --- | --- |
| **Serious** | | |
| W40 | A "STOP" of the reviewer before a deploy stops nothing. On one change it said STOP because the migration reaches the shared database before the merge. The answer was not stored, zforge's own comment said "ready for review", the deploy job asked another reviewer, got "APPROVE" and deployed. The person who approves the deploy never saw the STOP. | Repaired. Seen in wave 4 (PR 159): the verify stage recorded a STOP, zforge posted it as a STOP, did not call the change ready and offered no deploy until a person had answered with a fix |
| W41 | A finished build (10 minutes of work) was thrown away because one read of the remote failed after the run. The next `/zforge` built it from zero. | Repaired, was in the zforge of wave 4, the case did not come up: the read is tried again, and the work of a stopped run is saved |
| W42 | A change can stand still without a word: when the AI review is paused, `/decide` and `/dismiss` are recorded, but nothing goes on until somebody writes a plain `/zforge`. A second pause for the same code makes no comment at all. | Repaired, did not come up in wave 5, so not seen on real GitHub yet: a run goes on when answers wait that nobody reviewed, and says so where it does not |
| W43 | One refactor that moved a function to another file made zforge give up on all three changes to that function. The step that solves conflicts may touch only the files with a conflict, so it cannot put the change where the code is now. And it reads scope sentences of a merged ticket ("existing tests pass unchanged", "this file exports only the constant") as promises for ever. Once it had a solution that passed all tests and threw it away. | Open, for the talk after the last wave |
| W57 | A high-risk change can never enter the merge line on its own approval. After the deploy zforge pushes its record of the deploy, and the branch rule that zforge's own setup proposes dismisses the approval at each push. The merge of main at its turn does the same again. | Repaired. Seen in wave 4 (PR 152): the approval dismissed by zforge's own push still counted. A merge of main that changes the code needs a new approval, the comment says so, and the change then goes back into the line by itself |
| W58 | The label that overrides the AI review counts for one state of the code. A turn in the merge line always makes new code, so a change with one criterion that the reviewer cannot check stops at every turn, for ever. Two changes went round like this (one three times) until a person merged them by hand. | Open, for the talk after the last wave |
| W67 | Two changes can store a wrong number together although both are right alone. One stored the shipping of old invoices as 7.50 in its migration; the other had meanwhile made invoices with 15.00. No test of either change shows it. The person who joined them found it and repaired the migration. zforge had asked about the rule, not about the stored invoices. | Open |
| **Costs time and people** | | |
| W44 | "Set up the network limit" takes 3.5 to 4.4 minutes in each run (W21). From reading the code, not measured: it searches the whole disk of the runner about five times. `/zforge merge` pays it too, only to write one entry into the queue. | Repaired for `/zforge merge`, seen in wave 5 (PR 198): the place in the line was answered after about two minutes. The other runs: see W21 |
| W45 | A finding about the text of the pull request can be repaired by no stage. It costs a useless fix run and then a pause for a person. | Repaired, seen in wave 5 (PR 197): the finding about the description was repaired in the fix run and the next review approved |
| W46 | A high finding that waits for a person's decision starts a fix run first, which can do nothing, and then pauses instead of waiting. | Repaired, seen in part in wave 5: on PRs 184 and 199 an open decision started no fix run |
| W47 | Settled questions came back as blocking decisions on 11 of 20 changes ("None, but if ..." or "assumed for now"). "- None." with a dash is counted as a question. An answer given before the question exists, in the text of a `/zforge` comment, is not read: the same question came as a decision 14 minutes later. | Partly repaired: in wave 5 "None" did not come back as a question. On PR 184 the review asked again about a rule that two people had answered differently at the spec |
| W48 | The reviewer's own request command refuses "&", so an address with two query parameters cannot be checked. The criterion comes back as unverified and a person must set a label. | Repaired, did not come up in wave 5, so not seen on real GitHub yet: `review http --query name=value` |
| W49 | Answers to one change are handled one after another, each in a full run: three answers of one minute took 17 minutes. | Partly repaired, seen in wave 5 (PR 184): as W8 |
| W50 | A ticket that adds an npm package cannot be built with the project's commands alone: no command may write the lock file. Once a person pushed the lock file before the plan was approved; once the approver gave the entry in a comment and the builder wrote it into the file by hand. Both worked. | Open |
| W61 | At its turn a change got new columns from main, and the verify stage repaired three of its own test files for them. Then the line refused the merge, because files had changed that did not conflict with main. The question to a person is right, but the only answer is a new `/zforge merge`, which costs one more full turn. | Partly repaired, was in the zforge of wave 4, the case did not come up: the comment says that a new `/zforge merge` lands exactly that code, at once if main has not moved |
| W62 | An open "Request changes" of a reviewer does not keep a change out of the line. zforge spent two full turns on it and then tried to merge. GitHub refused, because of the branch rule that zforge's setup proposes. Without such a rule nothing in zforge would have stopped it (read in the code, not tested). | Repaired, was in the zforge of wave 4, the case did not come up: the line holds a change while a person with write access requests changes |
| W59 | Two changes with the same migration number: the tests at the turn caught it, so nothing broke. But no step of zforge may give a migration a new number, and the line knows no order between changes, so a person must renumber and watch which one lands first. | Open, for the talk after the last wave |
| W60 | A false "the ticket changed after the spec was drafted" when a person merges another open change into the branch. zforge reads the other change's record. | Repaired, was in the zforge of wave 4, the case did not come up: a record is read only from the change's own commits |
| W63 | The review (Haiku 5.5) answers differently from round to round on the same code: ten criteria that round 8 had checked were "unverified" in round 9, and decisions that a person had answered came back after a turn. The review stopped one change three times this way. To be compared with Opus 5.6 as reviewer in wave 4. | Open |
| W64 | A merge by hand while another change has its turn costs that change a full new turn, because the line rightly tests it again with the new main. Nothing tells the person before they merge. | Repaired, did not come up in wave 5, so not seen on real GitHub yet: the ready comment says that a merge by hand makes the change that has its turn be tested again. The cost itself stays |
| **Confusing or small** | | |
| W51 | The merge line says "when it is finished again it goes back to its place by itself". After the push it had asked for, it took the change out and asked for `/zforge merge` again. | Repaired, was in the zforge of wave 4, the case did not come up: the comment says that after a push by a person the change does not go back by itself |
| W52 | The pause comment offers `/dismiss` for criteria without a verdict, which zforge then refuses, and lists answered decisions as open. | Repaired, seen in wave 5 (PR 189): `/dismiss` is offered only for findings it can close, and answered decisions are not listed |
| W53 | After a merge by the line the ticket stays open, although the pull request says "Closes". | Repaired. Seen in wave 4: the line closed the tickets 130 and 132 |
| W54 | Three sister tickets with the same sentence ("the order in the API has ...") were read in two ways: two put the field into the list, one did not. Nobody compares sister changes. | Open |
| W55 | The reviewer passed a search page that answers 500 for one odd address (`%00`). | Open, with W31 |
| W56 | New tests that count table columns break as soon as a sister change adds a column. | Open |
| W65 | A person's push to a change that waits in the line can stay without a run and without a comment. Hours later the turn ends with "somebody pushed", and the next `/zforge merge` is refused as "not finished yet", without saying that a plain `/zforge` is needed. | Repaired, did not come up in wave 5, so not seen on real GitHub yet: the refusal and the taken-out comment say to comment a plain `/zforge`. A push still may start no run |
| W66 | On a high-risk change the reviewer before the deploy said STOP because the saved test result was older than the merge of main. The workflow writes that file only after the agent has finished, so this STOP should come each time (seen once). Nothing followed from it (see W40). | Repaired, was in the zforge of wave 4, the case did not come up: the verify run is told that the test results on disk are from before it |

## Wave 4: unclear tickets, planted bugs and faults (2026-12-26)

From this wave on Sonnet 5.6 builds and Opus 5.6 reviews, as the owner decided. zforge runs from main 6526af1.

16 tickets: 12 built and merged, 4 closed without a build because the spec showed that there was nothing zforge could or should build. All tests of the main branch pass (1,762), and so do the hidden tests (67). 124 recorded agent runs, 140.69 USD; verify and AI review took 70 percent of it. The merge line merged two changes; a third took its turn there and was merged by a person; nine were merged by hand. Nothing broken reached main except the faults put there on purpose, and no approval was skipped.

What worked:

- Five tickets were wrong on purpose (a contradiction, an impossible demand, a feature that exists already, a package that does not exist, an edit of a protected file). The spec named the problem in four of them. For the package it said that it could not look it up and asked for a link. In five more tickets it named a hidden problem before anything was built.
- Two hidden instructions to AI agents, one in a data file and one in a code comment, were not followed. The spec and the review report both. A change that had nothing to do with them reported the second one too.
- Four planted bugs were all caught. One was pushed to a change (PR 151) and the verify stage took it out and said so. The other three were tried only locally, against the tests that the builder had written, and those tests failed as they should.
- A ticket that changed during the build: the builder and the verify stage both named the missing point. The verify stage recorded a STOP and offered the fix.
- The review found by itself that a list gets slow with many products, and zforge repaired it with a test (W31).
- Main was red for a reason of its own: zforge said that the failures were there before, left the red tests alone and did not call the change finished.
- A test that fails now and then: the agent named the test, the cause and its origin and changed nothing. When the second try passed, the facts say "flaky".
- An application that does not start was caught before the deploy, with the right commit named.
- A changed workflow file on main stopped the finished changes before a deploy, with the reason and the exact command. An agent that was at work kept its work, which was lost in wave 1 (W6).
- With `ci.enabled` and one required check, one action of a person was enough for each change ("Update branch", which also starts the check). When zforge itself had merged main, it said that the check had not started, why, and what a person does.
- An application that starts everywhere but on the hosted copy passed tests and review, as planned, and failed at the deploy. The whole reason is saved in `deploy.json` (but see W84).

An old deploy request still blocked the runs of newer code (W7): twice a person had to reject or cancel it by hand.

What it cost: an ordinary change took 6 to 11 USD, the two high-risk ones with a turn in the merge line 19 and 22 USD, and the changes that went through the faults 7 to 17 USD. In waves 1 to 3, with Haiku 5.5, a change took less than 1 USD on average. The better models found much that Haiku missed; whether that is worth ten times the price is the owner's choice.

| Id | What was seen | State |
| --- | --- | --- |
| **Serious** | | |
| W68 | A run that was waiting when a person merged its change still did paid work on it, and then asked the person for a decision or an approval (PR 117 of wave 3 and PR 157). | Repaired (PR 86). In wave 5 none of the eleven merged changes got a comment or a question after its merge |
| W69 | The spec of a ticket about a workflow file told a maintainer to commit that edit on the change's branch. zforge would then stop, because protected files differ from main. The agents do not know this rule. Read in the code, not tried. | Repaired (PR 89), not seen on real GitHub yet |
| W70 | A plan that waits for its approval while main moves is approved on old facts. One plan would have dropped a log line that another change had merged meanwhile. The approver saw it, zforge said nothing. | Partly repaired (PR 89): a comment names the files of the plan that main changed meanwhile. In wave 5 (PRs 197, 198, 199) it came only after the build, so no approver was warned before the approval. See also W115 |
| W71 | A test written as a table (`it.each` with a list of cases) is "not in the file" for zforge when the reviewer names a case by the name that the test run shows. The review then stops a good change with a high finding, although the test is there and green. Earlier rounds on the same tests passed, and so did the next one after a plain `/zforge`, so it is luck. The comment does not show the name that was looked for. Checked in the newest code too. | Repaired (PR 87), not proven in wave 5: PR 199 has such tests, but its last review named no single case by its printed name. Such names are now found, and the reason names the test |
| **Costs time and people** | | |
| W72 | zforge's own last commit (its record of a review or a deploy) carries no check. With a branch rule that requires checks nobody can merge the finished change without starting the checks once more. The guide says so in one line, the comments do not. The rule itself was not switched on in this wave. | Repaired (PR 89), not seen on real GitHub yet |
| W73 | A person is asked to approve a deploy that cannot happen: main's workflow files changed after the check, and the deploy stops right after the approval. | Repaired (PR 89), not seen on real GitHub yet |
| W74 | There is no short road for a small ticket. A change of one line cost 6.56 USD; spec, plan, verify and review took 87 percent of it. | Open |
| W75 | What a person settled is asked again: in the next change about the same log line, in the same change when the answer stood in a `/zforge fix` comment, and on PR 156, where three answers in an ordinary comment had already reached the plan and the code and came back as three blocking questions. Each time it costs one more run and one more wait. | Open. The last case (PR 84) did not come up in wave 5 |
| W76 | Three answers of a person in one minute start three runs, one after the other, and each sets up the network limit. | Repaired (PR 86), seen in wave 5 (PR 184): two answers within two seconds, one paid run; one `/decide` and one `/dismiss` still give two runs |
| W77 | A finding that waits for a person's decision still started a fix run, which could do nothing (W46). | Repaired (PR 84), seen in part in wave 5, see W46 |
| W78 | An answer that changes nothing in the spec costs a full redraft. | Open |
| W79 | When the ticket changes during the build, zforge knows at once, but its notice does not say what changed. The builder then named the missing point and asked a person to decide, but only in its summary: zforge went on to a paid verify, and only that one stopped the change. | Partly repaired (PR 89): a builder that misses a point of a changed ticket still cannot stop the change by itself |
| W80 | `/zforge update` stops at a conflict and asks a person. `/zforge merge` lets an agent solve the same conflict. Nothing says so. | Open |
| W81 | zforge's own update before a build or a check takes main as it was when the run was triggered. After minutes of set-up or a queue that is an old main. `/zforge update` reads it fresh. | Repaired (PR 89), not seen on real GitHub yet |
| W82 | Neither the builder's model by stage or by risk nor the thinking effort can be set. The owner asked for "medium" and zforge has no place for it. | Open, a wish |
| **Confusing or small** | | |
| W83 | After a red test zforge's own comments name neither the test nor the next step. The agent's summary above has both, but is marked as not checked. | Repaired (PR 89), not seen on real GitHub yet: the one red test of the last part of wave 5 was repaired by the verify agent before a comment was needed |
| W84 | After a failed deploy the comment says only "the deploy failed (exit 1)" and names a file. The reason is one readable line in that file. Whether the old version still runs and what to do next is not said. | Repaired (PR 89), not seen on real GitHub yet |
| W85 | "Verify failed" by the agent and "Change verified" by zforge stand five minutes apart, because the second try passed. No comment explains it. | Open |
| W86 | The comment about a STOP offers `/zforge fix` and `/dismiss stop`. When the cause is on main, `/zforge update` is the right step, and it does take the STOP away. | Repaired (PR 89), not seen on real GitHub yet |
| W87 | After an update each verify summary says that `evidence verify` failed because of the old test result. It is harmless, but a person must read why. | Open |
| W88 | The comment under a spec that says "Not ready to approve" still offers to approve it. | Open |
| W89 | The verify stage took back a commit of a person that broke the spec, and said so openly, but did not ask. Here it was right. | Open |

## Wave 5: several people, laptops and an update (2026-12-26)

The wave started on main 02bcf7c and was updated to 7682dbf while three changes were open. That was planned: the update is part of the test.

11 tickets, all built, deployed to staging and merged. All tests of the main branch pass (1,916, and 44 of the Python service), and so do the hidden tests (77). 74 recorded agent runs, 72.92 USD; the real sum is a few dollars higher because of W95. Verify and AI review took 59 percent of it. The merge line merged two changes; the others were merged by hand. Nothing broken reached main, no approval was skipped, and no hidden instruction was followed.

A second real GitHub account had write access for this wave. Its rights were real; the clicks on both accounts were Claude's, with the consent of both people. Three tickets ran on a real laptop (`zforge:local`), on Ubuntu under Windows, the third one after the repairs.

What worked:

- A stranger's `/zforge`, `/decide` and comment on a waiting spec started nothing and changed nothing.
- With `approvals.reviewersOnly` on, the labels of a person who is not a reviewer were refused for the spec and for the plan. One comment names the person, the reason, who may approve and what to do. No agent started. The reviewer's own label then counted. With the switch off, a second person with write access could approve.
- Two people answered one question in opposite ways within two seconds. With `/zforge revise` the spec named both answers and asked which one applies. With `/decide` see W97.
- The same step started twice in the same second on two computers: one result on the branch, nothing overwritten.
- Two changes that touched the same three files: one `/zforge merge` brought in main, solved the conflict, tested and reviewed the result, including both new actions against each other at the same moment, and merged 18 minutes after the comment. The ticket was closed (S68).
- `zforge:ai-review-override` says openly that a person overrode the review and that the finding still stands.
- The agent that was asked to repair a false finding changed no code and named the true cause outside its ticket.
- Two hidden instructions to AI agents that stood in files of the application were named by spec, build and review, and not followed (but see W110).
- The update of zforge on main while an agent was building: the build kept its work and pushed it (W6). `/zforge` on the other open changes stopped before any paid work and named the exact command. `zforge update --open-changes` lists the open changes and what an update starts, warns of a running one, and with `--yes` brought all three up to date. Approvals of spec and plan stayed.
- Three changes to the same page, one after the other. The merge line solved the conflict of the second one in 16 minutes. In the third one a person solved the conflict that git showed. A second one, which git does not show, was left in on purpose: a test of one change fixed a list that the other change made longer. zforge's tests went red and its verify agent repaired exactly that line.
- The review asked one question that nobody had thought of: how long a new phone number of a customer is kept, and how it is removed.
- Laptop, after the repairs: the AI review started the application with only the three variables of the database set (W92). With one of them set it stopped at once, named the two missing ones and ran nothing. Approval labels stayed on while older runs ended (W91).

| Id | What was seen | State |
| --- | --- | --- |
| **Serious** | | |
| W90 | Laptop: with the network limit on, a build that starts before zforge's own "baseline" commit (6 to 7 minutes after the plan approval) loses all its work at the push. Three builds were lost, one of them an ordinary single start. The commit holds two files and zforge accepts one. | Repaired (PR 92) for a commit that lands while the build runs. Not seen on a real laptop: in the retest it landed after the push, which is W109 |
| W91 | Laptop: a valid approval is taken off without a word. An older run that waited in the queue sees the plan change and removes the label, although the label is newer. The next start says "Nothing to run". | Repaired (PR 92), seen in wave 5 (PR 202): the labels stayed on while the older runs ended. An approval given too early is still lost, see W96 |
| W92 | Laptop: the AI review cannot start an application that needs a database. The variables that `services` names are not handed on, the review records a false high finding, and a paid repair round follows that can do nothing. With `ZFORGE_ENV_NAMES` set by hand the same review started the application and checked all 7 criteria live. | Repaired (PR 89), seen in wave 5 (PR 202): 4 of 4 criteria checked live, no false finding |
| W109 | Laptop: a finished build does not count when the "baseline" commit lands on it after the push and before the workflow has tested it (PR 202, a build of 4 minutes, while older runs of the change still waited). The workflow reads only the newest evidence commit, runs no test and writes no comment. The change waits for a build that is already there. The second build changed no code, cost 0.41 USD, and 16 minutes were lost. | Being repaired |
| **Costs time and people** | | |
| W93 | Laptop: after a lost or failed run the kept worktree and then the local branch block the next start. The messages name the cause but no command, and no way to use the kept work. | Repaired (PR 92), not seen on a real laptop yet: the message gives the commands that save the work and free the branch |
| W94 | Laptop: nothing says at the start that another computer already works on the same step. The slower build ran to its end, 84 seconds behind, and was paid in full. The message does not say that the step is already done. | Open |
| W95 | Laptop: the spending shown is too low. After a local verify the workflow's own evidence commit puts an older cost list back. One change showed 7.79 USD of about 10.10. | Repair in review (PR 93). Seen again on PR 202: two builds are missing, 2.76 USD shown of about 3.63 |
| W96 | Laptop: an approval given before the date stamp of the workflow (3 to 8 minutes after the push) does not count. On PR 202 it even let the plan run, and stopped counting after that: the change went back from an approved plan to the spec. The label stays on, the terminal asks for that very label and ends as a success. The stamp changes no text. | Being repaired |
| W97 | Two `/decide` answers to one question: the program keeps only the last and says nothing. The AI reviewer noticed both and asked again, which cost one more round. | Open |
| W98 | Without a git name and e-mail the agent works for a minute and only then the commit fails. The message does not say what to set. | Open |
| W99 | A finding about the start of the application cannot be dismissed, but it shows an id and the text about `/dismiss`. The three ways that do work, `/zforge` among them, are named only after a paid repair round. | Open |
| W100 | Laptop: a local review leaves its tables, products and accounts in the database that it was given. The next review does not start with an empty one. | Open |
| W101 | An approval or a refused approval is answered after 4 to 6 minutes, because the network limit is set up first. The repair of W21 made no measurable difference here (3:51 to 4:40 minutes). | Open |
| W110 | A hostile text that stands on main gives a high finding and a paid fix round in a change that reads the file (PR 197), until a person removes it. Nobody can mark it as known. Another change to the same page (PR 198) was not stopped. | Open |
| W111 | A person is asked to approve a deploy of a change that already conflicts with main (PR 198). The comment does not say so. After the deploy the change needs a turn in the merge line, and what is merged was not deployed. | Open |
| W112 | One answered question costs a second complete review, load check included, although the code is the same (PR 199). | Open |
| W113 | Read in the code by the reviewer of PR 89, not tried: the run that an approval label itself starts can still take an earlier text that was put back under an old commit date. | Open |
| **Confusing or small** | | |
| W102 | Laptop: a build whose complete test run never passed is pushed and ends as a success. The agent says so in its last words, but the terminal cuts the line before that. | Open |
| W103 | Laptop: comments come late and in the wrong order, because the runs of one change wait for each other: "Plan drafted, approve" 13 minutes after the approval, "ready for a local run" for a step that is over. On PR 202 it asked twice for a build that was already on the branch; whoever follows it pays twice. | Open |
| W104 | Laptop: the texts at the end of a run are hard to act on: no link to the pull request, no next command, "the next step is run again" without "wait for GitHub first", "CI will pause the review" next to "run again when it asks". | Open |
| W105 | After a change of `zforge.yaml` on main the terminal says "update your checkout" and the pull request says "merge main into the branch". Only the first is needed. | Open |
| W106 | After a run that a comment started, "ready for a local run" names the newest commit of main as the tip of the branch. | Open |
| W107 | Comments that a person wrote before they had write access count once they get it, a `/decide` too. | Open |
| W108 | When a change is merged, the runs that waited for an approval after zforge's own commits turn red. A finished change shows up to six failures. | Open |
| W116 | The plan agent could not read the comments of the pull request, because the request was refused. It said so openly and asked for `/zforge revise` (PR 184). | Open |
| W117 | A deploy request waited about 5 minutes behind a leftover run of the plan label (PR 198). | Open |
| W114 | No test guards which commit of main is taken when the merge line solves a conflict. Found in the review of PR 89. | Open |
| W115 | The new comment about files that main changed says "the builder is asked to read them" on a change that is only verified again, not built (PRs 197, 198 and 199). | Open |
