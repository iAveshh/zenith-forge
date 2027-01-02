// One bench trial: the rendered workflow's jobs, run in order through the pipeline helper, approving in the stub's
// state as each gate is asked for. Test support only: it is never bundled into dist/zforge.mjs.
// It must run under vitest with usePipelineBundle() active (the helper builds the CLI bundle in a vitest hook).
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hiddenLeftBehind } from './grade.js';
import { parse as parseYaml } from 'yaml';
import { COMMENT, ISSUE, LABELED, pipeline, root, sh } from '../helpers/workflow-exec-pipeline.js';

export type TrialEnd = 'done' | 'wait' | 'failed-run' | 'guard-stop' | 'max-jobs' | 'ceiling';

export interface TrialRun {
  /** The trusted next-stage at the end. */
  stage: string;
  jobs: number;
  ended: TrialEnd;
  /** The JSON each agent run wrote to its result file, one path per run. */
  resultFiles: string[];
  /** A clone of the branch tip (of the default branch when the change has no branch yet). */
  tipDir: string;
  /** The `gh` calls the stub did not know (it recorded them and exited 9, as in the pipeline tests). */
  refusedGh: string[];
}

export interface TrialOptions {
  seedDir: string;
  /** The zforge.yaml text. */
  yaml: string;
  /** The ticket text: an optional front-matter block, then the title line, then the body. */
  ticket: string;
  /** A file put on the path as `claude`. */
  agentBin: string;
  maxJobs: number;
  /** Which gates the runner approves. 'none' stops at the first one. 'all' also answers the high-tier review gate and the deploy gate. */
  approve: 'all' | 'spec-plan' | 'spec' | 'none';
  /** Extra environment for every job (for example the budget wrapper's variables). Names and values as given. */
  env?: NodeJS.ProcessEnv;
  /** Called with each job's exit code and output as it ends (for logs). */
  onJob?: (n: number, j: { rc: number; out: string }) => void;
}

