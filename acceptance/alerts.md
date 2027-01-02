# Acceptance: alert tickets with a real GlitchTip

Design: `docs/superpowers/specs/2027-01-02-alert-tickets-design.md`, plan: `docs/superpowers/plans/2027-01-02-alert-tickets.md`. By hand, never in CI. A result is recorded only if observed.

## Run it

You need Docker (running), Node 22, openssl and the npm registry. From a zenith-forge checkout after `npm ci`:

```bash
acceptance/alerts/run.sh . /tmp/zforge-alerts-run
```

The script starts GlitchTip (pinned by digest) and its database, sends errors with `@sentry/node` 11.30.0 from a throwaway repository, puts a TLS proxy with a throwaway certificate in front, and runs `zforge alerts fetch` and `write` with the built CLI and a stand-in `gh` (`alerts/gh.cjs`). It removes its containers, their volumes and its network at the end. Use a new folder for each run.

Sent: 12 equal errors (release `shop@1.2.3`, with an e-mail address as user data), one hostile one (the error's name and message are instructions) and one of the environment `staging`.

## Rows

Run on 2027-01-02 on Linux with GlitchTip image `c25e1eb4cfda`. Real GitHub was not used.

| Row | Expected | Result |
|---|---|---|
| AL1 | read with a key that may only read events, over https | Pass |
| AL2 | one ticket for the 12 errors, none for the single ones | Pass: "TypeError in `src/total.js`", 12 times, release `v1.2.3`, a link to GlitchTip. No number of users: GlitchTip gave 0 |
| AL3 | the `staging` error is nowhere | Pass: GlitchTip left it out of the list, so the check of the event itself was not needed here |
| AL4 | a second read adds the numbers comment and no second ticket | Pass |
| AL5 | with `minEvents: 1` the hostile error gets a ticket without its text | Pass: "an error in `src/total.js`", in `fail` |
| AL6 | no hostile text and no e-mail address in any issue, comment or handover | Pass |

Run again on 2027-01-02 after the repairs from the independent review of part 1: AL1 to AL6 pass as above. The overview counted nothing as unread, unknown or left out, so those three lines were **not** seen with GlitchTip. Only tests show them.

Run again on 2027-01-02 after `alerts write` began to check every record against the repository: AL1 to AL6 pass as above, with both tickets written.

## Found

The first ticket names `src/total.js` line 2 twice, as "Where" and as "Called from": the error was thrown in an arrow function on the same line as its caller. Only the function name differs. Repaired since: the second run named the line once.

## Not seen

Sentry itself (its free plan has no API access), real GitHub (the workflow, the environment, the schedule, the labels), and a project's own script (`command`) with a real tool: tests and stand-ins only.
