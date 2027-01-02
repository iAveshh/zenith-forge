<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Production errors that become tickets

zforge reads your monitoring tool on a schedule and opens a GitHub issue for a serious error. **Nothing starts by itself.** A person reads the issue and adds the label `zforge`, as for every ticket.

It works with Sentry and GlitchTip, and with any other tool through [a script of your own](#any-other-tool-your-own-script). It only reads there. It does not wake anyone up, so keep your own alarm: a ticket can be an hour late.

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

## Any other tool: your own script

Write a script that asks your tool and prints one alert per line as JSON. This one works for a tool that answers with a list of errors. Change the address and the field names to those of your tool.

```js
// scripts/alerts.mjs: prints one line of JSON for each error. `stack` has the newest frame first.
const res = await fetch('https://errors.example.com/api/errors', {
  headers: { authorization: `Bearer ${process.env.MY_TOOL_TOKEN}` },
  signal: AbortSignal.timeout(30_000),
});
if (!res.ok) process.exit(1);
for (const e of await res.json()) {
  console.log(JSON.stringify({
    id: e.id, kind: e.type, count: e.count, users: e.users, firstSeen: e.firstSeen, lastSeen: e.lastSeen,
    environment: e.environment, release: e.release,
    frames: e.stack.map((f) => ({ file: f.file, line: f.line, function: f.function })),
  }));
}
```

Then, in a clone of your project:

```bash
zforge settings set alerts.source command alerts.command "node scripts/alerts.mjs" alerts.secrets '["MY_TOOL_TOKEN"]'
```

Commit the script to your default branch, merge the pull request of the settings, and go on with steps 3 and 4 above. `zforge setup` asks for each secret in `alerts.secrets`. No `ALERTS_TOKEN`, `url`, `organization` or `project` is needed.

**A line.**

| Field | |
|---|---|
| `id` | required: your tool's id of the error, up to 500 characters. Only a hash of it is kept |
| `count` | required: how often it happened in total, a whole number |
| `firstSeen`, `lastSeen` | required: times such as `2027-01-02T08:12:00Z`, not in the future |
| `environment` | required: only lines of `alerts.environment` count |
| `users`, `kind`, `release` | optional: a number, the error's class, a commit id or tag |
| `frames` | optional: `[{"file", "line", "function"}]`, the newest first. Without a file of your repository there is no ticket |

**Rules for the script.**

- It runs from your default branch in the `alerts-fetch` job, with `PATH`, `HOME`, `LANG` and the secrets you named. It gets no GitHub token. A secret may not have the name of the agent's, Jira's or zforge's own secrets.
- zforge installs no dependencies for it. It can use what the runner has, such as Node 22.
- Exit code 0 means the read worked. Anything else is a failed read, whatever it printed.
- It has 5 minutes and may print 10 MB. zforge reads the first 100 lines and says in the overview that there were more.
- Nothing it prints is logged, on either stream. The log shows its exit code and how many lines were refused. To find a fault, run it on your computer.
- zforge leaves out a line whose `lastSeen` is older than 24 hours, or twice `everyMinutes` when that is more. The overview counts it. zforge reads the first 100 lines only, so print the newest first.
- What it starts is ended with it. A process that starts a session of its own is not reached.

A ticket from your script has no link to the full error.

## What you see

**A ticket** by `github-actions[bot]` with the label `zforge-alert`, for example `Production error: TypeError in src/cart/total.ts`. It holds the kind of error, how often it happened, up to five places in your code, the release, and a link to the full error.

**One issue `zforge alerts: overview`.** It shows the last good read, what got no ticket and why, and what people silenced. It also counts the errors whose newest event could not be read, the alerts in a form zforge does not know, and what was left out on purpose (another environment, another kind of issue, or not seen lately). It is not a ticket: the label `zforge` on it starts nothing.

## What to do with a ticket

1. Open the full error in your tool and read the message.
2. Write what matters into the ticket in your own words. **Do not paste the message.** It can hold personal data, or text written to mislead the agent.
3. Add the label `zforge`. If nothing should be done, close the issue as "not planned".

## Why the message is not in the ticket

Anyone can send an error to your tool, with any text in it, and an agent reads the whole ticket. So only words that already stand in your repository or settings get through, such as a file, a function or a class. Numbers and dates get through too. The sender can choose those, so fake errors can look big, but they carry no text.

## When the error is seen again

| Your ticket is | What happens |
|---|---|
| open | one comment with the new numbers, from a day after the ticket on. It changes at most once a day, and only when the count changed |
| repaired by a merged zforge pull request | a new ticket "Came back" when a release that holds the repair still has the error. Without a release, after 7 days |
| closed as done, without such a pull request | the same, 7 days after the close |
| closed as "not planned" or "duplicate", also after a repair | nothing, until it has happened ten times as often |
| closed by a bot | as an open one, and the overview names it |

## Limits

- Only errors of one environment (`production`) that happened at least 10 times.
- At most 3 new tickets in 24 hours and 10 open ones. The overview lists what was held back.
- An error with no place in your code, such as one from packed browser code without source maps, gets no ticket. The overview counts these.

## When a read fails

The run is red, and the overview counts the failed reads in a row. At the third one zforge comments there with the reason: key refused, tool not reachable, answer not understood, your command failed, no line of your command in a form zforge knows, GitHub not readable, the repository not readable with git, or the run ended early.

One error whose event cannot be read does not make the run red. The overview counts it, and the next read tries again.

## Public repositories

A ticket shows where production breaks. In a public repository zforge writes nothing and the run fails, unless `alerts.publicTickets` is `true`.

## Cost

No model cost until a person adds the label. GitHub counts each job as at least one minute, so hourly reads in a private repository use about 720 minutes a month, and up to 1,440 when every read writes something.

## Settings

| Setting | Values |
|---|---|
| `alerts.source` | `sentry`, `glitchtip` or `command` |
| `alerts.url`, `alerts.organization`, `alerts.project` | where your errors are (not with `command`) |
| `alerts.command`, `alerts.secrets` | your script and the secrets it gets (only with `command`) |
| `alerts.environment` | `production` |
| `alerts.everyMinutes` | `15`, `30`, `60` (the default), `360` or `1440` |
| `alerts.minEvents`, `alerts.maxNewPerDay`, `alerts.maxOpen` | `10`, `3`, `10` |
| `alerts.publicTickets` | `false` |

All are read from your default branch. `source`, `secrets` and `everyMinutes` change the workflow file. To change one, see [change a setting](../daily-use.md#change-a-setting). To switch alerts off, take the `alerts` part out of `zforge.yaml` and run `zforge update`.

## See also

- [Daily use](../daily-use.md)
- [Security](../security.md#production-alerts)
