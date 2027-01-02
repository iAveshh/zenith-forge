// Refuses a change of both the agents' instructions and what measures them: otherwise a version could look better
// because the measure moved with it. The job `changes` of ci.yml gives it the names of a pull request's changed files on
// stdin, NUL or newline separated. Plain JavaScript: that job installs nothing.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MESSAGE = "This change alters the agents' instructions and the draft test that measures them. Put them into two pull requests.";

// All of test/bench/ but the reviewer's own bench: the draft test runs the trial, its money and its wrapper from there.
const measures = (f) => (f.startsWith('test/bench/') && !f.startsWith('test/bench/review/')) || f.startsWith('test/bench-drafts');

/** What is wrong with this list of changed files, or null. */
export function mixed(files) {
  return files.some((f) => f.startsWith('core/skills/')) && files.some(measures) ? MESSAGE : null;
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const wrong = mixed(readFileSync(0, 'utf8').split(/[\0\n]/).filter(Boolean));
  if (wrong !== null) {
    console.error(wrong);
    process.exitCode = 1;
  }
}
