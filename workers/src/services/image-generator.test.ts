// ============================================================================
// Image generator seam tests - runOnce / runMany interface coverage
// ============================================================================
// Seam: ImageGeneratorService.runOnce + runMany with in-memory adapters.
// The transport returns canned Cloudflare result shapes and the store
// records uploads; assertions cover observable image output and error
// envelopes for text-to-image, image-to-image, and masked edits.

import { describe, expect, test, vi } from "vitest";
import {
  ImageGeneratorService,
  type GenerationRequest,
} from "./image-generator.js";
import { ProviderPool, type PoolKey } from "./provider-pool.js";
import { ProviderPools, type ProviderPoolEntry } from "./provider-pools.js";
import { isModelServable, listServableModels } from "./provider-pools.js";
import { StorageError } from "./r2-storage.js";
import type { ExposureOverlay } from "../config/exposure-overlay.js";
import {
  RestAITransport,
  type AITransport,
  type ImageStore,
} from "./generation-adapters.js";
import type { Env, ModelConfig } from "../types.js";
import { listModels as listRegistryModels } from "../config/models.js";
import { fakePools } from "../test-utils/fixtures.js";

const TEXT_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const IMG2IMG_MODEL = "@cf/lykon/dreamshaper-8-lcm";
const MASK_MODEL = "@cf/stabilityai/stable-diffusion-xl-base-1.0";
const MASK_REQUIRED_MODEL = "@cf/runwayml/stable-diffusion-v1-5-inpainting";
const MULTI_MODEL = "@cf/black-forest-labs/flux-2-klein-4b";

/** "hello" as base64 — known-good literal, independent of the code. */
const HELLO_B64 = "aGVsbG8=";

type CannedResult =
  { kind: "result"; value: unknown } | { kind: "error"; message: string };

class MemoryTransport implements AITransport {
  calls: Array<{
    modelId: string;
    payload: Record<string, unknown>;
    images?: string[];
  }> = [];
  private queue: CannedResult[] = [];

  /** Queue one canned outcome per expected call, in order. */
  enqueue(result: unknown): void {
    this.queue.push({ kind: "result", value: result });
  }

  enqueueError(message: string): void {
    this.queue.push({ kind: "error", message });
  }

  async run(
    modelId: string,
    payload: Record<string, any>,
    _model: ModelConfig,
    images?: string[]
  ): Promise<unknown> {
    this.calls.push({ modelId, payload, images });
    const next = this.queue.shift();
    if (!next) {
      return { image: HELLO_B64 };
    }
    if (next.kind === "error") {
      throw new Error(next.message);
    }
    return next.value;
  }
}

class MemoryStore implements ImageStore {
  uploads: Array<{
    data: string | ArrayBuffer;
    metadata: { model: string; prompt: string };
  }> = [];

  async uploadImage(
    imageData: string | ArrayBuffer,
    metadata: { model: string; prompt: string; parameters?: object }
  ): Promise<{ id: string; url: string; expiresAt: number }> {
    const record = {
      data: imageData,
      metadata: { model: metadata.model, prompt: metadata.prompt },
    };
    this.uploads.push(record);
    const id = `test-${this.uploads.length}`;
    return { id, url: `/images/test/${id}.png`, expiresAt: 0 };
  }

  async cleanupExpired(): Promise<number> {
    return 0;
  }
}

function setup() {
  const transport = new MemoryTransport();
  const store = new MemoryStore();
  const env = {
    CLOUDFLARE_ACCOUNT_ID: "account",
    CLOUDFLARE_API_TOKEN: "token",
    IMAGE_EXPIRY_HOURS: "24",
    IMAGE_BUCKET: {},
  } as unknown as Env;
  const generator = new ImageGeneratorService(env, { transport, store });
  return { generator, transport, store };
}

function setupWithPools(pools: ProviderPools) {
  const transport = new MemoryTransport();
  const store = new MemoryStore();
  const env = {
    CLOUDFLARE_ACCOUNT_ID: "account",
    CLOUDFLARE_API_TOKEN: "token",
    IMAGE_EXPIRY_HOURS: "24",
    IMAGE_BUCKET: {},
  } as unknown as Env;
  const generator = new ImageGeneratorService(env, { transport, store, pools });
  return { generator, transport, store };
}

function textRequest(
  overrides: Partial<GenerationRequest> = {}
): GenerationRequest {
  return { modelId: TEXT_MODEL, prompt: "a cat", ...overrides };
}

