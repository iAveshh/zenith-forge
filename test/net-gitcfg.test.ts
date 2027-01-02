// Network limits: what code of the pull request leaves in .git (it holds the whole tree as zforge-code or zforge-agent)
// is never read by a later git command of the runner's user. The rendered steps are run with real git and a fake sudo.
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRELUDE_CORE, depsScript, netSetupScript } from '../src/ci/script.js';

const root = mkdtempSync(join(tmpdir(), 'net-gitcfg-'));
afterAll(() => {
  spawnSync('chmod', ['-R', 'u+rwx', root]);
  rmSync(root, { recursive: true, force: true });
});

const sh = (cwd: string, cmd: string): string => {
  const r = spawnSync('bash', ['-ec', cmd], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stdout}${r.stderr}`);
  return r.stdout.trim();
};

/** The trusted CLI's stand-in (taken from the default branch): the proxy says it listens; the install runs $ATTACK. */
const FAKE_CLI = `
import { spawnSync } from 'node:child_process';
const a = process.argv.slice(2);
if (a[0] === 'net' && a[1] === 'proxy') console.log('listening 127.0.0.1:1');
else if (a[0] === 'run-tests') process.exit(spawnSync('bash', ['-c', process.env.ATTACK || ':'], { stdio: 'inherit' }).status ?? 1);
`;

interface Box {
  dir: string; work: string; rt: string; origin: string; marks: string; base: string; config: string;
  step: (script: string, env?: NodeJS.ProcessEnv) => { status: number | null; out: string };
  setup: () => void;
  /** A later step of the job: the shared prelude of a render with the limit on, then body. */
  later: (body: string) => { status: number | null; out: string };
  ran: () => string[];
}

/** The set-up step; the box's own tools are under /tmp, which the lock refuses on a PATH (net-tools.test.ts). */
const setupScript = (): string => netSetupScript().replace(/\nnet_setup\n$/, '\nNET_LOCK_SKIP=()\nNET_LINK_BAD=()\nnet_setup\n');

function box(name: string): Box {
  const dir = mkdtempSync(join(root, `${name}-`));
  const [work, rt, bin, marks] = ['work', 'rt', 'bin', 'marks'].map((d) => join(dir, d)) as [string, string, string, string];
  const origin = join(dir, 'origin.git');
  for (const d of [work, rt, bin, marks]) mkdirSync(d);
  sh(dir, `git init -q --bare -b main "${origin}"`);
  sh(work, `git init -q -b main && git config user.email a@b && git config user.name n && git remote add origin "${origin}"`);
  mkdirSync(join(work, '.zforge'));
  mkdirSync(join(work, 'src'));
  writeFileSync(join(work, '.zforge/zforge.mjs'), FAKE_CLI);
  writeFileSync(join(work, 'zforge.yaml'), 'client: c\n');
  writeFileSync(join(work, 'src/a.txt'), 'a\n');
  sh(work, 'git add -A && git commit -qm init && git push -q origin main && git fetch -q origin && git switch -q -c zforge/issue-1');
  const fake = (f: string, text: string): void => { writeFileSync(join(bin, f), text); chmodSync(join(bin, f), 0o755); };
  // FXDONE: the set-up's check that the accounts can write no tool (net-tools.test.ts runs it for real).
  fake('sudo', '#!/bin/bash\ncase "$*" in *FXDONE*) echo FXDONE ;; esac\nexit 0\n');
  fake('pgrep', '#!/bin/bash\nexit 1\n');
  fake('setfacl', '#!/bin/bash\nexit 0\n');
  fake('gh', '#!/bin/bash\nexit 0\n');
  const tools = [join(bin, 'gh'), sh(dir, 'command -v git'), process.execPath] as const;
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`, HOME: dir, RUNNER_TEMP: rt,
    ZFORGE_GH: tools[0], ZFORGE_GIT: tools[1], ZFORGE_NODE: tools[2], ZFORGE_TRUSTED_PATH: `${bin}:${join(process.execPath, '..')}:/usr/local/bin:/usr/bin:/bin`,
    ZFORGE_TOOL_SUMS: sh(dir, `sha256sum -- ${tools.map((t) => `'${t}'`).join(' ')} | cut -d' ' -f1 | tr '\\n' ' '`) + ' ',
    DEFAULT_BRANCH: 'main', ZFORGE_CHANGE_ID: 'issue-1', GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 'tok',
    GITHUB_ENV: join(dir, 'ghenv'), GITHUB_OUTPUT: join(dir, 'ghout'),
    ZFORGE_NET_MODE: 'enforce', ZFORGE_NET_DEPS: 'registry.npmjs.org', ZFORGE_NET_TESTS: '', ZFORGE_NET_AGENT: 'api.anthropic.com',
  };
  writeFileSync(env['GITHUB_ENV']!, '');
  const step: Box['step'] = (script, over = {}) => {
    const cur = { ...env, ...over };
    for (const l of readFileSync(env['GITHUB_ENV']!, 'utf8').split('\n')) { const i = l.indexOf('='); if (i > 0) cur[l.slice(0, i)] = l.slice(i + 1); }
    const file = join(dir, 'step.sh');
    writeFileSync(file, script);
    const r = spawnSync('bash', [file], { cwd: work, env: cur, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const later: Box['later'] = (body) => {
    const script = netSetupScript();
    if (!script.endsWith('\nnet_setup\n')) throw new Error('the set-up step changed');
    return step(script.slice(0, -'net_setup\n'.length) + body);
  };
  return {
    dir, work, rt, origin, marks, step, later,
    base: sh(work, 'git rev-parse origin/main'),
    config: readFileSync(join(work, '.git/config'), 'utf8'),
    setup: () => { const r = step(setupScript()); expect(r.status, r.out.slice(-3000)).toBe(0); },
    ran: () => sh(marks, 'ls').split('\n').filter((l) => l !== ''),
  };
}

/** What code holding the tree can plant: programs in .git/config, attributes in a folder, another origin and default ref. */
const plant = (b: Box): string => `
cat >> "${b.work}/.git/config" <<'EOF'
[filter "x"]
	clean = touch ${b.marks}/clean; cat
	smudge = touch ${b.marks}/smudge; cat
[core]
	fsmonitor = touch ${b.marks}/fsmonitor; false
EOF
echo '* filter=x' > "${b.work}/src/.gitattributes"
echo changed > "${b.work}/src/a.txt"
git -C "${b.work}" -c core.fsmonitor=false remote set-url origin /nonexistent/evil
`;
/** As plant, and the default branch's ref moved to a commit of the attacker (the anchor of the protected files). */
const plantRef = (b: Box): string => `${plant(b)}
git -C "${b.work}" -c core.fsmonitor=false update-ref refs/remotes/origin/main "$(git -C "${b.work}" -c core.fsmonitor=false commit-tree -m evil 'HEAD^{tree}')"
rm -f "${b.marks}"/*
`;
/** The git commands a following step runs over the work tree, then what it believes. */
const USE_GIT = `GIT_INDEX_FILE="$RUNNER_TEMP/idx-t" tgit add -A -- .
tgit status --short > /dev/null
tgit reset -q --mixed HEAD
git status --short > /dev/null
echo "BASE=$BASE_SHA URL=$ORIGIN_URL"
`;

describe('network limits: .git/config of code that held the tree is never used', { timeout: 120_000 }, () => {
  it('the control: without the trusted copy the planted filter does run under these commands', () => {
    const b = box('control');
    sh(b.work, plant(b));
    rmSync(b.marks, { recursive: true }); mkdirSync(b.marks);
    sh(b.work, `git -c core.fsmonitor=false add -A`);
    expect(b.ran()).toContain('clean');
  });

  it('the set-up step keeps .git/config and the default commit in a folder of the runner\'s user alone', () => {
    const b = box('keep');
    b.setup();
    const keep = join(b.rt, 'zforge-gitcfg');
    expect(statSync(keep).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(keep, 'config'), 'utf8')).toBe(b.config);
    expect(readFileSync(join(keep, 'base'), 'utf8')).toBe(`${b.base}\n`);
  });

  it('deps: what the install scripts planted is gone when the step ends, and a following step runs none of it', () => {
    const b = box('deps');
    b.setup();
    const d = b.step(depsScript('true', true), { ATTACK: plantRef(b) });
    expect(d.status, d.out).toBe(0);
    expect(readFileSync(join(b.work, '.git/config'), 'utf8')).toBe(b.config);
    const r = b.later(USE_GIT);
    expect(r.status, r.out).toBe(0);
    expect(b.ran()).toEqual([]);
    expect(r.out).toContain(`BASE=${b.base} URL=${b.origin}`);
  });

  it('a step that begins with a planted .git/config (the take-back never happened) uses the trusted copy', () => {
    const b = box('later');
    b.setup();
    sh(b.work, plantRef(b));
    const r = b.later(USE_GIT);
    expect(r.status, r.out).toBe(0);
    expect(b.ran()).toEqual([]);
    expect(r.out).toContain(`BASE=${b.base} URL=${b.origin}`);
    expect(readFileSync(join(b.work, '.git/config'), 'utf8')).toBe(b.config);
  });

  it.each([['tests'], ['format'], ['baseline']])('net_end after %s: .git is put back before the step\'s own git reads it', (phase) => {
    const b = box(`end-${phase}`);
    b.setup();
    const r = b.later(`net_begin ${phase}\n${plant(b)}\nnet_end\n${USE_GIT}`);
    expect(r.status, r.out).toBe(0);
    expect(b.ran()).toEqual([]);
    expect(readFileSync(join(b.work, '.git/config'), 'utf8')).toBe(b.config);
  });

  it('net_agent_end puts .git back and tells guard_after that the agent had changed it; nothing planted runs', () => {
    const b = box('agent');
    b.setup();
    const r = b.later(`net_agent_begin build\n${plant(b)}\nnet_agent_end build\necho "BAD=$AGENT_GIT_BAD"\n${USE_GIT}net_agent_begin build\nnet_agent_end build\necho "AGAIN=$AGENT_GIT_BAD"\n`);
    expect(r.status, r.out).toBe(0);
    expect(b.ran()).toEqual([]);
    expect(r.out).toContain('BAD=1');
    expect(r.out).toContain('AGAIN=\n');
  });

  it('fails closed: no trusted copy, or .git that is no longer a folder of its own', () => {
    const none = box('nocopy');
    none.setup();
    rmSync(join(none.rt, 'zforge-gitcfg'), { recursive: true });
    const a = none.later('echo AFTER\n');
    expect(a.status, a.out).toBe(1);
    expect(a.out).not.toContain('AFTER\n');

    const link = box('gitlink');
    link.setup();
    renameSync(join(link.work, '.git'), join(link.dir, 'elsewhere'));
    symlinkSync(join(link.dir, 'elsewhere'), join(link.work, '.git'));
    const c = link.later('echo AFTER\n');
    expect(c.status, c.out).toBe(1);
    expect(c.out).not.toContain('AFTER\n');

    const end = box('gitlink-end');
    end.setup();
    const e = end.later(`net_begin tests\nmv "${end.work}/.git" "${end.dir}/elsewhere"; ln -s "${end.dir}/elsewhere" "${end.work}/.git"\nnet_end\necho AFTER\n`);
    expect(e.status, e.out).toBe(1);
    expect(e.out).not.toContain('AFTER\n');
  });

  it('with the limit off a step reads .git/config as before and keeps no copy', () => {
    const b = box('off');
    const r = b.later('echo "URL=$ORIGIN_URL"\n');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`URL=${b.origin}`);
    expect(existsSync(join(b.rt, 'zforge-gitcfg'))).toBe(false);
  });
});

