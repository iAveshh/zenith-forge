// The shell functions of the short road, run alone: the facts they read from git, and the order of what they do.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { FGIT, PRELUDE_CORE } from '../src/ci/script.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { bareGit } from '../src/git/branch-update.js';
import { gitRunner } from '../src/local/run.js';
import { claudeCodeAdapter } from '../src/harness/claude-code.js';
import { readRoad, type Git } from '../src/local/trusted-facts.js';

const from = PRELUDE_CORE.indexOf('ROAD_ARGS=()');
const FUNCTIONS = PRELUDE_CORE.slice(from, PRELUDE_CORE.indexOf('EV="zforge-evidence/$ID"', from));

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'road-fn-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `script` after the road functions and `stubs`, with the options of the workflow's steps. */
const bash = (stubs: string, script: string): { rc: number; out: string } => {
  writeFileSync(join(dir, 'run.sh'), `set -euo pipefail\n${FUNCTIONS}\n${stubs}\n${script}\n`);
  const r = spawnSync('bash', [join(dir, 'run.sh')], { cwd: dir, encoding: 'utf8', env: { PATH: process.env['PATH']!, HOME: dir } });
  return { rc: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
};

/** A repository with `origin` (main and the change's branch) and a fresh one at `fr`, like the workflow's. */
const REPO = `export GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@a GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@a
ID=issue-1 EV=zforge-evidence/issue-1 DEFAULT_BRANCH=main RUNNER_TEMP="$PWD"
git init -q --bare -b main origin.git
git clone -q origin.git w 2> /dev/null
w() { git -C w "$@"; }
# commit FILE LINES [MESSAGE]
put() { mkdir -p "w/$(dirname "$1")"; seq "$2" > "w/$1"; w add -A; w commit -q -m "\${3:-c}"; }
own() { w commit -q --allow-empty -m "zforge: evidence for $ID (build)" -m "$1"; }
put a.txt 1 base
w push -q origin HEAD:main
BASE_SHA="$(w rev-parse HEAD)"
w checkout -qb zforge/issue-1
ORIGIN_URL="$PWD/origin.git"
git init -q --bare fr.git
fgit() { git --git-dir="$RUNNER_TEMP/fr.git" "$@"; }
own_re() { printf '^zforge: ([a-z][a-z ]* for |update zforge/)%s( |$)' "$ID"; }
own_log() { fgit log -E --grep="$(own_re)" --format=%B "$@"; }
code_sig() { fgit ls-tree -r "$1" | { grep -v zforge-evidence/ || true; } | sha256sum | cut -c1-64; }
# Pushes the branch and reads the facts of its tip.
facts() {
  w push -qf origin HEAD:zforge/issue-1
  fgit fetch -q --no-tags "$ORIGIN_URL" "+refs/heads/zforge/$ID:refs/remotes/tip"
  TIP_CODE="$(code_sig refs/remotes/tip)"
  road_read || { echo "READ FAILED"; return 0; }
  echo "ARGS \${ROAD_ARGS[*]}"
  echo "STOP [$ROAD_STOP]"
}
stop_here() { w push -qf origin HEAD:zforge/issue-1; fgit fetch -q "$ORIGIN_URL" +refs/heads/zforge/issue-1:refs/remotes/tip; own "Zforge-Road: stopped $(code_sig refs/remotes/tip)"; }`;

/** The workflow's own code_sig, not the stand-in of REPO: a stop record names the signature. */
const fnOf = (name: string): string => {
  const at = PRELUDE_CORE.indexOf(`\n${name}() {\n`);
  return PRELUDE_CORE.slice(at + 1, PRELUDE_CORE.indexOf('\n}\n', at + 1) + 3);
};

/** The road that the workflow's road_read and a laptop's readRoad find for the same branch. */
const both = async (branch: string): Promise<{ shell: unknown; laptop: unknown }> => {
  const r = bash(`${REPO}\n${/\nRECORD_NAMES='[^'\n]*'/.exec(PRELUDE_CORE)?.[0] ?? ''}\n${fnOf('code_sig')}`, `${branch}\nfacts\n[ -z "$ROAD_DIFF" ] || cp "$ROAD_DIFF" diff.out`);
  expect(r.rc, r.out).toBe(0);
  const words = (/^ARGS (.*)$/m.exec(r.out)?.[1] ?? '').split(' ');
  const flag = (name: string): string | undefined => (words.includes(name) ? words[words.indexOf(name) + 1] : undefined);
  const git: Git = async (args) => execFileSync('git', args, { cwd: join(dir, 'w'), encoding: 'utf8', env: { PATH: process.env['PATH']!, HOME: dir } });
  const rev = async (ref: string): Promise<string> => (await git(['rev-parse', ref])).trim();
  const road = await readRoad(git, { tip: await rev('HEAD'), base: await rev('origin/main'), changeId: 'issue-1' });
  const iso = (t: string | undefined): number | undefined => (t === undefined ? undefined : Date.parse(t));
  return {
    shell: {
      planned: flag('--road-planned') === 'yes', lines: words.flatMap((w, i) => (w === '--road-line' ? [words[i + 1]] : [])),
      fullStopAt: iso(flag('--road-full-stop')), stopAt: iso(flag('--road-stop')), diff: flag('--road-diff') === undefined ? null : readFileSync(join(dir, 'diff.out'), 'utf8'),
    },
    laptop: { planned: road.planned, lines: road.lines, fullStopAt: iso(road.fullStopAt), stopAt: iso(road.stopAt), diff: road.diff },
  };
};
const STOPPED = `stop_at() { w push -qf origin HEAD:zforge/issue-1; fgit fetch -q "$ORIGIN_URL" +refs/heads/zforge/issue-1:refs/remotes/tip; own "Zforge-Road: stopped $(code_sig refs/remotes/tip)"; }`;

describe('a laptop and the workflow read the same road from one branch', () => {
  it.each([
    ['no line at all', `put src/a.js 2`],
    ['built short, main merged in and moved on', `put src/a.js 2; own 'Zforge-Road: short'
w checkout -q main; put big.txt 99; w push -q origin HEAD:main; w checkout -q zforge/issue-1; w merge -q --no-ff -m 'Update branch' main~0`],
    ['a plan was drafted once', `put zforge-evidence/issue-1/plan.md 2; w rm -q zforge-evidence/issue-1/plan.md; w commit -qm gone`],
    ['stopped, then only a record', `put src/a.js 40; own 'Zforge-Road: short'; stop_at; put zforge-evidence/issue-1/cost.json 1`],
    ['stopped, then other code and back', `put src/a.js 40; own 'Zforge-Road: short'; stop_at; put src/a.js 50; put src/a.js 40`],
    ['accepted after a stop', `put src/a.js 40; own 'Zforge-Road: short'; stop_at; own 'Zforge-Road: full'; put src/a.js 60`],
    ['main merged in, and moved on after that', `put src/a.js 2; own 'Zforge-Road: short'
w checkout -q main; put big.txt 99; w push -q origin HEAD:main; w checkout -q zforge/issue-1; w merge -q --no-ff -m 'Update branch' main~0
w checkout -q main; put newer.txt 5; w push -q origin HEAD:main; w checkout -q zforge/issue-1`],
  ])('%s', async (_n, branch) => {
    const r = await both(`${STOPPED}\n${branch}\nw push -qf origin HEAD:zforge/issue-1; w fetch -q origin`);
    expect(r.laptop).toEqual(r.shell);
  });
});

describe('road_read', () => {
  it('measures against the main that was merged into the branch, not the main the job started with', () => {
    const r = bash(REPO, `put src/a.js 2
own 'Zforge-Road: short'
w checkout -q main; put big.txt 99; w push -q origin HEAD:main
put later.txt 7; w checkout -q zforge/issue-1; w merge -q --no-ff -m 'Update branch' main~0
w checkout -q main; put newer.txt 5; w push -q origin HEAD:main; w checkout -q zforge/issue-1
facts
tr '\\0' '\\n' < "$ROAD_DIFF"`);
    expect(r.out, r.out).toContain('src/a.js');
    expect(r.out).not.toContain('big.txt');
    expect(r.out).not.toContain('later.txt');
    expect(r.out).not.toContain('newer.txt');
  });

  it('a main that cannot be fetched is a failed read', () => {
    const r = bash(REPO, `put src/a.js 2
own 'Zforge-Road: short'
DEFAULT_BRANCH=gone
facts`);
    expect(r.out, r.out).toContain('READ FAILED');
  });

  it('a stop record counts while its code is on the branch, also after commits of records alone', () => {
    const r = bash(REPO, `put src/a.js 40
own 'Zforge-Road: short'
stop_here
put zforge-evidence/issue-1/cost.json 1
facts`);
    expect(r.out, r.out).toMatch(/STOP \[\d{4}-/);
    expect(r.out).toContain('--road-stop 2');
  });

  it.each([
    ['other code was stopped since', `put src/a.js 50; stop_here; put src/a.js 40`],
    ['other code stood on the branch since', `put src/a.js 50; put src/a.js 40`],
  ])('%s: the record of this code no longer counts', (_n, between) => {
    const r = bash(REPO, `put src/a.js 40
own 'Zforge-Road: short'
stop_here
${between}
facts`);
    expect(r.out, r.out).toContain('STOP []');
    expect(r.out).not.toContain('--road-stop ');
  });

  it('a change with the line full is still measured, and the stop before that line is named', () => {
    const r = bash(REPO, `put src/a.js 40
own 'Zforge-Road: short'
stop_here
own 'Zforge-Road: full'
put src/a.js 60
facts`);
    expect(r.out, r.out).toContain('--road-line full --road-full-stop 2');
    expect(r.out).toContain('--road-line short --road-diff ');
  });

  it('a line full without a stop record names none', () => {
    const r = bash(REPO, `put src/a.js 2
own 'Zforge-Road: full'
facts`);
    expect(r.out, r.out).toContain('--road-line full');
    expect(r.out).not.toContain('--road-full-stop');
  });
});

/** short_verify with every other function recording its name in `calls`; `knobs` set what they do. */
const VERIFY = `RUNNER_TEMP="$PWD" ID=issue-1 EV=ev ZFORGE_CONFIG=c PR=4 GITHUB_REPOSITORY=o/r ZFORGE_ROAD=short DEFAULT_BRANCH=main
TIP_SHA=tip-read RTIP=tip-tested TIP_CODE=code RUN_URL=https://run DISCARDED="" PERSIST_LEASE_FAIL="" PERSIST_NET_FAIL="" PERSIST_HANDLED="" PERSIST_FORGED="" PERSIST_VCODE=""
DEPS="" SIG=sig VCODE=sig RACE="" HANDLED="" SAVE=0
mkdir -p ev
echo '[{"id":"stop"}]' > ev/checkpoints.json
call() { echo "$*" >> calls; }
sync_to_pushed() { :; }
tested_code() { TESTED_SIG="$SIG"; DEPS_STALE="$DEPS"; }
extract_trusted() { call extract; }
trusted_tests() { call tests; }
tcli() { call "tcli $*"; }
persist_evidence() { call "persist $*"; PERSIST_VCODE="$VCODE"; PERSIST_LEASE_FAIL="$RACE"; PERSIST_HANDLED="$HANDLED"; [ "$SAVE" = 0 ] || return 1; if [ -n "$RACE" ] && [ ! -e raced ]; then touch raced; return 1; fi; PERSIST_LEASE_FAIL=""; }
raced_note() { call raced_note; }
rewind_unpersisted() { call "rewind \${REWIND_PENDING:-no} $PRE_REMOTE_TIP"; }
own_verified() { call own_verified; }
comment() { call comment; }
side_comment() { call "side $1"; }
discarded_note() { echo "left out at step $stage: $DISCARDED"; }
stopped() { call "stopped $1 | \${3:-}"; }
try_again() { echo again; }`;
const verify = (knobs: string): { rc: string; calls: string[]; out: string } => {
  const r = bash(VERIFY, `${knobs}
rc=0; short_verify || rc=$?
echo "RC $rc LAST \${LAST-unset}"
cat calls`);
  const lines = r.out.split('\n');
  const at = lines.findIndex((l) => l.startsWith('RC '));
  return { rc: at < 0 ? '' : lines[at]!.split(' ')[1]!, calls: lines.slice(at + 1).filter(Boolean), out: r.out };
};
const names = (calls: string[]): string[] => calls.map((c) => (c.startsWith('tcli ') ? c.split(' ').slice(0, 3).join(' ') : c.split(' ')[0]!));

describe('short_verify', () => {
  it('tests with a new trusted copy before and after, and records against the tip that was read', () => {
    const r = verify('');
    expect(r.rc, r.out).toBe('0');
    expect(names(r.calls)).toEqual(['extract', 'tests', 'extract', 'tcli checkpoint stops', 'tcli evidence verify', 'persist', 'own_verified']);
    expect(r.calls).toContain('persist verify tip-read');
    // With the pull request, so that a STOP that a person overruled is read as overruled.
    expect(r.calls.find((c) => c.startsWith('tcli checkpoint stops'))).toContain('--pr 4 --repo o/r');
  });

  it('posts nothing about the files the build left: its own run has reported what the agent left', () => {
    const r = verify('DISCARDED="junit.xml "');
    expect(r.rc, r.out).toBe('0');
    expect(r.calls.filter((c) => c.startsWith('side'))).toEqual([]);
  });

  it('after an agent run that reported nothing (a fix), what is discarded is told once, with the step', () => {
    const r = verify('DISCARDED="src/a.js " AGENT_UNSEEN=1\nshort_verify || :');
    expect(r.calls.filter((c) => c.startsWith('side'))).toEqual(['side left out at step verify: src/a.js ']);
  });

  it('an empty text is never posted as a comment', () => {
    const at = PRELUDE_CORE.indexOf('comment() {\n  [');
    const fn = PRELUDE_CORE.slice(at, PRELUDE_CORE.indexOf('\n}\n', at) + 3);
    expect(at).toBeGreaterThan(-1);
    const r = bash(`post_why() { echo "POSTED [$1]"; }\n${fn}`, 'comment ""; comment word');
    expect(r.out.match(/POSTED .*/g)).toEqual(['POSTED [word]']);
  });

  it.each([
    ['the dependencies are stale', 'DEPS=1'],
    ['there is no code to record', 'SIG=""'],
  ])('%s: no test run, and the agent verifies', (_n, knobs) => {
    const r = verify(knobs);
    expect(r.rc, r.out).toBe('1');
    expect(r.calls).not.toContain('tests');
    expect(r.calls.join()).not.toContain('persist');
  });

  it('a commit that records no verification: the agent verifies', () => {
    const r = verify('VCODE=none');
    expect(r.rc, r.out).toBe('1');
    expect(r.calls).not.toContain('own_verified');
  });

  it('a raced push: the branch is read again before any agent runs', () => {
    const r = verify('RACE=1 VCODE=none');
    expect(r.rc, r.out).toBe('0');
    expect(r.out).toContain('RC 0 LAST \n');
    expect(r.calls).toContain('raced_note');
  });

  it('a pushed commit with a line of zforge: the branch is put back', () => {
    const r = verify('SAVE=1 HANDLED=1');
    expect(r.rc, r.out).toBe('2');
    expect(r.calls).toContain('rewind 1 tip-read');
  });

  it('records that cannot be saved: the run stops and links the run log', () => {
    const r = verify('SAVE=1');
    expect(r.rc, r.out).toBe('2');
    expect(r.calls.find((c) => c.startsWith('stopped '))).toContain('[run log](https://run)');
  });
});

const OVER = `RUNNER_TEMP="$PWD" ID=issue-1 PR=4 GITHUB_REPOSITORY=o/r ZFORGE_CONFIG=c TIER=low TIP_CODE=code
FACTS='{"road":{"accepted":true}}' FAIL=""
call() { echo "$*" >> calls; }
tcli() { local a="$*"; a="\${a##*--kind }"; call "tcli $1 \${a%% *}"; [ "$FAIL" != say ]; }
road_commit() { call "commit $1"; [ "$FAIL" != commit ]; }`;

describe('road_over', () => {
  const over = (knobs: string): string => bash(OVER, `${knobs}\nrc=0; road_over || rc=$?\necho "RC $rc"; cat calls`).out;

  it('an accepted change: zforge says it on the pull request, then records it', () => {
    const out = over('');
    expect(out, out).toContain('RC 0');
    expect(out).toMatch(/tcli gate road-accepted\ncommit Zforge-Road: full\n/);
  });

  it('the comment cannot be posted: nothing is recorded', () => {
    const out = over('FAIL=say');
    expect(out, out).toContain('RC 2');
    expect(out).not.toContain('commit');
  });

  it('a record that cannot be saved', () => {
    const out = over('FAIL=commit');
    expect(out, out).toContain('RC 2');
  });
});

const SAVE_DEPLOY = `ZFORGE_ROAD=short CODE_OK=yes PERSIST_SENT="" PERSIST_LEASE_FAIL="" PERSIST_NET_FAIL="" RUN_URL=u
small_deploy() { :; }
n=0
persist_evidence() { n=$((n+1)); echo "persist $n" >> calls; PERSIST_LEASE_FAIL="" PERSIST_NET_FAIL=""; [ "$n" -gt "$FAILS" ] && return 0; [ "$WHY" = lease ] && PERSIST_LEASE_FAIL=1; [ "$WHY" = net ] && PERSIST_NET_FAIL=1; return 1; }
stopped() { echo "stopped $1" >> calls; }
try_again() { echo again; }`;

describe('small_saved', () => {
  const save = (knobs: string): string => bash(SAVE_DEPLOY, `${knobs}\nrc=0; small_saved || rc=$?\necho "RC $rc"; cat calls`).out;
  it.each(['lease', 'net'])('one failed push (%s) is tried again', (why) => {
    const out = save(`FAILS=1 WHY=${why}`);
    expect(out, out).toContain('RC 0');
    expect(out).toContain('persist 2');
  });
  it('gives up after three tries and says it', () => {
    const out = save('FAILS=9 WHY=net');
    expect(out, out).toContain('RC 1');
    expect(out).toContain('persist 3\nstopped');
    expect(out).not.toContain('persist 4');
  });
  it('a failure that another try cannot help is not repeated', () => {
    const out = save('FAILS=9 WHY=other');
    expect(out, out).toContain('persist 1\nstopped');
  });
});

describe('facts_failed', () => {
  const failed = (knobs: string): string => bash('RUN_URL=u DEPLOY_JOB=""\nstopped() { echo "stopped $1"; }\ntry_again() { echo again; }', `${knobs}\nfacts_failed\necho END`).out;
  it('in the deploy job of a change built short: says that the road could not be read', () => {
    expect(failed('DEPLOY_JOB=1; ROAD_ARGS=(--road-planned no --road-line short)')).toContain('cannot tell whether it still takes the short road');
  });
  it.each(['ROAD_ARGS=(--road-planned yes)', 'DEPLOY_JOB=""; ROAD_ARGS=(--road-line short)'])('%s: nothing more is said', (knobs) => {
    const out = failed(`DEPLOY_JOB=1; ${knobs}`);
    expect(out, out).not.toContain('stopped');
    expect(out).toContain('END');
  });
});

describe('road_prompt', () => {
  const note = (knobs: string): string => bash('ZFORGE_ROAD=short ZFORGE_PROMPT=p RUN_URL=https://run\nstopped() { echo "stopped $1 | ${3:-}"; }\ntry_again() { echo again; }', `${knobs}\nrc=0; road_prompt ai-review || rc=$?\necho "RC $rc"`).out;
  it('a note of the short road that cannot be written says so in a comment, and the review does not run', () => {
    const out = note('road_note() { return 1; }');
    expect(out, out).toContain('stopped the note for the AI review of this small change could not be written');
    expect(out).toContain('[run log](https://run)');
    expect(out).toContain('RC 1');
  });
  it('a change accepted as built: the reviewer is told that there is no plan', () => {
    const out = note('ZFORGE_ROAD=full\nroad_note() { echo NOTE; }\nprint() { echo "PROMPT $ZFORGE_PROMPT"; }\ntrap print EXIT');
    expect(out, out).toContain('PROMPT p Road: full. A person accepted this change as built: plan.md is missing on purpose, and that is no finding.');
    expect(out).not.toContain('NOTE');
  });
  it('a note that was written says nothing', () => {
    const out = note('road_note() { :; }');
    expect(out, out).toContain('RC 0');
    expect(out).not.toContain('stopped');
  });
});

describe('a measurement does not read the system attributes file of git', () => {
  // The alias prints what git was started with.
  const SHOW = ['-c', 'alias.zshow=!echo nosystem=$GIT_ATTR_NOSYSTEM', 'zshow'];
  beforeEach(() => void execFileSync('git', ['init', '-q', '--bare', join(dir, 'fr.git')]));

  it('the workflow\'s git in its own repository', () => {
    writeFileSync(join(dir, 'fgit.sh'), `set -eu\n${FGIT}FR="$PWD/fr.git" ZFORGE_GH=gh\nfgit -c 'alias.zshow=!echo nosystem=$GIT_ATTR_NOSYSTEM' zshow\n`);
    expect(execFileSync('bash', [join(dir, 'fgit.sh')], { cwd: dir, encoding: 'utf8' })).toContain('nosystem=1');
  });
  it('the merge line\'s git', async () => {
    expect((await bareGit(join(dir, 'fr.git'))(SHOW)).stdout.toString()).toContain('nosystem=1');
  });
  it('a laptop\'s measurement, and its git passes it on', async () => {
    const real = gitRunner(join(dir, 'fr.git'));
    expect(await real(SHOW, { GIT_ATTR_NOSYSTEM: '1' })).toContain('nosystem=1');
    const seen: (string | undefined)[] = [];
    const spy: Git = async (args, extra) => {
      if (args.includes('--raw')) seen.push(extra?.['GIT_ATTR_NOSYSTEM']);
      if (args[0] === 'rev-parse') return `${dir}\n`;
      if (args.includes('log')) return args.some((a) => a.includes('plan.md')) ? '' : 'Zforge-Road: short\n';
      return 'x\n';
    };
    await readRoad(spy, { tip: 't', base: 'b', changeId: 'issue-1' }).catch(() => {});
    expect(seen).toEqual(['1']);
  });
});

describe('road_late', () => {
  const late = (knobs: string): string => bash('PR=4 ZFORGE_ROAD=normal EV=ev FACTS=\'{"asked":true}\'\nmkdir -p ev\ngate() { echo "gate $*"; }', `${knobs}\nroad_late`).out;
  it('tells the comment whether a plan is written', () => {
    expect(late('')).not.toContain('--planned');
    expect(late('echo p > ev/plan.md')).toContain('--planned');
  });
});

describe('the rendered steps', () => {
  const config = loadConfig(resolve('test/fixtures/zforge.valid.yaml'));
  const text = renderWorkflow({ ...config, aiReview: { ...config.aiReview, enabled: true } }, claudeCodeAdapter, { inlinePrelude: true });

  it('a failed read of the facts goes through facts_failed, and the deploy job is marked', () => {
    expect(text).toContain('|| { facts_failed; exit 1; }');
    expect(text).toContain('DEPLOY_JOB=1');
  });

  it('a change at the stop is looked at before main is merged in', () => {
    const at = text.indexOf('road_over || ROAD_RC');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(text.indexOf('branch_update || {'));
  });

  it('every link to the run log is one the shell fills in', () => {
    expect(text).not.toContain('${RUN_LOG}');
    expect(text).not.toContain('\\[run log]');
  });
});
