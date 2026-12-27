// Jira-ticket parts of the executed-workflow tests (added with Jira batches 1 and 2). Shared set-up: helpers/workflow-exec.ts.
import { SIGNATURE } from '../src/github/signature.js';
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withoutAiOff } from './helpers/fresh-fixture.js';
import { parse } from 'yaml';
import { zforgeConfigSchema } from '../src/config/schema.js';
import { getAdapter } from '../src/harness/index.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { useWorkflowExecBundle, ZFORGE_YAML, OK_CLAUDE, logOf, root, scenario, sh, WITH_SPEC } from './helpers/workflow-exec.js';
import { snapshotOf } from '../src/github/ticket.js';
import type { Obj } from './helpers/workflow-exec.js';

useWorkflowExecBundle();

describe('jira.tickets: a person dispatches a Jira key', () => {
  const JIRA_YAML = (fresh: string): string => `${fresh}\njira:\n  projectKey: ABC\n  tickets: true\n  email: f@acme.example\n  site: acme.atlassian.net\n`;
  const base = parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj;
  const wfJira = parse(renderWorkflow(zforgeConfigSchema.parse({ ...base, jira: { projectKey: 'ABC', tickets: true, email: 'f@acme.example', site: 'acme.atlassian.net' } }), getAdapter('claude-code'))) as Obj;
  const dispatch = (change: string): NodeJS.ProcessEnv => ({ EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: change, ISSUE_NUMBER: '', STAGES: 'await-spec-approval' });

  it('the gate queues a dispatched key under its own id', () => {
    const s = scenario('jira-gate', 'fake', OK_CLAUDE, {}, { wf: wfJira, yaml: JIRA_YAML });
    expect(s.gate(dispatch('ABC-12'))).toMatchObject({ rc: 0, change: 'ABC-12' });
  });

  it('a key of the configured project creates zforge/<key> from the default branch and marks a Jira start', () => {
    const s = scenario('jira-start', 'fake', 'echo AGENT >> "$LOG"', dispatch('ABC-12'), { wf: wfJira, yaml: JIRA_YAML });
    s.run('run');
    const env = readFileSync(s.env['GITHUB_ENV']!, 'utf8');
    expect(env).toContain('ZFORGE_CHANGE_ID=ABC-12');
    expect(env).toContain('ZFORGE_JIRA_START=1');
    expect(env).not.toContain('ZFORGE_SKIP=1');
    expect(sh(s.work, 'git symbolic-ref --short HEAD')).toBe('zforge/ABC-12');
  });

  it('another project, a bad key or a dispatch of an unknown id creates nothing', () => {
    for (const change of ['XYZ-12', 'ABC-0', 'hotfix-1']) {
      const s = scenario(`jira-refuse-${change}`, 'fake', 'echo AGENT >> "$LOG"', dispatch(change), { wf: wfJira, yaml: JIRA_YAML });
      expect(s.run('run')).toBe(0);
      const env = readFileSync(s.env['GITHUB_ENV']!, 'utf8');
      expect(env, change).toContain('ZFORGE_SKIP=1');
      expect(env, change).not.toContain('ZFORGE_JIRA_START');
      expect(logOf(s)).not.toContain('AGENT');
    }
  });
});