/** Title and body of the ticket for the stub's issue: front matter dropped, the first line (without `#`) the title. */
export function splitTicket(text: string): { title: string; body: string } {
  const noFront = text.replace(/^---\n[\s\S]*?\n---\n/, '');
  const lines = noFront.split('\n');
  const i = lines.findIndex((l) => l.trim() !== '');
  if (i < 0) return { title: 'ticket', body: '' };
  return { title: lines[i]!.replace(/^#+\s*/, '').trim(), body: lines.slice(i + 1).join('\n').trim() };
}

/** The only names of the operator's environment an agent job gets (the wrapper's variables are added by `env`). */
export const AGENT_ENV_NAMES = ['PATH', 'LANG', 'LC_ALL'];
let counter = 0;

/** The stage the trusted next-stage gave in the job's last iteration, or the job's own `stage` output (deploy). */
function stageOf(j: { out: string; stage: string }): string {
  if (j.stage) return j.stage;
  const all = [...j.out.matchAll(/iteration \d+: tier \S+ stage (\S+)/g)];
  return all.length > 0 ? all[all.length - 1]![1]! : '';
}

/**
 * A comment that says a guard stopped the run. A run that failed, ran out of rounds or failed its command is a failed
 * run, as before 2.2 gave every stop the same first words; a branch that could not be put back stays a guard's stop.
 */
export const isGuardStop = (c: string): boolean =>
  /zforge stopped(?!: (?:the run failed(?! before)|this run used all its rounds|the run for `\/zforge))/i.test(c) && !c.includes('<!-- zforge:usage-limit ');

export function runTrial(o: TrialOptions): TrialRun {
  const left = hiddenLeftBehind();
  if (left.length > 0) throw new Error(`bench: hidden files of an earlier grade phase are still there (${left.join(', ')}); remove them first`);
  counter += 1;
  // The jobs get an allow-list of the operator's names (never BENCH_SET in the job's own environment; same-user /proc/<ancestor>/environ still shows it, so real-model trials run only in the CI split) and a HOME of their own.
  const licence = Boolean(o.env?.['CLAUDE_CODE_OAUTH_TOKEN']) && !o.env?.['ANTHROPIC_API_KEY'];
  // The seed names API-key sign-in; a licence trial signs in with the OAuth token instead.
  const yaml = licence ? o.yaml.replace(/auth:\s*anthropic-key/g, 'auth: claude-licence') : o.yaml;
  const p = pipeline(`trial${counter}`, { seedDir: o.seedDir, yaml, agentBin: o.agentBin, isolateEnv: AGENT_ENV_NAMES });
  // Only the wrapper and this runner know this file; the wrapper writes it when it refuses to start at share 0.
  const ceilingMark = join(mkdtempSync(join(root, 'mark-')), 'ceiling');
  // A licence trial (OAuth token, no API key) must not see the helper's stand-in ANTHROPIC_API_KEY: Claude Code prefers an
  // API key and answers "Invalid API key" (real run 50877917175). An undefined value removes the name from the job's environment.
  const jobEnv = { ...(licence ? { ANTHROPIC_API_KEY: undefined } : {}), ...(o.env ?? {}), BENCH_CEILING_MARK: ceilingMark };
  const { title, body } = splitTicket(o.ticket);
  p.setGh((s) => { s['ticketTitle'] = title; s['ticketBody'] = body; });
  let jobs = 0;
  let stage = '';
  let ended: TrialEnd | null = null;
  let next: { kind: 'run' | 'deploy'; event: Record<string, string> } = { kind: 'run', event: ISSUE };
  while (ended === null) {
    if (jobs >= o.maxJobs) { ended = 'max-jobs'; break; }
    const j = p.job(next.kind, next.event, jobEnv);
    jobs += 1;
    o.onJob?.(jobs, { rc: j.rc, out: j.out });
    if (j.rc !== 0) {
      const said = [...(p.gh()['comments'] as string[]), ...((p.gh()['issueComments'] ?? []) as string[])];
      stage = stageOf(j) || stage;
      ended = existsSync(ceilingMark) ? 'ceiling' : said.some(isGuardStop) ? 'guard-stop' : 'failed-run';
      break;
    }
    if (next.kind === 'deploy') { stage = 'done'; ended = 'done'; break; }
    stage = stageOf(j);
    if (stage === 'await-spec-approval') {
      if (o.approve === 'none') { ended = 'wait'; break; }
      p.approve('spec');
      next = { kind: 'run', event: LABELED };
    } else if (stage === 'await-plan-approval') {
      if (o.approve === 'none' || o.approve === 'spec') { ended = 'wait'; break; }
      p.approve('plan');
      next = { kind: 'run', event: LABELED };
    } else if (stage === 'deploy') {
      // The run job asks for the deploy; a person's approval comes before the deploy job.
      if (o.approve !== 'all') { stage = 'await-deploy-approval'; ended = 'wait'; break; }
      p.approve('deploy');
      next = { kind: 'deploy', event: LABELED };
    } else if (stage === 'await-review' && o.approve === 'all') {
      // A high-tier change waits for a configured reviewer's approving review, then a /zforge comment resumes it. The
      // stub forge gets that reviewer (any login the yaml names) with write access, as a real reviewer would have.
      const login = ((parseYaml(o.yaml) as { reviewers?: unknown[] } | null)?.reviewers ?? []).find((r): r is string => typeof r === 'string');
      if (login === undefined) { ended = 'wait'; break; }
      p.setGh((s) => { (s['perms'] as Record<string, string>)[login] = 'write'; });
      p.review(login, 'APPROVED');
      next = { kind: 'run', event: COMMENT };
    } else {
      // Any other stage (a wait for a decision): the runner never approves those.
      ended = 'wait';
    }
  }
  const resultFiles: string[] = [];
  for (const d of readdirSync(p.dir).filter((n) => /^rt\d+$/.test(n)).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)))) {
    const runs = join(p.dir, d, 'zforge-runs');
    if (existsSync(runs)) for (const f of readdirSync(runs).filter((n) => /^run-.*\.json$/.test(n)).sort()) resultFiles.push(join(runs, f));
  }
  const tipDir = mkdtempSync(join(root, 'tip-'));
  const branch = sh(p.dir, `git --git-dir="${p.origin}" for-each-ref --format='%(refname)' refs/heads/zforge/issue-1`) ? 'zforge/issue-1' : 'main';
  sh(p.dir, `git clone -q -b ${branch} "${p.origin}" "${tipDir}/tree"`);
  const refusedFile = `${p.log}.refused-gh`;
  const refusedGh = existsSync(refusedFile) ? readFileSync(refusedFile, 'utf8').split('\n').filter(Boolean) : [];
  return { stage, jobs, ended, resultFiles, tipDir: join(tipDir, 'tree'), refusedGh };
}

