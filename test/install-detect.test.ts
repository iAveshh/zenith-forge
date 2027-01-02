import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { stackCommandPrefixes } from '../src/ci/prefixes.js';
import type { ZforgeConfig } from '../src/config/schema.js';
import { detectStack, TEST_COMMAND_UNSET, type DetectedStack } from '../src/install/detect.js';
import { MIN_NODE_TOOL, TOOL_VERSION_RE } from '../src/stack/tools.js';

const tmp = mkdtempSync(join(tmpdir(), 'zforge-detect-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A folder holding `files` (a name ending in `/` is a folder). */
function project(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmp, 'p-'));
  for (const [name, text] of Object.entries(files)) {
    const p = join(d, name);
    if (name.endsWith('/')) mkdirSync(p, { recursive: true });
    else {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
  }
  return d;
}

const PKG = '{"scripts":{"test":"x","build":"y"}}';
const PNPM = 'npx --yes pnpm@10';
const YARN = 'npx --yes corepack yarn';

const NO_LINTER = expect.stringContaining('set stack.lintCommand') as unknown as string;
const NO_TSC = expect.stringContaining('typescript is not among the dependencies') as unknown as string;

type Row = [string, Record<string, string>, Omit<DetectedStack, 'also'>];
const ROWS: Row[] = [
  ['pnpm with TypeScript and a build script', { 'package.json': PKG, 'pnpm-lock.yaml': '', 'tsconfig.json': '{}' },
    { language: 'typescript', installCommand: `${PNPM} install --frozen-lockfile`, testCommand: `${PNPM} test`, buildCommand: `${PNPM} run build`, from: 'package.json and pnpm-lock.yaml', checksNote: NO_TSC }],
  ['yarn 1', { 'package.json': PKG, 'yarn.lock': '' },
    { language: 'javascript', installCommand: 'yarn install --frozen-lockfile', testCommand: 'yarn test', buildCommand: 'yarn build', from: 'package.json and yarn.lock' }],
  ['yarn 1 named by packageManager', { 'package.json': '{"packageManager":"yarn@1.22.22","scripts":{"test":"x"}}', 'yarn.lock': '' },
    { language: 'javascript', installCommand: 'yarn install --frozen-lockfile', testCommand: 'yarn test', from: 'package.json and yarn.lock' }],
  ['yarn 4 goes through corepack', { 'package.json': '{"packageManager":"yarn@4.5.1+sha224.abc","scripts":{"test":"x","build":"y"}}', 'yarn.lock': '' },
    { language: 'javascript', installCommand: `${YARN} install --immutable`, testCommand: `${YARN} test`, buildCommand: `${YARN} run build`, from: 'package.json and yarn.lock' }],
  ['npm with a lock file', { 'package.json': '{"scripts":{"test":"x"}}', 'package-lock.json': '{}' },
    { language: 'javascript', installCommand: 'npm ci', testCommand: 'npm test', from: 'package.json and package-lock.json' }],
  ['npm without a lock file', { 'package.json': PKG, 'tsconfig.json': '{}' },
    { language: 'typescript', installCommand: 'npm install', testCommand: 'npm test', buildCommand: 'npm run build', from: 'package.json', checksNote: NO_TSC }],
  ['poetry', { 'poetry.lock': '', 'pyproject.toml': '' }, { language: 'python', installCommand: 'pipx run poetry install', testCommand: 'pipx run poetry run pytest', from: 'poetry.lock' }],
  ['uv', { 'uv.lock': '', 'pyproject.toml': '' }, { language: 'python', installCommand: 'pipx run uv sync', testCommand: 'pipx run uv run pytest', from: 'uv.lock' }],
  ['requirements.txt', { 'requirements.txt': '' }, { language: 'python', installCommand: 'python3 -m pip install -r requirements.txt', testCommand: 'python3 -m pytest', from: 'requirements.txt' }],
  ...['requirements-dev.txt', 'dev-requirements.txt', 'requirements-test.txt'].map((dev): Row => [`requirements.txt with ${dev}`, { 'requirements.txt': '', [dev]: '' },
    { language: 'python', installCommand: `python3 -m pip install -r requirements.txt -r ${dev}`, testCommand: 'python3 -m pytest', from: `requirements.txt and ${dev}` }]),
  ['pyproject.toml', { 'pyproject.toml': '[project]\ndependencies = ["pytest"]\n' }, { language: 'python', installCommand: 'python3 -m pip install -e .', testCommand: 'python3 -m pytest', from: 'pyproject.toml' }],
  ['setup.py', { 'setup.py': 'tests_require=["pytest"]' }, { language: 'python', installCommand: 'python3 -m pip install -e .', testCommand: 'python3 -m pytest', from: 'setup.py' }],
  ['go', { 'go.mod': '' }, { language: 'go', installCommand: 'go mod download', testCommand: 'go test ./...', buildCommand: 'go build ./...', lintCommand: 'go vet ./...', from: 'go.mod' }],
  ['rust', { 'Cargo.toml': '' }, { language: 'rust', installCommand: 'cargo fetch', testCommand: 'cargo test', buildCommand: 'cargo build', lintCommand: 'cargo clippy -- -D warnings', from: 'Cargo.toml' }],
  ['maven wrapper', { mvnw: '', 'pom.xml': '' }, { language: 'java', testCommand: 'sh mvnw -B test', from: 'mvnw', checksNote: NO_LINTER }],
  ['maven', { 'pom.xml': '' }, { language: 'java', testCommand: 'mvn -B test', from: 'pom.xml', checksNote: NO_LINTER }],
  ['gradle wrapper', { gradlew: '', 'build.gradle': '' }, { language: 'java', testCommand: 'sh gradlew test', from: 'gradlew', checksNote: NO_LINTER }],
  ['gradle', { 'build.gradle': '' }, { language: 'java', testCommand: 'gradle test', from: 'build.gradle', checksNote: NO_LINTER }],
  ['gradle kotlin', { 'build.gradle.kts': '' }, { language: 'java', testCommand: 'gradle test', from: 'build.gradle.kts', checksNote: NO_LINTER }],
  ['a solution', { 'App.sln': '' }, { language: 'csharp', installCommand: 'dotnet restore', testCommand: 'dotnet test', from: 'App.sln', checksNote: NO_LINTER }],
  ['an xml solution', { 'App.slnx': '' }, { language: 'csharp', installCommand: 'dotnet restore', testCommand: 'dotnet test', from: 'App.slnx', checksNote: NO_LINTER }],
  ['a C# project', { 'App.csproj': '' }, { language: 'csharp', installCommand: 'dotnet restore', testCommand: 'dotnet test', from: 'App.csproj', checksNote: NO_LINTER }],
  ['php', { 'composer.json': '{}' }, { language: 'php', installCommand: 'composer install --no-interaction', testCommand: 'composer test', from: 'composer.json', checksNote: NO_LINTER }],
];

const NO_SCRIPT = 'package.json has no test script that works: add one, or give the command that runs your tests';
const NPM_INIT = String.raw`{"scripts":{"test":"echo \"Error: no test specified\" && exit 1","build":"y"}}`;

describe('detectStack', () => {
  it.each(ROWS)('%s', (_name, files, expected) => {
    const found = detectStack(project(files));
    expect(found).toEqual({ ...expected, also: [] });
    // Every guessed command must be one the workflow accepts.
    expect(() => stackCommandPrefixes({ stack: found } as unknown as ZforgeConfig)).not.toThrow();
  });

  it('Ruby cannot run on the runner: no commands are guessed, and the warning says why', () => {
    for (const files of [{ Gemfile: '', 'spec/': '' }, { Gemfile: '' }] as Record<string, string>[]) {
      const found = detectStack(project(files))!;
      expect(found).toEqual({ language: 'ruby', testCommand: TEST_COMMAND_UNSET, from: 'Gemfile', also: [], warning: expect.any(String), checksNote: NO_LINTER });
      expect(found.warning).toContain('has no Bundler');
      expect(found.warning).toContain('stack.tools does not cover Ruby yet');
    }
  });

  it('warns to add pytest when pyproject.toml or setup.py does not mention it', () => {
    for (const name of ['pyproject.toml', 'setup.py']) {
      const found = detectStack(project({ [name]: '' }))!;
      expect(found.installCommand).toBe('python3 -m pip install -e .');
      expect(found.warning, name).toContain('add pytest (and dev extras) to stack.installCommand');
    }
  });

  describe('where pyproject.toml lists pytest', () => {
    const PLAIN = 'python3 -m pip install -e .';
    const extra = (name: string): string => `python3 -m pip install -e ".[${name}]"`;
    const found = (toml: string, files: Record<string, string> = {}): DetectedStack => {
      const f = detectStack(project({ 'pyproject.toml': toml, ...files }))!;
      expect(() => stackCommandPrefixes({ stack: f } as unknown as ZforgeConfig)).not.toThrow();
      return f;
    };
    const opt = (body: string): string => `[project.optional-dependencies]\n${body}`;

    it.each<[string, string, string]>([
      ['the project dependencies, no extra needed', '[project]\ndependencies = ["pytest>=8"]\n' + opt('dev = ["pytest"]\n'), PLAIN],
      ['the real shape: an extra', '[project]\nname = "u"\ndependencies = ["click>=8.1"]\n\n[project.optional-dependencies]\ndev = ["pytest>=8", "ruff>=0.8"]\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n', extra('dev')],
      ['the first extra that has it', opt('docs = ["sphinx"]\nqa = ["pytest"]\nci = ["pytest"]\n'), extra('qa')],
      ['test before tests, testing and dev', opt('dev = ["pytest"]\ntesting = ["pytest"]\ntests = ["pytest"]\ntest = ["pytest"]\n'), extra('test')],
      ['tests before testing and dev', opt('dev = ["pytest"]\ntesting = ["pytest"]\ntests = ["pytest"]\n'), extra('tests')],
      ['testing before dev', opt('qa = ["pytest"]\ndev = ["pytest"]\ntesting = ["pytest"]\n'), extra('testing')],
      ['a preferred name without pytest does not win', opt('test = ["coverage"]\nqa = ["pytest"]\n'), extra('qa')],
      ['an array over several lines, with comments and brackets in strings', opt('dev = [  # tools ]\n  "ruff[format]",\n  # "nothing" ]\n  "pytest[testing] >= 8 ; python_version > \'3\'",\n]\n'), extra('dev')],
      ['quotes: literal strings, a quoted header and key, CRLF', '[ project . "optional-dependencies" ] # c\r\n"my.test-1_x" = [\'PyTest\']\r\n', extra('my.test-1_x')],
      ['dotted keys under [project]', '[project]\noptional-dependencies.dev = ["pytest"]\n', extra('dev')],
      ['a plugin that requires pytest installs it', opt('dev = ["pytest_cov>=5"]\n'), extra('dev')],
      ['the same in the project dependencies', '[project]\ndependencies = ["pytest-asyncio"]\n', PLAIN],
    ])('%s', (_name, toml, command) => {
      const f = found(toml);
      expect(f.installCommand).toBe(command);
      expect(f.warning).toBeUndefined();
    });

    it.each<[string, string]>([
      ['only [tool.pytest]', '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n'],
      ['only a comment', '[project]\ndependencies = [] # pytest\n'],
      ['a package that only looks like it', '[project]\ndependencies = ["pytest-runner", "pytestify", "not-pytest"]\n'],
      ['a table inside a multi-line string', '[project]\ndescription = """\n[project.optional-dependencies]\ndev = ["pytest"]\n"""\n'],
      ['an extra whose name is not safe in a command', opt('"a b$(x)" = ["pytest"]\n')],
      ['another table of the same key', '[tool.x]\ndependencies = ["pytest"]\n'],
      ['an unclosed array', opt('dev = ["ruff",\n')],
    ])('warns: %s', (_name, toml) => {
      const f = found(toml);
      expect(f.installCommand).toBe(PLAIN);
      expect(f.warning).toContain('add pytest (and dev extras) to stack.installCommand');
    });

    it('a dependency group is not installed: the runner pip is too old for --group, and the warning says so', () => {
      const f = found('[dependency-groups]\nlint = ["ruff"]\ndev = [{include-group = "lint"}, "pytest>=8"]\n');
      expect(f.installCommand).toBe(PLAIN);
      expect(f.warning).toContain('dependency group dev');
      expect(f.warning).toContain('pip 25.1');
      expect(f.warning).toContain('add pytest (and dev extras) to stack.installCommand');
    });

    it('an included group name is not a requirement', () => {
      expect(found('[dependency-groups]\ndev = [{include-group = "pytest"}]\n').warning).not.toContain('pip 25.1');
    });

    it('setup.py that mentions pytest still counts', () => {
      const f = found('[build-system]\nrequires = ["setuptools"]\n', { 'setup.py': 'tests_require=["pytest"]' });
      expect(f).toMatchObject({ installCommand: PLAIN });
      expect(f.warning).toBeUndefined();
    });
  });

  it('two project types: the first of the table wins and the others are named', () => {
    const found = detectStack(project({ 'package.json': PKG, 'pyproject.toml': '', 'pom.xml': '' }))!;
    expect(found.language).toBe('javascript');
    expect(found.also).toEqual(['pyproject.toml', 'pom.xml']);
  });

  it('nothing known: null; only the root folder is read', () => {
    expect(detectStack(project({}))).toBeNull();
    expect(detectStack(project({ 'app/package.json': '{}', 'README.md': '', '.nvmrc': '22' }))).toBeNull();
  });

  it('a marker that cannot be parsed or is over 1 MB still counts, without details', () => {
    expect(detectStack(project({ 'package.json': '{ nope' }))).toMatchObject({ testCommand: 'npm test', from: 'package.json' });
    const big = detectStack(project({ 'package.json': `{"scripts":{"build":"y"},"x":"${'a'.repeat(1_048_576)}"}` }))!;
    expect(big.testCommand).toBe('npm test');
    expect(big.buildCommand).toBeUndefined();
  });

  it.each([
    ['no scripts', '{}'], ['no test script', '{"scripts":{"build":"y"}}'], ['an empty one', '{"scripts":{"test":"  ","build":"y"}}'],
    ['the one npm init writes', NPM_INIT], ['one that is no text', '{"scripts":{"test":5}}'],
  ])('package.json with %s: no test command is guessed, the other commands are', (_name, pkg) => {
    for (const [lock, run, install] of [['package-lock.json', 'npm', 'npm ci'], ['pnpm-lock.yaml', PNPM, `${PNPM} install --frozen-lockfile`], ['yarn.lock', 'yarn', 'yarn install --frozen-lockfile']] as const) {
      const found = detectStack(project({ 'package.json': pkg, [lock]: '' }))!;
      expect(found, run).toMatchObject({ testCommand: TEST_COMMAND_UNSET, installCommand: install, warning: NO_SCRIPT, from: `package.json and ${lock}` });
      expect(found.buildCommand !== undefined).toBe(pkg.includes('build'));
    }
  });

  it('a package.json whose scripts is no object is as before', () => {
    for (const pkg of ['{ nope', '{"scripts":"x"}', '{"scripts":["x"]}', '{"scripts":null}', 'null', '[]', '"x"', '5']) {
      const found = detectStack(project({ 'package.json': pkg }))!;
      expect(found, pkg).toMatchObject({ testCommand: 'npm test', installCommand: 'npm install' });
      expect(found.warning, pkg).toBeUndefined();
    }
  });

  it('a symlink or a folder of a marker name is not a marker', () => {
    const real = project({ 'package.json': '{}' });
    const d = project({ 'pom.xml/': '' });
    symlinkSync(join(real, 'package.json'), join(d, 'package.json'));
    expect(detectStack(d)).toBeNull();
  });

  it('reads tools from .python-version, .nvmrc and .node-version', () => {
    expect(detectStack(project({ 'requirements.txt': '', '.python-version': '3.12\n' }))!.tools).toEqual({ python: '3.12' });
    expect(detectStack(project({ 'package.json': '{}', '.nvmrc': 'v22.11.0\n' }))!.tools).toEqual({ node: '22.11.0' });
    expect(detectStack(project({ 'package.json': '{}', '.node-version': '24.x' }))!.tools).toEqual({ node: '24.x' });
  });

  it('leaves a version out when it is not a plain version, or Node is below 22', () => {
    for (const nvmrc of ['lts/*', 'node', '20.11.0', 'v18', '22\n24']) {
      expect(detectStack(project({ 'package.json': '{}', '.nvmrc': nvmrc }))!.tools, nvmrc).toBeUndefined();
    }
    expect(detectStack(project({ 'go.mod': '', '.python-version': 'pypy3.10' }))!.tools).toBeUndefined();
  });

  it('reads a broken 1 MB pyproject quickly (an unterminated string full of escaped quotes)', () => {
    const d = project({ 'pyproject.toml': '[project]\nname = ' + '"\\'.repeat(500_000) });
    const t0 = Date.now();
    expect(detectStack(d)!.installCommand).toBe('python3 -m pip install -e .');
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it('exports the placeholder and the version rule', () => {
    expect(TEST_COMMAND_UNSET).toBe('zforge-test-command-not-set');
    expect(MIN_NODE_TOOL).toBe(22);
    expect(TOOL_VERSION_RE.test('3.12')).toBe(true);
    expect(TOOL_VERSION_RE.test('3.12-dev')).toBe(false);
  });
});

describe('a package.json without a test script beside another project type', () => {
  it('the other type with a test command is chosen, and package.json is in also', () => {
    expect(detectStack(project({ 'package.json': '{"devDependencies":{}}', 'requirements.txt': '' }))).toEqual({
      language: 'python', installCommand: 'python3 -m pip install -r requirements.txt', testCommand: 'python3 -m pytest', from: 'requirements.txt', also: ['package.json'],
    });
  });

  it('the first type with a test command wins, the others keep their order', () => {
    const found = detectStack(project({ 'package.json': '{}', Gemfile: '', 'composer.json': '{}', 'go.mod': '' }))!;
    expect(found.from).toBe('go.mod');
    expect(found.also).toEqual(['package.json', 'Gemfile', 'composer.json']);
  });

  it('a type that has a warning of its own does not replace it; one without does', () => {
    const tooling = { 'package.json': NPM_INIT, 'pyproject.toml': '[tool.ruff]\n' };
    expect(detectStack(project(tooling))).toMatchObject({ testCommand: TEST_COMMAND_UNSET, warning: NO_SCRIPT, from: 'package.json', also: ['pyproject.toml'] });
    expect(detectStack(project({ 'package.json': NPM_INIT, 'requirements.txt': 'pytest\n' }))).toMatchObject({ testCommand: 'python3 -m pytest', also: ['package.json'] });
  });

  it('with no other test command package.json stays', () => {
    const found = detectStack(project({ 'package.json': '{}', Gemfile: '' }))!;
    expect(found).toMatchObject({ from: 'package.json', testCommand: TEST_COMMAND_UNSET, also: ['Gemfile'] });
  });

  it('a package.json with a test script still wins', () => {
    expect(detectStack(project({ 'package.json': PKG, 'go.mod': '' }))).toMatchObject({ from: 'package.json', also: ['go.mod'] });
  });
});

describe('detectStack: the lint and type check commands', () => {
  const checks = (files: Record<string, string>): Partial<DetectedStack> => {
    const found = detectStack(project(files))!;
    expect(() => stackCommandPrefixes({ stack: found } as unknown as ZforgeConfig)).not.toThrow();
    const { lintCommand, typeCommand, checksNote } = found;
    return { ...(lintCommand !== undefined && { lintCommand }), ...(typeCommand !== undefined && { typeCommand }), ...(checksNote !== undefined && { checksNote }) };
  };
  const pkg = (scripts: Record<string, string>, extra: Record<string, unknown> = {}): string => JSON.stringify({ scripts: { test: 'x', ...scripts }, ...extra });
  const BERRY = { packageManager: 'yarn@4.5.1' };
  const TS = { devDependencies: { typescript: '^5' } };
  const UV = 'pipx run uv run';
  const POETRY = 'pipx run poetry run';
  const dev = (...tools: string[]): string => `[project]\ndependencies = []\n\n[dependency-groups]\ndev = [${tools.map((t) => `"${t}"`).join(', ')}]\n`;

  it.each<[string, Record<string, string>, Record<string, string>]>([
    ['npm: the lint and typecheck scripts', { 'package.json': pkg({ lint: 'eslint .', typecheck: 'tsc --noEmit' }) }, { lintCommand: 'npm run lint', typeCommand: 'npm run typecheck' }],
    ['pnpm scripts', { 'package.json': pkg({ lint: 'eslint .', 'type-check': 'tsc --noEmit' }), 'pnpm-lock.yaml': '' }, { lintCommand: `${PNPM} run lint`, typeCommand: `${PNPM} run type-check` }],
    ['yarn 1 scripts', { 'package.json': pkg({ lint: 'eslint .', tsc: 'tsc --noEmit' }), 'yarn.lock': '' }, { lintCommand: 'yarn lint', typeCommand: 'yarn tsc' }],
    ['yarn 2 scripts', { 'package.json': pkg({ lint: 'eslint .', typecheck: 'tsc' }, BERRY), 'yarn.lock': '' }, { lintCommand: `${YARN} run lint`, typeCommand: `${YARN} run typecheck` }],
    ['npm: tsc without a script', { 'package.json': pkg({}, TS), 'tsconfig.json': '{}' }, { typeCommand: 'npx tsc --noEmit' }],
    ['pnpm: tsc through pnpm', { 'package.json': pkg({}, { dependencies: { typescript: '5' } }), 'pnpm-lock.yaml': '', 'tsconfig.json': '{}' }, { typeCommand: `${PNPM} exec tsc --noEmit` }],
    ['yarn 1: tsc through yarn', { 'package.json': pkg({}, TS), 'yarn.lock': '', 'tsconfig.json': '{}' }, { typeCommand: 'yarn tsc --noEmit' }],
    ['yarn 2: tsc through yarn', { 'package.json': pkg({}, { ...BERRY, ...TS }), 'yarn.lock': '', 'tsconfig.json': '{}' }, { typeCommand: `${YARN} exec tsc --noEmit` }],
    ['go', { 'go.mod': '' }, { lintCommand: 'go vet ./...' }],
    ['rust', { 'Cargo.toml': '' }, { lintCommand: 'cargo clippy -- -D warnings' }],
    ['uv: ruff and mypy', { 'uv.lock': '', 'pyproject.toml': dev('ruff>=0.8', 'mypy', 'pytest') + '[tool.ruff]\nline-length = 100\n[tool.mypy]\n' }, { lintCommand: `${UV} ruff check`, typeCommand: `${UV} mypy .` }],
    ['uv: flake8 and pyright in their own files', { 'uv.lock': '', 'pyproject.toml': dev('flake8', 'pyright'), '.flake8': '', 'pyrightconfig.json': '{}' }, { lintCommand: `${UV} flake8 --extend-exclude .venv`, typeCommand: `${UV} pyright` }],
    ['poetry: tools of a group', { 'poetry.lock': '', 'pyproject.toml': '[tool.poetry.group.dev.dependencies]\nruff = "^0.8"\nmypy = { version = "^1" }\n[tool.ruff]\n[tool.mypy]\n' }, { lintCommand: `${POETRY} ruff check`, typeCommand: `${POETRY} mypy .` }],
    ['pip: requirements', { 'requirements.txt': 'flask\n', 'requirements-dev.txt': 'ruff==0.8\nmypy[faster-cache]>=1\n', 'ruff.toml': '', 'mypy.ini': '' }, { lintCommand: 'python3 -m ruff check', typeCommand: 'python3 -m mypy .' }],
    ['pip: flake8 set in setup.cfg, pyright in pyproject', { 'requirements.txt': 'flake8\npyright\n', 'setup.cfg': '[flake8]\nmax-line-length = 100\n', 'pyproject.toml': '[tool.pyright]\n' }, { lintCommand: 'python3 -m flake8', typeCommand: 'pyright' }],
    ['pip: the extra that is installed', { 'pyproject.toml': '[project.optional-dependencies]\ndev = ["pytest", "ruff"]\n[tool.ruff.lint]\nselect = ["E"]\n' }, { lintCommand: 'python3 -m ruff check' }],
  ])('%s', (_name, files, expected) => {
    expect(checks(files)).toEqual(expected);
  });

  it.each<[string, Record<string, string>, string]>([
    ['golangci-lint', { 'go.mod': '', '.golangci.yml': '' }, 'golangci-lint'],
    ['ruff with uv', { 'uv.lock': '', 'pyproject.toml': '[tool.ruff]\n' }, 'ruff'],
    ['mypy with pip', { 'requirements.txt': 'flask\n', 'mypy.ini': '' }, 'mypy'],
    ['flake8 in an optional poetry group', { 'poetry.lock': '', '.flake8': '', 'pyproject.toml': '[tool.poetry.group.lint]\noptional = true\n[tool.poetry.group.lint.dependencies]\nflake8 = "*"\n' }, 'flake8'],
    ['pyright in an extra that is not installed', { 'pyproject.toml': '[project.optional-dependencies]\ntest = ["pytest"]\ntypes = ["pyright"]\n[tool.pyright]\n' }, 'pyright'],
    ['TypeScript without typescript among the dependencies', { 'package.json': pkg({}), 'tsconfig.json': '{}' }, 'typescript'],
  ])('%s is configured and not installed: no command, and the note names it', (_name, files, tool) => {
    const found = checks(files);
    expect(found).toEqual({ checksNote: expect.stringContaining(tool) });
  });

  it.each<[string, string]>([['eslint . --fix', '--fix'], ['prettier --write . && eslint .', '--write'], ['eslint --fix=true .', '--fix']])(
    'a lint script that changes files (%s) is not proposed, and the note says why', (script, flag) => {
      const found = checks({ 'package.json': pkg({ lint: script }) });
      expect(found).toEqual({ checksNote: expect.stringContaining(`changes files (${flag})`) });
    });

  it('--fix-dry-run changes no file', () => {
    expect(checks({ 'package.json': pkg({ lint: 'eslint . --fix-dry-run' }) })).toEqual({ lintCommand: 'npm run lint' });
  });

  it('no script and no tool gives nothing', () => {
    for (const files of [{ 'package.json': pkg({ lint: '' }) }, { 'package.json': '{ nope' }, { 'requirements.txt': 'ruff\n' }, { 'pyproject.toml': '[project]\ndependencies = ["pytest"]\n' }] as Record<string, string>[]) {
      expect(checks(files), JSON.stringify(files)).toEqual({});
    }
  });

  it('Java, .NET and others: no command, and the note says how to set one', () => {
    for (const files of [{ 'pom.xml': '' }, { 'build.gradle': '' }, { 'App.sln': '' }, { 'composer.json': '{}' }, { Gemfile: '' }] as Record<string, string>[]) {
      expect(checks(files), JSON.stringify(files)).toEqual({ checksNote: expect.stringContaining('set stack.lintCommand') });
    }
  });
});

describe('detectStack: checks that could not run, or would change files', () => {
  const found = (files: Record<string, string>): DetectedStack => detectStack(project(files))!;
  const pkg = (scripts: Record<string, string>): string => JSON.stringify({ scripts: { test: 'x', ...scripts }, devDependencies: { typescript: '5' } });
  const CLIPPY = 'cargo clippy -- -D warnings';

  it('Rust with a pinned toolchain: clippy only when the toolchain comes with it', () => {
    const rust = (name: string, text: string): DetectedStack => found({ 'Cargo.toml': '', [name]: text });
    for (const [name, text] of [
      ['rust-toolchain.toml', '[toolchain]\nchannel = "1.80.0"\ncomponents = ["rustfmt", "clippy"]\n'],
      ['rust-toolchain.toml', '[toolchain]\nchannel = "1.80.0"\nprofile = "default"\n'],
      ['rust-toolchain.toml', '[toolchain]\nchannel = "nightly"\nprofile = "complete"\n'],
      ['rust-toolchain.toml', '[toolchain]\nchannel = "stable" # always\n'],
      ['rust-toolchain', 'stable\n'],
    ] as const) expect(rust(name, text).lintCommand, text).toBe(CLIPPY);
    for (const [name, text] of [
      ['rust-toolchain.toml', '[toolchain]\nchannel = "1.80.0"\ncomponents = ["rustfmt"]\n'],
      ['rust-toolchain.toml', '[toolchain]\nchannel = "stable-2024-01-01"\nprofile = "minimal"\n'],
      ['rust-toolchain', '1.80.0\n'],
    ] as const) {
      const f = rust(name, text);
      expect(f.lintCommand, text).toBeUndefined();
      expect(f.checksNote).toContain('components = ["clippy"]');
    }
  });

  it('a plain rust-toolchain file: the note says components needs the TOML form', () => {
    const plain = found({ 'Cargo.toml': '', 'rust-toolchain': '1.80.0\n' }).checksNote;
    expect(plain).toContain('[toolchain]');
    expect(found({ 'Cargo.toml': '', 'rust-toolchain': '[toolchain]\nchannel = "1.80.0"\n' }).checksNote).not.toContain('TOML form');
    expect(found({ 'Cargo.toml': '', 'rust-toolchain.toml': '[toolchain]\nchannel = "1.80.0"\n' }).checksNote).not.toContain('TOML form');
  });

  it.each<[string, Record<string, string>]>([
    ['optional in poetry', { 'poetry.lock': '', 'pyproject.toml': '[tool.poetry.dependencies]\nruff = { version = "*", optional = true }\n[tool.ruff]\n' }],
    ['in an extra that is not installed', { 'pyproject.toml': '[project.optional-dependencies]\nlint = ["ruff"]\n[tool.ruff]\n' }],
    ['with a marker', { 'requirements.txt': 'ruff ; sys_platform == "win32"\n', 'ruff.toml': '' }],
  ])('a tool that is %s: the note says it is listed but not always installed', (_name, files) => {
    expect(found(files).checksNote).toContain('ruff is listed but not always installed');
    expect(found({ 'requirements.txt': 'flask\n', 'ruff.toml': '' }).checksNote).not.toContain('is listed');
  });

  it('poetry: an optional dependency is not installed', () => {
    for (const toml of [
      '[tool.poetry.dependencies]\nruff = { version = "*", optional = true }\n[tool.ruff]\n',
      '[tool.poetry.dependencies.ruff]\nversion = "*"\noptional = true\n[tool.ruff]\n',
    ]) {
      const f = found({ 'poetry.lock': '', 'pyproject.toml': toml });
      expect(f.lintCommand, toml).toBeUndefined();
      expect(f.checksNote).toContain('ruff');
    }
    const kept = found({ 'poetry.lock': '', 'pyproject.toml': '[tool.poetry.group.dev]\noptional = false\n[tool.poetry.group.dev.dependencies]\nruff = { version = "*", optional = false }\n[tool.ruff]\n' });
    expect(kept.lintCommand).toBe('pipx run poetry run ruff check');
  });

  it('uv: default-groups decides which groups are installed', () => {
    const uv = (groups: string | null): string | undefined => found({
      'uv.lock': '',
      'pyproject.toml': `[dependency-groups]\nlint = ["ruff"]\n[tool.ruff]\n${groups === null ? '' : `[tool.uv]\ndefault-groups = ${groups}\n`}`,
    }).lintCommand;
    expect([uv(null), uv('["dev"]'), uv('[]')]).toEqual([undefined, undefined, undefined]);
    expect([uv('["dev", "lint"]'), uv('"all"')]).toEqual(['pipx run uv run ruff check', 'pipx run uv run ruff check']);
    const dev = { 'uv.lock': '', 'pyproject.toml': '[dependency-groups]\ndev = ["ruff"]\n[tool.ruff]\n[tool.uv]\ndefault-groups = ["lint"]\n' };
    expect(found(dev).lintCommand).toBeUndefined();
  });

  it.each<[string, Record<string, string>]>([
    ['a script it runs with npm run', { lint: 'npm run lint:fix', 'lint:fix': 'eslint . --fix' }],
    ['a script it runs with pnpm', { lint: 'tsc && pnpm run lint:fix', 'lint:fix': 'eslint --fix .' }],
    ['a script it runs with yarn', { lint: 'yarn lint:fix', 'lint:fix': 'eslint --fix .' }],
    ['--apply', { lint: 'biome check --apply .' }],
    ['--apply-unsafe', { lint: 'biome check --apply-unsafe .' }],
    ['prettier -w', { lint: 'prettier -w src && eslint .' }],
    ['a quoted --fix', { lint: 'eslint . "--fix"' }],
    ['a script it runs with an option before the name', { lint: 'npm run -s lint:fix', 'lint:fix': 'eslint . --fix' }],
    ['a script it runs with an option before run', { lint: 'pnpm --silent run lint:fix', 'lint:fix': 'eslint . --fix' }],
  ])('a lint script that changes files through %s is not proposed', (_name, scripts) => {
    const f = found({ 'package.json': pkg(scripts) });
    expect(f.lintCommand).toBeUndefined();
    expect(f.checksNote).toContain('changes files');
  });

  it('-w of another tool changes nothing', () => {
    expect(found({ 'package.json': pkg({ lint: 'eslint . && wc -w README.md' }) }).lintCommand).toBe('npm run lint');
  });

  it.each(['tsc --noEmit --watch', 'tsc -w'])('a type script that watches (%s) never ends: not proposed', (script) => {
    const f = found({ 'package.json': pkg({ typecheck: script }), 'tsconfig.json': '{}' });
    expect(f.typeCommand).toBeUndefined();
    expect(f.checksNote).toContain('never ends');
  });

  it('a Python requirement with an environment marker does not count as installed', () => {
    for (const files of [
      { 'requirements.txt': 'ruff ; sys_platform == "win32"\n', 'ruff.toml': '' },
      { 'uv.lock': '', 'pyproject.toml': '[project]\ndependencies = ["ruff; python_version < \'3\'"]\n[tool.ruff]\n' },
      { 'poetry.lock': '', 'pyproject.toml': '[tool.poetry.dependencies]\nruff = { version = "*", markers = "sys_platform == \'win32\'" }\n[tool.ruff]\n' },
    ] as Record<string, string>[]) {
      const f = found(files);
      expect(f.lintCommand, JSON.stringify(files)).toBeUndefined();
      expect(f.checksNote).toContain('ruff');
    }
    expect(found({ 'requirements.txt': 'ruff  # lint; format\n', 'ruff.toml': '' }).lintCommand).toBe('python3 -m ruff check');
  });

  it('flake8 in a uv project leaves the .venv folder out', () => {
    const f = found({ 'uv.lock': '', 'pyproject.toml': '[dependency-groups]\ndev = ["flake8"]\n', '.flake8': '' });
    expect(f.lintCommand).toBe('pipx run uv run flake8 --extend-exclude .venv');
  });
});

describe('detectStack: checks that would find nothing, or could not be compared', () => {
  const found = (files: Record<string, string>): DetectedStack => detectStack(project(files))!;
  const pkg = (scripts: Record<string, string>, typescript = '~5.7.2'): string => JSON.stringify({ scripts: { test: 'x', ...scripts }, devDependencies: { typescript } });
  /** As Vite writes it: no file of its own, only other projects, with comments and trailing commas. */
  const SOLUTION = '{\n  // see tsconfig.app.json\n  "files": [],\n  "references": [\n    { "path": "./tsconfig.app.json" }, /* the app */\n    { "path": "./tsconfig.node.json" },\n  ],\n}\n';
  const PNPM_LOCK = { 'pnpm-lock.yaml': '' };

  it('a tsconfig.json that only names other projects: tsc -b with typescript 5.6 or later, else a note', () => {
    for (const range of ['^5.6', '~5.7.2', '5.9.2', '^6', '^7', 'latest']) {
      const f = found({ 'package.json': pkg({}, range), 'tsconfig.json': SOLUTION });
      expect([f.typeCommand, f.checksNote], range).toEqual(['npx tsc -b --noEmit', undefined]);
    }
    for (const range of ['^5.5.4', '~5.2', '^5', '^4.9', '*', '>=4 <6']) {
      const f = found({ 'package.json': pkg({}, range), 'tsconfig.json': SOLUTION });
      expect(f.typeCommand, range).toBeUndefined();
      expect(f.checksNote).toContain('5.6 or later');
    }
    expect(found({ 'package.json': pkg({}), 'tsconfig.json': SOLUTION, ...PNPM_LOCK }).typeCommand).toBe(`${PNPM} exec tsc -b --noEmit`);
    // With files of its own it is checked as before, whatever a string in it holds.
    for (const own of ['{ "include": ["src/**/*"], "references": [{ "path": "x" }] }', '{ "files": ["a.ts"], "references": [{ "path": "x" }] }', '{ "files": [], "include": ["src"], "references": [{ "path": "x" }] }']) {
      expect(found({ 'package.json': pkg({}), 'tsconfig.json': own }).typeCommand, own).toBe('npx tsc --noEmit');
    }
  });

  it.each(['tsc --noEmit', 'tsc'])('a typecheck script that is plain %s on such a tsconfig.json is not proposed, and the note says why', (script) => {
    const newer = found({ 'package.json': pkg({ typecheck: script }), 'tsconfig.json': SOLUTION });
    expect(newer.typeCommand).toBe('npx tsc -b --noEmit');
    expect(newer.checksNote).toContain('the typecheck script of package.json checks nothing');
    const older = found({ 'package.json': pkg({ typecheck: script }, '^5.4'), 'tsconfig.json': SOLUTION });
    expect(older.typeCommand).toBeUndefined();
    expect(older.checksNote).toContain('the typecheck script of package.json checks nothing');
    expect(found({ 'package.json': pkg({ typecheck: 'tsc -b --noEmit' }), 'tsconfig.json': SOLUTION }).typeCommand).toBe('npm run typecheck');
    expect(found({ 'package.json': pkg({ typecheck: script }), 'tsconfig.json': '{}' }).typeCommand).toBe('npm run typecheck');
  });

  it('a chained script is proposed, with a note; one that holds tsc names both settings', () => {
    const f = found({ 'package.json': pkg({ lint: 'eslint . && tsc --noEmit' }) });
    expect(f.lintCommand).toBe('npm run lint');
    expect(f.checksNote).toContain('&&');
    expect(f.checksNote).toContain('stack.lintCommand');
    expect(f.checksNote).toContain('stack.typeCommand');
    const two = found({ 'package.json': pkg({ lint: 'eslint . && stylelint .' }) });
    expect(two.lintCommand).toBe('npm run lint');
    expect(two.checksNote).toContain('&&');
    expect(two.checksNote).not.toContain('stack.typeCommand');
  });

  it('pnpm in every package stops at the first that fails without --no-bail: proposed, with a note', () => {
    for (const script of ['pnpm -r lint', 'pnpm recursive run lint', 'pnpm --recursive run lint', 'pnpm run -r lint']) {
      const f = found({ 'package.json': pkg({ lint: script }), ...PNPM_LOCK });
      expect(f.lintCommand, script).toBe(`${PNPM} run lint`);
      expect(f.checksNote, script).toContain('--no-bail');
    }
    for (const script of ['pnpm -r --no-bail lint', 'pnpm exec eslint -r rules .']) {
      expect(found({ 'package.json': pkg({ lint: script }), ...PNPM_LOCK }).checksNote, script).toBeUndefined();
    }
  });

  it('the golangci-lint note asks for every problem to be listed', () => {
    expect(found({ 'go.mod': '', '.golangci.yml': '' }).checksNote).toContain('golangci-lint run --max-same-issues 0 --max-issues-per-linter 0');
  });

  it('two notes are two sentences', () => {
    const f = found({ 'package.json': pkg({ lint: 'eslint . --fix', typecheck: 'tsc -w' }) });
    expect(f.checksNote).toMatch(/only reports\. Also, the typecheck script/);
  });
});

describe('.NET solutions and project files', () => {
  const named = (target: string): object => ({ language: 'csharp', testCommand: `dotnet test ${target}`, installCommand: `dotnet restore ${target}` });
  const accepted = (found: DetectedStack): void => { expect(() => stackCommandPrefixes({ stack: found } as unknown as ZforgeConfig)).not.toThrow(); };

  // global.json may hold comments.
  const MTP = '// c\n{"sdk":{}, /* x */ "test":{"runner": "Microsoft.Testing.Platform"}}\n';

  it('with the Microsoft.Testing.Platform runner the solution or project is named with its switch', () => {
    const rows: [Record<string, string>, string, string][] = [
      [{ 'App.slnx': '' }, 'dotnet test --solution App.slnx', 'dotnet restore'],
      [{ 'App.csproj': '' }, 'dotnet test --project App.csproj', 'dotnet restore'],
      [{ 'src/App.slnx': '' }, 'dotnet test --solution src/App.slnx', 'dotnet restore src/App.slnx'],
      [{ 'Shop.sln': '', 'Shop.csproj': '' }, 'dotnet test --solution Shop.sln', 'dotnet restore Shop.sln'],
      // A name that cannot go into a command: a bare dotnet test finds the one there is.
      [{ 'My App.sln': '' }, 'dotnet test', 'dotnet restore'],
    ];
    for (const [files, testCommand, installCommand] of rows) {
      const found = detectStack(project({ ...files, 'global.json': MTP }))!;
      expect(found, testCommand).toMatchObject({ testCommand, installCommand });
      accepted(found);
    }
  });

  it('without that runner the commands are as they were, also with a broken or linked global.json', () => {
    for (const json of ['{"sdk":{"version":"10.0.100"}}', '{"test":{"runner":"VSTest"}}', '{ broken', '']) {
      expect(detectStack(project({ 'src/App.slnx': '', 'global.json': json })), json).toMatchObject({ testCommand: 'dotnet test src/App.slnx' });
      expect(detectStack(project({ 'App.slnx': '', 'global.json': json })), json).toMatchObject({ testCommand: 'dotnet test' });
    }
    const linked = project({ 'App.slnx': '', 'real.json': MTP });
    symlinkSync(join(linked, 'real.json'), join(linked, 'global.json'));
    expect(detectStack(linked)).toMatchObject({ testCommand: 'dotnet test' });
  });

  it('the one solution in src/ is named when the root has none', () => {
    const found = detectStack(project({ 'README.md': '', 'src/Shop.sln': '', 'src/Web/Web.csproj': '' }))!;
    expect(found).toEqual({ ...named('src/Shop.sln'), from: 'src/Shop.sln', also: [], checksNote: expect.stringContaining('set stack.lintCommand') });
    accepted(found);
    expect(detectStack(project({ 'src/Shop.slnx': '' }))).toMatchObject(named('src/Shop.slnx'));
  });

  it('nothing is taken from src/ with two solutions, a linked folder, or a solution that is no file', () => {
    expect(detectStack(project({ 'src/A.sln': '', 'src/B.sln': '' }))).toBeNull();
    expect(detectStack(project({ 'src/A.sln/': '' }))).toBeNull();
    const d = project({ 'real/Shop.sln': '' });
    symlinkSync(join(d, 'real'), join(d, 'src'));
    expect(detectStack(d)).toBeNull();
    const l = project({ 'real.txt': '', 'src/': '' });
    symlinkSync(join(l, 'real.txt'), join(l, 'src', 'Shop.sln'));
    expect(detectStack(l)).toBeNull();
  });

  it('a solution or project at the root comes before src/', () => {
    expect(detectStack(project({ 'App.csproj': '', 'src/Shop.sln': '' }))).toMatchObject({ testCommand: 'dotnet test', from: 'App.csproj' });
  });

  it('one solution beside project files is named', () => {
    for (const other of ['App.csproj', 'Lib.fsproj', 'Old.vbproj']) {
      const found = detectStack(project({ 'Shop.sln': '', [other]: '' }))!;
      expect(found, other).toEqual({ ...named('Shop.sln'), from: 'Shop.sln', also: [], checksNote: expect.stringContaining('set stack.lintCommand') });
    }
  });

  it('several solutions: the first by name, and a warning names the others', () => {
    const found = detectStack(project({ 'Web.sln': '', 'All.sln': '', 'Mobile.slnx': '', 'App.csproj': '' }))!;
    expect(found).toMatchObject({ ...named('All.sln'), from: 'All.sln' });
    expect(found.warning).toBe('several solutions at the root, and the commands name only All.sln, not Mobile.slnx, Web.sln: check that it holds your tests');
    accepted(found);
  });

  it('several solutions still replace a package.json that has no test script', () => {
    expect(detectStack(project({ 'package.json': '{}', 'A.sln': '', 'B.sln': '' }))).toMatchObject({ ...named('A.sln'), also: ['package.json'] });
  });

  it('counts every project file that MSBuild counts beside a solution', () => {
    expect(detectStack(project({ 'Shop.sln': '', 'docker-compose.dcproj': '' }))).toMatchObject({ ...named('Shop.sln'), from: 'Shop.sln' });
    expect(detectStack(project({ 'App.csproj': '', 'docker-compose.dcproj': '' }))).toMatchObject({ testCommand: TEST_COMMAND_UNSET, from: 'App.csproj' });
  });

  it('several project files and no solution: no command, and a warning', () => {
    const found = detectStack(project({ 'App.csproj': '', 'App.Tests.csproj': '' }))!;
    expect(found).toMatchObject({ language: 'csharp', testCommand: TEST_COMMAND_UNSET });
    expect(found.installCommand).toBeUndefined();
    expect(found.warning).toContain('App.Tests.csproj, App.csproj');
    expect(found.warning).toContain('give the command that runs your tests');
  });

  it('a name that is not safe in a command gives no command but a warning', () => {
    for (const files of [{ 'src/My Shop.sln': '' }, { 'src/a;rm.sln': '' }, { 'My Shop.sln': '', 'App.csproj': '' }, { '-x.sln': '', 'App.csproj': '' }, { 'A (1).sln': '', 'B.sln': '' }] as Record<string, string>[]) {
      const found = detectStack(project(files))!;
      expect(found.testCommand, JSON.stringify(files)).toBe(TEST_COMMAND_UNSET);
      expect(found.installCommand).toBeUndefined();
      expect(found.warning).toContain('cannot go into a command as it is');
    }
    // A bare command does not name it.
    expect(detectStack(project({ 'My Shop.sln': '' }))).toMatchObject({ testCommand: 'dotnet test' });
  });
});

describe('two project types with a test command', () => {
  it('the choice stays, and unrun names the other command and how to run both', () => {
    const found = detectStack(project({ 'package.json': PKG, 'pom.xml': '' }))!;
    expect(found).toMatchObject({ testCommand: 'npm test', from: 'package.json', also: ['pom.xml'] });
    expect(found.warning).toBeUndefined();
    expect(found.unrun).toBe('only "npm test" runs, so the tests of "mvn -B test" (pom.xml) do not: to run them too, put the commands in one script of your project and set stack.testCommand to run it, for example "sh test.sh" (a command with && is refused)');
  });

  it('names every other command, and the installs that are needed too', () => {
    const found = detectStack(project({ 'package.json': PKG, 'go.mod': '', 'requirements.txt': '' }))!;
    expect(found.unrun).toContain('"python3 -m pytest" (requirements.txt) and "go test ./..." (go.mod)');
    expect(found.unrun).toContain('their installs ("python3 -m pip install -r requirements.txt", "go mod download") belong in stack.installCommand the same way');
  });

  it('is quiet for one type, for a package.json without tests, for a type without a command and for two Java build tools', () => {
    for (const files of [
      { 'package.json': PKG }, { 'package.json': '{}', 'pom.xml': '' }, { 'package.json': PKG, Gemfile: '' },
      { 'pom.xml': '', 'build.gradle': '' }, { 'package.json': '{}', Gemfile: '' },
    ] as Record<string, string>[]) expect(detectStack(project(files))!.unrun, JSON.stringify(files)).toBeUndefined();
  });
});
