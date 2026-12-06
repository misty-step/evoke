#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
release="$(git rev-parse HEAD)"
node bin/evoke.mjs mirari-check --repo misty-step/evoke --stage deploy --commit "$release" "$@"
node --input-type=module -e 'import { launchChrome } from "./src/verify-live.mjs"; await (await launchChrome(process.env)).close();'
(
  cd worker
  wrangler d1 migrations apply evoke-record --remote
  wrangler deploy --var "RELEASE:$release"
)
node bin/evoke.mjs verify-live --surface evoke-public --expect-release "$release" --mobile