/** A repository of the attacker's in sub/: a filter and core.fsmonitor in its own config, and a file git has to hash
 * again. Fixed dates and names, so its commit id is known before it exists (a gitlink that matches it makes git look in). */
const NESTED = (marks: string, gitFile = false): string => `
unset $(git rev-parse --local-env-vars)
export GIT_AUTHOR_DATE='2001-01-01T00:00:00Z' GIT_COMMITTER_DATE='2001-01-01T00:00:00Z' GIT_AUTHOR_NAME=n GIT_AUTHOR_EMAIL=a@b GIT_COMMITTER_NAME=n GIT_COMMITTER_EMAIL=a@b
rm -rf sub && mkdir sub && ( cd sub && git init -q -b main && echo a > f && echo '* filter=x' > .gitattributes && git add -A && git commit -qm s \\
  && git config filter.x.clean 'touch ${marks}/sub-clean; cat' && git config core.fsmonitor 'touch ${marks}/sub-fsmonitor; false' && touch -d 2002-02-02 f )
${gitFile ? 'mkdir -p .git/modules && mv sub/.git .git/modules/sub && echo "gitdir: ../.git/modules/sub" > sub/.git' : ''}
`;
const nestedOid = (): string => {
  const d = mkdtempSync(join(root, 'oid-'));
  sh(d, NESTED(d));
  return sh(join(d, 'sub'), 'git -c core.fsmonitor=false rev-parse HEAD');
};
/** A commit on zforge/issue-1 that holds a gitlink sub, pushed; the local branch goes there only with `local`. */
const pushGitlink = (b: Box, local: boolean): void => {
  sh(b.work, `git update-index --add --cacheinfo 160000,${nestedOid()},sub && git commit -qm gitlink && git push -q origin HEAD:zforge/issue-1${local ? '' : ' && git reset -q --mixed HEAD~1'}`);
};
/** The same entry only in .git/index. */
const INDEX_GITLINK = `git update-index --add --cacheinfo "160000,$(git -C sub -c core.fsmonitor=false rev-parse HEAD),sub"`;
/** What a later step runs over the work tree and its own index. */
const OVER_INDEX = 'tgit status --short > /dev/null\ntgit diff > /dev/null\ntgit add -A -- . > /dev/null 2>&1\n';

