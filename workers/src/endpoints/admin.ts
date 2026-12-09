// ============================================================================
// Admin API - D1 pool health, provider key writes (R2, #74), caller keys (#125)
// ============================================================================
// Read first, write second (per #74): health exposes pool counts, labels,
// exposure, and config version, plus a masked hint per key — enough to tell
// two keys apart, never enough to use one. Key writes seal server-side with
// PROVIDER_DATA_KEY and ride the R1b ledger: add inserts a version-1 row,
// rotate revokes+inserts in one transaction, disable flips enabled. Every
// mutation bumps config_versions
// (the pool cache's reload signal) and writes an admin_audit row (actor,
// action, key). Routes sit behind TWO gates: the existing API_KEYS bearer
// (401, unchanged) then X-Admin-Key against ADMIN_API_KEY (403) — checked
// constant-time so a wrong admin key isn't a timing oracle.
//
// Caller keys are the other kind of secret this API touches: the bearer
// tokens a client sends to reach /v1/* and /mcp*. The list (#125) carries
// names, masked hints, and the enabled flag; the create path (#126) turns
// a name plus an optional operator secret into a row and returns the
// plaintext exactly once — a one-way verifier cannot reproduce it, so this
// 201 is the only time the secret is ever served. It rides no-store like
// every admin response, so the one-shot secret cannot linger in a cache.

import type { Env, ModelConfig } from "../types.js";
import {
  ADMIN_CALLER_KEYS_PATH,
  ADMIN_HEALTH_PATH,
  ADMIN_KEYS_PATH,
  ADMIN_KEYS_TEST_PATH,
} from "../routes.js";
import {
  maskToken,
  openEnvelope,
  sealToken,
} from "../services/provider-crypto.js";
import {
  callerKeyVerifier,
  deriveCallerPepper,
} from "../services/caller-crypto.js";
import {
  createCallerKey,
  deleteCallerKey,
  listCallerKeys,
  renameCallerKey,
  rotateCallerKey,
  toggleCallerKey,
} from "../services/caller-store.js";
import { getProviderPools } from "../services/pool-cache.js";
import {
  addProviderKey,
  AdminStoreError,
  deleteProviderKey,
  disableProviderKey,
  getAdminHealth,
  listProbeKeys,
  MAX_WEIGHT,
  rotateProviderKey,
  updateProviderKey,
  type AdminCommitResult,
  type AdminD1,
  type AdminWrite,
  type CredentialReadiness,
  type ProbeKeyRow,
} from "../services/admin-store.js";
import { extractImageResult } from "../services/image-generator.js";
import { ParamParser } from "../services/param-parser.js";
import { ProviderPool } from "../services/provider-pool.js";
import {
  DispatchingAITransport,
  TRANSPORT_FACTORIES,
} from "../services/transports.js";
import {
  getModelConfig,
  isModelExposed,
  MODEL_CONFIGS,
} from "../config/models.js";

/** Routes the client also calls; workers/src/routes.ts is the shared source. */
export {
  ADMIN_CALLER_KEYS_PATH,
  ADMIN_HEALTH_PATH,
  ADMIN_KEYS_PATH,
  ADMIN_KEYS_TEST_PATH,
};

/**
 * Ids arrive as path text. Anything past a safe integer cannot address a row
 * and would reach D1 as a rounded float or Infinity, so it is rejected before
 * the store sees it.
 */
