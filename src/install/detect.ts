import { lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { MIN_NODE_TOOL, TOOL_VERSION_RE } from '../stack/tools.js';

/** What the installer guessed from the files at the root of the project. */
export interface DetectedStack {
  language: string;
  testCommand: string;
  installCommand?: string;
  buildCommand?: string;
  /** The project's linter and type checker; absent: none was found that would run. */
  lintCommand?: string;
  typeCommand?: string;
  /** Why a check was not set that the project looks meant to have, or how to set one. */
  checksNote?: string;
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
 * The strings of every array in a TOML text, by dotted key (`project.dependencies`), with the value as written (without
 * blanks and commas); every other key and every table header is listed with no strings. Not a TOML parser: enough to read lists of requirements and to see what is set.
 * Strings inside an inline table (`{include-group = "x"}`) are not items of the array.
 */
function tomlArrays(text: string): [key: string, items: string[], value: string][] {
  const out: [string, string[], string][] = [];
  const unquote = (token: string): string => token.replace(/^(["'])(.*)\1$/, '$2');
  let table = '';
  let line: string[] = [];
  let open: string[] = [];
  const end = (): void => {
    const eq = line.indexOf('=');
    if (eq < 0) {
      if (line[0] === '[') {
        table = line.filter((t) => t !== '[' && t !== ']').map(unquote).join('');
        out.push([table, [], '']);
      }
    } else {
      const key = [table, line.slice(0, eq).map(unquote).join('')].filter(Boolean).join('.');
      const items: string[] = [];
      const nest: string[] = [];
      for (const t of line.slice(eq + 1)) {
        if (t === '[' || t === '{') nest.push(t);
        else if (t === ']' || t === '}') nest.pop();
        else if (nest.join('') === '[' && /^["']/.test(t)) items.push(unquote(t));
      }
      out.push([key, items, line.slice(eq + 1).join('')]);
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

/** The package a requirement names, as PyPI compares names; empty for a line that names none. */
const packageName = (requirement: string): string => (/^\s*([A-Za-z0-9._-]+)/.exec(requirement)?.[1] ?? '').toLowerCase().replace(/[-_.]+/g, '-');

/** The package a requirement installs everywhere: none when an environment marker limits it to some. */
const installedName = (requirement: string): string => {
  const own = requirement.replace(/(^|\s)#.*$/, '');
  return own.includes(';') ? '' : packageName(own);
};

const bringsPytest = (requirements: string[]): boolean => requirements.some((r) => BRINGS_PYTEST.has(packageName(r)));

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
type Checks = Pick<DetectedStack, 'lintCommand' | 'typeCommand' | 'checksNote'>;

const checks = (lintCommand: string | undefined, typeCommand: string | undefined, notes: string[] = []): Checks =>
  ({ ...(lintCommand !== undefined && { lintCommand }), ...(typeCommand !== undefined && { typeCommand }), ...(notes.length > 0 && { checksNote: notes.join('. Also, ') }) });

/** Java, .NET and the rest have no one linter; their build checks the types. */
const NO_LINTER = checks(undefined, undefined, ['zforge found no linter for this kind of project: to have one checked, set stack.lintCommand to the command of yours']);

/** An option by which a lint script rewrites files: such a script would change the code it is meant to judge. */
const REWRITES = [/(?:^|\s)(--(?:fix|write|apply|apply-unsafe))(?=[\s=;&|]|$)/, /\bprettier\b[^;&|]*?\s(-w)(?=[\s;&|]|$)/];
/** `tsc` that watches: it never ends. */
const WATCHES = [/\btsc\b[^;&|]*?\s(--watch|-w)(?=[\s=;&|]|$)/];
/** Another script that a script runs: `npm run x`, `pnpm x`, `yarn x`, with options before the name. */
const RUNS_SCRIPT = /\b(?:npm|pnpm|yarn)\s+(?:(?:-[\w-]*(?:=\S+)?|run|run-script)\s+)*([\w:.][\w:.-]*)/g;

/** `pnpm` in every package: it stops at the first that fails, unless told not to. */
const EVERY_PACKAGE = /\bpnpm\s+(?:(?:run|--filter\s+\S+|--?[\w-]+(?:=\S+)?)\s+)*?(?:-r|--recursive|recursive|multi)(?=\s|$)/;
/** A `tsc` script that names no project of its own. */
const PLAIN_TSC = /^\s*tsc(?:\s+--noEmit)?\s*$/;
/** A declared range that holds nothing older than TypeScript 5.6, the first that takes `tsc -b --noEmit`. */
const takesBuildNoEmit = (range: unknown): boolean => {
  if (range === 'latest') return true;
  const m = /^\s*(?:\^|~|=|>=)?\s*v?(\d+)(?:\.(\d+))?(?:\.[\w.-]+)?\s*$/.exec(String(range));
  return m !== null && (Number(m[1]) > 5 || (Number(m[1]) === 5 && Number(m[2] ?? 0) >= 6));
};

/**
 * A tsconfig.json that only names other projects, as Vite writes it: `tsc --noEmit` on it reads no file and ends with 0.
 * The file may hold comments and trailing commas.
 */
function onlyReferences(tsconfig: string): boolean {
  const STRING = String.raw`("(?:\\.|[^"\\\n])*")`;
  const json = tsconfig
    .replace(new RegExp(`${STRING}|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, 'g'), (_all, s: string | undefined) => s ?? ' ')
    .replace(new RegExp(`${STRING}|,(?=\\s*[\\]}])`, 'g'), (_all, s: string | undefined) => s ?? '');
  try {
    const c: unknown = JSON.parse(json);
    const empty = (v: unknown): boolean => Array.isArray(v) && v.length === 0;
    return isObject(c) && empty(c['files']) && (c['include'] === undefined || empty(c['include'])) && Array.isArray(c['references']) && c['references'].length > 0;
  } catch {
    return false;
  }
}

/** The checks of a package.json: its own scripts, else `tsc` when TypeScript is installed and set up. */
function nodeChecks(pkg: unknown, script: (name: string) => string, tsc: string, tsconfig: string | undefined): Checks {
  if (!isObject(pkg)) return {};
  const scripts = isObject(pkg['scripts']) ? pkg['scripts'] : {};
  const notes: string[] = [];
  const text = (name: string): string | undefined => (Object.hasOwn(scripts, name) && typeof scripts[name] === 'string' && scripts[name].trim() !== '' ? scripts[name] : undefined);
  const command = (name: string | undefined, check: string, key: string): string | undefined => {
    if (name === undefined) return undefined;
    const own = text(name)!;
    // The script and those it runs, one level deep, without quotes so that `"--fix"` counts.
    const all = [own, ...[...own.matchAll(RUNS_SCRIPT)].map((m) => text(m[1]!) ?? '')].map((s) => s.replace(/["']/g, ''));
    const option = (patterns: RegExp[]): string | undefined => all.flatMap((s) => patterns.flatMap((p) => p.exec(s)?.[1] ?? []))[0];
    const rewrites = option(REWRITES);
    const watches = option(WATCHES);
    if (rewrites === undefined && watches === undefined) {
      if (all.some((s) => s.includes('&&'))) {
        const both = check === 'lint' && all.some((s) => /\btsc\b/.test(s));
        notes.push(`the ${name} script of package.json chains commands with &&, so while one finds old problems the next never runs and zforge cannot compare it: ${both
          ? 'give the linter and tsc a script each, and set stack.lintCommand to the one and stack.typeCommand to the other'
          : `give each command its own script, and set ${key} to the one that matters most`}`);
      }
      if (all.some((s) => s.split(/&&|[;|]/).some((part) => EVERY_PACKAGE.test(part) && !part.includes('--no-bail')))) {
        notes.push(`the ${name} script of package.json runs pnpm in every package, which stops at the first that fails: add --no-bail, so that the problems of every package are compared`);
      }
      return script(name);
    }
    const why = rewrites !== undefined ? `changes files (${rewrites})` : `runs tsc with ${watches}, which never ends`;
    notes.push(`the ${name} script of package.json ${why}, so it was not set as the ${check} check: set ${key} to a command that only reports`);
    return undefined;
  };
  const lint = command(text('lint') === undefined ? undefined : 'lint', 'lint', 'stack.lintCommand');
  const typed = ['typecheck', 'type-check', 'tsc'].find((n) => text(n) !== undefined);
  const declared = [pkg['dependencies'], pkg['devDependencies']].find((d) => isObject(d) && Object.hasOwn(d, 'typescript')) as Record<string, unknown> | undefined;
  const solution = tsconfig !== undefined && onlyReferences(tsconfig);
  /** What checks a tsconfig.json that only names other projects; none with an older TypeScript. */
  const build = declared !== undefined && takesBuildNoEmit(declared['typescript']) ? `${tsc} -b --noEmit` : undefined;
  const raise = `raise typescript to 5.6 or later, then set stack.typeCommand to ${tsc} -b --noEmit`;
  if (typed !== undefined) {
    if (!solution || !PLAIN_TSC.test(text(typed)!)) return checks(lint, command(typed, 'type', 'stack.typeCommand'), notes);
    notes.push(`the ${typed} script of package.json checks nothing, because tsconfig.json only names other projects, so it was not set as the type check: ${build === undefined ? raise : `${build} takes its place`}`);
    return checks(lint, build, notes);
  }
  if (tsconfig === undefined) return checks(lint, undefined, notes);
  if (declared === undefined) notes.push('tsconfig.json is there but typescript is not among the dependencies of package.json, so no type check was set');
  else if (solution && build === undefined) notes.push(`tsconfig.json only names other projects, so tsc --noEmit would check nothing and no type check was set: ${raise}`);
  return checks(lint, declared === undefined ? undefined : solution ? build : `${tsc} --noEmit`, notes);
}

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
    let parsed: unknown;
    try {
      const pkg = JSON.parse(text('package.json') ?? '') as { scripts?: { build?: unknown }; packageManager?: unknown } | null;
      script = typeof pkg?.scripts?.build === 'string';
      berry = Number(/^yarn@(\d+)/.exec(String(pkg?.packageManager))?.[1] ?? 0) >= 2;
      untested = lacksTest(pkg);
      parsed = pkg;
    } catch {
      /* present, without details */
    }
    const language = has('tsconfig.json') ? 'typescript' : 'javascript';
    const of = (lock: string | undefined, run: string, install: string, build: string, scriptCommand: (name: string) => string, tsc: string): Commands => ({
      ...nodeChecks(parsed, scriptCommand, tsc, has('tsconfig.json') ? text('tsconfig.json') ?? '' : undefined),
      language, testCommand: untested ? TEST_COMMAND_UNSET : `${run} test`, installCommand: install, ...(script && { buildCommand: build }),
      ...(untested && { warning: NO_TEST_WARNING }),
      from: lock === undefined ? 'package.json' : `package.json and ${lock}`,
    });
    if (has('pnpm-lock.yaml')) return of('pnpm-lock.yaml', PNPM, `${PNPM} install --frozen-lockfile`, `${PNPM} run build`, (n) => `${PNPM} run ${n}`, `${PNPM} exec tsc`);
    if (has('yarn.lock')) {
      return berry
        ? of('yarn.lock', COREPACK_YARN, `${COREPACK_YARN} install --immutable`, `${COREPACK_YARN} run build`, (n) => `${COREPACK_YARN} run ${n}`, `${COREPACK_YARN} exec tsc`)
        : of('yarn.lock', 'yarn', 'yarn install --frozen-lockfile', 'yarn build', (n) => `yarn ${n}`, 'yarn tsc');
    }
    const lock = first('package-lock.json');
    return of(lock, 'npm', lock === undefined ? 'npm install' : 'npm ci', 'npm run build', (n) => `npm run ${n}`, 'npx tsc');
  };

  /**
   * The Python checks that are set up in the project's files. A tool is proposed only when the install command brings
   * it (`installed`): a command that is not found would stop every change. `prefix` runs a tool as the tests run.
   */
  const pythonChecks = (installed: Set<string>, prefix?: string): Checks => {
    const tables = tomlArrays(text('pyproject.toml') ?? '').map(([key]) => key);
    const inToml = (tool: string): boolean => tables.some((k) => k === `tool.${tool}` || k.startsWith(`tool.${tool}.`));
    const section = (file: string, name: string): boolean => new RegExp(`^\\[${name}\\]`, 'm').test(text(file) ?? '');
    const run = (tool: string, args: string): string => (prefix !== undefined ? `${prefix} ${args}` : tool === 'pyright' ? args : `python3 -m ${args}`);
    const notes: string[] = [];
    // What the project names at all: in any requirement, with or without a condition.
    const named = new Set([
      ...['requirements.txt', ...DEV_REQUIREMENTS].flatMap((f) => (text(f) ?? '').split('\n').map(packageName)),
      ...tomlArrays(text('pyproject.toml') ?? '').flatMap(([key, items]) => {
        const poetry = /^tool\.poetry\.(?:dependencies|dev-dependencies|group\.[^.]+\.dependencies)\.([^.]+)/.exec(key)?.[1];
        if (poetry !== undefined) return [packageName(poetry)];
        return /^(?:project\.(?:optional-)?dependencies|dependency-groups\.|tool\.uv\.dev-dependencies)/.test(key) ? items.map(packageName) : [];
      }),
    ]);
    const pick = (key: string, check: string, tools: [tool: string, args: string, set: boolean][]): string | undefined => {
      const set = tools.filter(([, , isSet]) => isSet);
      const found = set.find(([tool]) => installed.has(tool));
      if (found !== undefined) return run(found[0], found[1]);
      for (const [tool, args] of set) {
        notes.push(named.has(tool)
          ? `${tool} is listed but not always installed (it is optional or has a condition), so no ${check} check was set: make it an ordinary dependency, then set ${key} to ${run(tool, args)}`
          : `${tool} is set up in this project but its install command does not bring it, so no ${check} check was set: add ${tool} to the dependencies, then set ${key} to ${run(tool, args)}`);
      }
      return undefined;
    };
    const lint = pick('stack.lintCommand', 'lint', [
      ['ruff', 'ruff check', has('ruff.toml') || has('.ruff.toml') || inToml('ruff')],
      // uv puts its .venv into the project folder, and flake8 reads it unless told not to.
      ['flake8', prefix?.includes(' uv ') === true ? 'flake8 --extend-exclude .venv' : 'flake8', has('.flake8') || section('setup.cfg', 'flake8') || section('tox.ini', 'flake8') || inToml('flake8')],
    ]);
    const types = pick('stack.typeCommand', 'type', [
      ['mypy', 'mypy .', has('mypy.ini') || has('.mypy.ini') || section('setup.cfg', 'mypy') || inToml('mypy')],
      ['pyright', 'pyright', has('pyrightconfig.json') || inToml('pyright')],
    ]);
    return checks(lint, types, notes);
  };

  /** The packages in the arrays of pyproject.toml whose key `wanted` takes. */
  const listed = (wanted: (key: string) => boolean): Set<string> =>
    new Set(tomlArrays(text('pyproject.toml') ?? '').flatMap(([key, items]) => (wanted(key) ? items.map(installedName) : [])));

  /** What `poetry install` brings: the main dependencies and every group, without what is marked optional or has a marker. */
  const poetryPackages = (): Set<string> => {
    const toml = tomlArrays(text('pyproject.toml') ?? '');
    const groups = new Set(toml.flatMap(([key, , value]) => (value === 'false' ? [] : /^tool\.poetry\.group\.([^.]+)\.optional$/.exec(key)?.[1] ?? [])));
    const names = listed((k) => k === 'project.dependencies');
    // A dependency is one line (a string, an inline table) or a table of its own: each of its keys is looked at.
    const left = new Set<string>();
    const found = new Set<string>();
    for (const [key, , value] of toml) {
      const m = /^tool\.poetry\.(?:dependencies|dev-dependencies|group\.([^.]+)\.dependencies)\.([^.]+)(?:\.([^.]+))?$/.exec(key);
      if (m === null || groups.has(m[1] ?? '')) continue;
      const name = packageName(m[2]!);
      found.add(name);
      const limited = m[3] === undefined ? /(?:optional=(?!false)|(?:markers|platform|python)=)/.test(value) : (m[3] === 'optional' && value !== 'false') || ['markers', 'platform', 'python'].includes(m[3]);
      if (limited) left.add(name);
    }
    return new Set([...names, ...[...found].filter((n) => !left.has(n))]);
  };

  /** What `uv sync` brings: the project's dependencies and the default groups (only `dev` unless the project says). */
  const uvPackages = (): Set<string> => {
    const set = tomlArrays(text('pyproject.toml') ?? '').find(([key]) => key === 'tool.uv.default-groups');
    const all = set !== undefined && /^["']all["']$/.test(set[2]);
    const groups = set === undefined ? ['dev'] : set[1];
    return listed((k) => k === 'project.dependencies'
      || (k.startsWith('dependency-groups.') && (all || groups.includes(k.slice('dependency-groups.'.length))))
      || (k === 'tool.uv.dev-dependencies' && (all || groups.includes('dev'))));
  };

  const requirements = (): Commands | undefined => {
    if (!has('requirements.txt')) return undefined;
    const files = ['requirements.txt', ...DEV_REQUIREMENTS.filter(has)];
    const installed = new Set(files.flatMap((f) => (text(f) ?? '').split('\n').map(installedName)));
    return { ...simple(files.join(' and '), 'python', 'python3 -m pytest', `python3 -m pip install ${files.map((f) => `-r ${f}`).join(' ')}`)!, ...pythonChecks(installed) };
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
    // With the extra that brings pytest, if that is how it is installed.
    const own = !project && extra !== undefined ? `project.optional-dependencies.${extra}` : undefined;
    const withChecks = { ...c, ...pythonChecks(listed((k) => k === 'project.dependencies' || k === own)) };
    if (project) return withChecks;
    if (extra !== undefined) return { ...withChecks, installCommand: `python3 -m pip install -e ".[${extra}]"` };
    if (text('setup.py')?.includes('pytest')) return withChecks;
    // `pip install --group` needs pip 25.1; the python3 of GitHub's ubuntu-latest has 24.0.
    const why = group === undefined
      ? `${c.from} lists pytest neither in the project dependencies nor in an extra that could be read`
      : `${c.from} has pytest in the dependency group ${group}, which needs pip 25.1 or later (GitHub's ubuntu-latest has 24.0)`;
    return { ...withChecks, warning: `${why}: add pytest (and dev extras) to stack.installCommand` };
  };

  // One entry per project type, in the order that decides which one wins.
  const other = (c: Commands | undefined): Commands | undefined => (c === undefined ? undefined : { ...c, ...NO_LINTER });
  const locked = (lock: string, run: string, install: string, installed: () => Set<string>): Commands | undefined => {
    const c = simple(first(lock), 'python', `${run} pytest`, install);
    return c === undefined ? undefined : { ...c, ...pythonChecks(installed(), run) };
  };
  const golangci = ['.golangci.yml', '.golangci.yaml', '.golangci.toml', '.golangci.json'].find(has);
  const goChecks = golangci === undefined ? checks('go vet ./...', undefined)
    : checks(undefined, undefined, [`${golangci} is there but nothing installs golangci-lint, so no lint check was set: install it in stack.installCommand and set stack.lintCommand to golangci-lint run --max-same-issues 0 --max-issues-per-linter 0 (without these two it lists only some of the problems, and they cannot be compared), or set it to go vet ./...`]);
  const go = simple(first('go.mod'), 'go', 'go test ./...', 'go mod download', 'go build ./...');
  const rust = simple(first('Cargo.toml'), 'rust', 'cargo test', 'cargo fetch', 'cargo build');
  /** A pinned toolchain comes without clippy unless it asks for it: every change would stop. */
  const rustChecks = (): Checks => {
    const file = first('rust-toolchain', 'rust-toolchain.toml');
    const toml = file === undefined ? '' : text(file) ?? '';
    const comes = file === undefined
      || toml.trim() === 'stable'
      || /^\s*channel\s*=\s*["']stable["']/m.test(toml)
      || /^\s*profile\s*=\s*["'](?:default|complete)["']/m.test(toml)
      || tomlArrays(toml).some(([key, items]) => key === 'toolchain.components' && items.includes('clippy'));
    // The plain form of the file is only a channel name: it has no place for components.
    const plain = file === 'rust-toolchain' && !/^\s*\[toolchain\]/m.test(toml);
    return comes ? checks('cargo clippy -- -D warnings', undefined)
      : checks(undefined, undefined, [`${file} pins a toolchain that may come without clippy, so no lint check was set: add components = ["clippy"] to it${plain ? ' (write it in the TOML form for that, with [toolchain] and the channel below it)' : ''}, then set stack.lintCommand to cargo clippy -- -D warnings`]);
  };
  const found = [
    node(),
    // The runner has pipx, not uv or poetry.
    locked('poetry.lock', 'pipx run poetry run', 'pipx run poetry install', poetryPackages)
      ?? locked('uv.lock', 'pipx run uv run', 'pipx run uv sync', uvPackages)
      ?? requirements()
      ?? editable(),
    go === undefined ? undefined : { ...go, ...goChecks },
    rust === undefined ? undefined : { ...rust, ...rustChecks() },
    other(simple(first('mvnw'), 'java', 'sh mvnw -B test') ?? simple(first('pom.xml'), 'java', 'mvn -B test')),
    other(simple(first('gradlew'), 'java', 'sh gradlew test') ?? simple(first('build.gradle', 'build.gradle.kts'), 'java', 'gradle test')),
    other(dotnet()),
    other(has('Gemfile') ? { language: 'ruby', testCommand: TEST_COMMAND_UNSET, from: 'Gemfile', warning: RUBY_WARNING } : undefined),
    other(simple(first('composer.json'), 'php', 'composer test', 'composer install --no-interaction')),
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
