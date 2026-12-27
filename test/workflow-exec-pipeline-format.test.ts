// Part of the former workflow-exec-pipeline.test.ts, split so vitest can run the parts in parallel. Shared set-up: helpers/workflow-exec-pipeline.ts.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { usePipelineBundle, STACK_KEYS, EV, ISSUE, LABELED, comments, formatCommits, git, mode, pipeline, sh, tested, toVerified } from './helpers/workflow-exec-pipeline.js';
import { signed, unsigned } from '../src/github/signature.js';

usePipelineBundle();

describe('trusted format step (stack.formatCommand)', { timeout: 600_000 }, () => {
  it('a formatter that rewrites a changed file gives one zforge-bot format commit, and the tests run on the formatted tree', () => {
    const p = pipeline('fmt', { format: true });
    const j3 = toVerified(p);
    expect(j3.rc, j3.out).toBe(0);
    expect(j3.out).toContain('stage build');
    expect(j3.out).toContain('stage verify');
    expect(j3.stage).toBe('deploy');
    // Once after build (committed) and once after verify (already formatted, no commit).
    expect(formatCommits(p)).toEqual(['zforge-bot|zforge-bot|format: node fmt.js']);
    expect(j3.out).toContain('format: the code of the change was already formatted');
    const c = git(p, "log --format=%H --grep='^format: ' refs/heads/zforge/issue-1");
    expect(git(p, `diff --name-only ${c}~1 ${c}`)).toBe('src/feature.js');
    expect(p.remoteFile('src/feature.js')).toBe('// formatted\nmodule.exports = 1;');
    // Both trusted test runs saw the formatted code, and the verified code is the formatted code.
    expect(tested(p)).toEqual(['// formatted\nmodule.exports = 1;\n', '// formatted\nmodule.exports = 1;\n']);
    expect(git(p, 'log -1 --format=%B refs/heads/zforge/issue-1')).toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
    // It ran like the trusted tests: a minimal env and no evidence folder; its output only in the log.
    for (const l of readFileSync(join(p.dir, 'FMT_RAN'), 'utf8').trim().split('\n')) {
      expect(l).toMatch(/^plain \[.*\] false$/);
      for (const k of JSON.parse(l.slice(6, l.lastIndexOf(' '))) as string[]) expect(['CI', 'HOME', 'LANG', 'PATH', 'TMPDIR', 'PWD', 'SHLVL', '_', ...STACK_KEYS]).toContain(k);
    }
    expect(j3.out).toContain('format: fmt: formatted');
    expect(JSON.stringify(p.gh())).not.toContain('fmt:');
    // The formatted, verified code deploys.
    const d = p.job('deploy', LABELED);
    expect(d.rc, d.out).toBe(0);
    expect(JSON.parse(p.remoteFile(`${EV}/deploy.json`)).success).toBe(true);
  });
  it('a formatter that also touches another file, creates one and deletes one: only the changed file is kept', () => {
    const p = pipeline('fmtwide', { format: true });
    mode(p, 'wide');
    const j3 = toVerified(p);
    expect(j3.rc, j3.out).toBe(0);
    expect(j3.stage).toBe('deploy');
    expect(formatCommits(p)).toHaveLength(1);
    const c = git(p, "log --format=%H --grep='^format: ' refs/heads/zforge/issue-1");
    expect(git(p, `diff --name-status ${c}~1 ${c}`)).toBe('M\tsrc/feature.js');
    expect(git(p, 'ls-tree -r --name-only refs/heads/zforge/issue-1')).toContain('deploy.js');
    expect(git(p, 'ls-tree -r --name-only refs/heads/zforge/issue-1')).not.toContain('src/new.js');
    expect(p.remoteFile('test.js')).not.toContain('// formatted');
    // The verify run's format changed only files outside the change: a plain log line (no warning), no second commit,
    // and the tree restored.
    expect(j3.out).toContain('format: the format command changed only files outside the change; they were restored, nothing to commit');
    expect(j3.out).not.toContain('::warning::the format command changed');
    expect(existsSync(join(j3.ws, 'deploy.js'))).toBe(true);
    expect(existsSync(join(j3.ws, 'src/new.js'))).toBe(false);
    expect(readFileSync(join(j3.ws, 'test.js'), 'utf8')).not.toContain('// formatted');
  });
  it('a verify run that stopped and then got a format commit says it did not finish, not that it reviewed the code', () => {
    const p = pipeline('fmtlatefail', { format: true });
    mode(p, 'late');
    const j3 = toVerified(p, { AGENT_EXIT_FAIL_AT: 'verify' });
    expect(j3.rc, j3.out).not.toBe(0);
    expect(formatCommits(p)).toHaveLength(1);
    expect(comments(p)).toContainEqual(signed('**Not marked as verified yet.**\n\nThe verification was not recorded: the verify agent run did not finish.'));
    expect(comments(p).join('\n')).not.toContain('after the verify run reviewed the code');
  });
  it('a failing formatter gives a warning and no commit; the run goes on with the unformatted code', () => {
    const p = pipeline('fmtfail', { format: true });
    mode(p, 'fail');
    const j3 = toVerified(p);
    expect(j3.rc, j3.out).toBe(0);
    expect(j3.stage).toBe('deploy');
    expect(j3.out).toContain('::warning::the format command failed or timed out');
    expect(j3.out).toContain('format: the format command failed (exit 2)');
    // Its output is in the log, made safe, and in no comment.
    expect(j3.out).toContain('format: fmt: 1 file is not formatted  error fake');
    expect(j3.out).not.toContain('::error::fake');
    expect(JSON.stringify(p.gh())).not.toContain('fmt:');
    expect(formatCommits(p)).toEqual([]);
    expect(p.remoteFile('src/feature.js')).toBe('module.exports = 1;');
    expect(tested(p)).toEqual(['module.exports = 1;\n', 'module.exports = 1;\n']);
  });
  it('a hostile formatter that rewrites its inputs and the keep list, and edits an out-of-set file: nothing out of set is committed', () => {
    const p = pipeline('fmthostile', { format: true });
    mode(p, 'hostile');
    const j3 = toVerified(p);
    expect(j3.rc, j3.out).toBe(0);
    expect(readFileSync(join(p.dir, 'HOSTILE_SAW'), 'utf8')).toContain('args');
    // The change's own file is formatted and committed; test.js never is.
    expect(p.remoteFile('src/feature.js')).toBe('// formatted\nmodule.exports = 1;');
    for (const c of git(p, "log --format=%H --grep='^format: ' refs/heads/zforge/issue-1").split('\n').filter(Boolean)) {
      expect(git(p, `diff --name-only ${c}~1 ${c}`)).toBe('src/feature.js');
    }
    expect(git(p, 'diff --name-only main refs/heads/zforge/issue-1 -- test.js')).toBe('');
    expect(readFileSync(join(j3.ws, 'test.js'), 'utf8')).not.toContain('// hostile');
  });
  it('a verify run that made a format commit records no verification; verify runs again and verifies the formatted code', () => {
    const p = pipeline('fmtlate', { format: true });
    mode(p, 'late');
    const j3 = toVerified(p);
    expect(j3.rc, j3.out).toBe(0);
    expect(formatCommits(p)).toHaveLength(1);
    expect(j3.out).toContain('format: a format commit was made after the verify run reviewed the code; no verification is recorded for this run');
    expect(j3.out).toContain('format: stage verify runs again, on the formatted code');
    expect((p.gh()['comments'] as string[]).some((c) => unsigned(c).startsWith("**Not marked as verified yet.**\n\nThe verification was not recorded: zforge's format step committed formatting changes after the verify run reviewed the code"))).toBe(true);
    expect(readFileSync(p.log, 'utf8').match(/claude stage=verify/g)).toHaveLength(2);
    // The persist after the formatting verify run recorded none; the second verify recorded the formatted code.
    const c = git(p, "log --format=%H --grep='^format: ' refs/heads/zforge/issue-1");
    const firstVerify = git(p, `log --format=%H --grep='(verify)' --reverse ${c}..refs/heads/zforge/issue-1`).split('\n')[0]!;
    expect(git(p, `log -1 --format=%B ${firstVerify}`)).toContain('Zforge-Verified-Code: none');
    expect(git(p, 'log -1 --format=%B refs/heads/zforge/issue-1')).toContain(`Zforge-Verified-Code: ${p.codeSig(p.tip())}`);
    expect(p.remoteFile('src/feature.js')).toBe('// formatted\nmodule.exports = 1;');
    expect(j3.stage).toBe('deploy');
  });
  it('a formatter that commits on every verify run: one repeat, then the job stops without a verification', () => {
    const p = pipeline('fmtalways', { format: true });
    mode(p, 'always');
    const j3 = toVerified(p);
    expect(j3.rc, j3.out).not.toBe(0);
    expect(j3.out.match(/format: stage verify runs again, on the formatted code/g)).toHaveLength(1);
    expect(j3.out).toContain('::error::stage verify repeated without progress');
    expect(readFileSync(p.log, 'utf8').match(/claude stage=verify/g)).toHaveLength(2);
    expect(git(p, 'log -1 --format=%B refs/heads/zforge/issue-1')).toContain('Zforge-Verified-Code: none');
    expect(j3.stage).toBe('');
  });
  it('a build format commit followed by a verify whose sync fails: neither the format reason nor the repeat', () => {
    const p = pipeline('fmtsync', { format: true });
    const at = '    if ! sync_to_pushed; then\n      SYNC_FAILED=1';
    expect(p.job('run', ISSUE).rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    const r = p.job('run', LABELED, {}, (run) => { expect(run).toContain(at); return run.replace(at, '    if [ "$stage" = verify ] || ! sync_to_pushed; then\n      SYNC_FAILED=1'); });
    // Build formatted and committed; the verify run's sync failed, so its format step never ran.
    expect(formatCommits(p)).toHaveLength(1);
    expect(r.out).toContain('::warning::the work tree could not be brought to the pushed code');
    expect(r.out).not.toContain('format: a format commit was made after the verify run reviewed the code');
    expect(r.out).not.toContain('format: stage verify runs again');
    const comments = p.gh()['comments'] as string[];
    expect(comments.some((c) => c.includes("zforge's format step committed formatting changes"))).toBe(false);
    // No repeat was granted: one verify agent run (the work tree was still the pushed code, so it may verify).
    expect(readFileSync(p.log, 'utf8').match(/claude stage=verify/g)).toHaveLength(1);
    expect(r.rc === 0 ? r.stage : 'stopped').toMatch(/^(deploy|stopped)$/);
    if (r.rc !== 0) expect(r.out).toContain('::error::stage verify repeated without progress');
  });
  it('a lost lease on the format push: a warning, no format commit then, and the run goes on', () => {
    const p = pipeline('fmtlease', { format: true });
    const anchor = 'elif ! fgit push -q --force-with-lease="refs/heads/zforge/$ID:$RTIP"';
    const h = join(p.dir, 'racer');
    const j1 = p.job('run', ISSUE);
    expect(j1.rc, j1.out).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    sh(p.dir, `git clone -q -b zforge/issue-1 "${p.origin}" racer && cd racer && git config user.email h@h && git config user.name human`);
    const race = (run: string): string => {
      expect(run).toContain(anchor);
      return run.replace(anchor, `elif [ ! -e "${h}.raced" ] && touch "${h}.raced" && (cd "${h}" && "$ZFORGE_GIT" fetch -q origin zforge/issue-1 && "$ZFORGE_GIT" reset -q --hard FETCH_HEAD && "$ZFORGE_GIT" commit -q --allow-empty -m "human race" && "$ZFORGE_GIT" push -q origin HEAD:refs/heads/zforge/issue-1) && false; then :\n    ${anchor}`);
    };
    const j3 = p.job('run', LABELED, {}, race);
    expect(existsSync(`${h}.raced`)).toBe(true);
    expect(j3.out).toContain('::warning::the format commit could not be pushed (a concurrent push to zforge/issue-1?)');
    // Build's format was dropped and the race commit kept; verify then formatted (no verification that run) and verified again.
    expect(git(p, 'log --format=%s refs/heads/zforge/issue-1')).toContain('human race');
    expect(j3.rc, j3.out).toBe(0);
    expect(formatCommits(p)).toHaveLength(1);
    expect(j3.stage).toBe('deploy');
  });
  it('a protected file in the changed set and the keep list (forged by a mutation) drops the whole format commit', () => {
    const p = pipeline('fmtprot', { format: true });
    mode(p, 'protected');
    const set = `while IFS= read -r -d '' e; do FMT_SET["$e"]=1; done < "$d/changed"`;
    const p2 = p;
    const j1 = p2.job('run', ISSUE);
    expect(j1.rc).toBe(0);
    p2.approve('spec');
    expect(p2.job('run', LABELED).rc).toBe(0);
    p2.approve('plan');
    const r = p2.job('run', LABELED, {}, (run) => {
      expect(run).toContain(set);
      return run.replace(set, `${set}\n  FMT_SET[.claude/settings.json]=1; printf '%s\\0' .claude/settings.json >> "$d/changed"; printf 'nothing\\0' > "$d/protected"`);
    });
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain('::warning::the formatted files could not be taken safely');
    expect(formatCommits(p2)).toEqual([]);
    expect(git(p2, 'diff --name-only main refs/heads/zforge/issue-1 -- .claude')).toBe('');
    expect(readFileSync(join(r.ws, '.claude/settings.json'), 'utf8')).toBe('{}\n');
  });
  it('a tree that cannot be restored after the format stops the run', () => {
    const p = pipeline('fmtstop', { format: true });
    const at = 'format_to "$target" || {';
    const j1 = p.job('run', ISSUE);
    expect(j1.rc).toBe(0);
    p.approve('spec');
    expect(p.job('run', LABELED).rc).toBe(0);
    p.approve('plan');
    const r = p.job('run', LABELED, {}, (run) => { expect(run).toContain(at); return run.replace(at, 'false || {'); });
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain('::error::the work tree could not be brought back to the code of zforge/issue-1 after the format command; stopping');
    expect(r.out).not.toContain('tests passed');
  });
  it('a formatter that writes into zforge-evidence/ changes nothing there', () => {
    const p = pipeline('fmtev', { format: true });
    mode(p, 'evidence');
    const j3 = toVerified(p);
    expect(j3.rc, j3.out).toBe(0);
    expect(j3.stage).toBe('deploy');
    expect(p.remoteFile(`${EV}/spec.md`)).toContain('# Spec');
    expect(git(p, 'log -p refs/heads/zforge/issue-1 -- zforge-evidence')).not.toContain('forged by the formatter');
    expect(readFileSync(join(j3.ws, EV, 'spec.md'), 'utf8')).toContain('# Spec');
    const c = git(p, "log --format=%H --grep='^format: ' refs/heads/zforge/issue-1");
    expect(git(p, `diff --name-only ${c}~1 ${c}`)).toBe('src/feature.js');
  });
});
