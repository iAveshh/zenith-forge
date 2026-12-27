# Throwaway: the built set-up on a real runner, then attacks as the two accounts, then the opening for a deploy.
set -uo pipefail
V="$1"; WORKTREE="$GITHUB_WORKSPACE" TDIR="$RUNNER_TEMP" ZFORGE_NODE="$(command -v node)" GITDIR="$GITHUB_WORKSPACE/.git"
cp dist/zforge.mjs "$RUNNER_TEMP/zforge-trusted.mjs"
comment() { echo "COMMENT $*"; }; trusted_ok() { :; }; tcli() { node "$TDIR/zforge-trusted.mjs" "$@"; }
R="$GITHUB_WORKSPACE"
if [ "$V" = rust ]; then R="$RUNNER_TEMP/r"; mkdir -p "$R/é x"; echo > "$R/é x/Cargo.toml"; git -C "$R" init -q; git -C "$R" add -A; git -C "$R" -c user.name=a -c user.email=a@b commit -qm x; fi
tgit() { git -C "$R" "$@"; }
BASE_SHA="$(tgit rev-parse HEAD)"; PROTECTED=(.git)
. "$RUNNER_TEMP/net.sh"
export ZFORGE_NET_DEPS="registry.npmjs.org" ZFORGE_NET_TESTS="" ZFORGE_NET_AGENT="api.github.com"
s=$SECONDS; net_setup_run enforce; echo "OUT setup rc $? seconds $((SECONDS - s))"; export ZFORGE_NET=on
echo "OUT mounted: $(tr '\n' ' ' < "$NETD/system")"; grep -E ' /(usr|opt) ' /proc/self/mounts | sed 's/^/OUT /'
echo "OUT home: $(sudo ls -A "$RUNNER_TEMP/home-zforge-code" | tr '\n' ' ') $(sudo du -sh "$RUNNER_TEMP/home-zforge-code" | cut -f1)"
for a in zforge-code zforge-agent; do
  t() { echo "OUT $a $1: $(sudo -n -u "$a" -- bash -c "$2" 2>&1 | tail -1)"; }
  for d in /usr /opt /usr/local/bin /opt/hostedtoolcache /opt/pipx; do t "write $d" "echo x > $d/zz && echo WROTE"; done
  t "sudo" "sudo -n true && echo YES"
  t "umount" "umount -l /opt && echo YES"
  t "remount" "mount -o remount,bind,rw /opt && echo YES"
  t "namespace" "unshare -Urm mount -o remount,bind,rw /opt && echo YES"
  t "docker" "docker ps && echo YES"
  t "writable places" "find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /tmp -o -path /var/tmp -o -path /run -o -path $RUNNER_TEMP/home-$a -o -path $GITHUB_WORKSPACE \) -prune -o ! -type l -writable -print 2>/dev/null | head -5 | tr '\n' ' '; echo ."
  net_check "$a" > /tmp/sc 2>&1; echo "OUT $a self-check rc $? $(tail -1 /tmp/sc)"
done
echo "OUT pipes: $(sudo find /usr /opt \( -type p -o -type s \) -printf '%p %m;' 2>/dev/null) end"
sudo -n -u zforge-code -- setsid sleep 500 & sleep 1
net_open_system; echo "OUT open rc $? sleepers $(pgrep -u zforge-code | wc -l)"
grep -E ' /(usr|opt) ' /proc/self/mounts | sed 's/^/OUT /'
echo "OUT apt: $(sudo apt-get install -y sl 2>&1 | tail -1)"; sudo touch /usr/zz && echo "OUT runner writes /usr"
net_give zforge-code; echo "OUT give after opening rc $?"
