# Throwaway measurement: where the set-up of the network limit spends its time. $1 = variant.
set -uo pipefail
V="$1"; NET="$2"
WORKTREE="$GITHUB_WORKSPACE" TDIR="$RUNNER_TEMP" ZFORGE_NODE="$(command -v node)"
comment() { :; }; trusted_ok() { :; }
. "$NET"
now() { date +%s.%N; }
lap() { local n; n="$(now)"; awk -v a="$T" -v b="$n" -v l="$1" 'BEGIN{printf "LAP %-34s %.1f\n", l, b-a}'; T="$n"; }
io() { awk '/ (sda|sdb|nvme0n1|sda1|nvme0n1p1|sdb1) /{print "IO", $3, "reads", $4, "ms", $7}' /proc/diskstats; }
warm() { # reads every folder and every inode once, 32 at a time; decides nothing
  sudo find / -xdev \( -path /proc -o -path /sys -o -path /dev \) -prune -o -mindepth 4 -maxdepth 4 -type d -print0 |
    sudo xargs -0 -r -P 32 -n 4 sh -c 'find "$@" -xdev -perm -o=w -printf "" 2>/dev/null; :' sh
}
nproc; df -h / | tail -1; lsblk -o NAME,SIZE,ROTA,MOUNTPOINT | head; io
T0="$(date +%s.%N)"; mkdir "$RUNNER_TEMP/noskel"
for u in zforge-agent zforge-code; do sudo useradd -m -k "$RUNNER_TEMP/noskel" -d "$RUNNER_TEMP/home-$u" -s /usr/sbin/nologin "$u"; done
sudo chmod o+x /home/runner
T="$(now)"
ro() { local d; for d in /usr /opt; do sudo mount --rbind "$d" "$d" && sudo mount -o remount,bind,ro "$d" || echo "RO FAILED $d"; done; }
wrest() {
  sudo find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /usr -o -path /opt \) -prune -o -mindepth 3 -maxdepth 3 -type d -print0 |
    sudo xargs -0 -r -P 32 -n 4 sh -c 'find "$@" -xdev -perm -o=w -printf "" 2>/dev/null; :' sh
}
case "$V" in
  ro) ro; lap "read-only /usr and /opt" ;;
  rowarm) ro; lap "read-only /usr and /opt"; wrest; lap "warm-up of the rest" ;;
esac
io
net_lock_tools; echo "RC $?"; T="$T0"; lap "accounts and lock together"; if true; then lap "net_lock_tools as shipped"; io; fi

if [ "$V" = rowarm ]; then
  sudo find / -xdev -type d -printf '%P\n' | awk -F/ '{c[$1"/"$2]++; t[$1]++} END{for(k in t) print "TOP", t[k], k; for(k in c) if(c[k]>2000) print "SUB", c[k], k}' | sort -k1,1 -k2,2nr
  p() { echo "PROBE $1: $(sudo -u zforge-code -- bash -c "$2" 2>&1 | tail -1)"; }
  w="$(sudo find /opt /usr -xdev -type d -perm -o=w ! -perm -1000 2>/dev/null | head -1)"; echo "PROBE open folder in the image: $w"
  p "write there" "touch '$w/x' && echo WROTE"
  p "umount" "umount /opt && echo UNMOUNTED"
  p "sudo" "sudo -n true && echo SUDO"
  p "own namespace, umount" "unshare -Urm bash -c 'umount /opt && touch \"$w/x\" && echo WROTE'"
  p "own namespace, remount" "unshare -Urm bash -c 'mount -o remount,bind,rw /opt && touch \"$w/x\" && echo WROTE'"
  p "own namespace, bind elsewhere" "unshare -Urm bash -c 'mkdir -p /tmp/q; mount --rbind / /tmp/q && touch \"/tmp/q$w/x\" && echo WROTE'"
  p "read still works" "ls /opt/hostedtoolcache | wc -l; node --version"
  echo "PROBE runner tools: $(node --version) $(gh --version | head -1) $(git --version)"
fi

sudo sh -c 'echo x > /opt/left.txt' 2>/dev/null; ls /etc/skel -A | tr '\n' ' '; echo; sudo du -sh /etc/skel/.[a-z]* | tail -8 | sed 's/^/SKEL /'
echo "PROBE writable anywhere for the account outside its places: $(sudo -u zforge-code find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /tmp -o -path /var/tmp -o -path /run -o -path "$RUNNER_TEMP/home-zforge-code" -o -path "$GITHUB_WORKSPACE" \) -prune -o ! -type l -writable -print 2>/dev/null | head -3 | tr '\n' ' ')"
