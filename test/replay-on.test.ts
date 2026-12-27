// replay_on, executed with a stub fgit.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { KEEP_UNPUSHED } from '../src/ci/script.js';

describe('replay_on', () => {
  it('fails when the commits cannot be listed, instead of returning the tip unchanged', () => {
    const fn = KEEP_UNPUSHED.slice(KEEP_UNPUSHED.indexOf('replay_on() {'), KEEP_UNPUSHED.indexOf('keep_unpushed() {'));
    const r = spawnSync('bash', ['-c', `set -euo pipefail\nfgit() { return 1; }\n${fn}\nif new="$(replay_on fork tip head)"; then echo "kept $new"; else echo refused; fi`], { encoding: 'utf8' });
    expect(r.stdout.trim(), r.stderr).toBe('refused');
  });
});

describe('keep_unpushed', () => {
  it('says on the PR that the builder\'s "not pushed" comment is out of date, once the fix is put on top', () => {
    // Stubs: the agent left commit "head", the branch moved to "tip" (same tree as the fork), the push works.
    const stubs = `PRE_HEAD=pre PRE_REMOTE_TIP=pre ORIGIN_URL=o GITDIR=g ID=issue-1 PROTECTED=(p)
tgit() { echo head; }; fresh_repo() { :; }; own_sha() { echo tip; }; comment() { echo "comment: $1"; }; post_why() { echo "posted: $1"; }
fgit() { case "$1 \${2:-}" in "merge-base --is-ancestor") [ "$3" != head ];; "merge-base "*) echo fork;; "rev-parse "*) echo tree;; *) :;; esac; }`;
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${KEEP_UNPUSHED}\n${stubs}\nreplay_on() { echo new; }\nkeep_unpushed 0`], { encoding: 'utf8' });
    expect(r.stdout, r.stderr).toMatch(/posted: \*\*Your fix is on `zforge\/issue-1`[\s\S]*not pushed is out of date/);
    expect(r.stdout).not.toContain('comment:');
  });
});
