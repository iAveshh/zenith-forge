// The trusted copy of the CLI and config is writable by the user that runs untrusted code: tcli checks it before each
// call, and the loop takes a new copy after the baseline tests and the install run.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { renderWorkflow } from '../src/ci/workflow.js';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { getAdapter } from '../src/harness/index.js';
import { PRELUDE_CORE } from '../src/ci/script.js';
import { BEHIND, ZFORGE_YAML, bundle, scenario, useWorkflowExecBundle } from './helpers/workflow-exec.js';
import type { Obj } from './helpers/workflow-exec.js';

/** The shell function `name` of the prelude, as rendered. */
const fn = (name: string): string => {
  const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}\\n`, 'm').exec(PRELUDE_CORE);
  if (!m) throw new Error(`no function ${name}`);
  return m[0];
};

describe('tcli runs only the copy extract_trusted made', () => {
  /** Runs extract_trusted (git reads stubbed to files under src/), then `tamper`, then one tcli call. */
  const run = (tamper: string, before = ''): { rc: number; stdout: string; stderr: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'tcli-'));
    try {
      mkdirSync(join(dir, 'src/.zforge'), { recursive: true });
      mkdirSync(join(dir, 'rt'));
      writeFileSync(join(dir, 'src/.zforge/zforge.mjs'), "console.log('ran ' + process.argv.slice(2).join(' '));\n");
      writeFileSync(join(dir, 'src/zforge.yaml'), 'client: c\n');
      const script = `set -euo pipefail
