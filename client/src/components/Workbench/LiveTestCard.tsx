import { useState } from "react";
import { keyTestScope, type KeyTestScope } from "../../api/admin";
import { useModels } from "../../api/models";
import type {
  AdminKey,
  ConcreteModelId,
  KeyTestResult,
  KeyTestRun,
  ModelConfig,
  RunKeyTestRequest,
} from "../../api/types";

export interface LiveTestCardProps {
  /** The provider keys from the health payload; labels stay masked. */
  keys: AdminKey[];
  /** Whether the run request is in flight. */
  running: boolean;
  /** The message of the run's failed request, when the request failed. */
  error: string | null;
  /** The most recent run: the scope it used and its per-pairing results. */
  lastRun: KeyTestRun | null;
  /** Starts a run with the scoped body the card builds. */
  onRun: (request: RunKeyTestRequest) => void;
}

/** How many strip rows are shown; the showing line accounts for the rest. */
const STRIP_CAP = 4;

/**
 * The rows the strip shows, most relevant first: every failure (the
 * operator needs the error text), then the fastest passes, cut to the
 * cap. The showing line names what the cap hid.
 */
function stripRows(results: KeyTestResult[]): KeyTestResult[] {
  const failures = results.filter((row) => !row.ok);
  const passes = results.filter((row) => row.ok).sort((a, b) => a.ms - b.ms);
  // Every failure is shown; the cap applies to the passes only.
  return [
    ...failures,
    ...passes.slice(0, Math.max(0, STRIP_CAP - failures.length)),
  ];
}

function scopeChipClass(active: boolean): string {
  return `chip ${active ? "chip-active" : "text-muted"}`;
}

/**
 * Card 2 of the operations rail: a two-scope live provider probe.
 *
 * One side of every run is a concrete single selection and the other is
 * the wildcard, so the all-keys × all-models body the endpoint refuses
 * cannot be built here — the scope buttons pick which side is concrete,
 * and the run trigger stays dead until that side is chosen.
 */
export function LiveTestCard({
  keys,
  running,
  error,
  lastRun,
  onRun,
}: LiveTestCardProps) {
  const registry = useModels();
  const models = registry.data ?? [];
  const [scope, setScope] = useState<KeyTestScope>("key");
  const [keyId, setKeyId] = useState("");
  const [modelId, setModelId] = useState("");

  // A key selected before it was disabled is no longer an option: the
  // probe store lists enabled keys only, so such a selection would only
  // answer "unknown". It reads as unchosen here, and the run stays dead.
  const enabledKeys = keys.filter((key) => key.enabled !== false);
  const effectiveKeyId = enabledKeys.some((key) => String(key.id) === keyId)
    ? keyId
    : "";

  // Same rule on the model side: a selection the registry no longer
  // offers reads as unchosen, so a stale id can never reach the probe.
  const effectiveModelId = models.some((model) => model.id === modelId)
    ? modelId
    : "";

  // The concrete side must be chosen before a run can fire; the wildcard
  // side is supplied by the scope itself.
  const ready =
    scope === "key" ? effectiveKeyId !== "" : effectiveModelId !== "";

  const run = () => {
    if (scope === "key" && effectiveKeyId !== "") {
      onRun({ keyIds: [Number(effectiveKeyId)], modelIds: ["*"] });
      return;
    }
    if (scope === "model" && effectiveModelId !== "") {
      // The select only offers registry ids, so this is never "*".
      onRun({
        keyIds: ["*"],
        modelIds: [effectiveModelId as ConcreteModelId],
      });
    }
  };

  const labelFor = (row: KeyTestResult): string => {
    if (!lastRun || keyTestScope(lastRun.request) === "model") {
      const key = keys.find((entry) => entry.id === row.keyId);
      return key
        ? `${key.label} (${key.maskedKey ?? `#${key.id}`})`
        : `key #${row.keyId}`;
    }
    const model = models.find((entry) => entry.id === row.modelId);
    return model?.name ?? row.modelId;
  };

  // A 200 whose body is not the pinned shape is a broken answer, not a
  // crash: the strip renders what arrived, nothing if nothing did.
  const runResults = lastRun?.results ?? [];
  const rows = stripRows(runResults);

  return (
    <div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          id="adminOpsScopeKey"
          className={scopeChipClass(scope === "key")}
          aria-pressed={scope === "key"}
          title="Probe every exposed model with one key"
          onClick={() => setScope("key")}
        >
          1 key → all models
        </button>
        <button
          type="button"
          id="adminOpsScopeModel"
          className={scopeChipClass(scope === "model")}
          aria-pressed={scope === "model"}
          title="Probe one model with every key"
          onClick={() => setScope("model")}
        >
          all keys → 1 model
        </button>
      </div>
      <div className="mt-3 space-y-2">
        <select
          id="adminOpsTestKeySelect"
          aria-label="Key to test"
          className="w-full text-sm"
          value={effectiveKeyId}
          disabled={scope !== "key" || running}
          onChange={(event) => setKeyId(event.target.value)}
        >
          <option value="">Select a key…</option>
          {enabledKeys.map((key) => (
            <option key={key.id} value={String(key.id)}>
              {key.label} ({key.maskedKey ?? `#${key.id}`})
            </option>
          ))}
        </select>
        <select
          id="adminOpsTestModelSelect"
          aria-label="Model to test"
          className="w-full text-sm"
          value={effectiveModelId}
          disabled={scope !== "model" || running}
          onChange={(event) => setModelId(event.target.value)}
        >
          <option value="">Select a model…</option>
          {models.map((model: ModelConfig) => (
            // The id, not the display name: several families can serve
            // models that share a name, and the probe targets one entry.
            <option key={model.id} value={model.id}>
              {model.id}
            </option>
          ))}
        </select>
        <button
          type="button"
          id="adminOpsTestRun"
          className="btn btn-primary text-sm w-full"
          disabled={!ready || running}
          aria-busy={running}
          onClick={run}
        >
          {running ? "Testing…" : "Run test"}
        </button>
      </div>
      <p
        id="adminOpsTestWarning"
        className="alert-warning text-xs p-2 mt-3 rounded"
      >
        All-keys × all-models is never offered: one accidental run could burn
        every key's provider quota at once. Each scope fires the minimum calls —
        N models or N keys, never N×M.
      </p>
      {error ? (
        <p
          id="adminOpsTestError"
          role="alert"
          className="text-xs p-2 mt-3 rounded bg-red-900/30 text-red-300 border border-red-700"
        >
          {error}
        </p>
      ) : null}
      {lastRun ? (
        <div id="adminOpsTestResults" className="mt-3">
          <ul className="space-y-1">
            {rows.map((row) => (
              <li
                key={`${row.keyId}-${row.modelId}`}
                className="flex items-center justify-between gap-2 text-xs"
              >
                <span className="truncate">{labelFor(row)}</span>
                {row.ok ? (
                  <span
                    className="font-mono whitespace-nowrap"
                    style={{ color: "var(--success)" }}
                  >
                    {row.ms} ms
                  </span>
                ) : (
                  <span
                    className="font-mono truncate"
                    title={row.error}
                    style={{ color: "var(--error)" }}
                  >
                    {row.error}
                  </span>
                )}
              </li>
            ))}
          </ul>
          <p id="adminOpsTestShowing" className="text-xs text-muted mt-2">
            {keyTestScope(lastRun.request) === "key"
              ? "1 key → all models"
              : "all keys → 1 model"}
            {" · showing "}
            {rows.length} of {runResults.length}{" "}
            {runResults.length === 1 ? "result" : "results"}
          </p>
        </div>
      ) : null}
    </div>
  );
}
