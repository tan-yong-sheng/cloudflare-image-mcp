# Simplification Pass 1 — Review Record (PR #172)

Record of the review passes and the bounded fixes applied on
`refactor/simplify-dead-code-and-dedup` (PR #172). The pass is the first
step of the simplification loop: it removes dead code and collapses
duplicated boilerplate without changing behavior.

## Scope

Base `294d637` (`origin/main`) -> head `06ba99c`. Six files, +157 / -331
(net -174 lines, -176 of them deletions of dead code).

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
`badRequest(message)`. Commit `06ba99c`.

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
  untouched, the error envelopes carry no internals, and the deleted
  `ledger.ts` had no remaining production caller.

`ocr` on the pinned range (`294d637..06ba99c`) also completed with 0
findings across 3 selected items.

## Verification

- `cd workers && npm run check` — clean (`models:check`, `tsc --noEmit`,
  `tsconfig.test.json`).
- `cd workers && npx vitest run` — 37 files / 619 tests pass.
- `cd client && npm run check && npx vitest run` — 14 files / 169 tests pass.
- `cd e2e && npx playwright test` — see the PR body for the run count.

## Merge risk

**Low.** Two-way door, narrow blast radius: no migration, no flag, no row
and no cache change. The only semantic change is the removal of a second,
unused implementation of the rotation ledger; the production path
(`admin-store.ts`) is untouched. Revert is `git revert fe9cdb5 06ba99c`.

## Note on CI

GitHub Actions is disabled on this repository, so no workflow run exists
for this PR; the bot checks (CodeRabbit, cubic) are the only server-side
signals. The local gate above is the evidence for this pass. This is a
repo-level setting, not a property of this change.
