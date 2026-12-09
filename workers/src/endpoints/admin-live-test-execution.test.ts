// ============================================================================
// Admin provider live test (#149) - the per-pairing probe
// ============================================================================
// Seam: the worker fetch interface with a stubbed D1 + env keys, the same
// seam the rest of the admin suite uses. This file pins the probe's request
// body shape, the per-probe timeout, and the per-pairing failure reporting.
// Execution tests stub global fetch explicitly - no-network.ts throws on
// unstubbed calls, so a forgotten stub fails loudly instead of reading as a
// probe failure. The route contract lives in admin-live-test.test.ts.

import { afterEach, describe, expect, test, vi } from "vitest";
import { MODEL_CONFIGS, isModelExposed } from "../config/models.js";
import {
  AGNES,
  PROBE_TOKEN_1,
  SCHNELL,
  SDXL,
  dbWithProbeRows,
  post,
  probeRow,
  resultsOf,
  statusOf,
  stubProbeFetch,
  type LiveResult,
} from "../test-utils/admin-live-test-harness.js";

const INPAINT = "@cf/runwayml/stable-diffusion-v1-5-inpainting";
const AGNES_EXACT = "agnes-image-2.0-flash";

/** A provider that never answers, recording the abort signal each request
 * carried. `reached` resolves on the first request, so a test can await the
 * real event loop instead of counting fake-timer hops: the credential
 * decrypt needs a real turn, and a hop budget cut the wait short on slower
 * runners - the still-running probe then leaked into the next test. */
function stubHungFetch() {
  const signals: (AbortSignal | null | undefined)[] = [];
  let markReached: () => void = () => {};
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn((_input: unknown, init?: RequestInit) => {
      signals.push(init?.signal);
      markReached();
      return new Promise<Response>(() => {});
    })
  );
  return { signals, reached };
}

