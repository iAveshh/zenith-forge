// The lint and type checks as a real second account through real sudo: what a fake sudo cannot show. The account is made
// for this test and removed again, so that killing all of its processes touches nothing else. Skipped where sudo cannot
// make accounts or namespaces.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRELUDE_CORE } from '../src/ci/script.js';
import { checksRun } from '../src/cli/checks.js';
import { killAll } from '../src/checks/copy.js';
import { parseChecksRecord, type ChecksRecord } from '../src/checks/record.js';
import { newRepo, type Repo } from './helpers/scan.js';

const ran = (cmd: string, args: string[]): { status: number | null; stdout: string } => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000 });
const root = (...args: string[]): boolean => ran('sudo', ['-n', ...args]).status === 0;
const USABLE = process.platform === 'linux' && root('unshare', '--mount', '--pid', '--fork', '--mount-proc', 'true') && root('sh', '-c', 'command -v useradd userdel setpriv');
const ACCOUNT = `zfchk${process.pid}`;
/** What the change leaves where a later run of the account could find it. */
const LEFT = `zforge-left-${process.pid}`;

/** The processes of the account that still run; one that has ended and waits to be collected does not. */
const running = (): string[] => ran('ps', ['-o', 'stat=,args=', '-u', ACCOUNT]).stdout.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('Z'));
const killAccount = (): void => void root('-u', ACCOUNT, '--', 'sh', '-c', `test "$(id -un)" = ${ACCOUNT} && kill -KILL -1`);

