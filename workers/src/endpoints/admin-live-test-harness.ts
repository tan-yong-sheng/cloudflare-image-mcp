// ============================================================================
// Admin provider live test (#149) - shared harness
// ============================================================================
// The live-test route runs one minimal real inference per (key, model)
// pairing. These helpers drive the worker through its fetch interface with a
// stubbed D1 and env keys - the same seam the rest of the admin suite uses.
// The contract tests live in admin-live-test.test.ts, the per-pairing probe
// tests in admin-live-test-execution.test.ts.

import { expect, vi } from "vitest";
import worker from "../index.js";
import { sealToken } from "../services/provider-crypto.js";
import type { Env } from "../types.js";

export function env(): Env {
  return {
    IMAGE_BUCKET: {},
    CLOUDFLARE_ACCOUNT_ID: "account",
    CLOUDFLARE_API_TOKEN: "token",
    IMAGE_EXPIRY_HOURS: "24",
    API_KEYS: "user-key",
    ADMIN_API_KEY: "admin-key",
    PROVIDER_DATA_KEY: "r2-test-sealing-key",
  } as unknown as Env;
}

export function bearer(token: string, extra?: HeadersInit): HeadersInit {
  return { Authorization: `Bearer ${token}`, ...extra };
}

/** D1-shaped fake serving the probe's key rows from provider_keys. It
 * honors the enabled filter the production SQL carries, the way D1
 * applies a WHERE clause. */
export function dbWithProbeRows(rows: Record<string, unknown>[]): unknown {
  return {
    prepare: (sql: string) => {
      const stmt = {
        first: async () => null,
        all: async () =>
          sql.includes("FROM provider_keys")
            ? {
                results: sql.includes("enabled = 1")
                  ? rows.filter((r) => r.enabled === 1)
                  : rows,
              }
            : { results: [] },
        run: async () => ({ meta: { changes: 0 } }),
      };
      return { ...stmt, bind: () => ({ ...stmt }) };
    },
    batch: async () => [],
  };
}

export function envWithDb(db: unknown): Env {
  return { ...env(), PROVIDER_DB: db } as unknown as Env;
}

export function post(
  path: string,
  body: unknown,
  adminKey = "admin-key"
): Request {
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: {
      ...bearer("user-key", { "X-Admin-Key": adminKey }),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

export async function statusOf(
  request: Request,
  db?: unknown
): Promise<Response> {
  const response = await worker.fetch(
    request,
    db === undefined ? env() : envWithDb(db)
  );
  return response;
}

// --- execution (per-pairing probe) -------------------------------------

export const SCHNELL = "@cf/black-forest-labs/flux-1-schnell";
export const SDXL = "@cf/stabilityai/stable-diffusion-xl-base-1.0";
export const AGNES = "agnes-image-2.5-flash";
export const PROBE_TOKEN_1 = "sk-live-probe-token-1";

/**
 * One provider_keys-shaped row for the probe's store fake. The envelope is
 * really sealed with the env's data key, so the probe's openEnvelope call
 * is the production codec, not a mock.
 */
export async function probeRow(
  overrides: {
    id?: number;
    providerId?: string;
    transport?: string;
    label?: string;
    accountId?: string | null;
    enabled?: number;
    envelope?: string | null;
    token?: string;
  } = {}
): Promise<Record<string, unknown>> {
  const { token = PROBE_TOKEN_1, ...rest } = overrides;
  return {
    id: 1,
    providerId: "cloudflare",
    transport: "cloudflare-rest",
    label: "probe-key-1",
    accountId: "acct-1",
    enabled: 1,
    envelope: await sealToken(token, "r2-test-sealing-key"),
    ...rest,
  };
}

/** Recording fetch stub: captures the probe's outbound requests. */
export function stubProbeFetch(status = 200, body?: string) {
  const calls: { url: string; headers: Headers; body: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? {});
      calls.push({
        url: String(input),
        headers,
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(
        body ?? JSON.stringify({ result: { image: "ZmFrZQ==" } }),
        { status, headers: { "Content-Type": "application/json" } }
      );
    })
  );
  return calls;
}

export type LiveResult = {
  keyId: number;
  modelId: string;
  ok: boolean;
  ms: number;
  error?: string;
};

export async function resultsOf(
  body: unknown,
  rows: Record<string, unknown>[]
): Promise<LiveResult[]> {
  const response = await statusOf(
    post("/api/admin/keys/test", body),
    dbWithProbeRows(rows)
  );
  expect(response.status).toBe(200);
  const parsed = (await response.json()) as { results: LiveResult[] };
  return parsed.results;
}
