// Network limits: before any code of the pull request runs, the accounts lose "other" write on every file and folder that is
// not theirs (they belong to no group but their own, so "other" is all they have). The rendered function is run with real
// find, chmod, a fake sudo and a fake chown; the roots, the skipped places and the mount table point into a box. `-u
// <account>` answers as an account that owns nothing (other-write instead of -writable).
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { netSetupScript } from '../src/ci/script.js';

const root = mkdtempSync(join(tmpdir(), 'net-tools-'));
afterAll(() => {
  spawnSync('chmod', ['-R', 'u+rwx', root]);
  rmSync(root, { recursive: true, force: true });
});

const SUDO = `#!/bin/bash
echo "$*" >> "$SUDO_LOG"
shift
if [ "$1" = -u ]; then
  [ -z "\${FAKE_NO_ACCOUNT:-}" ] || exit 1
  export FXA="$2"
  shift 3
  args=()
  for a in "$@"; do if [ "$a" = -writable ]; then args+=(-perm -o=w); else args+=("$a"); fi; done
  PATH="$(dirname "$0")/acc:$PATH" exec "\${args[@]}"
fi
if [ "$1" = find ] && [ -n "\${FAKE_NO_CHMOD:-}" ]; then exit 0; fi
exec "$@"
`;

// The real find; FAKE_FIND_ON picks a call by its arguments, FAKE_FIND_AS the user (root or an account), and that call then
// also says FAKE_FIND_ERR on stderr and ends with FAKE_FIND_RC.
const FIND = `#!/bin/bash
/usr/bin/find "$@"; rc=$?
if [ -n "\${FAKE_FIND_ON:-}" ] && [ "\${FXA:-root}" = "$FAKE_FIND_AS" ] && [[ " $* " == *" $FAKE_FIND_ON"* ]]; then
  [ -z "\${FAKE_FIND_ERR:-}" ] || echo "$FAKE_FIND_ERR" >&2
  exit "\${FAKE_FIND_RC:-1}"
fi
exit $rc
`;

