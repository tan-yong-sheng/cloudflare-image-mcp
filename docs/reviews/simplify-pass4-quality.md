# Simplification Pass 4 — Review Record (PR #177)

Record of the review passes and the bounded fixes applied on PR #177. The
pass is the fourth step of the simplification loop: it shrinks the exported
surface to what other files actually import, and lifts one duplicated e2e
helper into a shared module. No behavior change.

## Scope

Base `e763ca9` (`origin/main`, the squash commit that #176 added to main)
-> `a11feb5`, the single squash commit that #177 added to main. Fourteen
files, +54 / -53.

The work happened as `6eaa18b` on `simplify/pass4-local-exports`;
`6eaa18b` is not in main's history, so every reference below uses
`a11feb5`.

Two parts:

- **Un-export 18 symbols** that no other file in the repository
  references. Each one advertised a public contract nothing used.
  - `client/src/app/theme.tsx` — `Theme`.
  - `client/src/components/Playground/model-controls.ts` —
    `SliderBounds`.
  - `client/src/components/Workbench/ConfirmDialog.tsx` —
    `ConfirmDialogProps`.
  - `e2e/lib/target.ts` — `TestTarget`.
  - `e2e/lib/tiers.ts` — `TierName`, `TierSpec`.
  - `scripts/generate-models.mjs` — `renderRegistryLiteral`,
    `renderModelsFile`.
  - `workers/src/endpoints/mcp-sdk-server.ts` — `buildMcpServer`.
  - `workers/src/middleware/auth.ts` — `AuthResult`.
  - `workers/src/services/caller-store.ts` — `CreatedCallerKey`,
    `CreateCallerKeyInput`, `CallerKeyMutationResult`.
  - `workers/src/services/openai-transport.ts` — `SizeTier`,
    `AspectRatio`.
  - `workers/src/services/pool-loader.ts` — `OpenAITransportOptions`,
    `PoolLoaderDeps`.
- **Dedupe `postMcp`** out of the two MCP specs that each carried a
  byte-identical copy into `e2e/lib/mcp-http.ts`.

### Symbols deliberately left exported

Five types stay exported on purpose: `TargetConfig` (e2e),
`McpHandlerDeps`, `CallerKeySummary`, `FailureKind` and `SecretFinding`
appear in the signature of an exported function, and the workers build
emits declarations (`declaration: true`), so un-exporting them would
break the declaration emit.

### Scope boundary

Every file touched by an open PR at the time of the scan was excluded
from the candidate set, because those files are already in flight and
rewriting them would collide with the work in progress. That excluded 55
files owned by #163, #155 and #145, and it also excluded five further
candidates that would otherwise have qualified. Roughly 34 further
exported-but-unreferenced symbols remain blocked behind those three PRs
and become actionable once they land.

## Pass 1 — bot review (`ocr`)

`ocr review` over the branch: 12 files reviewed, 0 comments.

## Pass 2 — security and correctness audit (agent)

`thermo-nuclear-review-subagent` over `e763ca9..a11feb5`, checking for
missed references, declaration-emit breakage, and behavior drift in the
extracted helper.

- **Missed references**: none. The audit checked dynamic and aliased
  imports, string references, JSX prop usage, JSON imports, `import type`
  re-export chains, and every `workers/src/endpoints/*.ts`, `client/src/**`,
  `e2e/**`, `scripts/**` and `*.test.ts` / `*.test.tsx` file, plus
  `workers/src/types.ts` and `workers/src/routes.ts`.
- **Declaration emit**: not broken. Declaration-only emission produced 0
  diagnostics and 31 declarations, with no file written. The types that
  remain private still appear in exported signatures (`AuthResult` in
  `authenticateRequest`; `CreatedCallerKey` and `CreateCallerKeyInput` in
  the caller-key functions; `CallerKeyMutationResult` in toggle, rename and
  delete; `SizeTier` and `AspectRatio` in `mapSizeToTier`;
  `OpenAITransportOptions` in the `OpenAITransport` constructor;
  `PoolLoaderDeps` in `loadProviderPools`), which TypeScript emits into the
  module's `.d.ts` output without requiring the types to be exported.
- **`postMcp` behavior**: preserved. The two original helpers were
  byte-identical and the extracted body matches them — request header,
  status assertion, SSE-frame selection and JSON parsing are unchanged.
  The explicit `Promise<any>` annotation matches the original inferred
  type, because `JSON.parse` returns `any`.

Triage: **no findings at blocker or should-fix severity**. Nothing needed a
fix commit, so there was no thread to reply to and no bot thread was left
unresolved.

## Verification

All commands ran in the pass-4 worktree at `6eaa18b`, the pre-squash
commit of the same content.

- `cd workers && npx tsc --noEmit` — clean. Typecheck gate; counts
  nothing.
- `cd workers && npx tsc` — declaration emit succeeded (exit 0). This is
  the gate that catches an over-eager un-export: a private type in an
  exported signature breaks the emit.
- `cd workers && npx vitest run` — 37 files / 619 tests pass. Discovery
  scope is every `*.test.ts` under `workers/src` that vitest's default
  include picks up; the count moves when a test file is added, deleted or
  renamed, or when a `test.each` table grows.
- `cd client && npx tsc --noEmit` — clean. Typecheck gate; counts nothing.
- `cd client && npx vitest run` — 14 files / 169 tests pass, same
  discovery rule under `client/src`.
- `cd e2e && tsc --noEmit` — clean. This is the gate that catches a
  wrongly un-exported symbol: `e2e/` has no typescript of its own, so the
  check runs the workers' installed `tsc` binary against the e2e project.
- `cd e2e && npx playwright test` — 72 failed / 2 skipped, identical to the
  same run on unmodified `origin/main`. The suite count changes with the
  spec files under `e2e/tests`; the 72/2 split is the no-target baseline,
  not a pass. The failure profile, not the count, is the oracle: 49
  `ENOTFOUND example.invalid` DNS failures, 14 missing
  `ADMIN_API_KEY_E2E` markers, 7 `Received: undefined`.
- `npm run models:check` — up to date, 13 models.
- `node scripts/check-agent-doc-paths.mjs` — 19 pointers, all resolving.
- Prettier — clean on every file touched.

## Merge risk

**Low.** Two-way door, narrow blast radius: no migration, no flag, no row,
no cache, no auth or secret path. The change removes `export` keywords and
moves a helper that already existed twice. `postMcp` is a test-only helper
in the e2e suite; the two call sites are byte-identical to the extracted
version. Revert is `git revert a11feb5`.

## Note on CI

Both workflows ran on this PR. `Fast checks` and `E2E Gate Sentinel`
passed. `Deploy staging (for E2E)` and `E2E Tests` skipped: they only
execute for `prerelease/*`, `release/*` or the `e2e` label. So the
executed checks are `Fast checks` and `E2E Gate Sentinel`, and the skipped
ones are skipped by design rather than because this PR is documentation.