describe('jira.tickets: the ticket step', () => {
  const base = parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj;
  const wfJira = parse(renderWorkflow(zforgeConfigSchema.parse({ ...base, jira: { projectKey: 'ABC', tickets: true, email: 'f@acme.example', site: 'acme.atlassian.net' } }), getAdapter('claude-code'))) as Obj;
  const ticketRun = (wfJira['jobs']['run'].steps as Obj[]).find((s) => s['id'] === 'ticket')!['run'] as string;

  /** Runs the ticket step with a stand-in node whose `ticket build` writes $FAKE_ENV to --env-out (or fails with FAKE_FAIL). */
  function ticketStep(change: string, over: NodeJS.ProcessEnv = {}, script = ticketRun): { env: string; log: string; args: string } {
    const dir = mkdtempSync(join(root, 'jira-ticket-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const node = join(bin, 'node');
    writeFileSync(node, `#!/bin/bash
printf '%s\\n' "$@" > "$DIR/args"
[ -z "\${FAKE_FAIL:-}" ] || exit 3
case " $* " in *" --app-bot-id "*) echo "\${FAKE_APP:-0}" ;; esac
a=("$@"); for i in "\${!a[@]}"; do [ "\${a[$i]}" = --env-out ] && printf '%b' "\${FAKE_ENV:-}" > "\${a[$((i + 1))]}"; done
exit 0
`);
    const gh = join(bin, 'gh');
    writeFileSync(gh, '#!/bin/bash\necho "gh $*" >> "$DIR/log"\ncase "$*" in *"/comments?per_page=100"*) printf "%s" "${LAST_BODY:-}" ;; esac\n');
    chmodSync(node, 0o755);
    chmodSync(gh, 0o755);
    const git = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const sums = execFileSync('bash', ['-c', `sha256sum -- "${gh}" "${git}" "${node}" | cut -d' ' -f1 | tr '\\n' ' '`], { encoding: 'utf8' });
    writeFileSync(join(dir, 'log'), '');
    writeFileSync(join(dir, 'ghenv'), '');
    const r = spawnSync('bash', ['-c', script], {
      cwd: dir, encoding: 'utf8',
      env: {
        PATH: `${bin}:/usr/bin:/bin`, DIR: dir, RUNNER_TEMP: dir, GITHUB_ENV: join(dir, 'ghenv'), GITHUB_REPOSITORY: 'o/r', ZFORGE_CHANGE_ID: change, ZFORGE_TICKET: join(dir, 'ticket.md'),
        ZFORGE_GH: gh, ZFORGE_GIT: git, ZFORGE_NODE: node, ZFORGE_TRUSTED_PATH: `${bin}:/usr/bin:/bin`, ZFORGE_TOOL_SUMS: sums, DEFAULT_BRANCH: 'main', EVENT_NAME: 'issues', ...over,
      },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    return { env: readFileSync(join(dir, 'ghenv'), 'utf8'), log: readFileSync(join(dir, 'log'), 'utf8'), args: existsSync(join(dir, 'args')) ? readFileSync(join(dir, 'args'), 'utf8') : '' };
  }
  const SIG = `ZFORGE_TICKET_SIG=${'a'.repeat(64)}`;

  it('reads with the trusted config, passes a dispatch actor, and lets a signed ticket run', () => {
    const t = ticketStep('ABC-12', { FAKE_ENV: `${SIG}\\nZFORGE_REQUESTERS=amy\\n`, EVENT_NAME: 'workflow_dispatch', GITHUB_ACTOR: 'amy' });
    expect(t.args).toContain('--config');
    expect(t.args).toMatch(/--config\n.*\/zforge\.yaml\n/);
    expect(t.args).toContain('--actor\namy\n');
    expect(t.env).toContain(SIG);
    expect(t.env).not.toContain('ZFORGE_SKIP=1');
  });

  it('a Jira stop ends the run', () => {
    const t = ticketStep('ABC-12', { FAKE_ENV: `${SIG}\\nZFORGE_TICKET_STOP=ticket\\n` });
    expect(t.env).toContain('ZFORGE_TICKET_STOP=ticket');
    expect(t.env).toContain('ZFORGE_SKIP=1');
  });

  it('says why, once per reason, on the pull request; a sections stop is said on the ticket only', () => {
    const un = ticketStep('ABC-12', { FAKE_ENV: 'ZFORGE_TICKET_STOP=ticket\\nZFORGE_JIRA_REASON=unmarked\\n', ZFORGE_PR: '42' });
    expect(un.env).toContain('ZFORGE_SKIP=1');
    expect(un.log).toContain('gh pr comment 42');
    const again = ticketStep('ABC-12', { FAKE_ENV: 'ZFORGE_TICKET_STOP=ticket\\nZFORGE_JIRA_REASON=unmarked\\n', ZFORGE_PR: '42', LAST_BODY: '<!-- zforge:jira-stop unmarked -->\nZforge stopped' });
    expect(again.env).toContain('ZFORGE_SKIP=1');
    expect(again.log).not.toContain('gh pr comment');
    const sec = ticketStep('ABC-12', { FAKE_ENV: `${SIG}\\nZFORGE_TICKET_STOP=ticket\\nZFORGE_JIRA_REASON=sections\\n`, ZFORGE_PR: '42' });
    expect(sec.env).toContain('ZFORGE_SKIP=1');
    expect(sec.log).not.toContain('gh pr comment');
  });

  it("the last comment is read among the workflow bot's and, with an App, the App's (by its number)", () => {
    const stop = { FAKE_ENV: 'ZFORGE_TICKET_STOP=ticket\\nZFORGE_JIRA_REASON=unmarked\\n', ZFORGE_PR: '42' };
    expect(ticketStep('ABC-12', { ...stop, FAKE_APP: '4242' }).log).toContain('.user.login == "github-actions[bot]" or .user.id == 4242');
    expect(ticketStep('ABC-12', stop).log).toContain('.user.id == 0');
    expect(ticketStep('ABC-12', { ...stop, FAKE_APP: '1) or (true' }).log).toContain('.user.id == 0');
  });

  it('blocked and parts stops end the run with a PR comment; the relations line reaches GITHUB_ENV, a forged one does not', () => {
    const rel = Buffer.from('Depends on: ABC-11 (open)').toString('base64');
    for (const reason of ['blocked', 'parts']) {
      const t = ticketStep('ABC-12', { FAKE_ENV: `${SIG}\\nZFORGE_JIRA_RELATIONS=${rel}\\nZFORGE_TICKET_STOP=ticket\\nZFORGE_JIRA_REASON=${reason}\\n`, ZFORGE_PR: '42' });
      expect(t.env).toContain('ZFORGE_SKIP=1');
      expect(t.env).toContain(`ZFORGE_JIRA_RELATIONS=${rel}`);
      expect(t.log).toContain('gh pr comment 42');
    }
    const ok = ticketStep('ABC-12', { FAKE_ENV: `${SIG}\\nZFORGE_JIRA_RELATIONS=${rel}\\nZFORGE_JIRA_RELATIONS=bad value;x\\nZFORGE_JIRA_RELATIONS=${'A'.repeat(8200)}\\n` });
    expect(ok.env).not.toContain('ZFORGE_SKIP=1');
    expect(ok.env.match(/ZFORGE_JIRA_RELATIONS=/g)).toHaveLength(1);
  });

  it('a Jira start passes --started-run with this run id; a resumed or issue run does not', () => {
    expect(ticketStep('ABC-12', { FAKE_ENV: `${SIG}\\n`, ZFORGE_JIRA_START: '1', GITHUB_RUN_ID: '4242' }).args).toContain('--started-run\n4242\n');
    expect(ticketStep('ABC-12', { FAKE_ENV: `${SIG}\\n`, GITHUB_RUN_ID: '4242' }).args).not.toContain('--started-run');
  });

  it('the jira-report step runs the trusted CLI with the job facts and never fails the job', () => {
    for (const job of ['jira-report', 'jira-report-deploy']) {
      const st = (wfJira['jobs'][job].steps as Obj[]).find((x) => x['id'] === 'report')!;
      const facts = { CHANGE: 'ABC-12', JOB: st['env']['JOB'], JOB_OUTCOME: 'failure', RUN_STAGE: 'deploy', JIRA_STOP: job === 'jira-report' ? 'delivered' : '', DEPLOY_ASK: job === 'jira-report' ? 'no' : '', GITHUB_RUN_ID: '4242' };
      const t = ticketStep('ABC-12', facts, st['run'] as string);
      expect(t.args).toContain(`jira\nreport\n--change\nABC-12\n--repo\no/r\n--run-id\n4242\n--job\n${facts.JOB}\n--outcome\nfailure\n--stage\ndeploy\n--jira-stop\n${facts.JIRA_STOP}\n--deploy-ask\n${facts.DEPLOY_ASK}\n--config\n`);
      expect(ticketStep('ABC-12', { ...facts, FAKE_FAIL: '1' }, st['run'] as string).args).toContain('jira\nreport');
    }
  });

  it('fails closed: no signature (the CLI failed or wrote nothing) ends a Jira change, with a PR comment when there is one', () => {
    expect(ticketStep('ABC-12', { FAKE_FAIL: '1' }).env).toContain('ZFORGE_SKIP=1');
    const t = ticketStep('ABC-12', { FAKE_ENV: 'ZFORGE_REQUESTERS=amy\\n', ZFORGE_PR: '42' });
    expect(t.env).toContain('ZFORGE_SKIP=1');
    expect(t.log).toContain('gh pr comment 42');
    // An issue change in the same repository is not touched by the Jira rule.
    expect(ticketStep('issue-3', { FAKE_FAIL: '1' }).env).not.toContain('ZFORGE_SKIP=1');
  });
});

describe('jira.tickets: a delivered ticket is not run again', () => {
  const JIRA_YAML = (fresh: string): string => `${fresh}\njira:\n  projectKey: ABC\n  tickets: true\n  email: f@acme.example\n  site: acme.atlassian.net\n`;
  const base = parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj;
  const wfJira = parse(renderWorkflow(zforgeConfigSchema.parse({ ...base, jira: { projectKey: 'ABC', tickets: true, email: 'f@acme.example', site: 'acme.atlassian.net' } }), getAdapter('claude-code'))) as Obj;
  const dispatch = (change: string, over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_CHANGE: change, ISSUE_NUMBER: '', STAGES: 'await-spec-approval', ...over });

  it('a branch kept after its pull request was merged or closed is not run again; one with no pull request resumes', () => {
    const keep = 'git switch -q -c zforge/ABC-12 && echo s > s.txt && git add s.txt && git commit -qm s && git push -q origin zforge/ABC-12 && git switch -q main && git branch -q -D zforge/ABC-12';
    const closed = scenario('jira-kept-closed', 'fake', 'echo AGENT >> "$LOG"', dispatch('ABC-12', { JIRA_PRS: '1' }), { wf: wfJira, yaml: JIRA_YAML, setup: keep });
    expect(closed.run('run')).toBe(0);
    const ce = readFileSync(closed.env['GITHUB_ENV']!, 'utf8');
    expect(ce).toContain('ZFORGE_SKIP=1');
    expect(ce).not.toContain('ZFORGE_JIRA_START');
    expect(readFileSync(closed.env['GITHUB_OUTPUT']!, 'utf8')).toContain('jira_stop=delivered');
    const wfJiraAi = parse(renderWorkflow(zforgeConfigSchema.parse({ ...base, aiReview: { enabled: true }, jira: { projectKey: 'ABC', tickets: true, email: 'f@acme.example', site: 'acme.atlassian.net' } }), getAdapter('claude-code'))) as Obj;
    const resume = scenario('jira-resume', 'fake', 'echo AGENT >> "$LOG"', dispatch('ABC-12'), { wf: wfJiraAi, yaml: (f) => `${JIRA_YAML(withoutAiOff(f))}aiReview:\n  enabled: true\n`, setup: keep });
    resume.run('run');
    const re = readFileSync(resume.env['GITHUB_ENV']!, 'utf8');
    expect(re).toContain('ZFORGE_JIRA_START=1');
    expect(re).not.toContain('ZFORGE_SKIP=1');
    expect(readFileSync(join(resume.dir, 'harness.out'), 'utf8')).not.toContain('has no open pull request; the dispatched run stops');
  });

  it('evidence on the default branch, or an earlier pull request, stops the dispatch', () => {
    const e = scenario('jira-delivered', 'fake', 'echo AGENT >> "$LOG"', dispatch('ABC-12'), { wf: wfJira, yaml: JIRA_YAML, setup: 'mkdir -p zforge-evidence/ABC-12 && echo x > zforge-evidence/ABC-12/spec.md && git add -A && git commit -qm d && git push -q origin main' });
    expect(e.run('run')).toBe(0);
    expect(readFileSync(e.env['GITHUB_ENV']!, 'utf8')).toContain('ZFORGE_SKIP=1');
    expect(readFileSync(join(e.dir, 'resolve.out'), 'utf8')).toContain('already delivered');
    const p = scenario('jira-had-pr', 'fake', 'echo AGENT >> "$LOG"', dispatch('ABC-12', { JIRA_PRS: '1' }), { wf: wfJira, yaml: JIRA_YAML });
    expect(p.run('run')).toBe(0);
    expect(readFileSync(p.env['GITHUB_ENV']!, 'utf8')).toContain('ZFORGE_SKIP=1');
    expect(readFileSync(join(p.dir, 'resolve.out'), 'utf8')).toContain('already had a pull request');
  });
});

describe('jira.projectKey: a ticket without a Jira id stops before the agent', { timeout: 120_000 }, () => {
  const KAN = (fresh: string): string => `${fresh}\njira:\n  projectKey: KAN\n`;
  const wfKan = parse(renderWorkflow(zforgeConfigSchema.parse({ ...(parse(readFileSync(ZFORGE_YAML, 'utf8')) as Obj), jira: { projectKey: 'KAN' } }), getAdapter('claude-code'))) as Obj;
  const ran = (name: string, body: string, env: NodeJS.ProcessEnv = {}, title = 'Add a thing', yaml = KAN): { rc: number; log: string } => {
    const s = scenario(name, 'real', 'echo AGENT >> "$LOG"; cat "$FIXTURE"', env, { yaml, wf: wfKan });
    const snap = snapshotOf({ number: 1, title, body, author: 'amy', labels: [], assignees: [], updatedAt: '2026-01-05T00:00:00Z', state: 'open', isPr: false });
    writeFileSync(join(s.rt, 'ticket-snapshot.json'), JSON.stringify(snap));
    return { rc: s.run('run', { ZFORGE_TICKET_SIG: snap.sig }), log: logOf(s) };
  };
  const STOP = (again: string): string => `**zforge stopped: this ticket has no Jira id.**\n\n> [!WARNING]\n> **What to do:** add \`KAN-<number>\` to the text of the issue, then ${again}.\n\nThis project needs a Jira id on every ticket. The agent was not run.`;

  it('no pull request yet: one comment on the issue, which names the label as the way to start again; no agent, no ticket text', () => {
    const r = ran('jiraid-issue', 'SECRET-WORDS and ABC-7, not this project.');
    expect(r.rc).not.toBe(0);
    expect(r.log).toContain(`gh issue comment 1 --body <!-- zforge:stopped -->\n${SIGNATURE}\n\n${STOP('remove the label `zforge` from the issue and add it again')}`);
    expect(r.log).not.toContain('AGENT');
    expect(r.log).not.toContain('SECRET-WORDS');
    expect(r.log).not.toContain('pr create');
    expect(r.log).not.toContain('did not advance');
  });

  it('with a pull request: the comment is on it and names /zforge', () => {
    const r = ran('jiraid-pr', 'No id here.', { STUB_PR: '42' });
    expect(r.rc).not.toBe(0);
    expect(r.log).toContain(`gh pr comment 42 --body ${SIGNATURE}\n\n${STOP('comment `/zforge` on this pull request')}`);
    expect(r.log).not.toContain('AGENT');
  });

  it('/zforge revise with a spec already there is not stopped', () => {
    const s = scenario('jiraid-revise', 'fake', 'echo AGENT >> "$LOG"; cat "$FIXTURE"', { STUB_PR: '42', STAGES: 'await-spec-approval', CMD_PENDING: 'revise-spec 77' }, { yaml: KAN, wf: wfKan, setup: WITH_SPEC() });
    expect(s.run('run')).toBe(0);
    const log = logOf(s);
    expect(log).toContain('AGENT');
    expect(log).toContain('--stage draft-spec');
    expect(log).not.toContain('ticket jira-id');
  });

  it('an unreadable ticket snapshot does not stop with this message', () => {
    // No snapshot file: the ticket step's signature is set, but there is nothing to check it against.
    const s = scenario('jiraid-unreadable', 'real', 'echo AGENT >> "$LOG"; cat "$FIXTURE"', {}, { yaml: KAN, wf: wfKan });
    s.run('run');
    expect(logOf(s)).toContain('AGENT');
    expect(logOf(s)).not.toContain('needs a Jira id');
    expect(s.out()).toContain('its Jira id was not checked');
  });

  it('an id in the title or the text, or no jira.projectKey: the agent runs', () => {
    for (const r of [ran('jiraid-title', 'x', {}, 'KAN-5: add a thing'), ran('jiraid-body', 'Fixes KAN-5.'), ran('jiraid-off', 'x', {}, 'Add a thing', (y) => y)]) {
      expect(r.log).toContain('AGENT');
      expect(r.log).not.toContain('needs a Jira id');
    }
  });
});
