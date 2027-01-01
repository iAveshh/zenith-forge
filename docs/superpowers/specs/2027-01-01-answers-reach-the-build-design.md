# A person's answer reaches the build: design

Status: built with the release after 2.3.0. Source: zforge-trial-pastebin PR 185 and PR 191 (2027-01-01).

## What went wrong

A build stopped and told the person: "Reply here with … Then start the build again." The person did so, and the next build stopped at the same point and asked again. `command people` writes `zforge-work/people.md` for the agent, but for a build it takes plain comments only up to the plan approval (`peopleFor` in `src/github/command.ts`). A comment after it is in no file of any run. Words on the lines below a bare `/zforge` are left out too. Before the verification `/zforge fix` is refused, so at that time no way to answer worked.

## Choice

1. **The next runs read the answer** (chosen). Agents already tell people to do this, and it is what a person does without being told.
2. Only name commands that work. Between the plan approval and the verification there is none, so this alone repairs nothing.

With 1, agents and zforge's own stop comment also name the way that works at each stage, since a plain comment starts no run.

## Rules

- **Which texts.** Comments in the pull request's conversation after the plan was written (a small ticket without a plan: after the time whose words go with the spec approval, and when there is no such time, after the spec was written), plain ones and the words on the lines below a bare `/zforge`. A text that today's rules already pass on is not taken twice. Other commands keep their own rules: an edited `/decide`, `/zforge fix` or `/zforge revise` still does not count. An edited plain comment counts and is marked as edited, so that no words are lost in silence.
- **Whose.** People with write access, never a bot, as for every other text of `people.md`. With `approvals.reviewersOnly` only unedited comments of the people who may approve the plan: an answer can differ from it, and everybody with write access can edit another person's comment. The file says how many comments were left out for that reason. Where only they count, the build takes the plain comments of the plan only when the time of its approval is known, and the file also says when words that go with the spec approval are left out because they were edited after that time. Only an approval of the plan by one of them ends the window of the plan. Without a plan, what is written or edited after the spec approval is an answer, also while the spec window is still open.
- **Strangers.** Anybody can comment on a public repository. Answers and the older texts are looked up apart (30 authors and 10), owners, members and collaborators first. So a stranger's comments do not push out a member's, but more than that many others who come first or later can. A stranger's comments take no places and no room. When an author could not be looked up, the file says so. A failed lookup gives an error, never silence.
- **Which stages.** `build`, `verify`, `ai-review` and `ai-fix`, so that the verifier and the reviewer do not undo what the person settled. `build` and `verify` read them without an end. `ai-review` and `ai-fix` read those written before the first round of the AI reviewer: from then on `/decide` and `/zforge fix` are the ways, and a plain reply still answers no decision. An answer edited after that is left out there, and the file says so. After that round the way is `/zforge fix`, also when a later verification does not pass: agents and the stop comment name it.
- **What the agent does with it.** It stays data under the UNTRUSTED header and changes no rule, gate or right. The file marks these texts "after the plan was written", without a plan "after the spec was approved" or "after the spec was written". Where one answers a question of an earlier run or corrects the plan, the agent follows it and says in its summary what differs from the plan. Work that the ticket does not ask for needs a new ticket.
- **Room.** The newest five of these texts (by the later of writing and editing) come first and share 8 KB of their own. Then come the words of the spec window, the other texts of today's rules and the remaining answers. An answer of more than 7.5 KB is cut by bytes. The file says when one is left out or cut.
- Nothing starts by itself: the person comments `/zforge`, or runs `zforge run <id>` for a local change.
- What the approval of the spec settles does not change.

## Not done

A plain comment does not start a run, because people also talk to each other on a pull request.
