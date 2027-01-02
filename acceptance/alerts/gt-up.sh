#!/usr/bin/env bash
# Starts a throwaway GlitchTip on 127.0.0.1:8000 with the organization "acme", the project "shop" and a key that may
# only read events. Prints one line: OUT <organization> <project> <project id> <public key> <key>. See ../alerts.md.
set -euo pipefail
here="$(cd -- "$(dirname -- "$0")" && pwd)"
IMG=glitchtip/glitchtip@sha256:c25e1eb4cfdab78e58a9a32e6a91e2ba883151c3424ae82673b275318436150a
docker network create zforge-gt >/dev/null
docker run -d --name zforge-gt-pg --network zforge-gt -e POSTGRES_HOST_AUTH_METHOD=trust postgres:18-alpine >/dev/null
for _ in $(seq 30); do docker exec zforge-gt-pg pg_isready -h 127.0.0.1 -q && break; sleep 1; done
docker run -d --name zforge-gt --network zforge-gt -p 127.0.0.1:8000:8000 -e DATABASE_URL=postgres://postgres@zforge-gt-pg:5432/postgres \
  -e SECRET_KEY=only-for-this-test-0123456789abcdef -e SERVER_ROLE=all_in_one -e PORT=8000 -e VALKEY_URL= -e EMAIL_URL=consolemail:// \
  -e GLITCHTIP_DOMAIN=http://127.0.0.1:8000 "$IMG" >/dev/null
for _ in $(seq 60); do [ "$(curl -s --noproxy 127.0.0.1 -o /dev/null -w '%{http_code}' http://127.0.0.1:8000/_health/)" = 200 ] && break; sleep 1; done
docker exec -i zforge-gt python manage.py shell < "$here/seed.py" 2>&1 | grep OUT