function parseKeyId(value: string): number | null {
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * Every admin response is per-operator state — pool health, masked key hints,
 * caller keys — and none of it may outlive the session that fetched it, so no
 * admin response is cacheable. The default lives here rather than on each
 * handler so a new route cannot forget it (#125).
 */
function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * One OpenAI-style error envelope for every admin surface (per
 * CODING_STANDARDS error envelopes). status is the transport code; type
 * names the kind. Callers below only supply the message.
 */
function errorJson(
  status: number,
  message: string,
  type: "invalid_request_error" | "api_error" = "invalid_request_error",
  code: string | null = null
): Response {
  return json({ error: { message, type, code } }, status);
}

/** 403 response: standard OpenAI error envelope with invalid_request_error. */
function forbidden(): Response {
  return errorJson(403, "Invalid admin key");
}

const MAX_ADMIN_KEY_LENGTH = 512;

/** Admin write bodies are tiny ({providerId,label,apiToken}); cap the read. */
const MAX_ADMIN_BODY_BYTES = 16 * 1024;

/**
 * Constant-time comparison using fixed-size SHA-256 digests over padded buffers.
 * Encodes inputs to UTF-8 and pads both buffers to MAX_ADMIN_KEY_LENGTH bytes.
 * Validates byte lengths first so multibyte strings never overflow the buffer.
 */
async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (
    ab.byteLength > MAX_ADMIN_KEY_LENGTH ||
    bb.byteLength > MAX_ADMIN_KEY_LENGTH
  ) {
    return false;
  }
  const paddedA = new Uint8Array(MAX_ADMIN_KEY_LENGTH);
  const paddedB = new Uint8Array(MAX_ADMIN_KEY_LENGTH);
  paddedA.set(ab);
  paddedB.set(bb);
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", paddedA),
    crypto.subtle.digest("SHA-256", paddedB),
  ]);
  const viewA = new Uint8Array(digestA);
  const viewB = new Uint8Array(digestB);
  let diff = ab.byteLength ^ bb.byteLength;
  for (let i = 0; i < 32; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

/** Second gate for admin routes; call after the bearer gate passed.
 * Fail-closed: an unconfigured management key (or an empty presented
 * key) never authenticates — empty-equals-empty must not open the gate.
 * Inputs exceeding MAX_ADMIN_KEY_LENGTH fail closed before hashing. */
export async function checkAdminKey(
  request: Request,
  env: Env
): Promise<boolean> {
  try {
    const configured = env.ADMIN_API_KEY ?? "";
    if (configured.length === 0 || configured.length > MAX_ADMIN_KEY_LENGTH) {
      return false;
    }
    const presented = request.headers.get("X-Admin-Key") ?? "";
    if (presented.length === 0 || presented.length > MAX_ADMIN_KEY_LENGTH) {
      return false;
    }
    return await timingSafeEqual(presented, configured);
  } catch {
    return false;
  }
}

/**
 * Production adapter: a D1Database-shaped handle plus the atomic commit
 * above. Statements are described by the store, executed nowhere until
 * commit — the same write lists the S2 harness runs inside BEGIN/COMMIT.
 */
function d1AdminStore(db: NonNullable<Env["PROVIDER_DB"]>): AdminD1 {
  return {
    commit: commitWithD1(db),
    // D1PreparedStatement already satisfies BoundStmt & { bind }, so the
    // engine's own statement crosses the seam directly. An extra adapter
    // here would be a pass-through: its interface mirrors the statement's.
    prepare: (sql: string) => db.prepare(sql),
  };
}

export interface AdminDeps {
  adminStore?: AdminD1;
}

function badRequest(message: string): Response {
  return errorJson(400, message);
}

function internalError(message = "Internal server error"): Response {
  return errorJson(500, message, "api_error");
}

function storeError(error: unknown): Response {
  if (error instanceof AdminStoreError) {
    if (error.status === 500) {
      return internalError("key write failed");
    }
    return errorJson(error.status, error.message);
  }
  // Sanitize unexpected DB or runtime errors: do not leak raw error.message to caller
  console.error("Admin store error:", error);
  return internalError("Internal server error");
}

/**
 * Read the request body as text, refusing anything over MAX_ADMIN_BODY_BYTES.
 * Content-Length short-circuits the common case; the reader also counts bytes
 * so an absent or understated header cannot smuggle a large body past JSON
 * parsing and sealing. Oversize is a 413, not a silent truncation.
 */
async function readBoundedBody(request: Request): Promise<string> {
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > MAX_ADMIN_BODY_BYTES) {
    throw new AdminStoreError(413, "request body too large");
  }
  const body = request.body;
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ADMIN_BODY_BYTES) {
        throw new AdminStoreError(413, "request body too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch (error) {
    if (error instanceof AdminStoreError) {
      await reader.cancel().catch(() => {});
      throw error;
    }
    throw new AdminStoreError(400, "request body must be a JSON object");
  }
  return text;
}

async function requestJson(request: Request): Promise<Record<string, unknown>> {
  const raw = await readBoundedBody(request);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Falls through to the object-shape rejection below.
  }
  throw new AdminStoreError(400, "request body must be a JSON object");
}

/**
 * GET /api/admin/health — pool counts, key labels, exposure, config
 * version. Active credential versions only; disabled keys are listed with
 * their flag so an operator can see what is parked.
 *
 * Each key also carries `maskedKey`, the hint the table shows in place of a
 * token it must never receive. The mask is computed here because this is
 * where PROVIDER_DATA_KEY lives: open the active envelope, keep five leading
 * and four trailing characters. Without a data key there is no hint — the
 * page still loads, and editing a key reseals one.
 */
export async function handleAdminHealth(
  store: AdminD1 | null,
  readiness: CredentialReadiness,
  dataKey?: string
): Promise<Response> {
  if (!store) {
    return json({
      providers: [],
      keys: [],
      exposure: [],
      configVersion: null,
      hasServableCredential: readiness.any,
      hasServableCredentialByProvider: readiness.byProvider,
    });
  }
  const openMask = dataKey
    ? async (envelope: string) =>
        maskToken(await openEnvelope(envelope, dataKey))
    : undefined;
  return json(await getAdminHealth(store, readiness, openMask));
}

/**
 * The caller-key pepper, derived per request and held in closure only:
 * never stored, logged, or returned. Returns null when PROVIDER_DATA_KEY
 * is unset; callers turn that into the same 500 the store errors use.
 * One home for the dataKey check + derive pair the four caller-key
 * handlers share.
 */
async function callerPepper(env: Env): Promise<Uint8Array | null> {
  const dataKey = env.PROVIDER_DATA_KEY;
  if (!dataKey) return null;
  return deriveCallerPepper(dataKey);
}

