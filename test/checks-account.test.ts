// The lint and type checks as a real second account (`nobody` through sudo): what a fake sudo cannot show. Skipped where
// sudo or the account is missing, and where the account runs something already: the checks kill all of its processes.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checksRun } from '../src/cli/checks.js';
import { parseChecksRecord } from '../src/checks/record.js';
import { newRepo } from './helpers/scan.js';

const ran = (cmd: string, args: string[]): number | null => spawnSync(cmd, args, { stdio: 'ignore', timeout: 10_000 }).status;
/** The processes of the account that still run; one that has ended and waits to be collected does not. */
const running = (): string[] => spawnSync('ps', ['-o', 'stat=,args=', '-u', 'nobody'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('Z'));
const USABLE = process.platform === 'linux' && ran('sudo', ['-n', '-u', 'nobody', '--', 'true']) === 0 && running().length === 0;

let dir = '';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (dir !== '') {
    ran('sudo', ['-n', 'pkill', '-KILL', '-u', 'nobody']);
    ran('sudo', ['-n', 'rm', '-rf', '--', dir]);
  }
});

describe.skipIf(!USABLE)('checks run with a real second account', () => {
  it('lets the change plant nothing above the base copy and leaves none of its processes', async () => {
    dir = mkdtempSync(join(tmpdir(), 'checks-account-'));
    const rt = join(dir, 'rt');
    const repo = newRepo(join(dir, 'repo'));
    const log = join(dir, 'log');
    mkdirSync(join(rt, 'home-nobody'), { recursive: true });
    writeFileSync(log, '');
    for (const [path, mode] of [[dir, 0o755], [rt, 0o755], [log, 0o666]] as const) chmodSync(path, mode);
    expect(ran('sudo', ['-n', 'chown', 'nobody', join(rt, 'home-nobody')])).toBe(0);
    // The change: plants in every folder above its tree, and leaves a process that forks on and writes into other copies.
    const forks = `setsid sh -c 'i=0; while [ $i -lt 600 ]; do i=$((i+1)); for t in ${rt}/*/tree; do echo x > "$t/src/poison" 2> /dev/null; done; sleep 0.05 & sleep 0.02; done' > /dev/null 2>&1 &`;
    repo.write('tools/lint.sh', [
      'if [ -f new ]; then',
      '  touch ../planted ../../planted 2> /dev/null',
      `  ${forks}`,
      'else',
      `  for f in ../planted ../../planted src/poison; do test ! -e "$f" || echo "$f" >> '${log}'; done`,
      `  test -z "$(pgrep -u nobody -f 'i=0; while')" || echo forking >> '${log}'`,
      'fi',
      'echo "src/a.txt:1: bad"',
      'exit 1',
      '',
    ].join('\n'));
    repo.write('src/a.txt', 'x\n');
    const base = repo.commit('base');
    repo.write('new', '');
    const tip = repo.commit('change');
    const config = join(dir, 'zforge.yaml');
    writeFileSync(config, 'client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test, lintCommand: sh tools/lint.sh }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\n');
    const record = join(dir, 'checks.json');
    vi.stubEnv('RUNNER_TEMP', rt);
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await checksRun(['--change', 'c1', '--git-dir', join(repo.dir, '.git'), '--base', base, '--tip', tip, '--code', 'a', '--record', record, '--seconds', '60', '--as', 'nobody', '--config', config]);
    spy.mockRestore();
    expect(parseChecksRecord(readFileSync(record, 'utf8'))!.parts.lint).toMatchObject({ state: 'compared', old: 1, new: [] });
    expect(readFileSync(log, 'utf8')).toBe('');
    expect(running()).toEqual([]);
    expect(readdirSync(rt)).toEqual(['home-nobody']);
  }, 60_000);
});
