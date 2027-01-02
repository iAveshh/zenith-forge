import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readReleaseFiles, releaseNotes, releaseProblems, type ReleaseFiles } from '../scripts/release-check.mjs';
import { ZFORGE_REPO } from '../src/member/release.js';

/** A fixed day, so the ages of the reviews never make this file fail later. */
const NOW = new Date('2026-12-22T12:00:00Z');

const files = (over: Partial<ReleaseFiles> = {}): ReleaseFiles => ({
  packageJson: '{"version":"1.2.0"}',
  versionTs: "export const ZFORGE_VERSION = '1.2.0';\n",
  changelog: '# Changes\n\n## 1.2.0 (2026-12-22)\n\n- a\n\n### Needs your attention\n\n- b\n\n## 1.1.0 (2026-12-01)\n\n- old\n',
  registry: '[{"name":"zod","version":"4.0.0","reviewedAt":"2026-12-09"}]',
  actionPins: '{"reviewedAt":"2026-12-09","pins":{}}',
  ...over,
});
const problems = (over: Partial<ReleaseFiles> = {}, tag = 'v1.2.0'): string[] => releaseProblems(tag, files(over), NOW);

describe('release-check', () => {
  it('passes on a complete release, and on the repository as it is', () => {
    expect(problems()).toEqual([]);
    const repo = readReleaseFiles(resolve('.'));
    const { version } = JSON.parse(repo.packageJson) as { version: string };
    // Not before the newest review in the registry.
    expect(releaseProblems(`v${version}`, repo, new Date('2027-01-01T12:00:00Z'))).toEqual([]);
  });

  it('refuses a tag that is not v and the version in package.json', () => {
    for (const tag of ['v1.2.1', '1.2.0', 'v1.2.0-rc.1', '']) expect(problems({}, tag), tag).toEqual([expect.stringContaining('v1.2.0')]);
  });

  it('refuses another version in src/version.ts', () => {
    expect(problems({ versionTs: "export const ZFORGE_VERSION = '1.1.0';\n" })).toEqual([expect.stringContaining('ZFORGE_VERSION')]);
  });

  it('refuses a change list without a dated section for the version, or without what needs attention', () => {
    for (const changelog of ['# Changes\n', '## 1.2.0\n\n### Needs your attention\n', '## 1.2.01 (2026-12-22)\n\n### Needs your attention\n']) {
      expect(problems({ changelog }), changelog).toEqual([expect.stringContaining('## 1.2.0 (')]);
    }
    // The part of an older version does not count.
    const changelog = '## 1.2.0 (2026-12-22)\n\n- a\n\n## 1.1.0 (2026-12-01)\n\n### Needs your attention\n';
    expect(problems({ changelog })).toEqual([expect.stringContaining('### Needs your attention')]);
  });

  it('refuses a review older than 90 days, or without a date', () => {
    const entry = (reviewedAt: string): string => JSON.stringify([{ name: 'zod', version: '4.0.0', reviewedAt }]);
    // 90 days before 2026-12-22 is 2026-09-23.
    expect(problems({ registry: entry('2026-09-23'), actionPins: '{"reviewedAt":"2026-09-23"}' })).toEqual([]);
    expect(problems({ registry: entry('2026-09-22') })).toEqual([expect.stringContaining('zod@4.0.0')]);
    expect(problems({ actionPins: '{"reviewedAt":"2026-09-22"}' })).toEqual([expect.stringContaining('core/action-pins.json')]);
    for (const actionPins of ['{}', '{"reviewedAt":"soon"}']) expect(problems({ actionPins }), actionPins).toHaveLength(1);
  });

  it('refuses a review dated in the future', () => {
    // NOW is 2026-12-22.
    expect(problems({ actionPins: '{"reviewedAt":"2026-12-22"}' })).toEqual([]);
    expect(problems({ actionPins: '{"reviewedAt":"2026-12-23"}' })).toEqual([expect.stringContaining('core/action-pins.json')]);
    expect(problems({ registry: '[{"name":"zod","version":"4.0.0","reviewedAt":"2027-01-01"}]' })).toEqual([expect.stringContaining('zod@4.0.0')]);
  });

  it('gives the change list section of the version', () => {
    expect(releaseNotes(files().changelog, '1.2.0')).toBe('- a\n\n### Needs your attention\n\n- b\n');
  });

  it('the command prints each problem and exits 1', () => {
    const r = spawnSync(process.execPath, [resolve('scripts/release-check.mjs'), 'v0.0.0'], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('v0.0.0');
    expect(spawnSync(process.execPath, [resolve('scripts/release-check.mjs')], { encoding: 'utf8' }).status).toBe(2);
  });

  it('needs no installed package', () => {
    const imports = [...readFileSync('scripts/release-check.mjs', 'utf8').matchAll(/(?:from|import\()\s*'([^']+)'/g)].map((m) => m[1]!);
    expect(imports.filter((i) => !i.startsWith('node:'))).toEqual([]);
  });
});

interface Step { if?: unknown; 'continue-on-error'?: unknown; id?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> }
interface Job { if?: unknown; 'continue-on-error'?: unknown; needs?: string | string[]; permissions: Record<string, string>; steps: Step[] }
const wf = parse(readFileSync('.github/workflows/release.yml', 'utf8')) as { on: unknown; permissions: unknown; defaults: unknown; jobs: { build: Job; sign: Job; publish: Job } };
const { build, sign, publish } = wf.jobs;
const jobs = [build, sign, publish];
const steps = jobs.flatMap((j) => j.steps);
const step = (job: Job, id: string): Step => {
  const s = job.steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};
const uses = (job: Job, action: string): Step => job.steps.find((s) => s.uses?.startsWith(`${action}@`))!;

describe('the release workflow', () => {
  it('runs only when a version tag is pushed', () => {
    expect(wf.on).toEqual({ push: { tags: ['v*'] } });
  });

  it('goes on after no failure, and skips only GitHub\'s own proof when the repository is not public', () => {
    for (const x of [...jobs, ...steps]) {
      if (x !== uses(publish, 'actions/attest')) expect(x).not.toHaveProperty('if');
      expect(x).not.toHaveProperty('continue-on-error');
    }
    // GitHub's own signing service needs Enterprise Cloud for a repository that is not public.
    expect(uses(publish, 'actions/attest').if).toBe("github.event.repository.visibility == 'public'");
  });

  it('pins every action to a commit', () => {
    for (const s of steps) if (s.uses) expect(s.uses).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
  });

  it('gives write access only to the job that runs no repository code', () => {
    expect(Object.keys(wf.jobs)).toEqual(['build', 'sign', 'publish']);
    expect(wf.permissions).toEqual({});
    expect(build.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(publish.permissions).toEqual({ contents: 'write', 'id-token': 'write', attestations: 'write' });
    expect(publish.needs).toEqual(['build', 'sign']);
    expect(publish.steps.filter((s) => s.uses).map((s) => s.uses!.split('@')[0])).toEqual(['actions/download-artifact', 'actions/download-artifact', 'actions/attest']);
    for (const s of publish.steps) expect(s.run ?? '').not.toMatch(/\b(npm|npx|node|pnpm|yarn|git)\b|scripts\//);
  });

  it('signs in a job of its own, which can write nothing to the repository', () => {
    expect(sign.needs).toBe('build');
    expect(sign.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(uses(sign, 'actions/checkout')).toEqual(expect.objectContaining({ uses: uses(build, 'actions/checkout').uses, with: { 'persist-credentials': false } }));
    expect(uses(sign, 'actions/setup-node')).toEqual(uses(build, 'actions/setup-node'));
    expect(uses(sign, 'actions/download-artifact')).toEqual(uses(publish, 'actions/download-artifact'));
    const ids = sign.steps.map((s) => s.id ?? s.uses!.split('@')[0]);
    expect(ids).toEqual(['actions/checkout', 'actions/setup-node', 'actions/download-artifact', 'checksum', 'install', 'sign', 'actions/upload-artifact']);
    expect(step(sign, 'checksum')).toEqual(step(publish, 'checksum'));
    expect(step(sign, 'install')).toEqual({ id: 'install', 'working-directory': '.github/release-sign', run: 'npm ci --ignore-scripts --no-audit --no-fund' });
    // Only the signed file goes on: the package the publish job takes is the one the build job made.
    expect(uses(sign, 'actions/upload-artifact').uses).toBe(uses(build, 'actions/upload-artifact').uses);
    expect(uses(sign, 'actions/upload-artifact').with).toEqual({ name: 'signed', path: '${{ runner.temp }}/signed/', 'if-no-files-found': 'error' });
    expect(publish.steps.filter((s) => s.uses?.startsWith('actions/download-artifact@')).map((s) => s.with)).toEqual([{ name: 'release', path: 'release' }, { name: 'signed', path: 'release' }]);
  });

  it('signs with one library at one exact version, locked', () => {
    const pkg = JSON.parse(readFileSync('.github/release-sign/package.json', 'utf8')) as Record<string, unknown>;
    expect(pkg['private']).toBe(true);
    expect(pkg['dependencies']).toEqual({ '@actions/attest': '3.2.0' });
    expect(pkg).not.toHaveProperty('devDependencies');
    expect(pkg).not.toHaveProperty('scripts');
    const lock = JSON.parse(readFileSync('.github/release-sign/package-lock.json', 'utf8')) as { packages: Record<string, { version?: string; resolved?: string; integrity?: string; dependencies?: unknown }> };
    expect(lock.packages['']!.dependencies).toEqual({ '@actions/attest': '3.2.0' });
    expect(lock.packages['node_modules/@actions/attest']!.version).toBe('3.2.0');
    for (const [name, p] of Object.entries(lock.packages)) {
      if (name === '') continue;
      expect(p.resolved, name).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      expect(p.integrity, name).toMatch(/^sha512-/);
    }
  });

  it('checks the release first, installs with no install scripts and no cache, and tests before it packs', () => {
    expect(uses(build, 'actions/checkout').with).toEqual({ 'fetch-depth': 0, 'persist-credentials': false });
    expect(uses(build, 'actions/setup-node').with).toEqual({ 'node-version': 22, 'package-manager-cache': false });
    const all = build.steps.map((s) => s.run ?? '').join('\n');
    const order = ['node scripts/release-check.mjs "$TAG"', 'git merge-base --is-ancestor', 'actions/workflows/ci.yml/runs', 'npm ci --ignore-scripts', 'npm run bundle', 'npm run check:third-party', 'npx vitest run test/package.test.ts test/bundle.test.ts test/release.test.ts', 'npm pack', 'sha256sum'];
    const at = order.map((o) => all.indexOf(o));
    expect(at.every((n) => n >= 0), String(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // Before these, only the check of the repository's name: it is the first step of all.
    expect(build.steps[0]!.id).toBe('repository');
    expect(build.steps.filter((s) => s.run)[1]!.run).toContain('release-check');
  });

  it('proves the signed file before anything is published, and never overwrites a release', () => {
    expect(uses(publish, 'actions/attest').with).toEqual({ 'subject-path': 'release/*.tgz', 'create-storage-record': false });
    const run = step(publish, 'publish').run!;
    expect(run).toContain('gh release create "$TAG" --repo "$GITHUB_REPOSITORY" --verify-tag');
    expect(run).not.toMatch(/--clobber|release (upload|edit|delete)/);
    const ids = publish.steps.map((s) => s.id ?? s.uses!.split('@')[0]);
    expect(ids).toEqual(['actions/download-artifact', 'actions/download-artifact', 'checksum', 'prove', 'actions/attest', 'publish']);
  });

  it('puts the tag into a script only through the environment', () => {
    for (const s of steps) expect(s.run ?? '').not.toContain('${{');
  });
});

/** Runs a step's script as `shell: bash` does on the runner. */
function runStep(s: Step, cwd: string, env: Record<string, string> = {}): { status: number | null; out: string } {
  const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', s.run!], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const temp = (): string => mkdtempSync(join(tmpdir(), 'zforge-release-'));
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

describe('the release scripts', () => {
  it('uses bash with pipefail', () => {
    expect(wf.defaults).toEqual({ run: { shell: 'bash' } });
  });

  it('stops in a repository other than the one zforge takes its releases from', () => {
    const check = (repository: string): { status: number | null; out: string } => runStep(step(build, 'repository'), temp(), { GITHUB_REPOSITORY: repository });
    expect(check(ZFORGE_REPO).status).toBe(0);
    const r = check('o/r');
    expect(r.status).toBe(1);
    expect(r.out).toContain(`rename the repository to ${ZFORGE_REPO} first`);
  });

  it('stops for a tag on a commit that is not on main', () => {
    const d = temp();
    git(d, 'init', '-q', '-b', 'main');
    git(d, 'commit', '-q', '--allow-empty', '-m', 'one');
    git(d, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(runStep(step(build, 'on-main'), d).status).toBe(0);
    git(d, 'commit', '-q', '--allow-empty', '-m', 'two');
    const r = runStep(step(build, 'on-main'), d);
    expect(r.status).toBe(1);
    expect(r.out).toContain('is not on main');
  });

  describe('stops unless the newest completed ci run on main succeeded', () => {
    const run = (over: Record<string, string> = {}): Record<string, string> => ({ head_branch: 'main', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', created_at: '2026-12-20T10:00:00Z', ...over });
    const later = { created_at: '2026-12-21T10:00:00Z' };
    function check(runs: Record<string, string>[] | null): { status: number | null; out: string; args: string; sha: string } {
      const d = temp();
      git(d, 'init', '-q', '-b', 'main');
      git(d, 'commit', '-q', '--allow-empty', '-m', 'one');
      const bin = join(d, 'bin');
      mkdirSync(bin);
      writeFileSync(join(d, 'runs.json'), JSON.stringify({ workflow_runs: runs ?? [] }));
      // A gh that records its arguments and answers with runs.json, or fails as for a refused request.
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$@" > '${d}/args'\n${runs === null ? 'exit 1' : `cat '${d}/runs.json'`}\n`);
      chmodSync(join(bin, 'gh'), 0o755);
      const r = runStep(step(build, 'ci-green'), d, { PATH: `${bin}:${process.env['PATH']}`, RUNNER_TEMP: d, GITHUB_REPOSITORY: 'o/r' });
      return { ...r, args: readFileSync(join(d, 'args'), 'utf8'), sha: git(d, 'rev-parse', 'HEAD') };
    }

    it('passes for a green run, asked for the tagged commit', () => {
      const r = check([run()]);
      expect(r.status, r.out).toBe(0);
      expect(r.args).toContain(`repos/o/r/actions/workflows/ci.yml/runs?head_sha=${r.sha}`);
    });

    it('looks at the newest completed run only', () => {
      expect(check([run(), run({ ...later, conclusion: 'failure' })]).status).toBe(1);
      expect(check([run({ conclusion: 'failure' }), run(later)]).status).toBe(0);
      expect(check([run(), run({ ...later, status: 'in_progress', conclusion: '' })]).status).toBe(0);
    });

    // The weekly run does nothing on a green commit, so its success alone shows nothing.
    it('needs the newest completed run that is not the weekly one to have succeeded too', () => {
      const weekly = (over: Record<string, string> = {}): Record<string, string> => run({ event: 'schedule', ...later, ...over });
      expect(check([run(), weekly()]).status).toBe(0);
      expect(check([run({ conclusion: 'failure' }), weekly()]).status).toBe(1);
      expect(check([run(), weekly({ conclusion: 'failure' })]).status).toBe(1);
      expect(check([weekly()]).status).toBe(1);
    });

    // A re-run keeps its created_at.
    it('counts a run from when it last started', () => {
      const rerun = (conclusion: string): Record<string, string> => run({ conclusion, run_started_at: '2026-12-22T10:00:00Z' });
      const between = { ...later, run_started_at: later.created_at };
      expect(check([rerun('failure'), run(between)]).status).toBe(1);
      expect(check([rerun('success'), run({ ...between, conclusion: 'failure' })]).status).toBe(0);
    });

    it.each([
      ['a failed run', [run({ conclusion: 'failure' })]],
      ['a cancelled run', [run({ conclusion: 'cancelled' })]],
      ['a pull_request run only', [run({ event: 'pull_request' })]],
      ['a run of another branch only', [run({ head_branch: 'topic' })]],
      ['no run', []],
      ['a refused request', null],
    ])('stops for %s', (_, runs) => {
      expect(check(runs).status).toBe(1);
    });
  });

  it('writes the file under its release name with its sha256, and the publish job stops when the file differs', () => {
    const d = temp();
    const bin = join(d, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\nprintf package > "$3/zenith-forge-1.2.0.tgz"\n`);
    chmodSync(join(bin, 'npm'), 0o755);
    const env = { PATH: `${bin}:${process.env['PATH']}`, RUNNER_TEMP: d, TAG: 'v1.2.0' };
    const packed = runStep(step(build, 'pack'), d, env);
    expect(packed.status, packed.out).toBe(0);
    const release = join(d, 'release');
    expect(readFileSync(join(release, 'zenith-forge-1.2.0.tgz.sha256'), 'utf8')).toBe(`${createHash('sha256').update('package').digest('hex')}  zenith-forge-1.2.0.tgz\n`);
    // The publish job downloads into ./release.
    expect(runStep(step(publish, 'checksum'), d, env).status).toBe(0);
    writeFileSync(join(release, 'zenith-forge-1.2.0.tgz'), 'changed');
    expect(runStep(step(publish, 'checksum'), d, env).status).toBe(1);
  });

  /** A gh that writes its arguments, one per line, to `args`, and exits with `code`. */
  function fakeGh(d: string, code = 0): Record<string, string> {
    const bin = join(d, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${d}/args'\nexit ${code}\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    return { PATH: `${bin}:${process.env['PATH']}`, TAG: 'v1.2.0', GITHUB_REPOSITORY: 'iAveshh/zenith-forge' };
  }
  const args = (d: string): string[] => readFileSync(join(d, 'args'), 'utf8').trimEnd().split('\n');

  it('proves the signed file as `zforge update` does, and stops the job when gh refuses it', () => {
    const d = temp();
    const prove = step(publish, 'prove');
    expect(runStep(prove, d, fakeGh(d)).status).toBe(0);
    expect(args(d)).toEqual([
      'attestation', 'verify', 'release/zenith-forge-1.2.0.tgz', '--bundle', 'release/zenith-forge-1.2.0.tgz.sigstore.json',
      '--repo', ZFORGE_REPO, '--signer-workflow', `${ZFORGE_REPO}/.github/workflows/release.yml`, '--source-ref', 'refs/tags/v1.2.0', '--deny-self-hosted-runners',
    ]);
    expect(prove.env).toEqual({ GH_TOKEN: '${{ github.token }}' });
    const e = temp();
    expect(runStep(prove, e, fakeGh(e, 1)).status).toBe(1);
  });

  it('publishes the package, its checksum and the signed file', () => {
    const d = temp();
    expect(runStep(step(publish, 'publish'), d, fakeGh(d)).status).toBe(0);
    expect(args(d).slice(-3)).toEqual(['release/zenith-forge-1.2.0.tgz', 'release/zenith-forge-1.2.0.tgz.sha256', 'release/zenith-forge-1.2.0.tgz.sigstore.json']);
  });

  /** Runs the sign step with a library that records what it is asked, so nothing is signed for real. */
  function signStep(fake: string): { status: number | null; out: string; dir: string } {
    const d = temp();
    const at = join(d, '.github/release-sign');
    const lib = join(at, 'node_modules/@actions/attest');
    for (const dir of [lib, join(d, 'release')]) mkdirSync(dir, { recursive: true });
    copyFileSync('.github/release-sign/sign.mjs', join(at, 'sign.mjs'));
    writeFileSync(join(lib, 'package.json'), '{"type":"module","exports":"./index.js"}');
    writeFileSync(join(lib, 'index.js'), `import { writeFileSync } from 'node:fs';\nexport async function attestProvenance(options) { writeFileSync('asked.json', JSON.stringify(options)); ${fake} }\n`);
    writeFileSync(join(d, 'release/zenith-forge-1.2.0.tgz'), 'package');
    return { ...runStep(step(sign, 'sign'), d, { RUNNER_TEMP: d, TAG: 'v1.2.0' }), dir: d };
  }

  it('signs the package with the public Sigstore service, stores nothing at GitHub, and writes the signed file', () => {
    const r = signStep("return { bundle: { mediaType: 'm' }, certificate: 'c' };");
    expect(r.status, r.out).toBe(0);
    expect(JSON.parse(readFileSync(join(r.dir, 'asked.json'), 'utf8'))).toEqual({
      subjects: [{ name: 'zenith-forge-1.2.0.tgz', digest: { sha256: createHash('sha256').update('package').digest('hex') } }],
      sigstore: 'public-good', skipWrite: true, token: '',
    });
    expect(JSON.parse(readFileSync(join(r.dir, 'signed/zenith-forge-1.2.0.tgz.sigstore.json'), 'utf8'))).toEqual({ mediaType: 'm' });
  });

  it('writes no signed file when signing fails', () => {
    const r = signStep("throw new Error('no Sigstore');");
    expect(r.status).toBe(1);
    expect(r.out).toContain('no Sigstore');
    expect(existsSync(join(r.dir, 'signed/zenith-forge-1.2.0.tgz.sigstore.json'))).toBe(false);
  });
});

describe('the weekly run of ci', () => {
  type CiJob = Job & { outputs?: Record<string, string> };
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as { permissions: unknown; jobs: Record<string, CiJob> };
  const changes = ci.jobs['changes']!;

  /** The step that looks for a green run, as the event given; `runs` is GitHub's answer, null a refused request. */
  function look(event: string, runs: Record<string, unknown>[] | string | null): { green: string; asked: string | null; sha: string } {
    const d = temp();
    const bin = join(d, 'bin');
    mkdirSync(bin);
    writeFileSync(join(d, 'runs.json'), typeof runs === 'string' ? runs : JSON.stringify({ workflow_runs: runs ?? [] }));
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$@" > '${d}/args'\n${runs === null ? 'exit 1' : `cat '${d}/runs.json'`}\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    const out = join(d, 'out');
    writeFileSync(out, '');
    const sha = 'a'.repeat(40);
    const r = runStep(step(changes, 'green'), d, { PATH: `${bin}:${process.env['PATH']}`, RUNNER_TEMP: d, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: sha, GITHUB_RUN_ID: '100', GITHUB_OUTPUT: out, EVENT: event });
    // The step never fails: then everything runs.
    expect(r.status, r.out).toBe(0);
    return { green: readFileSync(out, 'utf8'), asked: existsSync(join(d, 'args')) ? readFileSync(join(d, 'args'), 'utf8') : null, sha };
  }

  const run = (over: Record<string, string> = {}): Record<string, string> => ({ head_branch: 'main', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', created_at: '2026-12-20T10:00:00Z', ...over });
  const later = { created_at: '2026-12-21T10:00:00Z' };

  it('asks for the runs of the commit, with a right that only reads', () => {
    const r = look('schedule', [run()]);
    expect(r.green).toBe('green=true\n');
    expect(r.asked).toBe(`api repos/o/r/actions/workflows/ci.yml/runs?head_sha=${r.sha}&per_page=100\n`);
    expect(step(changes, 'green').env).toEqual({ GH_TOKEN: '${{ github.token }}', EVENT: '${{ github.event_name }}' });
    expect(changes.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(ci.permissions).toEqual({ contents: 'read' });
  });

  it.each([
    ['a newest completed run that succeeded', [run({ conclusion: 'failure' }), run(later)], 'true'],
    ['a run still going after a green one', [run(), run({ ...later, status: 'in_progress', conclusion: '' })], 'false'],
    ['a newest completed run that failed', [run(), run({ ...later, conclusion: 'failure' })], 'false'],
    ['a cancelled run', [run({ conclusion: 'cancelled' })], 'false'],
    ['a pull_request run only', [run({ event: 'pull_request' })], 'false'],
    ['a run of another branch only', [run({ head_branch: 'topic' })], 'false'],
    ['no run', [], 'false'],
    ['a refused request', null, 'false'],
    ['an answer that is no JSON', 'oops', 'false'],
  ] as const)('%s: the answer is whether it was green', (_, runs, green) => {
    expect(look('schedule', runs as Record<string, string>[] | string | null).green).toBe(`green=${green}\n`);
  });

  it.each(['pull_request', 'workflow_dispatch'])('%s is not changed: nothing is asked', (event) => {
    expect(look(event, [run()])).toEqual(expect.objectContaining({ green: 'green=false\n', asked: null }));
  });

  it('does not skip while another run of the commit that is not a pull request\'s is unfinished', () => {
    const going = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...run({ ...later, status: 'in_progress', conclusion: '' }), id: 7, ...over });
    for (const status of ['in_progress', 'queued', 'waiting', 'pending', 'requested']) expect(look('schedule', [run(), going({ status })]).green, status).toBe('green=false\n');
    expect(look('schedule', [run(), going({ head_branch: 'topic' })]).green).toBe('green=false\n');
    // The run that asks is itself unfinished, and a pull request's run does not count.
    expect(look('schedule', [run(), going({ id: 100, event: 'schedule' })]).green).toBe('green=true\n');
    expect(look('schedule', [run(), going({ event: 'pull_request' })]).green).toBe('green=true\n');
  });

  it('counts the same runs as the release, in the same order', () => {
    const counted = (s: Step): string => s.run!.slice(s.run!.indexOf('const done'), s.run!.indexOf('if (done'));
    expect(counted(step(changes, 'green'))).toBe(counted(step(build, 'ci-green')));
    const rerun = { ...run({ conclusion: 'failure', run_started_at: '2026-12-22T10:00:00Z' }) };
    expect(look('schedule', [rerun, run(later)]).green).toBe('green=false\n');
  });

  // The runners of a private repository have half the cores: a shard of 66 minutes today must still fit.
  it('gives every job about double the time it needs on the public runners', () => {
    expect(Object.fromEntries(Object.entries(ci.jobs).map(([name, j]) => [name, (j as unknown as Record<string, unknown>)['timeout-minutes']]))).toEqual({
      changes: 10, checks: 30, windows: 30, test: 90, pipeline: 180, bench: 40,
    });
  });

  it('on a green commit runs nothing but the changes job', () => {
    // No decision is made, so the pipeline and bench jobs do not start; the Windows job never starts on the schedule.
    expect(step(changes, 'decide').if).toBe("steps.green.outputs.green != 'true'");
    expect(changes.steps.findIndex((s) => s.id === 'green')).toBeLessThan(changes.steps.findIndex((s) => s.id === 'decide'));
    expect(changes.outputs!['green']).toBe('${{ steps.green.outputs.green }}');
    for (const name of ['checks', 'test']) {
      expect(ci.jobs[name]!.needs, name).toBe('changes');
      // Also when the changes job failed: a skipped required check would pass a pull request.
      expect(ci.jobs[name]!.if, name).toBe("!cancelled() && needs.changes.outputs.green != 'true'");
    }
    expect(Object.fromEntries(['windows', 'pipeline', 'bench'].map((n) => [n, ci.jobs[n]!.if]))).toEqual({
      windows: "needs.changes.outputs.windows == 'true'", pipeline: "needs.changes.outputs.pipeline == 'true'", bench: "needs.changes.outputs.bench == 'true'",
    });
    expect(Object.keys(ci.jobs).sort()).toEqual(['bench', 'changes', 'checks', 'pipeline', 'test', 'windows']);
  });
});
