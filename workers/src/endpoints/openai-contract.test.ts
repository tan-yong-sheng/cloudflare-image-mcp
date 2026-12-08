// ============================================================================
// OpenAI endpoint contract tests - full Worker path, stubbed inference
// ============================================================================
// Seam: global fetch at the outbound `api.cloudflare.com/.../ai/run/...`
// call (runAI in services/image-generator.ts), answered with a committed
// fixture image. Everything around the seam is real: ParamParser,
// ImageGeneratorService, fake R2 upload, endpoint response shaping.
// Expected shapes below come from the OpenAI spec + the live E2E matrix
// (e2e/tests/api/openai/*.spec.ts), not from the implementation.

import { afterEach, describe, expect, test, vi } from "vitest";
import { OpenAIEndpoint } from "./openai-endpoint.js";
import {
  FIXTURE_PNG_B64,
  fakeEnv,
  fakePools,
  firstProviderBody,
  stubInference,
  fakeBucket,
} from "../test-utils/fixtures.js";
import { ProviderPools } from "../services/provider-pools.js";

const SCHNELL = "@cf/black-forest-labs/flux-1-schnell";
const SDXL = "@cf/stabilityai/stable-diffusion-xl-base-1.0";
const KLEIN = "@cf/black-forest-labs/flux-2-klein-4b";
const INPAINT = "@cf/runwayml/stable-diffusion-v1-5-inpainting";
const ORIGIN = "https://worker.test";

afterEach(() => {
  vi.unstubAllGlobals();
});

