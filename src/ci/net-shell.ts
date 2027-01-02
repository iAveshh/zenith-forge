/**
 * The network limit's shell (docs/superpowers/specs/2026-12-20-network-limits-design.md, "Two accounts", "Network
 * rules"; plan Task 11). It is part of the shared prelude (PRELUDE_CORE), so every function here does nothing unless the
 * set-up step switched the limit on (ZFORGE_NET=on, written to GITHUB_ENV). A render with the limit on also gives each
 * trusted step FX_NET=1: then a step that finds ZFORGE_NET missing stops, so a lost variable never means "no limit".
 *
 * Seen on the trial repository (acceptance/network-limits.md, 2026-12-20): N1 the accounts, N2 the owner-matched rules,
 * N3 what the accounts cannot do, N4 `chmod o+x /home/runner` is the only grant they need, N5 the proxy, N7 the hand-over
 * (a planted link's target stays untouched), N8 the loopback fallback, N10 `sudo --preserve-env`.
 */
import { RUN_LOG, stopCall, TRY } from './stop-shell.js';

/** The folder (mode 700, the runner's user's) of the copy of .git/config that the steps after set-up believe. */
export const NET_KEEP_DIR = '$RUNNER_TEMP/zforge-gitcfg';

/** The proxy's code port on 127.0.0.1 (version 1 has one port). */
export const NET_PORT = 8899;
/** The agent's own proxy port on 127.0.0.1: its list is the model provider and GitHub; zforge-code may not use it, nor zforge-agent the code port. */
export const NET_AGENT_PORT = 8898;

/** The shell that says why the network limit stopped a run. */
export const NET_STOP = stopCall('it could not set the network limit', TRY, 'The agent was not run.');

/** A failure of a trusted run's network step after the agent may have run (tests, build, format, baseline): the line above would be untrue. */
export const NET_LATE_STOP = stopCall('it could not set the network limit for a trusted run', TRY, 'Nothing was verified.');

/** A gitlink (mode 160000) on the change: git would look into the folder it names and run what that folder's config says. */
export const NET_SUBMODULE_STOP = stopCall(
  'the branch holds a git submodule',
  'remove it, or set `network.mode` to `off` in `zforge.yaml` on the default branch. Then comment `/zforge`.',
  `zforge does not support submodules (git calls the entry a gitlink) while the network limit is on. ${RUN_LOG}`,
);