TDIR="" TSUM="" BASE_SHA=base GITDIR="$PWD/git" WORKTREE="$PWD"
fresh_repo() { :; }
fetch_base() { :; }
fgit() { cat "src/\${3#*:}"; }
${fn('extract_trusted')}${fn('trusted_ok')}${fn('tcli')}${before}
extract_trusted || echo "extract failed" >&2
d="$TDIR"
[ -z "$d" ] || chmod 755 "$d"
${tamper}
rc=0
out="$(tcli hello)" || rc=$?
printf '%s' "$out"
exit "$rc"
`;
      const r = spawnSync('bash', ['-c', script], { cwd: dir, env: { ...process.env, RUNNER_TEMP: join(dir, 'rt') }, encoding: 'utf8' });
      return { rc: r.status ?? 99, stdout: r.stdout, stderr: r.stderr };
    } finally {
      spawnSync('chmod', ['-R', 'u+w', dir]);
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const REFUSED = '::error::the trusted copy of the zforge CLI or its config changed after it was made; the command was not run';
  const PLANT = 'rm -f "$d/zforge-trusted.mjs"; echo "console.log(\'planted\')" > "$d/zforge-trusted.mjs"';

  it('an unchanged copy runs', () => {
    expect(run(':')).toEqual({ rc: 0, stdout: 'ran hello', stderr: '' });
  });
  it.each([
    ['the CLI was changed', PLANT],
    ['the config was changed', 'rm -f "$d/zforge.yaml"; echo "client: x" > "$d/zforge.yaml"'],
    ['the CLI is missing', 'rm -f "$d/zforge-trusted.mjs"'],
    ['the config is missing', 'rm -f "$d/zforge.yaml"'],
    ['the folder is now a link to another one', `mkdir other; cp "$d/zforge.yaml" other/; ${PLANT.replaceAll('$d', 'other')}; mv "$d" was; ln -s "$PWD/other" "$d"`],
    ['no sum is held', 'TSUM=""'],
  ])('%s: refused with return 1 and nothing on stdout', (_name, tamper) => {
    const r = run(tamper);
    expect(r).toMatchObject({ rc: 1, stdout: '' });
    expect(r.stderr).toContain(REFUSED);
  });
  it('a copy changed while it was extracted is refused: the sum is of the git blob, not of the file', () => {
    const r = run(':', `chmod() { if [ "$1" = 0444 ]; then ${PLANT}; fi; command chmod "$@"; }`);
    expect(r).toMatchObject({ rc: 1, stdout: '' });
    expect(r.stderr).toContain(REFUSED);
  });
  it.each(['zforge.mjs', 'zforge.yaml'])('%s cannot be read from git: extract_trusted fails and nothing runs', (file) => {
    const r = run(':', `fgit() { case "$3" in *${file}) cat "src/\${3#*:}"; return 1 ;; esac; cat "src/\${3#*:}"; }`);
    expect(r).toMatchObject({ rc: 1, stdout: '' });
    expect(r.stderr).toContain('extract failed');
  });
});

describe('the loop takes a new copy after the repository\'s tests and install ran', () => {
  useWorkflowExecBundle();
  /** A tcli call right after `after` in the harness script: it shows what copy that point leaves behind. */
  const probe = (after: string) => (x: string): string => {
    expect(x).toContain(after);
    return x.replace(after, () => `${after}  tcli probe-here || true\n`);
  };
  /** From the first rewrite on, the CLI cannot be read from git. */
  const unreadable = (x: string): string => {
    const at = 'for i in 1 ';
    expect(x).toContain(at);
    return x.replace(at, () => `fgit() { if grep -q '^REWRITTEN ' "$LOG"; then case "$*" in "cat-file blob "*zforge.mjs) return 1 ;; esac; fi; case "\${1:-}" in fetch | ls-remote) net_try fgit_once "$@" ;; *) fgit_once "$@" ;; esac; }\n${at}`);
  };
  const BASELINE_CALL = '  if [ "$STAGE" = build ] && [ "$BASELINE_ON" = true ] && ! baseline; then\n    FAILED=1\n    break\n  fi\n';
  const AGENT = 'echo AGENT-LAUNCHED >> "$LOG"; cat "$FIXTURE"';
  const logOf = (file: string): string => readFileSync(file, 'utf8');
  const baseline = (name: string) => scenario(name, 'fake', AGENT, { STUB_PR: '42', STAGES: 'build,done', BASELINE: 'true', BASE_REWRITE: '1' }, {
    setup: `git switch -q -c zforge/issue-1 && mkdir -p zforge-evidence/issue-1 && echo '{"tier":"medium"}' > zforge-evidence/issue-1/meta.json && git add -A && git commit -qm evidence && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`,
  });
  const install = (name: string) => scenario(name, 'fake', AGENT, { STUB_PR: '42', STAGES: 'verify,verify,await-review', REAL_CLI: bundle, ZFORGE_TICKET_SIG: '', INSTALL_REWRITE: '1' }, { setup: BEHIND({ main: 'echo lib > lib.txt' }) });

  it('the baseline test run rewrites the copy: the planted CLI never runs, before the build agent or after', () => {
    const s = baseline('tc-baseline');
    expect(s.run('run', {}, probe(BASELINE_CALL)), s.out()).toBe(0);
    const log = logOf(s.log);
    expect(log).toContain('REWRITTEN ');
    expect(log).not.toContain('HIJACKED');
    expect(log).toContain('cli probe-here');
    expect(log.indexOf('AGENT-LAUNCHED')).toBeGreaterThan(log.indexOf('cli probe-here'));
  });
  it('no new copy after the baseline tests: the run stops with a comment and the agent is not started', () => {
    const s = baseline('tc-baseline-unreadable');
    expect(s.run('run', {}, unreadable)).not.toBe(0);
    const log = logOf(s.log);
    expect(log).toContain("zforge stopped: it could not prepare its own tool after the first tests.");
    expect(log).not.toContain('AGENT-LAUNCHED');
    expect(log).not.toContain('HIJACKED');
  });
  it('the install after an update merge rewrites the copy: the planted CLI never runs', () => {
    const s = install('tc-install');
    const call = 'if trusted_tests install; then';
    const after = (x: string): string => {
      const line = x.split('\n').find((l) => l.includes(call))!;
      // The whole `if ... fi` block around the install: probe after it.
      const from = x.indexOf(line);
      const to = x.indexOf('\n  fi\n', from) + '\n  fi\n'.length;
      return probe(x.slice(from, to))(x);
    };
    expect(s.run('run', {}, after), s.out()).toBe(0);
    const log = logOf(s.log);
    expect(log).toContain('REWRITTEN ');
    expect(log).not.toContain('HIJACKED');
    expect(log).toContain('cli probe-here');
  });
  it('no new copy after the install: the run fails and the agent is not started again', () => {
    const s = install('tc-install-unreadable');
    expect(s.run('run', {}, unreadable)).not.toBe(0);
    const log = logOf(s.log);
    expect(s.out()).toContain('::error::no new trusted CLI copy after stack.installCommand');
    expect(log).not.toContain('AGENT-LAUNCHED');
    expect(log).not.toContain('HIJACKED');
  });

  const withFormat = (y: string): string => {
    expect(y).toContain('testCommand: npm test\n');
    return y.replace('testCommand: npm test\n', 'testCommand: npm test\n  formatCommand: node fmt.js\n');
  };
  const formatConfig = (): Obj => {
    const c = parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj;
    return zforgeConfigSchema.parse({ ...c, stack: { ...c['stack'], formatCommand: 'node fmt.js' }, aiReview: { enabled: false } });
  };
  const format = (name: string) => scenario(name, 'fake', AGENT, { STUB_PR: '42', STAGES: 'verify,await-review', FORMAT_REWRITE: '1' }, {
    preBranch: true, yaml: (y) => withFormat(y), wf: parse(renderWorkflow(formatConfig() as never, getAdapter('claude-code'))) as Obj,
  });

  it('the format command rewrites the copy: the trusted tests still run, with a new copy', () => {
    const s = format('tc-format');
    expect(s.run('run'), s.out()).toBe(0);
    const log = logOf(s.log);
    expect(log).toContain('REWRITTEN ');
    expect(log).not.toContain('HIJACKED');
    expect(log.indexOf('cli run-tests')).toBeGreaterThan(log.indexOf('REWRITTEN '));
  });
  it('no new copy after the format command: as a failed test run, nothing is verified', () => {
    const s = format('tc-format-unreadable');
    s.run('run', {}, unreadable);
    const log = logOf(s.log);
    expect(log).toContain('REWRITTEN ');
    expect(log).not.toContain('cli run-tests');
    expect(s.out()).toContain('::warning::tests failed or produced no result');
    const messages = spawnSync('git', [`--git-dir=${s.origin}`, 'log', '--format=%B', 'zforge/issue-1'], { encoding: 'utf8' }).stdout;
    expect(messages).toContain('zforge: evidence for issue-1 (verify)');
    expect(messages).not.toMatch(/^Zforge-Verified-Code: [0-9a-f]{64}$/m);
  });
  it('a local run\'s trusted tests also get a new copy after the format step', () => {
    const script = renderWorkflow(formatConfig() as never, getAdapter('claude-code'), { inlinePrelude: true } as never);
    const local = script.slice(script.indexOf('local_stage() {'), script.indexOf('local_persist "$stage" "$RTIP"', script.indexOf('local_stage() {')));
    expect(local).toContain('trusted_format');
    expect(local).toMatch(/\n *extract_trusted \|\| :\n *if ! trusted_tests; then/);
  });
});
