#!/usr/bin/env bash
# Mint the v<semver> tag and the GitHub Release for the current commit.
#
# Phase 1 of versioned releases: every production deployment gets a
# version and a release with generated notes, with zero change to how
# deploys happen. Re-running is a no-op: existence checks make a
# repeated push skip both the tag and the release.
set -euo pipefail

TAG="${TAG:?TAG must be set}"
PRERELEASE="${PRERELEASE:-false}"

if git ls-remote --tags origin "refs/tags/$TAG" | grep -q "$TAG"; then
  echo "Tag $TAG already exists, skipping"
else
  git config user.name "${GIT_USER_NAME:-github-actions[bot]}"
  git config user.email "${GIT_USER_EMAIL:-github-actions[bot]@users.noreply.github.com}"
  git tag "$TAG" "$(git rev-parse HEAD)"
  git push origin "$TAG"
  echo "Tag $TAG created"
fi

if gh release view "$TAG" >/dev/null 2>&1; then
  echo "Release $TAG already exists, skipping"
else
  ARGS=("$TAG")
  if [ "$PRERELEASE" = "true" ]; then
    ARGS+=("--prerelease")
  fi
  ARGS+=("--generate-notes")
  gh release create "${ARGS[@]}"
  echo "Release $TAG published"
fi
