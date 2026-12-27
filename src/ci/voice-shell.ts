/**
 * The rendered workflow with the project's GitHub App (github.app, enabled): what is added to the steps' scripts. Without
 * an App nothing here is rendered. Two things:
 *
 * Author. Every commit zforge makes is authored by the App's bot; the committer never changes (zforge knows its commits
 * by it), so this holds in the deploy job too.
 *
 * Voice (the run job only). The App's token reaches the config, resolve, ticket and harness steps, and in the harness
 * step it leaves the environment at once: a shell variable that only the commands that post are given. Records a gate
 * reads are always posted with the job token.
 */
import { SIGNATURE } from '../github/signature.js';
import { authorOf, type App } from '../github/app.js';
import { BOT_NAME } from '../bot.js';
import { FGIT, PRELUDE_CORE } from './script.js';
import { SAY_UNCLEAR } from '../cli/say.js';

const CLI = 'node $RUNNER_TEMP/zforge-trusted.mjs';
const SAY = '--repo "$GITHUB_REPOSITORY"';

/** Replaces `find`, which must be in `script` exactly once: a changed script fails the render, never posts wrongly. */
function once(script: string, find: string, put: string): string {
  if (script.split(find).length !== 2) throw new Error(`the script changed: ${JSON.stringify(find)} is not there exactly once`);
  return script.replace(find, () => put);
}

const START = 'set -euo pipefail\n';

/** fgit rewrites the author of zforge's own commits (a replayed commit keeps its own). */
function authorBlock(app: App): string {
  const a = authorOf(app);
  return `eval "job_$(declare -f fgit)"
fgit() {
  if [ "\${1:-}" = commit-tree ] && [ "\${GIT_AUTHOR_NAME:-}" = ${BOT_NAME} ]; then GIT_AUTHOR_NAME='${a.name}' GIT_AUTHOR_EMAIL='${a.email}'; fi
  job_fgit "$@"
}
`;
}

/** Every script that has fgit; after the shared prelude where the script has it whole, so that the loader still finds it. */
export function withAuthor(script: string, app: App): string {
  const after = [PRELUDE_CORE, FGIT].find((x) => script.includes(x));
  return after === undefined ? script : once(script, after, after + authorBlock(app));
}

/** The agent's own commits: git's author.* settings leave the committer (user.*) as it is. */
export function resolveAuthor(script: string, app: App): string {
  const a = authorOf(app);
  const line = 'git config user.email "41898282+github-actions[bot]@users.noreply.github.com"\n';
  return script.includes(line) ? once(script, line, `${line}git config author.name '${a.name}'\ngit config author.email '${a.email}'\n`) : script;
}

/** The config step, right before the token is made: when the token's hour began (a little early, never late). */
export const configVoice = (script: string): string => once(script, START, `${START}echo "ZFORGE_VOICE_AT=$(date +%s)" >> "$GITHUB_ENV"\n`);

export function resolveVoice(script: string, app: App): string {
  let s = once(script, START, `${START}if [ -z "\${ZFORGE_GITHUB_VOICE_TOKEN:-}" ]; then
  echo "::warning::zforge got no token of its GitHub App ${app.slug} (is the secret ZFORGE_GITHUB_APP_KEY set, and the App installed on this repository?); it posts as github-actions in this run"
elif [ "\${ZFORGE_VOICE_SLUG:-}" != '${app.slug}' ]; then
  echo "::warning::the key is of the GitHub App \${ZFORGE_VOICE_SLUG:-(unnamed)}, but zforge.yaml names ${app.slug}; zforge knows its App by github.app.botId, so correct github.app.slug"
fi
`);
  for (const file of ['"$G/s"', '"$G/c"']) s = once(s, `gh issue comment "$ISSUE_NUMBER" --body-file ${file} > /dev/null`, `${CLI} say ${SAY} --number "$ISSUE_NUMBER" --body-file ${file}`);
  return s;
}

