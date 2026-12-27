set -uo pipefail
now() { date +%s.%N; }; T="$(now)"
lap() { local n; n="$(now)"; awk -v a="$T" -v b="$n" -v l="$1" 'BEGIN{printf "LAP %-34s %.1f\n", l, b-a}'; T="$(now)"; }
sudo true; lap "first sudo"
if [ "$1" = a ]; then
  sudo strace -f -r -o /tmp/st useradd -m -d "$RUNNER_TEMP/home-a1" -s /usr/sbin/nologin a1 2>/dev/null || sudo useradd -m -d "$RUNNER_TEMP/home-a1" -s /usr/sbin/nologin a1
  lap "first useradd"
  sudo awk '{gsub(/^[0-9]+ +/,"")} $1>0.5{print "SLOW", prev; print "SLOW->", $0} {prev=$0}' /tmp/st | cut -c1-200 | head -20
  sudo useradd -m -d "$RUNNER_TEMP/home-a2" -s /usr/sbin/nologin a2; lap "second useradd"
else
  sudo useradd -M -l -s /usr/sbin/nologin a1; lap "first useradd -M -l"
  sudo useradd -m -d "$RUNNER_TEMP/home-a2" -s /usr/sbin/nologin a2; lap "useradd -m after it"
fi
sudo ls -la /etc/skel | tail -n +2 | head; echo "SKEL $(sudo du -sh /etc/skel | cut -f1) files $(sudo find /etc/skel | wc -l)"
echo "HOME $(sudo du -sh "$RUNNER_TEMP/home-a2" | cut -f1)"
for d in /usr /opt; do sudo mount --rbind $d $d; sudo mount -o remount,bind,ro $d; done
sudo touch /usr/x 2>&1; echo "PROBE apt while read-only: $(sudo apt-get install -y sl 2>&1 | tail -1)"
for d in /usr /opt; do sudo mount -o remount,bind,rw $d && echo "PROBE writable again $d"; done
echo "PROBE apt after: $(sudo apt-get install -y --reinstall sl 2>&1 | tail -1)"; sudo touch /usr/x && echo "PROBE write ok"
