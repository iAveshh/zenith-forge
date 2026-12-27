# Acceptance: zforge's own name and logo on GitHub

Design: `docs/superpowers/specs/2026-12-24-github-identity-design.md`; guide: `docs/guides/identity.md`. Rows to run on the pastebin trial (`zforge-trial-pastebin`), after the release that holds this, once the owner ran `zforge identity` there. **None of these runs is ever made in `zforge-trial-orders`.** A result is recorded only if observed. The zforge line and the agent summary (`say.md`) were seen on real GitHub on 2026-12-27; `zforge identity` and the App were not, so every row below is open.

## Rows

| Row | Method | Expected | Result |
|---|---|---|---|
| ID1 | `zforge identity` in the trial, press Create | GitHub accepts the manifest without a webhook; the key is stored; no key in the output or on disk | open |
| ID2 | Install the App, merge the command's pull request, upload the logo | `zforge check` says `the App posts as <slug>[bot]` | open |
| ID3 | A new ticket, up to the pull request | zforge opens it with the App's token (contents read is enough); name, logo and zforge line show | open |
| ID4 | Same pull request: the project's own CI | starts at once, without "Approve workflows to run" | open |
| ID5 | A new change from ticket to deploy | comments, reviews and commits show the App; the deploy job and the labels show `github-actions[bot]`; spec and plan approvals work | open |
| ID6 | A change opened before the App was set up, finished after | it goes on; new comments are by the App, old ones still count; no finding is posted twice | open |
| ID7 | The agent writes `say.md` with an `@name` and an HTML comment | one "Agent summary" comment; nobody is notified; no record is made | open |
| ID8 | Store a wrong key in `ZFORGE_GITHUB_APP_KEY`, run a stage | one warning, the run goes on as `github-actions[bot]` | open |
| ID9 | Rename the App, run a stage, then `zforge check` | zforge still knows its old and new comments; a warning names the old slug | open |
| ID10 | The App submits an approving review on a pull request with "required reviews" on | zforge ignores it. Record whether GitHub counts it, and write the result in the guide and `security.md` | open |
| ID11 | Network limit, two accounts: on a real runner with `report` and with `enforce`, code of the agent and of the tests looks for the token (its environment, `/proc` of the trusted step's processes, `sudo`) | not found, `sudo` refused | open |
| ID12 | A project workflow that listens to `pull_request_review`, with the AI reviewer on | the review is by `github-actions[bot]` and the workflow is not started without a yes | open |
| ID13 | `zforge settings set github.app.enabled false`, merge, run a stage | posts are by `github-actions[bot]`; old App comments still count | open |
| ID14 | `zforge identity --key-file` on a second repository, and again to replace the key | the second repository posts as the same App; the replaced key works | open |
