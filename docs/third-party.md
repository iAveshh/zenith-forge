<p><a href="README.md"><img src="images/zforge-logo.svg" alt="zforge documentation" width="40" align="middle"></a>&nbsp; <a href="get-started.md">Get started</a> · <a href="daily-use.md">Daily use</a> · <a href="best-practices.md">Best practices</a> · <a href="how-it-works.md">How it works</a> · <a href="technical-overview.md">Technical overview</a> · <a href="security.md">Security</a> · <a href="README.md">All pages</a></p>

# zenith-forge: third-party registry

Spec rule: every third-party skill or plugin is reviewed and version-pinned before it enters a client install. `third-party.json` is the owner's record of what was reviewed. `zforge third-party check` and `zforge validate-config` (for a client's `thirdParty`) enforce the mechanical part.

## What the registry is

`third-party.json` is zforge's own bill of materials and the authoritative source for what an install ships. A client's `zforge.yaml` `thirdParty` lists what that client's install includes: the installer copies the entries it ships (`SHIPPED_ENTRIES`: zod, yaml, picomatch) from `third-party.json` into the scaffolded `zforge.yaml`, and refuses to install if `checkRegistry` on `third-party.json` fails. In this repo, `npm run check:third-party` (after `npm run bundle`) runs the same check.

## Policy

