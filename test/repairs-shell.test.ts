import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runHarnessScript } from '../src/ci/script.js';
import { BOT_EMAIL, BOT_NAME } from '../src/bot.js';

const script = runHarnessScript('cmd', '', null, [], 'local');
const dir = mkdtempSync(join(tmpdir(), 'zforge-prtext-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the description reads a test record only from a commit of zforge', () => {
  const fn = /^pr_text\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)![0];
  const run = (committer: { name: string; email: string }, n: number): string => {
    const repo = join(dir, `r${n}`);
    mkdirSync(join(repo, 'ev'), { recursive: true });
    writeFileSync(join(repo, 'ev/test-result.json'), '{"exitCode":0}');
    const env = { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: committer.name, GIT_COMMITTER_EMAIL: committer.email, GIT_CONFIG_GLOBAL: '/dev/null' };
    execFileSync('bash', ['-c', 'git init -q . && git add -A && git commit -qm x && git update-ref refs/remotes/tip HEAD'], { cwd: repo, env });
    return execFileSync('bash', ['-c', `set -uo pipefail
fetch_tip() { RTIP="$(git rev-parse HEAD)"; }
code_sig() { :; }
fgit() { if [ "$1" = fetch ]; then return 1; fi; git "$@"; }
tcli() { cat "$PRT/$ID/test-result.json"; }
EV=ev ID=c RUNNER_TEMP="${dir}" BASE_SHA=HEAD ZFORGE_CONFIG=c GITHUB_REPOSITORY=o/r FR=f ORIGIN_URL=o
${fn}pr_text`], { cwd: repo, env, encoding: 'utf8' }).trim();
  };
  it('keeps zforge\'s own and marks any other', () => {
    expect(run({ name: BOT_NAME, email: BOT_EMAIL }, 1)).toBe('{"exitCode":0}');
    expect(run({ name: 'agent', email: 'agent@x' }, 2)).toBe('{"untrusted":true}');
  });
});

describe('the test run fetches the branch only where its answer is used', () => {
  it('not after a work tree that could not be brought to the pushed code', () => {
    expect(script).toContain('if [ "$phase" = tests ] && [ -z "${SYNC_FAILED:-}" ]; then');
  });
});