/**
 * Route admin requests. The bearer gate already ran in index.ts; this
 * module owns the management-key gate and the method dispatch. That
 * bearer gate only exists when API_KEYS is set — the app-wide auth bypass
 * treats unset API_KEYS as authenticated — so this module refuses admin
 * outright in that state instead of degrading to a single gate. Writes go
 * through an injectable store (deps.adminStore, default d1AdminStore):
 * the store executes the real SQL against any D1Database-shaped handle,
 * so the S2 harness runs the same statements as production against the
 * real migrations, while S1 exercises them through the router.
 */
export async function handleAdmin(
  request: Request,
  path: string,
  env: Env,
  deps?: AdminDeps
): Promise<Response | null> {
  if (!path.startsWith("/api/admin/")) return null;
  if (!hasConfiguredEnvKeys(env)) {
    // Fail closed, and say why: the presented management key is not the
    // problem, so "Invalid admin key" would send the operator hunting for a
    // key that cannot work here. Its own code lets the workbench show this
    // reason instead of blaming the key.
    console.warn("admin API refused: API_KEYS is not configured");
    return errorJson(
      403,
      "Admin API is disabled: this Worker has no API_KEYS configured, so its admin gate cannot be satisfied.",
      "api_error",
      "admin_disabled"
    );
  }
  if (!(await checkAdminKey(request, env))) return forbidden();
  try {
    const store = deps?.adminStore;
    const db = env.PROVIDER_DB;
    const active = store ?? (db ? d1AdminStore(db) : null);
    if (request.method === "GET" && path === ADMIN_HEALTH_PATH) {
      // Readiness comes from the provider pools — the same predicate
      // inference picks with — not from the key list, which cannot see an
      // unopenable envelope. The generator's "no credentials" warning reads
      // the global flag; the per-provider map is what routing splits on, so
      // the two can never disagree.
      const pools = await getProviderPools(env);
      return await handleAdminHealth(
        active,
        {
          any: pools.hasAnyServable(),
          byProvider: pools.readiness(),
        },
        env.PROVIDER_DATA_KEY
      );
    }
    if (!active) return internalError("no admin store bound");
    if (request.method === "GET" && path === ADMIN_CALLER_KEYS_PATH) {
      // Caller keys are the bearer tokens clients send to reach /v1/* and
      // /mcp*. The list carries names, masked hints, and the enabled flag —
      // never a verifier, never a secret.
      return json({ keys: await listCallerKeys(active) });
    }
    if (request.method === "POST" && path === ADMIN_CALLER_KEYS_PATH) {
      return await handleCreateCallerKey(request, env, active);
    }
    const callerRotate = path.match(
      /^\/api\/admin\/caller-keys\/(\d+)\/rotate$/
    );
    if (request.method === "POST" && callerRotate) {
      const id = parseKeyId(callerRotate[1]);
      if (id === null) return errorJson(400, "key id is not a safe integer");
      return await handleRotateCallerKey(env, active, id);
    }
    const callerToggle = path.match(
      /^\/api\/admin\/caller-keys\/(\d+)\/toggle$/
    );
    if (request.method === "POST" && callerToggle) {
      const id = parseKeyId(callerToggle[1]);
      if (id === null) return errorJson(400, "key id is not a safe integer");
      return await handleToggleCallerKey(env, active, id);
    }
    const callerRename = path.match(
      /^\/api\/admin\/caller-keys\/(\d+)\/rename$/
    );
    if (request.method === "POST" && callerRename) {
      const id = parseKeyId(callerRename[1]);
      if (id === null) return errorJson(400, "key id is not a safe integer");
      return await handleRenameCallerKey(request, env, active, id);
    }
    const callerDelete = path.match(/^\/api\/admin\/caller-keys\/(\d+)$/);
    if (request.method === "DELETE" && callerDelete) {
      const id = parseKeyId(callerDelete[1]);
      if (id === null) return errorJson(400, "key id is not a safe integer");
      return await handleDeleteCallerKey(env, active, id);
    }
    if (request.method === "POST" && path === ADMIN_KEYS_PATH) {
      return await handleAddKey(request, env, active);
    }
    if (request.method === "POST" && path === ADMIN_KEYS_TEST_PATH) {
      return await handleKeysTest(request, env, active);
    }
    const rotate = path.match(/^\/api\/admin\/keys\/(\d+)\/rotate$/);
    if (request.method === "POST" && rotate) {
      const id = parseKeyId(rotate[1]);
      if (id === null) return errorJson(400, "key id is not a safe integer");
      return await handleRotateKey(request, env, active, id);
    }
    const disable = path.match(/^\/api\/admin\/keys\/(\d+)\/disable$/);
    if (request.method === "POST" && disable) {
      const id = parseKeyId(disable[1]);
      if (id === null) return errorJson(400, "key id is not a safe integer");
      return await handleDisableKey(request, env, active, id);
    }
    const update = path.match(/^\/api\/admin\/keys\/(\d+)$/);
    if (request.method === "PATCH" && update) {
      const id = parseKeyId(update[1]);
      if (id === null) return errorJson(400, "key id is not a safe integer");
      return await handleUpdateKey(request, env, active, id);
    }
    const remove = path.match(/^\/api\/admin\/keys\/(\d+)\/delete$/);
    if (request.method === "POST" && remove) {
      const id = parseKeyId(remove[1]);
      if (id === null) return errorJson(400, "key id is not a safe integer");
      return await handleDeleteKey(request, env, active, id);
    }
    return errorJson(404, "Not found");
  } catch (error) {
    return storeError(error);
  }
}

