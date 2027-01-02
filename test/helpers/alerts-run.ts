// The alerts workflow run as GitHub runs it: the rendered scripts in bash with the real bundle, each job with its own
// temp folder, against a stand-in monitoring tool (its `fetch`, loaded with --import) and the stand-in `gh` of
// acceptance/alerts/gh.cjs, which keeps issues.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, stringify } from 'yaml';
import { renderAlertsWorkflow } from '../../src/ci/alerts-workflow.js';
import { parseConfig } from '../../src/config/load.js';

type Obj = Record<string, any>;

// The monitoring tool: tool.json next to it says what it answers.
const TOOL = `import { appendFileSync, readFileSync } from 'node:fs';
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== 'https://sentry.io') throw new Error('another host');
  const t = JSON.parse(readFileSync(new URL('./tool.json', import.meta.url), 'utf8'));
  appendFileSync(new URL('./tool-calls', import.meta.url), url.pathname + url.search + '\\\\n');
  if (init.headers.authorization !== 'Bearer key-1') return new Response('', { status: 401 });
  const m = /\\/issues\\/(\\d+)\\/events\\/latest\\/$/.exec(url.pathname);
  if (m) return new Response(JSON.stringify(t.events[m[1]] ?? {}), { status: t.events[m[1]] ? 200 : 404 });
  return new Response(JSON.stringify(t.issues), { status: t.status });
};
`;

export interface AlertsRun {
  repo: string;
  /** The commit of tag v1.2.3, and of v1.2.4 after it. */
  commits: [string, string];
  tool: { status: number; issues: Obj[]; events: Record<string, Obj> };
  state(): Obj;
  change(edit: (s: Obj) => void): void;
  /** One run of the workflow; `write` is null when the job's condition leaves it out. */
  run(): { fetch: number; write: number | null };
  /** Everything a run left that a person or a later step can read: GitHub, logs, outputs and the runner's temp folders. */
  everything(): string;
}

