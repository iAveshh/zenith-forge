// What the pipeline tests of "approving is an answer" (test/workflow-exec-pipeline-answers-*.test.ts) share.
import { existsSync, readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { ISSUE, LABELED, comments, pipeline, type Obj, type Pipe } from './workflow-exec-pipeline.js';
import { say } from './merge-line.js';

export const DEFAULT_1 = '- Should sick leave count? **If you approve:** no, only holiday counts.';
export const DEFAULT_2 = '- Which colour is the button? **If you approve:** blue.';
export const BOTH = `${DEFAULT_1}\n${DEFAULT_2}`;
export const HARD = '- **Needs an answer:** which system gets the orders, and how does it receive them?';

export type Run = ReturnType<Pipe['job']>;
export const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
export const agents = (p: Pipe): string[] => readFileSync(p.log, 'utf8').split('\n').filter((l) => l.startsWith('claude stage=')).map((l) => l.slice('claude stage='.length));
export const prompt = (p: Pipe, stage: string): string => readFileSync(`${p.log}.prompt-${stage}`, 'utf8');
/** zforge-work/people.md as the agent of `stage` found it; undefined: none. */
export const people = (p: Pipe, stage: string): string | undefined => (existsSync(`${p.log}.people-${stage}`) ? readFileSync(`${p.log}.people-${stage}`, 'utf8') : undefined);
export const marked = (p: Pipe, marker: string): string[] => comments(p).filter((c) => c.includes(marker));
export const specReady = (p: Pipe): string[] => marked(p, '<!-- zforge:spec-ready ');
/** The comments that say a question needs an answer. */
export const asked = (p: Pipe): string[] => marked(p, '<!-- zforge:spec-question ');
/** The sentence that tells the reviewer what alice's approval settled. */
export const settledSentence = (n: number, which: string, it: string): RegExp =>
  new RegExp(`The spec lists ${n} open questions\\. alice approved the spec at \\d{4}-\\d\\d-\\d\\dT[0-9:.]+Z, which answers ${which} as written after If you approve: raise no decision that asks ${it} again, except for a question about personal data or security whose own text does not say what is stored or opened, where, for how long and who can read it\\.`);

/** A pipeline with the AI review on, its spec drafted with these open questions. */
export function drafted(name: string, questions: string, opts: Obj = {}, extra: NodeJS.ProcessEnv = {}, mutate?: (run: string) => string): Pipe {
  const p = pipeline(name, { aiReview: true, ...opts });
  ok(p.job('run', ISSUE, { AGENT_QUESTIONS: questions, ...extra }, mutate));
  return p;
}

/** The approval of the spec and of the plan, and the run that builds, verifies and reviews. */
export function toReview(p: Pipe, extra: NodeJS.ProcessEnv = {}, login = 'alice'): Run {
  p.approve('spec', login);
  expect(ok(p.job('run', LABELED, extra)).out).toContain('stage await-plan-approval');
  p.approve('plan', login);
  return ok(p.job('run', LABELED, extra));
}

/** A person's comment on the pull request, and the run it starts. */
export const comment = (p: Pipe, body: string, extra: NodeJS.ProcessEnv = {}): Run =>
  p.job('run', { EVENT_NAME: 'issue_comment', ISSUE_NUMBER: '5', COMMENT_ID: String(say(p, 1, body)) }, extra);