/**
 * Production commit: D1 batch of BOUND, UNEXECUTED prepared statements.
 * The statements must reach db.batch without running first — mapping
 * over runners (s.run()) would execute each write in its own auto-commit
 * and hand promises to batch, breaking atomicity and the call itself.
 */
export function commitWithD1(
  db: NonNullable<Env["PROVIDER_DB"]>
): AdminD1["commit"] {
  return async (writes: readonly AdminWrite[]): Promise<AdminCommitResult> => {
    const results = (await db.batch(
      writes.map((w) => db.prepare(w.sql).bind(...w.params))
    )) as readonly { meta?: { last_row_id?: number; changes?: number } }[];
    // D1 reports the inserted row id on the first write's result; hand it
    // back so add keys resolve inside the commit, never via a later read.
    const keyId =
      typeof results[0]?.meta?.last_row_id === "number"
        ? results[0].meta.last_row_id
        : null;
    // And the first write's changed-row count, so an UPDATE-led commit can
    // tell "row gone between read and commit" from a reporting engine.
    const changes =
      typeof results[0]?.meta?.changes === "number"
        ? results[0].meta.changes
        : undefined;
    return { keyId, changes };
  };
}

/** POST /api/admin/keys — add a key. Seals server-side; echoes identity only. */
async function handleAddKey(
  request: Request,
  env: Env,
  store: AdminD1
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await requestJson(request);
  } catch (error) {
    return storeError(error);
  }
  let fields: KeyFields;
  try {
    fields = parseKeyFields(body, { requireToken: true });
  } catch (error) {
    return storeError(error);
  }
  const dataKey = env.PROVIDER_DATA_KEY;
  if (!dataKey) {
    return internalError("no sealing key configured");
  }
  try {
    const summary = await addProviderKey(store, (t) => sealToken(t, dataKey), {
      providerId:
        typeof body["providerId"] === "string" ? body["providerId"] : "",
      label: typeof body["label"] === "string" ? body["label"] : "",
      apiToken: fields.apiToken ?? "",
      accountId: fields.accountId,
      weight: fields.weight,
      enabled: fields.enabled,
    });
    // Identity only: the settings page echoes this — the token that
    // arrived in the request must never come back out.
    return json(summary, 201);
  } catch (error) {
    return storeError(error);
  }
}

/** POST /api/admin/keys/:id/rotate — supersede the active version. */
async function handleRotateKey(
  request: Request,
  env: Env,
  store: AdminD1,
  keyId: number
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await requestJson(request);
  } catch (error) {
    return storeError(error);
  }
  const dataKey = env.PROVIDER_DATA_KEY;
  if (!dataKey) {
    return internalError("no sealing key configured");
  }
  if (typeof body["apiToken"] !== "string" || body["apiToken"].length === 0) {
    return badRequest("apiToken is required");
  }
  try {
    const summary = await rotateProviderKey(
      store,
      (t) => sealToken(t, dataKey),
      keyId,
      body["apiToken"]
    );
    return json(summary);
  } catch (error) {
    return storeError(error);
  }
}

/** POST /api/admin/keys/:id/disable — park the key (kept, unserved). */
async function handleDisableKey(
  request: Request,
  env: Env,
  store: AdminD1,
  keyId: number
): Promise<Response> {
  try {
    return json(await disableProviderKey(store, keyId));
  } catch (error) {
    return storeError(error);
  }
}

interface KeyFields {
  accountId?: string;
  weight?: number;
  enabled?: boolean;
  apiToken?: string;
}

/** Shared body parsing for add/edit writes; 400s as AdminStoreError. */
function parseKeyFields(
  body: Record<string, unknown>,
  options: { requireToken: boolean }
): KeyFields {
  const fields: KeyFields = {};
  if (body["accountId"] !== undefined) {
    if (typeof body["accountId"] !== "string") {
      throw new AdminStoreError(400, "accountId must be a string");
    }
    fields.accountId = body["accountId"];
  }
  if (body["weight"] !== undefined) {
    const weight = body["weight"];
    if (
      typeof weight !== "number" ||
      !Number.isInteger(weight) ||
      weight < 0 ||
      weight > MAX_WEIGHT
    ) {
      throw new AdminStoreError(
        400,
        "weight must be an integer between 0 and " + MAX_WEIGHT
      );
    }
    fields.weight = weight;
  }
  if (body["enabled"] !== undefined) {
    if (typeof body["enabled"] !== "boolean") {
      throw new AdminStoreError(400, "enabled must be a boolean");
    }
    fields.enabled = body["enabled"];
  }
  if (body["apiToken"] !== undefined) {
    if (typeof body["apiToken"] !== "string") {
      throw new AdminStoreError(400, "apiToken must be a string");
    }
    // An explicit "" is a caller mistake, not "keep the version": the edit
    // sheet omits the field to keep it, and rotate/add reject empty outright.
    if (body["apiToken"].length === 0) {
      throw new AdminStoreError(400, "apiToken is required");
    }
    fields.apiToken = body["apiToken"];
  }
  if (options.requireToken && !fields.apiToken) {
    throw new AdminStoreError(400, "apiToken is required");
  }
  return fields;
}