describe('network limits: a nested repository is never looked into by a trusted git command', { timeout: 120_000 }, () => {
  it('the control: git does run the filter of a nested repository that a gitlink names', () => {
    const b = box('sub-control');
    sh(b.work, `${NESTED(b.marks)}\n${INDEX_GITLINK}\nrm -f ${b.marks}/*\ngit add -A`);
    expect(b.ran()).toContain('sub-clean');
  });

  it('a gitlink on the branch: the set-up step stops and says submodules are not supported', () => {
    const b = box('sub-setup');
    pushGitlink(b, true);
    const r = b.step(setupScript());
    expect(r.status, r.out.slice(-3000)).toBe(1);
    expect(r.out).toContain('does not support submodules');
    expect(readFileSync(join(b.dir, 'ghenv'), 'utf8')).not.toContain('ZFORGE_NET=on');
  });

  it('a gitlink pushed during the job: the tip is refused and the planted filter never runs', () => {
    const b = box('sub-tip');
    b.setup();
    pushGitlink(b, false);
    const d = b.step(depsScript('true', true), { ATTACK: NESTED(b.marks) });
    expect(d.status, d.out).toBe(0);
    const r = b.later('if sync_to_pushed; then echo SYNCED; else echo REFUSED; fi\n[ -z "$RTIP" ] || worktree_code_is "$RTIP" || true\n');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('REFUSED');
    expect(r.out).toContain('does not support submodules');
    expect(b.ran()).toEqual([]);
  });

  it('diff-files itself does not look into a nested repository (the tip not refused, the repository still there)', () => {
    const b = box('sub-difffiles');
    b.setup();
    pushGitlink(b, false);
    const r = b.later(`( ${NESTED(b.marks)} )\nrm -f "${b.marks}"/*\nfresh_repo\nfgit fetch -q "$ORIGIN_URL" +refs/heads/zforge/issue-1:refs/remotes/tip\nworktree_code_is "$(fgit rev-parse refs/remotes/tip)" || true\n`);
    expect(r.status, r.out).toBe(0);
    expect(b.ran()).toEqual([]);
  });

  it('diff-files of the fresh repo ignores submodules with the limit on, and only then', () => {
    const fn = /^fgit_once\(\) \{\n[\s\S]*?\n\}\n/m.exec(PRELUDE_CORE)![0];
    const args = (net: string): string => spawnSync('bash', ['-euc', `git() { echo "$@"; }\nFR=/x\nexport ZFORGE_GH=gh\n${fn}ZFORGE_NET=${net}\nfgit_once diff-files --quiet`], { encoding: 'utf8' }).stdout.trim();
    expect(args('on').endsWith(' diff-files --ignore-submodules=all --quiet')).toBe(true);
    expect(args('').endsWith(' diff-files --quiet')).toBe(true);
  });

  // A background gc after one fetch rewrites `shallow` while the next fetch reads it, and a finished run was rewound.
  it('git of the fresh repo starts no background maintenance', () => {
    const fn = /^fgit_once\(\) \{\n[\s\S]*?\n\}\n/m.exec(PRELUDE_CORE)![0];
    const r = spawnSync('bash', ['-euc', `git() { echo "$@"; }\nFR=/x\nexport ZFORGE_GH=gh\n${fn}fgit_once fetch -q o x`], { encoding: 'utf8' });
    expect(r.stdout).toContain(' -c gc.auto=0 -c maintenance.auto=false ');
  });

  it.each([['a .git folder', false], ['a .git file into .git/modules', true]] as const)('a gitlink only in .git/index, %s: gone after the install, nothing runs', (_n, gitFile) => {
    const b = box('sub-index');
    b.setup();
    const d = b.step(depsScript('true', true), { ATTACK: `${NESTED(b.marks, gitFile)}\n${INDEX_GITLINK}\nrm -f "${b.marks}"/*` });
    expect(d.status, d.out).toBe(0);
    const r = b.later(`${OVER_INDEX}tgit ls-files -s\n`);
    expect(r.status, r.out).toBe(0);
    expect(b.ran()).toEqual([]);
    expect(r.out).not.toContain('160000');
    expect(existsSync(join(b.work, 'sub/.git'))).toBe(false);
    expect(existsSync(join(b.work, '.git/modules'))).toBe(false);
    expect(existsSync(join(b.work, 'sub/f'))).toBe(true);
  });

  it('a step that begins with a planted index and nested repository (no take-back) removes them, also from a folder left closed', () => {
    const b = box('sub-resume');
    b.setup();
    sh(b.work, `${NESTED(b.marks)}\n${INDEX_GITLINK}\nmkdir -p deep/x && git init -q deep/x/in && chmod 500 deep/x && chmod 000 deep\nrm -f "${b.marks}"/*`);
    const r = b.later(OVER_INDEX);
    chmodSync(join(b.work, 'deep'), 0o755);
    expect(r.status, r.out).toBe(0);
    expect(b.ran()).toEqual([]);
    expect(existsSync(join(b.work, 'deep/x/in/.git'))).toBe(false);
  });

  it('a gitlink the agent committed counts as a change of git state, and nothing runs', () => {
    const b = box('sub-agent');
    b.setup();
    const r = b.later(`net_agent_begin build\n( ${NESTED(b.marks)}\n${INDEX_GITLINK}\ngit -c core.fsmonitor=false commit -qm g )\nrm -f "${b.marks}"/*\nnet_agent_end build\necho "BAD=$AGENT_GIT_BAD"\n${OVER_INDEX}tgit ls-files -s\n`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('BAD=1');
    expect(r.out).not.toContain('160000 ');
    expect(b.ran()).toEqual([]);
  });

  it('a link under .git/logs is not written through', () => {
    const b = box('logs');
    b.setup();
    const outside = join(b.dir, 'outside');
    writeFileSync(outside, 'outside\n');
    const r = b.later(`net_begin tests\nmkdir -p .git/logs && ln -sf "${outside}" .git/logs/HEAD\nnet_end\ntgit update-ref HEAD "$(tgit commit-tree -m x 'HEAD^{tree}' -p HEAD)"\n`);
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(outside, 'utf8')).toBe('outside\n');
  });

  it('a fetch never goes into a submodule', () => {
    for (const fn of ['tgit', 'fgit_once']) {
      expect(new RegExp(`^${fn}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(PRELUDE_CORE)![0]).toContain('-c fetch.recurseSubmodules=false');
    }
  });
});

describe('network limits: what code of the pull request planted in .git is removed, or the step stops', { timeout: 120_000 }, () => {
  const hook = (b: Box, lock: string): string => `mkdir -p .git/hooks && printf '#!/bin/sh\\ntouch ${b.marks}/hook\\n' > .git/hooks/post-checkout && chmod 755 .git/hooks/post-checkout && chmod 555 ${lock}`;

  it.each([['.git/hooks'], ['.git/hooks .git'], ['.git/info']])('a planted hook or file, %s left closed, is still removed', (lock) => {
    const b = box('closed');
    b.setup();
    const r = b.later(`net_begin tests\necho x > .git/info/grafts\n${hook(b, lock)}\nnet_end\necho DONE\n`);
    spawnSync('chmod', ['-R', 'u+rwx', join(b.work, '.git')]);
    expect(r.status, r.out).toBe(0);
    expect(existsSync(join(b.work, '.git/hooks/post-checkout'))).toBe(false);
    expect(existsSync(join(b.work, '.git/info/grafts'))).toBe(false);
  });

  it.each([['rm', 'hooks'], ['rm', 'info'], ['mkdir', 'hooks']])('the take-back fails when %s fails on .git/%s', (cmd, name) => {
    const b = box('stuck');
    b.setup();
    const r = b.later(`net_begin tests\n${cmd}() { case "$*" in *.git/${name}*) return 1 ;; esac; command ${cmd} "$@"; }\nnet_end\necho AFTER\n`);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).not.toContain('AFTER\n');
  });

  it('.git/FETCH_HEAD as a link is not written through by the next fetch', () => {
    const b = box('fetchhead');
    b.setup();
    const outside = join(b.dir, 'outside');
    writeFileSync(outside, 'outside\n');
    const r = b.later(`net_begin tests\nln -sf "${outside}" .git/FETCH_HEAD\nnet_end\ntgit fetch -q "$ORIGIN_URL" main\n`);
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(outside, 'utf8')).toBe('outside\n');
  });

  it('a link anywhere in .git is removed, and counts as a change by the agent', () => {
    const b = box('links');
    b.setup();
    const outside = join(b.dir, 'outside');
    writeFileSync(outside, 'outside\n');
    const r = b.later(`net_agent_begin build\nmkdir -p .git/refs/x/y && ln -s "${outside}" .git/refs/x/y/z && ln -s "${b.dir}" .git/elsewhere\nnet_agent_end build\necho "BAD=$AGENT_GIT_BAD"\n`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('BAD=1');
    expect(sh(b.work, 'find .git -type l')).toBe('');
    expect(readFileSync(outside, 'utf8')).toBe('outside\n');
    expect(existsSync(b.dir)).toBe(true);
  });

  it('the reviewer\'s git, with no app under review, does not take a bare repository it merely finds', () => {
    const b = box('bare');
    b.setup();
    const r = b.later('net_agent_begin ai-review\ngit init -q --bare bare\nif env "${REVIEW_ENV[@]}" git -C bare rev-parse --git-dir; then echo OPEN; else echo REFUSED; fi\necho "HOOKS=$(env "${REVIEW_ENV[@]}" git config core.hooksPath)"\n');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('REFUSED');
    expect(r.out).toContain('HOOKS=/dev/null');
  });
});

// A fake sudo that does run the command (as this same user) and notes which account it was for.
const RUNS = `#!/bin/bash
all="$*" u=root
while :; do case "$1" in -n | --preserve-env=*) shift ;; -u) u="$2"; shift 2 ;; --) shift; break ;; *) break ;; esac; done
echo "$u \${all//$'\\n'/ }" >> "$SUDO_LOG"
case "$*" in *FXDONE*) echo FXDONE; exit 0 ;; esac
case "$1" in env | sh | tar | timeout) exec "$@" ;; esac
exit 0
`;

describe('the packages of the install go to the agent\'s account', { timeout: 60_000 }, () => {
  /** A set-up box whose later steps run what they call through sudo; code and agent are the two accounts' homes. */
  const shared = (name: string) => {
    const b = box(name);
    b.setup();
    const bin = join(b.dir, 'bin');
    writeFileSync(join(bin, 'sudo'), RUNS);
    const [code, agent] = ['code', 'agent'].map((a) => join(b.rt, `home-zforge-${a}`)) as [string, string];
    for (const d of [code, agent]) mkdirSync(d, { recursive: true });
    const log = join(b.dir, 'sudo.log');
    writeFileSync(log, '');
    const put = (home: string, file: string, text = 'x\n'): void => {
      mkdirSync(join(home, file, '..'), { recursive: true });
      writeFileSync(join(home, file), text);
    };
    const run = (body: string, env = ''): { status: number | null; out: string } => b.later(`export SUDO_LOG="${log}"\n${env}\n${body}`);
    return { b, bin, code, agent, put, run, log: (): string => readFileSync(log, 'utf8') };
  };
  const ONE_OF_EACH = ['.cargo/registry', '.cargo/git', '.nuget/packages', 'go/pkg/mod', '.m2/repository', '.m2/wrapper', '.gradle/caches', '.gradle/wrapper', '.local/lib', '.local/share/virtualenvs', '.local/share/uv', '.cache/pypoetry', '.cache/uv'];

  it('are there when the agent starts, and only the package folders', () => {
    const s = shared('share');
    for (const d of ONE_OF_EACH) s.put(s.code, `${d}/p/f`, `${d}\n`);
    const others = ['.cargo/bin/tool', '.local/bin/tool', '.cargo/credentials.toml', '.nuget/NuGet/NuGet.Config', '.m2/settings.xml', '.gradle/gradle.properties', '.npmrc'];
    for (const f of others) s.put(s.code, f);
    const r = s.run(`net_agent_begin build\n"\${AGENT_CMD[@]}" sh -c 'cd "$HOME" && cat ${ONE_OF_EACH.map((d) => `${d}/p/f`).join(' ')}'\n`);
    expect(r.status, r.out).toBe(0);
    for (const d of ONE_OF_EACH) expect(readFileSync(join(s.agent, d, 'p/f'), 'utf8'), r.out).toBe(`${d}\n`);
    for (const f of others) expect(existsSync(join(s.agent, f)), f).toBe(false);
    expect(r.out).toMatch(/network limit, seconds: packages to the agent's account \d+/);
    expect(r.out).not.toContain('::warning::the downloaded packages');
  });

  it('read as zforge-code, written as zforge-agent, never the other way, and with zforge-code stopped first', () => {
    const s = shared('share-way');
    s.put(s.code, '.cargo/registry/a', 'code\n');
    s.put(s.agent, '.cargo/registry/planted');
    s.put(s.agent, '.m2/repository/planted');
    const r = s.run('net_agent_begin build\nnet_agent_end build\nnet_agent_begin build\n');
    expect(r.status, r.out).toBe(0);
    expect(existsSync(join(s.code, '.cargo/registry/planted'))).toBe(false);
    expect(existsSync(join(s.code, '.m2'))).toBe(false);
    // What the agent's account holds where nothing was installed stays.
    expect(existsSync(join(s.agent, '.m2/repository/planted'))).toBe(true);
    const lines = s.log().split('\n');
    const reads = lines.filter((l) => / -- timeout -k 10 300 tar .* -cf /.test(l));
    const writes = lines.filter((l) => / -- timeout -k 10 300 tar .* -xf /.test(l));
    expect(reads.length).toBe(2);
    expect(writes.length).toBe(2);
    for (const l of reads) expect(l).toMatch(new RegExp(`^zforge-code .* -C ${s.code} `));
    for (const l of writes) expect(l).toMatch(new RegExp(`^zforge-agent .* -C ${s.agent} .*--no-same-owner`));
    const stopped = lines.findIndex((l) => l.includes('pkill -KILL -u zforge-code'));
    expect(stopped).toBeGreaterThanOrEqual(0);
    expect(stopped).toBeLessThan(lines.indexOf(reads[0]!));
  });

  it('a listed folder that is a link, or has a link on the way, is left out', () => {
    const s = shared('share-link');
    const outside = join(s.b.dir, 'secret');
    s.put(outside, 'registry/key');
    s.put(outside, 'key');
    mkdirSync(join(s.code, '.cargo'));
    symlinkSync(outside, join(s.code, '.cargo/git'));
    symlinkSync(outside, join(s.code, '.m2'));
    mkdirSync(join(outside, 'repository'));
    s.put(s.code, '.nuget/packages/p');
    const r = s.run('net_agent_begin build\n');
    expect(r.status, r.out).toBe(0);
    expect(existsSync(join(s.agent, '.nuget/packages/p')), r.out).toBe(true);
    expect(existsSync(join(s.agent, '.cargo'))).toBe(false);
    expect(existsSync(join(s.agent, '.m2'))).toBe(false);
  });

  it('copies read-only folders, and a second start brings what was installed since', () => {
    const s = shared('share-ro');
    s.put(s.code, 'go/pkg/mod/m@v1/sub/a.go', 'one\n');
    chmodSync(join(s.code, 'go/pkg/mod/m@v1/sub'), 0o555);
    chmodSync(join(s.code, 'go/pkg/mod/m@v1'), 0o555);
    const r = s.run(`net_agent_begin build\nnet_agent_end build\nmkdir -p "${s.code}/go/pkg/mod/n@v1" && echo two > "${s.code}/go/pkg/mod/n@v1/b.go" && chmod 555 "${s.code}/go/pkg/mod/n@v1"\nnet_agent_begin build\n`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('::warning::the downloaded packages');
    expect(readFileSync(join(s.agent, 'go/pkg/mod/m@v1/sub/a.go'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(s.agent, 'go/pkg/mod/n@v1/b.go'), 'utf8')).toBe('two\n');
    expect(statSync(join(s.agent, 'go/pkg/mod/m@v1')).mode & 0o777).toBe(0o555);
  });

  it('a copy that fails only warns, and the agent starts', () => {
    const s = shared('share-fail');
    s.put(s.code, '.cargo/registry/a');
    writeFileSync(join(s.bin, 'sudo'), RUNS.replace('case "$1" in env', () => 'case "$u $*" in "zforge-agent "*" tar "*) cat > /dev/null; exit 2 ;; esac\ncase "$1" in env'));
    const r = s.run('net_agent_begin build\necho "CMD=${#AGENT_CMD[@]}"\n');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('::warning::the downloaded packages could not be copied');
    expect(r.out).toMatch(/CMD=[1-9]/);
  });

  it('a copy that fails half way is removed again', () => {
    const s = shared('share-half');
    s.put(s.code, '.cargo/registry/a');
    // The files arrive, then the writing side fails.
    writeFileSync(join(s.bin, 'sudo'), RUNS.replace('case "$1" in env', () => 'case "$u $*" in "zforge-agent "*" tar "*) "$@"; ls "${RUNNER_TEMP}/home-zforge-agent/.cargo/registry"; exit 2 ;; esac\ncase "$1" in env'));
    const r = s.run('net_agent_begin build\n');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('::warning::the downloaded packages could not be copied');
    expect(r.out).toMatch(/^a$/m);
    expect(existsSync(join(s.agent, '.cargo/registry'))).toBe(false);
  });

  it('packages larger than the free space less 2 GB are not copied', () => {
    const s = shared('share-big');
    s.put(s.code, '.cargo/registry/a');
    // A sparse file: nearly no disk space, but an apparent size that no disk holds.
    sh(s.code, 'mkdir -p .nuget/packages && truncate -s 1T .nuget/packages/huge');
    const r = s.run('net_agent_begin build\necho "CMD=${#AGENT_CMD[@]}"\n');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/::warning::the downloaded packages \(\d+ MB\) were not copied .* \d+ MB are free/);
    expect(r.out).toMatch(/CMD=[1-9]/);
    expect(existsSync(join(s.agent, '.cargo'))).toBe(false);
    expect(s.log()).not.toMatch(/ tar /);
  });

  it('keeps 2 GB free, and nothing it starts runs for ever', () => {
    const s = shared('share-reserve');
    s.put(s.code, '.cargo/registry/a');
    s.put(s.agent, '.cargo/registry/old');
    const df = (kb: number): void => { writeFileSync(join(s.bin, 'df'), `#!/bin/sh\necho head\necho "fs 9999999 1 ${kb} 1% /"\n`); chmodSync(join(s.bin, 'df'), 0o755); };
    df(2 * 1024 * 1024);
    const full = s.run('net_agent_begin build\n');
    expect(full.out).toContain('::warning::the downloaded packages');
    // The older copy is gone either way: it is stale.
    expect(existsSync(join(s.agent, '.cargo/registry'))).toBe(false);
    df(3 * 1024 * 1024);
    writeFileSync(join(s.b.dir, 'sudo.log'), '');
    const r = s.run('net_agent_begin build\n');
    expect(r.out).not.toContain('::warning::the downloaded packages');
    expect(existsSync(join(s.agent, '.cargo/registry/a'))).toBe(true);
    const asAccount = s.log().split('\n').filter((l) => /^zforge-(code|agent) .* -- (sh|du|tar|timeout) /.test(l));
    expect(asAccount.length).toBeGreaterThanOrEqual(5);
    for (const l of asAccount) expect(l).toContain('-- timeout -k 10 300 ');
  });

  it('the reviewer\'s run copies nothing', () => {
    const s = shared('share-review');
    s.put(s.code, '.cargo/registry/a');
    const r = s.run('net_agent_begin ai-review\n');
    expect(r.status, r.out).toBe(0);
    expect(existsSync(join(s.agent, '.cargo'))).toBe(false);
  });

  it('variables that sudo adds itself (/etc/environment) are taken out again', () => {
    const s = shared('share-pam');
    const out = ['XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'CARGO_HOME', 'GOPATH', 'GOMODCACHE', 'NUGET_PACKAGES', 'DOTNET_CLI_HOME', 'GRADLE_USER_HOME', 'PYTHONUSERBASE', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'UV_CACHE_DIR', 'POETRY_CACHE_DIR', 'POETRY_VIRTUALENVS_PATH', 'WORKON_HOME', 'UV_PYTHON_INSTALL_DIR'];
    // As pam_env does: whatever --preserve-env leaves out, the command's environment holds these.
    const gh = join(s.b.dir, 'gh.env');
    // The gh call is swapped for one that notes its environment (gh itself is pinned by its sum).
    const swap = `[[ "$*" != *"gh auth setup-git" ]] || set -- "\${@:1:$#-3}" sh -c 'env > "${gh}"'`;
    writeFileSync(join(s.bin, 'sudo'), RUNS.replace('case "$1" in env', () => `${swap}\n[ "$1" != env ] || exec env ${out.map((n) => `${n}=/home/runner/x`).join(' ')} PATH="$PATH" HOME=/home/runner "$@"\ncase "$1" in env`));
    const r = s.run('net_agent_begin build\n"${AGENT_CMD[@]}" env | sed "s/^/AGENT /"\n');
    expect(r.status, r.out).toBe(0);
    const agent = r.out.split('\n').filter((l) => l.startsWith('AGENT ')).map((l) => l.slice(6));
    for (const seen of [agent, readFileSync(gh, 'utf8').split('\n')]) {
      for (const n of out) expect(seen.filter((l) => l.startsWith(`${n}=`)), n).toEqual([]);
      expect(seen).toContain(`HOME=${s.agent}`);
      expect(seen).toContain(`GH_CONFIG_DIR=${s.agent}/.config/gh`);
      expect(seen.find((l) => l.startsWith('PATH='))).toContain(s.bin);
    }
    expect(agent.find((l) => l.startsWith('HTTPS_PROXY='))).toMatch(/^HTTPS_PROXY=http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('the agent gets no variable that names another place for packages', () => {
    const s = shared('share-env');
    const moved = ['CARGO_HOME', 'GOPATH', 'GOMODCACHE', 'NUGET_PACKAGES', 'PYTHONUSERBASE', 'GRADLE_USER_HOME', 'DOTNET_CLI_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'UV_CACHE_DIR', 'POETRY_CACHE_DIR', 'POETRY_VIRTUALENVS_PATH', 'WORKON_HOME', 'UV_PYTHON_INSTALL_DIR'];
    const r = s.run('net_agent_begin build\necho "NAMES=,$(net_agent_names),"\n', `export ${moved.map((n) => `${n}=/home/runner/x`).join(' ')} RUSTUP_HOME=/home/runner/.rustup`);
    expect(r.status, r.out).toBe(0);
    const names = /NAMES=(.*)/.exec(r.out)![1]!;
    for (const n of moved) expect(names).not.toContain(`,${n},`);
    expect(names).toContain(',RUSTUP_HOME,');
  });
});

describe('guard_after and .git/config', { timeout: 60_000 }, () => {
  const fn = (name: string): string => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(PRELUDE_CORE)![0];
  const run = (how: 'same' | 'changed' | 'link' | 'agent'): { out: string; cfg: string; outside: string } => {
    const dir = mkdtempSync(join(root, `after-${how}-`));
    mkdirSync(join(dir, '.git'));
    const cfg = join(dir, '.git/config');
    const outside = join(dir, 'outside');
    writeFileSync(outside, 'outside\n');
    if (how === 'link') symlinkSync(outside, cfg);
    else writeFileSync(cfg, how === 'changed' ? '[core]\n\tfsmonitor = x\n' : '[core]\n');
    const stubs = 'chmod_protected() { :; }; rm_locks() { :; }; scrub_git() { :; }; no_replace_refs() { :; }; fresh_repo() { :; }; fetch_base() { :; }; worktree_clean() { :; }; remote_check() { :; }; comment() { :; }; stopped() { :; }; revoke_comment() { :; }; RUN_URL=u; rewind() { echo REWOUND; }; tgit() { echo refs/heads/zforge/c1; }\n';
    const r = spawnSync('bash', ['-c', `set -uo pipefail\nRUNNER_TEMP="${dir}"; GITDIR="${dir}/.git"; ID=c1; OWN_BAD=0; REMOTE_UNREADABLE=0; REF_REPORT=""; LOCKED=""; REWIND_DROPPED=""\nAGENT_GIT_BAD="${how === 'agent' ? '1' : ''}"\nSNAP_CFG="$(printf '[core]\\n'; echo x)"\n${stubs}${fn('config_restore')}${fn('guard_after')}guard_after; echo "rc=$?"`], { encoding: 'utf8' });
    return { out: r.stdout + r.stderr, cfg: lstatSync(cfg).isFile() ? readFileSync(cfg, 'utf8') : 'not a file', outside: readFileSync(outside, 'utf8') };
  };

  it('unchanged: passes', () => {
    expect(run('same').out).toContain('rc=0');
  });

  it.each([['changed'], ['link'], ['agent']] as const)('%s: a violation, the config is put back and nothing is written through a link', (how) => {
    const r = run(how);
    expect(r.out).toContain('REWOUND');
    expect(r.out).toContain('rc=1');
    expect(r.cfg).toBe('[core]\n');
    expect(r.outside).toBe('outside\n');
  });
});
