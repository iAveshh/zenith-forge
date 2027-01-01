<p><a href="../README.md"><img src="../images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="../get-started.md">Get started</a> · <a href="../daily-use.md">Daily use</a> · <a href="../best-practices.md">Best practices</a> · <a href="../how-it-works.md">How it works</a> · <a href="../technical-overview.md">Technical overview</a> · <a href="../security.md">Security</a> · <a href="../README.md">All pages</a></p>

# Test against databases and other services

Your tests can use a real database, queue or cloud stand-in without any secret. Pick one of three ways.

A stand-in is a container that behaves like the real service. It holds no secret: its passwords are fixed test values.

| Way | Use it when | Limit |
|---|---|---|
| [Stand-ins under `environments`](#stand-ins-under-environments) | you want zforge to start the service for every run | the service starts in every run, even when no test runs |
| [Testcontainers](#testcontainers) | your tests already start their own containers | needs Docker, so it needs network limits off |
| [Services in your own CI](#services-in-your-own-ci) | a check of your own needs the service | zforge itself does not use it |

zforge runs your `stack.testCommand` itself, on GitHub's Ubuntu runner, with no secret.

## Stand-ins under `environments`

This example gives your tests a Postgres, with no secret. Add it to `zforge.yaml`:

```yaml
environments:
  resources:
    db:
      local:
        pack: container@1
        image: postgres:16.16@sha256:ecbbbb0453093dc78b6b392958709fe7a7c631c1e860f0123ef4938c2c5246ea
        port: 5432
        env: { POSTGRES_PASSWORD: postgres }
        health: pg_isready -U postgres
        outputs: { url: "postgres://postgres:postgres@localhost:{port}/postgres" }
thirdParty:
  - name: image:postgres
    version: sha256:ecbbbb0453093dc78b6b392958709fe7a7c631c1e860f0123ef4938c2c5246ea
    license: PostgreSQL
    reviewedAt: "<the day you reviewed it, YYYY-MM-DD>"
    source: https://github.com/postgres/postgres/blob/master/COPYRIGHT
```

1. Keep your existing `thirdParty` entries and add this one to the list.
2. Run `node .zforge/zforge.mjs validate-config`. You see `ok`.
3. Run `zforge install --target .` ([Set up by hand](set-up-by-hand.md)). The workflow now holds the service.
4. Commit every file the install wrote (`zforge.yaml`, `.github/workflows/zforge.yml` and the files in `.zforge/`) and merge the pull request.

If `zforge.yaml` and the workflow disagree, every run stops and asks you to re-run the install. The deploy job runs your tests again, so it starts the services too.

Your tests read `ZFORGE_DB_URL`, `ZFORGE_DB_HOST` and `ZFORGE_DB_PORT`. The pattern is `ZFORGE_<RESOURCE>_<OUTPUT>`, in upper case, with `-` as `_`.

A pack is a recipe for one kind of service. zforge ships four. After the install, `.zforge/packs/<pack>/README.md` describes each one.

| Pack | Service | Variables for a resource called `x` |
|---|---|---|
| `container@1` | any image you pin | `ZFORGE_X_HOST`, `_PORT`, plus your `outputs` |
| `azurite@1` | Azure Storage | `ZFORGE_X_BLOB_URL`, `_QUEUE_URL`, `_TABLE_URL`, `_CONNECTION_STRING` |
| `localstack@1` | AWS services | `ZFORGE_X_ENDPOINT`, `_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` |
| `gcp-emulators@1` | Google Pub/Sub, Firestore | `ZFORGE_X_PUBSUB_HOST`, `_FIRESTORE_HOST`, `_PROJECT` |

The `localstack` pack uses LocalStack 4.14.0, the last free Community release. It gets no more fixes.

### Images and `thirdParty`

A digest is the `sha256:` value that names one exact image. You must pin every image you name as `name:tag@sha256:...`.

Each image you name needs a `thirdParty` entry. You record its licence and the day you reviewed it. `validate-config` names any missing entry, and fails when a review is older than 180 days. Images of zforge's own packs need no entry from you.

### Needs and profiles

Instead of naming images, you can say what you need. A profile decides how to provide it.

```yaml
environments:
  profile: local-only
  profileSha256: <printed by profile add>
  needs:
    db: { type: postgres }
```

1. Run `zforge profile add local-only --target .`. You see two lines to paste.
2. Paste them under `environments:` and write your `needs`.
3. Run `zforge install --target .` again.
4. Commit every file the install wrote (`zforge.yaml`, `.github/workflows/zforge.yml` and the files in `.zforge/`), and `zforge-packs/profiles/local-only.yaml`. Merge the pull request.

A need has only a `type`, and a name in both `needs` and `resources` is refused. With `--owner`, the install adds a CODEOWNERS rule for `zforge.yaml` and `zforge-packs/`.

`local-only` offers `postgres`, `redis`, `azure-blob`, `s3` and `pubsub`. `aws-standard` offers `postgres`, `redis`, `s3` and `sqs`. The agent cannot change `zforge.yaml` or `zforge-packs/`.

### Your own pack

Put a recipe of your own in `zforge-packs/<id>/pack.yaml`. Print its hash with `node .zforge/zforge.mjs validate-config --pack-hash zforge-packs/<id>`. Add the hash under `environments.packs.<id>`, then install again with `--owner @your-handle`. That adds a code owner rule for `zforge-packs/`. The agent cannot change the folder.

## Testcontainers

Your test starts and removes the container itself. Add `@testcontainers/postgresql` to your project:

```ts
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { expect, it } from 'vitest';

it('talks to a real Postgres', async () => {
  const pg = await new PostgreSqlContainer('postgres:16.16@sha256:ecbbbb0453093dc78b6b392958709fe7a7c631c1e860f0123ef4938c2c5246ea').start();
  const db = new Client({ connectionString: pg.getConnectionUri() });
  await db.connect();
  expect((await db.query('select 1 as one')).rows[0].one).toBe(1);
  await db.end();
  await pg.stop();
}, 120_000);
```

Network limits take Docker away from your tests. New TypeScript and JavaScript installs have them on in `report` mode. Set `network.mode: off`, then install again. See [Network limits](network.md).

The image is pulled on every test run. A computer that runs changes locally needs Docker too.

## Services in your own CI

For checks zforge does not run, add a service to your own workflow:

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      db:
        image: postgres:16.16@sha256:ecbbbb0453093dc78b6b392958709fe7a7c631c1e860f0123ef4938c2c5246ea
        env:
          POSTGRES_PASSWORD: postgres
        ports: ['5432:5432']
        options: >-
          --health-cmd "pg_isready -U postgres" --health-interval 5s
          --health-timeout 5s --health-retries 20
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - run: npm ci && npm test
        env:
          DATABASE_URL: postgres://postgres:postgres@localhost:5432/postgres
```

A push by zforge does not start this workflow. See [Use your own CI](your-ci.md).

## Do not

- Put a real cloud credential in a test, a test command or `zforge.yaml`.
- Replace the fixed test passwords with real ones. They appear in the workflow text.

## When a service fails

If an image cannot be pulled or never gets healthy, the job fails at "Initialize containers", before any step of zforge runs. The reason is only in the Actions log. zforge still comments with a link to it.

## Local runs

On your computer zforge starts no service. Start the same containers yourself and export the variables before `zforge run`, with the names zforge uses:

```bash
export ZFORGE_DB_HOST=localhost ZFORGE_DB_PORT=5432
export ZFORGE_DB_URL=postgres://postgres:postgres@localhost:5432/postgres
```

zforge gives the app and `aiReview.e2e.command` of the AI review these variables, as CI does. In the `build`, `verify` and fix stages, and in an AI review that starts the app or runs that command, `zforge run` stops before the agent when one is not set, and names it. Set every variable of the service: none can be marked optional.

These stand-ins have limited testing on real GitHub. See [status](../status.md).

## See also

- [Use your own CI](your-ci.md)
- [Network limits](network.md)
- [Local runs](local-runs.md)
- [Third-party parts](../third-party.md)
