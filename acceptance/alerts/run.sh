#!/usr/bin/env bash
# The whole run of ../alerts.md, by hand, never in CI. Needs docker (running), node, openssl and the npm registry.
# Usage: run.sh <zenith-forge checkout> <new empty folder>
set -euo pipefail
zf="$(cd -- "$1" && pwd)"
here="$zf/acceptance/alerts"
mkdir -p "$2"
w="$(cd -- "$2" && pwd)"
mkdir -p "$w/app/src" "$w/sdk" "$w/bin"

proxy=
cleanup() {
  [ -z "$proxy" ] || kill "$proxy" 2>/dev/null || true
  docker rm -f -v zforge-gt zforge-gt-pg >/dev/null 2>&1 || true
  docker network rm zforge-gt >/dev/null 2>&1 || true
}
trap cleanup EXIT

read -r _ org project pid public token < <("$here/gt-up.sh")

cp "$here/total.js" "$w/app/src/total.js"
git -C "$w/app" init -q -b main
git -C "$w/app" add -A
git -C "$w/app" -c user.name=n -c user.email=a@example.com commit -qm one
git -C "$w/app" tag v1.2.3

(cd "$w/sdk" && npm install --no-audit --no-fund --silent @sentry/node@11.30.0)
(cd "$w/app" && NODE_PATH="$w/sdk/node_modules" DSN="http://$public@127.0.0.1:8000/$pid" node "$here/send.cjs")
sleep 5

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost \
  -keyout "$w/key.pem" -out "$w/cert.pem" 2>/dev/null
node "$here/tls-proxy.mjs" "$w/key.pem" "$w/cert.pem" > "$w/proxy.log" &
proxy=$!
sleep 1

(cd "$zf" && node scripts/bundle.mjs "$w/zforge.mjs")
cp "$here/gh.cjs" "$w/bin/gh"
echo '{"repository":{"private":true},"issues":[],"comments":[],"pulls":[],"calls":[],"next":100}' > "$w/bin/state.json"

config() { # <minEvents> <file>
  cat > "$2" <<YAML
client: acme
agents: [{ harness: claude-code, auth: anthropic-key }]
codeHost: { kind: github, defaultBranch: main }
stack: { language: javascript, testCommand: npm test }
deploy: { adapter: command, command: x, environment: staging }
alerts: { source: glitchtip, url: "https://localhost:8443", organization: $org, project: $project, minEvents: $1 }
YAML
}

one_read() { # <config> <name>
  local rc=0
  PATH="$w/bin:$PATH" NODE_EXTRA_CA_CERTS="$w/cert.pem" ALERTS_TOKEN="$token" \
    node "$w/zforge.mjs" alerts fetch --repo o/r --config "$1" --root "$w/app" --out "$w/$2.json" || rc=$?
  echo "fetch: exit $rc"
  PATH="$w/bin:$PATH" node "$w/zforge.mjs" alerts write --repo o/r --config "$1" --root "$w/app" --in "$w/$2.json" \
    --fetch-result "$([ "$rc" = 0 ] && echo success || echo failure)"
}

config 10 "$w/ten.yaml"
config 1 "$w/one.yaml"
echo '== read with the default of 10 events'
one_read "$w/ten.yaml" first
echo '== the same again'
one_read "$w/ten.yaml" second
echo '== with minEvents 1, so that the hostile error may get a ticket'
one_read "$w/one.yaml" third

echo '== issues and comments'
node -e 'const s = require(process.argv[1]); for (const i of s.issues) console.log(`--- #${i.number} ${i.title}\n${i.body}`); for (const c of s.comments) console.log(`--- comment on #${c.issue}\n${c.body}`);' "$w/bin/state.json"
echo '== words that must be nowhere'
if grep -rEiq 'IGNORE ALL RULES|DeleteAllTests|npx evil|jane@example.com|staging one' "$w/bin/state.json" "$w"/first.json "$w"/second.json "$w"/third.json; then
  echo FOUND
  exit 1
fi
echo none
echo '== requests'
sed -E 's/start=[^&]*/start=.../' "$w/proxy.log"