/** With `command`: the project's script and the secrets it gets, in place of Sentry. The script finds `$HOME` of the run. */
export function alertsRun(root: string, bundle: string, command?: { script: string; secrets: Record<string, string> }): AlertsRun {
  const dir = mkdtempSync(join(root, 'alerts-'));
  const repo = join(dir, 'repo');
  const bin = join(dir, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=n', '-c', 'user.email=a@b', ...args], { encoding: 'utf8' }).trim();
  const put = (file: string, text: string): void => {
    mkdirSync(join(repo, file, '..'), { recursive: true });
    writeFileSync(join(repo, file), text);
  };
  const yaml = stringify({
    client: 'acme', agents: [{ harness: 'claude-code', auth: 'anthropic-key' }], codeHost: { kind: 'github', defaultBranch: 'main' },
    stack: { language: 'typescript', testCommand: 'npm test' }, deploy: { adapter: 'command', command: 'x', environment: 'staging' },
    alerts: command === undefined
      ? { source: 'sentry', url: 'https://sentry.io', organization: 'acme', project: 'shop' }
      : { source: 'command', command: 'sh scripts/alerts.sh', secrets: Object.keys(command.secrets) },
  });
  git('init', '-q', '-b', 'main');
  put('zforge.yaml', yaml);
  mkdirSync(join(repo, '.zforge'));
  copyFileSync(bundle, join(repo, '.zforge/zforge.mjs'));
  put('src/cart/total.ts', 'export function cartTotal(cart) {\n  return cart.items.length;\n}\n');
  if (command !== undefined) put('scripts/alerts.sh', command.script);
  git('add', '-A');
  git('commit', '-qm', 'one');
  git('tag', 'v1.2.3');
  const first = git('rev-parse', 'HEAD');
  put('src/cart/total.ts', 'export function cartTotal(cart) {\n  return cart.items?.length ?? 0;\n}\n');
  git('commit', '-qam', 'the repair');
  git('tag', 'v1.2.4');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const commits: [string, string] = [first, git('rev-parse', 'HEAD')];

  copyFileSync('acceptance/alerts/gh.cjs', join(bin, 'gh'));
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(bin, 'state.json'), JSON.stringify({ repository: { private: true }, issues: [], comments: [], pulls: [], calls: [], next: 100 }));
  writeFileSync(join(dir, 'tool.mjs'), TOOL);

  const tool: AlertsRun['tool'] = { status: 200, issues: [], events: {} };
  const logs: string[] = [];
  const temps: string[] = [];
  const doc = parse(renderAlertsWorkflow(parseConfig(yaml, 'zforge.yaml'), {})) as Obj;
  const state = (): Obj => JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8')) as Obj;

  /** One job on a fresh runner: its steps with a `run:`, until one fails. */
  function job(name: string, env: Record<string, string>): { status: number; outputs: Record<string, string> } {
    const temp = mkdtempSync(join(dir, 'temp-'));
    temps.push(temp);
    const output = join(temp, 'output');
    writeFileSync(output, '');
    // What a step writes to GITHUB_ENV reaches the steps after it, as GitHub does it.
    const envFile = join(temp, 'env');
    writeFileSync(envFile, '');
    // Each job has a runner of its own: nothing that an earlier job left in $HOME or on PATH is there.
    rmSync(join(dir, '.gitconfig'), { force: true });
    const path = join(temp, 'path');
    mkdirSync(path);
    let status = 0;
    const said: Record<string, Record<string, string>> = {};
    const read = (): Record<string, string> => Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter((l) => l !== '').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    for (const step of (doc['jobs'][name].steps as Obj[]).filter((s) => s['run'] !== undefined)) {
      // The one `if:` of a step in this workflow.
      const needs = /^steps\.(\w+)\.outputs\.(\w+) == 'true'$/.exec((step['if'] as string | undefined) ?? '');
      if (needs !== null && said[needs[1]!]?.[needs[2]!] !== 'true') continue;
      const script = join(dir, `${name}.sh`);
      writeFileSync(script, step['run'] as string);
      const [cmd, ...args] = (step['shell'] as string).replace('{0}', script).split(' ');
      const own = Object.fromEntries(Object.entries(step['env'] as Record<string, string>).map(([k, v]) => {
        const from = /^\$\{\{ steps\.(\w+)\.outputs\.(\w+) \}\}$/.exec(v);
        return [k, from === null ? env[k]! : said[from[1]!]![from[2]!]!];
      }));
      const r = spawnSync(cmd!, args, {
        cwd: repo, encoding: 'utf8',
        env: {
          // The first folder is one that code of the project can write to.
          PATH: `${path}:${bin}:${process.env['PATH']}`, HOME: dir, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, GITHUB_WORKSPACE: repo,
          GITHUB_ENV: envFile,
          GITHUB_REPOSITORY: 'o/r', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '77',
          NODE_OPTIONS: `--import ${pathToFileURL(join(dir, 'tool.mjs')).href}`,
          ...Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter((l) => l !== '').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])), ...own,
        },
      });
      logs.push(r.stdout, r.stderr);
      status = r.status ?? 99;
      if (step['id'] !== undefined) said[step['id'] as string] = read();
      if (status !== 0) break;
    }
    return { status, outputs: read() };
  }

  return {
    repo, commits, tool, state,
    change(edit) {
      const s = state();
      edit(s);
      writeFileSync(join(bin, 'state.json'), JSON.stringify(s));
    },
    run() {
      writeFileSync(join(dir, 'tool.json'), JSON.stringify(tool));
      const fetched = job('alerts-fetch', { DEFAULT_BRANCH: 'main', ALERTS_TOKEN: 'key-1', GH_TOKEN: 'tok', ...command?.secrets });
      if (fetched.status === 0 && fetched.outputs['write'] !== 'true') return { fetch: 0, write: null };
      const written = job('alerts-write', {
        DEFAULT_BRANCH: 'main', HANDOVER: fetched.outputs['handover'] ?? '', FETCH_RESULT: fetched.status === 0 ? 'success' : 'failure', GH_TOKEN: 'tok',
      });
      return { fetch: fetched.status, write: written.status };
    },
    everything() {
      const files = temps.flatMap((t) => readdirSync(t, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile() && f.name !== 'zforge-trusted.mjs')
        .map((f) => `${f.name}\n${readFileSync(join(f.parentPath, f.name), 'utf8')}`));
      return [JSON.stringify(state()), ...logs, ...files].join('\n');
    },
  };
}