describe("listModels delegation (C3)", () => {
  // Q3 freeze: the service list is a projection of the config registry.
  // Every service entry must match its registry entry field-for-field;
  // the config list is the single source of truth.
  test("service list projects the config registry exactly", async () => {
    const { generator } = setup();
    const { MODEL_CONFIGS } = await import("../config/models.js");
    const listed = generator.listModels();
    expect(listed.map((m) => m.id).sort()).toEqual(
      Object.keys(MODEL_CONFIGS).sort()
    );
    for (const entry of listed) {
      const cfg = MODEL_CONFIGS[entry.id];
      expect(entry.name).toBe(cfg.name);
      expect(entry.description).toBe(cfg.description);
      expect(entry.provider).toBe(cfg.provider);
      expect(entry.supportedSizes).toEqual(cfg.limits.supportedSizes);
      expect(entry.taskTypes).toEqual(cfg.supportedTasks);
      expect(entry.editCapabilities ?? null).toEqual(
        cfg.editCapabilities ?? null
      );
    }
  });

  test("servableOnly filters to models with servable credentials", () => {
    const { generator } = setupWithPools(fakePools());
    // fakePools() only provides cloudflare-rest credentials
    // Cloudflare models (10) are servable; Agnes models (3) are not
    const allModels = generator.listModels();
    const servableModels = generator.listModels({ servableOnly: true });
    expect(servableModels.length).toBe(10); // Cloudflare models only
    expect(allModels.length).toBe(13); // Cloudflare + Agnes models

    // Empty pool: no servable models
    const emptyPools = new ProviderPools([]);
    const { transport, store } = setup();
    const generatorWithEmptyPool = new ImageGeneratorService(
      {
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_API_TOKEN: "token",
        IMAGE_EXPIRY_HOURS: "24",
        IMAGE_BUCKET: {},
      } as unknown as Env,
      { transport, store, pools: emptyPools }
    );
    expect(
      generatorWithEmptyPool.listModels({ servableOnly: true })
    ).toHaveLength(0);
  });
});

