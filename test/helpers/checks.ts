// What the pipeline tests of the lint and type checks (test/workflow-exec-pipeline-checks*.test.ts) share. The commands are
// small shell scripts of the project; they note each of their runs in a file outside the copies.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import type { ChecksRecord } from '../../src/checks/record.js';
import { read, say } from './merge-line.js';
import { COMMENT, EV, pipeline, sh, zforgeYaml, type Pipe } from './workflow-exec-pipeline.js';

type Run = ReturnType<Pipe['job']>;
export const ok = (j: Run): Run => {
  expect(j.rc, j.out).toBe(0);
  return j;
};
export const stages = (out: string): string[] => [...out.matchAll(/^iteration [0-9]+: (?:tier [a-z]+ )?stage ([a-z-]+)/gm)].map((m) => m[1]!);
export const comments = (p: Pipe): string[] => (read(p, 1).comments as string[]).map((c) => c.replace(/\u200b/g, ''));
export const waitComments = (p: Pipe): string[] => comments(p).filter((c) => c.startsWith('<!-- zforge:await-checks '));
export const record = (p: Pipe): ChecksRecord => JSON.parse(p.remoteFile(`${EV}/checks.json`)) as ChecksRecord;
export const comment = (p: Pipe, text: string): Run => p.job('run', { ...COMMENT, COMMENT_ID: String(say(p, 1, text)) });
export const deployed = (p: Pipe): boolean => existsSync(join(p.dir, 'deployed.json'));
export const agentRuns = (p: Pipe, stage: string): number => readFileSync(p.log, 'utf8').split('\n').filter((l) => l === `claude stage=${stage}`).length;
/** How often a command ran, on the change or on the default branch. */
export const lintRuns = (p: Pipe, kind: 'lint' | 'types' = 'lint'): number => {
  const file = join(p.dir, `${kind}-runs`);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
};

/** The build writes a line the lint command finds, or none. */
export const BAD: NodeJS.ProcessEnv = { AGENT_CONTENT: 'BAD one' };
export const GOOD: NodeJS.ProcessEnv = {};
/** The fix round takes the line out. */
export const REPAIR = `echo 'module.exports = 1;' > src/feature.js; git commit -qam "fix: lint"; git push -q origin HEAD`;

/** A fix round that changes the code and leaves the line, as a repair that does not hold. */
export const TRY_AGAIN = `echo '// tried' >> src/feature.js; git commit -qam "fix: tried"; git push -q origin HEAD`;

/** `file:line: bad <word>` for every `BAD <word>` below src/; 1 when there is one. */
const script = (log: string): string => `echo run >> '${log}'\n! grep -rn BAD src 2> /dev/null | sed 's/:BAD /: bad /' | grep .\n`;

export interface Checked { types?: boolean; none?: boolean; yaml?: (text: string) => string; opts?: Parameters<typeof pipeline>[1]; lint?: (log: string) => string }

/** A pipeline whose default branch holds the commands' scripts in tools/ and names them in zforge.yaml. */
export function checked(name: string, o: Checked = {}): Pipe {
  const commands = o.none ? '' : `  lintCommand: sh tools/lint.sh\n${o.types ? '  typeCommand: sh tools/types.sh\n' : ''}`;
  const yaml = (o.yaml ?? ((t) => t))(zforgeYaml().replace('  testCommand: npm test\n', `  testCommand: npm test\n${commands}`));
  const p = pipeline(name, { yaml, ...o.opts });
  const dir = join(p.dir, 'tools-seed');
  sh(p.dir, `git clone -q -b main "${p.origin}" "${dir}" && mkdir -p "${dir}/tools"`);
  for (const kind of ['lint', 'types'] as const) {
    const text = (kind === 'lint' ? o.lint : undefined) ?? script;
    sh(dir, `printf '%s' "$SCRIPT" > tools/${kind}.sh`, { ...process.env, SCRIPT: text(join(p.dir, `${kind}-runs`)) });
  }
  sh(dir, 'git add tools && git -c user.name=h -c user.email=h@h commit -qm "tools: checks" && git push -q origin HEAD');
  return p;
}