describe("admin keys live test (#149) probe", () => {
  // A test that fails before its probe settles leaves the request in flight.
  // Hand the next test a throwing fetch - the same guard no-network.ts
  // installs - so the stray request cannot write into its recorder and turn
  // one failure into two confusing ones.
  afterEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        throw new Error(`Unstubbed fetch in contract test: ${String(input)}`);
      })
    );
  });

  test("one pairing runs a minimal inference with the opened credential", async () => {
    const rows = [await probeRow()];
    const calls = stubProbeFetch();
    const results = await resultsOf({ keyIds: [1], modelIds: [SCHNELL] }, rows);
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      keyId: 1,
      modelId: SCHNELL,
      ok: true,
      ms: expect.any(Number),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(`/ai/run/${SCHNELL}`);
    expect(calls[0].url).toContain("acct-1");
    // The envelope was opened server-side and used as the bearer token.
    expect(calls[0].headers.get("Authorization")).toBe(
      `Bearer ${PROBE_TOKEN_1}`
    );
    const payload = JSON.parse(calls[0].body) as Record<string, unknown>;
    expect(payload["prompt"]).toBe("liveness test");
    // Minimal payload derives from the registry, not hardcoded values.
    expect(payload["steps"]).toBe(MODEL_CONFIGS[SCHNELL].limits.defaultSteps);
    // schnell declares no dimension parameters: none may reach the payload.
    expect(payload["width"]).toBeUndefined();
    expect(payload["height"]).toBeUndefined();
  });

  test("a provider answer with no image fails the pairing", async () => {
    // A 200 carrying no image data is not a pass: the transport returns the
    // raw provider payload, so the probe must validate it like a real
    // generation does.
    const rows = [await probeRow()];
    stubProbeFetch(200, JSON.stringify({ result: {} }));
    const results = await resultsOf({ keyIds: [1], modelIds: [SCHNELL] }, rows);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/no image/i);
  });

  test("a provider answer with an empty image string fails the pairing", async () => {
    // An empty string is not a valid image: the probe must reject it just
    // like a missing image field.
    const rows = [await probeRow()];
    stubProbeFetch(200, JSON.stringify({ result: { image: "" } }));
    const results = await resultsOf({ keyIds: [1], modelIds: [SCHNELL] }, rows);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/no image/i);
  });

  test("a provider answer with an empty binary body fails the pairing", async () => {
    // A 200 with an image content type but zero bytes is not a pass
    // either: the transport returns the raw ArrayBuffer, and the probe
    // must reject it the same way it rejects an empty base64 string.
    const rows = [await probeRow()];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new ArrayBuffer(0), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          })
      )
    );
    const results = await resultsOf({ keyIds: [1], modelIds: [SCHNELL] }, rows);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/no image/i);
  });

  test("a hung provider probe times out and the remaining pairings still run", async () => {
    // Every pairing is a real inference, but one stalled provider must not
    // hold the whole admin request open: the probe reports a timeout as a
    // failed pairing and the remaining pairings still run.
    vi.useFakeTimers();
    try {
      const rows = [await probeRow()];
      let calls = 0;
      let markReached: () => void = () => {};
      const reached = new Promise<void>((resolve) => {
        markReached = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((_input: unknown, _init?: RequestInit) => {
          calls += 1;
          if (calls === 1) {
            // The first pairing's provider never answers.
            markReached();
            return new Promise<Response>(() => {});
          }
          return Promise.resolve(
            new Response(JSON.stringify({ result: { image: "ZmFrZQ==" } }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        })
      );
      const pending = statusOf(
        post("/api/admin/keys/test", {
          keyIds: [1],
          modelIds: [SCHNELL, SDXL],
        }),
        dbWithProbeRows(rows)
      );
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      // Wait for the probe to reach the provider (which means its timeout
      // is armed), then advance fake time until the timeout fires and the
      // second pairing completes. If the probe settles first (a validation
      // or dispatch failure), the test fails on the reached/pending race
      // instead of hanging on an event that never comes.
      await Promise.race([reached, pending]);
      for (let i = 0; i < 400 && !settled; i += 1) {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(settled).toBe(true);
      const response = await pending;
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        results: LiveResult[];
      };
      expect(calls).toBe(2);
      expect(body.results).toHaveLength(2);
      expect(body.results[0].modelId).toBe(SCHNELL);
      expect(body.results[0].ok).toBe(false);
      expect(body.results[0].error).toMatch(/timed out/i);
      expect(body.results[1].modelId).toBe(SDXL);
      expect(body.results[1].ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a timed-out probe cancels its provider request", async () => {
    // A probe that only stops waiting leaves its provider request running
    // while the next pairing starts, so repeated timeouts would stack
    // concurrent provider calls and spend real quota. The timeout must
    // cancel the outbound request, not just stop awaiting it.
    vi.useFakeTimers();
    try {
      const rows = [await probeRow()];
      const { signals, reached } = stubHungFetch();
      const pending = statusOf(
        post("/api/admin/keys/test", { keyIds: [1], modelIds: [SCHNELL] }),
        dbWithProbeRows(rows)
      );
      let response: Response | undefined;
      void pending.then((resolved) => {
        response = resolved;
      });
      // Let the request reach the provider, then let the probe timeout fire.
      // If the probe settles first (a validation or dispatch failure), the
      // race rejects on pending instead of hanging on an event that never
      // comes.
      await Promise.race([reached, pending]);
      expect(signals).toHaveLength(1);
      for (let i = 0; i < 200 && response === undefined; i += 1) {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(response?.status).toBe(200);
      expect(signals).toHaveLength(1);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
      expect(signals[0]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("dimension-carrying models take their registry minimums", async () => {
    const rows = [await probeRow()];
    const calls = stubProbeFetch();
    await resultsOf({ keyIds: [1], modelIds: [SDXL] }, rows);
    const payload = JSON.parse(calls[0].body) as Record<string, unknown>;
    expect(payload["width"]).toBe(MODEL_CONFIGS[SDXL].limits.minWidth);
    expect(payload["height"]).toBe(MODEL_CONFIGS[SDXL].limits.minHeight);
  });

  test("pairings report in key-major order for N keys x M models", async () => {
    const rows = [
      await probeRow({ id: 1 }),
      await probeRow({
        id: 2,
        label: "probe-key-2",
        token: "sk-live-probe-token-2",
      }),
    ];
    stubProbeFetch();
    const results = await resultsOf(
      { keyIds: [1, 2], modelIds: [SCHNELL, SDXL] },
      rows
    );
    expect(results.map((r) => [r.keyId, r.modelId, r.ok])).toEqual([
      [1, SCHNELL, true],
      [1, SDXL, true],
      [2, SCHNELL, true],
      [2, SDXL, true],
    ]);
  });

  test("a repeated key id runs the pairing once", async () => {
    const rows = [await probeRow()];
    const calls = stubProbeFetch();
    const results = await resultsOf(
      { keyIds: [1, 1], modelIds: [SCHNELL] },
      rows
    );
    expect(results).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  test("mask-required edit models probe with a minimal image and mask", async () => {
    // stable-diffusion-v1-5-inpainting rejects a payload without both
    // fields, so the probe must carry tiny placeholders for each.
    const rows = [await probeRow()];
    const calls = stubProbeFetch();
    const results = await resultsOf({ keyIds: [1], modelIds: [INPAINT] }, rows);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(true);
    const payload = JSON.parse(calls[0].body) as Record<string, unknown>;
    expect(typeof payload["image_b64"]).toBe("string");
    expect((payload["image_b64"] as string).length).toBeGreaterThan(0);
    // The registry maps mask_b64 to the wire field `mask`.
    expect(typeof payload["mask"]).toBe("string");
    expect((payload["mask"] as string).length).toBeGreaterThan(0);
  });

  test("Agnes models probe at their first declared size, not the width floor", async () => {
    // agnes-image-2.0-flash uses the exact size strategy: the probe sends
    // supportedSizes[0], the first declared tier, which is also its
    // smallest. The width/height floor (512) is below every declared tier
    // and the provider rejects it.
    // The OpenAI-compat transport expects the images-API response shape,
    // not the Cloudflare REST envelope.
    const rows = [await probeRow({ transport: "openai-compat" })];
    const calls: { body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        calls.push({
          body: typeof init?.body === "string" ? init.body : "",
        });
        return new Response(
          JSON.stringify({ data: [{ b64_json: "ZmFrZQ==" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      })
    );
    const results = await resultsOf(
      { keyIds: [1], modelIds: [AGNES_EXACT] },
      rows
    );
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(true);
    const payload = JSON.parse(calls[0].body) as Record<string, unknown>;
    expect(payload["size"]).toBe(
      MODEL_CONFIGS[AGNES_EXACT].limits.supportedSizes[0]
    );
    expect(payload["size"]).not.toBe("512x512");
  });

  test("an unknown key id is a failed pairing, not a failed request", async () => {
    const rows = [await probeRow()];
    const calls = stubProbeFetch();
    const results = await resultsOf(
      { keyIds: [999], modelIds: [SCHNELL] },
      rows
    );
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].keyId).toBe(999);
    expect(results[0].modelId).toBe(SCHNELL);
    expect(results[0].error).toMatch(/unknown provider key 999/i);
    expect(calls).toHaveLength(0);
  });

  test("an unknown model id is a failed pairing, not a failed request", async () => {
    const rows = [await probeRow()];
    const calls = stubProbeFetch();
    const results = await resultsOf(
      { keyIds: [1], modelIds: ["@cf/does/not-exist"] },
      rows
    );
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/unknown model/i);
    expect(calls).toHaveLength(0);
  });

  test("a key whose provider cannot serve the model fails that pairing with an explanatory error", async () => {
    const rows = [await probeRow({ transport: "cloudflare-rest" })];
    const calls = stubProbeFetch();
    const results = await resultsOf({ keyIds: [1], modelIds: [AGNES] }, rows);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/transport/);
    expect(calls).toHaveLength(0);
  });

  test("a key with no active credential version fails its pairings without calling the provider", async () => {
    const rows = [await probeRow({ envelope: null })];
    const calls = stubProbeFetch();
    const results = await resultsOf({ keyIds: [1], modelIds: [SCHNELL] }, rows);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/credential version/i);
    expect(calls).toHaveLength(0);
  });

  test("an unopenable envelope fails its pairings and schedules no inference", async () => {
    const rows = [await probeRow({ envelope: "not-a-v1-envelope" })];
    const calls = stubProbeFetch();
    const results = await resultsOf({ keyIds: [1], modelIds: [SCHNELL] }, rows);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/will not open/i);
    expect(calls).toHaveLength(0);
  });

  test("model wildcard probes every exposed registry model for the one key", async () => {
    const rows = [await probeRow()];
    const calls = stubProbeFetch();
    const results = await resultsOf({ keyIds: [1], modelIds: ["*"] }, rows);
    const exposed = Object.values(MODEL_CONFIGS).filter(isModelExposed);
    expect(results.map((r) => r.modelId)).toEqual(exposed.map((m) => m.id));
    // Models the key's transport serves pass; the rest are per-pairing
    // transport-mismatch failures, never a failed request.
    const matching = exposed.filter(
      (m) => m.inferenceProvider === "cloudflare-rest"
    );
    expect(results.filter((r) => r.ok)).toHaveLength(matching.length);
    expect(calls).toHaveLength(matching.length);
    for (const mismatch of results.filter((r) => !r.ok)) {
      expect(mismatch.error).toMatch(/transport/);
    }
  });

  test("key wildcard probes every key row against the one model", async () => {
    const rows = [
      await probeRow({ id: 1 }),
      await probeRow({
        id: 2,
        label: "probe-key-2",
        token: "sk-live-probe-token-2",
      }),
    ];
    stubProbeFetch();
    const results = await resultsOf(
      { keyIds: ["*"], modelIds: [SCHNELL] },
      rows
    );
    expect(results.map((r) => [r.keyId, r.ok])).toEqual([
      [1, true],
      [2, true],
    ]);
  });

  test("the key wildcard probes only enabled keys", async () => {
    const rows = [
      await probeRow({ id: 1 }),
      await probeRow({
        id: 2,
        label: "probe-key-2",
        enabled: 0,
        accountId: "acct-2",
      }),
    ];
    const calls = stubProbeFetch();
    const results = await resultsOf(
      { keyIds: ["*"], modelIds: [SCHNELL] },
      rows
    );
    // Spec #146: the wildcard tests all ENABLED keys on one model. The
    // parked key produces no result row and schedules no inference;
    // re-enabling it makes it testable again.
    expect(results.map((r) => r.keyId)).toEqual([1]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).not.toContain("acct-2");
  });

  test("a wildcard pairing count over the cap is refused before any inference runs", async () => {
    const rows = await Promise.all(
      Array.from({ length: 51 }, (_, i) =>
        probeRow({ id: i + 1, label: `probe-key-${i + 1}` })
      )
    );
    const calls = stubProbeFetch();
    const response = await statusOf(
      post("/api/admin/keys/test", { keyIds: ["*"], modelIds: [SCHNELL] }),
      dbWithProbeRows(rows)
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/50/);
    expect(calls).toHaveLength(0);
  });

  test("error text from the provider is scrubbed of credential material", async () => {
    const leaked = "sk-live-probe-secret-zz9";
    const rows = [await probeRow({ token: leaked })];
    stubProbeFetch(
      500,
      JSON.stringify({ error: { message: `bad token ${leaked}` } })
    );
    const response = await statusOf(
      post("/api/admin/keys/test", { keyIds: [1], modelIds: [SCHNELL] }),
      dbWithProbeRows(rows)
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    // The upstream body echoed the token; the response must carry the
    // transport's redaction, never the credential itself.
    expect(text).not.toContain(leaked);
    expect(text).toContain("[redacted]");
    const parsed = JSON.parse(text) as { results: LiveResult[] };
    expect(parsed.results[0].ok).toBe(false);
  });
});
