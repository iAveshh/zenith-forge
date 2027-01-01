<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# zforge's own name and logo on GitHub

zforge can open pull requests, comment, review and commit under its own name and logo, in place of `github-actions[bot]`. For that you make a GitHub App that belongs to your own account or organisation. `zforge identity` makes it for you. Nothing goes through our systems.

`zforge identity` and the App ran on real GitHub in one trial project of a personal account. Not tried yet: an organisation, a second repository, a renamed App and a replaced key (see [status](../status.md)).

## Without an App

You do nothing. Every project gets this with the update:

- A pull request description starts with a small logo and **zforge**.
- Every comment and review that zforge posts starts with the same line.
- The agent no longer comments by itself. zforge posts its words for it, under **Agent summary.**, and says they are the agent's own words.

The author stays `github-actions[bot]`. If the picture does not load, the name still reads.

## With an App

People see `<name>[bot]` and your App's logo on the pull requests zforge opens, on its comments and reviews, and on the commits it makes in the workflow. No approval or other gate changes. An App cannot approve anything in zforge.

The App gets three rights on the repositories where you install it: write pull requests, write issues and read contents. It cannot push code or merge. Read [what its key can do in the wrong hands](../security.md#zforges-github-app-githubapp) first.

## Set it up

You need:

- Admin rights on the repository, and `gh` signed in with the `workflow` permission.
- The same zforge version as the project (`zforge update`).
- A computer with a browser and direct access to `https://api.github.com`.
- For an organisation, the right to make GitHub Apps for it.

1. Turn the network limit on. The App needs it, so that code the agent writes runs under another account and cannot read the App's token. Skip this if `network.mode` is `report` or `enforce` already.

   ```bash
   zforge settings set network.mode report
   ```

   Merge that pull request. For a language other than TypeScript or JavaScript, see [network limits](network.md). A project that cannot use the limit (Copilot, or tests that need Docker) keeps the zforge line only.

2. In a clone of the project, run:

   ```bash
   zforge identity
   ```

   The App is named `zforge-<owner>`, cut to 34 characters. Another name: `zforge identity --name <name>`.

3. The command opens a page on your computer. Press **Go to GitHub**, then **Create** on GitHub. You can still change the name there. The page waits 10 minutes.

   The command stores the App's key as the repository secret `ZFORGE_GITHUB_APP_KEY`. The key is never written to a file or printed.

4. GitHub's install page opens. Choose the repository and install. The command waits up to 15 minutes.
5. The command opens a pull request that adds the App to `zforge.yaml` and writes the workflow again. Merge it.
6. If zforge changes are open, run `zforge update --open-changes`.
7. Upload the logo by hand, because GitHub takes it no other way. Take [`docs/images/zforge-logo.png`](../images/zforge-logo.png). The command prints the address of the App's settings page. Upload it there under "Display information".

`zforge check` then has a line `the App posts as <name>[bot]`.

## A second repository

One App can serve all repositories of the same account or organisation. GitHub does not show the key again, so make a new one:

1. Turn the network limit on in the second repository (step 1 above).
2. On the App's settings page, generate a private key. GitHub downloads a `.pem` file.
3. In a clone of the second repository, run this. The client id is `github.app.clientId` in the first project's `zforge.yaml`.

   ```bash
   zforge identity --key-file <file.pem> --client-id <id>
   ```

4. Install the App on the second repository, and merge the pull request.
5. Delete the `.pem` file.

The App must belong to the owner of the repository. An organisation can also store the secret once for several repositories, by hand. zforge does not do that for you.

## Replace the key

1. On the App's settings page, generate a new private key.
2. Run `zforge identity --key-file <file.pem> --client-id <id>` with the same client id. It stores the new key. No pull request is needed.
3. Delete the old key on the App's page, and delete the `.pem` file.

Do this for every repository that holds the secret.

## Switch it off

```bash
zforge settings set github.app.enabled false
```

Merge the pull request. zforge posts as `github-actions[bot]` again, and still knows the App's old comments as its own.

Do not delete the `github.app` entry instead. zforge would no longer know the old comments, and could post a finding a second time.

Switching it off does not end the key. For that, delete the key or the App on GitHub, and the secret (`gh secret delete ZFORGE_GITHUB_APP_KEY`). To turn the network limit off, switch the App off first.

## What still shows github-actions[bot]

- Labels, reviewer requests and later edits of a title or description.
- Merges by zforge, and the comments of [the merge line](merge-line.md)'s own job.
- Deployments, and all comments of the deploy job.
- The records that a gate reads: "approvals revoked" and the stamp of spec, plan and ticket.
- zforge's pushes in the activity list, and the Actions tab.
- Comments from before the App's token is made, when a job fails early.
- A pull request that zforge opens when its branch already holds code. A pull request keeps its author, also one opened before you set this up.
- Reviews, when one of your workflows listens to `pull_request_review` or `pull_request_review_comment`. With the App's name, such a review would start that workflow on the change's code without a person's yes.
- Posts after 55 minutes in one job, because the token lasts one hour.
- Any post that the App could not make.

In a [local run](local-runs.md), zforge posts and commits as you.

## What else changes

- **Your project's checks start at once** when zforge opens a pull request by the App. You do not need "Approve workflows to run". zforge does this only when the branch holds evidence files and no code at the moment it opens the pull request; it checks this right before. Later pushes are as before.
- Your workflows that react to comments now also start for zforge's comments. GitHub runs them from the default branch.
- zforge ignores events of bots, so its own comments do not start it.

## Proxies

`zforge identity` calls `https://api.github.com` itself. It does not use `gh` for that, and does not read a proxy from your environment. If `HTTPS_PROXY` names your proxy and your Node supports it, set `NODE_USE_ENV_PROXY=1`. Or run the command on a computer with direct access.

## Fix a problem

The command says what it changed. These are its messages, shortened:

| The command says | Do this |
|---|---|
| `your login is no admin of <repo>` | ask an admin to run it |
| `has another zforge than yours` | run `zforge update`, merge, then run it again |
| `zforge needs the network limit on for a name of its own` | step 1 above |
| `zforge.yaml names the App <name> already` | to store a key of it, use `--key-file` and `--client-id` |
| `has the secret ZFORGE_GITHUB_APP_KEY already` | an earlier run made an App. Go on with `--key-file`, or delete that secret and the old App |
| `https://api.github.com/ does not answer` | see [Proxies](#proxies) |
| `no answer from GitHub's page in time` | run it again, and press **Create** within 10 minutes |
| `GitHub did not hand over the new App`, or `stopped before its key was here` | delete the App on your GitHub Apps page, then run it again |
| `the App <name> is of the account <other>` | sign in on github.com as someone who can make Apps for the repository's owner |
| `GitHub does not take this key for the client id` | check the client id and that the `.pem` file is a key of this App |
| `gh could not store its key` | make a private key on the App's page and run the command the message shows |
| `the App <name> is not installed on <repo>` | install it at the address shown, then run the command the message shows |
| `could not read the user <name>[bot]` | the key is stored. Run the command the message shows |

In the workflow log and in `zforge check`:

| You read | Do this |
|---|---|
| `zforge got no token of its GitHub App` | check the secret `ZFORGE_GITHUB_APP_KEY`, and that the App is installed on the repository. The run goes on as `github-actions` |
| `the key is of the GitHub App <other>, but zforge.yaml names <name>` | correct `github.app.slug` |
| `the zforge App could not post; the workflow's token posts instead` | nothing is lost. If it happens often, check the App's rights and installation |
| `the pull request could not be opened with the App's token` | the same check. The pull request is opened as `github-actions` |
| `GitHub has no user <name>[bot]`, or `zforge does not know its posts as its own` | the App was renamed or deleted, or `github.app` names another one. Correct `zforge.yaml` |
| a run says zforge was installed again | comment `/zforge`, or run `zforge update --open-changes` |

## See also

- [Security](../security.md)
- [The workflow in detail](../workflow.md)
- [Settings](../settings.md)
