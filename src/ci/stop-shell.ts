/**
 * The stop texts of the workflow's shell: one layout (stopText's) for every place a run stops, written either by the
 * shell function `stopped` or, where no prelude exists yet, by stopText when the workflow is rendered.
 */
import { stopText } from '../github/layout.js';

/**
 * A trusted text inside a double-quoted shell word: `$VAR` and `$(…)` still expand, a backtick or quote stays itself
 * (unescaped it would run a command). Only for zforge's own texts: a value is inserted by `$VAR`, never pasted here.
 */
export const dq = (s: string): string => s.replace(/[\\`"]/g, '\\$&');

/** The address of this run on GitHub, for a script without TRAP (which keeps it in $RUN_URL, to save the workflow's room). */
export const RUN_URL = '${GITHUB_SERVER_URL:-}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}';
/** The link to the run, in a script that has TRAP. */
export const RUN_LOG = '[run log]($RUN_URL)';

/** The usual first thing to do: try again, then the run log. */
export const TRY = '$(try_again)';

/** The shell call of `stopped`. */
export const stopCall = (why: string, todo: string, more?: string): string =>
  `stopped ${[why, todo, ...(more === undefined ? [] : [more])].map((t) => `"${dq(t)}"`).join(' ')}`;

/** A stop text drawn at render time, as one double-quoted shell word. */
export const stopWord = (o: { why: string; todo: string; more?: string }): string => `"${dq(stopText(o))}"`;

/** Needs comment() for `stopped`. */
export const STOP_FUNCTIONS = `# The bytes of stopText (src/github/layout.ts): why (no final period), what to do, anything more. Sets STOP_BODY.
# Why and what to do are one line each: a value in them cannot leave the line or the box.
stop_text() {
  STOP_BODY="**zforge stopped: \${1//[$'\\r\\n']/ }.**"$'\\n\\n''> [!WARNING]'$'\\n''> **What to do:** '"\${2//[$'\\r\\n']/ }"
  [ -z "\${3:-}" ] || STOP_BODY+=$'\\n\\n'"$3"
}
stopped() { stop_text "$@"; comment "$STOP_BODY"; }
# Only a comment on a pull request starts a run again; before there is one, the label does.
retry_how() {
  if [ -z "\${PR:-}" ] && [ -n "\${ISSUE:-}" ]; then printf '%s' 'to try again, remove the label \`zforge\` from this issue and add it again'
  else printf '%s' 'comment \`/zforge\` to try again'; fi
}
# The usual "what to do". retry_how is the part that fits any sentence.
try_again() {
  # Only a comment on the pull request starts a run; a failed /zforge command has its own comment (cmd_failed).
  if [ -n "\${CMD:-}" ] && [ -z "\${CI_FIX_RUN:-}" ]; then printf 'open the %s to see why.' "[run log]($RUN_URL)"
  # After a failed CI fix round with unchanged code, /zforge only ends at await-ci (ci_rounds).
  elif [ -n "\${PR:-}" ] && [ "\${CI_FIX_RUN:-}" = ci-fix ]; then printf 'comment \`/zforge fix <what to do>\` to try again. If it stops again, open the %s.' "[run log]($RUN_URL)"
  else printf '%s. If it stops again, open the %s.' "$(retry_how)" "[run log]($RUN_URL)"; fi
}
# The stage's name in words.
step_words() {
  case "$1" in
    draft-spec) echo 'writing the spec' ;;
    draft-plan) echo 'writing the plan' ;;
    build) echo 'building the change' ;;
    verify) echo 'verifying the change' ;;
    ai-review) echo 'reviewing the change' ;;
    ai-fix | ci-fix) echo 'fixing what the review found' ;;
    scan-fix) echo 'repairing what the security scan found' ;;
    checks-fix) echo 'repairing what the lint and type checks found' ;;
    deploy) echo 'recording the check before the deploy' ;;
    resolve) echo 'solving the merge conflicts' ;;
    *) echo "doing the step $1" ;;
  esac
}
`;
