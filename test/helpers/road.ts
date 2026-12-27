// What the pipeline tests of the short road (test/workflow-exec-pipeline-road-*.test.ts) share.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { comments, git, ISSUE, LABELED, sh, type Pipe } from './workflow-exec-pipeline.js';

export type Run = ReturnType<Pipe['job']>;
export const B = 'refs/heads/zforge/issue-1';
export const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
/** A label a person added or took off, a few seconds ago (older than every later approval). */
export const label = (p: Pipe, name: string, login = 'alice', event: 'labeled' | 'unlabeled' = 'labeled', at = -10_000): void => p.setGh((s) => {
  s.events.push({ id: s.events.length + 1, event, label: { name }, actor: { login }, created_at: new Date(Date.now() + at).toISOString() });
});
export const agents = (p: Pipe): string[] => readFileSync(p.log, 'utf8').split('\n').filter((l) => l.startsWith('claude stage=')).map((l) => l.slice('claude stage='.length));
export const prompt = (p: Pipe, stage: string): string => readFileSync(`${p.log}.prompt-${stage}`, 'utf8');
export const messages = (p: Pipe): string => git(p, `log --format=%B main..${B}`);
export const stops = (p: Pipe): string[] => comments(p).filter((c) => c.includes('<!-- zforge:road-stop '));
export const ignored = (p: Pipe): string[] => comments(p).filter((c) => c.includes('<!-- zforge:road-ignored -->'));
export const specReady = (p: Pipe): string => comments(p).find((c) => c.includes('<!-- zforge:spec-ready ')) ?? '';
export const deployed = (p: Pipe): boolean => existsSync(join(p.dir, 'deployed.json'));
/** Lines for src/feature.js: more than the limit of a small change. */
export const BIG = `module.exports = 1;${'\\n// more'.repeat(40)}`;

/** The spec, drafted and approved; with `small`, the label is on from the start. */
export const toBuild = (p: Pipe, small = true, extra: NodeJS.ProcessEnv = {}): void => {
  if (small) label(p, 'zforge:small');
  expect(ok(p.job('run', ISSUE, extra)).out).toContain('stage await-spec-approval');
  p.approve('spec');
};
/** A small change that is built, reviewed and waits for its deploy. */
export const toDeploy = (p: Pipe): void => {
  toBuild(p);
  const j = ok(p.job('run', LABELED));
  expect(j.stage, j.out).toBe('deploy');
};
/** A push to main by a person. */
export const pushMain = (p: Pipe, file: string, text: string): void => {
  p.n += 1;
  const h = join(p.dir, `main${p.n}`);
  sh(p.dir, `git clone -q -b main "${p.origin}" "${h}" && cd "${h}" && git config user.email h@h && git config user.name human && mkdir -p "$(dirname ${file})" && echo '${text}' > ${file} && git add ${file} && git commit -qm other && PUSHER=alice git push -q origin HEAD`);
};
