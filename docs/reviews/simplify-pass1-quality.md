# Simplification Pass 1 — Review Record (PR #172)

Record of the review passes and the bounded fixes applied on
`refactor/simplify-dead-code-and-dedup` (PR #172). The pass is the first
step of the simplification loop: it removes dead code and collapses
duplicated boilerplate without changing behavior.

## Scope

Base `294d637` (`origin/main`) -> `8fb320d`, the single squash commit
that #172 added to main. Six files, +157 / -331 (net -174 lines, -176 of
them deletions of dead code).

The work happened on `refactor/simplify-dead-code-and-dedup` as `06ba99c`
on top of `fe9cdb5`; neither pre-squash commit is in main's history, so
every reference below uses `8fb320d` and names the pre-squash commit only
where the review pass happened there.

- `workers/src/services/ledger.ts` + `ledger.test.ts` — deleted.
- `workers/src/endpoints/openai-endpoint.ts` — `imageResultResponse()`,
  `badRequest()`.
- `workers/src/endpoints/admin.ts` — `callerPepper()`.
- `client/src/api/admin.ts` — `useCallerKeyMutation` factory.
- `workers/src/services/pool-cache-d1.test.ts` — local `insertRotation` helper.

## Pass 1 — bot review (cubic)

Finding (P3, `workers/src/endpoints/openai-endpoint.ts`): the 400
caller-input envelope in the `handle()` catch block was still built inline
while the same envelope existed as the new `badRequest()` helper.

Triage: **real, in scope**. Fix: route the catch-block 400 through
`badRequest(message)`. The fix is in `8fb320d` (pre-squash `06ba99c`).

## Pass 2 — independent audits (agent)

Two independent audits of the same range, both after the bot fix:

- **Correctness / breaking-change audit** (`thermo-nuclear-review-subagent`):
  approve, no findings at medium or higher severity. It re-checked each
  changed call site against the base revision rather than trusting the
  test suite: `badRequest` key order and the optional `param` (`prompt`
  only on the generations route, absent on edits/variations, absent on the
  catch path — all matching base byte for byte), `imageResultResponse`
  reproducing the removed tails including the `Content-Type` /
  `Access-Control-Allow-Origin` headers and the `new URL(request.url).origin`
  derivation in both branches, `callerPepper` preserving the
  `!dataKey` -> `null` -> 500 ordering at all four call sites, and the
  client factory keeping every mutation key, invalidation and 401 path.
- **Security audit** (guidance mode, source-first): no findings. The
  pepper stays closure-only (never stored, logged or returned), the
  `PROVIDER_DATA_KEY` absence still fails closed with 500, the admin
  management-key gate and the `hasConfiguredEnvKeys` fail-closed branch are
  untouched, the caller-input envelopes built by `badRequest()` carry no
  internals, and the deleted `ledger.ts` had no remaining production
  caller. One documented exception, outside this pass's diff: a provider
  non-2xx surfaces the credential tag and the scrubbed upstream body
  through `failureResponse()`, which is pre-existing behavior.

`ocr` on the pinned range (`294d637..8fb320d`) also completed with 0
findings across 3 selected items.

## Verification

All four commands run in the pass-2 worktree at `8fb320d`.

- `cd workers && npm run check` — clean (`models:check`, `tsc --noEmit`,
  `tsconfig.test.json`). Counts nothing: it is a typecheck gate.
- `cd workers && npx vitest run` — 37 files / 619 tests pass. Discovery
  scope is every `*.test.ts` under `workers/src` that vitest's default
  include picks up; the count moves when a test file is added, deleted or
  renamed, or when a `test.each` table grows.
- `cd client && npm run check && npx vitest run` — 14 files / 169 tests
  pass, same discovery rule under `client/src`.
- `cd e2e && npx playwright test` — 72 failed / 2 skipped, identical to
  the same run on unmodified `origin/main`. Every failure is
  `ERR_NAME_NOT_RESOLVED at https://example.invalid/`: the suite needs
  `TEST_BASE_URL` (or `CLOUDFLARE_ACCOUNT_ID`) plus `API_KEYS` and
  `ADMIN_API_KEY_E2E`, and none are set locally. The suite count changes
  with the spec files under `e2e/tests`; the 72/2 split is the no-target
  baseline, not a pass.

## Merge risk

**Low.** Two-way door, narrow blast radius: no migration, no flag, no row
and no cache change. The only semantic change is the removal of a second,
unused implementation of the rotation ledger; the production path
(`admin-store.ts`) is untouched. Revert is `git revert 8fb320d`.

## Note on CI

Both workflows ran on this PR. `PR Checks` (`pr-checks.yml`) has no
`paths` filter, so `Fast checks` ran and passed. The `E2E Tests` workflow
ran its `E2E Gate Sentinel` job, which passed, while `Deploy staging (for
E2E)` and `E2E Tests` skipped: they only execute for `prerelease/*`,
`release/*` or the `e2e` label. So the executed checks are `Fast checks`
and `E2E Gate Sentinel`, and the skipped ones are skipped by design rather
than because this PR is documentation.
