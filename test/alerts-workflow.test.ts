// The second workflow, zforge-alerts.yml: what it may do, and its scripts run in bash.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { ALERTS_WORKFLOW, renderAlertsWorkflow } from '../src/ci/alerts-workflow.js';
import { STEP_SHELL } from '../src/ci/script.js';
import { PINNED_ACTIONS, renderWorkflow, ZFORGE_JOB_NAMES, ZFORGE_WORKFLOW_FILES } from '../src/ci/workflow.js';
import { ciSecretWarnings, ciWorkflowPermissionWarnings } from '../src/cli/stage.js';
import { parseConfig } from '../src/config/load.js';
import type { ZforgeConfig } from '../src/config/schema.js';
import { claudeCodeAdapter } from '../src/harness/claude-code.js';

type Obj = Record<string, any>;

const ALERTS = { source: 'sentry', url: 'https://sentry.io', organization: 'acme', project: 'shop' };
const config = (over: Obj = {}): ZforgeConfig => parseConfig(stringify({
  client: 'acme', agents: [{ harness: 'claude-code', auth: 'anthropic-key' }], codeHost: { kind: 'github', defaultBranch: 'main' },
  stack: { language: 'typescript', testCommand: 'npm test' },
  reviewers: ['alice'], deploy: { adapter: 'command', command: 'x', environment: 'staging', secrets: [] }, thirdParty: [], alerts: { ...ALERTS, ...over },
}), 'zforge.yaml');

const render = (over: Obj = {}, pins?: Record<string, string>): Obj => parse(renderAlertsWorkflow(config(over), { pins })) as Obj;
const step = (doc: Obj, job: string, id: string): Obj => (doc['jobs'][job].steps as Obj[]).find((s) => s['id'] === id)!;

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'zforge-alerts-wf-'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** One step's script in bash, with the shell of the workflow and only this environment. */
function run(script: string, env: Record<string, string>, cwd = root): { status: number | null; stdout: string; stderr: string } {
  const file = join(mkdtempSync(join(root, 'step-')), 'step.sh');
  writeFileSync(file, script);
  const [cmd, ...args] = STEP_SHELL.replace('{0}', file).split(' ');
  return spawnSync(cmd!, args, { cwd, env: { PATH: process.env['PATH'], ...env }, encoding: 'utf8' });
}

/** A trusted tool that notes its arguments and input, writes `--out` and ends with `exit`. */
function tool(line: string | null, exit = 0): { temp: string; output: string; env: Record<string, string> } {
  const temp = mkdtempSync(join(root, 'temp-'));
  const output = join(temp, 'output');
  writeFileSync(output, '');
  writeFileSync(join(temp, 'zforge-trusted.mjs'), `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(join(temp, 'args.json'))}, JSON.stringify(args));
if (args.includes('-')) writeFileSync(${JSON.stringify(join(temp, 'stdin'))}, readFileSync(0));
const out = args.indexOf('--out');
if (out >= 0 && ${line !== null}) writeFileSync(args[out + 1], ${JSON.stringify(`${line ?? ''}\n`)});
process.exit(${exit});
`);
  return { temp, output, env: { RUNNER_TEMP: temp, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'o/r', GITHUB_WORKSPACE: root } };
}

