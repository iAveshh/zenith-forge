<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Take the short road for a small ticket

A small ticket can take a shorter road, without a separate plan. You choose it with the label `zforge:small`. zforge never chooses it for you.

**We recommend it for small, low-risk tickets.** In a first trial with six tickets on GitHub:

| Ticket | Cost up to the deploy, at API prices | Approvals before the deploy |
|---|---|---|
| Four that stayed small | 1.79 to 2.53 USD | one less than on the normal road |
| One similar ticket on the normal road | 3.39 USD | 2 |
| One that grew too large | 4.15 USD, so it saved nothing | 2 |

The AI review found both mistakes that we had hidden for it. Six tickets are few, so look at your own numbers too.

## Choose it

1. Add `zforge:small` to the issue or to the pull request, **before you approve the spec**. You need write access. With `approvals.reviewersOnly: true` only a reviewer's label counts.
2. Read the comment that asks for the spec approval. When the label was on before that comment, it says `Short road: no separate plan and no separate check by the builder, chosen by <login>.` or why the label does not count.
3. Approve the spec as usual.

The agent may suggest the label in that same comment. Then add it to the **pull request** before you approve: zforge answers with a comment of its own that names the short road. A label added to the issue at that time still counts, but it starts no run, so zforge says nothing before you approve.

A label added after the approval does not count until the spec is approved again.

## What is skipped and what stays

| Skipped | Stays |
|---|---|
| The separate plan and its approval | The spec and your approval of it |
| The builder's own check: its review, its security review and its checkpoints | zforge runs your tests itself |
| | The independent AI review, which also does the security review |
| | The deploy approval, your own CI and the merge, as your settings say |

When a test fails, or the description has no line for an acceptance criterion, the verify agent runs as usual and repairs it.

There is no short road:

- for a high-risk change;
- when the AI review is switched off (Copilot has none);
- when `smallTickets.enabled` is `false`.

The label `zforge:ai-review-override` does not count on the short road. First take the change back to the normal road, as below.

## What counts as small

At most 25 added and removed lines in at most 3 files. zforge measures this itself after each push of code.

- Not counted: test folders, test files, `docs/` and `*.md` files. A deleted file always counts.
- Never small: a change to a database migration, a package or lock file, a Dockerfile, `.github/` or an agent setting, and a binary file or a symbolic link.

You can change the numbers and both lists: see [settings](../settings.md).

## When the change turns out larger

zforge stops after the build. It merges nothing, deploys nothing and starts no further agent. One comment, headed "This change no longer fits the short road", says why and asks you to choose:

1. **Add `zforge:plan-approved`** to accept the change as built. The full check then runs, and the change stays on the normal road. The label counts only when you add it after that comment. If it is already there, remove it and add it again. When the code changes while zforge waits, add it again too.
2. **Comment `/zforge fix`** and say what to leave out. The comment offers this only when a smaller change would help. When a whole file must go, the agent can delete it with a plain `git rm`. You can also delete it yourself on the pull request's branch.

The same stop can come later, when a repair or a merge of the default branch makes the change too large. It also comes when you remove `zforge:small` after the build. Removing a label starts no run by itself, so comment `/zforge`.

After the build, `/zforge revise` is refused. If the ticket changed, approve the spec again and use `/zforge fix`, or open a new ticket.

## See also

- [Daily use](../daily-use.md)
- [How it works](../how-it-works.md)
- [Settings](../settings.md)
