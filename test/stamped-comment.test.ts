import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { runHarnessScript } from '../src/ci/script.js';

const script = runHarnessScript('cmd', '', null, [], 'local');
const fn = /^stamped_comment\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)![0];
const say = (names: string, was: string): string =>
  execFileSync('bash', ['-c', `set -euo pipefail\ncomment() { printf '%s' "$1"; }\n${fn}stamped_comment "$1" "s p t" "$2"`, '-', names, was], { encoding: 'utf8' })
    .replace(/^<!-- zforge:stamped spec=s plan=p ticket=t -->\n/, '');

describe('what a new stamp says, decided per document', () => {
  const NEW = (what: string): string => `**zforge recorded ${what}. An approval older than that text does not count.**`;
  const box = (what: string): string => `> [!IMPORTANT]\n> **Your turn: approve ${what} again**, unless the label was added after this comment, or zforge goes on by itself.`;
  it('a first plan beside a recorded spec is not called changed', () => {
    expect(say(' plan.md', 'abc none')).toBe(NEW('the plan'));
    expect(say(' spec.md plan.md', 'none none')).toBe(NEW('the spec and the plan'));
  });
  it('a changed document asks for its approval again', () => {
    expect(say(' spec.md', 'abc none')).toBe(`**The spec changed. Approvals of it from before the change no longer count.**\n\n${box('the spec')}`);
    expect(say(' spec.md plan.md', 'abc def')).toBe(`**The spec and the plan changed. Approvals of them from before the change no longer count.**\n\n${box('the spec and the plan')}`);
    expect(say(' spec.md plan.md', 'abc none')).toBe(`**The spec changed. Approvals of it from before the change no longer count.**\n\n${box('the spec')}\n\nzforge also recorded the plan. An approval older than that text does not count.`);
  });
  it('a changed ticket voids the approvals of the spec', () => {
    expect(say(' ticket.md', 'abc def')).toBe(`**The ticket changed. Approvals of the spec from before the change no longer count.**\n\n${box('the spec')}`);
    expect(say(' ticket.md', 'none none')).toBe(NEW('the ticket'));
  });
});
