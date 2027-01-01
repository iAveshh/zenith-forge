<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Start changes from Jira tickets

A Jira ticket can start a change. zforge comments back on the ticket and links the pull request. Jira Cloud only.

A ticket is the description of the work. Approvals still happen on the GitHub pull request, and zforge never changes a ticket's status. GitHub issues keep working too.

## Before you start

- A Jira account that only zforge uses, shared by your team. It must see the project, comment and add links.
- An API token for that account.
- zforge already set up in your repository.

## Set it up

1. Run this with your project key and site. It opens a pull request with `zforge.yaml`, the new workflow and `.zforge/jira-ticket-template.md`.

   ```bash
   zforge settings set jira.projectKey ABC jira.tickets true jira.site example.atlassian.net
   ```

2. Store the account's token. The command asks for the value:

   ```
   gh secret set JIRA_API_TOKEN --repo <owner>/<repo>
   ```

3. Store the account's e-mail address the same way, as the secret `JIRA_EMAIL`. You can set `jira.email` in `zforge.yaml` instead, but not on a public repository.

   ```
   gh secret set JIRA_EMAIL --repo <owner>/<repo>
   ```

4. Merge the pull request.

To edit by hand instead, add this to `zforge.yaml`. Then run `zforge install --target .` ([Set up by hand](set-up-by-hand.md)), commit every file it wrote, and merge.

```yaml
jira:
  projectKey: ABC
  tickets: true
  site: example.atlassian.net
```

## Start a change

1. Write the ticket description with these headings, in Jira's "Heading 2" style. The first two are required:
   - Problem
   - Desired outcome
   - Acceptance criteria
   - Links and context
   - Out of scope
2. Add the label `zforge` to the ticket.
3. On GitHub, open Actions, then zforge, then Run workflow. Enter the ticket key, such as `ABC-123`. Or run:

   ```
   gh workflow run zforge.yml -f change=ABC-123
   ```

4. You see "Zforge started work on ABC-123" on the ticket, then a branch `zforge/ABC-123` and a pull request.

You need write access to the repository to start a run. A Jira automation rule cannot start one.

## Follow it

zforge posts comments on the ticket for these events: spec or plan ready, a question of the spec that needs an answer, review ready, waiting for a reviewer, deploy waiting, started or finished, ticket changed, run failed and usage limit reached. It also says when a change no longer fits the [short road](small-tickets.md), or was accepted as built. It also adds one link to the pull request.

Approve on GitHub, as for any change. If you edit the ticket's title or description after the spec was drafted, approve the spec again. A [question of the spec](../daily-use.md#open-questions-of-a-spec) that needs an answer is answered on the pull request, and no label is needed for that.

## Parts and blockers

- A ticket with open child tickets does not start. Label and start the children instead.
- A ticket that another open ticket blocks stops with a comment. Start it again when the blocker is done. The link type is `Blocks`, or set `jira.blocksLinkType`.

## Optional settings

| Setting | What it does |
|---|---|
| `jira.people` | Maps Jira account ids to GitHub logins. |
| `jira.cloudId` | Use instead of `jira.site`. Set exactly one. |

Without `jira.people`, the agent sees no ticket comments, and zforge mentions nobody. With it, comments count only from mapped people who have write access.

Setting `jira.projectKey` without `tickets: true` has a different effect. Every GitHub issue must then contain a ticket id such as `ABC-123`.

## Run a Jira ticket on your own computer

1. Set `JIRA_EMAIL` and `JIRA_API_TOKEN` in your shell, using your own Jira account.
2. Run `zforge run ABC-123`. See [Local runs](local-runs.md).

## Fix sign-in problems

The scheduled health check fails with "Jira token refused or expired" when the token is bad. API tokens expire, so renew it.

A "Jira answered 404" message can also mean a wrong e-mail. The e-mail must belong to the account that made the token.

## Limits

- The token reaches only the workflow steps that read the ticket, report to it or check the token. The agent, your tests and the deploy never see it.
- Anyone who can push can open a pull request from `zforge/ABC-123` and so cause notices on that ticket.
- A ticket that was already delivered is not run again. Create a new one.
- Jira support has limited testing on other sites and plans. See [status](../status.md).

## See also

- [Daily use](../daily-use.md)
- [Local runs](local-runs.md)
- [Settings](../settings.md)
- [Security](../security.md)