/**
 * PATCH /api/admin/keys/:id — edit a key. Field edits (account id,
 * weight, enabled) with optional rotate-on-save: a present apiToken
 * rides the revoke-then-insert ledger inside the same transaction.
 * Echoes identity + edited fields only; the token never comes back out.
 */
async function handleUpdateKey(
  request: Request,
  env: Env,
  store: AdminD1,
  keyId: number
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await requestJson(request);
  } catch (error) {
    return storeError(error);
  }
  let fields: KeyFields;
  try {
    fields = parseKeyFields(body, { requireToken: false });
  } catch (error) {
    return storeError(error);
  }
  const dataKey = env.PROVIDER_DATA_KEY;
  if (fields.apiToken && !dataKey) {
    return internalError("no sealing key configured");
  }
  try {
    const summary = await updateProviderKey(
      store,
      (t) => sealToken(t, dataKey ?? ""),
      {
        keyId,
        accountId: fields.accountId,
        weight: fields.weight,
        enabled: fields.enabled,
        apiToken: fields.apiToken ? fields.apiToken : undefined,
      }
    );
    return json(summary);
  } catch (error) {
    return storeError(error);
  }
}

/** POST /api/admin/keys/:id/delete — hard delete the key and its versions. */
async function handleDeleteKey(
  request: Request,
  env: Env,
  store: AdminD1,
  keyId: number
): Promise<Response> {
  try {
    return json(await deleteProviderKey(store, keyId));
  } catch (error) {
    return storeError(error);
  }
}

// Live key test (#149) - POST /api/admin/keys/test
// ============================================================================
// One minimal real inference per (key, model) pairing, reported per pairing.
// The quota-waste guards run before anything else: wildcards on both lists
// and pairing counts over the cap are refused up front, because every
// pairing is a provider call and Workers cap subrequests per request — an
// over-wide request would fail partway with quota already spent.

/** Most pairings one live-test request may run (#149). */
const MAX_TEST_PAIRINGS = 50;

const PROBE_PROMPT = "liveness test";

/** Tiny solid PNGs (64x64, ~130 bytes each) for the masked-edit probe: a
 * model whose registry entry declares the mask required refuses a request
 * without both, so the probe sends the smallest honest inputs instead of
 * failing before inference ever runs. Solid gray image, solid white mask
 * (white = the area to edit). */
const PROBE_IMAGE_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PMQ0AAAwDoEqv9ErYvQQckD4XAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYHLAB8+AWnmfUycAAAAAElFTkSuQmCC";
const PROBE_MASK_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PMQ0AAAwDoPo33UrYvQQckD4XAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYHLAMpT0sIcNbcEAAAAAElFTkSuQmCC";

/**
 * One per-pairing live-test outcome — the shape the workbench card (#153)
 * renders. ms is 0 when the pairing was refused before any inference ran;
 * error is absent exactly when ok is true.
 */
export interface KeyTestResult {
  keyId: number;
  modelId: string;
  ok: boolean;
  ms: number;
  error?: string;
}

/** A refusal that happened before any inference: no time was spent. */
function failedPairing(
  keyId: number,
  modelId: string,
  error: string
): KeyTestResult {
  return { keyId, modelId, ok: false, ms: 0, error };
}

/** One key refused for the same reason against every model, in order. */
function refuseAll(
  keyId: number,
  models: { requested: string }[],
  message: string
): KeyTestResult[] {
  return models.map((model) => failedPairing(keyId, model.requested, message));
}

/**
 * Minimal inference payload for one model, derived from its registry entry:
 * the declared default step count and the smallest dimensions the model
 * accepts (the dimension parameter's step when the limits declare no floor).
 * The registry is the single source — nothing per-model is hardcoded. Only
 * parameters the model declares reach the payload (the payload contract), so
 * a model without dimension parameters simply uses its provider defaults.
 */
