// A build or fix run stopped at the time or step limit, executed: the rendered workflow, the real CLI, real git and a
// stub claude that commits without pushing, leaves files behind and then hangs or ends at its step limit.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { usePipelineBundle, COMMENT, ISSUE, LABELED, comments, pipeline, sh, toVerified, zforgeYaml } from './helpers/workflow-exec-pipeline.js';
import type { Obj, Pipe } from './helpers/workflow-exec-pipeline.js';

usePipelineBundle();

const BR = 'refs/heads/zforge/issue-1';
const git = (p: Pipe, args: string): string => sh(p.dir, `git --git-dir="${p.origin}" ${args}`);
const all = (p: Pipe): string[] => [...comments(p), ...((p.gh()['issueComments'] ?? []) as string[])];
const failed = (p: Pipe): string => all(p).filter((c) => c.includes('**zforge stopped: the run failed while ')).join('\n');
const subjects = (p: Pipe): string[] => git(p, `log --format=%s main..${BR}`).split('\n');
const files = (p: Pipe): string[] => git(p, `ls-tree -r --name-only ${BR}`).split('\n');
const WIP = 'zforge: unfinished work of a stopped build run';
const prompt = (p: Pipe, stage: string): string => readFileSync(`${p.log}.prompt-${stage}`, 'utf8');
/** The deadline in seconds instead of 20 minutes: the real timeout stops the stub. */
const SHORT = (r: string): string => {
  expect(r).toContain('HARNESS_TIMEOUT=1200');
  return r.replace('HARNESS_TIMEOUT=1200', 'HARNESS_TIMEOUT=8');
};
const COMMIT = 'mkdir -p src && echo "module.exports = 1;" > src/feature.js && git add src/feature.js && git commit -qm "feat: task 1"';
const LEFT = 'echo "module.exports = 2;" > src/helper.js && echo "// more" >> test.js';
const stop = (todo: string, extra: NodeJS.ProcessEnv = {}, at = 'build'): NodeJS.ProcessEnv => ({ AGENT_STOP_AT: at, AGENT_STOP_DO: todo, ...extra });
const STEPS: NodeJS.ProcessEnv = { AGENT_STOP_STEPS: '1', ERROR_FIXTURE: resolve('test/fixtures/claude-run-max-turns.json') };
/** Spec and plan approved, then the build job in which the stub does `extra`. */
function stopped(name: string, extra: NodeJS.ProcessEnv, opts: Obj = {}): { p: Pipe; j: ReturnType<Pipe['job']> } {
  const p = pipeline(name, opts);
  const j = toVerified(p, extra, SHORT);
  expect(j.rc, j.out).not.toBe(0);
  return { p, j };
}

