# Language gaps found before the trial in Java, .NET, Go and Rust: plan

Found on 2027-01-02 on main a302af4 with small sample projects and no agent. The text of this file is design and plan in one.

## Global Constraints

- Tests first. Small, readable changes in the style of the file; simple English in texts, no em-dashes.
- The rendered workflow is a few bytes under its limit: do not change `src/ci/script.ts`.
- "checked, nothing open" must never stand for a package whose version zforge does not know.
- Nothing about a project leaves the machine: no new network access.
- While working run only the affected test files, and `npx tsc --noEmit` once at the end.

## Task 1: packages whose version is set in another file

**Seen:** OSV-Scanner 2.8.1 reports such a package with an empty version and the scan ends "checked", with no finding.

- Maven: `spring-boot-starter-parent` 2.6.0 with `com.h2database:h2` without a version (1.4.200 in fact, severity 9.8).
- .NET: `<PackageReference Include="Newtonsoft.Json" />` with `<PackageVersion Include="Newtonsoft.Json" Version="12.0.1" />` in `Directory.Packages.props` (7.5). The program reads that props file and finds 0 packages in it.

**Rules**

1. **.NET central versions are found.** For each `Directory.Packages.props` zforge gives the program one more file in the same folder, under a name it reads (as `writeSide` does for requirements files), with every `PackageVersion` and `GlobalPackageReference` that has a literal version. What is found there is reported under the path of the props file. A literal `VersionOverride` of a project file is given to the program the same way, reported under the project file. XML is read by a small bounded reader (comments skipped, attributes in any order and quote, `Version` also as a child element, names compared without case); no new dependency. Text comes from an untrusted branch: escape what is written, no slow patterns.
2. **A package without a known version is said, not hidden.** That is an entry of the report with an empty version, or one that is no version (`$(X)`, `${x}`), that rule 1 did not resolve. A .NET reference counts as resolved when the nearest `Directory.Packages.props` in its folder or above gives the name a literal version, or its `VersionOverride` does.
   - A package that the change brings in without a known version (the side before has no such entry of that name in that file) is a finding of the new kind `unversioned`, level `warn`, with file and name. It never stops a change: with Spring Boot it is the usual way to add a package.
   - The result carries `unchecked`, the number of different packages (ecosystem and name) without a known version on the change's side. Absent or 0 when there is none. Older records without it stay valid.
   - Every text that says what was checked (pull request table and row, records, AI reviewer's facts, wherever "nothing open" or "N package files checked" is written) says the number too, for example "2 packages not checked: their version is set outside these files".
3. **An earlier result is not reused.** The hash `of` gets a number for the rules of the scan, so an open change is scanned again after the update.
4. `docs/security.md`: what is read, the new row in "What stops and what warns", and under "What stays open": of `pom.xml` and .NET project files only the packages named there are checked, not those that they bring along, unless `packages.lock.json` or a Gradle lock file lists them; versions that a parent or BOM outside the repository sets are not known.

**Tests:** unit tests with the stand-in program of `test/scan-packages.test.ts`, and one run by hand with the real program over the two samples above, with its output in the report.

## Task 2: .NET test folders, solutions, failing tests, and two project types at the root

1. `isTestPath` (`src/evidence/test-integrity.ts`): a `.cs`, `.fs`, `.vb` or `.swift` file is a test when a folder above it is named like `Tests`, `UnitTests`, `Shop.Tests`, `Shop.UnitTests`, `Shop.Test`. Not `Contests`, `Latest`, `TestData` alone, nor a `.csproj` or `.json` in such a folder.
2. `detectStack` (`src/install/detect.ts`):
   - No solution or project file at the root but exactly one solution in `src/`: `dotnet test src/Shop.sln` and `dotnet restore src/Shop.sln`. `src` must be a real folder, the solution a regular file.
   - More than one solution or project file in one folder makes a bare `dotnet test` fail ("MSB1011"). With one solution among them, name it. With several solutions take the first by name, name it in the command and warn with the names of the others.
   - A name that is not safe in a command as it is gives no command but a warning.
   - `installLeftovers` and anything else that compares with `dotnet restore` knows the longer form.
3. Two project types with a test command at the root (for example `pom.xml` and `package.json` with a test script): keep the choice of today, and warn in words that only the chosen tests run, naming the other command and how to run both in `stack.testCommand`. First check that the test command goes through a shell. Show the warning wherever install and setup show `warning`. A `package.json` without a test script beside a tested type stays quiet, as today.
4. `failingTests` (`src/cli/stop-notes.ts`): name failing .NET tests from `  Failed Ns.Class.Method [12 ms]` and from `[xUnit.net 00:00:00.50]     Ns.Class.Method [FAIL]`, arguments of a theory included, each test once. Lines such as `Failed!  - Failed:     1, Passed: ...` are no test.
5. `docs/settings.md`, the .NET part: what setup now finds.

## Not done here

- Looking up versions of public parents such as Spring Boot at Maven Central: this would tell another server which parent a project uses, so the owner decides.
