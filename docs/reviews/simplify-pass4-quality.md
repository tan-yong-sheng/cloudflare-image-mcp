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
    `SliderBounds`, `GenerationInput`.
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
`McpHandlerDeps`, `CallerKeySummary`, `FailureKind` and `SecretFinding`.
They are the module's intended API surface: each one is named by an
exported function's signature, so a caller of that function has to be able
to name the type. They are kept exported as a deliberate API choice, not
because the build would fail without it.

Two of the five sit outside the workers declaration emit entirely:
`TargetConfig` lives in the e2e package, whose `tsconfig.json` sets
`"noEmit": true` and emits no declarations; `SecretFinding` lives in
`workers/src/test-utils/`, which `workers/tsconfig.json` excludes from the
shipped-code build (`"exclude": ["node_modules", "dist", "src/**/*.test.ts",
"src/test-utils/**"]`). The other three (`McpHandlerDeps`,
`CallerKeySummary`, `FailureKind`) are in the workers build, but TypeScript
emits a private type into the module's `.d.ts` when it appears in an
exported signature, so un-exporting them would not break the emit either.
The audit verified this by un-exporting each of the five in turn and
re-running the declaration emit: every case exited 0.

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

## Pass 3 — bot review of this record (PR #178)

`cubic` and `coderabbit` reviewed this document and raised eight
findings. All eight were real accuracy defects in the record, not in
#177's diff, and all eight are fixed by the follow-up commit on this
branch. The substantive ones:

- The symbol inventory named 17 of the 18 and omitted `GenerationInput`.
- The declaration rationale contradicted the audit: it said private types
  in exported signatures are emitted without needing the export, and then
  said un-exporting the five retained types would break the emit. The
  retained exports are an API-surface choice; the build-break claim was
  wrong, and the section above now says so, with the evidence.
- The e2e failure breakdown did not add up: 49 + 14 + 7 = 70 against a
  reported 72 failed. The breakdown is now measured, not remembered.
- The e2e typecheck command was written as `cd e2e && tsc --noEmit`. That
  does not work as written: `e2e/` has no TypeScript dependency of its own,
  so a bare `tsc` resolves to a pnpm shim rather than the compiler. The
  command now names the workers' compiler explicitly.
- The CI note did not name the workflow/job pairs, so a skipped E2E job
  could read as a skipped workflow.

## Verification

All commands ran in the pass-4 worktree at `6eaa18b`, the pre-squash
commit of the same content.

- `cd workers && npx tsc --noEmit` — clean. Typecheck gate; counts
  nothing. This is the gate that catches a wrongly un-exported symbol in
  the workers package, where 9 of the 18 removals live (`buildMcpServer`,
  `AuthResult`, `CreatedCallerKey`, `CreateCallerKeyInput`,
  `CallerKeyMutationResult`, `SizeTier`, `AspectRatio`,
  `OpenAITransportOptions`, `PoolLoaderDeps`): a worker module that still
  imported one of them would fail to resolve it here.
- `cd workers && npx tsc` — declaration emit succeeded (exit 0). This
  validates that declaration generation still works; it is not the gate
  that catches an over-eager un-export, because TypeScript emits a private
  type into the `.d.ts` when it appears in an exported signature.
- `cd workers && npx vitest run` — 37 files / 619 tests pass. Discovery
  scope is every `*.test.ts` under `workers/src` that vitest's default
  include picks up; the count moves when a test file is added, deleted or
  renamed, or when a `test.each` table grows.
- `cd client && npx tsc --noEmit` — clean. Typecheck gate; counts
  nothing. This is the gate for the 4 client removals (`Theme`,
  `SliderBounds`, `GenerationInput`, `ConfirmDialogProps`).
- `cd client && npx vitest run` — 14 files / 169 tests pass, same
  discovery rule under `client/src`.
- `cd e2e && ../workers/node_modules/.bin/tsc --noEmit` — clean. `e2e/`
  has no TypeScript dependency of its own, so the check invokes the
  workers' installed compiler explicitly against the e2e project. This is
  the gate for the 3 e2e removals (`TestTarget`, `TierName`, `TierSpec`):
  it catches a removed e2e export that still has a live caller in the
  e2e specs. It does not cover the worker-module removals — the workers
  check above does.
- `npm run models:check` — up to date, 13 models. `scripts/generate-models.mjs`
  is plain JavaScript with no typecheck of its own, so this is the gate
  for its 2 removals (`renderRegistryLiteral`, `renderModelsFile`): the
  script calls them, so a broken call would fail the check.
- `cd e2e && npx playwright test` — 72 failed / 2 skipped, identical to the
  same run on unmodified `origin/main`. The suite count changes with the
  spec files under `e2e/tests`; the 72/2 split is the no-target baseline,
  not a pass. The failure profile, not the count, is the oracle. Measured
  from the JSON reporter output, the 72 failures split as:
  - 44 API-context DNS failures (`getaddrinfo ENOTFOUND example.invalid`).
  - 16 browser navigation DNS failures (`ERR_NAME_NOT_RESOLVED at
https://example.invalid/`).
  - 7 missing `ADMIN_API_KEY_E2E` markers.
  - 5 MCP SDK connection failures (`TypeError: fetch failed`) against the
    same unreachable host.
  - 2 skipped-for-missing-`API_KEY` MCP auth tests, which the reporter
    records as `skipped` rather than `failed`.
    The 2 skipped tests are the `skipped` half of the 72/2 split; the
    72 failures are the 72 rows above counted without the two.
- `node scripts/check-agent-doc-paths.mjs` — 19 pointers, all resolving.
- Prettier — clean on every file touched.

## Merge risk

**Low.** Two-way door, narrow blast radius: no migration, no flag, no row,
no cache, no auth or secret path. The change removes `export` keywords and
moves a helper that already existed twice. `postMcp` is a test-only helper
in the e2e suite; the two call sites are byte-identical to the extracted
version. Revert is `git revert a11feb5`.

## Note on CI

Both workflows ran on this PR.

- The `PR Checks` workflow's `Fast checks` job passed.
- The `E2E Tests` workflow's `E2E Gate Sentinel` job passed, while its
  `Deploy staging (for E2E)`, `E2E Tests` and `Cleanup Staging Worker`
  jobs skipped: those jobs execute only for `prerelease/*`, `release/*` or
  the `e2e` label.

So the executed checks are the `PR Checks` / `Fast checks` pair and the
`E2E Tests` / `E2E Gate Sentinel` pair. The skipped jobs were skipped by
design, not because this PR is documentation.