describe("runOnce text-to-image", () => {
  test("returns the stored image URL and records upload metadata", async () => {
    const { generator, transport, store } = setup();

    const result = await generator.runOnce(textRequest());

    expect(result).toEqual({
      success: true,
      imageUrl: "/images/test/test-1.png",
      imageId: "test-1",
    });
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0].modelId).toBe(TEXT_MODEL);
    expect(transport.calls[0].payload.prompt).toBe("a cat");
    expect(store.uploads).toHaveLength(1);
    expect(store.uploads[0].metadata).toEqual({
      model: TEXT_MODEL,
      prompt: "a cat",
    });
  });

  test("prompt-embedded params reach the transport payload", async () => {
    const { generator, transport } = setup();

    await generator.runOnce(textRequest({ prompt: "a cat --steps=6" }));

    expect(transport.calls[0].payload.steps).toBe(6);
    expect(transport.calls[0].payload.prompt).toBe("a cat");
  });

  test("returnBase64 returns cleaned base64 without uploading", async () => {
    const { generator, store } = setup();

    const result = await generator.runOnce(
      textRequest({
        returnBase64: true,
      })
    );

    expect(result.success).toBe(true);
    expect(result.base64Data).toBe(HELLO_B64);
    expect(result.imageUrl).toBeUndefined();
    expect(store.uploads).toHaveLength(0);
  });

  test("data-URI prefixes are stripped from base64 results", async () => {
    const { generator, transport } = setup();
    transport.enqueue({ image: `data:image/png;base64,${HELLO_B64}` });

    const result = await generator.runOnce(textRequest({ returnBase64: true }));

    expect(result.base64Data).toBe(HELLO_B64);
  });

  test("binary transport results convert to base64", async () => {
    const { generator, transport } = setup();
    transport.enqueue(new Uint8Array([104, 101, 108, 108, 111]).buffer);

    const result = await generator.runOnce(textRequest({ returnBase64: true }));

    expect(result.base64Data).toBe(HELLO_B64);
  });

  test("unknown model returns an error envelope (ADR-004 / #159: 404 model_not_found)", async () => {
    const { generator, transport, store } = setup();

    const result = await generator.runOnce(
      textRequest({ modelId: "@cf/nope/missing" })
    );

    expect(result).toEqual({
      success: false,
      error: "Unknown model: @cf/nope/missing",
      validationError: true,
      errorCode: "model_not_found",
    });
    expect(transport.calls).toHaveLength(0);
    expect(store.uploads).toHaveLength(0);
  });

  test("model with no servable credential returns 503 provider_unavailable (ADR-004 / #159)", async () => {
    // Build a pools object where TEXT_MODEL's transport (cloudflare-rest) has no entries
    const emptyPool = new ProviderPool([], { source: "d1" });
    const pools = new ProviderPools([
      {
        providerId: "test-provider",
        transport: "cloudflare-rest", // TEXT_MODEL uses this transport
        pool: emptyPool,
      },
    ]);
    const { generator, transport, store } = setupWithPools(pools);

    const result = await generator.runOnce(textRequest());

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("provider_unavailable");
    expect(result.error).toContain("no servable credential");
    expect(result.servableModels).toBeDefined();
    expect(transport.calls).toHaveLength(0);
    expect(store.uploads).toHaveLength(0);
  });

  test("upstream transport failure returns no errorCode (maps to 502) (ADR-004 / #159)", async () => {
    const { generator, transport } = setup();
    transport.enqueueError("Cloudflare AI API error (500): boom");

    const result = await generator.runOnce(textRequest());

    expect(result.success).toBe(false);
    expect(result.error).toBe("Cloudflare AI API error (500): boom");
    expect(result.errorCode).toBeUndefined(); // No errorCode = operational 502
  });

  test("provider_unavailable includes servable models list (ADR-004 / #159)", async () => {
    // Build a pools object where cloudflare-rest has no entries
    const emptyPool = new ProviderPool([], { source: "d1" });
    const pools = new ProviderPools([
      {
        providerId: "test-provider",
        transport: "cloudflare-rest",
        pool: emptyPool,
      },
    ]);
    const { generator } = setupWithPools(pools);

    const result = await generator.runOnce(textRequest());

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("provider_unavailable");
    expect(result.servableModels).toBeDefined();
    // Since no pools are servable, listServableModels should return empty
    expect(result.servableModels).toEqual([]);
  });

  test("provider_unavailable servableModels respects the exposure overlay", async () => {
    // cloudflare-rest is servable (fakePools), the Agnes transport is not,
    // so an Agnes request 503s with the servable list. The overlay disables
    // one servable model: it must not be advertised (Kody #163).
    const overlay: ExposureOverlay = new Map([
      [
        IMG2IMG_MODEL,
        { enabled: false, alias: null, isDefault: false, excludedScopes: [] },
      ],
    ]);
    const env = {
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_API_TOKEN: "token",
      IMAGE_EXPIRY_HOURS: "24",
      IMAGE_BUCKET: {},
    } as unknown as Env;
    const generator = new ImageGeneratorService(env, {
      transport: new MemoryTransport(),
      store: new MemoryStore(),
      pools: fakePools(),
      exposureOverlay: overlay,
    });

    const result = await generator.runOnce({
      modelId: "agnes-image-2.5-flash",
      prompt: "a cat",
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("provider_unavailable");
    expect(result.servableModels).toContain(TEXT_MODEL);
    expect(result.servableModels).not.toContain(IMG2IMG_MODEL);
  });

  test("a model whose only credential is cooling down reports a retry hint", async () => {
    // fakePools wires TEXT_MODEL's transport (cloudflare-rest) to one key;
    // park it so the runOnce gate, not the transport, rejects the request.
    const pools = fakePools();
    const pool = pools.forTransport("cloudflare-rest");
    expect(pool).toBeDefined();
    pool!.reportFailure("test-key-1", Date.now(), 60_000);

    const { generator, transport, store } = setupWithPools(pools);
    const result = await generator.runOnce(textRequest());

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("provider_unavailable");
    expect(result.error).toContain("cooling down");
    expect(result.error).toMatch(/retry in \d+ms/);
    // The gate rejects before any transport call or upload.
    expect(transport.calls).toHaveLength(0);
    expect(store.uploads).toHaveLength(0);
  });

  test("storage failure is internal_error, not an upstream failure", async () => {
    const { generator, store } = setup();
    store.uploadImage = async () => {
      throw new StorageError("image upload failed");
    };

    const result = await generator.runOnce(textRequest());

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("internal_error");
    // The message is generic: no storage detail reaches the API.
    expect(result.error).toBe("Image storage failed");
    expect(result.error).not.toContain("R2");
  });

  test("a malformed provider payload is not a storage error", async () => {
    const { generator, store } = setup();
    // A base64 decode failure inside the store is the provider's fault and
    // must not be reported as our internal_error (which would be a 500).
    store.uploadImage = async () => {
      throw new Error("InvalidCharacterError: malformed base64");
    };

    const result = await generator.runOnce(textRequest());

    expect(result.success).toBe(false);
    expect(result.errorCode).toBeUndefined();
    expect(result.error).toMatch(/malformed base64/);
  });

  test("empty transport result returns a no-image error", async () => {
    const { generator, transport } = setup();
    transport.enqueue({ unexpected: "shape" });

    const result = await generator.runOnce(textRequest({ returnBase64: true }));

    expect(result).toEqual({
      success: false,
      error: "No image in model response",
    });
  });

  test("invalid params flag validation (maps to 400, not 500)", async () => {
    const { generator } = setup();

    const result = await generator.runOnce(
      textRequest({ explicitParams: { size: "bogus" } })
    );

    expect(result.success).toBe(false);
    expect(result.validationError).toBe(true);
    expect(result.error).toMatch("Invalid size format");
  });
});