describe('zforge-alerts.yml', () => {
  it('runs on a schedule away from the full hour and by hand, one run at a time', () => {
    const crons = ([15, 30, 60, 360, 1440] as const).map((everyMinutes) => {
      const doc = render({ everyMinutes });
      expect(Object.keys(doc['on'])).toEqual(['schedule', 'workflow_dispatch']);
      expect(doc['on'].workflow_dispatch).toEqual({});
      expect(doc['on'].schedule).toHaveLength(1);
      return doc['on'].schedule[0].cron as string;
    });
    expect(crons).toEqual(['2,17,32,47 * * * *', '17,47 * * * *', '17 * * * *', '17 */6 * * *', '17 5 * * *']);
    expect(render()['concurrency']).toEqual({ group: 'zforge-alerts', 'cancel-in-progress': false });
  });

  it('gives the key to one step, and each job only its rights', () => {
    const doc = render();
    expect(Object.keys(doc['jobs'])).toEqual(['alerts-fetch', 'alerts-write']);
    const { 'alerts-fetch': fetch, 'alerts-write': write } = doc['jobs'] as Obj;
    expect(doc['permissions']).toEqual({});
    expect(fetch.permissions).toEqual({ contents: 'read', issues: 'read', 'pull-requests': 'read' });
    expect(write.permissions).toEqual({ contents: 'read', issues: 'write', 'pull-requests': 'read' });
    expect(fetch.environment).toBe('zforge-alerts');
    expect(write.environment).toBeUndefined();
    expect([fetch['timeout-minutes'], write['timeout-minutes']]).toEqual([10, 5]);
    const holders = (Object.values(doc['jobs']) as Obj[]).flatMap((j) => j['steps'] as Obj[]).filter((s) => JSON.stringify(s).includes('ALERTS_TOKEN'));
    expect(holders.map((s) => s['id'])).toEqual(['fetch']);
    expect(step(doc, 'alerts-fetch', 'fetch').env).toMatchObject({ ALERTS_TOKEN: '${{ secrets.ALERTS_TOKEN }}', GH_TOKEN: '${{ github.token }}' });
    expect(write.needs).toBe('alerts-fetch');
    expect(write.if).toBe("always() && (needs.alerts-fetch.result != 'success' || needs.alerts-fetch.outputs.write == 'true')");
    expect(fetch.outputs).toEqual({ handover: '${{ steps.fetch.outputs.handover }}', write: '${{ steps.fetch.outputs.write }}' });
  });

  it('checks out the default branch with its history and takes the tool from it, in the trusted shell', () => {
    const doc = render();
    const branch = '${{ github.event.repository.default_branch || github.ref_name }}';
    for (const job of ['alerts-fetch', 'alerts-write']) {
      const steps = doc['jobs'][job].steps as Obj[];
      expect(steps[0]).toEqual({ uses: 'actions/checkout@v7', with: { ref: branch, 'fetch-depth': 0, 'persist-credentials': false } });
      expect(steps[1]).toMatchObject({ uses: 'actions/setup-node@v7', with: { 'node-version': 22, 'package-manager-cache': false } });
      for (const s of steps.slice(2)) expect(s['shell']).toBe(STEP_SHELL);
      expect(step(doc, job, 'config').env).toEqual({ DEFAULT_BRANCH: branch });
    }
    const sha = 'a'.repeat(40);
    const pinned = render({}, Object.fromEntries(Object.values(PINNED_ACTIONS).map((r) => [r, sha])));
    const uses = (Object.values(pinned['jobs']) as Obj[]).flatMap((j) => j['steps'] as Obj[]).flatMap((s) => (s['uses'] === undefined ? [] : [s['uses']]));
    expect(uses).toEqual([`actions/checkout@${sha}`, `actions/setup-node@${sha}`, `actions/checkout@${sha}`, `actions/setup-node@${sha}`]);
  });

  it('has only scripts that bash reads, with no expression in them', () => {
    const doc = render();
    for (const s of (Object.values(doc['jobs']) as Obj[]).flatMap((j) => j['steps'] as Obj[]).filter((s) => s['run'] !== undefined)) {
      expect(s['run']).not.toContain('${{');
      expect(spawnSync('bash', ['-n'], { input: s['run'], encoding: 'utf8' }).status).toBe(0);
    }
  });

  it('takes zforge.yaml and the tool from origin, not from the tree', () => {
    const repo = mkdtempSync(join(root, 'repo-'));
    const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=n', '-c', 'user.email=a@b', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    mkdirSync(join(repo, '.zforge'));
    writeFileSync(join(repo, 'zforge.yaml'), 'default\n');
    writeFileSync(join(repo, '.zforge/zforge.mjs'), 'default tool\n');
    git('add', '-A');
    git('commit', '-qm', 'one');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    writeFileSync(join(repo, 'zforge.yaml'), 'tree\n');
    const temp = mkdtempSync(join(root, 'temp-'));
    expect(run(step(render(), 'alerts-fetch', 'config').run, { RUNNER_TEMP: temp, DEFAULT_BRANCH: 'main' }, repo).status).toBe(0);
    expect(readFileSync(join(temp, 'zforge.yaml'), 'utf8')).toBe('default\n');
    expect(readFileSync(join(temp, 'zforge-trusted.mjs'), 'utf8')).toBe('default tool\n');
  });

  const HANDOVER = '{"v":1,"status":"ok","count":0,"full":false,"records":[],"write":true}';

  it('keeps the exit code of fetch and gives its outputs all the same', () => {
    const script = step(render(), 'alerts-fetch', 'fetch').run;
    for (const exit of [0, 1]) {
      const t = tool(HANDOVER, exit);
      expect(run(script, t.env).status).toBe(exit);
      expect(readFileSync(t.output, 'utf8')).toBe(`handover=${HANDOVER}\nwrite=true\n`);
      expect(JSON.parse(readFileSync(join(t.temp, 'args.json'), 'utf8'))).toEqual(
        ['alerts', 'fetch', '--repo', 'o/r', '--config', `${t.temp}/zforge.yaml`, '--root', root, '--out', `${t.temp}/zforge-alerts.json`]);
    }
  });

  it('says write=false when nothing is to write, and nothing when fetch left no handover', () => {
    const script = step(render(), 'alerts-fetch', 'fetch').run;
    const quiet = tool(HANDOVER.replace('"write":true', '"write":false'));
    expect(run(script, quiet.env).status).toBe(0);
    expect(readFileSync(quiet.output, 'utf8')).toMatch(/\nwrite=false\n$/);
    const none = tool(null, 2);
    expect(run(script, none.env).status).toBe(2);
    expect(readFileSync(none.output, 'utf8')).toBe('');
  });

  it('hands the records to write through env, never inside the script, with the result of fetch', () => {
    const s = step(render(), 'alerts-write', 'write');
    expect(s['env']).toEqual({ HANDOVER: '${{ needs.alerts-fetch.outputs.handover }}', FETCH_RESULT: '${{ needs.alerts-fetch.result }}', GH_TOKEN: '${{ github.token }}' });
    const t = tool(null, 1);
    const hostile = '{"a":"$(touch pwned) `touch pwned` \' \\" %s"}';
    expect(run(s['run'], { ...t.env, HANDOVER: hostile, FETCH_RESULT: 'failure' }).status).toBe(1);
    expect(readFileSync(join(t.temp, 'stdin'), 'utf8')).toBe(hostile);
    expect(JSON.parse(readFileSync(join(t.temp, 'args.json'), 'utf8'))).toEqual(
      ['alerts', 'write', '--repo', 'o/r', '--config', `${t.temp}/zforge.yaml`, '--root', root, '--in', '-', '--fetch-result', 'failure']);
    expect(() => readFileSync(join(root, 'pwned'))).toThrow();
  });
});

