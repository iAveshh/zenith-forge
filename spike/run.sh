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
H="$RUNNER_TEMP/home-zforge-code"
ls -ld /etc/skel/.rustup /etc/skel/.cargo /etc/skel/.dotnet "$HOME/.cargo/bin/cargo" | sed 's/^/OUT /'; sudo ls -A /etc/skel/.dotnet /etc/skel/.cargo /etc/skel/.cargo/bin | tr '\n' ' ' | sed 's/^/OUT skel /'; echo
b() { echo "OUT $1: $(sudo -n -u zforge-code -- env HOME="$H" PATH="$HOME/.cargo/bin:$PATH" bash -c 'cd ~ && rm -rf c && mkdir -p c/src && cd c && printf "[package]\nname=\"c\"\nversion=\"0.1.0\"\nedition=\"2021\"\n" > Cargo.toml && echo "fn main(){println!(\"BUILT\")}" > src/main.rs && cargo run 2>&1 | tail -3 | tr "\n" " "; cargo --version 2>&1 | tail -1' 2>&1)"; }
b "no toolchain in the home"
sudo rm -rf "$H/.rustup" "$H/.cargo"; sudo ln -s /etc/skel/.rustup "$H/.rustup"
b "link to the toolchain"
s=$SECONDS; sudo cp -a /etc/skel/.cargo "$H/.cargo"; sudo chown -R zforge-code "$H/.cargo"; echo "OUT copy cargo $((SECONDS-s)) s"
b "link and .cargo"
echo "OUT write through the link: $(sudo -n -u zforge-code -- bash -c "echo x > $H/.rustup/zz && echo WROTE; find $H/.rustup/ ! -type l -writable | head -3" 2>&1 | tail -3)"