function box() {
  const dir = mkdtempSync(join(root, 'b-'));
  const fakes = join(dir, 'fakes');
  const rt = join(dir, 'rt');
  const fs = join(dir, 'fs');
  for (const d of [fakes, join(fakes, 'acc'), rt, fs]) mkdirSync(d);
  writeFileSync(join(fakes, 'sudo'), SUDO, { mode: 0o755 });
  writeFileSync(join(fakes, 'acc/id'), '#!/bin/sh\necho "${FAKE_GROUPS:-$FXA}"\n', { mode: 0o755 });
  writeFileSync(join(fakes, 'chown'), '#!/bin/sh\necho "$*" >> "$CHOWN_LOG"\n', { mode: 0o755 });
  writeFileSync(join(fakes, 'find'), FIND, { mode: 0o755 });
  const log = join(dir, 'sudo.log');
  const chownLog = join(dir, 'chown.log');
  const mounts = join(dir, 'mounts');
  for (const f of [log, chownLog, mounts]) writeFileSync(f, '');
  // The prelude reads the repository it runs in.
  const git = spawnSync('bash', ['-c', 'git init -q --bare -b main origin.git && git init -q -b main && git remote add origin "$PWD/origin.git" && mkdir .zforge && echo x > .zforge/zforge.mjs && echo x > zforge.yaml && git add .zforge zforge.yaml && git -c user.email=a@b -c user.name=n commit -q -m init && git push -q origin main && git fetch -q origin'], { cwd: dir, encoding: 'utf8' });
  if (git.status !== 0) throw new Error(git.stderr);
  const dirs = (...names: string[]): void => { for (const n of names) mkdirSync(join(fs, n), { recursive: true }); };
  const file = (name: string, mode: number): void => { writeFileSync(join(fs, name), 'x\n'); chmodSync(join(fs, name), mode); };
  const chmod = (mode: number, ...names: string[]): void => { for (const n of names) chmodSync(join(fs, n), mode); };
  const mode = (name: string): number => statSync(join(fs, name)).mode & 0o7777;
  const run = (env: NodeJS.ProcessEnv = {}, extra = '') => {
    const script = netSetupScript();
    if (!script.endsWith('\nnet_setup\n')) throw new Error('the set-up step changed');
    const step = join(dir, 'step.sh');
    // The prelude resets PATH to the trusted one; the test's own settings are set after it.
    writeFileSync(step, `${script.slice(0, -'net_setup\n'.length)}PATH="${fakes}:/usr/bin:/bin"
WORKTREE="${fs}/work"
NET_LOCK_ROOTS=("${fs}")
NET_LOCK_SKIP=("${fs}/tmp" "${fs}/proc" "${fs}/run")
NET_LINK_BAD=("${fs}/tmp" /var/tmp /dev/shm)
NET_LINK_LOOK=("${fs}/run")
NET_LOCK_FROM="$(id -u)"
NET_MOUNTS="${mounts}"
${extra}
net_lock_tools
echo LOCKED
`);
    const sum = spawnSync('bash', ['-c', `sha256sum -- /usr/bin/true /usr/bin/git /usr/bin/true | cut -d' ' -f1 | tr '\\n' ' '`], { encoding: 'utf8' }).stdout;
    const r = spawnSync('bash', [step], {
      cwd: dir, encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin', HOME: join(dir, 'home'), RUNNER_TEMP: rt, SUDO_LOG: log, CHOWN_LOG: chownLog,
        ZFORGE_GH: '/usr/bin/true', ZFORGE_GIT: '/usr/bin/git', ZFORGE_NODE: '/usr/bin/true', ZFORGE_TOOL_SUMS: sum,
        ZFORGE_TRUSTED_PATH: `${fakes}:/usr/bin:/bin`, DEFAULT_BRANCH: 'main', ZFORGE_CHANGE_ID: 'issue-1', GITHUB_REPOSITORY: 'o/r', ...env,
      },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  return { dir, fs, rt, mounts, dirs, file, chmod, mode, run, log: () => readFileSync(log, 'utf8'), chowned: () => readFileSync(chownLog, 'utf8') };
}

const open = (dir: string): string => spawnSync('find', [dir, '!', '-type', 'l', '-perm', '-o=w'], { encoding: 'utf8' }).stdout;

describe('net_lock_tools', () => {
  it('takes "other" write off everything, on the PATH or not: a fake /opt, a sticky folder, dangling links', () => {
    const b = box();
    b.dirs('opt/pipx_bin', 'opt/pwsh/7', 'usr/share/perl', 'var/crash', 'cache/bin');
    b.file('opt/pwsh/7/pwsh', 0o777);
    b.file('usr/share/perl/strict.pm', 0o666);
    b.file('cache/bin/node', 0o775);
    symlinkSync('/nowhere/at/all', join(b.fs, 'cache/bin/a-dangling'));
    symlinkSync('../opt', join(b.fs, 'cache/z-link'));
    b.chmod(0o777, 'opt', 'opt/pipx_bin', 'opt/pwsh', 'opt/pwsh/7', 'cache', 'cache/bin');
    b.chmod(0o1777, 'var/crash');
    const r = b.run();
    expect(r.status, r.out.slice(-3000)).toBe(0);
    expect(r.out).toContain('LOCKED');
    expect(open(b.fs)).toBe('');
    // Only "other" loses write; group, owner and the sticky bit stay.
    expect(b.mode('opt/pwsh/7/pwsh')).toBe(0o775);
    expect(b.mode('usr/share/perl/strict.pm')).toBe(0o664);
    expect(b.mode('cache/bin/node')).toBe(0o775);
    expect(b.mode('var/crash')).toBe(0o1775);
    // Both accounts are asked.
    expect(b.log()).toContain('-u zforge-code --');
    expect(b.log()).toContain('-u zforge-agent --');
  });

  it('leaves the skipped places, the account homes and the work tree alone', () => {
    const b = box();
    b.dirs('tmp/x', 'work/src', 'other');
    b.file('tmp/x/f', 0o666);
    b.file('work/src/a', 0o666);
    b.file('other/f', 0o666);
    mkdirSync(join(b.rt, 'home-zforge-code'));
    chmodSync(join(b.rt, 'home-zforge-code'), 0o777);
    b.chmod(0o1777, 'tmp');
    const r = b.run({}, `NET_LOCK_ROOTS=("${b.fs}" "${b.rt}")`);
    expect(r.status, r.out.slice(-3000)).toBe(0);
    expect(b.mode('tmp/x/f')).toBe(0o666);
    expect(b.mode('tmp')).toBe(0o1777);
    expect(b.mode('work/src/a')).toBe(0o666);
    expect(statSync(join(b.rt, 'home-zforge-code')).mode & 0o777).toBe(0o777);
    expect(b.mode('other/f')).toBe(0o664);
  });

  it('gives what root owned to the runner user, so later steps still write there', () => {
    const b = box();
    b.dirs('cache');
    b.file('cache/tool', 0o777);
    b.file('cache/closed', 0o755);
    const r = b.run();
    expect(r.status, r.out.slice(-3000)).toBe(0);
    const me = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
    expect(b.chowned()).toContain(`-h -- ${me} ${join(b.fs, 'cache/tool')}`);
    expect(b.chowned()).not.toContain('closed');
    const c = box();
    c.dirs('cache');
    c.file('cache/tool', 0o777);
    expect(c.run({}, 'NET_LOCK_FROM=4242').status).toBe(0);
    expect(c.chowned()).toBe('');
  });

  it('adds the other writable mounts, and skips read-only and pseudo ones', () => {
    const b = box();
    const out = join(b.dir, 'disk one');
    const ro = join(b.dir, 'ro');
    const pseudo = join(b.dir, 'pseudo');
    for (const d of [out, ro, pseudo]) {
      mkdirSync(d);
      writeFileSync(join(d, 'f'), 'x');
      chmodSync(join(d, 'f'), 0o666);
    }
    writeFileSync(b.mounts, `/dev/sda1 / ext4 rw 0 0\n/dev/sdb1 ${out.replace(/ /g, '\\040')} ext4 rw,relatime 0 0\n/dev/sdc ${ro} squashfs ro,relatime 0 0\nproc ${pseudo} proc rw 0 0\n`);
    const r = b.run();
    expect(r.status, r.out.slice(-3000)).toBe(0);
    expect(statSync(join(out, 'f')).mode & 0o777).toBe(0o664);
    expect(statSync(join(ro, 'f')).mode & 0o777).toBe(0o666);
    expect(statSync(join(pseudo, 'f')).mode & 0o777).toBe(0o666);
  });

  it('searches a writable mount below a read-only one, whatever the order', () => {
    const b = box();
    const names = ['local/x', 'share/y', 'z1', 'foo', 'a b'];
    b.dirs('ro', ...names.map((n) => `ro/${n}`));
    b.file('ro/f', 0o666);
    for (const n of names) b.file(`ro/${n}/f`, 0o666);
    const at = (p: string): string => join(b.fs, p).replace(/ /g, '\\040');
    writeFileSync(b.mounts, `/dev/sda1 ${at('ro')} ext4 ro,relatime 0 0\n${names.map((n) => `/dev/sdb1 ${at(`ro/${n}`)} ext4 rw 0 0\n`).join('')}`);
    const r = b.run();
    expect(r.status, r.out.slice(-3000)).toBe(0);
    for (const n of names) expect(b.mode(`ro/${n}/f`), n).toBe(0o664);
    // The read-only folder itself is left out.
    expect(b.mode('ro/f')).toBe(0o666);
  });

  it('fails closed, naming the path, when something stays writable', () => {
    const b = box();
    b.dirs('opt');
    b.file('opt/env', 0o777);
    const r = b.run({ FAKE_NO_CHMOD: '1' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(join(b.fs, 'opt/env'));
    expect(r.out).not.toContain('LOCKED');
  });

  it('fails closed when an account is in another group, or the check as an account cannot run', () => {
    const b = box();
    for (const env of [{ FAKE_GROUPS: 'zforge-code docker' }, { FAKE_NO_ACCOUNT: '1' }] as NodeJS.ProcessEnv[]) {
      const r = b.run(env);
      expect(r.status).not.toBe(0);
      expect(r.out).not.toContain('LOCKED');
    }
  });

  it('fails closed on a PATH entry that is relative or lies where the accounts write, and on a tool link into such a place', () => {
    const b = box();
    b.dirs('tmp/tools', 'work/node_modules/.bin', 'short/bin');
    symlinkSync(join(b.fs, 'tmp'), join(b.fs, 'short/into-tmp'));
    for (const entry of ['node_modules/.bin', join(b.fs, 'tmp/tools'), join(b.fs, 'tmp/not/there'), join(b.fs, 'work/node_modules/.bin'), join(b.fs, 'short/into-tmp/x')]) {
      const r = b.run({ ZFORGE_STACK_PATH: entry });
      expect(r.status, entry).not.toBe(0);
      expect(r.out, entry).not.toContain('LOCKED');
    }
    symlinkSync('/var/tmp/planted', join(b.fs, 'short/bin/env'));
    const r = b.run({ ZFORGE_STACK_PATH: join(b.fs, 'short/bin') });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(join(b.fs, 'short/bin/env'));
  });

  it('accepts a missing PATH folder outside those places', () => {
    const b = box();
    b.dirs('shared');
    b.chmod(0o777, 'shared');
    const r = b.run({ ZFORGE_STACK_PATH: join(b.fs, 'shared/not/there') });
    expect(r.status, r.out.slice(-3000)).toBe(0);
    expect(b.mode('shared')).toBe(0o775);
    expect(existsSync(join(b.fs, 'shared/not'))).toBe(false);
  });

  it('looks at the whole machine by default, and runs in the set-up before the rules and the proxy', () => {
    const script = netSetupScript();
    expect(script).toContain('\nNET_LOCK_ROOTS=(/)\n');
    expect(script).toContain('\nNET_LOCK_SKIP=(/proc /sys /dev /tmp /var/tmp /run /var/mail/zforge-agent /var/mail/zforge-code)\n');
    expect(script).toContain('\nNET_LOCK_FROM=0\n');
    expect(script).toContain('\nNET_MOUNTS=/proc/self/mounts\n');
    expect(script).toContain('\nNET_LINK_BAD=(/tmp /var/tmp /dev/shm)\n');
    expect(script).toContain('\nNET_LINK_LOOK=(/run /dev)\n');
    expect(script).toContain('\nNET_GETFACL=/usr/bin/getfacl\nNET_SETFACL=/usr/bin/setfacl\n');
    const body = script.slice(script.indexOf('\nnet_setup_run() {'));
    const at = body.indexOf('net_lock_tools || return 1');
    expect(at).toBeGreaterThan(body.indexOf('useradd'));
    expect(at).toBeLessThan(body.indexOf('net_rules iptables'));
    expect(script).toContain('\nNET_SYSTEM=(/usr /opt)\n');
    expect(body.indexOf('net_close_system\n')).toBeGreaterThan(-1);
    expect(body.indexOf('net_close_system\n')).toBeLessThan(at);
  });
});

const sh = (...args: string[]): string => {
  const r = spawnSync(args[0]!, args.slice(1), { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const defaults = (path: string): string => sh('getfacl', '-d', '-p', '--', path);
/** A file made in `dir` now, as a later step would make it (umask 022). */
const later = (dir: string): number => {
  sh('bash', '-c', 'umask 022; rm -f -- "$1/later"; : > "$1/later"', 'sh', dir);
  return statSync(join(dir, 'later')).mode & 0o777;
};

// Row N27 on a real runner: 45,296 folders had a default ACL giving "other" write, so what was written there after the lock
// (npm install -g in the deploy) was writable by the accounts.
describe('net_lock_tools: default ACLs', () => {
  it('takes "other" write off every default ACL and leaves the rest of it', () => {
    const b = box();
    const odd = 'opt/a b\nc\\d';
    b.dirs('opt/cache/deep', 'opt/group', 'opt/read', 'opt/plain', 'opt/rw', odd, 'tmp/x');
    for (const d of ['opt/cache', 'opt/cache/deep', odd, 'tmp/x']) sh('setfacl', '-d', '-m', 'u::rwx,g::rwx,o::rwx', join(b.fs, d));
    sh('setfacl', '-d', '-m', 'g:1234:rwx,o::rwx', join(b.fs, 'opt/group'));
    sh('setfacl', '-d', '-m', 'o::r-x', join(b.fs, 'opt/read'));
    sh('setfacl', '-d', '-m', 'o::rw-', join(b.fs, 'opt/rw'));
    expect(later(join(b.fs, 'opt/cache')) & 0o002).toBe(0o002);
    rmSync(join(b.fs, 'opt/cache/later'));
    const r = b.run();
    expect(r.status, r.out.slice(-3000)).toBe(0);
    for (const d of ['opt/cache', 'opt/cache/deep', odd]) {
      expect(defaults(join(b.fs, d)), d).toContain('other::r-x');
      expect(later(join(b.fs, d)) & 0o002, d).toBe(0);
    }
    expect(defaults(join(b.fs, 'opt/group'))).toContain('group:1234:rwx');
    expect(defaults(join(b.fs, 'opt/group'))).toContain('mask::rwx');
    expect(defaults(join(b.fs, 'opt/group'))).toContain('other::r-x');
    expect(defaults(join(b.fs, 'opt/rw'))).toContain('other::r--');
    expect(defaults(join(b.fs, 'opt/read'))).toContain('other::r-x');
    // None is given to a folder that had none, and the skipped places keep theirs.
    expect(defaults(join(b.fs, 'opt/plain'))).not.toContain('other::');
    expect(defaults(join(b.fs, 'tmp/x'))).toContain('other::rwx');
  });

  it('fails closed, naming the folder, when setfacl does nothing and there is such a default ACL', () => {
    for (const tool of ['/usr/bin/true']) {
      const b = box();
      b.dirs('opt/cache');
      sh('setfacl', '-d', '-m', 'o::rwx', join(b.fs, 'opt/cache'));
      const r = b.run({}, `NET_SETFACL=${tool}`);
      expect(r.status, tool).not.toBe(0);
      expect(r.out, tool).toContain(join(b.fs, 'opt/cache'));
      expect(r.out, tool).not.toContain('LOCKED');
    }
  });

  it('runs both tools under sudo before the walk, and fails closed when either cannot run, ACLs or none', () => {
    const ok = box();
    ok.dirs('opt/cache');
    expect(ok.run().status).toBe(0);
    const log = ok.log();
    expect(log).toContain('-n /usr/bin/getfacl --version');
    expect(log).toContain('-n /usr/bin/setfacl --version');
    expect(log.indexOf('/usr/bin/setfacl --version')).toBeLessThan(log.indexOf(' find '));
    // A binary whose library is missing: the loader's line ends like a vanished file's.
    const broken = join(ok.dir, 'broken');
    writeFileSync(broken, '#!/bin/sh\necho "getfacl: libacl.so.1: cannot open shared object file: No such file or directory" >&2\nexit 127\n', { mode: 0o755 });
    for (const set of [`NET_GETFACL=${broken}`, `NET_SETFACL=${broken}`, 'NET_GETFACL=/nonexistent/getfacl', 'NET_SETFACL=/nonexistent/setfacl', 'NET_GETFACL=getfacl', 'NET_SETFACL=setfacl']) {
      const b = box();
      b.dirs('opt/cache');
      const r = b.run({}, set);
      expect(r.status, set).not.toBe(0);
      expect(r.out, set).not.toContain('LOCKED');
    }
  });
});

describe('net_lock_tools: a find that fails', () => {
  // FS stands for the box's scanned root.
  const GONE = "find: 'FS/gone/away': No such file or directory";
  const IO = "find: 'FS/bad/disk': Input/output error";
  const DENIED = "find: 'FS/closed': Permission denied";
  const LOOKS = '-perm -o=w -print';
  const cases: [string, string, string, string, number][] = [
    // which find, as whom, what it says, expected to pass, exit status
    [LOOKS, 'root', IO, 'fail', 1],
    [LOOKS, 'root', DENIED, 'fail', 1],
    [LOOKS, 'root', '', 'fail', 137],
    [LOOKS, 'root', GONE, 'pass', 1],
    [LOOKS, 'zforge-code', IO, 'fail', 1],
    [LOOKS, 'zforge-agent', IO, 'fail', 1],
    [LOOKS, 'zforge-code', '', 'fail', 137],
    [LOOKS, 'zforge-code', DENIED, 'pass', 1],
    [LOOKS, 'zforge-agent', GONE, 'pass', 1],
    ['-exec /usr/bin/getfacl', 'root', IO, 'fail', 1],
    ['-exec /usr/bin/getfacl', 'root', 'getfacl: FS/bad/disk: Input/output error', 'fail', 1],
    ['-exec /usr/bin/getfacl', 'root', 'getfacl: FS/gone: No such file or directory', 'pass', 1],
    ['-maxdepth 1', 'root', IO, 'fail', 1],
    ['-maxdepth 1', 'root', "find: '/usr/bin/gone': No such file or directory", 'pass', 1],
    // Not a file under what is scanned: the tool itself, or somewhere else.
    ['-exec /usr/bin/getfacl', 'root', "find: 'getfacl': No such file or directory", 'fail', 1],
    ['-exec /usr/bin/getfacl', 'root', 'getfacl: libacl.so.1: No such file or directory', 'fail', 1],
    [LOOKS, 'root', "find: '/gone/away': No such file or directory", 'fail', 1],
    [LOOKS, 'zforge-code', "find: '/closed': Permission denied", 'fail', 1],
    ['-maxdepth 1', 'root', "find: '/gone/away': No such file or directory", 'fail', 1],
  ];
  it.each(cases)('%s as %s saying %j: %s', (on, as, err, want, rc) => {
    const b = box();
    b.dirs('opt');
    const r = b.run({ FAKE_FIND_ON: on, FAKE_FIND_AS: as, FAKE_FIND_ERR: err.replace('FS', b.fs), FAKE_FIND_RC: String(rc) });
    if (want === 'pass') {
      expect(r.status, r.out.slice(-3000)).toBe(0);
      expect(r.out).toContain('LOCKED');
    } else {
      expect(r.status).not.toBe(0);
      expect(r.out).not.toContain('LOCKED');
    }
  });
});

describe('net_lock_tools: links on the PATH', () => {
  it('resolves them: a relative link, a link through another link, one into an account home or the work tree', () => {
    for (const make of [
      (b: ReturnType<typeof box>) => symlinkSync('../../tmp/planted', join(b.fs, 'short/bin/env')),
      (b: ReturnType<typeof box>) => {
        symlinkSync('../hop', join(b.fs, 'short/bin/env'));
        symlinkSync(join(b.fs, 'tmp/planted'), join(b.fs, 'short/hop'));
      },
      (b: ReturnType<typeof box>) => symlinkSync(join(b.rt, 'home-zforge-code/env'), join(b.fs, 'short/bin/env')),
      (b: ReturnType<typeof box>) => symlinkSync('../../work/env', join(b.fs, 'short/bin/env')),
    ]) {
      const b = box();
      b.dirs('short/bin', 'tmp');
      make(b);
      const r = b.run({ ZFORGE_STACK_PATH: join(b.fs, 'short/bin') });
      expect(r.status, r.out.slice(-3000)).not.toBe(0);
      expect(r.out).toContain(join(b.fs, 'short/bin/env'));
      expect(r.out).not.toContain('LOCKED');
    }
  });

  it('checks every hop, not only where the chain ends', () => {
    for (const make of [
      // a hop where the accounts write, pointing back out
      (b: ReturnType<typeof box>) => {
        symlinkSync('/usr/bin/env', join(b.fs, 'tmp/open/hop'));
        symlinkSync(join(b.fs, 'tmp/open/hop'), join(b.fs, 'short/bin/env'));
      },
      // the same through a folder of the path, with a relative target
      (b: ReturnType<typeof box>) => {
        symlinkSync('/usr/bin/env', join(b.fs, 'tmp/open/env'));
        symlinkSync(join(b.fs, 'tmp/open'), join(b.fs, 'short/dir'));
        symlinkSync('../dir/env', join(b.fs, 'short/bin/env'));
      },
      // two hops away
      (b: ReturnType<typeof box>) => {
        symlinkSync('/usr/bin/env', join(b.rt, 'hop'));
        symlinkSync(join(b.rt, 'hop'), join(b.fs, 'tmp/open/hop'));
        symlinkSync('../tmp/open/hop', join(b.fs, 'short/mid'));
        symlinkSync('../mid', join(b.fs, 'short/bin/env'));
      },
    ]) {
      const b = box();
      b.dirs('short/bin', 'tmp/open');
      make(b);
      const r = b.run({ ZFORGE_STACK_PATH: join(b.fs, 'short/bin') });
      expect(r.status, r.out.slice(-3000)).not.toBe(0);
      expect(r.out).toContain(join(b.fs, 'short/bin/env'));
      expect(r.out).not.toContain('LOCKED');
    }
  });

  it('checks every hop of a PATH folder too', () => {
    const b = box();
    b.dirs('tmp/open', 'lib/bin');
    symlinkSync(join(b.fs, 'lib/bin'), join(b.fs, 'tmp/open/hop'));
    symlinkSync(join(b.fs, 'tmp/open/hop'), join(b.fs, 'lib/path'));
    const r = b.run({ ZFORGE_STACK_PATH: join(b.fs, 'lib/path') });
    expect(r.status, r.out.slice(-3000)).not.toBe(0);
    expect(r.out).toContain(join(b.fs, 'lib/path'));
    expect(r.out).not.toContain('LOCKED');
  });

  it('accepts links that stay outside those places, dangling and looping ones too', () => {
    const b = box();
    b.dirs('short/bin', 'lib');
    b.file('lib/tool', 0o755);
    symlinkSync('../../lib/tool', join(b.fs, 'short/bin/tool'));
    symlinkSync('../../nowhere/x', join(b.fs, 'short/bin/dangling'));
    symlinkSync('loop-b', join(b.fs, 'short/bin/loop-a'));
    symlinkSync('loop-a', join(b.fs, 'short/bin/loop-b'));
    const r = b.run({ ZFORGE_STACK_PATH: join(b.fs, 'short/bin') });
    expect(r.status, r.out.slice(-3000)).toBe(0);
  });

  // The lock skips /run, and it holds folders every account may write (/run/lock, mode 1777).
  it('refuses a hop through a folder or file under /run that every account may write', () => {
    for (const make of [
      // a name that is not there yet: the account can make it
      (b: ReturnType<typeof box>) => symlinkSync(join(b.fs, 'run/lock/planted'), join(b.fs, 'short/bin/env')),
      // a hop there, pointing back out
      (b: ReturnType<typeof box>) => {
        symlinkSync('/usr/bin/env', join(b.fs, 'run/lock/hop'));
        symlinkSync('../../run/lock/hop', join(b.fs, 'short/bin/env'));
      },
      // a file every account may rewrite
      (b: ReturnType<typeof box>) => {
        b.file('run/open', 0o777);
        symlinkSync('../../run/open', join(b.fs, 'short/bin/env'));
      },
    ]) {
      const b = box();
      b.dirs('short/bin', 'run/lock');
      b.chmod(0o1777, 'run/lock');
      make(b);
      const r = b.run({ ZFORGE_STACK_PATH: join(b.fs, 'short/bin') });
      expect(r.status, r.out.slice(-3000)).not.toBe(0);
      expect(r.out).toContain(join(b.fs, 'short/bin/env'));
      expect(r.out).not.toContain('LOCKED');
    }
  });

  it('accepts a link into a part of /run that the accounts cannot write', () => {
    const b = box();
    b.dirs('short/bin', 'run/system');
    b.file('run/system/tool', 0o755);
    symlinkSync('../../run/system/tool', join(b.fs, 'short/bin/tool'));
    const r = b.run({ ZFORGE_STACK_PATH: join(b.fs, 'short/bin') });
    expect(r.status, r.out.slice(-3000)).toBe(0);
  });
});

// bash reads an empty entry of PATH as the current directory: the work tree.
describe('net_lock_tools: empty and relative PATH entries', () => {
  it('refuses them in the step PATH and in the trusted, stack and tool paths', () => {
    for (const name of ['ZFORGE_STACK_PATH', 'ZFORGE_TOOL_DIRS']) {
      for (const value of [':/usr/bin', '/usr/bin:', '/usr/bin::/bin', ':']) {
        const r = box().run({ [name]: value });
        expect(r.status, `${name}=${value} ${r.out.slice(-3000)}`).not.toBe(0);
        expect(r.out).toContain(`${name} has an empty entry`);
        expect(r.out).not.toContain('LOCKED');
      }
    }
    for (const extra of ['PATH=":$PATH"', 'PATH="$PATH:"', 'ZFORGE_TRUSTED_PATH="/usr/bin::/bin"']) {
      const r = box().run({}, extra);
      expect(r.status, `${extra} ${r.out.slice(-3000)}`).not.toBe(0);
      expect(r.out).toContain('has an empty entry');
      expect(r.out).not.toContain('LOCKED');
    }
    const rel = box().run({ ZFORGE_STACK_PATH: '/usr/bin:bin' });
    expect(rel.status).not.toBe(0);
    expect(rel.out).toContain('is not absolute: bin');
  });
});

describe('net_lock_tools: the three looks', () => {
  const LOOKS = ['root', 'zforge-code', 'zforge-agent'];
  // A sudo in front of the fake one: it knows the three looks by their arguments and runs the test's shell for them.
  const looks = (b: ReturnType<typeof box>, shell: string): string => {
    const hook = join(b.dir, 'hook');
    mkdirSync(hook);
    writeFileSync(join(hook, 'sudo'), `#!/bin/bash
who=""
if [[ " $* " == *" -print "* && " $* " != *" -exec "* ]]; then who=root; [ "$2" != -u ] || who="$3"; fi
if [ -n "$who" ]; then
${shell}
fi
exec "${join(b.dir, 'fakes', 'sudo')}" "$@"
`, { mode: 0o755 });
    return `PATH="${hook}:$PATH"`;
  };

  it.each(LOOKS)('refuses when only the look as %s gives no output, though it ends well', (who) => {
    const b = box();
    b.dirs('opt');
    const r = b.run({}, looks(b, `[ "$who" != ${who} ] || exit 0`));
    expect(r.status, r.out.slice(-3000)).not.toBe(0);
    expect(r.out).not.toContain('LOCKED');
  });

  it.each(LOOKS)('refuses when only the look as %s ends badly, though it said FXDONE', (who) => {
    const b = box();
    b.dirs('opt');
    const r = b.run({}, looks(b, `[ "$who" != ${who} ] || { echo FXDONE; exit 1; }`));
    expect(r.status, r.out.slice(-3000)).not.toBe(0);
    expect(r.out).not.toContain('LOCKED');
  });

  it.each(LOOKS)('refuses, naming the path, when only the look as %s finds something', (who) => {
    const b = box();
    b.dirs('opt');
    const r = b.run({}, looks(b, `[ "$who" != ${who} ] || { echo /opt/found-by-one; echo FXDONE; exit 0; }`));
    expect(r.status, r.out.slice(-3000)).not.toBe(0);
    expect(r.out).toContain('/opt/found-by-one');
    expect(r.out).not.toContain('LOCKED');
  });

  it('runs the three looks at the same time, into a folder only the runner user can open', () => {
    const b = box();
    b.dirs('opt');
    const seen = join(b.dir, 'seen');
    mkdirSync(seen);
    // Each look waits for the other two to have started: one after the other, the first one gives up.
    const r = b.run({}, looks(b, `: > "${seen}/$who"
for n in $(seq 1 100); do [ "$(ls "${seen}" | grep -cv mode)" = 3 ] && break; sleep 0.1; done
[ "$(ls "${seen}" | grep -cv mode)" = 3 ] || exit 1
[ "$who" != root ] || stat -c '%a %u' "$RUNNER_TEMP"/look.* > "${seen}/mode"`));
    expect(r.status, r.out.slice(-3000)).toBe(0);
    expect(readFileSync(join(seen, 'mode'), 'utf8').trim()).toBe(`700 ${process.getuid!()}`);
    expect(spawnSync('ls', [b.rt], { encoding: 'utf8' }).stdout).not.toContain('look.');
  });

  it.each(LOOKS)('waits for every look before it ends, when the look as %s fails at once', (who) => {
    const b = box();
    b.dirs('opt');
    const seen = join(b.dir, 'seen');
    mkdirSync(seen);
    const r = b.run({}, `${looks(b, `[ "$who" != ${who} ] || exit 1
sleep 1; : > "${seen}/$who"`)}
trap 'echo "ENDED: $(ls "${seen}" | wc -l)"' EXIT`);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('ENDED: 2');
  });

  it('prints the seconds each part took', () => {
    const b = box();
    b.dirs('opt');
    const r = b.run();
    expect(r.status, r.out.slice(-3000)).toBe(0);
    expect(r.out).toMatch(/network limit, seconds per part: tool folders \d+, default ACLs \d+, repair \d+, the three looks together \d+\n/);
  });
});
