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
for u in zforge-agent zforge-code; do sudo useradd -m -d "$RUNNER_TEMP/home-$u" -s /usr/sbin/nologin "$u"; done
sudo chmod o+x /home/runner
T="$(now)"
case "$V" in
  today) ;;
  warm) warm; lap "warm-up, 32 readers" ;;
  diag)
    sudo find / -xdev -type d -printf '\n' | wc -l; lap "cold: list folders"
    sudo find / -xdev -type d -exec getfacl -d -s -p -- {} + > /tmp/a1; lap "getfacl after listing"; io
    sudo find / -xdev -type d -exec getfacl -d -s -p -- {} + > /tmp/a2; lap "getfacl again, warm"
    sudo find / -xdev -type d -exec getfacl -n -d -s -p -- {} + > /tmp/a3; lap "getfacl -n, warm"
    sudo find / -xdev ! -type d -printf '\n' | wc -l; lap "count files"
    grep -c '^# file' /tmp/a1; grep '^# file' /tmp/a1 | head -20 ;;
  par)
    sudo find / -xdev -type d -print0 | sudo xargs -0 -P 32 -n 400 getfacl -d -s -p -- > /tmp/a1; lap "cold: getfacl, 32 at a time"; io ;;
esac
io
if [ "$V" != diag ]; then net_lock_tools; echo "RC $?"; lap "net_lock_tools as shipped"; io; fi
