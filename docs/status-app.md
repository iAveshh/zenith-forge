<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# See your changes as cards: the status app

The status app shows the state of zforge's changes as cards in a chat app. It is read-only; its buttons only open GitHub in your browser.

It is not part of the released package, so you build it from a clone of zenith-forge. `zforge update` does not change it: to get a newer version, update the clone, run `npm run bundle` again and restart the host. Its cards have been seen in the Claude Code tab of the desktop app only; see [status](status.md).

## Set it up

1. In a clone of zenith-forge, run `npm ci && npm run bundle`. You get `dist/zforge-status.mjs`.
2. Before you install it for a client, confirm the `@modelcontextprotocol/ext-apps` licence note in [third-party](third-party.md).
3. Sign in to GitHub with `gh auth login`. This is the recommended way. The app then asks `gh` for a token and no token is stored in a config file.
4. Only if you cannot use `gh`: make a fine-grained token for one repository, read-only. Give it contents, pull requests, issues, actions and metadata. Add deployments if you use `deploy.approval: environment`. Pass it as `GH_TOKEN` in the environment the host starts the app from.

The repository comes from `--repo owner/name`. Without it the app reads `origin` of the current git checkout.

The app follows a renamed repository. Give the new name in the host's setting in time, as GitHub's redirect from the old name ends if someone reuses it. A clone used for local runs needs the new name too: run `git remote set-url origin <new address>` in it, else running local agents don't show.

## Add it to a host