describe('zforge-alerts.yml with a command', () => {
  const doc = (over: Obj = {}): Obj => parse(renderAlertsWorkflow(parseConfig(stringify({
    client: 'acme', agents: [{ harness: 'claude-code', auth: 'anthropic-key' }], codeHost: { kind: 'github', defaultBranch: 'main' },
    stack: { language: 'typescript', testCommand: 'npm test' }, reviewers: ['alice'], deploy: { adapter: 'command', command: 'x', environment: 'staging' },
    alerts: { source: 'command', command: 'node scripts/alerts.mjs "${{ secrets.NOPE }}"', secrets: ['MY_TOOL_TOKEN'], ...over },
  }), 'zforge.yaml'), {})) as Obj;

  it('runs it in a step of its own, before the check, with the named secrets and no token', () => {
    const d = doc();
    const steps = d['jobs']['alerts-fetch'].steps as Obj[];
    expect(steps.slice(2).map((s) => s['id'])).toEqual(['config', 'gate', 'command', 'fetch']);
    expect(step(d, 'alerts-fetch', 'command').env).toEqual({ MY_TOOL_TOKEN: '${{ secrets.MY_TOOL_TOKEN }}' });
    expect(step(d, 'alerts-fetch', 'command').if).toBe("steps.gate.outputs.read == 'true'");
    expect(Object.keys(step(d, 'alerts-fetch', 'fetch').env)).toEqual(['GH_TOKEN', 'SUMS']);
    expect(JSON.stringify(d)).not.toContain('ALERTS_TOKEN');
    // The command is read at run time: no text of it is in the file.
    expect(JSON.stringify(d)).not.toContain('scripts/alerts.mjs');
    expect(d['jobs']['alerts-fetch'].environment).toBe('zforge-alerts');
    for (const s of steps.filter((s) => s['run'] !== undefined)) {
      expect(s['run']).not.toContain('${{');
      expect(s['shell']).toBe(STEP_SHELL);
      expect(spawnSync('bash', ['-n'], { input: s['run'], encoding: 'utf8' }).status).toBe(0);
    }
  });

  it('has no env on the command step without secrets', () => {
    expect(step(doc({ secrets: [] }), 'alerts-fetch', 'command').env).toEqual({});
  });
});

