<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# When the security scan holds a change

zforge looks for leaked keys and for packages with known problems. A serious finding holds the change: zforge merges and deploys nothing until the package is repaired or a person allows the finding. A leaked key always needs a person.

| To settle a finding | Do this |
|---|---|
| A leaked key or password | replace it at its provider, then comment `/zforge allow <id> <reason>` |
| A package with a known problem | take another version or package and push, or comment `/zforge allow <id> <reason>` |
| A false alarm | comment `/zforge allow <id> <reason>` and say why |

You need write access. **GitHub's own merge button is not blocked by the scan, so do not merge a held change by hand.**

What the scan reads, what stops or only warns, and what it misses: [keys and passwords](../security.md#keys-and-passwords) and [packages](../security.md#packages-with-known-problems).

## What you see on the pull request

The table "Is it safe?" has a row `Security scan`. Below the table stand the counts.

**Leaked keys:** found, repaired, allowed by a person, open and warnings, with at most 10 findings by file and line. "Repaired" stays 0: taking a key out of a file does not undo the leak.

**`Vulnerable packages`:** a second line with the same numbers. "Repaired" counts the findings that are gone, whoever repaired them. A line says how many packages your project already had with known problems. They do not stop the change.

In place of numbers a line can say:

| It says | Meaning |
|---|---|
| "not changed" | no package file changed |
| "not checked, no readable lock file" | packages were not checked. The row `Security scan` then says, for example, `nothing open, packages not checked` |
| "not run yet" or "gave no result" | the scan has no answer. It never means "clean" |
| "off" | this scan is switched off |

## A leaked key

zforge looks for keys and passwords in every commit of a change.

1. While a key is still in a file, the builder takes it out, in at most two rounds.
2. Then zforge comments `zforge stopped: this change contains a leaked key` and waits.
3. Replace each key at its provider.
4. Comment `/zforge allow <id> <reason>`, one comment for each finding. The reason is shown on the pull request with your name.

**A false alarm.** Use the same command and give that as the reason, for example `/zforge allow leak-3f9a2c test data`.

- An allow counts for that one finding in that one commit. The same key written again in a later commit is a new finding.
- When a file must hold a whole made-up key, a person has to push that file and then allow it with `/zforge allow`.

## A package with a known problem

1. When there is a repaired version, the builder takes it, in at most two rounds.
2. Then zforge comments `zforge stopped: this change brings in a package with a known problem` and waits. Without a repaired version it asks you at once.
3. Do one of these:
   - Take another version or another package and push. After your push comment `/zforge` if no run starts.
   - Comment `/zforge allow <id> <reason>`, with the `pkg-` id from the comment, when the problem does not touch your project.

A package file that can no longer be read holds the change too, and so does a lock file that does not hold a package your change added. When the builder says that no command of the project can change the lock file, see how to [repair or allow one](../security.md#packages-with-known-problems).

## When a scan could not run

The change is held. Comment `/zforge` to try again. The comment gives the reason. "the temporary folder does not allow programs to run" means that the computer needs `TMPDIR` set to a folder where programs can run.

## In a local run

**Keys.** The first time, zforge downloads the scanner into its own folder. When it finds a key before the push, it asks `Is this a real key? [Y/n]`.

| Your answer | What happens |
|---|---|
| Yes, no answer or no terminal | nothing is pushed |
| No | the commits are pushed, and GitHub holds the change until someone allows the finding |

If the scan cannot run on your computer, zforge says so and pushes anyway, and GitHub scans after the push. With `securityScan.secrets: warn` it lists what it found and pushes.

**Packages** are not looked for on your computer. GitHub finds them after the push.

## Settings

| Setting | Values |
|---|---|
| `securityScan.secrets` | `stop` (the default), `warn` (findings are only listed) or `off` |
| `securityScan.packages` | `stop` (the default), `warn` or `off` |

Each is independent of the other, and both are read from your default branch. To change one, see [change a setting](../daily-use.md#change-a-setting).

## See also

- [Daily use](../daily-use.md)
- [Security](../security.md)