function post(path: string, body: unknown): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /v1/images/generations contract", () => {
  test("minimal params returns created + data with /images/ url", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", { prompt: "a beach", model: SCHNELL })
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as any;
    expect(typeof body.created).toBe("number");
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeGreaterThan(0);
    const url: string = body.data[0].url;
    expect(new URL(url).pathname).toMatch(/^\/images\//);
  });

  test("url format returns only url field, never b64_json", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a beach",
        model: SCHNELL,
        n: 2,
        size: "1024x1024",
        steps: 4,
        seed: 42,
        response_format: "url",
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data).toHaveLength(2);
    for (const image of body.data) {
      expect(image).toHaveProperty("url");
      expect(image).not.toHaveProperty("b64_json");
      expect(image).not.toHaveProperty("revised_prompt");
    }
  });

  test("a batch that fails part-way still returns the images that succeeded", async () => {
    // Ask for 3, succeed on 1, fail on the second: runMany's contract is
    // that completed images survive the failure, and the endpoint used to
    // discard them and return a bare error. The caller paid for the one
    // that worked, so it must come back — alongside the error and a 5xx
    // status, so a status-only caller still sees the failure.
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return Response.json(
            { result: { image: FIXTURE_PNG_B64 } },
            { headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ errors: [{ message: "rate limited" }] }),
          { status: 429, headers: { "Content-Type": "application/json" } }
        );
      })
    );
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a beach",
        model: SCHNELL,
        n: 3,
        response_format: "url",
      })
    );

    expect(res.status).toBe(502); // ADR-004: operational failures map to 502
    const body = (await res.json()) as any;
    expect(body.error.message).toBeTruthy();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toHaveProperty("url");
    // `created` is part of the documented partial envelope (docs/API.md,
    // CODING_STANDARDS.md); without this it could be dropped silently.
    expect(typeof body.created).toBe("number");
  });

  test("a partial batch honours b64_json, not url", async () => {
    // The partial path threads `returnBase64` into a second serializer call,
    // which is exactly the wiring that can silently emit the wrong shape.
    // Assert the requested format, not just that data arrived.
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return Response.json(
            { result: { image: FIXTURE_PNG_B64 } },
            { headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ errors: [{ message: "rate limited" }] }),
          { status: 429, headers: { "Content-Type": "application/json" } }
        );
      })
    );
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a beach",
        model: SCHNELL,
        n: 2,
        response_format: "b64_json",
      })
    );

    expect(res.status).toBe(502); // ADR-004: operational failures map to 502
    const body = (await res.json()) as any;
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toHaveProperty("b64_json");
    expect(body.data[0]).not.toHaveProperty("url");
  });

  test("a batch where every image fails returns no data at all", async () => {
    // The contract has two halves: partial results ride along, and `data` is
    // absent when nothing succeeded. Without this, a caller cannot tell
    // "0 of n" from "field absent", and a change could start emitting an
    // empty array without anything noticing.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ errors: [{ message: "nope" }] }), {
            status: 429,
            headers: { "Content-Type": "application/json" },
          })
      )
    );
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a beach",
        model: SCHNELL,
        n: 3,
      })
    );

    expect(res.status).toBe(502); // ADR-004: operational failures map to 502
    const body = (await res.json()) as any;
    expect(body.error.message).toBeTruthy();
    expect(body).not.toHaveProperty("data");
  });

  test("b64_json format returns only b64_json field", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a beach",
        model: SCHNELL,
        response_format: "b64_json",
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toHaveProperty("b64_json", FIXTURE_PNG_B64);
    expect(body.data[0]).not.toHaveProperty("url");
  });

  test("missing prompt returns 400 naming prompt", async () => {
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", { model: SCHNELL })
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.message.toLowerCase()).toContain("prompt");
  });

  test("unknown model returns 400 invalid_request_error", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a beach",
        model: "@cf/invalid/model-name",
      })
    );

    expect(res.status).toBe(404); // ADR-004: unknown model maps to 404 model_not_found
    const body = (await res.json()) as any;
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.code).toBe("model_not_found");
    expect(String(body.error.message)).toMatch(/unknown model/i);
  });

  test("n above 8 is capped at 8", async () => {
    const fetchMock = stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a beach",
        model: SCHNELL,
        n: 10,
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data).toHaveLength(8);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  test("guidance + negative prompt flow through to a url", async () => {
    stubInference("binary");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a star",
        model: SDXL,
        guidance: 7.5,
        negative_prompt: "blurry, low quality",
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(new URL(body.data[0].url).pathname).toMatch(/^\/images\//);
  });

  test("the declared step count reaches the provider for a num_steps model", async () => {
    // SDXL-family models declare the step count as `num_steps`. The
    // control must not be dead: the provider has to receive the value.
    const fetchMock = stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a star",
        model: SDXL,
        num_steps: 7,
      })
    );

    expect(res.status).toBe(200);
    expect(firstProviderBody(fetchMock)).toMatchObject({
      prompt: "a star",
      num_steps: 7,
    });
  });

  test("the step count reaches the provider for a steps model", async () => {
    const fetchMock = stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a beach",
        model: SCHNELL,
        steps: 5,
      })
    );

    expect(res.status).toBe(200);
    expect(firstProviderBody(fetchMock)).toMatchObject({
      prompt: "a beach",
      steps: 5,
    });
  });

  test("CORS header present on generation response", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", { prompt: "a beach", model: SCHNELL })
    );

    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("POST /v1/images/edits contract", () => {
  test("JSON image-to-image returns url", async () => {
    stubInference("binary");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/edits", {
        prompt: "make it sunny",
        model: SDXL,
        image: FIXTURE_PNG_B64,
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(new URL(body.data[0].url).pathname).toMatch(/^\/images\//);
  });

  test("multipart image-to-image returns url", async () => {
    stubInference("binary");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });
    const form = new FormData();
    form.append("prompt", "make it sunny");
    form.append("model", SDXL);
    form.append(
      "image",
      new Blob([FIXTURE_PNG_B64], { type: "text/plain" }),
      "input.png"
    );

    const res = await endpoint.handle(
      new Request(`${ORIGIN}/v1/images/edits`, { method: "POST", body: form })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(new URL(body.data[0].url).pathname).toMatch(/^\/images\//);
  });

  test("multipart FLUX-2 klein edit returns url", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });
    const form = new FormData();
    form.append("prompt", "make it green");
    form.append("model", KLEIN);
    form.append(
      "image",
      new Blob([FIXTURE_PNG_B64], { type: "text/plain" }),
      "input.png"
    );

    const res = await endpoint.handle(
      new Request(`${ORIGIN}/v1/images/edits`, { method: "POST", body: form })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(new URL(body.data[0].url).pathname).toMatch(/^\/images\//);
  });

  test("mask-required model without mask returns 400 naming mask", async () => {
    stubInference("binary");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/edits", {
        prompt: "add something",
        model: INPAINT,
        image: FIXTURE_PNG_B64,
      })
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.code).toBeNull();
    expect(String(body.error.message)).toMatch(/mask/i);
  });

  test("masked inpainting returns url", async () => {
    stubInference("binary");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/edits", {
        prompt: "add a star",
        model: INPAINT,
        image: FIXTURE_PNG_B64,
        mask: FIXTURE_PNG_B64,
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(new URL(body.data[0].url).pathname).toMatch(/^\/images\//);
  });

  test("the selected size reaches the provider for a width/height model", async () => {
    // SDXL declares width and height, not a size string. The chosen
    // size has to reach the provider as those two dimensions.
    const fetchMock = stubInference("binary");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/edits", {
        prompt: "edit this",
        model: SDXL,
        image: FIXTURE_PNG_B64,
        size: "512x512",
      })
    );

    expect(res.status).toBe(200);
    expect(firstProviderBody(fetchMock)).toMatchObject({
      width: 512,
      height: 512,
    });
  });

  test("size parameter flows through to a url", async () => {
    stubInference("binary");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    for (const size of ["512x512", "1024x1024"]) {
      const res = await endpoint.handle(
        post("/v1/images/edits", {
          prompt: "edit this",
          model: SDXL,
          image: FIXTURE_PNG_B64,
          size,
        })
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(new URL(body.data[0].url).pathname).toMatch(/^\/images\//);
    }
  });

  test("missing image returns 400", async () => {
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/edits", { prompt: "make it sunny", model: SDXL })
    );

    expect(res.status).toBe(400);
  });
});

