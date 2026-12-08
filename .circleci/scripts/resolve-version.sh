#!/usr/bin/env bash
# Resolve the release version from workers/package.json.
#
# The version source is single and declared: the `version` field of
# workers/package.json. A bump in that file is the release trigger.
#
# An optional leading v is accepted and normalized. Build metadata
# (+build) is semver-legal. Leading zeroes are rejected everywhere
# numeric: core identifiers AND numeric prerelease identifiers
# (SemVer 2.0 section 9 - alphanumeric prerelease identifiers like
# alpha.01 keep their zeroes).
set -euo pipefail

RAW="$(node -p "require('./workers/package.json').version")"
if ! printf '%s' "$RAW" | grep -Eq '^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'; then
  echo "ERROR: workers/package.json version is not strict semver: '$RAW'"
  exit 1
fi

VERSION="${RAW#v}"
TAG="v$VERSION"

CORE_AND_PRERELEASE="${VERSION%%+*}"
case "$CORE_AND_PRERELEASE" in
  *-*) PRERELEASE=true ;;
  *) PRERELEASE=false ;;
esac

echo "VERSION=$VERSION" >>"$BASH_ENV"
echo "TAG=$TAG" >>"$BASH_ENV"
echo "PRERELEASE=$PRERELEASE" >>"$BASH_ENV"
echo "Version: $VERSION -> tag $TAG (prerelease: $PRERELEASE)"