describe('a build or fix run stopped at a limit keeps its work', { timeout: 600_000 }, () => {
  it('time limit: unpushed commits and uncommitted files go to the branch, not counted as built, and the next build goes on', () => {
    const yaml = zforgeYaml().replace('baselineTests: false', 'baselineTests: true');
    const { p, j } = stopped('kept-time', stop(`${COMMIT} && ${LEFT}`), { yaml });
    expect(j.out).not.toContain('nothing is wrong');
    expect(subjects(p)).toContain('feat: task 1');
    expect(subjects(p), j.out).toContain(WIP);
    expect(p.remoteFile('src/helper.js')).toBe('module.exports = 2;');
    expect(p.remoteFile('test.js')).toContain('// more');
    const wip = git(p, `log -1 --format=%H --grep='^${WIP}$' ${BR}`);
    expect(git(p, `log -1 --format=%an%n%B ${wip}`)).toBe(`zforge-bot\n${WIP}`);
    expect(failed(p)).toContain('the agent was stopped after 0 minutes, before it finished.**');
    expect(failed(p)).toContain('**What to do:** comment `/zforge` to try this step again.');
    expect(failed(p)).toContain(`The unfinished work is on \`zforge/issue-1\` (commit ${wip.slice(0, 10)}). It is not counted as built: the next build run goes on from it.`);
    expect(files(p)).not.toContain('zforge-evidence/issue-1/test-result.json');
    expect(git(p, `log -1 --format=%B --grep='^Zforge-Verified-Code: ' ${BR}`)).toContain('Zforge-Verified-Code: none');
    const baseline = p.remoteFile('zforge-evidence/issue-1/baseline.json');
    expect(baseline).toMatch(/"measured": ?true/);
    expect(prompt(p, 'build')).toContain(' Time limit: zforge stops this run after 0 minutes.');
    expect(prompt(p, 'build')).not.toContain('Earlier work:');

    const next = p.job('run', COMMENT, { AGENT_CONTENT: 'module.exports = 3;' });
    expect(next.rc, next.out).toBe(0);
    expect(next.out).toContain('stage build');
    expect(next.out).toContain('stage verify');
    expect(prompt(p, 'build')).toContain(' Earlier work: this branch already has code outside zforge-evidence/.');
    expect(prompt(p, 'verify')).not.toContain('Earlier work:');
    expect(p.remoteFile('src/helper.js')).toBe('module.exports = 2;');
    expect(p.remoteFile('zforge-evidence/issue-1/baseline.json')).toBe(baseline);
  });

  it('a reviewer STOP of the stopped run holds the saved work: a build that adds nothing is not deployed', () => {
    const said = 'node "$FAKE_STREAM" none none "$FIXTURE"';
    const { p, j } = stopped('kept-stop', stop(`${COMMIT} && ${LEFT} && ${said}`, { AGENT_STOP: 'build' }));
    expect(subjects(p), j.out).toContain(WIP);
    const next = p.job('run', COMMENT, { AGENT_IDLE_AT: 'build' });
    expect(next.rc, next.out).toBe(0);
    expect(next.out).not.toContain('stage deploy');
    expect(next.stage, next.out).toBe('');
    expect(all(p).filter((c) => c.includes('The migration drops the accounts table.')), next.out).toHaveLength(1);
  });

  it('step limit with nothing committed: the files are saved', () => {
    const { p, j } = stopped('kept-steps', stop(`mkdir -p src && ${LEFT} && git init -q nested && git -C nested -c user.name=a -c user.email=a@b commit -q --allow-empty -m n`, STEPS));
    expect(subjects(p), j.out).toContain(WIP);
    expect(p.remoteFile('src/helper.js')).toBe('module.exports = 2;');
    expect(failed(p)).toContain('limit of steps before it finished.');
    expect(failed(p)).toContain('The unfinished work is on `zforge/issue-1` (commit ');
    expect(files(p).filter((f) => f.startsWith('nested'))).toEqual([]);
  });

  it('an untracked file that can hold a credential is not published', () => {
    const { p } = stopped('kept-env', stop(`mkdir -p src && ${LEFT} && echo "A=1" > .env.local && echo k > src/site.key`, STEPS));
    expect(files(p)).toContain('src/helper.js');
    expect(files(p)).not.toContain('.env.local');
    expect(files(p)).not.toContain('src/site.key');
  });

  it('example env files are saved, and every file left out is named in the comment with a harmless name', () => {
    const { p, j } = stopped('kept-env-names', stop('mkdir -p src && echo "A=" > .env.example && echo "B=" > src/.env.sample && echo "C=" > .env.template && echo "A=1" > .env.local && echo k > "src/@team <b>.key"', STEPS));
    expect(files(p), j.out).toEqual(expect.arrayContaining(['.env.example', 'src/.env.sample', '.env.template']));
    expect(files(p).filter((f) => f === '.env.local' || f.endsWith('.key'))).toEqual([]);
    expect(failed(p)).toContain('Left out, as such a file can hold a credential: `.env.local, src/?team??b?.key`.');
  });

  it('a run that fails for another reason saves nothing', () => {
    const { p } = stopped('kept-other', stop(`${COMMIT} && ${LEFT}`, { AGENT_STOP_STEPS: '1', ERROR_FIXTURE: resolve('test/fixtures/claude-run-real-error.json') }));
    expect(subjects(p)).not.toContain(WIP);
    expect(files(p)).not.toContain('src/helper.js');
  });

  it('a person pushed while a run that had done nothing was stopped: nothing is said about unfinished work', () => {
    const { p } = stopped('kept-idle', stop('git clone -q -b "zforge/$ID" "$ORIGIN_PATH" ../p-$$ && (cd ../p-$$ && git config user.email h@h && git config user.name h && echo mine > person.txt && git add person.txt && git commit -qm person && git push -q origin HEAD)', STEPS));
    expect(failed(p)).not.toContain('unfinished');
    expect(failed(p)).not.toContain('not saved');
  });

  it('everything pushed and nothing left: no commit and no word of unfinished work', () => {
    const { p } = stopped('kept-clean', stop(`${COMMIT} && git push -q origin HEAD`, STEPS));
    expect(subjects(p)).not.toContain(WIP);
    expect(failed(p)).not.toContain('unfinished');
    expect(failed(p)).not.toContain('not saved');
  });

  it.each([
    ['a commit that touched a protected path, though a later one undid it', 'mkdir -p .claude && chmod u+w .claude .claude/settings.json && cp .claude/settings.json ../kept-s && echo " " >> .claude/settings.json && git commit -qam a && cp ../kept-s .claude/settings.json && git commit -qam b && chmod u-w .claude .claude/settings.json', 'it changes protected files'],
    ['a submodule', `${COMMIT} && git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),sub" && git commit -qm sub`, 'submodule'],
    ['an unfinished merge', `${COMMIT} && git rev-parse HEAD > .git/MERGE_HEAD`, 'merge or a rebase'],
    ['a conflict left in the index', `${COMMIT} && printf '100644 %s 1\\ttest.js\\n100644 %s 2\\ttest.js\\n' "$(git rev-parse HEAD:test.js)" "$(git rev-parse HEAD:test.js)" | git update-index --index-info`, 'merge or a rebase'],
    ['conflict markers', `${COMMIT} && printf '<<<<<<< a\\nx\\n=======\\ny\\n>>>>>>> b\\n' > src/clash.js`, 'conflict marker'],
    ["the job's token in a file", `${COMMIT} && echo "t=$GH_TOKEN" > src/token.txt`, 'secret'],
    ['a person pushed meanwhile', `${COMMIT} && git clone -q -b "zforge/$ID" "$ORIGIN_PATH" ../p-$$ && (cd ../p-$$ && git config user.email h@h && git config user.name h && echo mine > person.txt && git add person.txt && git commit -qm person && git push -q origin HEAD)`, 'moved'],
  ])('nothing is saved with %s, and the comment says why', (name, todo, why) => {
    const { p, j } = stopped(`kept-no-${name.replace(/[^a-z]+/g, '-')}`, stop(todo, STEPS));
    expect(subjects(p)).not.toContain(WIP);
    expect(subjects(p)).not.toContain('feat: task 1');
    expect(failed(p), j.out).toContain('The unfinished work was not saved to `zforge/issue-1`: ');
    expect(failed(p)).toContain(why);
    expect(files(p)).not.toContain('src/token.txt');
  });

  it("commits that touched zforge's own folders: the code is saved as one commit, none of those files is published", () => {
    const ev = 'echo AGENT-EVIDENCE > "zforge-evidence/$ID/notes.txt" && echo AGENT-EVIDENCE >> "zforge-evidence/$ID/spec.md" && mkdir -p zforge-work && echo AGENT-EVIDENCE > zforge-work/w.txt && git add -f zforge-evidence zforge-work/w.txt && git commit -qm AGENT-EVIDENCE';
    const { p, j } = stopped('kept-own-folders', stop(`${COMMIT} && ${ev} && ${LEFT}`, STEPS));
    expect(subjects(p), j.out).toContain(WIP);
    expect(p.remoteFile('src/feature.js')).toBe('module.exports = 1;');
    expect(p.remoteFile('src/helper.js')).toBe('module.exports = 2;');
    // The persist takes the work tree's evidence folder, as after every run; the saved commit holds none of it.
    const saved = git(p, `log -1 --format=%H --grep='^${WIP}$' ${BR}`);
    expect(git(p, `show --format=%B ${saved}`)).not.toContain('AGENT-EVIDENCE');
    expect(git(p, `show --format= --name-only ${saved}`).split('\n').sort()).toEqual(['src/feature.js', 'src/helper.js', 'test.js']);
    expect(git(p, `log --format=%s main..${BR}`)).not.toContain('AGENT-EVIDENCE');
    expect(files(p).filter((f) => f.startsWith('zforge-work'))).toEqual([]);
    expect(failed(p)).toContain('Its commits were saved as one, without what they changed in `zforge-evidence/` and `zforge-work/`.');
  });

  it('a run that was not contained saves nothing', () => {
    const { p } = stopped('kept-viol', stop(`${COMMIT} && ${LEFT} && git config core.pager less`, STEPS));
    expect(subjects(p)).not.toContain(WIP);
    expect(subjects(p)).not.toContain('feat: task 1');
    expect(all(p).join('\n')).not.toContain('The unfinished work is on');
  });

  it.each([
    ['more than 300 files', 'mkdir -p out && for i in $(seq 1 301); do echo x > out/f$i; done'],
    ['more than 20 MiB', 'head -c 21000000 /dev/zero > big.bin'],
  ])('uncommitted files of %s: only the commits are saved, and the comment says so', (name, todo) => {
    const { p, j } = stopped(`kept-cap-${name.replace(/[^a-z0-9]+/g, '-')}`, stop(`${COMMIT} && ${todo}`, STEPS));
    expect(subjects(p), j.out).toContain('feat: task 1');
    expect(subjects(p)).not.toContain(WIP);
    expect(files(p).filter((f) => f.startsWith('out/') || f === 'big.bin')).toEqual([]);
    expect(failed(p)).toContain('Only its commits: the uncommitted files are more than 300 files or 20 MiB.');
  });

  it("a CI fix run stopped at the limit: the fix so far is on the branch and it is not verified", () => {
    const p = pipeline('kept-fix', { ci: { requiredChecks: ['build'] } });
    p.setGh((s) => { s.checks = { 'code:first': [{ kind: 'run', name: 'build', status: 'completed', conclusion: 'failure', id: 7, at: '2026-12-20T10:00:00Z' }] }; });
    const j = toVerified(p, stop('echo "module.exports = 4;" > src/feature.js', STEPS, 'ai-fix'), (r) => r.replace('CI_POLL=45', 'CI_POLL=1').replace('ci_wait_checks "$CI_LEFT" "$CI_GRACE"', 'ci_wait_checks 2 2'));
    expect(j.rc, j.out).not.toBe(0);
    expect(subjects(p), j.out).toContain('zforge: unfinished work of a stopped ai-fix run');
    expect(p.remoteFile('src/feature.js')).toBe('module.exports = 4;');
    expect(failed(p)).toContain('It is not verified or reviewed.');
    expect(failed(p)).toContain('**What to do:** comment `/zforge` to go on from the saved work.');
    expect(failed(p)).not.toContain('/zforge fix <what to do>');
    expect(git(p, `log -1 --format=%B --grep='^Zforge-Verified-Code: ' ${BR}`)).toContain('Zforge-Verified-Code: none');
    expect(prompt(p, 'ai-fix')).toContain(' Time limit: zforge stops this run after ');
  });
});
