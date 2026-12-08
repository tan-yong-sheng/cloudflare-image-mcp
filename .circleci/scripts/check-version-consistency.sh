#!/usr/bin/env bash
# Check that the two version sources agree.
#
# workers/package.json and workers/src/version.ts must carry the same
# version: the Worker reports one at runtime and the release pipeline
# tags another. Skew between them means a release that claims a version
# the Worker does not report.
set -euo pipefail

cd workers
PKG="$(node -p "require('./package.json').version")"
SRC="$(node -p "require('fs').readFileSync('src/version.ts','utf8').match(/WORKER_VERSION = \"([^\"]+)\"/)[1]")"

if [ "$PKG" != "$SRC" ]; then
  echo "ERROR: version skew: package.json ($PKG) != src/version.ts ($SRC) - bump both in the same PR"
  exit 1
fi
echo "Version consistent: $PKG"
