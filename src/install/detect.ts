import { lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { MIN_NODE_TOOL, TOOL_VERSION_RE } from '../stack/tools.js';

/** What the installer guessed from the files at the root of the project. */
export interface DetectedStack {
  language: string;
  testCommand: string;
  installCommand?: string;
  buildCommand?: string;
  tools?: { node?: string; python?: string };
  /** The marker files the commands come from. */
  from: string;
  /** Markers of other project types, also found. */
  also: string[];
  /** What the person must still do before these commands work. */
  warning?: string;
  /** Said when another project type has tests that testCommand does not run. */
  unrun?: string;
}

/** Scaffolded as the test command when no project type is found; validate-config refuses it. */
export const TEST_COMMAND_UNSET = 'zforge-test-command-not-set';

const MAX_BYTES = 1024 * 1024;
const PNPM = 'npx --yes pnpm@10';
/** Yarn 2 or later: the runner's yarn is 1.x, and npx runs corepack whether or not Node ships it. */
const COREPACK_YARN = 'npx --yes corepack yarn';
const DEV_REQUIREMENTS = ['requirements-dev.txt', 'dev-requirements.txt', 'requirements-test.txt'];
export const NO_TEST_WARNING = 'package.json has no test script that works: add one, or give the command that runs your tests';
const RUBY_WARNING = "this is a Ruby project, and GitHub's runner has no Bundler and stack.tools does not cover Ruby yet, so no commands were written";

/** Packages that bring pytest: itself, and common plugins that require it (not every `pytest-*` does). */
const BRINGS_PYTEST = new Set(['pytest', 'pytest-asyncio', 'pytest-cov', 'pytest-django', 'pytest-mock', 'pytest-timeout', 'pytest-xdist']);
/** Extras and groups that win over file order, best first. */
const TEST_NAMES = ['test', 'tests', 'testing', 'dev'];
/** A name that can go into a command as it is. */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const SOLUTION = /\.slnx?$/;
/** MSBuild counts these beside a solution: a bare `dotnet test` fails when there is more than one (MSB1011). */
const DOTNET_PROJECT = /\.[^.]+proj$/;
/**
 * The test runner of .NET in global.json, which may hold comments, so it is not read as JSON. With it the
 * .NET 10 SDK takes a solution only after `--solution` and a project only after `--project`; .NET 11 takes both forms.
 */
const TESTING_PLATFORM = /"runner"\s*:\s*"Microsoft\.Testing\.Platform"/;
/** Strings, comments, brackets, `=`, newlines and bare words; commas and blanks are skipped. */
const TOML_TOKEN = /"""[\s\S]*?(?:"""|$)|\'\'\'[\s\S]*?(?:\'\'\'|$)|"[^"\\\n]*(?:\\.[^"\\\n]*)*"|"[^\n]*|'[^'\n]*'|#[^\n]*|[\[\]{}=\n]|[^\s"'#[\]{}=,]+/g;

/**
 * The strings of every array in a TOML text, by dotted key (`project.dependencies`). Not a TOML parser: enough to read
 * lists of requirements. Strings inside an inline table (`{include-group = "x"}`) are not items of the array.
 */
function tomlArrays(text: string): [string, string[]][] {
  const out: [string, string[]][] = [];
  const unquote = (token: string): string => token.replace(/^(["'])(.*)\1$/, '$2');
  let table = '';
  let line: string[] = [];
  let open: string[] = [];
  const end = (): void => {
    const eq = line.indexOf('=');
    if (eq < 0) {
      if (line[0] === '[') table = line.filter((t) => t !== '[' && t !== ']').map(unquote).join('');
    } else {
      const key = [table, line.slice(0, eq).map(unquote).join('')].filter(Boolean).join('.');
      const items: string[] = [];
      const nest: string[] = [];
      for (const t of line.slice(eq + 1)) {
        if (t === '[' || t === '{') nest.push(t);
        else if (t === ']' || t === '}') nest.pop();
        else if (nest.join('') === '[' && /^["']/.test(t)) items.push(unquote(t));
      }
      out.push([key, items]);
    }
    line = [];
  };
  for (const [t] of text.matchAll(TOML_TOKEN)) {
    if (t.startsWith('#')) continue;
    if (t === '\n') {
      if (open.length === 0) end();
      continue;
    }
    if (t === '[' || t === '{') open.push(t);
    else if (t === ']' || t === '}') open.pop();
    line.push(t);
  }
  // An array that is never closed is not read.
  if (open.length === 0) end();
  return out;
}

const bringsPytest = (requirements: string[]): boolean =>
  requirements.some((r) => BRINGS_PYTEST.has((/^\s*([A-Za-z0-9._-]+)/.exec(r)?.[1] ?? '').toLowerCase().replace(/[-_.]+/g, '-')));

/** Where pyproject.toml lists pytest: the project's own dependencies, an extra, or a dependency group. */
function pytestIn(toml: string): { project: boolean; extra?: string; group?: string } {
  const arrays = tomlArrays(toml);
  const pick = (prefix: string): string | undefined => {
    const names = arrays
      .filter(([key, items]) => key.startsWith(prefix) && bringsPytest(items))
      .map(([key]) => key.slice(prefix.length))
      .filter((n) => SAFE_NAME.test(n));
    return TEST_NAMES.find((n) => names.includes(n)) ?? names[0];
  };
  const extra = pick('project.optional-dependencies.');
  const group = pick('dependency-groups.');
  return {
    project: arrays.some(([key, items]) => key === 'project.dependencies' && bringsPytest(items)),
    ...(extra !== undefined && { extra }),
    ...(group !== undefined && { group }),
  };
}

type Commands = Omit<DetectedStack, 'tools' | 'also' | 'unrun'>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A test script that can pass: `npm init` writes one that always fails. A package.json that cannot be read is not judged. */
function lacksTest(pkg: unknown): boolean {
  if (!isObject(pkg) || (pkg['scripts'] !== undefined && !isObject(pkg['scripts']))) return false;
  const test = (pkg['scripts'] as { test?: unknown } | undefined)?.test;
  return typeof test !== 'string' || test.trim() === '' || test.includes('no test specified');
}

const andList = (items: string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/**
 * One test command is written. A type of another language with a command of its own is named (Maven beside Gradle are
 * two ways to build one project). Both cannot be chained in zforge.yaml: stack commands take no shell characters.
 */
function unrunWarning(chosen: Commands, others: Commands[]): string | undefined {
  if (chosen.testCommand === TEST_COMMAND_UNSET) return undefined;
  const left = others.filter((c) => c.testCommand !== TEST_COMMAND_UNSET && c.language !== chosen.language);
  if (left.length === 0) return undefined;
  const installs = left.flatMap((c) => (c.installCommand === undefined ? [] : [`"${c.installCommand}"`]));
  const install = installs.length === 0 ? '' : `; their installs (${installs.join(', ')}) belong in stack.installCommand the same way`;
  return `only "${chosen.testCommand}" runs, so the tests of ${andList(left.map((c) => `"${c.testCommand}" (${c.from})`))} do not: to run them too, put the commands in one script of your project and set stack.testCommand to run it, for example "sh test.sh" (a command with && is refused)${install}`;
}

/** Root folder only, but for one solution in `src/`. Symlinks are never followed: a marker is a regular file. */
export function detectStack(root: string): DetectedStack | null {
  const stat = (name: string): Stats | undefined => {
    try {
      return lstatSync(join(root, name));
    } catch {
      return undefined;
    }
  };
  const has = (name: string): boolean => stat(name)?.isFile() === true;
  /** The text of a regular file of at most 1 MB; otherwise undefined. */
  const text = (name: string): string | undefined => {
    const st = stat(name);
    if (!st?.isFile() || st.size > MAX_BYTES) return undefined;
    try {
      return readFileSync(join(root, name), 'utf8');
    } catch {
      return undefined;
    }
  };
  const names = readdirSync(root).sort();
  const first = (...files: string[]): string | undefined => files.find(has);
  const simple = (from: string | undefined, language: string, testCommand: string, installCommand?: string, buildCommand?: string): Commands | undefined =>
    from === undefined ? undefined : { language, testCommand, from, ...(installCommand !== undefined && { installCommand }), ...(buildCommand !== undefined && { buildCommand }) };

  const node = (): Commands | undefined => {
    if (!has('package.json')) return undefined;
    let script = false;
    let berry = false;
    let untested = false;
    try {
      const pkg = JSON.parse(text('package.json') ?? '') as { scripts?: { build?: unknown }; packageManager?: unknown } | null;
      script = typeof pkg?.scripts?.build === 'string';
      berry = Number(/^yarn@(\d+)/.exec(String(pkg?.packageManager))?.[1] ?? 0) >= 2;
      untested = lacksTest(pkg);
    } catch {
      /* present, without details */
    }
    const language = has('tsconfig.json') ? 'typescript' : 'javascript';
    const of = (lock: string | undefined, run: string, install: string, build: string): Commands => ({
      language, testCommand: untested ? TEST_COMMAND_UNSET : `${run} test`, installCommand: install, ...(script && { buildCommand: build }),
      ...(untested && { warning: NO_TEST_WARNING }),
      from: lock === undefined ? 'package.json' : `package.json and ${lock}`,
    });
    if (has('pnpm-lock.yaml')) return of('pnpm-lock.yaml', PNPM, `${PNPM} install --frozen-lockfile`, `${PNPM} run build`);
    if (has('yarn.lock')) {
      return berry
        ? of('yarn.lock', COREPACK_YARN, `${COREPACK_YARN} install --immutable`, `${COREPACK_YARN} run build`)
        : of('yarn.lock', 'yarn', 'yarn install --frozen-lockfile', 'yarn build');
    }
    const lock = first('package-lock.json');
    return of(lock, 'npm', lock === undefined ? 'npm install' : 'npm ci', 'npm run build');
  };

  const requirements = (): Commands | undefined => {
    if (!has('requirements.txt')) return undefined;
    const files = ['requirements.txt', ...DEV_REQUIREMENTS.filter(has)];
    return simple(files.join(' and '), 'python', 'python3 -m pytest', `python3 -m pip install ${files.map((f) => `-r ${f}`).join(' ')}`);
  };

  const dotnet = (): Commands | undefined => {
    const solutions = names.filter((n) => SOLUTION.test(n) && has(n));
    const projects = names.filter((n) => DOTNET_PROJECT.test(n) && has(n));
    const count = solutions.length + projects.length;
    const platform = TESTING_PLATFORM.test(text('global.json') ?? '');
    const safe = (name: string): boolean => SAFE_NAME.test(name) && !name.startsWith('-');
    // `from` is the solution or project; `target`: the commands name it.
    const of = (from: string, target?: string, warning?: string): Commands => {
      const to = target === undefined ? '' : ` ${target}`;
      // A name that cannot go into a command is left out: a bare dotnet test finds the one there is.
      const tested = platform && (target !== undefined || safe(from)) ? ` ${SOLUTION.test(from) ? '--solution' : '--project'} ${from}` : to;
      return { language: 'csharp', testCommand: `dotnet test${tested}`, installCommand: `dotnet restore${to}`, from, ...(warning !== undefined && { warning }) };
    };
    const none = (from: string, warning: string): Commands => ({ language: 'csharp', testCommand: TEST_COMMAND_UNSET, from, warning });
    // A command names `folder` + `name`; a name that starts with `-` would be read as an option.
    const named = (folder: string, name: string, warning?: string): Commands =>
      safe(name)
        ? of(`${folder}${name}`, `${folder}${name}`, warning)
        : none(`${folder}${name}`, `the name of ${folder}${name} cannot go into a command as it is: rename it, or give the command that runs your tests`);

    if (count === 0) {
      // A linked folder is not followed.
      if (stat('src')?.isDirectory() !== true) return undefined;
      const inSrc = readdirSync(join(root, 'src')).filter((n) => SOLUTION.test(n) && has(`src/${n}`));
      return inSrc.length === 1 ? named('src/', inSrc[0]!) : undefined;
    }
    const [solution, ...more] = solutions;
    const marker = solution ?? projects.find((n) => n.endsWith('.csproj'));
    if (marker === undefined) return undefined;
    if (count === 1) return of(marker);
    if (solution === undefined) {
      return none(marker, `several project files and no solution (${projects.join(', ')}), so a bare dotnet test fails: add a solution, or give the command that runs your tests`);
    }
    return named('', solution, more.length === 0 ? undefined : `several solutions at the root, and the commands name only ${solution}, not ${more.join(', ')}: check that it holds your tests`);
  };

  // Editable: a plain `pip install .` copies the package, so the tests would still run the code from before the change.
  const editable = (): Commands | undefined => {
    const c = simple(first('pyproject.toml', 'setup.py'), 'python', 'python3 -m pytest', 'python3 -m pip install -e .');
    if (c === undefined) return c;
    const { project, extra, group } = pytestIn(text('pyproject.toml') ?? '');
    if (project) return c;
    if (extra !== undefined) return { ...c, installCommand: `python3 -m pip install -e ".[${extra}]"` };
    if (text('setup.py')?.includes('pytest')) return c;
    // `pip install --group` needs pip 25.1; the python3 of GitHub's ubuntu-latest has 24.0.
    const why = group === undefined
      ? `${c.from} lists pytest neither in the project dependencies nor in an extra that could be read`
      : `${c.from} has pytest in the dependency group ${group}, which needs pip 25.1 or later (GitHub's ubuntu-latest has 24.0)`;
    return { ...c, warning: `${why}: add pytest (and dev extras) to stack.installCommand` };
  };

  // One entry per project type, in the order that decides which one wins.
  const found = [
    node(),
    // The runner has pipx, not uv or poetry.
    simple(first('poetry.lock'), 'python', 'pipx run poetry run pytest', 'pipx run poetry install')
      ?? simple(first('uv.lock'), 'python', 'pipx run uv run pytest', 'pipx run uv sync')
      ?? requirements()
      ?? editable(),
    simple(first('go.mod'), 'go', 'go test ./...', 'go mod download', 'go build ./...'),
    simple(first('Cargo.toml'), 'rust', 'cargo test', 'cargo fetch', 'cargo build'),
    simple(first('mvnw'), 'java', 'sh mvnw -B test') ?? simple(first('pom.xml'), 'java', 'mvn -B test'),
    simple(first('gradlew'), 'java', 'sh gradlew test') ?? simple(first('build.gradle', 'build.gradle.kts'), 'java', 'gradle test'),
    dotnet(),
    has('Gemfile') ? { language: 'ruby', testCommand: TEST_COMMAND_UNSET, from: 'Gemfile', warning: RUBY_WARNING } : undefined,
    simple(first('composer.json'), 'php', 'composer test', 'composer install --no-interaction'),
  ].filter((c): c is Commands => c !== undefined);
  // A package.json without a test script, beside a type with a test command, is likely there for tooling only.
  // A type with a warning of its own is no better: its command would not work as it is. A .NET command with a
  // warning does work.
  const tested = found[0]?.warning === NO_TEST_WARNING
    ? found.findIndex((c) => c.testCommand !== TEST_COMMAND_UNSET && (c.warning === undefined || c.language === 'csharp'))
    : -1;
  if (tested > 0) found.unshift(...found.splice(tested, 1));
  const [chosen, ...others] = found;
  if (chosen === undefined) return null;

  const version = (...files: string[]): string | undefined => {
    for (const f of files) {
      const v = text(f)?.trim().replace(/^v/, '');
      if (v !== undefined && TOOL_VERSION_RE.test(v)) return v;
    }
    return undefined;
  };
  const nodeVersion = version('.nvmrc', '.node-version');
  const python = version('.python-version');
  const tools = {
    ...(nodeVersion !== undefined && Number(nodeVersion.split('.')[0]) >= MIN_NODE_TOOL && { node: nodeVersion }),
    ...(python !== undefined && { python }),
  };
  const unrun = unrunWarning(chosen, others);
  return { ...chosen, ...(unrun !== undefined && { unrun }), ...(Object.keys(tools).length > 0 && { tools }), also: others.map((c) => c.from) };
}
