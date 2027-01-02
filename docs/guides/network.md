<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Limit what agent-written code can reach

Network limits stop your tests and the agent from calling hosts you did not list. You first watch what would be refused, then refuse it.

They work in the GitHub workflow with Claude Code only. Local runs have no network limit.

## Choose a mode

| `network.mode` | What happens |
|---|---|
| `off` | Nothing changes. This is the default when `zforge.yaml` has no `network` section. |
| `report` | No host is refused. Calls that would be refused are logged. |
| `enforce` | Unlisted hosts are refused. |

A new install with a TypeScript or JavaScript project writes `mode: report`. Other new installs do not switch it on.

`report` is not the same as `off`. In `report` and `enforce`, your commands run as a separate account without `sudo` or Docker. Tests that need Docker or `sudo` can fail. Set `mode: off` for such a project.

## Turn it on

1. Turn on `report`. What you do depends on your project:
   - TypeScript or JavaScript: a new install already has `report`. Go to step 3.
   - TypeScript or JavaScript with the limit off: run `zforge settings set network.mode report`.
   - Any other language: name your package registry in the same command. For Python:

     ```bash
     zforge settings set network.mode report network.deps '["pypi.org","files.pythonhosted.org"]'
     ```

2. Merge the pull request that the command opened.
3. Run a change, then read the `Network:` line in its pull request description.
4. Refuse unlisted hosts, and name the hosts your tests need:

   ```bash
   zforge settings set network.mode enforce network.tests api.example.com
   ```

5. Merge that pull request too.

To edit by hand instead:

1. Add this to `zforge.yaml`:

   ```yaml
   network:
     mode: report
     deps: [registry.npmjs.org]
     tests: []
   ```

2. Run `zforge install --target .` ([Set up by hand](set-up-by-hand.md)). You see a changed `.github/workflows/zforge.yml`.
3. Commit every file the install wrote (`zforge.yaml`, `.github/workflows/zforge.yml` and the files in `.zforge/`) and merge the pull request.

You install again after every change to the mode or a list.

## Add hosts

| Key | Used by |
|---|---|
| `deps` | your install command |
| `tests` | your test, build and format commands |
| `deploy` | a note only: the deploy is not limited |

Write exact host names: lower case, with a dot. Wildcards, ports, paths, IP addresses and `localhost` are refused.

`registry.npmjs.org` is added for TypeScript and JavaScript. For any other language, name your package registry under `deps`. `validate-config` requires it.

There is no list for the agent. It reaches only its model provider (`api.anthropic.com`, or `openrouter.ai`), `github.com` and `api.github.com`. Your repository cannot widen that.

## Read the report

The pull request description shows lines like these:

```
Network: 2 calls refused (tests: `example.com`) (reported, not enforced)
Deploy network: reported, not enforced
```

- `no call refused` means every call was on a list.
- `Network: unknown` means a log could not be read. Do not read it as clean.
- `?` in place of a host means a direct call that had no host name.

The full record is `zforge-evidence/<id>/network.json`. A refused telemetry call from Claude Code is counted as an `agent` call, and is expected.

## What is limited

- Your install, test, build and format commands: only the listed hosts, plus this machine.
- The agent: its model provider and GitHub.
- So that the agent can build and test with no package host, what the install step downloaded is copied to the agent's account before it starts. A project with no install command (Maven, by default) needs `stack.installCommand`, or the agent has no packages. Packages that would leave less than 2 GB of disk free are not copied, and the log says so.
- The app under AI review and `aiReview.e2e.command`: this machine only in `enforce`. They run in a copy of the code with no `.git`.

## What is not limited

- The agent can still send anything it can read to the hosts above. That includes a push to any repository its token reaches.
- The deploy command.
- The AI reviewer itself, which also keeps `sudo`.
- Local runs.

## Things that can break

- A tool that ignores `HTTPS_PROXY` has no route out. Node's own `fetch` is one, so it is refused under `enforce`.
- A repository with git submodules stops at set-up.
- A tool that writes to a folder every user can write to fails, because that right is removed.
- A runner without the `acl` tools (`getfacl`, `setfacl`) stops the run. GitHub runners have them.
- `/usr` and `/opt` are read-only from the set-up until the deploy command. A step of yours that installs there before the deploy command fails. The deploy command can install as before.
- The set-up step adds a short time to each run. The step's log says the seconds of each part. Measured on real runners: 10 to 21 seconds. With Rust or .NET files in the repository (such as `Cargo.toml`, `global.json` or `*.csproj`) it took 37 to 59, because the two accounts get their own copy of those tools. If a change brings the first such file, the tools are there from its next run on.
- Without a .NET file name in the repository, the accounts' home folders have no `.dotnet`. Only global tools in `~/.dotnet` are missing; `dotnet` itself is in `/usr/share`. If you need them, commit a `global.json`.
- A `/zforge merge` run skips the set-up and the install, because it runs no agent and nothing of your change.

Some known gaps are still being checked on real runners. See [status](../status.md).

## See also

- [Security](../security.md)
- [Test against databases and other services](services.md)
- [Settings](../settings.md)
- [Troubleshooting](../troubleshooting.md)
