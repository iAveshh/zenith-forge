<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Update zforge in your project

This page moves your project to a newer zforge version with one pull request.

It works for projects set up with 2.0.0 or later. You need the `workflow` permission: `gh auth refresh -s workflow`.

## Update

1. In a clone of your project, run:

   ```bash
   zforge update
   ```

   You see what is new and what needs your attention. If the new version is not the one you have installed, zforge asks before it downloads it. It checks the download before it runs it. Then it opens a pull request. Your checkout is not changed.
2. Read the pull request, above all "Needs your attention" and "Left as they are".
3. Let running zforge runs finish. Approve or cancel deploys that wait.
4. Merge the pull request.
5. Bring open changes up to date:

   ```bash
   zforge update --open-changes
   ```

6. Run `zforge check`. It lists anything that is still missing. If it says your own `zforge` command is older, it gives the install command.

`zforge update` does not create labels. For [small tickets](small-tickets.md) you need one: run `gh label create zforge:small --repo <owner>/<repo>`.

`zforge update` is not the same as the comment `/zforge update`. The comment only merges the default branch into one change.

## Update the command on your computer

`zforge update` moves your project. The `zforge` command on your computer stays as it is. To move it, run these two commands with the new version. Your `gh` login must be able to read `iAveshh/zenith-forge`.

```bash
gh release download v<version> --repo iAveshh/zenith-forge --pattern zenith-forge-<version>.tgz --dir ../zforge-<version>
npm install -g ../zforge-<version>/zenith-forge-<version>.tgz
```

Run the second only when the first worked. A file that is already there stops the first: delete the folder `../zforge-<version>` and run it again.

## When the zenith-forge repository is private

Releases up to 2.4.0 have their proof of origin only at GitHub, which a private repository may not serve. So, before the switch, run `zforge update` in each of your projects and merge its pull request, and install 2.4.1 or newer on each computer.

A computer that still has 2.4.0 after the switch can use the two commands above, with a login that can read the repository. Only `zforge update` of that version, and the install address that it prints, do not work.

## What `--open-changes` does

A change is a `zforge/*` pull request. The command finds those whose workflow or zforge files are behind the default branch. It asks once, then has GitHub merge the default branch into each with your login.

Each update starts a run, which costs agent time:

- A change that was already verified runs its tests and verification again, and AI review when it is on.
- A change that runs on a member's computer needs that member's `zforge run`.
- Review and deploy approvals must be given again. Spec and plan approvals stay.
- A change that was started before your project got the two forms of [open questions](../daily-use.md#open-questions-of-a-spec) keeps the old rules. Its approved spec stays, and approving does not answer its questions.

It leaves out a change that is already deployed: merge that one. It names a change with a conflict, or one that edited `.github/workflows` or `.zforge` itself. It refuses while the update pull request is still open.

## Options

| Option | What it does |
|---|---|
| `--dry-run` | shows the pull request text and changes nothing |
| `--version <v>` | goes to that version instead of the newest |
| `--allow-older` | allows an older version; 2.0.0 is the oldest |
| `--replace <file>` | overwrites a zforge file that you edited by hand |
| `--yes` | says yes without asking: to downloading a version, and with `--open-changes` to updating open changes, which starts paid runs |
| `--owner <@owner>` | who owns zforge's files in CODEOWNERS |
| `--repo <owner>/<name>` | the repository (default: that of `origin`) |

A zforge file that you edited is left alone and named. If it is `zforge.yml`, `prelude.sh` or `zforge.mjs`, the update stops until you use `--replace`.

`CHANGELOG.md` in the zenith-forge repository lists what each version changed.

## Without the installed command

In a checkout of zenith-forge, run `git pull`, `npm ci` and `npm run bundle`. Then in your project:

```bash
node <zforge folder>/dist/zforge-member.mjs update
```

To write the files into your own branch instead, run `node <zforge folder>/dist/zforge-member.mjs install --target .`. Commit, open a pull request and merge it. Edited files are skipped unless you add `--force`.

The install refuses when its list of reviewed dependencies is older than 180 days. If `zforge.yaml` has dependency entries you edited, review them and set their `reviewedAt` date.

## Coming from 1.x

A project set up with a 1.x version cannot be updated, and `zforge` does not move it. Remove the old package and the old project files first, then set up again. The [README](../../README.md) lists what to remove and what you can keep.

## Remove zforge

These steps are for 2.0.0 and later. There is no uninstall command, so you remove the files yourself.

1. Merge or close every open `zforge/*` pull request. Let running zforge runs finish.
2. On a new branch, open `.zforge/MANIFEST.json`. Its `files` list names what the install manages: agent files, the ticket form and the workflow.
3. Delete the files in that list.
4. Delete `.zforge/`, `zforge.yaml` and `zforge-packs/` if you have it. `zforge-evidence/` holds records of past changes; keep it or delete it.
5. Edit the shared files. Keep your own text.

   | File | Remove |
   |---|---|
   | `AGENTS.md` | the block from `<!-- BEGIN zforge -->` to `<!-- END zforge -->` |
   | `CODEOWNERS`, `.prettierignore` | the block from `# BEGIN zforge` to `# END zforge` |
   | `CLAUDE.md` | the line `@AGENTS.md`, if the install added it |
   | `.github/copilot-instructions.md` (Copilot) | the line `Follow the instructions in AGENTS.md at the repository root.` |
   | `.claude/settings.json` | the hooks that run `node .zforge/zforge.mjs`, and `advisorModel` if zforge set it |

   Delete a file that is then empty. Remove `.zforge/**` from your ESLint ignores if you added it.
6. Open a pull request and merge it.
7. Delete the labels you have. For each one, run `gh label delete <name> --repo <owner>/<repo>`. The names are `zforge`, `zforge:spec-approved`, `zforge:plan-approved`, `zforge:deploy-approved`, `zforge:local`, `zforge:ai-review-override` and `zforge:small`.
8. Delete the secrets that nothing else uses: the agent sign-in secret, and `JIRA_EMAIL` and `JIRA_API_TOKEN` for Jira. Check the deploy environment and its secrets too.
9. Decide about the branch rule. `zforge setup` names the one it adds `zforge: protect <branch>`. It protects your branch without zforge too, so keep it unless you do not want it.
10. Run `npm uninstall -g zenith-forge` to remove the command from your computer.

## See also

- [Troubleshooting](../troubleshooting.md)
- [Command reference](../cli.md)
- [Set up zforge by hand](set-up-by-hand.md)
- [Status](../status.md)
