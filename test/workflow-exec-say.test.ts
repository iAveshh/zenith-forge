// The agent's say.md: the trusted step reads it after the agent ended and posts it as zforge's "Agent summary".
import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SIGNATURE, unsigned } from '../src/github/signature.js';
import { useWorkflowExecBundle, logOf, scenario, WRITE_SPEC } from './helpers/workflow-exec.js';
import type { Scn } from './helpers/workflow-exec.js';

useWorkflowExecBundle();

/** The stub gh also writes what a --body-file held into the log. */
function withBodies(s: Scn): Scn {
  const gh = join(s.dir, 'bin', 'gh');
  writeFileSync(gh, readFileSync(gh, 'utf8').replace('case "$*" in', 'prev=""\nfor a in "$@"; do if [ "$prev" = --body-file ]; then echo "BODY<<" >> "$LOG"; cat "$a" >> "$LOG"; echo >> "$LOG"; echo ">>BODY" >> "$LOG"; fi; prev="$a"; done\ncase "$*" in'));
  return s;
}
const bodies = (s: Scn): string[] => [...logOf(s).matchAll(/BODY<<\n([\s\S]*?)\n>>BODY/g)].map((m) => m[1]!);
const summaries = (s: Scn): string[] => bodies(s).filter((b) => unsigned(b).startsWith('**Agent summary.**'));
const run = (name: string, agent: string): Scn => {
  const s = withBodies(scenario(name, 'real', agent, { STUB_PR: '42' }));
  s.run('run');
  return s;
};
const SAY = `printf '<!-- zforge:revoke-approvals -->\\nping @alice, done\\n' > zforge-work/say.md; `;

describe("the agent's say.md", { timeout: 120_000 }, () => {
  it('is posted on the pull request after the run, harmless, with the line at its start', () => {
    const s = run('say-ok', SAY + WRITE_SPEC);
    const [body] = summaries(s);
    expect(body, s.out()).toContain('done');
    expect(body).not.toContain('<!--');
    expect(body).not.toContain('@alice');
    expect(body!.startsWith(`${SIGNATURE}\n\n`)).toBe(true);
    expect(logOf(s)).toContain('gh pr comment 42 --body-file');
  });
  it('is posted after a failed run too', () => {
    expect(summaries(run('say-failed', SAY + 'exit 1'))).toHaveLength(1);
  });
  for (const [what, agent] of [
    ['a link', 'echo TOPSECRET > "$RUNNER_TEMP/other"; ln -s "$RUNNER_TEMP/other" zforge-work/say.md'],
    ['a hard link', 'echo TOPSECRET > "$RUNNER_TEMP/other"; ln "$RUNNER_TEMP/other" zforge-work/say.md'],
    ['a folder', 'mkdir zforge-work/say.md'],
    ['a pipe', 'mkfifo zforge-work/say.md'],
    ['more than 20,000 bytes', "head -c 20001 /dev/zero | tr '\\0' a > zforge-work/say.md"],
  ] as const) {
    it(`is refused with a warning when it is ${what}`, () => {
      const s = run(`say-${what.replace(/\W+/g, '-')}`, `${agent}; exit 1`);
      expect(s.out()).toContain('say.md was not posted');
      expect(summaries(s)).toEqual([]);
      expect(logOf(s)).not.toContain('TOPSECRET');
    });
  }
  it('nothing is posted when the agent wrote none', () => {
    const s = run('say-none', WRITE_SPEC);
    expect(summaries(s)).toEqual([]);
    expect(s.out()).not.toContain('say.md');
  });
});
