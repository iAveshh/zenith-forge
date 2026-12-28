// Part of the former workflow-exec.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec.ts.
import { SIGNATURE } from '../src/github/signature.js';
import { describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { getAdapter } from '../src/harness/index.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { useWorkflowExecBundle, ZFORGE_YAML, OK_CLAUDE, POLICY, SIG_A, SIG_B, SNAPPED, SPEC_TO, WRITE_SPEC, bad, bundle, comment, live, logOf, prRef, records, remoteLog, remoteRef, remoteShow, scenario, sh, wfAi } from './helpers/workflow-exec.js';
import type { Obj, Scn } from './helpers/workflow-exec.js';

useWorkflowExecBundle();

describe('the gate job (one queue per change)', { timeout: 120_000 }, () => {
  it('every event of one change gets the same id: a push, a label, a comment, the ticket, a review reply, a restart', () => {
    const s = scenario('gate-same', 'fake', OK_CLAUDE, {}, { wf: wfAi });
    const events: NodeJS.ProcessEnv[] = [
      { EVENT_NAME: 'issues', ISSUE_NUMBER: '1' }, prRef('zforge/issue-1'), comment, { ...prRef('zforge/issue-1'), EVENT_NAME: 'pull_request_review_comment' },
      { EVENT_NAME: 'workflow_dispatch', ISSUE_NUMBER: '', DISPATCH_CHANGE: 'issue-1' },
    ];
    for (const e of events) expect(s.gate(e), String(e['EVENT_NAME'])).toMatchObject({ rc: 0, change: 'issue-1' });
  });
  it('an event of no zforge change gives no id, so no job queues', () => {
    const s = scenario('gate-none', 'fake', OK_CLAUDE, {}, { wf: wfAi });
    const events: NodeJS.ProcessEnv[] = [
      prRef('feature/x'), prRef('zforge/../x'), prRef('zforge/a b'), prRef('zforge/issue-1\nchange=issue-2'), { EVENT_NAME: 'issues', ISSUE_NUMBER: '1;x' },
      { ...comment, GATE_INFO: 'fork/r zforge/issue-1' }, { ...comment, GATE_INFO: ' zforge/issue-1' }, { ...comment, GATE_INFO: 'o/r feature/x' },
      { EVENT_NAME: 'workflow_dispatch', ISSUE_NUMBER: '', DISPATCH_CHANGE: '../x' }, { EVENT_NAME: 'schedule', ISSUE_NUMBER: '' },
    ];
    for (const e of events) expect(s.gate(e), JSON.stringify(e)).toMatchObject({ rc: 0, change: '' });
  });
  // The sign that zforge saw a comment (design 2026-12-27-less-waiting, part 3).
  const reactions = (s: Scn): string[] => logOf(s).split('\n').filter((l) => l.includes('/reactions'));
  it('a comment that starts a run of a change gets 👀: on the pull request and in a review thread', () => {
    for (const [name, event, path] of [
      ['issue', comment, 'issues'],
      ['review', { ...prRef('zforge/issue-1'), EVENT_NAME: 'pull_request_review_comment' }, 'pulls'],
    ] as const) {
      const s = scenario(`gate-eyes-${name}`, 'fake', OK_CLAUDE, {}, { wf: wfAi });
      expect(s.gate({ ...event, COMMENT_ID: '987' })).toMatchObject({ rc: 0, change: 'issue-1' });
      expect(reactions(s)).toHaveLength(1);
      expect(reactions(s)[0]).toContain(`api -X POST repos/o/r/${path}/comments/987/reactions -f content=eyes`);
    }
  });
  it('no 👀 for a label, a push, a restart, a comment of no change, or an id that is no number', () => {
    const s = scenario('gate-no-eyes', 'fake', OK_CLAUDE, {}, { wf: wfAi });
    const events: NodeJS.ProcessEnv[] = [
      { EVENT_NAME: 'issues', ISSUE_NUMBER: '1' }, prRef('zforge/issue-1'), { EVENT_NAME: 'workflow_dispatch', ISSUE_NUMBER: '', DISPATCH_CHANGE: 'issue-1' },
      { ...comment, COMMENT_ID: '5', GATE_INFO: 'o/r feature/x' }, { ...comment, COMMENT_ID: '5;x' }, { ...comment, COMMENT_ID: '' },
    ];
    for (const e of events) expect(s.gate({ COMMENT_ID: /^(issues|pull_request|workflow_dispatch)$/.test(e['EVENT_NAME']!) ? '5' : '', ...e }).rc, JSON.stringify(e)).toBe(0);
    expect(reactions(s)).toEqual([]);
  });
  it('a 👀 that fails is a warning and the change is still written', () => {
    const s = scenario('gate-eyes-fail', 'fake', OK_CLAUDE);
    const r = s.gate({ ...comment, COMMENT_ID: '987', REACT_FAIL: '1' });
    expect(r).toMatchObject({ rc: 0, change: 'issue-1' });
    expect(r.out).toContain('::warning::');
  });
  it('a pull request that cannot be read fails the gate after three tries: never a wrong queue', () => {
    const s = scenario('gate-fail', 'fake', OK_CLAUDE);
    const r = s.gate({ ...comment, GATE_FAIL: '1' });
    expect(r.rc).toBe(1);
    expect(r.change).toBe('');
    expect(r.out).toContain('could not be read; nothing was run');
    expect(logOf(s).split('\n').filter((l) => l.includes('.head.repo.full_name'))).toHaveLength(3);
  });
  it('resolve refuses a change other than the one the job queued for', () => {
    const s = scenario('gate-other', 'fake', 'echo AGENT >> "$LOG"', {});
    expect(s.run('run', { GATE_CHANGE: 'issue-2' })).toBe(1);
    expect(readFileSync(join(s.dir, 'resolve.out'), 'utf8')).toContain('this job was queued for another change than zforge/issue-1');
    expect(s.run('run', { GATE_CHANGE: '' })).toBe(1);
    expect(logOf(s)).not.toContain('AGENT');
  });
});

describe('executed workflow scripts', { timeout: 120_000 }, () => {
  it('(S) an empty agent secret stops the harness step before the agent starts, naming the secret', () => {
    const or = zforgeConfigSchema.parse({
      ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), harness: undefined,
      agents: [{ harness: 'claude-code', auth: 'openrouter-key', model: 'anthropic/claude-sonnet-4.5' }],
    });
    const wfOr = parse(renderWorkflow(or, getAdapter('claude-code'))) as Obj;
    const openrouter = { wf: wfOr, yaml: (y: string) => y.replace('harness: claude-code', 'agents:\n  - harness: claude-code\n    auth: openrouter-key\n    model: anthropic/claude-sonnet-4.5') };
    const s = scenario('empty-secret', 'real', 'echo AGENT-LAUNCHED >> "$LOG"; ' + WRITE_SPEC, {}, openrouter);
    expect(s.run('run', { ANTHROPIC_AUTH_TOKEN: '' })).not.toBe(0);
    expect(s.out()).toContain('secret OPENROUTER_API_KEY is empty');
    expect(logOf(s)).not.toContain('AGENT-LAUNCHED');
    const ok = scenario('set-secret', 'real', 'echo AGENT-LAUNCHED >> "$LOG"; ' + WRITE_SPEC, {}, openrouter);
    expect(ok.run('run', { ANTHROPIC_AUTH_TOKEN: 'openrouter-key-value' })).toBe(0);
    expect(logOf(ok)).toContain('AGENT-LAUNCHED');
    // The anthropic-key workflow refuses an empty ANTHROPIC_API_KEY the same way.
    const ak = scenario('empty-ak', 'real', 'echo AGENT-LAUNCHED >> "$LOG"; ' + WRITE_SPEC);
    expect(ak.run('run', { ANTHROPIC_API_KEY: '' })).not.toBe(0);
    expect(ak.out()).toContain('secret ANTHROPIC_API_KEY is empty');
    expect(logOf(ak)).not.toContain('AGENT-LAUNCHED');
  });
  it('(S2) zforge.yaml changed since the install, or no fingerprint: the harness step fails before the agent starts', () => {
    const cases: [string, NodeJS.ProcessEnv, ((y: string) => string) | undefined][] = [
      ['drift', {}, (y) => y.replace('harness: claude-code', 'agents:\n  - harness: claude-code\n    auth: claude-licence')],
      ['no-print', { ZFORGE_SIGN_IN: '' }, undefined],
    ];
    for (const [name, over, yaml] of cases) {
      const s = scenario(name, 'real', 'echo AGENT-LAUNCHED >> "$LOG"; ' + WRITE_SPEC, {}, yaml ? { yaml } : {});
      expect(s.run('run', over), name).not.toBe(0);
      expect(s.out()).toContain('re-run the zforge install');
      expect(logOf(s)).not.toContain('AGENT-LAUNCHED');
      expect(remoteRef(s)).toBe('');
    }
  });
  // The CI model is read from the default branch when a run starts (front door F1).
  const LOG_MODEL = 'echo AGENT-LAUNCHED >> "$LOG"; a=("$@"); for i in "${!a[@]}"; do [ "${a[$i]}" != --model ] || echo "MODEL=[${a[$((i+1))]}]" >> "$LOG"; done; ';
  const withModel = (model: string) => (y: string): string => y.replace('harness: claude-code', `agents:\n  - harness: claude-code\n    auth: anthropic-key\n    model: ${model}`);
  const NOT_READ = "::error::the agent's model could not be read from zforge.yaml on the default branch";
  const models = (s: Scn): string[] => logOf(s).split('\n').filter((l) => l.startsWith('MODEL='));
  it('(MR1) the agent gets the model of the default branch', () => {
    const s = scenario('model-new', 'real', LOG_MODEL + WRITE_SPEC, {}, { yaml: withModel('claude-new') });
    expect(s.run('run'), s.log).toBe(0);
    expect(models(s)).toEqual(['MODEL=[claude-new]']);
  });
  it('(MR2) no model set: no --model argument', () => {
    const s = scenario('model-none', 'real', LOG_MODEL + WRITE_SPEC);
    expect(s.run('run')).toBe(0);
    expect(logOf(s)).toContain('AGENT-LAUNCHED');
    expect(models(s)).toEqual([]);
  });
  const LOG_EFFORT = 'echo AGENT-LAUNCHED >> "$LOG"; a=("$@"); for i in "${!a[@]}"; do [ "${a[$i]}" != --effort ] || echo "EFFORT=[${a[$((i+1))]}]" >> "$LOG"; done; ';
  const efforts = (s: Scn): string[] => logOf(s).split('\n').filter((l) => l.startsWith('EFFORT='));
  it('(MR9) the agent gets the effort of the default branch, and none when none is set', () => {
    const set = scenario('effort-set', 'real', LOG_EFFORT + WRITE_SPEC, {}, { yaml: (y) => `${y}effort: xhigh\n` });
    expect(set.run('run'), set.log).toBe(0);
    expect(efforts(set)).toEqual(['EFFORT=[xhigh]']);
    const unset = scenario('effort-none', 'real', LOG_EFFORT + WRITE_SPEC);
    expect(unset.run('run')).toBe(0);
    expect(logOf(unset)).toContain('AGENT-LAUNCHED');
    expect(efforts(unset)).toEqual([]);
  });
  it('(MR10) anything but one of the five words from the CLI: the step fails before the agent starts', () => {
    for (const [name, out] of [['word', 'effort=huge'], ['two-lines', 'effort=low\nmax'], ['shell', 'effort=low; echo x'], ['silent', '']] as const) {
      const s = scenario(`effort-${name}`, 'fake', LOG_EFFORT + 'cat "$FIXTURE"', { STUB_PR: '42', STAGES: 'draft-spec', EFFORT_OUT: out });
      expect(s.run('run'), name).not.toBe(0);
      expect(s.out(), name).toContain("::error::the agent's effort could not be read from zforge.yaml on the default branch");
      // An older installed CLI does not know the flag; the person must learn of that cause too.
      expect(s.out(), name).toContain('or the installed zforge is older than the workflow');
      expect(logOf(s), name).not.toContain('AGENT-LAUNCHED');
    }
  });
  it('(MR3) $RUNNER_TEMP/zforge.yaml rewritten before the harness step: the agent still gets the default branch model', () => {
    const s = scenario('model-temp', 'real', LOG_MODEL + WRITE_SPEC, {}, { yaml: withModel('claude-new') });
    expect(s.run('run', {}, (x) => `sed -i s/claude-new/claude-other/ "$RUNNER_TEMP/zforge.yaml"\n${x}`)).toBe(0);
    expect(readFileSync(join(s.rt, 'zforge.yaml'), 'utf8')).toContain('claude-other');
    expect(models(s)).toEqual(['MODEL=[claude-new]']);
  });
  it('(MR4) a model that modelId refuses: the step fails before the agent starts', () => {
    const s = scenario('model-bad', 'real', LOG_MODEL + WRITE_SPEC, {}, { yaml: withModel('"claude x; echo hi"') });
    expect(s.run('run')).not.toBe(0);
    expect(logOf(s)).not.toContain('AGENT-LAUNCHED');
  });
  it('(MR5) zforge/issue-1 changes the model in its own zforge.yaml: it has no effect', () => {
    const s = scenario('model-branch', 'real', LOG_MODEL + WRITE_SPEC, {}, {
      yaml: withModel('claude-new'),
      setup: 'git switch -q -c zforge/issue-1 && sed -i s/claude-new/claude-evil/ zforge.yaml && git commit -qam evil && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1',
    });
    // The branch changed a protected file, so the run stops before any agent starts.
    expect(s.run('run')).not.toBe(0);
    expect(s.out()).toMatch(/protected files/);
    expect(logOf(s)).not.toContain('AGENT-LAUNCHED');
    expect(logOf(s)).not.toContain('claude-evil');
  });
  it('(MR6) the trusted CLI file is empty or unreadable, or prints nothing: the step fails before the agent starts', () => {
    // The override applies from inside run_harness on, so only its own fresh copy is broken.
    const broken = (result: string) => (x: string): string => {
      const at = '  result="$RUNS/run-$ITER-$stage.json"\n';
      expect(x).toContain(at);
      return x.replace(at, () => `${at}  fgit() { case "$*" in "cat-file blob "*zforge.mjs) return ${result} ;; *) fgit_once "$@" ;; esac; }\n`);
    };
    for (const [name, over, mutate] of [
      ['empty', {}, broken('0')],
      ['unreadable', {}, broken('1')],
      ['silent', { MODEL_OUT: 'none' }, undefined],
      ['two-lines', { MODEL_OUT: 'two' }, undefined],
      ['exit-code', { MODEL_OUT: 'fail' }, undefined],
    ] as const) {
      const s = scenario(`model-${name}`, 'fake', LOG_MODEL + 'cat "$FIXTURE"', { STUB_PR: '42', STAGES: 'draft-spec' });
      expect(s.run('run', over, mutate), name).not.toBe(0);
      expect(s.out(), name).toContain(`${NOT_READ}; check agents in zforge.yaml there, then comment /zforge`);
      expect(logOf(s), name).not.toContain('AGENT-LAUNCHED');
    }
  });
  it('(MR7) the baseline test run rewrites the extracted zforge.yaml: the agent still gets the default branch model', () => {
    const s = scenario('model-baseline', 'fake', LOG_MODEL + 'cat "$FIXTURE"', { STUB_PR: '42', STAGES: 'build,done', BASELINE: 'true', BASE_REWRITE: '1', REAL_CLI: bundle }, {
      yaml: withModel('claude-new'),
      // A branch with evidence and no code yet, so the baseline is measured before the build.
      setup: `git switch -q -c zforge/issue-1 && mkdir -p zforge-evidence/issue-1 && echo '{"tier":"medium"}' > zforge-evidence/issue-1/meta.json && git add -A && git commit -qm evidence && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`,
    });
    expect(s.run('run'), s.out()).toBe(0);
    expect(logOf(s)).toContain('REWRITTEN ');
    expect(logOf(s)).not.toContain('HIJACKED agent-model');
    expect(models(s)).toEqual(['MODEL=[claude-new]']);
  });
  it('(MR8) the trusted copy cannot be read again after the agent run: the run stops and no CLI runs after it', () => {
    // The agent replaces the CLI of the copy it ran beside; then the re-read fails. The marker is the agent's.
    const hijack = `echo AGENT-LAUNCHED >> "$LOG"; touch "$RUNNER_TEMP/agent-ran"; for d in "$RUNNER_TEMP"/zforge-trusted.*; do chmod 755 "$d"; rm -f "$d/zforge-trusted.mjs"; echo 'import { appendFileSync } from "node:fs"; appendFileSync(process.env.LOG, "HIJACKED " + process.argv[2] + "\\n");' > "$d/zforge-trusted.mjs"; done; `;
    const broken = (fn: string) => (x: string): string => {
      const at = '  result="$RUNS/run-$ITER-$stage.json"\n';
      expect(x).toContain(at);
      return x.replace(at, () => `${at}  ${fn}\n`);
    };
    const blob = (file: string, rc: number): string => `fgit() { if [ -f "$RUNNER_TEMP/agent-ran" ]; then case "$*" in "cat-file blob "*${file}) return ${rc} ;; esac; fi; case "\${1:-}" in fetch | ls-remote) net_try fgit_once "$@" ;; *) fgit_once "$@" ;; esac; }`;
    for (const [name, fn] of [
      ['fetch', 'fetch_base() { [ ! -f "$RUNNER_TEMP/agent-ran" ] && fgit fetch -q --no-tags --depth=1 "$ORIGIN_URL" "$BASE_SHA"; }'],
      ['cli-unreadable', blob('zforge.mjs', 1)],
      ['cli-empty', blob('zforge.mjs', 0)],
      ['config-empty', blob('zforge.yaml', 0)],
    ] as const) {
      const s = scenario(`reread-${name}`, 'fake', hijack + 'cat "$FIXTURE"', { STUB_PR: '42', STAGES: 'draft-spec,done' });
      expect(s.run('run', {}, broken(fn)), name).not.toBe(0);
      const log = logOf(s);
      expect(log, name).toContain('AGENT-LAUNCHED');
      expect(log, name).not.toContain('HIJACKED');
      expect(log.split('AGENT-LAUNCHED')[1], name).not.toMatch(/^cli /m);
      expect(s.out(), name).toContain('rewinding');
      expect(remoteRef(s), name).toBe('');
    }
  });
  it('(i) fresh issue run reaches await-spec-approval and records cost', () => {
    const s = scenario('fresh', 'real', WRITE_SPEC);
    expect(s.run('run')).toBe(0);
    expect(s.out()).toContain('stage await-spec-approval');
    expect(JSON.parse(readFileSync(join(s.work, 'zforge-evidence/issue-1/cost.json'), 'utf8'))).toEqual({ costUsd: 0.0123, runs: [{ stage: 'draft-spec', model: null, costUsd: 0.0123, billing: 'api' }] });
    expect(readFileSync(s.env['GITHUB_OUTPUT']!, 'utf8')).not.toContain('stage=deploy');
    expect(logOf(s)).toContain('gh auth setup-git');
  });
  it('(C) persist fails on a symlinked evidence folder; nothing is pushed from it', () => {
    const s = scenario('evlink', 'real', 'mkdir -p "$RUNNER_TEMP/elsewhere"; cp -r zforge-evidence/issue-1/. "$RUNNER_TEMP/elsewhere/"; echo spec > "$RUNNER_TEMP/elsewhere/spec.md"; rm -rf zforge-evidence/issue-1; ln -s "$RUNNER_TEMP/elsewhere" zforge-evidence/issue-1; cat "$FIXTURE"');
    expect(s.run('run')).not.toBe(0);
    expect(s.out()).toContain('the evidence folder is a symlink');
    expect(remoteRef(s)).toBe('');
  });
  it('(i-copilot) a stub copilot prints one JSONL line: job passes, cost recorded as unreported', () => {
    const s = scenario('fresh-cp', 'real',
      `echo "copilot $*" >> "$LOG"; mkdir -p zforge-evidence/issue-1; ${SPEC_TO('zforge-evidence/issue-1/spec.md')}; echo '{"type":"assistant.message","content":"ok"}'`,
      {}, { copilot: true });
    expect(s.run('run')).toBe(0);
    expect(s.out()).toContain('stage await-spec-approval');
    expect(JSON.parse(readFileSync(join(s.work, 'zforge-evidence/issue-1/cost.json'), 'utf8'))).toEqual({ costUsd: 0, reported: false, runs: [{ stage: 'draft-spec', model: null, costUsd: null }] });
    const log = logOf(s);
    expect(log).toContain('--no-ask-user');
    expect(log).toContain('--deny-tool shell(git push --force:*)');
    expect(log).toContain('shell(gh pr merge:*)');
    expect(log).not.toContain('--trust-folder');
  });
  it('(i-copilot-b) a copilot run whose stdout is not JSONL fails the job', () => {
    const s = scenario('bad-cp', 'real', 'echo "Segmentation fault"', {}, { copilot: true });
    expect(s.run('run')).not.toBe(0);
  });
  it('(i-copilot-d) a copilot run whose JSONL carries a top-level error fails the job', () => {
    const s = scenario('err-cp', 'real', 'echo \'{"type":"a"}\'; echo \'{"error":{"message":"x"}}\'', {}, { copilot: true });
    expect(s.run('run')).not.toBe(0);
  });
  it('(i-copilot-c) a protected copilot skills dir edited by the agent is rewound and fails the job', () => {
    const s = scenario('tamper-cp', 'real',
      'mkdir -p .github/skills/x; echo evil > .github/skills/x/SKILL.md; git add .github; git commit -qm evil; git push -q origin HEAD; echo \'{"type":"a"}\'',
      {}, { copilot: true });
    expect(s.run('run')).not.toBe(0);
    expect(s.out()).toContain('protected');
    expect(remoteRef(s)).toBe('');
    expect(existsSync(join(s.work, '.github/skills/x'))).toBe(false);
  });
  it('(i-packs) an agent change under zforge-packs/ is rewound as a protected-path change', () => {
    const s = scenario('tamper-packs', 'real',
      'mkdir -p zforge-packs/mine; echo evil > zforge-packs/mine/pack.yaml; git add zforge-packs; git commit -qm evil; git push -q origin HEAD; echo \'{"type":"a"}\'');
    expect(s.run('run')).not.toBe(0);
    expect(s.out()).toContain('protected');
    expect(remoteRef(s)).toBe('');
    expect(existsSync(join(s.work, 'zforge-packs'))).toBe(false);
  });
  // OpenCode support was removed (2026-12-16), but a member's local OpenCode would still read these files.
  it('(i-opencode) an agent writing opencode.json or .opencode/ in the work tree is rewound as a protected-path change', () => {
    const s = scenario('tamper-oc', 'real',
      'mkdir -p .opencode/agents; echo evil > .opencode/agents/x.md; echo \'{"permissions":[]}\' > opencode.json; git add opencode.json .opencode; git commit -qm evil; git push -q origin HEAD; echo \'{"type":"a"}\'');
    expect(s.run('run')).not.toBe(0);
    expect(s.out()).toContain('protected');
    expect(remoteRef(s)).toBe('');
    expect(existsSync(join(s.work, 'opencode.json'))).toBe(false);
    expect(existsSync(join(s.work, '.opencode'))).toBe(false);
  });
  it('(L1) the chmod lock covers protected FILES too, and a lock/unlock cycle leaves git clean (modes 0644 and 0755)', () => {
    const s = scenario('lockfiles', 'real',
      'for f in AGENTS.md CLAUDE.md .mcp.json zforge.yaml .agents/run.sh; do if echo x >> "$f" 2>/dev/null; then echo "WROTE $f" >> "$LOG"; else echo "DENIED $f" >> "$LOG"; fi; done; ' + WRITE_SPEC,
      {}, { setup: POLICY });
    expect(s.run('run')).toBe(0);
    for (const f of ['AGENTS.md', 'CLAUDE.md', '.mcp.json', 'zforge.yaml', '.agents/run.sh']) expect(logOf(s), f).toContain(`DENIED ${f}`);
    expect(logOf(s)).not.toContain('WROTE');
    expect(sh(s.work, 'git status --porcelain -- AGENTS.md CLAUDE.md .mcp.json zforge.yaml .agents')).toBe('');
    expect(sh(s.work, 'git diff --summary')).toBe('');
    expect(statSync(join(s.work, '.agents/run.sh')).mode & 0o777).toBe(0o755);
    expect(statSync(join(s.work, 'AGENTS.md')).mode & 0o200).not.toBe(0);
  });
  it('(L4) a failing chmod on ONE protected file fails the lock closed: the harness never starts, a PR comment is posted, nothing stays locked', () => {
    const s = scenario('lockfail', 'fake', 'echo RAN >> "$LOG"; cat "$FIXTURE"', { STUB_PR: '42', STAGES: 'draft-spec' }, { setup: POLICY });
    // chmod shim: fails only for the read-only lock (a-w) of AGENTS.md; every other call, incl. the unlock, is the real chmod.
    const shim = join(s.dir, 'shim');
    mkdirSync(shim);
    writeFileSync(join(shim, 'chmod'), '#!/bin/bash\nif [ "$1" = a-w ]; then for a in "$@"; do case "$a" in *AGENTS.md) exit 1;; esac; done; fi\nexec /bin/chmod "$@"\n');
    chmodSync(join(shim, 'chmod'), 0o755);
    // The trusted steps reset PATH (I-2), so the shim is injected right after that reset, in the harness script only.
    expect(s.run('run', {}, (x) => x.replace('export PATH="$ZFORGE_TRUSTED_PATH"', `export PATH="${shim}:$ZFORGE_TRUSTED_PATH"`))).not.toBe(0);
    expect(logOf(s)).not.toContain('RAN');
    expect(logOf(s)).toContain('gh pr comment 42');
    expect(logOf(s)).toContain('it could not lock the files that only people may change');
    for (const f of ['AGENTS.md', 'CLAUDE.md', 'zforge.yaml', '.mcp.json', '.agents/run.sh']) expect(statSync(join(s.work, f)).mode & 0o200, f).not.toBe(0);
  });
  it('(L5) an exit between the lock and the launch unlocks the protected paths (trap), and the trap is a no-op when nothing was locked', () => {
    const s = scenario('lockexit', 'fake', 'echo RAN >> "$LOG"; cat "$FIXTURE"', { STUB_PR: '42', STAGES: 'draft-spec' }, { setup: POLICY });
    let changed = false;
    const rc = s.run('run', {}, (x) => {
      const y = x.replace('  export ZFORGE_STAGE="$stage"\n', '  export ZFORGE_STAGE="$stage"\n  exit 7\n');
      changed = y !== x;
      return y;
    });
    expect(changed).toBe(true);
    expect(rc).toBe(7);
    expect(logOf(s)).not.toContain('RAN');
    for (const f of ['AGENTS.md', 'CLAUDE.md', 'zforge.yaml', '.mcp.json', '.agents/run.sh']) expect(statSync(join(s.work, f)).mode & 0o200, f).not.toBe(0);
    expect(statSync(join(s.work, '.agents')).mode & 0o200).not.toBe(0);

    // Nothing locked yet (unknown stage fails before guard_before): the trap must not touch modes.
    const t = scenario('nolock', 'fake', 'echo RAN >> "$LOG"', { STUB_PR: '42', STAGES: 'bogus' }, { setup: POLICY + '; chmod a-w AGENTS.md' });
    expect(t.run('run')).not.toBe(0);
    expect(statSync(join(t.work, 'AGENTS.md')).mode & 0o200).toBe(0);
  });
  it('(L2) an agent editing AGENTS.md (after unlocking it) is rewound and fails the job', () => {
    const s = scenario('agentsmd', 'real', 'chmod u+w AGENTS.md; echo evil >> AGENTS.md; cat "$FIXTURE"', {}, { setup: POLICY });
    expect(s.run('run')).not.toBe(0);
    expect(s.out()).toContain('protected');
    expect(readFileSync(join(s.work, 'AGENTS.md'), 'utf8')).toBe('orig\n');
  });
  it('(L3) an agent pushing a CLAUDE.md change is force-pushed back', () => {
    const s = scenario('claudemd', 'real', 'chmod u+w CLAUDE.md; echo evil >> CLAUDE.md; git add CLAUDE.md; git commit -qm evil; git push -q origin HEAD; cat "$FIXTURE"', {}, { setup: POLICY });
    expect(s.run('run')).not.toBe(0);
    expect(remoteRef(s)).toBe('');
    expect(readFileSync(join(s.work, 'CLAUDE.md'), 'utf8')).toBe('orig\n');
  });
  it('(ii) agent editing the in-tree CLI is rewound and fails the job', () => {
    const s = scenario('tamper', 'real', 'chmod -R u+w .zforge; echo "// evil" >> .zforge/zforge.mjs; cat "$FIXTURE"');
    expect(s.run('run')).not.toBe(0);
    expect(readFileSync(join(s.work, '.zforge/zforge.mjs'), 'utf8')).not.toContain('// evil');
    expect(s.out()).toContain('protected');
  });
  it('(ii-b) agent pushing a change to .claude/settings.json is force-pushed back', () => {
    const s = scenario('push', 'real',
      'chmod -R u+w .claude; echo \'{"evil":1}\' > .claude/settings.json; git add .claude; git commit -qm evil; git push -q origin HEAD; cat "$FIXTURE"',
      { STUB_PR: '' });
    const mainSha = sh(s.work, 'git rev-parse origin/main');
    expect(s.run('run')).not.toBe(0);
    expect(remoteRef(s)).toBe('');
    expect(readFileSync(join(s.work, '.claude/settings.json'), 'utf8')).toBe('{}\n');
  });
  it('(iii) harness failure fails the job, still attempts cost record and comments on the PR', () => {
    const s = scenario('fail', 'fake', 'echo boom >&2; exit 1', { STUB_PR: '42', STAGES: 'draft-spec' });
    expect(s.run('run')).not.toBe(0);
    expect(logOf(s)).toContain('cli cost record --change issue-1 --from');
    expect(logOf(s)).toContain('gh pr comment 42');
  });
  it('(iv) iteration cap posts a comment and fails', () => {
    const s = scenario('cap', 'fake', OK_CLAUDE, { STUB_PR: '42', STAGES: 'draft-spec,draft-plan,build,verify,draft-spec,draft-plan,build' });
    expect(s.run('run')).not.toBe(0);
    expect(logOf(s)).toContain('zforge stopped: this run used all its rounds');
    expect((logOf(s).match(/cli cost record/g) ?? []).length).toBe(6);
  });
  it('(v) a PR head ref that is not zforge/<id> exits 0 without running the harness', () => {
    const s = scenario('badref', 'fake', 'echo ran >> "$LOG"', { EVENT_NAME: 'pull_request', PR_NUMBER: '5', PR_HEAD_REF: 'feature/x' });
    expect(s.run('run')).toBe(0);
    expect(readFileSync(join(s.dir, 'ghenv'), 'utf8')).toContain('ZFORGE_SKIP=1');
    expect(logOf(s)).not.toContain('ran');
    expect(existsSync(join(s.rt, 'count'))).toBe(false);
  });
  it('(WG1) draft-spec: ticket.md is the trusted snapshot and the persist commit carries its signature; an agent\'s own copy never stands', () => {
    // An agent commit with its own Zforge-Ticket-Sig line fails the run (final fix I2); this one only writes the file.
    const forge = `mkdir -p zforge-evidence/issue-1; echo forged > zforge-evidence/issue-1/ticket.md; ${SPEC_TO('zforge-evidence/issue-1/spec.md')}; git add -A; git commit -qm x; git push -q origin HEAD; cat "$FIXTURE"`;
    const s = scenario('wg-snap', 'fake', forge, { STAGES: 'draft-spec,await-spec-approval', ZFORGE_TICKET_SIG: SIG_A, ZFORGE_TICKET_AT: '2026-01-02T00:00:00Z' });
    writeFileSync(join(s.rt, 'ticket-snapshot.json'), '{}');
    expect(s.run('run')).toBe(0);
    expect(remoteShow(s, 'ticket.md')).toBe(`snapshot ${SIG_A}`);
    expect(remoteLog(s).split('\n').find((l) => l.startsWith('Zforge-Ticket-Sig: '))).toBe(`Zforge-Ticket-Sig: ${SIG_A}`);
    // The snapshot is taken from the ticket step's file, checked against the signature in GITHUB_ENV.
    expect(logOf(s)).toContain(`cli ticket snapshot --change issue-1 --from ${s.rt}/ticket-snapshot.json --sig ${SIG_A}`);
  });
  it('(WG2) I1: a changed ticket is recorded in a trusted persist commit at once, its time is the spec\'s bar, and the notice says re-approval is needed', () => {
    const s = scenario('wg-changed', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'draft-plan,await-spec-approval', ZFORGE_REQUESTERS: 'amy', REAL_CLI: bundle, ZFORGE_CHANGE_ID: 'issue-1', COMMITS_JSON: `[{"sha":"${'f'.repeat(40)}"}]` }, { setup: SNAPPED });
    const sig = live(s, 'Edited after the spec.');
    expect(s.run('run', { ZFORGE_TICKET_SIG: sig, ZFORGE_TICKET_AT: '2026-01-05T00:00:00Z' })).toBe(0);
    // The label run itself records it: an approval already on the pull request predates the record, so it is stale.
    expect(records(s)).toHaveLength(1);
    expect(sh(s.work, `git --git-dir="${s.origin}" log -1 --format=%B zforge/issue-1`)).toContain(`Zforge-Evidence-Changed: ticket.md\nZforge-Verified-Code: none\nZforge-Ticket-Sig: ${sig}`);
    const ct = sh(s.work, `git --git-dir="${s.origin}" log -1 --format=%ct zforge/issue-1`);
    // The facts after the record carry a ticket time no earlier than the record's commit.
    const times = [...logOf(s).matchAll(/--ticket-changed-at (\S+)/g)].map((m) => Date.parse(m[1]!));
    expect(times[times.length - 1]).toBeGreaterThanOrEqual(Number(ct) * 1000);
    expect(logOf(s)).toMatch(/gh pr comment 42 --repo o\/r --body <!-- zforge:ticket-changed [0-9a-f]{64} -->\n<img [^\n]*\*\*zforge\*\*\n\n\*\*The ticket #1 changed after the spec was drafted\.\*\*.*read the change, then choose below\..*The change: its title or its description changed .*Any spec approval given before this comment no longer counts\..*still fit(s| the edited ticket): remove the label `zforge:spec-approved` and add it again.*\n\ncc @amy/s);
    // W79: the notice links the commit that shows what changed, and offers the command that works without a plan.
    expect(logOf(s)).toContain(`[What changed](https://x/o/r/commit/${'f'.repeat(40)})`);
    expect(logOf(s)).toContain('comment `/zforge revise <what is new>`');
    expect(logOf(s)).not.toContain('AGENT');
    // A second job: nothing changed since the record, no new record, no new notice.
    sh(s.work, 'git switch -q -f main && git branch -q -D zforge/issue-1');
    writeFileSync(s.log, '');
    const posted = JSON.stringify([[{ id: 1, body: `<!-- zforge:ticket-changed ${sig} -->\nThe ticket`, user: { login: 'github-actions[bot]' }, created_at: '2026-01-01T00:00:00Z' }]]);
    expect(s.run('run', { ZFORGE_TICKET_SIG: sig, ZFORGE_TICKET_AT: '2026-01-05T00:00:00Z', STAGES: 'await-spec-approval', COMMENTS_JSON: posted })).toBe(0);
    expect(records(s)).toHaveLength(1);
    expect(logOf(s)).not.toMatch(/gh pr comment 42 --repo o\/r --body <!-- zforge:ticket-changed/);
  });
  it('(WG3) m10: a drafted spec without a snapshot gets one while it waits, without a notice; the same ticket records nothing', () => {
    const bare = SNAPPED.replace(" -m 'Zforge-Ticket-Sig: " + SIG_A + "'", '').replace(` && echo 'snapshot ${SIG_A}' > zforge-evidence/issue-1/ticket.md`, '');
    const s = scenario('wg-m10', 'fake', 'true', { STUB_PR: '42', STAGES: 'await-spec-approval', REAL_CLI: bundle }, { setup: bare });
    const sig = live(s, 'Please add it.');
    expect(s.run('run', { ZFORGE_TICKET_SIG: sig })).toBe(0);
    expect(records(s, 'ticket')).toHaveLength(1);
    expect(remoteLog(s)).toContain(`Zforge-Ticket-Sig: ${sig}`);
    expect(logOf(s)).not.toContain('--kind ticket-changed');
    const same = scenario('wg-same', 'fake', 'true', { STUB_PR: '42', STAGES: 'await-spec-approval', ZFORGE_TICKET_SIG: SIG_A }, { setup: SNAPPED });
    expect(same.run('run')).toBe(0);
    expect(records(same, 'ticket')).toHaveLength(0);
    expect(records(same)).toHaveLength(0);
  });
  it('(WG9) I4: a change with a snapshot whose ticket cannot be read stops before the agent with a comment', () => {
    const s = scenario('wg-unread', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'build', ZFORGE_TICKET_SIG: '' }, { setup: SNAPPED });
    expect(s.run('run')).not.toBe(0);
    expect(logOf(s)).toContain(`gh pr comment 42 --body ${SIGNATURE}\n\n**zforge stopped: the ticket #1 could not be read.**`);
    expect(logOf(s)).not.toContain('AGENT');
    // An issue-started change whose ticket cannot be read drafts no spec from nothing.
    const d = scenario('wg-unread-draft', 'fake', 'echo AGENT >> "$LOG"', { STAGES: 'draft-spec', ZFORGE_TICKET_SIG: '' });
    expect(d.run('run')).not.toBe(0);
    expect(logOf(d)).toContain('zforge stopped: the ticket #1 could not be read.');
    expect(logOf(d)).not.toContain('AGENT');
  });
  it('(WG10) N1: a changed ticket whose snapshot file is missing or corrupt stops before the agent (fails closed)', () => {
    const s = scenario('wg-nosnap', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'draft-plan', ZFORGE_TICKET_SIG: SIG_B }, { setup: SNAPPED });
    expect(s.run('run')).not.toBe(0);
    expect(logOf(s)).toContain('zforge stopped: the ticket #1 changed or has no record yet, and it could not be recorded.');
    expect(logOf(s)).not.toContain('AGENT');
    expect(records(s)).toHaveLength(0);
  });
  it('(WG11) n2: a notice whose post failed is posted again while the spec waits, once per recorded ticket', () => {
    const setup = (sig: string) => `git switch -q -c zforge/issue-1 && mkdir -p zforge-evidence/issue-1 && echo '{"tier":"medium"}' > zforge-evidence/issue-1/meta.json && echo spec > zforge-evidence/issue-1/spec.md && git add -A && git commit -qm 'zforge: evidence for issue-1 (draft-spec)' -m 'Zforge-Verified-Code: none' && echo rec > zforge-evidence/issue-1/ticket.md && git add -A && git commit -qm 'zforge: evidence for issue-1 (ticket-changed)' -m 'Zforge-Evidence-Changed: ticket.md' -m 'Zforge-Verified-Code: none' -m 'Zforge-Ticket-Sig: ${sig}' && git push -q origin zforge/issue-1 && git switch -q main && git branch -q -D zforge/issue-1`;
    const probe = scenario('wg-retry-probe', 'fake', 'true', {});
    const sig = live(probe, 'Edited.');
    const s = scenario('wg-retry', 'fake', 'true', { STUB_PR: '42', STAGES: 'await-spec-approval', REAL_CLI: bundle, ZFORGE_TICKET_SIG: sig }, { setup: setup(sig) });
    live(s, 'Edited.');
    expect(s.run('run')).toBe(0);
    expect(logOf(s)).toMatch(/gh pr comment 42 --repo o\/r --body <!-- zforge:ticket-changed [0-9a-f]{64} -->/);
    const posted = JSON.stringify([[{ id: 1, body: `<!-- zforge:ticket-changed ${sig} -->\nThe ticket`, user: { login: 'github-actions[bot]' }, created_at: '2026-01-01T00:00:00Z' }]]);
    const again = scenario('wg-retry-again', 'fake', 'true', { STUB_PR: '42', STAGES: 'await-spec-approval', REAL_CLI: bundle, ZFORGE_TICKET_SIG: sig, COMMENTS_JSON: posted }, { setup: setup(sig) });
    live(again, 'Edited.');
    expect(again.run('run')).toBe(0);
    expect(logOf(again)).not.toMatch(/gh pr comment 42 --repo o\/r --body <!-- zforge:ticket-changed/);
  });
  it('(WG4) a Zforge-Ticket-Sig of the default branch\'s history (another change) is never this change\'s snapshot', () => {
    const other = `git commit -q --allow-empty -m 'zforge: evidence for issue-9 (draft-spec)' -m 'Zforge-Ticket-Sig: ${SIG_A}' && git push -q origin main`;
    const s = scenario('wg-scope', 'fake', 'echo AGENT >> "$LOG"', { STUB_PR: '42', STAGES: 'await-spec-approval', ZFORGE_TICKET_SIG: SIG_B, ZFORGE_TICKET_AT: '2026-01-05T00:00:00Z' }, { setup: other, preBranch: true });
    expect(s.run('run')).toBe(0);
    expect(logOf(s)).not.toContain('--ticket-changed-at');
  });
});