- Before adding an entry, the owner reads the license text and confirms it permits depending on and redistributing the software in client installs, and reads the code or package for anything that runs at install or run time.
- Each entry records name, exact version, SPDX license identifier, `reviewedAt` (YYYY-MM-DD) and an https `source`.
- Pinning: every entry is an exact semver version (`X.Y.Z`, optionally with a pre-release or build suffix). Ranges, wildcards, partial versions, `latest` and `next` all fail the check. The one exception is a GitHub Actions entry (source under `https://github.com/actions/`), which may be a `vN` tag in this registry; see the Actions rule below.
- Freshness: an entry older than 180 days fails the check and must be re-reviewed (update `reviewedAt` only after actually re-reading the license and the changes since the last review). licenses recorded as the placeholder values "unverified" or "unknown" (case-insensitive) fail.
- Production consequence: the check uses the wall clock. 180 days after `reviewedAt`, `zforge validate-config` FAILS. The generated workflow runs it on every run and in the weekly health job, so a stale review blocks work until the owner re-reviews and bumps `reviewedAt`. This is the intended policy.
- Actions: the workflow pins `actions/checkout`, `actions/setup-node` and `actions/upload-artifact`, and the setup actions that `stack.tools` adds (below), to commit SHAs. The reviewed SHAs of each release are in `core/action-pins.json`, and the install uses them by default. A team can set its own with `--pins` ([Action pins](guides/set-up-by-hand.md#action-pins)).
- Bundled npm packages (zod, yaml, picomatch) are listed because they are inside `dist/zforge.mjs`; `esbuild` is build-time only and is listed for completeness. The status app's packages (MCP server, client, core and ext-apps, `@opentelemetry/api`, `@standard-schema/spec`, `preact`) are listed because they are bundled into the status app server or its view; see their review below. Versions must equal `package-lock.json` (tested: every package that esbuild puts into a bundle has an entry at the locked version).

All of them are `devDependencies` in `package.json`, because the bundles contain them: an install of the released package file fetches nothing.

## Network limits add no entry (2026-12-21)

The network limit (`network`, `zforge net proxy`) uses our own proxy and `iptables`, `useradd` and `sudo` of the runner image. It adds no third-party skill, plugin, action or package, so this registry has no new entry for it. (GitHub's `gh-aw-firewall` was the fallback in the design; it is not used.)

## superpowers 7.0.2 license review (2026-12-09)

Status: REFERENCED, NOT INSTALLED. The skills name superpowers skills "where available" and fall back to their inline steps; the installer does not ship superpowers (it is not in `SHIPPED_ENTRIES`, the scaffolded `thirdParty` or `.zforge/MANIFEST.json`). The entry stays in `third-party.json` as the review record for when a client installs it themselves.

The plugin's `LICENSE` file (in the local Claude Code plugin cache, `<plugin-cache>/superpowers-marketplace/superpowers/7.0.2/LICENSE`) is the MIT License, "Copyright (c) 2025 Jesse Vincent"; `plugin.json` also declares `MIT`. Excerpt that permits use:

> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software ... The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

Conclusion: depending on it and redistributing it in client installs is permitted, provided the copyright and permission notice travel with any copy.

## Status app packages license review (2026-12-14)

Status: BUNDLED into the local zforge status MCP App server (not shipped to client installs; not in `SHIPPED_ENTRIES`). Versions equal `package-lock.json` (tested). Read in `node_modules`: each package's `LICENSE` file and the `license` field of its `package.json`.

- `@modelcontextprotocol/server` 2.5.0, `@modelcontextprotocol/core` 2.5.0: `package.json` declares `Apache-2.0`. The `LICENSE` file states that the MCP project is moving from MIT to Apache-2.0: new contributions are Apache-2.0, contributions whose authors have not consented to relicensing stay MIT, documentation (not specifications) is CC-BY-4.0; it then carries the full Apache License 2.0 and MIT texts. Recorded as `Apache-2.0`.
- `@modelcontextprotocol/ext-apps` 2.0.4: `package.json` declares `MIT`, but its `LICENSE` is the same MCP transition text as above (Apache-2.0 plus MIT for unrelicensed parts). Recorded as `MIT` (the declared id, which the registry test cross-checks); treat it as carrying the Apache-2.0 obligations too.
- `@opentelemetry/api` 1.9.1 (runtime dependency of the server package): `LICENSE` is the Apache License 2.0; `package.json` declares `Apache-2.0`.
- `preact` 11.3.0 (the view, bundled into the view HTML): `LICENSE` is the MIT License, "Copyright (c) 2015-present Jason Miller"; `package.json` declares `MIT`.
- `@standard-schema/spec` 1.1.0: `LICENSE` is the MIT License, "Copyright (c) 2024 Colin McDonnell"; `package.json` declares `MIT`.

- `@modelcontextprotocol/client` 2.5.0 (runtime dependency of ext-apps; a direct development dependency here): bundled into the view HTML, because the view's `App` from `@modelcontextprotocol/ext-apps` imports it, and so into `dist/zforge-status.mjs`, which carries the view. `package.json` declares `Apache-2.0`; its `LICENSE` is the same MCP transition text as `@modelcontextprotocol/server` (Apache-2.0 plus MIT for unrelicensed parts). Recorded as `Apache-2.0`. Its own dependencies `eventsource`, `eventsource-parser`, `jose` and `pkce-challenge` (all MIT) are reached by the view bundle's imports but contribute no code to it (esbuild metafile: 0 bytes in output), so they are not listed.

What ends up in each bundle was checked with an esbuild metafile (bytes in output per package): the view carries `preact`, `zod`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core` and `@modelcontextprotocol/ext-apps`; the server carries the MCP server, core and ext-apps packages, `@opentelemetry/api`, `yaml` and `zod`. Not listed: `jsdom` is test-only.

Conclusion: depending on and redistributing all of them is permitted. MIT requires the copyright and permission notice to travel with any copy. Apache-2.0 (the MCP packages, `@opentelemetry/api`) requires, when redistributing, a copy of the license, notice of modified files, and that any `NOTICE` file the package ships is passed on (none of these packages ships one at these versions, so the requirement applies only if a later version adds one).

## Claude Code 2.1.319 license and terms review (2026-12-19)

Status: INSTALLED AT RUN TIME, NOT SHIPPED. The workflow runs `npm install -g @anthropic-ai/claude-code@2.1.354` on the runner. zforge never bundles, copies or changes Claude Code, so it does not redistribute it. A test checks that this entry's version equals `CLAUDE_CODE_VERSION` in `src/harness/claude-code.ts`.

Claude Code is not open source. Its [`LICENSE.md`](https://github.com/anthropics/claude-code/blob/main/LICENSE.md) reads "© Anthropic PBC. All rights reserved. Use is subject to Anthropic's Commercial Terms of Service", and the npm `license` field of 2.1.319 is `SEE LICENSE IN README.md`. There is no SPDX identifier, so the entry records `LicenseRef-Anthropic-Commercial-Terms`.

2026-12-21, pin moved to 2.1.354 (for Sonnet 5.6): the license file (`LICENSE.md`) inside the 2.1.319 and 2.1.354 linux-x64 packages was compared and reads the same. The npm `license` field of 2.1.354 is `SEE LICENSE IN README.md`. The legal and compliance page below was not read again; its date stays 2026-12-19.

What Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance) says, and what it means for an install (read 2026-12-19):

- Terms: Commercial Terms for Claude API, Team and Enterprise users; Consumer Terms for Free, Pro, Max and Ultra users. Use is also subject to the Anthropic Usage Policy.
- Running Claude Code in a product or service for others needs the Commercial Terms (or a separate agreement) and two conditions: the binary is run as published, with no sign-in method removed or blocked; and the installer may not pay for, resell or intermediate Claude usage for its users. Each user signs in with their own API key, Claude plan or Bedrock / Google Cloud / Microsoft Foundry credential, billed to them.
- A customer may put its own API key in its own CI or secrets manager for its own authorised users, as long as usage is billed to the key owner and not resold.
- Subscription (OAuth) sign-in is for ordinary use by the plan's purchaser; Pro, Max and Ultra limits assume one person's usage. Products for others should use API keys. Nobody may collect or pass on another person's Claude.ai login or token.
- Names: "runs Claude Code" in plain text is allowed. The Claude Code or Anthropic name or logo may not be part of a product name or logo, or suggest Anthropic endorses it.

Conclusion: running the unchanged npm package in an install is permitted under Anthropic's terms when the repository owner's own credential pays ([sign-in guide](guides/sign-in.md)). Re-read the page at each re-review: these terms change.

## Setup actions of `stack.tools` (2026-12-21)

Pinned by default to the commits their major tags named on 2026-12-22 (`git ls-remote`; `core/action-pins.json`): `setup-python` v7.1.0, `setup-java` v6.3.0, `setup-go` v7.1.0, `setup-dotnet` v6.1.0. The review below was of the tags on 2026-12-21.

Status: RUN BY THE WORKFLOW, NOT SHIPPED, and only for the tools a client's `zforge.yaml` declares. `actions/setup-python@v7`, `actions/setup-java@v6`, `actions/setup-go@v7` and `actions/setup-dotnet@v6` (and `actions/setup-node@v7` again for `stack.tools.node`). On 2026-12-21 each tag existed, its `LICENSE` was the MIT License ("Copyright (c) 2018 GitHub, Inc. and contributors") and its `action.yml` ran on `node24`. Their code was not read. Every cache is off (`cache: false` where an action would cache by default; `setup-python` and `setup-java` cache only when asked). `setup-python` runs with `update-environment: false`, so it sets no `LD_LIBRARY_PATH`. `setup-java` downloads Temurin, whose licence is GPL-2.0 with the Classpath Exception; zforge does not redistribute it.

## Betterleaks 2.0.3 (2026-12-31)

Status: DOWNLOADED AT RUN TIME, NOT SHIPPED. `zforge scan install` takes the release file for the computer from github.com/betterleaks/betterleaks, checks it against the sha256 pinned in `src/scan/tool.ts` (this registry has no field for a sum) and unpacks only the program. The program's own sha256 is pinned there too and checked before every start. zforge does not change or redistribute it.

SHIPPED: zforge's copy of the program's default rules, `src/scan/betterleaks.toml`, which is built into zforge's bundles. It is Betterleaks 2.0.3's `config/betterleaks.toml` (MIT, licence text in the file's head) with a narrower list of skipped paths and one rule written so that it does not match itself.

The `LICENSE` file of the repository (main, read 2026-12-31) is the MIT License, "Copyright (c) 2026 Zachary Rice". The sums were taken from the release's `checksums.txt` and compared with GitHub's own digests on 2026-12-31. The program's code was not read.

A new version needs `BETTERLEAKS_VERSION`, the sums in `BETTERLEAKS_FILES`, the copy of the rules with its changes, and this entry changed together.

## OSV-Scanner 2.8.1 (2027-01-01)

Status: DOWNLOADED AT RUN TIME, NOT SHIPPED. `zforge scan install --tool osv` takes the release file for the computer, the program itself, from github.com/google/osv-scanner and checks it against the sha256 pinned in `src/scan/tool.ts`, again before every start. zforge does not change or redistribute it. Its lists of known problems are downloaded by each run into a private folder from `osv-vulnerabilities.storage.googleapis.com` and removed after it; names of packages are not sent.

The licence is Apache-2.0. The sums were taken from the release's `osv-scanner_SHA256SUMS`, read on 2027-01-01. The program's code was not read.

A new version needs `OSV_VERSION`, the sums in `OSV_FILES` and this entry changed together.

## Images

Container images (local resources, step E1 of the cloud-environments design) are pinned by digest, not by version: a tag can move, a digest cannot.

- Entry form: `name: image:<repository>` (for example `image:mcr.microsoft.com/azure-storage/azurite`) and `version: sha256:<64 hex>`, the digest of the multi-arch index. The licence, `reviewedAt` (same 180-day rule), and an https `source` apply as for any entry. `checkRegistry` refuses an `image:` entry whose version is not a digest.
- The images of the catalog packs (`core/packs/*/pack.yaml`) are reviewed in zforge's `third-party.json`; a test checks that each has an entry.
- An image a client names in `zforge.yaml` (a `container` resource, a client pack) needs an entry in that client's `thirdParty`.
- The images of the shipped profiles (`core/profiles/*.yaml`) are reviewed in zforge's `third-party.json` too, but only while the client's `zforge-packs/profiles/<name>.yaml` is byte-identical to the shipped file; an edited or client-written profile needs the client's own `thirdParty` entries for its images.
- Digests are read from the registry (a `HEAD` on the manifest with the OCI index and Docker manifest-list `Accept` types, header `Docker-Content-Digest`), never written from memory.

### Azurite 3.38.0 (reviewed 2026-12-20)

Image `mcr.microsoft.com/azure-storage/azurite:3.38.0`, index digest `sha256:c26024d62bf4a5b88a40968afd217234c00e1fc9a4790dc6105d1ca7979f6eec` (read from `mcr.microsoft.com` on 2026-12-20; the digest equals the sha256 of the index manifest body). Licence: the `LICENSE` file of github.com/Azure/Azurite (main, read 2026-12-20) is "Copyright (c) Microsoft Corporation. MIT License" with the standard MIT permission text. Recorded as `MIT`. The licence of the image's own contents (the Node.js base layers) was not read separately; the image runs only as a test stand-in and is never redistributed by zforge.

### LocalStack 4.14.0 (reviewed 2026-12-20)

Image `localstack/localstack:4.14.0`, index digest `sha256:3ebc37595918b8accb852f8048fef2aff047d465167edd655528065b07bc364a` (read from Docker Hub on 2026-12-20 with a `HEAD` on the manifest; the header equals the sha256 of the manifest-list body). This is the last free Community release: its image was built 2026-02-26; the next tags, `2026.3.0` and later (the first built 2026-03-23), are the ones that need a LocalStack account and token. Licence: the repository's README at tag v4.14.0 says "released under the Apache License, Version 2.0" (`LICENSE.txt`: "Copyright (c) 2017+ LocalStack contributors", Apache License 2.0) and adds that by downloading and using the software you agree to the End-User License Agreement in `docs/end_user_license_agreement`. The EULA (read 2026-12-20) covers only the free, open-source version, allows free use for any lawful purpose, and says the software may send update checks, error reports and anonymised usage information; the pack sets `DISABLE_EVENTS=1`. Recorded as `Apache-2.0`. The image is never redistributed by zforge; it runs only as a test stand-in, with no fixes from here on.

### Google Cloud CLI 596.0.1 emulators image (reviewed 2026-12-20)

Image `gcr.io/google.com/cloudsdktool/google-cloud-cli:596.0.1-emulators`, index digest `sha256:ddf9865dc8322104d50cf7b59988ca53c08c0953cee082d0536f35df51a90d38` (read from `gcr.io` on 2026-12-20; equals the sha256 of the index body). Licence: the `LICENSE` of github.com/GoogleCloudPlatform/cloud-sdk-docker (master, read 2026-12-20) is the Apache License 2.0; recorded as `Apache-2.0`. NOT READ: Google's own terms page for the Google Cloud CLI itself (cloud.google.com/sdk/docs/license) could not be fetched from the build session (the host was refused by the network settings), so the terms of the CLI and its emulator components are not confirmed here; the owner's review of this entry should read that page before relying on it. The image holds the CLI on a Debian base with the Pub/Sub and Firestore emulators; it runs only as a test stand-in and is never redistributed by zforge. Google's registry removes versions older than one year, so this pin stops pulling about 2027-12.

### Postgres 16.16 (reviewed 2026-12-20)

Image `postgres:16.16` (Docker Hub official image), index digest `sha256:ecbbbb0453093dc78b6b392958709fe7a7c631c1e860f0123ef4938c2c5246ea` (read from `registry-1.docker.io` on 2026-12-20 with an anonymous token; equals the sha256 of the index body, 16 platform entries). Licence: the `COPYRIGHT` file of github.com/postgres/postgres (master, read 2026-12-20) is the PostgreSQL Licence (permission to use, copy, modify and distribute without fee); recorded as `PostgreSQL`. NOT READ: the licences of the image's Debian base layers; the image runs only as a test stand-in and is never redistributed by zforge. Used by the shipped profiles `local-only` and `aws-standard`.

### Valkey 9.2.2 (reviewed 2026-12-20)

Image `valkey/valkey:9.2.2` (Docker Hub), index digest `sha256:1789cb9924bde095461d6d1f4543deefa5929aaff7808a86f4b8f0f275a60b91` (read from `registry-1.docker.io` on 2026-12-20; equals the sha256 of the index body, 4 platform entries). Licence: the `COPYING` file of github.com/valkey-io/valkey (unstable, read 2026-12-20) is the BSD 3-Clause licence; recorded as `BSD-3-Clause`. Valkey stands in for Redis for the `redis` type of the shipped profiles (owner decision 2026-12-20): it speaks the same protocol and its licence needs no further review. Same limit as above for the base layers.

## Fonts and icons of the architecture picture

`docs/images/architecture-light.svg`, `architecture-detail.svg` and `banner.svg` are drawn by `scripts/draw-architecture.mjs`.

- The letters are outlines of IBM Plex Sans and IBM Plex Mono (SIL Open Font License 1.1, copyright IBM Corp.), read from `@fontsource/ibm-plex-sans` 5.3.1 and `@fontsource/ibm-plex-mono` 5.3.2. No font file is in this repository.
- The icons are from Lucide (ISC License), `lucide-static` 0.468.0. Their shapes are copied into the pictures.
- `opentype.js` 1.3.4 (MIT) turns the text into outlines. It only runs when a person draws the pictures again.

These packages are not in `package.json` or `third-party.json`. Neither they nor the pictures are shipped to projects. The notices are in [`images/LICENSES.md`](images/LICENSES.md). The font packages' `LICENSE` files were read on 2027-01-02, those of the other two on 2026-12-24.

## Considered, not installed

Reference-only; if used they are vendored after review (design spec section 6, skill selection; governance is section 9), never installed from a marketplace.

- Zforge plugin: reference only, not installed.
- Agent Protocols: reference only, not installed.
- ponytail: reference only, not installed.
- software-framework: reference only, not installed.
- ultrapowers-dev: reference only, not installed.