/** A Jira change's stop comment (only a render with jira.tickets has it). */
export function ticketVoice(script: string, jira: boolean): string {
  return jira ? once(script, 'gh pr comment "$ZFORGE_PR" --repo "$GITHUB_REPOSITORY" --body-file "$T/c" > /dev/null', `${CLI} say ${SAY} --number "$ZFORGE_PR" --body-file "$T/c"`) : script;
}

/** The token leaves the environment before anything else runs in the step. */
const TAKE = `ZFORGE_VOICE="\${ZFORGE_GITHUB_VOICE_TOKEN:-}"
unset ZFORGE_GITHUB_VOICE_TOKEN
`;

/** The commands of the trusted CLI that post, or blank secrets in what is posted: they alone are given the token. */
const POSTING = '"gate "* | "say "* | "agent-summary "* | "command "* | "update "* | "review post" | "review answers" | "review paused" | "review waiting"';

/**
 * tcli gives the token to the commands that post. post_why speaks through `zforge say`, except a record a gate reads
 * (the stamp, a revocation), which keeps the job token's own path; the App's attempt is in a subshell, so that nothing
 * in it (a changed tool ends the shell) keeps the job token from saying the same. create_pr opens a pull request by the
 * App only while every path the branch changes is a record of this change (as code_sig leaves them out): the client's
 * CI then starts at once, with no code of the change to run. Its calls of gh have the voice's time limit.
 */
const speakBlock = (): string => `eval "job_$(declare -f tcli)"
tcli() {
  case "$1 \${2:-}" in
    ${POSTING}) ZFORGE_GITHUB_VOICE_TOKEN="$ZFORGE_VOICE" job_tcli "$@" ;;
    *) job_tcli "$@" ;;
  esac
}
# Posts $2 on issue or pull request $1: by the App while there is a trusted copy to do it with, else by the job token.
app_say() (
  if [ -n "$ZFORGE_VOICE" ] && [ -n "\${TDIR:-}" ] && trusted_ok 2> /dev/null && f="$(mktemp "$RUNNER_TEMP/say.XXXXXX")"; then
    printf '%s\\n' "$2" > "$f"
    tcli say ${SAY} --number "$1" --body-file "$f"
  else
    exit 1
  fi
)
# The App may have posted it and that cannot be looked up: posting again could show it twice.
unclear() { echo "::warning::the zforge App may have posted this comment (GitHub gave no clear answer); nothing was posted again"; }
issue_say() {
  local rc=0
  app_say "$1" "$2" || rc=$?
  case "$rc" in
    0) ;;
    ${SAY_UNCLEAR}) unclear ;;
    *) gh issue comment "$1" --body "$(sign "$2")" > /dev/null ;;
  esac
}
eval "job_$(declare -f post_why)"
post_why() {
  local n="\${PR:-\${ISSUE:-}}" b="$1"
  case "$1" in *'<!-- zforge:stamped '* | *'<!-- zforge:revoke-approvals -->'*) job_post_why "$1"; return ;; esac
  [ -n "\${PR:-}" ] || b="<!-- zforge:stopped -->
$1"
  if [ -z "$n" ]; then job_post_why "$1"; return; fi
  local rc=0
  app_say "$n" "$b" || rc=$?
  # The exit trap's comment of a failed run is posted again even then: silence is worse there.
  if [ "$rc" -eq ${SAY_UNCLEAR} ] && [ "\${FUNCNAME[1]:-}" != on_exit ]; then unclear; elif [ "$rc" -ne 0 ]; then job_post_why "$1"; fi
}
# Whether every path the branch changes is a record file of this change. Fails when git cannot tell.
evidence_only() {
  local idre="\${ID//./\\\\.}" list meta path
  fetch_tip && base_full && list="$(mktemp "$RUNNER_TEMP/changed.XXXXXX")" || return 1
  fgit diff --raw -z --no-renames --no-abbrev "$BASE_SHA...$RTIP" > "$list" 2> /dev/null || return 1
  while IFS= read -r -d '' meta; do
    IFS= read -r -d '' path || return 1
    [[ "$meta" =~ ^:[0-7]{6}\\ 100644\\  ]] && [[ "$path" =~ ^zforge-evidence/$idre/($RECORD_NAMES)$ ]] || return 1
  done < "$list"
}
create_pr() {
  local t="$1"
  shift
  # RTIP is the tip evidence_only looked at; a branch that moved since is not the App's to open.
  if [ -n "$ZFORGE_VOICE" ] && [ $(($(date +%s) - \${ZFORGE_VOICE_AT:-0})) -lt 3300 ] && evidence_only && [ "$(own_sha)" = "$RTIP" ]; then
    tool_ok GH
    if GH_TOKEN="$ZFORGE_VOICE" timeout -k 5 60 "$ZFORGE_GH" pr create --head "zforge/$ID" --base "$DEFAULT_BRANCH" --title "$t" "$@" > /dev/null; then return 0; fi
    # An answer that was lost: the pull request may be there.
    local n="" rc=1 i out
    for i in 1 2; do
      rc=0
      n="$(timeout -k 5 60 "$ZFORGE_GH" pr list --head "zforge/$ID" --state open --json number,isCrossRepository --jq '[.[] | select(.isCrossRepository == false)][0].number // empty')" || rc=$?
      [ "$rc" -ne 0 ] || break
    done
    [ "$rc" -ne 0 ] || [ -z "$n" ] || return 0
    echo "::warning::the pull request could not be opened with the App's token; opening it as github-actions"
    # Whether it is there is not known: the workflow's create says so (the caller then looks its number up).
    if [ "$rc" -ne 0 ]; then
      if out="$(gh pr create --head "zforge/$ID" --base "$DEFAULT_BRANCH" --title "$t" "$@" 2>&1)"; then return 0; fi
      printf '%s\\n' "$out"
      case "$out" in *'already exists'*) return 0 ;; *) return 1 ;; esac
    fi
  fi
  gh pr create --head "zforge/$ID" --base "$DEFAULT_BRANCH" --title "$t" "$@" > /dev/null
}
`;

