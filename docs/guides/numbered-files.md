<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Keep numbered files in order

With the setting `numberedFiles`, zforge gives a change's numbered files, such as database migrations, a free number. Without the setting, nothing is different.

You need this because two changes built at the same time can both take `017`, as in `017_add_tax.sql`. Or `018` lands first, and a tool that refuses a lower number then refuses `017`.

## Set it up

`zforge setup` asks about it when it finds such a folder. In a project that has zforge already, the pull request of `zforge update` suggests it.

```yaml
numberedFiles:
  - files: ['migrations/*.sql']
    afterDeploy: ask       # or renumber
```

**Leave the setting out when:**

- **A tool links the files to each other.** Django and Alembic name the earlier migration inside the file, and other tools keep a journal, snapshot or checksum file beside them. A new file name does not repair such a link.
- **Your numbers are dates,** such as `20261227101500_x.sql`. Two of them are practically never the same. Add the setting only when your tool refuses a date that is older than one it has already run.

## What counts as the number

- The first run of digits, at the start of the name or after one `V`: `017_add_tax.sql`, `V17__add_tax.sql`.
- `017_x.up.sql` and `017_x.down.sql` share one number.
- Each folder counts on its own.

A version or date written in parts (`V1.2__x.sql`, `2024_01_15_add.sql`) is not supported. zforge leaves such a file as it is, and `zforge check` warns about it.

Two different files of one change with one number that are no up and down pair stay as they are. zforge does not judge that. The AI review still reports them as a finding.

## When a number is taken

A number is **taken** when the default branch has it, or another open change has it in a file whose deploy has begun. It is **too low** when the default branch has a higher one.

1. Before the agents plan and build, zforge tells them the next free number for a new file. Before they verify and review, it tells them that zforge itself looks after the numbers of the change's files.
2. When a number is still taken or too low, zforge itself, not an agent, renames the change's files in that folder. They get the next free numbers, in their old order. In the files that the change itself changed, it replaces the old file name by the new one. It changes nothing else.
3. One comment names the old and the new names. The change is tested, verified and reviewed again. Spec and plan approvals stay.

This happens when zforge brings the change up to date with the default branch: before it plans, builds or verifies, on `/zforge update`, and at a turn of the [merge line](merge-line.md). With `branchUpdate.auto: false`, only on the last two.

Right before a deploy zforge looks once more. If the number is taken by then, nothing is deployed, and the comment asks you to comment `/zforge update`.

### A file of the default branch was replaced

Sometimes main was merged in by hand, and the change's own text was kept in a numbered file of the default branch that it had added itself under the same name. Then zforge renames nothing and asks a person: take the default branch's text again, and add yours under a new number. A change that only edits a numbered file of the default branch is not concerned.

## When a deployed file needs a new number

A database that ran a file under its old name would run it again under a new one. So zforge does not rename a deployed file by itself. A file counts as deployed once a deploy of it has begun, whether it worked or not. One comment names every deployed file that would get a new name, and asks you to choose:

1. Rename the entry in the migration table of the deploy environment to the new name, or reset that database. Then comment `/zforge update renumber`. zforge renames the file, and the change is verified and reviewed again. Comment `/zforge merge` again when it is ready.
2. Leave the change out of the line with `/zforge merge off` and sort it out by hand.

Your yes counts for the names in that comment. When the names have changed meanwhile, or zforge has not asked yet, `/zforge update renumber` renames nothing. A comment then shows the names as they are now, and you comment `/zforge update renumber` again. After the renaming, one comment lists the entries to correct before the next deploy, unless you already did.

## With the merge line

A change is deployed before it lands. So with `afterDeploy: ask`, a number that is taken while the change waits in the line always ends in a question. The other changes in the line go on meanwhile.

A project whose test database is built anew at each deploy should set `afterDeploy: renumber`: zforge then renames without asking.

## One limit

A change has two numbered files. The second is deployed, the first is not, and the first needs a new number. The first then gets a higher number than the second. Check that the second does not need the first to run before it.

## See also

- [Daily use](../daily-use.md)
- [Deploy](deploy.md#numbered-files-and-deploys)
- [Security](../security.md#numbered-files)
