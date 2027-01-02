# Production alerts that open tickets

Status: approach chosen by the owner on 2027-01-02 ("Alerts first, zforge fetches them"). Text approved and merged (PR 137). Part 1 (`sentry` and `glitchtip`) and part 2 (`command`) are built. `command` was tried on real GitHub on 2027-01-02 (`acceptance/alerts.md`); Sentry itself was not. Feature flags are a separate project and come after this one.

## Why

zforge ends at the merge. What breaks in production does not come back to it: a person has to see the error in the monitoring tool and write the ticket by hand. zforge should write that ticket, and a person should decide whether zforge works on it.

## Goals

- A serious error in production becomes one clean ticket, without a person copying anything.
- Nothing starts by itself. A person adds the label `zforge`, as for every ticket.
- Hostile text and personal data from an alert never reach GitHub or an agent through zforge.
- One problem gives one ticket, and a storm of errors cannot fill the issue list.
- It works with more than one monitoring tool and needs no cloud account.

## Not in this design

- **Waking someone up.** The team's own alarm stays. zforge can be an hour late.
- **Repairs that start by themselves.**
- **Prometheus and Grafana.** Their alerts name a rule and a duration, no file and line, so they need a second kind of ticket. Next version.
- **Which release caused the error, and rollback.** Needs the cloud steps P2 and P3.
- **Tickets in Jira.** The ticket is a GitHub issue. Where a ticket needs a Jira id, the person adds it before the label.
- **Changing anything in the monitoring tool.** zforge only reads there.

## Approaches

| | What it means | Trade-off |
|---|---|---|
| **A. zforge fetches (chosen by the owner, 2027-01-02)** | A scheduled workflow asks the tool with a read-only key | The tool gets no access to GitHub and raw text stays out. Up to an hour late; cannot reach a tool inside a private network |
| B. The tool sends | The tool calls GitHub | At once. The tool keeps a lasting GitHub credential (`repository_dispatch` needs Contents: write), and many tools need a service in between |
| C. The tool's own GitHub link | The tool opens the issue | Nothing to build. The raw text lands in the issue, and repeats and limits are up to each tool |

## Why the error text stays out