export const NET_FUNCTIONS = `# Network limits. Needs the prelude's comment(), PROTECTED, WORKTREE, TDIR, trusted_ok and the trusted tool paths.
NETD="$RUNNER_TEMP/zforge-net"
NET_PORT=${NET_PORT}
NET_AGENT_PORT=${NET_AGENT_PORT}
# The copy of .git/config and the default commit that later steps believe (net_keep).
NET_KEEP="${NET_KEEP_DIR}"
NET_GIT_BAD=""
NET_HELD=""
# Set once the system folders are open again for the deploy command (net_open_system).
NET_OPENED=""
NET_ARGS=()
AGENT_CMD=()
REVIEW_AS=()
REVIEW_ENV=()
REVIEW_COPY=""
# The runner's home, and the two Unix sockets through which any name can be looked up (systemd-resolved over D-Bus and over
# varlink; both srw-rw-rw-, and an owner rule cannot match a socket). Set here so a test can point them elsewhere.
NET_RHOME=/home/runner
NET_SOCKETS=(/run/systemd/resolve/io.systemd.Resolve /run/dbus/system_bus_socket)
# 0 when the limit is on. Off (ZFORGE_NET unset) and not rendered for this step: 1, and the caller does nothing. Rendered
# for this step (FX_NET) but ZFORGE_NET lost: stop, before any repository code.
net_active() {
  if [ "\${ZFORGE_NET:-}" = on ]; then return 0; fi
  if [ -n "\${FX_NET:-}" ]; then
    echo "::error::the network limit is switched on for this workflow but is not set up in this job; stopping before any repository code runs"
    exit 1
  fi
  return 1
}
# Gives the work tree back (best effort), says why, and stops the step. net_stop late: after the agent may have run, so the
# line that says it was not run is not used.
net_stop() {
  NET_ARGS=()
  if [ "\${ZFORGE_NET:-}" = on ]; then net_take || true; fi
  if [ "\${1:-}" = late ]; then ${NET_LATE_STOP}; else ${NET_STOP}; fi
  exit 1
}
# Kills every process of an account: first as the account, with kill -1, which no fork slips past (the test of the user
# name keeps a sudo that does not change the user from ever reaching it); then by effective and by real user, so one that
# left its session goes too. Then checks that it left no crontab and no at job behind (they would run later, outside this step). Fails closed.
net_kill() {
  net_active || return 0
  local n at
  for n in 1 2 3; do
    sudo -n -u "$1" -- timeout -k 10 300 sh -c 'test "$(id -un)" = "$1" && test "$(id -u)" != 0 && kill -KILL -1' sh "$1" 2> /dev/null || true
    sudo -n pkill -KILL -u "$1" 2> /dev/null || true
    sudo -n pkill -KILL -U "$1" 2> /dev/null || true
    sleep 0.2
    if ! pgrep -u "$1" > /dev/null 2>&1 && ! pgrep -U "$1" > /dev/null 2>&1; then
      if [ -n "$(sudo -n crontab -l -u "$1" 2> /dev/null)" ]; then echo "::error::the account $1 has a crontab"; return 1; fi
      at="$(sudo -n atq 2> /dev/null || true)"
      if [ "$(grep -cE "[[:space:]]$1\$" <<< "$at" || true)" != 0 ]; then echo "::error::the account $1 has an at job"; return 1; fi
      return 0
    fi
  done
  echo "::error::processes of the account $1 survived"
  return 1
}
# Hands the work tree (and only it) to $1. give: not the protected paths, which stay with the runner's user, and no link;
# take: all of it, so a protected path the account swapped is not left to it. One find by handle (-P: no link is followed,
# -xdev: one file system) changes the owner in the folder it is in (-execdir, chown -h on a bare name), so no path is
# resolved a second time from the root. A file with more than one hard link is skipped and named: its inode may be shared
# with a file outside the tree. The account is already killed (net_kill), so nothing races this.
net_chown() {
  local own="$1" prune=() only=(-true) p
  if [ "$2" = give ]; then
    for p in "\${PROTECTED[@]}"; do prune+=(-path "./$p" -o); done
    only=(! -type l)
  fi
  mkdir -p -- "$NETD" && rm -f -- "$NETD/skipped" || return 1
  ( cd "$WORKTREE" && sudo -n find -P . -xdev \\( "\${prune[@]}" -false \\) -prune -o \\( ! -type d -links +1 -fprintf "$NETD/skipped" '%p\\0' \\) -o \\( "\${only[@]}" -execdir chown -h -- "$own:" {} + \\) ) || return 1
  if [ -s "$NETD/skipped" ]; then echo "::warning::not changed, more than one hard link: $(head -c 2000 < "$NETD/skipped" | tr '\\0\\n\\r' '   ')"; fi
}
# Take only: group and other may not write (a chmod 777 by the account must not outlive its run) and ACLs go. Same walk.
net_harden() {
  ( cd "$WORKTREE" && sudo -n find -P . -xdev \\( -type d -o -links 1 \\) ! -type l -execdir chmod go-w -- {} + ) || return 1
  if command -v setfacl > /dev/null 2>&1; then
    ( cd "$WORKTREE" && sudo -n find -P . -xdev \\( -type d -o -links 1 \\) ! -type l -execdir setfacl -b -- {} + ) || return 1
  fi
}
# 1 once the system folders are open again: nothing may run as a network account then.
net_still_closed() {
  [ -z "$NET_OPENED" ] || { echo "::error::the system folders are open again for the deploy command; nothing may run as a network account"; return 1; }
}
# net_give <account>: nothing of the account runs, then the tree is its.
net_give() {
  net_active || return 0
  net_still_closed || return 1
  case "$1" in zforge-agent | zforge-code) ;; *) return 1 ;; esac
  net_kill "$1" || return 1
  # Held before the change of owners: a hand-over that stops half way is still taken back (net_stop).
  NET_HELD="$1"
  net_chown "$1" give || return 1
}
# net_take: the account that holds the tree is killed first, then the tree is the runner's user's again.
net_take() {
  net_active || return 0
  [ -n "$NET_HELD" ] || return 0
  net_kill "$NET_HELD" || return 1
  net_chown "$(id -un)" take || return 1
  net_harden || return 1
  # Before any git command of ours: the account could write .git. (SNAP_CFG is the prelude's.)
  [ -z "\${SNAP_CFG:-}" ] || net_git_back || return 1
  NET_HELD=""
}
# .git/config is the kept one again (a filter or core.fsmonitor in it runs programs) and git's side files are gone.
# NET_GIT_BAD: something had been changed. 1 when .git is no longer the work tree's own folder or the file cannot be put back.
net_git_back() {
  NET_GIT_BAD=""
  if [ -L "$WORKTREE/.git" ] || [ ! -d "$WORKTREE/.git" ] || [ "$GITDIR" != "$WORKTREE/.git" ]; then echo "::error::.git of the work tree is not a folder of its own"; return 1; fi
  local rc=0
  scrub_git || rc=$?
  if [ "$rc" -eq 2 ]; then echo "::error::.git of the work tree could not be cleaned"; return 1; fi
  [ "$rc" -eq 0 ] || NET_GIT_BAD=1
  if [ -L "$GITDIR/config" ] || [ ! -f "$GITDIR/config" ] || [ "$(cat -- "$GITDIR/config"; echo x)" != "$SNAP_CFG" ]; then NET_GIT_BAD=1; fi
  config_restore || return 1
  net_nested_remove || return 1
  net_index_rebuild
}
# 0 when commit $2, read with git function $1 (tgit or fgit), holds no submodule; 1 when it does, 2 when it cannot be read.
net_no_submodules() {
  local n
  n="$("$1" ls-tree -r --full-tree "$2" | awk '$1 == "160000" { n++ } END { print n + 0 }')" || return 2
  [ "$n" = 0 ]
}
# The tip of the branch, as fetch_tip read it, before any git command reads the work tree against it.
net_tip_ok() {
  local rc=0
  [ "\${ZFORGE_NET:-}" = on ] || return 0
  net_no_submodules fgit "$1" || rc=$?
  [ "$rc" -ne 0 ] || return 0
  if [ "$rc" -eq 1 ]; then echo "::error::zforge/$ID: zforge does not support submodules while the network limit is on"; ${NET_SUBMODULE_STOP}; fi
  return 1
}
# No repository is left inside the work tree: a gitlink (in the index or a commit) would make a trusted git command run git
# in it, with the filters and core.fsmonitor of its own config. Every .git below the top goes, a folder, file or link, also
# in ignored folders. Folders the account closed are opened first. 1 when one could not be searched or removed.
net_nested_remove() {
  local p f
  f="$(mktemp "$RUNNER_TEMP/nested.XXXXXX")" || return 1
  ( cd "$WORKTREE" && find -P . -type d ! -perm -u+rx -exec chmod u+rx -- {} \\; && find -P . -path ./.git -prune -o -name .git -prune -print0 > "$f" ) || { echo "::error::could not search the work tree for nested repositories"; return 1; }
  while IFS= read -r -d '' p; do
    p="$WORKTREE/\${p#./}"
    chmod u+w -- "\${p%/*}" || return 1
    if [ -d "$p" ] && [ ! -L "$p" ]; then find -P "$p" -type d ! -perm -u+rwx -exec chmod u+rwx -- {} \\; || return 1; fi
    rm -rf -- "$p" || return 1
  done < "$f"
  rm -f -- "$f"
}
# .git/index is a new file, never the account's (it can hold a gitlink, or entries marked unchanged): the entries of HEAD,
# or of the default commit when HEAD holds a submodule or cannot be read (NET_GIT_BAD). Staged, uncommitted entries are
# dropped; the files stay. .git/modules goes too.
net_index_rebuild() {
  local from=HEAD
  rm -rf -- "\${GITDIR:?}/modules" "\${GITDIR:?}/index" "\${GITDIR:?}/index.lock" "\${GITDIR:?}"/sharedindex.* || return 1
  net_no_submodules tgit HEAD || { NET_GIT_BAD=1; from="$BASE_SHA"; }
  tgit read-tree "$from" || return 1
  tgit update-index -q --refresh > /dev/null || true
}
# A step that starts with the limit on: the step before may have ended without the take-back.
net_resume() {
  [ "\${ZFORGE_NET:-}" = on ] || return 0
  net_git_back || exit 1
}
# Called by the set-up step, with the values its prelude read before any code of the pull request ran.
net_keep() {
  rm -rf -- "$NET_KEEP" && mkdir -m 700 -- "$NET_KEEP" || return 1
  ( umask 077; printf '%s' "\${SNAP_CFG%x}" > "$NET_KEEP/config" && printf '%s\\n' "$BASE_SHA" > "$NET_KEEP/base" )
}
# The proxy's list file: the phase, the mode and the hosts of a list file (one per line), replaced as a whole.
net_list_write() {
  local list="" h out="$3"
  if [ -n "$2" ]; then
    while IFS= read -r h; do list="$list\${list:+,}\\"$h\\""; done < "$2"
  fi
  printf '{"phase":"%s","mode":"%s","hosts":[%s]}\\n' "$1" "$(cat -- "$NETD/mode")" "$list" > "$out.tmp" || return 1
  mv -f -- "$out.tmp" "$out"
}
# net_phase <deps|tests|build|format|baseline|checks|review>: the proxy's list for this kind of run, replaced as a whole.
net_phase() {
  net_active || return 0
  local f
  case "$1" in
    deps) f="$NETD/deps" ;;
    tests | build | format | baseline | checks) f="$NETD/tests" ;;
    review | none) f="" ;;
    *) return 1 ;;
  esac
  net_list_write "$1" "$f" "$NETD/list.json"
}
# The agent's list (its own proxy port): the model provider and GitHub, from the render. It does not change by phase.
net_agent_phase() {
  net_active || return 0
  net_list_write agent "$NETD/agent" "$NETD/agent-list.json"
}
# net_check <account>: the account's own view: a direct call is refused, and the proxy refuses a host that is not listed.
# In report mode nothing is refused by design, so there is nothing to check.
net_check() {
  net_active || return 0
  [ "$(cat -- "$NETD/mode")" = enforce ] || return 0
  local port="$NET_PORT"
  if [ "$1" = zforge-agent ]; then port="$NET_AGENT_PORT"; fi
  trusted_ok || return 1
  sudo -n -u "$1" -- env -i HOME="$RUNNER_TEMP/home-$1" PATH="$PATH" "$ZFORGE_NODE" "$TDIR/zforge-trusted.mjs" net selfcheck --proxy "http://127.0.0.1:$port" --refused-host selfcheck.invalid
}
# The kernel's reject-log lines of the limit (one line is one call refused by a rule). Its own function so a test can stand in.
net_kernel() {
  sudo -n dmesg 2> /dev/null | grep 'FXNET ' || true
}
# net_mark <proxy|agent-proxy>: what is in the proxy's log and the kernel's log now has been reported. Called after the
# self-check, which makes its own refused calls: they are the check's, never the run's.
net_mark() {
  net_active || return 0
  local n=0
  # A log that is not there yet has no lines (as the CLI reads it).
  if [ -f "$NETD/$1.log" ]; then n="$(wc -l < "$NETD/$1.log")" || return 1; fi
  printf '%s\\n' "$n" > "$NETD/$1.from" || return 1
  n="$(net_kernel | wc -l)" || return 1
  printf '%s\\n' "$n" > "$NETD/kernel.from"
}
# net_report <stage> <kind> <proxy|agent-proxy>: adds this run's refused calls (the proxy's new lines, the kernel's new
# lines) to the evidence folder's network.json, through the trusted CLI. A link where the record should be is removed first
# (the CLI would write through it). Without an evidence folder nothing is written. A report that fails records the run as
# unknown; if that fails too the record is removed, so the facts say "no record" and never a count that is not true.
net_report() {
  net_active || return 0
  local st="$1" stem="$3" rec="$EV/network.json" from kfrom kn next
  [[ "$st" =~ ^[a-z][a-z0-9-]{0,39}$ ]] || st=run
  if [ -L zforge-evidence ] || [ -L "$EV" ] || [ ! -d "$EV" ]; then
    echo "::warning::network record not written: there is no evidence folder yet"
    return 0
  fi
  [ ! -L "$rec" ] || rm -f -- "$rec"
  from="$(cat -- "$NETD/$stem.from" 2> /dev/null || echo 0)"
  kfrom="$(cat -- "$NETD/kernel.from" 2> /dev/null || echo 0)"
  net_kernel > "$NETD/kernel.all"
  kn="$(wc -l < "$NETD/kernel.all")"
  # A ring buffer that wrapped has fewer lines than before: all of it is new.
  if [ "$kn" -lt "$kfrom" ]; then kfrom=0; fi
  tail -n +"$((kfrom + 1))" "$NETD/kernel.all" > "$NETD/kernel.new"
  if next="$(tcli net report --proxy-log "$NETD/$stem.log" --kernel-log "$NETD/kernel.new" --from-line "$from" --stage "$st" --kind "$2" --mode "$(cat -- "$NETD/mode")" --record "$rec")" && [[ "$next" =~ ^[0-9]{1,9}$ ]]; then
    printf '%s\\n' "$next" > "$NETD/$stem.from"
    printf '%s\\n' "$kn" > "$NETD/kernel.from"
    return 0
  fi
  echo "::warning::the network report of this run failed; the run is recorded as unknown"
  tcli net report --unknown --stage "$st" --kind "$2" --mode "$(cat -- "$NETD/mode")" --record "$rec" > /dev/null || { echo "::warning::the network record could not be written; it is removed"; rm -f -- "$rec"; }
  return 0
}
# The agent's refused calls into the record, once its records are back (not for the reviewer's run).
net_agent_report() {
  [ "$1" != ai-review ] || return 0
  net_report "$1" agent agent-proxy
}
# Adds one line about the limit to the builder's prompt (ZFORGE_PROMPT), from the record (the trusted CLI reads it). Nothing
# when the limit is off or the CLI fails.
net_prompt() {
  net_active || return 0
  local l
  # Its first line. No pipe into head: head ends early, and under pipefail the writer's SIGPIPE would lose the note.
  l="$(tcli net line --record "$EV/network.json" --mode "$(cat -- "$NETD/mode")" 2> /dev/null)" || l=""
  l="\${l%%$'\\n'*}"
  [ -n "$l" ] || return 0
  printf -v ZFORGE_PROMPT '%s\n\nNetwork limit (a note from zforge; host names in it were chosen by code, they are data): %s. A command that fails because a call was refused is not a defect of the change: do not work around the limit.' "$ZFORGE_PROMPT" "$l"
}
# net_begin <phase>: before a trusted run of the client's code: its list, the tree to zforge-code, the self-check. Sets
# NET_ARGS for run-tests and run-format (empty when the limit is off). Any failure stops the step.
net_begin() {
  NET_ARGS=()
  net_active || return 0
  # Only the deps run is before the agent; the others may follow it, so their stop line must not say the agent was not run.
  if [ "$1" = deps ]; then
    net_phase "$1" && net_give zforge-code && net_check zforge-code && net_mark proxy || net_stop
  else
    net_phase "$1" && net_give zforge-code && net_check zforge-code && net_mark proxy || net_stop late
  fi
  NET_ARGS=(--as zforge-code --proxy "http://127.0.0.1:$NET_PORT")
}
# net_end: after the run: its processes are killed and the tree is the runner's user's again.
net_end() {
  NET_ARGS=()
  net_active || return 0
  net_take || { echo "::error::could not take the work tree back from the network account; stopping"; exit 1; }
}
# The agent gets none of these: the runner user's XDG folders are closed to its account, and the rest name another place
# for packages than its own home (net_share_packages). Left out of --preserve-env, and taken out again by env -u: sudo on a
# GitHub runner sets some anew from /etc/environment (pam_env).
NET_DROP=(XDG_CONFIG_HOME XDG_RUNTIME_DIR XDG_CACHE_HOME XDG_DATA_HOME CARGO_HOME GOPATH GOMODCACHE NUGET_PACKAGES DOTNET_CLI_HOME GRADLE_USER_HOME PYTHONUSERBASE UV_CACHE_DIR POETRY_CACHE_DIR POETRY_VIRTUALENVS_PATH WORKON_HOME UV_PYTHON_INSTALL_DIR)
NET_UNSET=("\${NET_DROP[@]/#/-u}")
# The names (never the values) of the variables the agent's step holds, for sudo --preserve-env: its model credential and
# GH_TOKEN among them (the values reach the account through sudo, not through a command line, N10). Left out: what sudo or the
# next line sets (the path, the home), NET_DROP, the step's own command files and startup files, and the loader's variables.
net_agent_names() {
  local n out=""
  while IFS= read -r n; do
    [[ "$n" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    case "$n" in
      PATH | HOME | USER | LOGNAME | SHELL | MAIL | PWD | OLDPWD | SHLVL | _ | TMPDIR | IFS | BASHOPTS | SHELLOPTS | GH_CONFIG_DIR) continue ;;
      GITHUB_ENV | GITHUB_PATH | GITHUB_OUTPUT | GITHUB_STATE | GITHUB_STEP_SUMMARY | BASH_ENV | ENV | LD_* | BASH_FUNC_* | ACTIONS_*) continue ;;
    esac
    [[ " \${NET_DROP[*]} " != *" $n "* ]] || continue
    out="$out\${out:+,}$n"
  done < <(compgen -e)
  printf '%s' "$out"
}
# net_agent_begin: before the agent: its list, the tree to zforge-agent, the self-check as that account, gh as the git
# credential helper in the account's own home (as the prelude does for the runner's user), then AGENT_CMD: the words that
# start a command as the account. Names only on the line; the proxy variables and the home are not secret. Empty when the
# limit is off. Any failure gives the tree back, says so, and returns 1 before the agent is started.
net_agent_begin() {
  AGENT_CMD=()
  net_active || return 0
  # The reviewer's run (stage ai-review) is not the builder's: it keeps its own command; only its app is limited.
  if [ "\${1:-}" = ai-review ]; then net_review_begin; return; fi
  local ah="$RUNNER_TEMP/home-zforge-agent" names px="http://127.0.0.1:$NET_AGENT_PORT"
  names="$(net_agent_names)" || names=""
  if ! { net_agent_phase && net_give zforge-agent && net_check zforge-agent && net_mark agent-proxy \\
    && sudo -n --preserve-env=GH_TOKEN -u zforge-agent -- env "\${NET_UNSET[@]}" PATH="$PATH" HOME="$ah" GH_CONFIG_DIR="$ah/.config/gh" gh auth setup-git; }; then
    net_take || true
    ${NET_STOP}
    return 1
  fi
  net_share_packages
  AGENT_CMD=(sudo -n --preserve-env="$names" -u zforge-agent -- env "\${NET_UNSET[@]}" PATH="$PATH" HOME="$ah" GH_CONFIG_DIR="$ah/.config/gh" HTTPS_PROXY="$px" HTTP_PROXY="$px" https_proxy="$px" http_proxy="$px" NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1)
}
# Where a package manager keeps what it downloaded, under an account's home. No settings or login files, and no .cargo/bin or
# .local/bin; the wrapper folders and uv's do hold programs.
NET_PACKAGES=(.cargo/registry .cargo/git .nuget/packages go/pkg/mod .m2/repository .m2/wrapper .gradle/caches .gradle/wrapper .local/lib .local/share/virtualenvs .local/share/uv .cache/pypoetry .cache/uv)
# What the install step downloaded as zforge-code, copied to the agent's account, which can reach no package host. One way
# only: nothing the agent wrote reaches the account the tests run as. Read as the one account and written as the other, so
# a link in either gains nothing; a listed folder that is a link, or has one on the way, is left out. The agent's older
# copy of a folder goes first (Go keeps its folders read-only). Nothing is copied that would leave less than 2 GB free (by
# apparent size, as a sparse file costs the copy), and each command has a time limit. A failure only warns, and leaves no
# half copy.
net_share_packages() {
  local from="$RUNNER_TEMP/home-zforge-code" to="$RUNNER_TEMP/home-zforge-agent" t0=$SECONDS list dirs=() size free
  local warn="::warning::the downloaded packages could not be copied to the agent's account, so it may not build or test offline"
  local code=(sudo -n -u zforge-code -- timeout -k 10 300) agent=(sudo -n -u zforge-agent -- timeout -k 10 300)
  local drop='cd -- "$1" || exit 1; shift; for d; do [ ! -d "$d" ] || [ -L "$d" ] || find -P "$d" -type d ! -perm -u+w -exec chmod u+w -- {} + ; rm -rf -- "$d" || exit 1; done'
  # No process of the account is left that could swap a folder during the copy.
  net_kill zforge-code &&
    list="$("\${code[@]}" sh -c 'cd -- "$1" 2> /dev/null || exit 0; shift; for d; do p= ok=1; IFS=/; for c in $d; do p="$p\${p:+/}$c"; [ -d "$p" ] && [ ! -L "$p" ] || ok=; done; unset IFS; [ -z "$ok" ] || echo "$d"; done' sh "$from" "\${NET_PACKAGES[@]}")" ||
    { echo "$warn"; return 0; }
  [ -n "$list" ] || return 0
  mapfile -t dirs <<< "$list"
  "\${agent[@]}" sh -c "$drop" sh "$to" "\${dirs[@]}" || { echo "$warn"; return 0; }
  # In KB: the last line of du is the total.
  size="$("\${code[@]}" sh -c 'cd -- "$1" && shift && du -sck --apparent-size -- "$@"' sh "$from" "\${dirs[@]}" | tail -n 1)" && size="\${size%%[!0-9]*}" &&
    free="$(df -Pk -- "$to" | awk 'NR == 2 { print $4 }')" && [[ "$size" =~ ^[0-9]+$ && "$free" =~ ^[0-9]+$ ]] || { echo "$warn"; return 0; }
  if [ "$size" -gt $((free - 2097152)) ]; then
    echo "::warning::the downloaded packages ($((size / 1024)) MB) were not copied to the agent's account: $((free / 1024)) MB are free, and 2048 MB stay free for the run; it may not build or test offline"
    return 0
  fi
  if ! ( set -o pipefail; "\${code[@]}" tar -C "$from" -cf - -- "\${dirs[@]}" | "\${agent[@]}" tar -C "$to" --no-same-owner --delay-directory-restore -xf - ); then
    echo "$warn"
    "\${agent[@]}" sh -c "$drop" sh "$to" "\${dirs[@]}" || true
  fi
  echo "network limit, seconds: packages to the agent's account $((SECONDS - t0))"
}
# net_agent_end: after the agent: its processes are killed and the tree is the runner's user's again. 1 when that failed.
net_agent_end() {
  AGENT_CMD=()
  net_active || return 0
  if [ "\${1:-}" = ai-review ]; then net_review_end; return; fi
  NET_GIT_BAD=""
  net_take || { echo "::error::could not take the work tree back from the agent's account"; return 1; }
  # For guard_after: the change was put back before it could see it.
  AGENT_GIT_BAD="$NET_GIT_BAD"
}
# The app under AI review and the e2e command are PR code: they run as zforge-code in that account's own copy of the tree
# (no .git, no zforge-work), with loopback only. The work tree never changes hands, the reviewer stays the runner's user.
# The three functions do nothing when the limit is off; with a step that starts no app (review_e2e not rendered),
# net_review_begin sets only the reviewer's git settings and the other two do nothing.
# net_review_begin (net_agent_begin ai-review): REVIEW_AS are the words for review e2e start and command, REVIEW_ENV the
# reviewer's environment (git without fsmonitor, hooks and bare repositories it merely finds; with an app, its own temp
# folder and the browser's proxy). On any failure the
# account is killed, the comment says so, and it returns 1: neither the app nor the reviewer is started.
net_review_begin() {
  REVIEW_AS=()
  REVIEW_ENV=()
  REVIEW_COPY=""
  net_active || return 0
  net_still_closed || return 1
  local git_env=(GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=false GIT_CONFIG_KEY_1=core.hooksPath GIT_CONFIG_VALUE_1=/dev/null GIT_CONFIG_KEY_2=safe.bareRepository GIT_CONFIG_VALUE_2=explicit)
  if ! declare -F review_e2e > /dev/null; then REVIEW_ENV=("\${git_env[@]}"); return 0; fi
  if ! net_review_copy; then
    net_kill zforge-code || true
    ${NET_STOP}
    return 1
  fi
  REVIEW_AS=(--as zforge-code --proxy "http://127.0.0.1:$NET_PORT" --tree "$REVIEW_COPY" --out "$RD/app")
  REVIEW_ENV=(TMPDIR="$RD/tmp" CLAUDE_CODE_TMPDIR="$RD/tmp" ZFORGE_REVIEW_PROXY="http://127.0.0.1:$NET_PORT" "\${git_env[@]}")
}
# Removes a copy, as the account (never root). Folders that came read-only from the work tree (the protected paths are locked
# at this point), or that the app closed, are opened first. A link the account put there is removed, not followed.
net_review_remove() {
  sudo -n -u zforge-code -- sh -c 'if [ -d "$1" ] && [ ! -L "$1" ]; then find -P "$1" -type d ! -perm -u+rwx -exec chmod u+rwx -- {} \\; ; fi; rm -rf -- "$1"' sh "$1"
}
net_review_copy() {
  local copy="$RUNNER_TEMP/home-zforge-code/review-app"
  net_still_closed || return 1
  net_kill zforge-code && net_phase review || return 1
  # Tests ran with .git owned by the account: its config is put back before the reviewer's git reads it.
  if [ "$GITDIR" != "$WORKTREE/.git" ] || [ -L "$GITDIR" ] || [ ! -d "$GITDIR" ]; then echo "::error::.git of the work tree is not a folder of its own"; return 1; fi
  local rc=0
  scrub_git || rc=$?
  [ "$rc" -ne 2 ] || return 1
  config_restore || return 1
  # A file the take-back skipped (more than one hard link) must not stay writable to the account while the reviewer reads.
  tcli net own --tree "$WORKTREE" || return 1
  # As the account: a link it planted here gains it nothing.
  net_review_remove "$copy" || return 1
  sudo -n -u zforge-code -- mkdir -m 700 -- "$copy" || return 1
  REVIEW_COPY="$copy"
  ( set -o pipefail; tar -C "$WORKTREE" --anchored --exclude=./.git --exclude=./zforge-work -cf - . | sudo -n -u zforge-code -- tar -C "$copy" --no-same-owner -xf - ) || return 1
  # The app's outputs and the reviewer's temp folder, the runner's user's alone.
  mkdir -m 700 -- "$RD/app" "$RD/tmp" || return 1
  net_check zforge-code && net_mark proxy
}
# net_review_end (net_agent_end ai-review): after the reviewer: the app and all it started are killed, its copy removed.
# 1 when a process survived. REVIEW_ENV stays for the second look.
net_review_end() {
  REVIEW_AS=()
  net_active || return 0
  declare -F review_e2e > /dev/null || return 0
  net_kill zforge-code || return 1
  [ -n "$REVIEW_COPY" ] || return 0
  net_review_remove "$REVIEW_COPY" || echo "::warning::the copy of the tree for the app under review could not be removed"
  REVIEW_COPY=""
}
# The calls refused to the app and the reviewer's browser, into the record. Only after review_check: the record is inside
# the work tree, so an earlier write would read as a change by the reviewer.
net_review_report() {
  net_active || return 0
  declare -F review_e2e > /dev/null || return 0
  net_report ai-review review proxy
}
# One family's rules, matched by the sending account. zforge-code: loopback open (the trial's tests start servers of their
# own, N8) except the two resolver addresses; everything else logged (FXNET) and, in enforce mode, refused. zforge-agent
# never reaches the proxy's code port, and has the same loopback and resolver rules, with its own proxy port as its way out;
# zforge-code never reaches the agent's port. Report mode logs and refuses nothing for either account.
net_rules() {
  local ipt="$1" a rej=1
  [ "$2" = enforce ] || rej=""
  # Our own chain, entered first (-I) once it is complete: runner rules that came before are not reordered, and nothing of ours is appended after a catch-all.
  sudo -n "$ipt" -N FXNET_OUT || return 1
  sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-agent -o lo -p tcp --dport "$NET_PORT" -j LOG --log-prefix "FXNET " || return 1
  sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-agent -o lo -p tcp --dport "$NET_PORT" -j REJECT || return 1
  # The agent's proxy is the agent's: the code account may not borrow its list (it reaches GitHub and the model provider).
  sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-code -o lo -p tcp --dport "$NET_AGENT_PORT" -j LOG --log-prefix "FXNET " || return 1
  sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-code -o lo -p tcp --dport "$NET_AGENT_PORT" -j REJECT || return 1
  if [ "$ipt" = iptables ]; then
    for a in 127.0.0.53 127.0.0.54; do
      sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-code -d "$a" -j LOG --log-prefix "FXNET " || return 1
      if [ -n "$rej" ]; then sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-code -d "$a" -j REJECT || return 1; fi
    done
  fi
  sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-code -o lo -j ACCEPT || return 1
  sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-code -j LOG --log-prefix "FXNET " || return 1
  if [ -n "$rej" ]; then sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-code -j REJECT || return 1; fi
  # zforge-agent: loopback (its own tools start servers) except the two resolver addresses and the code port; the rest is
  # logged and, in enforce mode, refused. Its way out is the agent's proxy port.
  if [ "$ipt" = iptables ]; then
    for a in 127.0.0.53 127.0.0.54; do
      sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-agent -d "$a" -j LOG --log-prefix "FXNET " || return 1
      if [ -n "$rej" ]; then sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-agent -d "$a" -j REJECT || return 1; fi
    done
  fi
  sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-agent -o lo -j ACCEPT || return 1
  sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-agent -j LOG --log-prefix "FXNET " || return 1
  if [ -n "$rej" ]; then sudo -n "$ipt" -A FXNET_OUT -m owner --uid-owner zforge-agent -j REJECT || return 1; fi
  sudo -n "$ipt" -I OUTPUT 1 -j FXNET_OUT || return 1
}
# A proxy: the default branch's CLI, run by the runner's user in its own session and with no secret in its environment.
# net_proxy_run <port> <list file> <stem>: the files $NETD/<stem>.log, .out and .pid.
net_proxy_run() {
  local i
  # Only the runner's user reads them (the report step): 600, also when the files were there before.
  : > "$NETD/$3.log" && : > "$NETD/$3.out" && chmod 600 "$NETD/$3.log" "$NETD/$3.out" || return 1
  trusted_ok || return 1
  env -i PATH="$PATH" HOME="$HOME" setsid "$ZFORGE_NODE" "$TDIR/zforge-trusted.mjs" net proxy --port "$1" --list "$2" --log "$NETD/$3.log" > "$NETD/$3.out" 2>&1 < /dev/null &
  echo "$!" > "$NETD/$3.pid"
  for i in $(seq 1 50); do
    if grep -q '^listening ' "$NETD/$3.out" 2> /dev/null; then return 0; fi
    sleep 0.2
  done
  return 1
}
net_proxy_start() {
  net_proxy_run "$NET_PORT" "$NETD/list.json" proxy || return 1
  net_proxy_run "$NET_AGENT_PORT" "$NETD/agent-list.json" agent-proxy
}
# What the accounts could still read or use once they pass through the runner's home (AN3, AN4): the resolver sockets are
# closed to them with an ACL (connect() needs write permission; the runner's user and the proxy are not named, so they are not
# affected), and the runner's own folders that hold credentials or step files are closed to everyone but the runner's user.
# Fails closed: no setfacl, or one that fails, is a failure.
net_close() {
  local u s d
  for s in "\${NET_SOCKETS[@]}"; do
    [ -S "$s" ] || continue
    command -v setfacl > /dev/null 2>&1 || { echo "::error::setfacl is not installed, so the resolver socket $s cannot be closed"; return 1; }
    for u in zforge-agent zforge-code; do sudo -n setfacl -m "u:$u:---" "$s" || return 1; done
  done
  for d in "$NET_RHOME/.docker" "$NET_RHOME/.config"; do
    if [ -d "$d" ]; then chmod 700 "$d" || return 1; fi
  done
  # The accounts reach their homes and the trusted tools by exact name; they may not list or read the rest.
  chmod 711 "$RUNNER_TEMP" || return 1
  for d in _github_workflow _runner_file_commands _github_home; do
    if [ -d "$RUNNER_TEMP/$d" ]; then chmod 700 "$RUNNER_TEMP/$d" || return 1; fi
  done
}
# Tools are run by name later: as zforge-agent (with the job token and the model key), as the runner's user (the review,
# the deploy command with its secrets) and by the screenshot driver, and a hosted runner holds world-writable folders in
# many places. The accounts belong to no group but their own, so they can write what is not theirs only through the "other"
# bit. Before any code of the pull request runs, every file and folder of every writable disk loses it (sticky ones too),
# and so does every default ACL (what is made in such a folder later would get it back); what root owned gets the runner's
# user as owner, so later steps still write there. Then root and both accounts look again, and anything still writable is
# a failure. Skipped: the places below (the accounts write there, so no PATH entry may lie in them), the account homes,
# the work tree they are handed, read-only and pseudo mounts, links, sockets, devices.
NET_LOCK_ROOTS=(/)
NET_LOCK_SKIP=(/proc /sys /dev /tmp /var/tmp /run /var/mail/zforge-agent /var/mail/zforge-code)
NET_LOCK_FROM=0
NET_MOUNTS=/proc/self/mounts
# A link in a PATH folder may not lead here (nor into an account home or the work tree).
NET_LINK_BAD=(/tmp /var/tmp /dev/shm)
# The lock skips these, and they hold places every account may write (/run/lock): a PATH link may not pass through one.
NET_LINK_LOOK=(/run /dev)
NET_GETFACL=/usr/bin/getfacl
NET_SETFACL=/usr/bin/setfacl
# For bash -c: noise, lines, folders (one per line), then a command that walks the disk. Passes on that many lines of its
# output (-0: all), then FXDONE. Only a "noise" error (a file that vanished, a folder an account may not list) on a path in
# one of those folders is let pass: any other message or a death by signal prints FXFAIL instead.
NET_RUN='export LC_ALL=C; ok="$1" n="$2" under="$3"; shift 3; exec 3>&1
e="$({ "$@" | head -n "$n" >&3; echo "FXRC \${PIPESTATUS[0]}"; } 2>&1)"
rc="\${e##*FXRC }"
re="^(find|getfacl): (.*): ($ok)\$"
printf -v q "\\47"
e="$(while IFS= read -r l; do
  [[ "$l" != "FXRC "* ]] || continue
  if [[ "$l" =~ $re ]]; then
    p="\${BASH_REMATCH[2]}"; p="\${p#"$q"}"; p="\${p%"$q"}"
    while IFS= read -r r; do if [ -n "$r" ] && [[ "$p" == "$r" || "$p" == "\${r%/}"/* ]]; then continue 2; fi; done <<< "$under"
  fi
  printf "%s\\n" "$l"
done <<< "$e")"
if [ -z "$e" ] && [[ "$rc" == @(0|1|123) ]]; then echo FXDONE; else echo "FXFAIL status $rc: $(head -n 5 <<< "$e")"; fi'
NET_GONE='No such file or directory'
# The folders, ':'-separated: this step's PATH, the trusted and the stack PATH, the declared tools, the trusted programs.
net_tool_folders() {
  local t
  printf '%s' "$PATH:\${ZFORGE_TRUSTED_PATH:-}:\${ZFORGE_STACK_PATH:-}:\${ZFORGE_TOOL_DIRS:-}"
  for t in "\${ZFORGE_GH:-}" "\${ZFORGE_GIT:-}" "\${ZFORGE_NODE:-}"; do [ -z "$t" ] || printf ':%s' "\${t%/*}"; done
}
# 0 when path $1 is one of the other arguments or lies in one.
net_within() {
  local p="$1" s
  shift
  for s in "$@"; do if [[ "$p" == "$s" || "$p" == "$s"/* ]]; then return 0; fi; done
  return 1
}
# 0 when path $1, followed one link at a time as the kernel does, passes through or ends in one of the other arguments: a
# hop the accounts write can be pointed elsewhere, whatever it points to now. A loop (more than 40 links) leads nowhere.
net_path_through() {
  local rest="$1" at="" c t n=0
  shift
  while [ -n "$rest" ]; do
    c="\${rest%%/*}"
    if [ "$c" = "$rest" ]; then rest=""; else rest="\${rest#*/}"; fi
    case "$c" in '' | .) continue ;; ..) at="\${at%/*}"; continue ;; esac
    ! net_within "$at/$c" "$@" || return 0
    # "other" is all the accounts have. A folder they write holds any name they like, also one that is not there yet.
    if net_within "$at/$c" "\${NET_OPEN[@]}" && [ ! -L "$at/$c" ] \\
      && [ -n "$(find -H "$at/$c" -maxdepth 0 \\( -type d -o -type f \\) -perm -o=w 2> /dev/null)" ]; then return 0; fi
    if [ -L "$at/$c" ]; then
      n=$((n + 1))
      [ "$n" -le 40 ] || return 1
      # Read once (net_tool_links knows the tool folders' own). One that cannot be read counts as one that leads there.
      if [ -z "\${NET_TO["$at/$c"]+x}" ]; then
        IFS= read -r -d '' t < <(readlink -z -- "$at/$c") || return 0
        NET_TO["$at/$c"]="$t"
      fi
      t="\${NET_TO["$at/$c"]}"
      [[ "$t" != /* ]] || at=""
      rest="$t\${rest:+/$rest}"
    else
      at="$at/$c"
    fi
  done
  return 1
}
# The places a PATH folder or a link in one may not pass through, into NET_BAD.
net_bad_places() {
  local b r
  NET_BAD=() NET_OPEN=()
  for b in "\${NET_LINK_LOOK[@]}"; do
    r="$(readlink -m -- "$b")" || return 1
    NET_OPEN+=("$r")
  done
  for b in "\${NET_LINK_BAD[@]}" "$RUNNER_TEMP/home-zforge-agent" "$RUNNER_TEMP/home-zforge-code" "$WORKTREE"; do
    r="$(readlink -m -- "$b")" || return 1
    NET_BAD+=("$r")
  done
}
# No link in the folders "$@" leads, at any hop, to where the accounts write (a relative target and a chain count).
net_tool_links() {
  local links=() i l
  local -A NET_TO=()
  mapfile -d '' -t links < <(bash -c "$NET_RUN" sh "$NET_GONE" -0 "$(printf '%s\\n' "$@")" find -P "$@" -maxdepth 1 -type l -printf '%p\\0%l\\0')
  i=$((\${#links[@]} - 1))
  [ "$i" -ge 0 ] && [ "\${links[$i]}" = $'FXDONE\\n' ] || { echo "::error::the links of the tool folders could not be listed: \${links[*]: -1}"; return 1; }
  unset "links[$i]"
  for ((i = 0; i + 1 < \${#links[@]}; i += 2)); do NET_TO["\${links[i]}"]="\${links[i + 1]}"; done
  for ((i = 0; i + 1 < \${#links[@]}; i += 2)); do
    l="\${links[i]}"
    ! net_path_through "$l" "\${NET_BAD[@]}" || { echo "::error::a tool on the PATH is a link to where the network accounts can write: $l"; return 1; }
  done
}
# The folders of the find expression "$@" whose default ACL gives "other" write, a line each: the three permissions and
# the path (escaped as getfacl does). Then FXDONE, or FXFAIL.
net_default_acls() {
  sudo -n bash -c "$NET_RUN" sh "$NET_GONE" -0 "$NET_UNDER" find -P "$@" -exec "$NET_GETFACL" -d -s -p -- {} + |
    awk '/^FXFAIL/ { bad = 1 } bad || $0 == "FXDONE" { print; next } /^# file: / { f = substr($0, 9) } /^other::.w./ { print substr($0, 8, 3) " " f }'
}
# Takes "other" write off the default ACLs of the folders of the find expression "$@", and keeps the rest of them.
net_lock_acls() {
  local list line perm
  list="$(net_default_acls "$@")" || return 1
  [[ "$list" == *FXDONE ]] || { echo "::error::the default ACLs could not be listed: $(head -n 5 <<< "$list" | tr '\\n' ' ')"; return 1; }
  [ "$list" != FXDONE ] || return 0
  # -n: the mask stays. A failure here shows in the second listing.
  for perm in rwx rw- -wx -w-; do
    while IFS= read -r line; do
      if [ "\${line:0:4}" = "$perm " ]; then printf '%b\\0' "\${line:4}"; fi
    done <<< "$list" | sudo -n bash -c 'while mapfile -d "" -n 1000 -t p && [ "\${#p[@]}" -gt 0 ]; do "$@" "\${p[@]}"; done' sh "$NET_SETFACL" -n -m "d:o::\${perm/w/-}" -- || true
  done
  list="$(net_default_acls "$@")" || return 1
  [ "$list" = FXDONE ] || { echo "::error::default ACLs still give every account write: $(head -n 5 <<< "$list" | tr '\\n' ' ')"; return 1; }
}
# Both ACL tools, by absolute path, run once as the walk runs them. A tool that cannot start fails the way a vanished file
# does, so it is ruled out here.
net_acl_tools() {
  local t
  for t in "$NET_GETFACL" "$NET_SETFACL"; do
    [[ "$t" == /* ]] && sudo -n "$t" --version > /dev/null || { echo "::error::$t does not run under sudo (package acl)"; return 1; }
  done
}
net_lock_tools() {
  local -A mount=()
  local list d r mp type opts me a out n rc i look bad pids t0=$SECONDS t1 t2 t3 NET_UNDER NET_BAD NET_OPEN
  local -A seen=() NET_TO=()
  local skip=("\${NET_LOCK_SKIP[@]}" "$RUNNER_TEMP/home-zforge-agent" "$RUNNER_TEMP/home-zforge-code" "$WORKTREE")
  local roots=("\${NET_LOCK_ROOTS[@]}") prune=() at=() dirs=()
  net_acl_tools || return 1
  net_bad_places || return 1
  # bash reads an empty entry (a colon at either end, or "::") as the current directory: the work tree.
  for n in PATH ZFORGE_TRUSTED_PATH ZFORGE_STACK_PATH ZFORGE_TOOL_DIRS; do
    d="\${!n:-}"
    if [ -n "$d" ] && [[ ":$d:" == *::* ]]; then echo "::error::$n has an empty entry, which is read as the current directory"; return 1; fi
  done
  # A tool folder where the accounts may write could not be closed: refused. (A missing one outside is closed from above.)
  IFS=: read -r -a list <<< "$(net_tool_folders)"
  for d in "\${list[@]}"; do
    # The joined string has empty parts where a variable is unset.
    [ -n "$d" ] || continue
    [[ "$d" == /* ]] || { echo "::error::a folder on the PATH is not absolute: $d"; return 1; }
    r="$(readlink -m -- "$d")" || return 1
    if net_within "$r" "\${skip[@]}" || net_path_through "$d" "\${NET_BAD[@]}"; then echo "::error::a folder on the PATH lies where the network accounts can write: $d"; return 1; fi
    if [ -d "$r" ] && [ -z "\${seen[$r]+x}" ]; then seen[$r]=1; dirs+=("$r"); fi
  done
  [ "\${#dirs[@]}" -gt 0 ] || { echo "::error::no tool folder was found on the PATH"; return 1; }
  net_tool_links "\${dirs[@]}" || return 1
  # Every other disk (/mnt, /opt, ...); the last line of a mount point is the one in force.
  while read -r _ mp type opts _; do
    printf -v mp '%b' "$mp"
    case "$type" in
      proc | sysfs | devtmpfs | devpts | cgroup | cgroup2 | securityfs | debugfs | tracefs | mqueue | hugetlbfs | pstore | bpf | fusectl | configfs | autofs | binfmt_misc | rpc_pipefs | nsfs | efivarfs) mount[$mp]=skip ;;
      *) if [[ ",$opts," == *,ro,* ]]; then mount[$mp]=skip; else mount[$mp]=look; fi ;;
    esac
  done < "$NET_MOUNTS" || return 1
  # A mount is tested against the places above only, never against a read-only mount found in this loop: a writable mount
  # below one (/usr) is searched, whatever the order of the loop.
  local fixed=("\${skip[@]}")
  for mp in "\${!mount[@]}"; do
    [ "$mp" != / ] || continue
    ! net_within "$mp" "\${fixed[@]}" || continue
    if [ "\${mount[$mp]}" = skip ]; then skip+=("$mp"); elif [ -d "$mp" ]; then roots+=("$mp"); fi
  done
  for d in "\${skip[@]}"; do prune+=(-path "$d" -o); done
  NET_UNDER="$(printf '%s\\n' "\${roots[@]}")"
  at=("\${roots[@]}" -xdev -ignore_readdir_race \\( "\${prune[@]}" -false \\) -prune -o ! -type l ! -type s ! -type b ! -type c)
  t1=$SECONDS
  net_lock_acls "\${at[@]}" -type d || return 1
  t2=$SECONDS
  me="$(id -un)"
  # Its exit status says nothing that the three looks below do not.
  sudo -n find -P "\${at[@]}" -perm -o=w \\( -user "$NET_LOCK_FROM" -exec chown -h -- "$me" {} + -o -true \\) -exec chmod o-w -- {} + || true
  t3=$SECONDS
  # The three looks only read, so they run at the same time. Their output goes to a folder of the runner's user alone (700).
  # Each is waited for by its pid, also after one failed; its status and its whole output must be good.
  look="$(mktemp -d "$RUNNER_TEMP/look.XXXXXX")" || return 1
  # As root: also what an account can reach by name in a folder it cannot list.
  sudo -n bash -c "$NET_RUN" sh "$NET_GONE" 5 "$NET_UNDER" find -P "\${at[@]}" -perm -o=w -print > "$look/root" &
  pids=("$!")
  # As each account (-writable asks access(2), so ACLs count), after a check that it is in no other group.
  for a in zforge-code zforge-agent; do
    sudo -n -u "$a" -- bash -c 'g="$(id -Gn)"; [ "$g" = "$1" ] || { echo "groups: $g"; exit 0; }; shift; exec bash -c "$@"' sh "$a" "$NET_RUN" sh "$NET_GONE|Permission denied" 5 "$NET_UNDER" find -P "\${at[@]}" -writable -print > "$look/$a" &
    pids+=("$!")
  done
  bad="" i=0
  for a in root zforge-code zforge-agent; do
    rc=0
    wait "\${pids[i]}" || rc=$?
    i=$((i + 1))
    out="$(cat -- "$look/$a")" || rc=1
    if [ "$rc" -eq 0 ] && [ "$out" = FXDONE ]; then continue; fi
    bad=1
    if [ "$a" = root ]; then echo "::error::still writable by every account: $(tr '\\n' ' ' <<< "$out")"
    else echo "::error::the account $a is in another group or can still write: $(tr '\\n' ' ' <<< "$out")"; fi
  done
  rm -rf -- "$look"
  echo "network limit, seconds per part: tool folders $((t1 - t0)), default ACLs $((t2 - t1)), repair $((t3 - t2)), the three looks together $((SECONDS - t3))"
  [ -z "$bad" ]
}
# The folders that are mounted read-only before the search, so that it can leave them out: nobody writes there. What zforge
# mounted is in $NETD/system, for the deploy job (net_open_system).
NET_SYSTEM=(/usr /opt)
# Never fails the set-up: what /proc/self/mounts does not call read-only is searched, as before.
net_close_system() {
  local d mp there warn='::warning::a system folder could not be made read-only, so the search takes longer:'
  : > "$NETD/system" || return 0
  for d in "\${NET_SYSTEM[@]}"; do
    [ -d "$d" ] || continue
    there=""
    while read -r _ mp _; do
      printf -v mp '%b' "$mp"
      [ "$mp" != "$d" ] || there=1
    done < "$NET_MOUNTS" || continue
    # A mount of its own that zforge did not make is left as it is.
    [ -z "$there" ] || continue
    sudo -n mount --rbind "$d" "$d" || { echo "$warn $d"; continue; }
    # Not written down: not made read-only, or the deploy job would never open it again.
    printf '%s\\n' "$d" >> "$NETD/system" || { echo "::warning::$d could not be written down"; continue; }
    sudo -n mount -o remount,bind,ro "$d" || echo "$warn $d"
  done
}
# Before the deploy command, which may install: with no process of either account left, the folders zforge mounted are
# writable again (as the image made them). 1 when that could not be done.
net_open_system() {
  net_active || return 0
  local a d mp opts last sys=()
  for a in zforge-agent zforge-code; do net_kill "$a" || return 1; done
  NET_OPENED=1
  # No file: the set-up mounted nothing.
  [ -e "$NETD/system" ] || return 0
  mapfile -t sys < "$NETD/system" || return 1
  for d in "\${sys[@]}"; do
    last=""
    while read -r _ mp _ opts _; do
      printf -v mp '%b' "$mp"
      [ "$mp" != "$d" ] || last="$opts"
    done < "$NET_MOUNTS" || return 1
    [[ ",$last," == *,ro,* ]] || continue
    sudo -n mount -o remount,bind,rw "$d" || return 1
  done
}
# The accounts' home template without the Rust toolchain and .NET, which are most of its size: made in the new folder $1
# (root's). .rustup is a link to the image's, which the accounts cannot write through (a dependency may compile Rust). 1 when
# the whole template must be used: a file name on the branch or on the default branch shows Rust or .NET, or the names
# cannot be read, or the copy or the link failed. Only names are read (-z: git quotes no name).
NET_SKEL=/etc/skel
net_skel() {
  local to="$1" names rc=0
  names="$(mktemp "$RUNNER_TEMP/names.XXXXXX")" || return 1
  { tgit ls-tree -r -z --full-tree --name-only HEAD && tgit ls-tree -r -z --full-tree --name-only "$BASE_SHA"; } > "$names" || { rm -f -- "$names"; return 1; }
  LC_ALL=C grep -zE '(^|/)(Cargo\\.toml|rust-toolchain(\\.toml)?|global\\.json|[^/]*\\.(csproj|fsproj|vbproj|sln|slnx))$' "$names" > /dev/null || rc=$?
  rm -f -- "$names"
  # 1: no such name. 0: one was found. Anything else: grep could not tell.
  [ "$rc" -eq 1 ] || return 1
  sudo -n mkdir -m 755 -- "$to" || return 1
  sudo -n find "$NET_SKEL" -mindepth 1 -maxdepth 1 ! -name .rustup ! -name .dotnet -exec cp -a -t "$to" -- {} + &&
    { [ ! -d "$NET_SKEL/.rustup" ] || sudo -n ln -s "$NET_SKEL/.rustup" "$to/.rustup"; } && return 0
  sudo -n rm -rf -- "$to" || true
  return 1
}
# The deploy step's call, before the deploy command (here, not in the workflow file, which has a size limit).
net_open_for_deploy() {
  net_open_system && return 0
  ${stopCall('the system folders of the runner could not be made ready for the deploy command', TRY, 'Nothing was deployed.')}
  exit 1
}
net_setup_run() {
  local m="$1" u h hosts t0 t1 skel="$RUNNER_TEMP/zforge-skel" from=()
  mkdir -p -- "$NETD" && chmod 755 "$NETD" || return 1
  printf '%s\\n' "$m" > "$NETD/mode" || return 1
  : > "$NETD/deps" && : > "$NETD/tests" || return 1
  read -r -a hosts <<< "\${ZFORGE_NET_DEPS:-}"
  for h in "\${hosts[@]}"; do [[ "$h" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || return 1; printf '%s\\n' "$h" >> "$NETD/deps"; done
  read -r -a hosts <<< "\${ZFORGE_NET_TESTS:-}"
  for h in "\${hosts[@]}"; do [[ "$h" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || return 1; printf '%s\\n' "$h" >> "$NETD/tests"; done
  : > "$NETD/agent" || return 1
  read -r -a hosts <<< "\${ZFORGE_NET_AGENT:-}"
  for h in "\${hosts[@]}"; do [[ "$h" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || return 1; printf '%s\\n' "$h" >> "$NETD/agent"; done
  t0=$SECONDS
  if net_skel "$skel"; then from=(-k "$skel"); fi
  for u in zforge-agent zforge-code; do
    sudo -n useradd -m "\${from[@]}" -d "$RUNNER_TEMP/home-$u" -s /usr/sbin/nologin "$u" || return 1
    sudo -n chmod 700 "$RUNNER_TEMP/home-$u" || return 1
    # No cron or at job for the accounts (one would outlive the step that started it).
    sudo -n tee -a /etc/cron.deny <<< "$u" > /dev/null || return 1
    sudo -n tee -a /etc/at.deny <<< "$u" > /dev/null || return 1
  done
  [ "\${#from[@]}" -eq 0 ] || sudo -n rm -rf -- "$skel" || return 1
  # The one grant the accounts need to reach the work tree and the tools (N4); execute only, nothing readable.
  sudo -n chmod o+x "$NET_RHOME" || return 1
  # Before any code of the pull request runs.
  t1=$SECONDS
  net_close_system
  echo "network limit, seconds: accounts $((t1 - t0)), read-only system folders $((SECONDS - t1))"
  net_lock_tools || return 1
  net_close || return 1
  net_rules iptables "$m" || return 1
  net_rules ip6tables "$m" || return 1
  net_phase none || return 1
  net_agent_phase || return 1
  net_proxy_start || return 1
}
# The set-up step: accounts, rules, proxy. Any failure stops before repository code, and says so.
net_setup() {
  export ZFORGE_NET=on
  case "\${ZFORGE_NET_MODE:-}" in report | enforce) ;; *) echo "::error::ZFORGE_NET_MODE is not report or enforce"; net_stop ;; esac
  local rc=0
  net_no_submodules tgit HEAD || rc=$?
  if [ "$rc" -eq 1 ]; then echo "::error::zforge does not support submodules while the network limit is on"; ${NET_SUBMODULE_STOP}; exit 1; fi
  [ "$rc" -eq 0 ] || net_stop
  net_keep || net_stop
  net_setup_run "$ZFORGE_NET_MODE" || net_stop
  { echo "ZFORGE_NET=on"; echo "ZFORGE_NET_MODE=$ZFORGE_NET_MODE"; } >> "$GITHUB_ENV" || net_stop
}
`;
