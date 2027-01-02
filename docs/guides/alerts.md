<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Production errors that become tickets

zforge reads your monitoring tool on a schedule and opens a GitHub issue for a serious error. **Nothing starts by itself.** A person reads the issue and adds the label `zforge`, as for every ticket.

It works with Sentry and GlitchTip. It only reads there. It does not wake anyone up, so keep your own alarm: a ticket can be an hour late.

## Turn it on

You need a key of your tool that may only read events, and the short names of your organization and project.

1. In a clone of your project, run:

   ```bash
   zforge settings set alerts.source sentry alerts.url https://sentry.io alerts.organization acme alerts.project shop
   ```

   `alerts.url` is the address of your tool. It must be https, and GitHub's machines must reach it.
2. Merge the pull request. It adds the workflow `zforge-alerts.yml`.
3. Run `zforge setup`. It makes the environment `zforge-alerts`, open to your default branch only, and asks for the key (`ALERTS_TOKEN`). A private repository on a free plan has no environments: then it asks for the key as a repository secret, and every workflow of the repository can read it.
4. Start the first read: `gh workflow run zforge-alerts.yml`. Then run `zforge check`.

## What you see

**A ticket** by `github-actions[bot]` with the label `zforge-alert`, for example `Production error: TypeError in src/cart/total.ts`. It holds the kind of error, how often it happened, up to five places in your code, the release, and a link to the full error.

**One issue `zforge alerts: overview`.** It shows the last good read, what got no ticket and why, and what people silenced. It also counts the errors whose newest event could not be read, the alerts in a form zforge does not know, and what was left out on purpose (another environment or another kind of issue). It is not a ticket: the label `zforge` on it starts nothing.

## What to do with a ticket

1. Open the full error in your tool and read the message.
2. Write what matters into the ticket in your own words. **Do not paste the message.** It can hold personal data, or text written to mislead the agent.
3. Add the label `zforge`. If nothing should be done, close the issue as "not planned".

## Why the message is not in the ticket

Anyone can send an error to your tool, with any text in it, and an agent reads the whole ticket. So only words that already stand in your repository or settings get through, such as a file, a function or a class. Numbers and dates get through too. The sender can choose those, so fake errors can look big, but they carry no text.

## When the error is seen again

| Your ticket is | What happens |
|---|---|
| open | one comment with the new numbers, changed at most once a day |
| repaired by a merged zforge pull request | a new ticket "Came back" when a release that holds the repair still has the error. Without a release, after 7 days |
| closed as done, without such a pull request | the same, 7 days after the close |
| closed as "not planned" or "duplicate", also after a repair | nothing, until it has happened ten times as often |
| closed by a bot | as an open one, and the overview names it |

## Limits

- Only errors of one environment (`production`) that happened at least 10 times.
- At most 3 new tickets in 24 hours and 10 open ones. The overview lists what was held back.
- An error with no place in your code, such as one from packed browser code without source maps, gets no ticket. The overview counts these.

## When a read fails

The run is red, and the overview counts the failed reads in a row. At the third one zforge comments there with the reason: key refused, tool not reachable, answer not understood, GitHub not readable, the repository not readable with git, or the run ended early.

One error whose event cannot be read does not make the run red. The overview counts it, and the next read tries again.

## Public repositories

A ticket shows where production breaks. In a public repository zforge writes nothing and the run fails, unless `alerts.publicTickets` is `true`.

## Cost

No model cost until a person adds the label. GitHub counts each job as at least one minute, so hourly reads in a private repository use about 720 minutes a month, and up to 1,440 when every read writes something.

## Settings

| Setting | Values |
|---|---|
| `alerts.source` | `sentry` or `glitchtip` |
| `alerts.url`, `alerts.organization`, `alerts.project` | where your errors are |
| `alerts.environment` | `production` |
| `alerts.everyMinutes` | `15`, `30`, `60` (the default), `360` or `1440` |
| `alerts.minEvents`, `alerts.maxNewPerDay`, `alerts.maxOpen` | `10`, `3`, `10` |
| `alerts.publicTickets` | `false` |

All are read from your default branch. `source` and `everyMinutes` change the workflow file. To change one, see [change a setting](../daily-use.md#change-a-setting). To switch alerts off, take the `alerts` part out of `zforge.yaml` and run `zforge update`.

## See also

- [Daily use](../daily-use.md)
- [Security](../security.md#production-alerts)