describe("zforge's own names", () => {
  it('counts the new file and both jobs as zforge, not as the CI of the project', () => {
    expect(ALERTS_WORKFLOW).toBe('.github/workflows/zforge-alerts.yml');
    expect(ZFORGE_WORKFLOW_FILES).toContain('zforge-alerts.yml');
    expect(ZFORGE_JOB_NAMES).toEqual(expect.arrayContaining(Object.keys(render()['jobs'])));
    // A client's own required check may be called fetch or write.
    for (const name of ['fetch', 'write']) expect(ZFORGE_JOB_NAMES).not.toContain(name);
    const cfg = { ...config(), ci: { ...config().ci, enabled: true } };
    const workflows = [{ name: 'zforge-alerts.yml', text: 'on: pull_request\npermissions: write-all\n# secrets.X\nsteps: ${{ secrets.X }}\n' }];
    expect(ciSecretWarnings(cfg, workflows)).toEqual([]);
    expect(ciWorkflowPermissionWarnings(cfg, workflows)).toEqual([]);
  });
});

describe('the main workflow and the alert issues', () => {
  /** A job's `if:` as GitHub reads it, for the few forms these conditions use: a missing field is no match. */
  const holds = (condition: string, github: Obj): boolean => new Function('github', 'startsWith', `return Boolean(${condition.replace(/\bgithub(\.[a-z_]+)+/g, (m) => m.replaceAll('.', '?.'))});`)(
    github, (a: string | undefined, b: string) => (a ?? '').startsWith(b)) as boolean;
  const gate = (): string => (parse(renderWorkflow(config(), claudeCodeAdapter)) as Obj)['jobs'].gate.if as string;
  const labeled = (name: string, type: 'Bot' | 'User'): Obj => ({ event_name: 'issues', event: { label: { name }, sender: { type } } });

  it('starts nothing for an issue by a bot or for an alert label', () => {
    expect(holds(gate(), labeled('zforge', 'User'))).toBe(true);
    for (const name of ['zforge', 'zforge-alert', 'zforge-alert-overview']) expect(holds(gate(), labeled(name, 'Bot')), name).toBe(false);
    for (const name of ['zforge-alert', 'zforge-alert-overview']) expect(holds(gate(), labeled(name, 'User')), name).toBe(false);
  });
});