describe("runOnce image-to-image", () => {
  test("edits run through the seam and return stored URLs", async () => {
    const { generator, transport } = setup();

    const result = await generator.runOnce({
      modelId: IMG2IMG_MODEL,
      prompt: "add a hat",
      images: "QUJD",
    });

    expect(result.success).toBe(true);
    expect(result.imageUrl).toBe("/images/test/test-1.png");
    expect(transport.calls[0].images).toEqual(["QUJD"]);
  });

  test("multiple reference images reach a multi-image model", async () => {
    const { generator, transport } = setup();

    const result = await generator.runOnce({
      modelId: MULTI_MODEL,
      prompt: "combine styles",
      images: ["QUJD", "REVG"],
    });

    expect(result.success).toBe(true);
    expect(transport.calls[0].images).toEqual(["QUJD", "REVG"]);
  });

  test("text-only models reject image inputs", async () => {
    const { generator, transport } = setup();

    const result = await generator.runOnce({
      modelId: TEXT_MODEL,
      prompt: "add a hat",
      images: "QUJD",
    });

    expect(result).toEqual({
      success: false,
      error: `Model ${TEXT_MODEL} does not support image-to-image`,
      validationError: true,
    });
    expect(transport.calls).toHaveLength(0);
  });

  test("mask-required models redirect to the masked-edit route", async () => {
    const { generator, transport } = setup();

    const result = await generator.runOnce({
      modelId: MASK_REQUIRED_MODEL,
      prompt: "fill the hole",
      images: "QUJD",
    });

    expect(result).toEqual({
      success: false,
      error:
        `Model ${MASK_REQUIRED_MODEL} requires a mask; ` +
        "use /v1/images/edits with mask (masked edit).",
      validationError: true,
    });
    expect(transport.calls).toHaveLength(0);
  });

  test("input counts above the model limit are rejected", async () => {
    const { generator, transport } = setup();

    const result = await generator.runOnce({
      modelId: MULTI_MODEL,
      prompt: "too many",
      images: ["a", "b", "c", "d", "e"],
    });

    expect(result).toEqual({
      success: false,
      error: `Model ${MULTI_MODEL} supports up to 4 input image(s), got 5`,
      validationError: true,
    });
    expect(transport.calls).toHaveLength(0);
  });
});

