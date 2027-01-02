// The lint and type checks with the network limit on, run for real. As in workflow-exec-pipeline-net.test.ts the fake sudo
// runs everything as this same user and the set-up is stood in for: this proves the steps' own shell, not any right.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PRELUDE_CORE, PRELUDE_LOADER } from '../src/ci/script.js';
import { checked, deployed, lintRuns, ok, record, stages, BAD, REPAIR } from './helpers/checks.js';
import { EV, LABELED, toVerified, usePipelineBundle, type Obj } from './helpers/workflow-exec-pipeline.js';

// RUNNER_TEMP may not lie below /tmp, which each command of the checks covers with a folder of its own. The helper makes
// its folders below tmpdir(), so TMPDIR moves before its set-up.
let outsideTmp = '';
beforeAll(() => {
  vi.stubEnv('TMPDIR', (outsideTmp = mkdtempSync(join(homedir(), '.zforge-test-'))));
});
usePipelineBundle();
afterAll(() => {
  vi.unstubAllEnvs();
  // Runs before the helper's own clean-up (hooks after a test run last first), and the jobs leave read-only folders.
  spawnSync('chmod', ['-R', 'u+rwX', outsideTmp]);
  rmSync(outsideTmp, { recursive: true, force: true });
});

const SUDO = `#!/bin/bash
while :; do case "$1" in -n | --preserve-env=*) shift ;; -u) shift 2 ;; --) shift; break ;; *) break ;; esac; done
case " $* " in *" net selfcheck "*) exit 0 ;; esac
# A command of the checks: its namespace counts as set up, and the command runs as this user.
if [ "$1" = unshare ]; then for a; do case "$a" in */ready) : > "$a" ;; esac; done; while [ "$1" != env ]; do shift; done; exec "$@"; fi
case "$1" in env | sh | mkdir | tar) exec "$@" ;; esac
exit 0
`;

describe('the lint and type checks in the workflow with the network limit on', () => {
  it('run as the code account under the list of the tests, and their refused calls are recorded', () => {
    const p = checked('checks-net', { yaml: (t) => `${t}network: { mode: report, deps: [], tests: [] }\n` });
    writeFileSync(join(p.dir, 'bin/sudo'), SUDO, { mode: 0o755 });
    const log = join(p.dir, 'NETLOG');
    writeFileSync(log, '');
    const setUp = `mkdir -p "$NETD" && echo report > "$NETD/mode" && : > "$NETD/deps" && : > "$NETD/tests" && : > "$NETD/agent" && mkdir -p "$RUNNER_TEMP/home-zforge-code" "$RUNNER_TEMP/home-zforge-agent" && net_keep && echo ZFORGE_NET=on >> "$GITHUB_ENV"`;
    for (const job of Object.values(p.wf['jobs'] as Obj)) {
      for (const st of (job.steps ?? []) as Obj[]) {
        if (typeof st['run'] !== 'string') continue;
        st['run'] = st['run']
          .replace(PRELUDE_LOADER, () => PRELUDE_CORE)
          .replaceAll('export PATH="$ZFORGE_TRUSTED_PATH"', `export PATH="${p.dir}/bin:$ZFORGE_TRUSTED_PATH"`)
          .replace(/\nnet_setup\n/, () => `\n${setUp}\n`)
          // A call to the proxy that was refused, seen during the checks; and the list in force then.
          .replace('\n  net_begin checks\n', () => `\n  net_begin checks\n  cat "$NETD/list.json" >> "${log}"\n  echo "2026-12-24T00:00:00Z checks refused example.com 443" >> "$NETD/proxy.log"\n`);
      }
    }
    const built = ok(toVerified(p, { ...BAD, AGENT_DO_AT: 'ai-fix', AGENT_DO: REPAIR }));
    expect(stages(built.out), built.out).toEqual(['build', 'checks-fix', 'verify', 'deploy']);
    expect(record(p).parts.lint).toMatchObject({ state: 'passed', repaired: 1 });
    expect(lintRuns(p)).toBe(3);
    expect(readFileSync(log, 'utf8')).toContain('"phase":"checks"');
    const net = JSON.parse(p.remoteFile(`${EV}/network.json`)) as { runs: { kind: string; refused: { host: string }[] }[] };
    expect(net.runs.filter((r) => r.kind === 'checks').flatMap((r) => r.refused.map((x) => x.host))).toContain('example.com');
    p.approve('deploy');
    ok(p.job('deploy', LABELED));
    expect(deployed(p)).toBe(true);
  }, 600_000);
});