In June 2026 the security firm Tenet [sent fake errors to Sentry](https://tenetsecurity.ai/blog/agentjacking-coding-agents-with-fake-sentry-errors/), with text that looked like a repair instruction. The key for sending errors is public in every website that uses it. By their own numbers 85% of the attacks made the coding agent run their command, Claude Code included, and instructions in the prompt did not help.

zforge gives an agent the whole text of a ticket. So the protection is that such text never gets into the ticket.

## What a person sees

A new issue by `github-actions[bot]` with the label `zforge-alert`:

> **Production error: TypeError in `src/cart/total.ts`**
>
> **Problem**
>
> The error `TypeError` happened 214 times in production and reached 37 users.
>
> | | |
> |---|---|
> | Where | `src/cart/total.ts` line 48, in `cartTotal` |
> | Called from | `src/routes/checkout.ts` line 112 |
> | First and last seen | 2027-01-04 08:12 and 2027-01-04 10:55 UTC |
> | Release | `4f1c2ab` |
> | Full error | open SHOP-31 in Sentry |
>
> **Desired outcome**
>
> The error no longer happens, and a test shows it.
>
> **What to do**
>
> Open the full error and look at the message. Then add what matters to this ticket in your own words, and add the label `zforge`. Do not paste the message: it can hold personal data, or text written to mislead the agent. If nothing should be done, close this as "not planned".

After the label it is an ordinary ticket with every gate.

One more issue, "zforge alerts: overview", appears with the first read. It lists the last good read, what got no ticket and why, and what people silenced. A person who wants one of those worked on writes a ticket for it.

## How it works

### 1. The workflow

`zforge install` writes a second file, `.github/workflows/zforge-alerts.yml`, only when `alerts` is set. It is a separate file so that it cannot touch the queue, the rights or the size of the main workflow. It runs on a schedule, away from the full hour, and by hand. One run at a time.

| Job | Holds | Does |
|---|---|---|
| `alerts-fetch` | the monitoring key; `contents: read`, `issues: read`, `pull-requests: read` | checks that the repository may have tickets (section 7), reads the tool, checks every field (section 3), compares with the tickets that exist, passes the records on |
| `alerts-write` | `issues: write`, `contents: read`, `pull-requests: read`; no monitoring key, no project code | checks the repository and the records again, then opens and updates issues |

`alerts-write` runs when there is something to write (a ticket, a comment, or a change in which errors and tickets the overview lists), when `alerts-fetch` failed, and otherwise once a day, which renews the time of the last good read. Both use the trusted zforge tool from the default branch. No agent and no model runs.

`alerts-fetch` also passes the number of records and a status. GitHub drops an output that holds a secret's value, so records that are missing or do not match the number are a failure, never "no alerts". It also passes three counts of what got no record, each checked again by `alerts-write` (the ids in digits, at most 10 for each):

| Count | What it is |
|---|---|
| `unread` | the newest event could not be read: deleted, a passing fault, or not understood |
| `dropped` | the entry or event is not in a form zforge knows, a missing environment included |
| `leftOut` | left out on purpose: clearly another environment, another kind of issue that the tool has (such as a performance issue), or no longer unresolved |

The overview shows them. None of them fails the read, with two exceptions in section 6.

**State.** The overview holds one hidden block: last good read, failures in a row, the count of each silenced error at its close, and a hash of which errors and tickets the overview lists, without their counts and times. Only `alerts-write` changes it, and only the oldest overview by `github-actions[bot]` counts. If it is closed it is used on; if it is gone or unreadable a new one starts, with the counts of that moment. Only the ten-times rule depends on it, and then counts from there.

The key is the secret `ALERTS_TOKEN`, in the GitHub environment `zforge-alerts`, open to the default branch only and with no reviewers. Where a plan has no environments for private repositories it is a repository secret, which other workflows can read; `zforge check` says so.

### 2. Where alerts come from

Every source gives the same record: an id, the kind of error, count, users, first and last seen, environment, release, state, and up to five places in the code.

- **`sentry` and `glitchtip`.** Reads unresolved errors of one project, most frequent first, at most 100; then the newest event of each one that may get a ticket. It looks back 24 hours, or twice the interval when that is longer, so a late start leaves no gap. When the list was full, the overview says that there were more. The key needs only the right to read events. GlitchTip is an open-source tool made after Sentry. Its answers look the same but it takes other words for sorting and for the project (seen on a real one, 2027-01-02), so it is a source of its own. What one of them leaves out (users, state) is left out of the ticket. The environment is checked on the event itself, so a tool that ignores the filter does no harm.
- **`command`.** The project's own script prints one record per line as JSON. It runs from the default branch with a clean environment: only the secrets named in `alerts.secrets`, no GitHub token and none of the runner's files. The names may not be those of the agent's, Jira's or the App's secrets, as for `deploy.secrets`. Its output gets the same checks as Sentry's. An error last seen before the time the other sources look back is left out and counted. The job that writes checks every record against its own checkout again, since the script ran on the machine that made them. What it prints otherwise, errors included, is not logged: the log has the exit code and the number of refused lines. This covers every other tool. Its tickets have no link in this version, so `url` is not used.

Calls go only to the host in `alerts.url`, over https, without following a redirect to another host, with a time limit.

### 3. What may pass

Words pass only when they already stand in the repository or in the settings. Numbers, dates and states pass when their form is right; the sender of an error can choose them freely, so they can make an error look bigger but carry no text. What fails is left out. It is never shortened, cleaned or quoted.

| Field | Passes when |
|---|---|
| File | it matches exactly one file on the default branch. Deployed paths such as `/app/src/x.ts` are matched from the end |
| Line | it is a number within that file, read at the commit of the release. Where the release is not known it is checked on the default branch and marked "may have moved" |
| Function | it is one identifier of at most 80 characters, and occurs as a whole word in that file |
| Kind of error | it is a built-in error of the project's language, or one identifier of at most 80 characters that the repository declares as a class. Else the ticket says "an error" |
| Release | it is a full or short commit id or a tag of the repository. From `shop@1.2.3` the part after `@` is taken, and `1.2.3` also matches the tag `v1.2.3`. Else "not known" |
| Environment, state | equal to the setting; one of a fixed list |
| Id | digits only for Sentry. For `command` only its SHA-256 is kept |
| Count, users, times | they are whole numbers and real dates, not in the future |
| Name shown for the link (`SHOP-31`) | the project from the settings, a hyphen and at most 8 capitals or digits. Else "the full error" |
| Link | built by zforge from `alerts.url` and the checked id. An address from the tool is never used |

The message, user, request, headers, tags, breadcrumbs and everything else are never read into a record, a log or an output. A failed read says the status code, not the answer's text. The log may show checked fields, because GitHub prints what one job hands to the next. It shows nothing else. Section 7 stops a public repository before anything is read. When a private repository becomes public, its old logs become readable too, as with every workflow.

An error with no place in the repository's code, such as one from packed browser code without source maps, gets no ticket. An agent could do nothing with it. The overview counts such errors, with the links.

### 4. One problem, one ticket

Each ticket carries a hidden line with the source and the tool's own id. Only issues by `github-actions[bot]` count. zforge lists issues with all states; it does not search, because the search is late. The line also holds a round: 1 for the first ticket of an error, one more for each ticket that follows it. The highest round decides; within one round the oldest issue does.

| The ticket is | Seen again means |
|---|---|
| open | one comment with the new numbers, from a day after the ticket on, edited in place at most once a day and only when the count changed. The title and description never change, since that would make an approved ticket count as changed |
| repaired: a merged pull request from its branch `zforge/issue-<n>` exists | a new ticket "Came back", with the old number, when the error comes from a release that holds the merge commit, or, where the release is not known, later than 7 days after the merge |
| closed as done without such a pull request | the same, 7 days after the close |
| closed by a person as "not planned" or "duplicate", also after a merged repair when the close is later than the merge | silent, and named in the overview. A new ticket when the total count is ten times what it was at the first read after the close |
| closed by a bot without such a pull request | treated as open: the comment goes on and the overview names it |

The merged pull request decides, not who closed the ticket: after a `/zforge merge` it is zforge itself that closes it.

### 5. Limits

- Only the environment `production`, and only errors that happened at least 10 times since they were first seen. Sentry's own repair agent [starts at the same number](https://docs.sentry.io/product/ai-in-sentry/seer/autofix).
- At most 3 new tickets in 24 hours and 10 open ones. The errors that reached the most users come first, then the most frequent.
- What a limit holds back is listed in the overview with its checked fields, at most 20, then "and 14 more". Fake errors can use up the three tickets of a day, but the overview then shows that something was held back.

### 6. When it fails

A failed read is never shown as "no alerts". The run goes red, and the overview counts failures in a row. At the third one zforge writes a comment there, once, with the reason (key refused, tool not reachable, answer not understood, GitHub could not be read, the repository's files could not be read with git, or the run ended early, with a link to it).

One event that cannot be read does not fail the read: it is counted as `unread`, and the other alerts keep their tickets and numbers. The read fails when the key is refused for an event, when every event asked for failed with a server error, a rate limit or no connection (a single event with a server error is counted as `unread`), and when the list had entries and every one was `dropped`. After a rate limit (429) zforge asks for no more events in that read. A `zforge run` on the overview's number is refused, as the label is.

GitHub switches schedules off after 60 quiet days in a public repository, and a workflow that does not run cannot say so. `zforge check` therefore shows the time of the last good read and warns when it is older than two days.

### 7. Public repositories

A ticket shows where production breaks. In a public repository nothing is written unless `publicTickets: true` is set. Both jobs check this first, `alerts-fetch` before it uses the key, so a repository that becomes public later stops by itself. A repository whose visibility cannot be read counts as public. The run then goes red and says why, and writes no issue and no detail.

## Settings

```yaml
alerts:
  source: sentry              # sentry, glitchtip or command
  url: https://sentry.io      # or the address of your own Sentry or GlitchTip
  organization: acme
  project: shop
  environment: production
  everyMinutes: 60            # 15, 30, 60, 360 or 1440
  minEvents: 10
  maxNewPerDay: 3
  maxOpen: 10
  publicTickets: false
  # with source: command
  # command: node scripts/alerts.mjs
  # secrets: [MY_TOOL_TOKEN]
```

Without `alerts` nothing changes. The numbers are read at run time; `source`, `everyMinutes` and `secrets` change the workflow file, so they need `zforge update`, as for other settings of that kind. `zforge setup` does not ask about alerts; the guide and the assistant do.

**Cost.** No model cost before a person adds the label. GitHub counts each job as at least one minute, so hourly reads in a private repository use about 720 minutes a month, and up to 1,440 when every read has something to write. Public repositories pay nothing.

## What stays open

- **A person who pastes the message** brings it to the agent. The ticket asks them not to. The usual gates stand behind it.
- **Fake errors** can still point at a real line and ask for attention. They cost a person a look, never an agent run.
- **Someone who holds a job's GitHub token,** such as the agent, can write an issue as `github-actions[bot]` and so imitate an alert or keep one quiet. The overview names every silenced and bot-closed alert. A signature was considered and left out: the same token can close or edit the real ticket anyway, and it would add a second secret to every project.
- **A tool inside a private network** cannot be reached from GitHub's machines. A project with its own runners is not covered in this version.

## For the builder

- Logic in the trusted CLI (`zforge alerts fetch`, `zforge alerts write`), sources in `src/alerts/`, behind one interface. The workflow only calls it.
- Every place that lists zforge's own workflow file, labels or bot comments needs the new ones: install, update, uninstall of the file when `alerts` is removed, `zforge check`, the settings catalog, the texts on GitHub (`src/github/layout.ts`), the safe-text rules (`src/github/safe-text.ts`).
- The `zforge-alert` label has no effect on the main workflow, and neither has an issue by a bot. A test must show both. `zforge` on the overview issue must not start a change.
- Ticket headings come from `TICKET_SECTIONS` (`src/ticket-sections.ts`).
- Job outputs, not artifacts, carry the records: an artifact of a public repository can be downloaded.
- A run that dies between opening an issue and anything after it must not lead to a second ticket: the hidden line is in the first version of the description.
- Sentry and GlitchTip may mean different things by `count` (all time, or the time asked for). The first task of the plan reads both on real answers; the design needs the total since the error was first seen, and the time window only to find errors.
- Docs: a guide `docs/guides/alerts.md`, and `security.md`, `settings.md`, `workflow.md`, `status.md`, `handoff.md` and the master plan.
- Two pull requests: the record, its checks and `sentry` with everything a person sees; then `command`. Each is useful alone.

## How it is tested

1. Unit tests, each seen failing first: every row of the tables in sections 3 and 4, each limit, each failure, and a public repository.
2. A set of hostile events: instructions in the message, in the function name, in the file path, in the release, in the kind of error, in the tags, in the id and in the name for the link; a `command` script that prints them to both streams and then fails; Markdown, mentions, hidden characters and very long values. None of it may appear in an issue, a log or an output; only checked fields may.
3. The long pipeline test: errors in a stand-in server, two reads, a ticket, a person's label, and the spec run that reads it.
4. A real GlitchTip in a container, with errors sent by a real SDK.
5. On real GitHub, in `zforge-trial-pastebin`: a planted error becomes a ticket, a person adds the label, the change is merged, the error comes back. That repository is public, so this also shows `publicTickets`. How GitHub's machines reach GlitchTip is settled in the plan; it must not need a cloud account.

Not provable without an account: Sentry itself. Its free plan [has no API access](https://sentry.io/pricing/). `status.md` says so until someone with a paid plan or its trial has run it.