describe.skipIf(!USABLE)('checks run with a real second account', () => {
  let dir: string;
  let rt: string;
  let home: string;
  let repo: Repo;
  let log: string;
  let server: Server;
  let port: number;

  beforeAll(async () => {
    // Not below /tmp: each command covers /tmp with a folder of its own.
    dir = ran('sudo', ['-n', 'mktemp', '-d', '/var/lib/zforge-test.XXXXXX']).stdout.trim();
    expect(root('chown', String(process.getuid!()), dir)).toBe(true);
    chmodSync(dir, 0o755);
    rt = join(dir, 'rt');
    home = join(rt, `home-${ACCOUNT}`);
    mkdirSync(rt);
    // As the network limit makes the accounts: the passwd home is home-<account> below RUNNER_TEMP. With an empty
    // skeleton: /etc/skel of a runner image of GitHub holds gigabytes.
    const skel = join(dir, 'skel');
    mkdirSync(skel);
    expect(root('useradd', '-m', '-k', skel, '-d', home, '-s', '/usr/sbin/nologin', ACCOUNT)).toBe(true);
    server = createServer((s) => s.end());
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => {
    server?.close();
    killAccount();
    root('userdel', ACCOUNT);
    root('rm', '-rf', '--', dir, `/tmp/${LEFT}`, `/var/tmp/${LEFT}`, `/dev/shm/${LEFT}`);
  });
  beforeEach(() => {
    rmSync(join(dir, 'stop'), { force: true });
    writeFileSync(join(dir, 'beat'), '');
    chmodSync(join(dir, 'beat'), 0o666);
    repo = newRepo(join(dir, `repo-${Math.random().toString(36).slice(2)}`));
    log = join(repo.dir, '..', 'log');
    writeFileSync(log, '');
    chmodSync(log, 0o666);
    vi.stubEnv('RUNNER_TEMP', rt);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    writeFileSync(join(dir, 'stop'), '');
    killAccount();
  });

  /**
   * A shell line that leaves a process behind which does `work`, forks and ends at once, over and over: a new process id
   * each time, so a kill that lists processes first misses it, and so does `ps`: it is seen by the file it keeps
   * growing. It ends after 20 seconds, or when the test says so.
   */
  const forking = (work: string): string => `setsid perl -e '$end = time + 20; while (time < $end && !-e q(${join(dir, 'stop')})) { if (open(B, q(>>), q(${join(dir, 'beat')}))) { print B 1; close B } ${work}; fork and exit }' < /dev/null > /dev/null 2>&1 &`;

  const beats = (): number => statSync(join(dir, 'beat')).size;
  /** True while the process of `forking` goes on. */
  const alive = async (): Promise<boolean> => {
    const before = beats();
    await new Promise((r) => setTimeout(r, 500));
    return beats() > before;
  };

  const run = async (command: string, deps: Parameters<typeof checksRun>[1] = {}, extra: string[] = []): Promise<ChecksRecord> => {
    const config = join(repo.dir, '..', 'zforge.yaml');
    const record = join(repo.dir, '..', 'checks.json');
    writeFileSync(config, `client: c\nharness: claude-code\nstack: { language: ts, testCommand: npm test, lintCommand: ${JSON.stringify(command)} }\ncodeHost: { kind: github, defaultBranch: main }\ndeploy: { adapter: command, command: echo, environment: staging }\n`);
    writeFileSync(record, '');
    const [tip, base] = [repo.head(), repo.git('rev-parse', 'HEAD~1')];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await checksRun(['--change', 'c1', '--git-dir', join(repo.dir, '.git'), '--base', base, '--tip', tip, '--code', 'a', '--record', record, '--seconds', '120', '--as', ACCOUNT, '--config', config, ...extra], deps);
    } finally {
      spy.mockRestore();
    }
    return parseChecksRecord(readFileSync(record, 'utf8'))!;
  };

  it('shows the default branch nothing the change left behind: no file, no process', async () => {
    const pw = '$(getent passwd "$(id -un)" | cut -d: -f6)';
    const shared = `/tmp/${LEFT} /var/tmp/${LEFT} /dev/shm/${LEFT}`;
    // The process also writes into every copy it finds.
    const loop = forking(`for (glob(q(${rt}/*/tree/src))) { if (open(F, q(>), qq($_/poison))) { close F } }`);
    repo.write('tools/lint.sh', [
      // Both sides: the proxy of the network limit is on loopback, and the account's home has what a new one has.
      `bash -c 'exec 3<> /dev/tcp/127.0.0.1/${port}' || echo no-loopback >> '${log}'`,
      `test -f "${pw}/.bashrc" || echo no-skeleton >> '${log}'`,
      'if [ -f new ]; then',
      '  touch ../planted ../../planted 2> /dev/null',
      `  echo 'throw new GradleException()' > "${pw}/init.gradle"`,
      `  for f in ${shared}; do echo x > "$f"; done`,
      `  ${loop}`,
      'else',
      '  sleep 0.3',
      `  for f in ../planted ../../planted src/poison "${pw}/init.gradle" ${shared}; do test ! -e "$f" || echo "$f" >> '${log}'; done`,
      'fi',
      'echo "src/a.txt:1: bad"',
      'exit 1',
      '',
    ].join('\n'));
    repo.write('src/a.txt', 'x\n');
    repo.commit('base');
    repo.write('new', '');
    repo.commit('change');
    const record = await run('sh tools/lint.sh');
    expect(readFileSync(log, 'utf8')).toBe('');
    expect(record.parts.lint).toMatchObject({ state: 'compared', exit: 1, old: 1, new: [] });
    expect(await alive()).toBe(false);
    expect(running()).toEqual([]);
    for (const f of [`/tmp/${LEFT}`, `/var/tmp/${LEFT}`, `/dev/shm/${LEFT}`]) expect(existsSync(f), f).toBe(false);
    expect(ran('sudo', ['-n', 'ls', '-A', home]).stdout).not.toContain('init.gradle');
    expect(readdirSync(rt)).toEqual([`home-${ACCOUNT}`]);
  }, 60_000);

  it('killAll of the checks ends a process that forks on and on', async () => {
    expect(root('-u', ACCOUNT, '--', 'sh', '-c', forking(''))).toBe(true);
    expect(await alive()).toBe(true);
    await killAll(ACCOUNT).catch(() => undefined);
    expect(await alive()).toBe(false);
  }, 60_000);

  it('net_kill of the network limit ends a process that forks on and on', async () => {
    const shell = /^net_kill\(\) \{\n[\s\S]*?\n\}$/m.exec(PRELUDE_CORE)![0];
    // The account's own shell starts the loop and leaves it.
    expect(root('-u', ACCOUNT, '--', 'sh', '-c', forking(''))).toBe(true);
    expect(await alive()).toBe(true);
    ran('bash', ['-c', `net_active() { return 0; }\n${shell}\nnet_kill ${ACCOUNT}`]);
    expect(await alive()).toBe(false);
  }, 60_000);

  /** What `net_begin checks` does to the work tree, and a mail spool: both lie on the disk the copies are made on. */
  it('cannot write the work tree or the folder above it, and what it puts in the mail and lock folders is gone with the copy', async () => {
    const outer = join(dir, `outer-${Math.random().toString(36).slice(2)}`);
    const work = join(outer, 'work');
    mkdirSync(work, { recursive: true });
    const mail = `/var/mail/${ACCOUNT}`;
    expect(root('touch', mail)).toBe(true);
    expect(root('chown', '-R', ACCOUNT, outer, mail)).toBe(true);
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const files = [join(work, 'big'), join(outer, 'big'), mail, `/run/lock/${LEFT}`];
    repo.write('tools/lint.sh', [
      `for f in ${files.slice(0, 2).join(' ')}; do head -c 8388608 /dev/zero 2> /dev/null > "$f" && echo "$f" >> '${log}'; done`,
      // These two may be written: in folders of the copy, which are gone before the default branch runs.
      `head -c 8388608 /dev/zero > ${mail}; echo x > /run/lock/${LEFT}`,
      'exit 0',
      '',
    ].join('\n'));
    repo.commit('base');
    repo.write('new', '');
    repo.commit('change');
    try {
      expect((await run('sh tools/lint.sh')).parts.lint).toMatchObject({ state: 'passed' });
      expect(readFileSync(log, 'utf8')).toBe('');
      expect(statSync(mail).size).toBe(0);
      for (const f of [files[0]!, files[1]!, files[3]!]) expect(existsSync(f), f).toBe(false);
    } finally {
      root('rm', '-rf', '--', mail, `/run/lock/${LEFT}`);
    }
  }, 60_000);

  it('System V shared memory the change left is not there for the default branch, or afterwards', async () => {
    const key = 0x5a000000 + process.pid;
    const hex = `0x${key.toString(16).padStart(8, '0')}`;
    repo.write('tools/lint.sh', [
      'if [ -f new ]; then',
      `  perl -e 'defined shmget(${key}, 4096, 01600) or die' || echo no-shm >> '${log}'`,
      'else',
      `  ! ipcs -m | grep -q ${hex} || echo shm-seen >> '${log}'`,
      'fi',
      'echo "src/a.txt:1: bad"',
      'exit 1',
      '',
    ].join('\n'));
    repo.commit('base');
    repo.write('new', '');
    repo.commit('change');
    try {
      await run('sh tools/lint.sh');
      expect(readFileSync(log, 'utf8')).toBe('');
      expect(ran('ipcs', ['-m']).stdout).not.toContain(hex);
    } finally {
      root('ipcrm', '-M', hex);
    }
  }, 60_000);

  // Only where the machine has them mounted; a runner of GitHub does.
  it.skipIf(!existsSync('/dev/mqueue'))('a message queue file the change left is not there for the default branch, or afterwards', async () => {
    repo.write('tools/lint.sh', [
      'if [ -f new ]; then',
      `  touch /dev/mqueue/${LEFT} || echo no-queue >> '${log}'`,
      'else',
      `  test ! -e /dev/mqueue/${LEFT} || echo queue-seen >> '${log}'`,
      'fi',
      'echo "src/a.txt:1: bad"',
      'exit 1',
      '',
    ].join('\n'));
    repo.commit('base');
    repo.write('new', '');
    repo.commit('change');
    try {
      await run('sh tools/lint.sh');
      expect(readFileSync(log, 'utf8')).toBe('');
      expect(existsSync(`/dev/mqueue/${LEFT}`)).toBe(false);
    } finally {
      root('rm', '-f', '--', `/dev/mqueue/${LEFT}`);
    }
  }, 60_000);

  it('a time limit ends the command and all it started', async () => {
    repo.write('a', '1\n');
    repo.commit('base');
    repo.write('a', '2\n');
    repo.commit('change');
    const started = Date.now();
    const record = await run('setsid sleep 60 > /dev/null 2>&1 & sleep 60', { checkMs: 2000 });
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(record.parts.lint).toMatchObject({ state: 'none', why: 'the command did not finish in time' });
    expect(running()).toEqual([]);
  }, 60_000);
});
