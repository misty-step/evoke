#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
release="$(git rev-parse HEAD)"
node bin/evoke.mjs mirari-check --repo misty-step/evoke --stage deploy --commit "$release" "$@"
(
  cd worker
  wrangler d1 migrations apply evoke-record --remote
  wrangler deploy --var "RELEASE:$release"
)
node bin/evoke.mjs verify-live --surface evoke-api --expect-release "$release"