function probePayload(model: ModelConfig): Record<string, unknown> {
  const width = Math.max(
    model.limits.minWidth,
    model.parameters["width"]?.step ?? 1,
    1
  );
  const height = Math.max(
    model.limits.minHeight,
    model.parameters["height"]?.step ?? 1,
    1
  );
  const params = {
    prompt: PROBE_PROMPT,
    rawPrompt: PROBE_PROMPT,
    ...(model.parameters["steps"] || model.parameters["num_steps"]
      ? { steps: model.limits.defaultSteps }
      : {}),
    ...(model.parameters["width"] && model.parameters["height"]
      ? { width, height }
      : {}),
    // A size-tier provider rejects a dimension its tiers do not declare
    // (Agnes starts at 1024x1024 while its width floor reads 512), so the
    // probe asks for the smallest declared tier, not the numeric floor.
    ...(model.parameters["size"]
      ? { size: model.limits.supportedSizes[0] ?? `${width}x${height}` }
      : {}),
    ...(model.editCapabilities?.mask === "required"
      ? { image_b64: PROBE_IMAGE_B64, mask_b64: PROBE_MASK_B64 }
      : {}),
  };
  return ParamParser.buildPayload(params, model).payload;
}

/** A probe is one inference; it must not hold the admin request open. */
const PROBE_TIMEOUT_MS = 15_000;

/**
 * Bound one probe's transport call. The timeout cancels the outbound
 * request, not just the wrapper: a probe that only stops waiting leaves
 * its provider request running while the next pairing starts, so repeated
 * timeouts would stack concurrent provider calls and spend real quota
 * the operator never asked for.
 */
function withProbeTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Reject before aborting: the race settles with the timeout error
      // synchronously, so a fetch that rejects on abort can never replace
      // the "timed out" text the operator reads.
      reject(new Error("provider probe timed out"));
      controller.abort();
    }, PROBE_TIMEOUT_MS);
  });
  return Promise.race([run(controller.signal), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * One minimal inference against one (key, model) pairing. A one-key pool
 * (weight 1, enabled) makes the weighted pick deterministic — the probe
 * tests THIS credential, not a pool draw — and the narrowing poolFor keeps
 * every other provider's credentials out of reach. The transport runs
 * directly, so nothing reaches R2 (a probe stores no images), and error
 * text has already passed the transport's credential scrubbing.
 */
async function runProbe(
  key: {
    label: string;
    accountId: string;
    apiToken: string;
    transport: string;
  },
  model: ModelConfig
): Promise<{ ms: number; error?: string }> {
  const started = Date.now();
  try {
    const pool = new ProviderPool(
      [
        {
          label: key.label,
          accountId: key.accountId,
          apiToken: key.apiToken,
          weight: 1,
          enabled: true,
        },
      ],
      { source: "d1" }
    );
    const transport = new DispatchingAITransport({
      factories: TRANSPORT_FACTORIES,
      poolFor: (name) => (name === key.transport ? pool : undefined),
    });
    const result = await withProbeTimeout((signal) =>
      transport.run(model.id, probePayload(model), model, undefined, {
        signal,
      })
    );
    // A resolved call is not a pass by itself: the transport returns the
    // raw provider payload, and a 200 carrying no image is a failure the
    // pairing must record, the same way a real generation would.
    const extracted = await extractImageResult(result);
    if (
      !extracted ||
      (extracted.kind === "base64" && extracted.data.length === 0) ||
      (extracted.kind === "binary" && extracted.data.byteLength === 0)
    ) {
      throw new Error("model response contained no image data");
    }
    return { ms: Date.now() - started };
  } catch (error) {
    return {
      ms: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function isKeyIdEntry(entry: unknown): entry is number {
  return typeof entry === "number" && Number.isInteger(entry);
}

function isModelIdEntry(entry: unknown): entry is string {
  return typeof entry === "string" && entry.length > 0;
}

/**
 * One target list from the live-test body: either the wildcard, alone, or a
 * list of typed ids. `["*", 42]` is a caller bug, not "everything plus one
 * more" — the body contract is `number[] | ["*"]` for keys and
 * `string[] | ["*"]` for models, so anything else is a 400 before any
 * pairing is resolved.
 */
function parseTestIds<T>(
  value: unknown,
  field: string,
  isEntry: (entry: unknown) => entry is T,
  entryName: string
): { wildcard: boolean; ids: T[] } {
  if (!Array.isArray(value)) {
    throw new AdminStoreError(400, `${field} must be an array`);
  }
  if (value.length === 0) {
    throw new AdminStoreError(400, `${field} must not be empty`);
  }
  if (value.includes("*")) {
    if (value.length > 1) {
      throw new AdminStoreError(
        400,
        `${field} must be either ["*"] or a list of ${entryName}s`
      );
    }
    return { wildcard: true, ids: [] };
  }
  const ids: T[] = [];
  for (const entry of value) {
    if (!isEntry(entry)) {
      throw new AdminStoreError(400, `${field} entries must be ${entryName}s`);
    }
    ids.push(entry);
  }
  // A repeated id would run the same inference twice and report it twice.
  return { wildcard: false, ids: [...new Set(ids)] };
}

/**
 * POST /api/admin/keys/test — probe provider keys with minimal inferences
 * (#149). Both gates already ran. The quota guards (double wildcard,
 * pairing cap) refuse over-wide requests before any inference is scheduled;
 * unknown ids and refused pairings are reported as failed entries in the
 * same response shape instead of failing the request.
 */
async function handleKeysTest(
  request: Request,
  env: Env,
  store: AdminD1
): Promise<Response> {
  const body = await requestJson(request);
  const keys = parseTestIds(body["keyIds"], "keyIds", isKeyIdEntry, "key id");
  const models = parseTestIds(
    body["modelIds"],
    "modelIds",
    isModelIdEntry,
    "model id"
  );
  if (keys.wildcard && models.wildcard) {
    throw new AdminStoreError(
      400,
      'keyIds and modelIds cannot both be ["*"]: every key against every ' +
        "model can exceed the Worker's per-request subrequest limit and burn " +
        "provider quota. Pick specific keys or models."
    );
  }
  const dataKey = env.PROVIDER_DATA_KEY;
  if (!dataKey) {
    return internalError("no sealing key configured");
  }
  const keyRows = await listProbeKeys(store);
  // The cap counts REQUESTED pairings, before ids are resolved: 51 ids are
  // 51 provider calls if they all exist, and the refusal must not depend on
  // how many of them do. Wildcards expand to every key row / every exposed
  // registry model, so the count is only known after expansion.
  const selectedModels: { requested: string; config: ModelConfig | null }[] =
    models.wildcard
      ? Object.values(MODEL_CONFIGS)
          .filter(isModelExposed)
          .map((config) => ({ requested: config.id, config }))
      : models.ids.map((id) => ({ requested: id, config: getModelConfig(id) }));
  const selectedKeys: { requested: number; row: ProbeKeyRow | null }[] =
    keys.wildcard
      ? keyRows.map((row) => ({ requested: row.id, row }))
      : keys.ids.map((id) => ({
          requested: id,
          row: keyRows.find((row) => row.id === id) ?? null,
        }));
  if (selectedKeys.length * selectedModels.length > MAX_TEST_PAIRINGS) {
    throw new AdminStoreError(
      400,
      `refusing to run ${selectedKeys.length * selectedModels.length} ` +
        `pairings: a live-test request is capped at ${MAX_TEST_PAIRINGS} ` +
        "because every pairing is one provider inference and Workers cap " +
        "subrequests per request. Narrow the key or model list."
    );
  }
  // Sequential by design: parallel fan-out would burst provider quota —
  // exactly what the guards above exist to prevent — and per-pairing latency
  // is only meaningful when each call runs on its own.
  const results: KeyTestResult[] = [];
  for (const key of selectedKeys) {
    const row = key.row;
    if (!row) {
      results.push(
        ...refuseAll(
          key.requested,
          selectedModels,
          `unknown provider key ${key.requested}`
        )
      );
      continue;
    }
    if (row.transport === null) {
      results.push(
        ...refuseAll(
          key.requested,
          selectedModels,
          `provider '${row.providerId}' of key '${row.label}' has no transport row`
        )
      );
      continue;
    }
    if (row.envelope === null) {
      results.push(
        ...refuseAll(
          key.requested,
          selectedModels,
          `key '${row.label}' has no active credential version to test`
        )
      );
      continue;
    }
    let token: string;
    try {
      token = await openEnvelope(row.envelope, dataKey);
    } catch {
      // AES-GCM cannot say why it failed; report what it means, at the
      // label level only — never any byte of the credential.
      console.warn(`live test: envelope for key '${row.label}' will not open`);
      results.push(
        ...refuseAll(
          key.requested,
          selectedModels,
          `credential for key '${row.label}' will not open`
        )
      );
      continue;
    }
    for (const model of selectedModels) {
      const config = model.config;
      if (!config) {
        results.push(
          failedPairing(
            key.requested,
            model.requested,
            `unknown model: ${model.requested}`
          )
        );
        continue;
      }
      if (config.inferenceProvider !== row.transport) {
        results.push(
          failedPairing(
            key.requested,
            model.requested,
            `key '${row.label}' serves transport '${row.transport}', model '${config.id}' needs '${config.inferenceProvider}'`
          )
        );
        continue;
      }
      const probe = await runProbe(
        {
          label: row.label,
          accountId: row.accountId ?? "",
          apiToken: token,
          transport: row.transport,
        },
        config
      );
      results.push({
        keyId: key.requested,
        modelId: model.requested,
        ok: probe.error === undefined,
        ms: probe.ms,
        ...(probe.error === undefined ? {} : { error: probe.error }),
      });
    }
  }
  return json({ results });
}
/**
 * POST /api/admin/caller-keys — create a caller key (#126).
 *
 * Body: `{ name?, secret? }`. A blank name defaults to "Key N"; a blank
 * secret is generated server-side (`sk-mgmt-` + 24 hex). The plaintext is
 * returned exactly once, in this 201 — the row stores only the keyed
 * verifier, so no later request can reveal it, and a lost secret is
 * rotated. The 201 rides `Cache-Control: no-store` like every admin
 * response, which matters more here than anywhere else: it carries the
 * one-shot plaintext and must not linger in any cache.
 */
async function handleCreateCallerKey(
  request: Request,
  env: Env,
  store: AdminD1
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await requestJson(request);
  } catch (error) {
    return storeError(error);
  }
  const pepper = await callerPepper(env);
  if (pepper === null) {
    return internalError("no sealing key configured");
  }
  // The store receives the verifier as a callback, the same seam the
  // provider store's seal rides.
  for (const field of ["name", "secret"] as const) {
    if (body[field] !== undefined && typeof body[field] !== "string") {
      return badRequest(`${field} must be a string`);
    }
  }
  try {
    const created = await createCallerKey(
      store,
      (secret) => callerKeyVerifier(pepper, secret),
      {
        name: body["name"] as string | undefined,
        secret: body["secret"] as string | undefined,
      }
    );
    return json(created, 201);
  } catch (error) {
    return storeError(error);
  }
}

/**
 * POST /api/admin/caller-keys/:id/rotate — supersede the secret (#127).
 *
 * No body: rotation always generates. The new plaintext is returned once
 * in this 200, riding no-store; the old secret stopped authenticating the
 * moment the row's single verifier was replaced. 404 when the id is
 * unknown — and when the key vanished between the read and the write.
 */
async function handleRotateCallerKey(
  env: Env,
  store: AdminD1,
  keyId: number
): Promise<Response> {
  const pepper = await callerPepper(env);
  if (pepper === null) {
    return internalError("no sealing key configured");
  }
  try {
    const rotated = await rotateCallerKey(
      store,
      keyId,
      (secret) => callerKeyVerifier(pepper, secret),
      callerEnvMirror(env, pepper)
    );
    return json(rotated);
  } catch (error) {
    return storeError(error);
  }
}

/**
 * Whether the deploy carries at least one usable API_KEYS value.
 *
 * Parsed exactly the way `authenticateRequest` parses it — split, trim,
 * drop empties — so `API_KEYS=","` or whitespace counts as "not
 * configured". A raw truthiness check would claim env callers still work
 * when nothing can authenticate (review round 2).
 */
export function hasConfiguredEnvKeys(env: Env): boolean {
  return (env.API_KEYS ?? "").split(",").some((key) => key.trim().length > 0);
}

/**
 * The resurrection-check predicate (#128): does this row's verifier match
 * any API_KEYS env value? Each env value is HMAC'd with the same pepper
 * and compared to the stored hash — so the check is exact, never a guess
 * from the masked hint. During the #129 transition window a matching env
 * value keeps the credential alive no matter what this table says, which
 * is why disable/delete surface a warning instead of silent success.
 */
function callerEnvMirror(
  env: Env,
  pepper: Uint8Array
): (secretHash: string) => Promise<boolean> {
  const envKeys = (env.API_KEYS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return async (secretHash) => {
    for (const value of envKeys) {
      if ((await callerKeyVerifier(pepper, value)) === secretHash) {
        return true;
      }
    }
    return false;
  };
}

/**
 * POST /api/admin/caller-keys/:id/toggle — flip enabled (#128).
 *
 * A disabled key stops authenticating but stays listed. When the key is
 * being disabled and its verifier also lives in env.API_KEYS, the
 * response carries a warning: the credential survives through the legacy
 * mirror until the deploy itself drops it.
 */
async function handleToggleCallerKey(
  env: Env,
  store: AdminD1,
  keyId: number
): Promise<Response> {
  const pepper = await callerPepper(env);
  if (pepper === null) {
    return internalError("no sealing key configured");
  }
  try {
    const result = await toggleCallerKey(
      store,
      keyId,
      callerEnvMirror(env, pepper),
      hasConfiguredEnvKeys(env)
    );
    return json(result);
  } catch (error) {
    return storeError(error);
  }
}

/**
 * POST /api/admin/caller-keys/:id/rename — change the display name (#128).
 *
 * Body `{ name }`: 1–120 characters, unique across keys. Only the name
 * moves; the verifier and the enabled flag are untouched, so the
 * credential keeps working and no mirror warning applies.
 */
async function handleRenameCallerKey(
  request: Request,
  env: Env,
  store: AdminD1,
  keyId: number
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await requestJson(request);
  } catch (error) {
    return storeError(error);
  }
  if (body["name"] !== undefined && typeof body["name"] !== "string") {
    return badRequest("name must be a string");
  }
  try {
    const result = await renameCallerKey(
      store,
      keyId,
      body["name"] as string | undefined
    );
    return json(result);
  } catch (error) {
    return storeError(error);
  }
}

/**
 * DELETE /api/admin/caller-keys/:id — hard delete (#128).
 *
 * No undo: the row is gone, the audit trail stays. The response warns
 * when the credential survives through the env mirror, and when no
 * enabled key is left behind — an operator with zero keys has locked
 * every caller out until a key is added or the deploy carries API_KEYS.
 */
async function handleDeleteCallerKey(
  env: Env,
  store: AdminD1,
  keyId: number
): Promise<Response> {
  const pepper = await callerPepper(env);
  if (pepper === null) {
    return internalError("no sealing key configured");
  }
  try {
    const result = await deleteCallerKey(
      store,
      keyId,
      callerEnvMirror(env, pepper),
      hasConfiguredEnvKeys(env)
    );
    return json(result);
  } catch (error) {
    return storeError(error);
  }
}