Use the absolute path to the file.

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "zforge-status": {
      "command": "node",
      "args": ["/abs/path/dist/zforge-status.mjs", "--repo", "owner/name"]
    }
  }
}
```

With `gh auth login` no token goes in this file. As a last resort only, when `gh` cannot be used, the token can be added here as `"env": { "GH_TOKEN": "<fine-grained read-only token>" }`. The token is then stored in plain text in this file: never commit this file, and keep the token read-only and limited to one repository.

VS Code, in `.vscode/mcp.json`:

```json
{
  "servers": {
    "zforge-status": {
      "type": "stdio",
      "command": "node",
      "args": ["/abs/path/dist/zforge-status.mjs", "--repo", "owner/name"]
    }
  }
}
```

Claude Code in a terminal (untested: it may show the plain-text answers instead of cards). The Claude Code tab of the desktop app has shown cards.

```
claude mcp add zforge-status -- node /abs/path/dist/zforge-status.mjs --repo owner/name
```

Restart the host after you change its config.

## What it shows

The full board has a header and two views, **Board** and **Spend**. The arrow keys move between them. The header also has **View**, when the board last updated ("live", or "paused" when updates have stopped) and a line of pills: waiting on people, agents working, in AI review, waiting on a decision, and failed. Press a pill to list only those changes, and press it again to list all. The decision and AI review pills show only with `aiReview` on.

**View** hides or shows each section of the board, makes the rows compact (no owner and stage bar), picks the theme (same as the app, light or dark) and resets all of this. Decisions cannot be hidden while one waits. Your choices and the sort are kept, where the host lets the card store them. The card uses its own colours, and the host's where the host gives them; with a theme picked that is not the host's, only its own. Orange means a decision is needed, amber that a person is waited on.

A change whose newest run stopped at a Claude usage limit is not failed. It reads `paused · usage limit` in amber, with the reset time when the comment on the pull request gives it, and counts with "waiting on people". On the opened change the badge holds only `PAUSED · USAGE LIMIT`, and the "waiting" fact says when the limit resets and to comment `/zforge` then. Comment `/zforge` on the pull request after the reset. The card then shows the agent at work, and failed if that run fails or stops. If the run leaves no commit and no such comment within 100 minutes, the card shows the last stop again (paused or failed); where the change waits for a person (a gate, for example the plan approval), it reads waiting instead. A second `/zforge` typed while a run is under way that then fails reads failed until the queued run pushes. A long queue or a long AI review can pass that time while the agent still works, and so can the wait for the environment's approval of a deploy started by `/zforge` (`deploy.approval: environment`). GitHub does not list such a run under the change's branch, so the app reads this from the comments. A `/zforge` run that fails with no pause before it is still not seen. The figures for the last 14 days count only listed runs, so `/zforge` runs are not in them. A paused run is not counted as a failed run there; changes closed before this release stay as they were.

The board has, from the top:

1. The figures for the last 14 days, against the 14 days before (below). Press one to list the merged changes behind it, and press a change to see its ticket-to-merge time, waits at each approval, extra runs, failed run, review rounds, spend by agent and an Open PR button.
2. The median wait at each approval, and the extra agent runs.
3. One call-out for each decision that waits: the question, the change, who is asked, how long it has waited, "Reply on GitHub", and "Details", which shows the finding's text, its file and line and people's comments. A decision is answered with `/decide`. More than three: the rest are behind "Show all".
4. Where everything is right now: a column for each stage with its changes (with `aiReview` on there is a review column, also when nothing is open). Each change has a mark for its state besides its colour: ● waiting on a person (also paused at a usage limit), ◆ waiting on a decision, ○ agent working, ↻ AI review, ✕ failed. Press a column's head to list only that stage. Press a change to open it in the list; a filter that would hide it is cleared.
5. In flight: the open `zforge/*` changes, their number and what they have used so far. You can search the title, number or id, pick a person, and sort: needs people first (the usual order), highest spend, longest in this state, or newest. When nothing matches, "Clear filters" brings the list back. A row shows the title, counts of open findings, owner, a stage bar, a short state and time, and dollars; hold the pointer over it for the full state and the tokens.
6. Spend by agent for the changes merged in the last 14 days: a bar, runs, new input, cached input, output and dollars. In a narrow chat the runs and all tokens as one figure go under the agent's name. Press an agent, or "By pull request", to open the Spend view.
7. The changes merged in the last 7 days, with their ticket-to-merge time and, once the merged changes have arrived, their dollars. Press one for its detail. With more than eight, the newest eight by merge time show, the heading says how many merged, and "Show all" lists the rest.

An open change shows the stage timeline, and each stage with agents ends in their dollars. Press a stage to see each agent run, each wait and who approved, and that stage's agents. A run or wait still under way reads "running since" or "waiting since" and counts up, and a local run in progress reads "running locally since". A stage with agent figures but no known run says "Start and length of the runs are not known." "Other" and "Earlier runs" have lines of their own. Below are a total, the tests and review verdict, the buttons Open PR, Diff, Evidence (and the Jira ticket), and the AI review panel, where a finding opens to its full text.

**Spend** shows open changes, merged ones, or both, for those merged in the last 7, 14 or 28 days (open changes always count). It gives the total, tokens, the number of changes, the average for each, and who was billed. Below are one line for each agent and then the changes, highest first. Press an agent to see what it cost on each change, with its runs, failed runs, dollars for each run (over the runs that gave a figure) and share of the total. Open a change for its agents and an Open PR button. A change without a figure is listed last as "not reported" or "unknown".

About the figures:

- The merged count and the cost always show. The median ticket-to-merge time and the waiting share need 3 merged changes in the window.
- The waiting share is the share of tracked time spent waiting on people, against the time the agent's runs took (waits ÷ (waits + agent runs)). It is not a share of lead time.
- The median wait at each approval (spec, plan, review, deploy), with how many merged changes it covers. These are the same waits the waiting share adds up. For the spec and the plan, the wait runs from the latest draft (or the latest revocation of approvals) to the approval after it. For the review and the deploy, it runs from zforge's request comment to the approval after it, and a change that waited there more than once counts once, with the sum. An approval with no data is left out, never shown as zero.
- The extra agent runs the merged changes needed, with how many changes were counted. An extra run is a stage run again after its first run, or any fix run (`ai-fix`, for the AI review or for `/zforge fix`). They are counted from the evidence commits on the pull request. zforge's own records (ticket, baseline, decisions, updates, the deploy step) and CI's check of a local run are not extra runs. A run that left no commit is not seen, so one change's count reads "at least N extra runs" or "none seen".

Every dollar figure is Claude Code's estimate at API prices. On a Claude licence it is not a bill. An unknown figure is never shown as zero (a change that cost 0 with no run recorded reads "not reported"): a total with a missing part ends in `+`, and its words say "at least". When no merged change has a figure, the spend figure reads "—" and "not reported". A run made before the spend counter has dollars but no tokens ("tokens not recorded").

The one-change screen has the change's card, its stage timeline and a table of tokens and dollars for each agent. The plain-text answer of `zforge_overview` also lists the five merged changes of the last 14 days with the highest spend.

The app reads some of zforge's comments by their words. After an upgrade of zforge that changes them, build the app again from the new release. An older build does not know the new stop and usage-limit texts.

## Tools and the live board

Three tools give the model its answers and show a card:

- `zforge_overview`: the full board.
- `zforge_in_flight`: chips for the changes in flight. Yours come first. A chip shows its dollars and opens to the same detail as a row.
- `zforge_waiting`: chips for the changes waiting for a human.

`zforge_change` shows one change's card and its stage timeline. A fifth tool, `zforge_poll`, is for the card only. It refreshes the view and carries the agent lines, the AI review text and the merged changes with their spend. The tool that opened the card gives it no review text, so the card asks for all of it on its first poll, which comes at once when the AI reviewer is on. The model does not use this tool.

On the board, a running change has a stage bar that grows and a live timer. Toasts (one at a time, 2.5 s) report a stage finishing, a change waiting on you, a failure, or a pull request merged or closed without merging. The chips re-sort as changes move: yours and waiting first. What you pick on the board (view, filters, search, what is open) stays when new data arrives. A review counts as yours when you are one of the repository's reviewers, and stops counting once it leaves review. Click a chip or row to open its stage timeline.

A reviewer's approval counts only for the code it was given on, as in zforge. If code is pushed after it, the card waits on review again and names no reviewer. Evidence commits after it do not matter. This check is an approximation of zforge's code-signature check. It goes by commit subjects, and on a pull request with more than 250 commits it may miss the newest commit. zforge's own review gate decides.

With `approvals.reviewersOnly`, the status app checks that a spec or plan label is from a login in `reviewers` but not that the person has write access, so it can show an approval that zforge does not count.

Agent lines (what the agent is doing now) are live for local runs only (`zforge run`). CI runs show live timers only. Agent lines never reach the model: only the card sees them.

For a local run, `zforge run` writes a progress file at `$XDG_STATE_HOME/zforge/runs/<owner>__<repo>/<change-id>.json` (`~/.local/state/zforge/runs/...` when `XDG_STATE_HOME` is not set; the folder name is lower-case). The status app must run as the same user on the same machine. The file is refreshed every 30 seconds and kept for 24 hours after the run ends; then the next `zforge run` or status app read removes it. A file whose run died without ending is removed the same way once it is 2 minutes old. To clear it, delete the `zforge/runs` folder.

With `aiReview` on, the change card also shows the AI review:

- a review stage on the stage bar and in the stage columns, and a diamond mark on a decision that waits;
- the counts of open findings by severity and the round number;
- a comments panel for the change (the findings as posted on the pull request, switching with the change you pick);
- a call-out for each decision waiting for an answer, with the words "answer with /decide". A decision is answered only with `/decide`: a reply in its thread that starts with `/decide <answer>`, or a new comment `/decide <id> <answer>`. A plain reply is not an answer. The button "Reply on GitHub" only opens the comment; the app writes nothing;
- the review level next to the round (`level max`), only when the record has one (`aiReview.level`, `aiReview.levels` or `aiReview.levelByTier` is set; it is the level the change got, the tier is not shown);
- the state `not confirmed` for a finding the second look did not confirm (only with `aiReview.secondLook`);
- on the board, a `Review rounds` figure for the last 14 days.
- The AI approval shown here comes from the review record (`green` for the tip's code), never from the text of a pull request comment: an approved comment zforge later marks as superseded (`<!-- zforge:ai-review-approved-superseded <n> -->`) cannot count.

With `aiReview` off the AI review parts are left out. The text of findings and comments reaches the card only; it never reaches the model or the plain-text fallback.

If the host cannot show the card, the tools return plain text with the same facts.

## Limits

- The card can be up to about 20 seconds behind GitHub. The merged changes are read again every 10 minutes, and when an open change closes.
- Merged changes go back 28 days: the app reads closed pull requests by their last update, no further. A change closed without merging is not counted.
- One card covers one repository. There are no spend limits and no spend for each person.
- Without `aiReview.enabled` in `zforge.yaml`, the app uses its own version's default. If the project's workflow was installed by another version, the card can be wrong. Set the key, or install again with the same version.
- The median ticket-to-merge time and the waiting share need 3 merged changes in the last 14 days; the merged count and cost always show. The wait at each approval and the extra agent runs need the same 3 merged changes. One approval's median can cover fewer changes, so the number is always shown.
- The extra agent runs are a lower bound ("at least"): a run that failed or was undone before it left an evidence commit is not seen. A change with no evidence commits, or with 250 or more commits (GitHub lists no more than 250), is not counted.
- With `deploy.approval: environment`, waits for changes that were closed are not counted.
- A closed change that GitHub refuses (403), no longer has (404) or answers with malformed data is left out of the figures. The card says how many under the figures and in the Spend view ("N closed changes could not be read and are not counted."), and the plain-text answer of `zforge_overview` says it too. A rate limit (GitHub's secondary rate limit too) or a network failure still pauses the updates.
- The view never contacts the network. Only the server talks to GitHub, with read requests.
- Buttons open GitHub in your browser. They change nothing.

## See also

- [The `zforge` command line](cli.md)
- [Daily use](daily-use.md)
- [Status: what is proven](status.md)