/** The run job's harness step: the agent's credential and the App's token are kept from the tests and the format command. */
export function harnessVoice(script: string, credential: string | null): string {
  let s = once(script, START, START + TAKE);
  s = once(s, `UNSET_FOR_TESTS="${credential ?? ''}"`, `UNSET_FOR_TESTS="${credential ?? ''} ZFORGE_VOICE"`);
  s = once(s, PRELUDE_CORE, PRELUDE_CORE + speakBlock());
  s = once(s, 'gh pr create --head "zforge/$ID" --base "$DEFAULT_BRANCH" --title "$t" "${b[@]}" > /dev/null || return 1', 'create_pr "$t" "${b[@]}" || return 1');
  // Only a render with local runs, or with an agent, has these.
  const local = `gh issue comment "$ISSUE" --body "$LOCAL_MARK
$STEP_MARK
${SIGNATURE}

$body" > /dev/null`;
  if (s.includes(local)) {
    s = once(s, local, `issue_say "$ISSUE" "$LOCAL_MARK
$STEP_MARK
$body"`);
  }
  if (s.includes('say_post() {')) {
    s = once(s, `if [ -n "\${PR:-}" ]; then gh pr comment "$PR" --body-file "$out" > /dev/null || echo "::warning::could not post the agent's summary"
    elif [ -n "\${ISSUE:-}" ]; then gh issue comment "$ISSUE" --body-file "$out" > /dev/null || echo "::warning::could not post the agent's summary"; fi`,
    `[ -z "\${PR:-\${ISSUE:-}}" ] || tcli say ${SAY} --number "\${PR:-$ISSUE}" --body-file "$out" || echo "::warning::could not post the agent's summary"`);
  }
  return s;
}
