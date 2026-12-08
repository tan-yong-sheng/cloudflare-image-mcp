# Simplification Pass 2 — Review Record (PR #174)

Record of the review passes and the bounded fixes applied on PR #174. The
pass is the second step of the simplification loop: it removes exports
nothing outside their own file reads, and collapses the two copies of the
e2e API key source into one.

## Scope

Base `8fb320d` (`origin/main`, the squash commit that #172 added to main) -> `45e0849`, the
single squash commit that #174 added to main. Ten files, +60 / -157.

The work happened as `95eecb5` -> `c63345e` -> `6c01d03`; none of the
three pre-squash commits is in main's history, so every reference below
uses `45e0849` and names a pre-squash commit only where the review pass
happened there.

- `e2e/lib/target.ts` — `TargetConfig` loses `authType` and `requiresAuth`;
  the unused `requiresAuth()` and `skipIfNoAuth()` helpers are deleted;
  `getTargetConfig()` reads `TEST_TARGET` as a name selector only, while
  `getBaseURL()` uses the shared worker-name map.
- `e2e/lib/auth.ts` — keeps `getApiKey` and `getAuthHeaders`;
  `getAuthorizationHeader` becomes module-private; `expectUnauthorized`,
  `expectForbidden`, `withAuth`, `hasApiKey` and `shouldSkipAuthTest`
  are deleted, none of them having a caller.
- `e2e/lib/tiers.ts`, `workers/src/endpoints/mcp-schemas.ts`,
  `workers/src/services/caller-store.ts`,
  `workers/src/services/transports.ts`, `workers/src/test-utils/fixtures.ts`,
  `workers/src/test-utils/migration-fixtures.ts`,
  `client/src/app/theme.tsx` — module-local symbols lose their `export`.
- `e2e/playwright.config.ts` — the `Auth Required` log line goes with the
  field that fed it.

## Pass 1 — `ocr review`

One medium finding on the pre-squash range: `e2e/lib/auth.ts` still
imported `expect` from `@playwright/test` after the helpers that used it
were deleted. Triage: **real, in scope**. Fix: drop the import, in
`45e0849` (pre-squash `c63345e`).

## Pass 2 — correctness audit (agent)

`thermo-nuclear-review-subagent` over `8fb320d..45e0849`, checking each
claim against the base revision rather than the test suite. Verdict:
**approve**, no findings at medium or higher. It confirmed:

- no removed export has a live caller, searched across `e2e/`, `workers/src`,
  `client/src` and `scripts/` (the `tsc --noEmit` run is the second witness);
- `getTargetConfig()` never threw for an unknown `TEST_TARGET` on the base
  revision either — the old `switch` had a `default` that mapped to
  staging, so the new ternary is the same mapping with less code;
- `requiresAuth` was `true` in every branch of the old `switch`, so
  `getAuthHeaders` returning the header whenever a key exists is unchanged
  behavior;
- `getApiKey` now returns `undefined` where it returned `""`; the only
  caller that treats the result as a fallback (`?? "ui-e2e-placeholder-key"`)
  treats both the same, and the old `getAuthHeaders` already discarded `""`
  through a truthiness check.

## Pass 3 — bot review (cubic)

P3 on `e2e/lib/target.ts`: the comment above the worker-name map claimed the
deploy workflow derives the names from it, which is false — both workflows
hardcode them. Triage: **real, in scope, comment only**. Fix: the comment
now says the map exists to build the base URL. In `45e0849` (pre-squash
`6c01d03`); the thread is resolved.

## Verification

All commands run at `8fb320d` plus the pass, and again at `45e0849`.

- `cd workers && npm run check` — clean (`models:check`, `tsc --noEmit`,
  `tsconfig.test.json`). Counts nothing: it is a typecheck gate.
- `cd workers && npx vitest run` — 37 files / 619 tests pass. Discovery
  scope is every `*.test.ts` under `workers/src` that vitest's default
  include picks up; the count moves when a test file is added, deleted or
  renamed, or when a `test.each` table grows.
- `cd client && npm run check && npx vitest run` — 14 files / 169 tests
  pass, same discovery rule under `client/src`.
- `cd e2e && npx tsc --noEmit` — clean. This is the gate that catches a
  removed export with a live caller, so it is the one that matters here.
- `cd e2e && npx playwright test` — 72 failed / 2 skipped over the specs
  Playwright discovers under `e2e/tests` (the count moves when a spec is
  added, deleted or renamed, or a `test.each` table grows), byte-identical
  to the same run in a detached worktree at unmodified `origin/main`
  (`8fb320d`). The failures split into three environmental causes, none of
  them a code path this pass touched:
  - 60 DNS failures - 28 `apiRequestContext.post`, 14 `apiRequestContext.get`,
    2 `apiRequestContext.fetch`, 15 `page.goto` at `/` and 1 at `/admin`,
    all `ENOTFOUND example.invalid`, because `TEST_BASE_URL` (or
    `CLOUDFLARE_ACCOUNT_ID`) is unset and the base URL falls back to the
    placeholder host. `API_KEYS` is optional here, so the request is
    attempted and the DNS lookup fails.
  - 7 admin-gate failures - 6 say `ADMIN_API_KEY_E2E must be set to run the
admin e2e` and 1 says `... to run the workbench journey`; both throw
    before the request is made.
  - 5 failures with no `Error:` line in the Playwright output (an
    assertion shape the reporter prints without one).

  The 72/2 split is the no-target baseline, not a pass, and it is why this
  pass claims nothing about e2e runtime behavior. Any other count is the
  signal.

## Merge risk

**Low.** Two-way door, no runtime path, no migration, no flag. The workers
and client edits only remove `export` keywords from symbols with no
importer; the e2e edits touch the helper layer the Playwright suite reads,
and the one semantic delta (`getApiKey` returning `undefined` for an empty
entry) is absorbed by the single caller's `??` fallback. Reverting the pass
itself is `git revert 45e0849`. This record is documentation: revert the
PR #175 merge commit to drop it.

## Note on CI

The PR ran the full set: `Fast checks` and `E2E Gate Sentinel` (the two
required checks) plus CodeRabbit, cubic and Kody. `E2E Tests` and
`Deploy staging (for E2E)` skip on PRs by design — they run on
`prerelease/*`, `release/*` or the `e2e` label.
