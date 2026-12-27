// The deploy job with the network limit on, run for real. The fake sudo runs everything as this same user, and the
// set-up step is stood in for (no accounts, rules or proxy): this proves the steps' own files, not any right.
import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PRELUDE_CORE, PRELUDE_LOADER } from '../src/ci/script.js';
import { agentRuns, command, ok } from './helpers/merge-line.js';
import { usePipelineBundle, EV, ISSUE, LABELED, pipeline, zforgeYaml } from './helpers/workflow-exec-pipeline.js';
import type { Obj } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const SUDO = `#!/bin/bash
while :; do case "$1" in -n | --preserve-env=*) shift ;; -u) shift 2 ;; --) shift; break ;; *) break ;; esac; done
case " $* " in *" net selfcheck "*) exit 0 ;; esac
case "$1" in env | sh | mkdir | tar) exec "$@" ;; esac
exit 0
`;

/** The limit on, with the set-up stood in for; each set-up and each install leaves a line in $NETLOG. */
function limited(name: string) {
  const on = pipeline(name, { yaml: `${zforgeYaml()}network: { mode: report, deps: [], tests: [] }\n` });
  writeFileSync(join(on.dir, 'bin/sudo'), SUDO, { mode: 0o755 });
  const log = join(on.dir, 'NETLOG');
  writeFileSync(log, '');
  const setUp = `echo setup >> "${log}" && mkdir -p "$NETD" && echo report > "$NETD/mode" && : > "$NETD/deps" && : > "$NETD/tests" && : > "$NETD/agent" && mkdir -p "$RUNNER_TEMP/home-zforge-code" "$RUNNER_TEMP/home-zforge-agent" && net_keep && echo ZFORGE_NET=on >> "$GITHUB_ENV"`;
  for (const job of Object.values(on.wf['jobs'] as Obj)) {
    for (const st of (job.steps ?? []) as Obj[]) {
      if (typeof st['run'] !== 'string') continue;
      // A call to the proxy that was refused, seen during the install.
      st['run'] = st['run']
        .replace(PRELUDE_LOADER, () => PRELUDE_CORE)
        .replaceAll('export PATH="$ZFORGE_TRUSTED_PATH"', `export PATH="${on.dir}/bin:$ZFORGE_TRUSTED_PATH"`)
        .replace(/\nnet_setup\n/, () => `\n${setUp}\n`)
        .replace('\nnet_begin deps\n', () => `\nnet_begin deps\necho install >> "${log}"\necho "2026-12-24T00:00:00Z deps refused example.com 443" >> "$NETD/proxy.log"\n`);
    }
  }
  return { on, netLog: (): string[] => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}

describe('pipeline with the network limit on', () => {
  it('deploys although the install reports into the tracked network.json, and records the install once', () => {
    const { on } = limited('net-on');
    const first = on.job('run', ISSUE);
    expect(first.rc, first.out).toBe(0);
    on.approve('spec');
    expect(on.job('run', LABELED).rc).toBe(0);
    on.approve('plan');
    const built = on.job('run', LABELED);
    expect(built.rc, built.out).toBe(0);
    on.approve('deploy');
    const dep = on.job('deploy', LABELED);
    expect(dep.rc, dep.out).toBe(0);
    expect(dep.out).not.toContain('the work tree differs from the verified commit');
    const rec = JSON.parse(on.remoteFile(`${EV}/network.json`)) as { runs: { stage: string; kind: string; refused: unknown[] }[] };
    const refused = (kind: string): unknown[] => rec.runs.filter((r) => r.stage === 'deploy' && r.kind === kind).map((r) => r.refused);
    expect(refused('deps')).toEqual([[{ host: 'example.com', count: 1 }]]);
    // Not counted again under the tests that run after it.
    expect(refused('tests').flat()).toEqual([]);
  }, 240_000);

  it('stops with a comment, and deploys nothing, when the system folders cannot be made writable again', () => {
    const { on } = limited('net-open-fails');
    ok(on.job('run', ISSUE));
    on.approve('spec');
    ok(on.job('run', LABELED));
    on.approve('plan');
    ok(on.job('run', LABELED));
    on.approve('deploy');
    // As on a runner where zforge mounted /usr, and the remount is refused.
    writeFileSync(join(on.dir, 'bin/sudo'), SUDO.replace('case "$1" in', () => 'case " $* " in *" remount,bind,rw "*) exit 1 ;; esac\ncase "$1" in'), { mode: 0o755 });
    writeFileSync(join(on.dir, 'MOUNTS'), 'x /usr ext4 ro 0 0\n');
    for (const st of (on.wf['jobs'] as Obj)['deploy'].steps as Obj[]) {
      if (typeof st['run'] !== 'string') continue;
      st['run'] = st['run'].replace('\nNET_MOUNTS=/proc/self/mounts\n', () => `\nNET_MOUNTS="${join(on.dir, 'MOUNTS')}"\n`)
        .replace('\nnet_resume\n', () => '\nnet_resume\n[ ! -d "$NETD" ] || echo /usr > "$NETD/system"\n');
    }
    const dep = on.job('deploy', LABELED);
    expect(dep.rc, dep.out).not.toBe(0);
    const said = (on.gh()['comments'] as string[]).join('\n');
    expect(said).toContain('the system folders of the runner could not be made ready for the deploy command');
    expect(said).toContain('Nothing was deployed.');
    expect(() => on.remoteFile(`${EV}/deploy.json`)).toThrow();
  }, 240_000);

  it('a /zforge merge run sets up no limit and installs nothing, and still enters the change in the line', () => {
    const { on, netLog } = limited('net-merge');
    // At a change that is not finished: one answer, no agent.
    ok(on.job('run', ISSUE));
    on.approve('spec');
    ok(on.job('run', LABELED));
    let before = netLog();
    expect(before).toContain('setup');
    const agents = agentRuns(on);
    const early = command(on, 1, '/zforge merge');
    ok(early.run);
    expect(early.run.out).toContain('a /zforge merge run at stage await-plan-approval');
    expect(netLog()).toEqual(before);
    expect(agentRuns(on)).toBe(agents);
    // At a finished one: it is merged.
    on.approve('plan');
    ok(on.job('run', LABELED));
    on.approve('deploy');
    ok(on.job('deploy', LABELED));
    before = netLog();
    const merge = command(on, 1, '/zforge merge');
    ok(merge.run);
    expect(netLog()).toEqual(before);
    expect(merge.line).toContain('issue-1: merged');
  }, 480_000);
});