describe("POST /v1/images/variations contract", () => {
  test("JSON variation returns url", async () => {
    stubInference("binary");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/variations", {
        model: SDXL,
        image: FIXTURE_PNG_B64,
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(new URL(body.data[0].url).pathname).toMatch(/^\/images\//);
  });

  test("missing image returns 400", async () => {
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/variations", { model: SDXL })
    );

    expect(res.status).toBe(400);
  });

  test("storage failure maps to 500 internal_error, not 502", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { result: { image: FIXTURE_PNG_B64 } },
          { headers: { "Content-Type": "application/json" } }
        )
      )
    );
    const env = fakeEnv();
    env.IMAGE_BUCKET.put = async () => {
      throw new Error("r2 down");
    };
    const endpoint = new OpenAIEndpoint(env, { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", {
        prompt: "a beach",
        model: SCHNELL,
      })
    );

    expect(res.status).toBe(500);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("internal_error");
  });
});

describe("GET /v1/models contract", () => {
  test("list returns OpenAI list envelope", async () => {
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(new Request(`${ORIGIN}/v1/models`));

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.object).toBe("list");
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data[0]).toHaveProperty("id");
    expect(body.data[0].object).toBe("model");
  });

  test("list returns servable subset only (ADR-004 / #160)", async () => {
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });
    const res = await endpoint.handle(new Request(`${ORIGIN}/v1/models`));
    const body = (await res.json()) as any;
    const ids = body.data.map((m: { id: string }) => m.id);
    // Cloudflare models with a live pool credential are listed ...
    expect(ids).toContain("@cf/black-forest-labs/flux-1-schnell");
    // ... and openai-compat models (Agnes) with no pool credential are not.
    expect(ids.some((id: string) => id.startsWith("agnes-"))).toBe(false);
  });

  test("list returns empty when no servable credentials", async () => {
    // Use the fixtures approach to create empty pools
    const emptyPools = new ProviderPools([]);
    const endpoint = new OpenAIEndpoint(
      {
        IMAGE_BUCKET: fakeBucket(),
        CLOUDFLARE_API_TOKEN: "test-token",
        CLOUDFLARE_ACCOUNT_ID: "test-account",
        IMAGE_EXPIRY_HOURS: "24",
      },
      { pools: emptyPools }
    );
    const res = await endpoint.handle(new Request(`${ORIGIN}/v1/models`));
    const body = (await res.json()) as any;
    expect(body.data).toHaveLength(0);
  });

  // #62: deprecated img2img model is delisted (provider 403/5018 +
  // docs-delisted); inpainting sibling untouched.
  test("list excludes the removed img2img model but keeps inpainting", async () => {
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });
    const res = await endpoint.handle(new Request(`${ORIGIN}/v1/models`));
    const body = (await res.json()) as any;
    const ids = body.data.map((m: any) => m.id);
    expect(ids).not.toContain("@cf/runwayml/stable-diffusion-v1-5-img2img");
    expect(ids).toContain("@cf/runwayml/stable-diffusion-v1-5-inpainting");
  });

  test("describe for the removed img2img id reports unknown model", async () => {
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });
    const res = await endpoint.handle(
      new Request(
        `${ORIGIN}/v1/models/@cf/runwayml/stable-diffusion-v1-5-img2img`
      )
    );
    const body = (await res.json()) as any;
    expect(body.description).toMatch(/unknown model/i);
  });

  test("edits against the removed img2img id is rejected", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });
    const res = await endpoint.handle(
      post("/v1/images/edits", {
        prompt: "x",
        model: "@cf/runwayml/stable-diffusion-v1-5-img2img",
        image:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      })
    );
    expect(res.status).toBe(404); // ADR-004: unknown model maps to 404 model_not_found
    const body = (await res.json()) as any;
    expect(body.error.message).toMatch(/unknown model/i);
  });
});

describe("model is required on image routes", () => {
  async function expectModelRequired(res: Response): Promise<void> {
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toEqual({
      message: expect.any(String),
      type: "invalid_request_error",
      code: "model_required",
      param: "model",
    });
    expect(String(body.error.message)).toMatch(/model/i);
  }

  test("omitting model on generations returns 400 model_required", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/generations", { prompt: "a beach" })
    );

    await expectModelRequired(res);
  });

  test("null, empty, and whitespace-only model are treated as omitted", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    for (const model of [null, "", "   "]) {
      const res = await endpoint.handle(
        post("/v1/images/generations", { prompt: "a beach", model })
      );
      await expectModelRequired(res);
    }
  });

  test("omitting model on edits returns 400 model_required", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/edits", {
        prompt: "x",
        image:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      })
    );

    await expectModelRequired(res);
  });

  test("omitting model on variations returns 400 model_required", async () => {
    stubInference("json");
    const endpoint = new OpenAIEndpoint(fakeEnv(), { pools: fakePools() });

    const res = await endpoint.handle(
      post("/v1/images/variations", {
        image:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      })
    );

    await expectModelRequired(res);
  });
});
