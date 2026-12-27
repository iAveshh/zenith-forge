import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRELUDE_CORE } from '../src/ci/script.js';
import { STOP_FUNCTIONS, stopCall, TRY } from '../src/ci/stop-shell.js';
import { stopText } from '../src/github/layout.js';
import { signed } from '../src/github/signature.js';

/** The prelude's own functions, as a step has them; gh writes the body it is given to a file. */
const fn = (name: string): string => {
  const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(PRELUDE_CORE)?.[0];
  if (m === undefined) throw new Error(`no function ${name}`);
  return m;
};
const FNS = [fn('sign'), fn('post_why'), STOP_FUNCTIONS, fn('comment')].join('\n');

function run(script: string, env: Record<string, string> = {}): { body: string; log: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'stop-'));
  const log = execFileSync('bash', ['-c', `set -euo pipefail\ngh() { printf '%s' "$5" > body; }\nRUN_URL=https://x/o/r/actions/runs/9\n${FNS}\n${script}`], { cwd: dir, encoding: 'utf8', env: { PATH: process.env['PATH']!, ...env } });
  return { body: readFileSync(join(dir, 'body'), 'utf8'), log, dir };
}

describe('the shell function stopped', () => {
  const why = 'protected files on `zforge/x` differ';
  const todo = 'comment `/zforge` to try again, not $(touch evil) and not `touch evil`.';
  const more = 'Line one.\n\n```\n$(touch evil) `touch evil` "q" \\n\n```';
  // The values come from variables, as an agent-controlled value would: they are never read as commands.
  const env = { WHY: why, TODO: todo, MORE: more };

  it('posts the bytes of stopText, on a pull request and on a ticket, and runs nothing in a value', () => {
    const pr = run('PR=5 ISSUE=7\nstopped "$WHY" "$TODO" "$MORE"', env);
    expect(pr.body).toBe(signed(stopText({ why, todo, more })));
    expect(existsSync(join(pr.dir, 'evil'))).toBe(false);
    const ticket = run('PR="" ISSUE=7\nstopped "$WHY" "$TODO"', env);
    expect(ticket.body).toBe(signed(`<!-- zforge:stopped -->\n${stopText({ why, todo })}`));
  });

  it('writes a trusted text with backticks as it is, and expands its variables', () => {
    const r = run(`PR=5 ISSUE=""\nID=issue-1\n${stopCall('`zforge/$ID` is "odd"', TRY, 'Run `touch evil` yourself.')}`);
    expect(r.body).toBe(signed(stopText({
      why: '`zforge/issue-1` is "odd"',
      todo: 'comment `/zforge` to try again. If it stops again, open the [run log](https://x/o/r/actions/runs/9).',
      more: 'Run `touch evil` yourself.',
    })));
    expect(existsSync(join(r.dir, 'evil'))).toBe(false);
  });

  it('says how to start again where no comment can: before there is a pull request', () => {
    expect(run(`PR="" ISSUE=7\n${stopCall('x', TRY)}`).body).toContain('> **What to do:** to try again, remove the label `zforge` from this issue and add it again. If it stops again');
  });

  it('keeps why and what to do on one line each, so a value cannot leave the box', () => {
    expect(run('PR=5\nstopped "$WHY" "$TODO"', { WHY: 'a\nb', TODO: 'c\r\n\n> [!IMPORTANT]' }).body).toBe(signed(stopText({ why: 'a b', todo: 'c   > [!IMPORTANT]' })));
  });
});