describe("runOnce masked edits", () => {
  test("masked edits run through the seam and return stored URLs", async () => {
    const { generator, transport } = setup();

    const result = await generator.runOnce({
      modelId: MASK_MODEL,
      prompt: "remove the fence",
      images: "QUJD",
      mask: "TUFT",
    });

    expect(result.success).toBe(true);
    expect(result.imageUrl).toBe("/images/test/test-1.png");
    expect(transport.calls).toHaveLength(1);
  });

  test("models without mask support reject masked edits", async () => {
    const { generator, transport } = setup();

    const result = await generator.runOnce({
      modelId: IMG2IMG_MODEL,
      prompt: "remove the fence",
      images: "QUJD",
      mask: "TUFT",
    });

    expect(result).toEqual({
      success: false,
      error: `Model ${IMG2IMG_MODEL} does not support mask-based edits`,
      validationError: true,
    });
    expect(transport.calls).toHaveLength(0);
  });

  test("explicitly empty image array is invalid input", async () => {
    const { generator, transport } = setup();

    const result = await generator.runOnce({
      modelId: IMG2IMG_MODEL,
      prompt: "add a hat",
      images: [],
    });

    expect(result.success).toBe(false);
    expect(result.validationError).toBe(true);
    expect(result.error).toMatch("At least one input image");
    expect(transport.calls).toHaveLength(0);
  });

  test("masked-edit input-shape guards flag validation", async () => {
    const { generator, transport } = setup();

    for (const images of [["QUJD", "REVG"], undefined]) {
      const result = await generator.runOnce({
        modelId: MASK_MODEL,
        prompt: "remove the fence",
        ...(images === undefined ? {} : { images }),
        mask: "TUFT",
      });

      expect(result.success).toBe(false);
      expect(result.validationError).toBe(true);
    }
    expect(transport.calls).toHaveLength(0);
  });

  test("masked edits accept exactly one image", async () => {
    const { generator, transport } = setup();

    const result = await generator.runOnce({
      modelId: MASK_MODEL,
      prompt: "remove the fence",
      images: ["QUJD", "REVG"],
      mask: "TUFT",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("mask can only be used with a single image");
    expect(transport.calls).toHaveLength(0);
  });
});

describe("runMany", () => {
  test("batch runs return one stored image per request", async () => {
    const { generator } = setup();

    const result = await generator.runMany(textRequest(), 3);

    expect(result.success).toBe(true);
    expect(result.images).toHaveLength(3);
    expect(result.images[0]).toEqual({
      url: "/images/test/test-1.png",
      id: "test-1",
    });
  });

  test("explicit seeds increment across batch runs", async () => {
    const { generator, transport } = setup();

    await generator.runMany(textRequest({ explicitParams: { seed: 41 } }), 3);

    expect(
      transport.calls.map((call) => (call.payload as { seed?: number }).seed)
    ).toEqual([41, 42, 43]);
  });

  test("seed 0 increments across batch runs (not dropped as falsy)", async () => {
    const { generator, transport } = setup();

    await generator.runMany(textRequest({ explicitParams: { seed: 0 } }), 3);

    expect(
      transport.calls.map((call) => (call.payload as { seed?: number }).seed)
    ).toEqual([0, 1, 2]);
  });

  test("numeric-string seed increments as numbers, not concatenation", async () => {
    const { generator, transport } = setup();

    await generator.runMany(textRequest({ explicitParams: { seed: "5" } }), 2);

    expect(
      transport.calls.map((call) => (call.payload as { seed?: number }).seed)
    ).toEqual([5, 6]);
  });

  test("null seed behaves as absent (no validation error)", async () => {
    const { generator, transport } = setup();

    const result = await generator.runMany(
      textRequest({ explicitParams: { seed: null as unknown as number } }),
      2
    );

    expect(result.success).toBe(true);
    expect(result.images).toHaveLength(2);
    expect(
      transport.calls.map((call) => (call.payload as { seed?: number }).seed)
    ).toEqual([undefined, undefined]);
  });

  test("null seed preserves prompt-embedded seed", async () => {
    const { generator, transport } = setup();

    await generator.runMany(
      textRequest({
        prompt: "a cat --seed=42",
        explicitParams: { seed: null as unknown as number },
      }),
      2
    );

    expect(
      transport.calls.map((call) => (call.payload as { seed?: number }).seed)
    ).toEqual([42, 42]);
  });

  test("prompt-embedded seed survives when no base seed is given", async () => {
    const { generator, transport } = setup();

    await generator.runMany(textRequest({ prompt: "a cat --seed=7" }), 2);

    expect(
      transport.calls.map((call) => (call.payload as { seed?: number }).seed)
    ).toEqual([7, 7]);
  });

  test("batch base64 runs return inline payloads without uploading", async () => {
    const { generator, store } = setup();

    const result = await generator.runMany(
      textRequest({ returnBase64: true }),
      2
    );

    expect(result).toEqual({
      success: true,
      images: [{ b64_json: HELLO_B64 }, { b64_json: HELLO_B64 }],
    });
    expect(store.uploads).toHaveLength(0);
  });

  test("a mid-batch failure keeps completed images and reports the error", async () => {
    const { generator, transport } = setup();
    transport.enqueue({ image: HELLO_B64 });
    transport.enqueueError("Cloudflare AI API error (429): rate limited");

    const result = await generator.runMany(textRequest(), 3);

    expect(result.success).toBe(false);
    expect(result.images).toHaveLength(1);
    expect(result.error).toBe("Cloudflare AI API error (429): rate limited");
  });

  test("batch masked edits route through the seam", async () => {
    const { generator } = setup();

    const result = await generator.runMany(
      {
        modelId: MASK_MODEL,
        prompt: "remove the fence",
        images: "QUJD",
        mask: "TUFT",
      },
      2
    );

    expect(result.success).toBe(true);
    expect(result.images).toHaveLength(2);
  });
});

describe("database-only credential wiring (ADR-001)", () => {
  /** One provider's pool, as the isolate cache would present it (C4). */
  function poolsOf(pool: ProviderPool): ProviderPools {
    return new ProviderPools([
      {
        providerId: "cloudflare",
        transport: "cloudflare-rest",
        pool,
      } satisfies ProviderPoolEntry,
    ]);
  }

  const minimalEnv = {
    IMAGE_EXPIRY_HOURS: "24",
    IMAGE_BUCKET: {},
  } as unknown as Env;

  function constructWith(pool: ProviderPool | undefined): string {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      new ImageGeneratorService(minimalEnv, {
        transport: new MemoryTransport(),
        store: new MemoryStore(),
        pools: pool ? poolsOf(pool) : undefined,
      });
      const allLogs = [
        ...warn.mock.calls.map((c) => String(c[0])),
        ...error.mock.calls.map((c) => String(c[0])),
      ].join("\n");
      return allLogs;
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  }

  const d1Keys: PoolKey[] = [
    {
      label: "k1",
      accountId: "d1-a1",
      apiToken: "d1-t1",
      weight: 1,
      enabled: true,
    },
    {
      label: "k2",
      accountId: "d1-a2",
      apiToken: "d1-t2",
      weight: 1,
      enabled: true,
    },
  ];

  test("a servable D1 pool reaches the transport, and logs nothing per request", async () => {
    // Replaces an "AI inference path: d1 with N account(s)" pin: that warn
    // ran in the constructor, which is built per request (and hourly on the
    // cron, which never generates), so the line was request noise. The
    // wiring it sat next to is what matters, so assert that instead: no
    // injected transport here, so the service must build the dispatcher,
    // resolve the cloudflare-rest factory, and reach the pooled account.
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ result: { image: HELLO_B64 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const svc = new ImageGeneratorService(minimalEnv, {
        store: new MemoryStore(),
        pools: poolsOf(new ProviderPool(d1Keys, { source: "d1" })),
      });

      const result = await svc.runOnce({
        modelId: TEXT_MODEL,
        prompt: "a cat",
      });

      expect(result.success).toBe(true);
      const url = String(fetchMock.mock.calls[0]?.[0]);
      expect(url).toMatch(/\/accounts\/d1-a[12]\/ai\/run\//);
      const logs = [
        ...warn.mock.calls.map((c) => String(c[0])),
        ...error.mock.calls.map((c) => String(c[0])),
      ].join("\n");
      expect(logs).not.toContain("d1-t1");
      expect(logs).not.toContain("d1-t2");
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test("no servable keys do not log on construction (log-spam fix)", () => {
    // Replaces the old "logs error" pin: the loader reports this once per
    // snapshot load and the dispatcher reports it per request, so logging
    // it here fired on every request — and hourly on the cron path, which
    // never generates — which made the false alarm outnumber the signal.
    const disabled = d1Keys.map((k) => ({ ...k, enabled: false }));
    expect(
      constructWith(new ProviderPool(disabled, { source: "d1" }))
    ).not.toContain("No AI provider credentials configured");
  });

  test("no pools do not log on construction (log-spam fix)", () => {
    expect(constructWith(undefined)).not.toContain(
      "No AI provider credentials configured"
    );
  });

  test("an empty pool surfaces a readable error, never the string null", async () => {
    // Production-shaped fix: with no servable credentials the service used
    // to build a real transport with zero accounts, and its bare
    // `throw lastError` produced { error: "null" } in the API envelope.
    // ADR-004 / #159: now surfaces "has no servable credential" with errorCode.
    const svc = new ImageGeneratorService(minimalEnv, {
      store: new MemoryStore(),
      pools: poolsOf(new ProviderPool([], { source: "d1" })),
    });

    const result = await svc.runOnce({ modelId: TEXT_MODEL, prompt: "a cat" });

    expect(result.success).toBe(false);
    expect(String(result.error)).not.toBe("null");
    expect(String(result.error)).toContain("no servable credential");
    expect(result.errorCode).toBe("provider_unavailable");
  });

  // AC5-response fix (#72): "zero-secret-character assertions on logs AND
  // responses" — the log half was pinned, but no test scanned what the
  // service returns to callers. This drives runOnce + runMany through the
  // D1-pool path with credential-shaped secrets in every slot and scans
  // every returned envelope: base64 payloads, image URLs/ids, and error
  // strings.
  test("D1-pool responses carry zero secret characters", async () => {
    const transport = new MemoryTransport();
    transport.enqueue({ image: HELLO_B64 });
    const store = new MemoryStore();
    const svc = new ImageGeneratorService(minimalEnv, {
      transport,
      store,
      pools: poolsOf(
        new ProviderPool(
          [
            {
              label: "k1",
              accountId: "a1",
              apiToken: "SECRET-TOKEN-K1",
              weight: 1,
              enabled: true,
            },
          ],
          { source: "d1" }
        )
      ),
    });

    const one = await svc.runOnce({
      modelId: TEXT_MODEL,
      prompt: "a cat",
      returnBase64: true,
    });
    expect(one.success).toBe(true);
    expect(JSON.stringify(one)).not.toContain("SECRET-TOKEN-K1");
    expect(JSON.stringify(one)).not.toContain("env-token");
    expect(JSON.stringify(one)).not.toContain("deploy-token");

    transport.enqueue({ image: HELLO_B64 });
    const many = await svc.runMany({ modelId: TEXT_MODEL, prompt: "a cat" }, 1);
    expect(many.success).toBe(true);
    expect(JSON.stringify(many)).not.toContain("SECRET-TOKEN-K1");

    // Error path, production-shaped: a real pooled transport whose
    // upstream echoes the token must still yield a clean envelope —
    // scrubbing lives in the transport, the only module holding secrets.
    const realTransport = new RestAITransport(
      [{ account_id: "a1", api_token: "SECRET-TOKEN-K1" }],
      new ProviderPool(
        [
          {
            label: "k1",
            accountId: "a1",
            apiToken: "SECRET-TOKEN-K1",
            weight: 1,
            enabled: true,
          },
        ],
        { source: "d1" }
      )
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("boom SECRET-TOKEN-K1", {
          status: 500,
          headers: { "Content-Type": "text/plain" },
        })
      )
    );
    const failing = new ImageGeneratorService(minimalEnv, {
      transport: realTransport,
      store: new MemoryStore(),
    });
    const err = await failing.runOnce({
      modelId: TEXT_MODEL,
      prompt: "a cat",
    });
    expect(err.success).toBe(false);
    expect(String(err.error)).not.toContain("SECRET-TOKEN-K1");
    expect(String(err.error)).toContain("Cloudflare AI API error (500)");
  });
});

describe("exposure overlay wiring (S6)", () => {
  const env = {
    CLOUDFLARE_ACCOUNT_ID: "deploy-account",
    CLOUDFLARE_API_TOKEN: "deploy-token",
    IMAGE_EXPIRY_HOURS: "24",
    IMAGE_BUCKET: {},
  } as unknown as Env;

  function generatorWith(
    exposureOverlay: ExposureOverlay | undefined
  ): ImageGeneratorService {
    return new ImageGeneratorService(env, {
      transport: new MemoryTransport(),
      store: new MemoryStore(),
      exposureOverlay,
    });
  }

  test("a D1-enabled=false row hides the model from the service", () => {
    const generator = generatorWith(
      new Map([
        [
          IMG2IMG_MODEL,
          { enabled: false, alias: null, isDefault: false, excludedScopes: [] },
        ],
      ])
    );
    expect(generator.getModelConfig(IMG2IMG_MODEL)).toBeNull();
    expect(generator.listModels().map((m) => m.id)).not.toContain(
      IMG2IMG_MODEL
    );
    expect(generator.getModelConfig(TEXT_MODEL)?.id).toBe(TEXT_MODEL);
  });

  test("a D1 alias resolves through the service", () => {
    const generator = generatorWith(
      new Map([
        [
          TEXT_MODEL,
          {
            enabled: true,
            alias: "d1-alias",
            isDefault: false,
            excludedScopes: [],
          },
        ],
      ])
    );
    expect(generator.getModelConfig("d1-alias")?.id).toBe(TEXT_MODEL);
  });
});
