// ============================================================================
// Image Generator Service - run-once / run-many generation seam
// ============================================================================
// One deep module serving both the OpenAI endpoint and the MCP tool module.
// Text-to-image, image-to-image, and masked edits all execute through
// runOnce (single) and runMany (batch); task-specific checks live inside.
// Cloudflare REST transport and R2 persistence sit behind injected
// adapters (real in production, in-memory in tests).

import type { Env, ModelConfig, ParsedParams } from "../types.js";
import { ParamParser } from "./param-parser.js";
import { R2StorageService, StorageError } from "./r2-storage.js";
import {
  ProviderPools,
  isModelServable,
  listServableModels,
} from "./provider-pools.js";
import { overlayRegistry } from "../config/exposure-overlay.js";
import type { ExposureOverlay } from "../config/exposure-overlay.js";
import type { AITransport, ImageStore } from "./generation-adapters.js";
import {
  DispatchingAITransport,
  TRANSPORT_FACTORIES,
  type TransportFactory,
} from "./transports.js";
import type { GeneratedImage } from "../utils/image-request.js";
import {
  MODEL_CONFIGS,
  isModelExposed,
  listModels as listRegistryModels,
  resolveModelId,
} from "../config/models.js";
import { arrayBufferToBase64, cleanBase64 } from "../utils/encoding.js";

/**
 * One generation request. Images select the task: absent means
 * text-to-image, present means image-to-image, and a mask on top means
 * a masked edit (exactly one input image).
 */
export interface GenerationRequest {
  modelId: string;
  prompt: string | Record<string, any>;
  images?: string | string[];
  mask?: string;
  explicitParams?: Record<string, any>;
  returnBase64?: boolean;
}

export interface SingleResult {
  success: boolean;
  imageUrl?: string;
  imageId?: string;
  base64Data?: string;
  error?: string;
  /** True when the failure is invalid caller input (maps to 400). */
  validationError?: boolean;
  /** Error code for typed failures (ADR-004 / #159). */
  errorCode?: string;
  /** When errorCode is provider_unavailable, the servable models list. */
  servableModels?: string[];
}

export interface BatchResult {
  success: boolean;
  images: GeneratedImage[];
  error?: string;
  /** True when the failure is invalid caller input (maps to 400). */
  validationError?: boolean;
  /** Error code for typed failures (ADR-004 / #159). */
  errorCode?: string;
  /** When errorCode is provider_unavailable, the servable models list. */
  servableModels?: string[];
}

/**
 * Thrown (internally) for invalid caller input: bad sizes, out-of-range
 * numbers, malformed params. Caught in runOnce and surfaced via the
 * validationError flag so endpoints map it to 400; operational failures
 * (transport, storage) stay flag-free and map to 500.
 */
class ValidationError extends Error {}

/**
 * ParamParser.parse, with plain-Error validation throws reclassified as
 * ValidationError so runOnce can flag them for the 400 mapping.
 */
function parseParams(
  prompt: string | Record<string, any>,
  explicitParams: Record<string, any>,
  model: ModelConfig
) {
  try {
    return ParamParser.parse(prompt, explicitParams, model);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ValidationError(message);
  }
}

export class ImageGeneratorService {
  private transport: AITransport;
  private store: ImageStore;
  private models: Map<string, ModelConfig>;
  private pools?: ProviderPools;

  private async extractImageResult(
    result: unknown
  ): Promise<
    | { kind: "base64"; data: string }
    | { kind: "binary"; data: ArrayBuffer }
    | null
  > {
    // Common base64-returning shape
    if (typeof result === "string") {
      return { kind: "base64", data: result };
    }

    // Some models may return { image: "...base64..." }
    if (result && typeof result === "object" && "image" in result) {
      const maybeImage = (result as any).image;
      if (typeof maybeImage === "string") {
        return { kind: "base64", data: maybeImage };
      }
      if (maybeImage instanceof ArrayBuffer) {
        return { kind: "binary", data: maybeImage };
      }
      if (maybeImage instanceof Uint8Array) {
        const copied = new Uint8Array(maybeImage);
        const buf = copied.buffer.slice(
          copied.byteOffset,
          copied.byteOffset + copied.byteLength
        );
        return { kind: "binary", data: buf };
      }
      if (maybeImage instanceof ReadableStream) {
        const buf = await new Response(maybeImage).arrayBuffer();
        return { kind: "binary", data: buf };
      }
    }

    // Binary response directly
    if (result instanceof ArrayBuffer) {
      return { kind: "binary", data: result };
    }
    if (result instanceof Uint8Array) {
      const copied = new Uint8Array(result);
      const buf = copied.buffer.slice(
        copied.byteOffset,
        copied.byteOffset + copied.byteLength
      );
      return { kind: "binary", data: buf };
    }
    if (result instanceof ReadableStream) {
      const buf = await new Response(result).arrayBuffer();
      return { kind: "binary", data: buf };
    }

    return null;
  }

  constructor(
    env: Env,
    deps?: {
      transport?: AITransport;
      store?: ImageStore;
      /** Per-provider credentials (C4); absent means none are configured. */
      pools?: ProviderPools;
      /** Transport registry override, so tests can add a fake transport. */
      transportFactories?: Readonly<Record<string, TransportFactory>>;
      exposureOverlay?: ExposureOverlay;
    }
  ) {
    this.models = new Map(
      Object.entries(
        overlayRegistry(MODEL_CONFIGS, deps?.exposureOverlay ?? null)
      )
    );
    this.store = deps?.store ?? new R2StorageService(env);

    // One dispatcher fronts every transport: run() reads the model's
    // inferenceProvider and resolves the seam (services/transports.ts).
    const dispatch = (pools?: ProviderPools) =>
      new DispatchingAITransport({
        factories: deps?.transportFactories ?? TRANSPORT_FACTORIES,
        poolFor: (transport) => pools?.forTransport(transport),
      });

    // Database-only credentials (ADR-001): a servable pool is required.
    // Nothing is logged here. This constructor runs for every MCP/OpenAI
    // request — and hourly on the cron path, which never generates — so a
    // line here fires per request: the loader reports the store state once
    // per snapshot load, the dispatcher names the transport when a request
    // finds no credential, and readiness is queryable per provider.
    this.pools = deps?.pools;
    this.transport = deps?.transport ?? dispatch(deps?.pools);
  }

  /**
   * Get model configuration by full model ID (or alias). Disabled
   * models resolve to null so every generation path rejects them (R0).
   */
  getModelConfig(modelId: string): ModelConfig | null {
    const config =
      this.models.get(
        resolveModelId(modelId, Object.fromEntries(this.models))
      ) || null;
    if (config && !isModelExposed(config)) return null;
    return config;
  }

  /**
   * Run one generation: text-to-image, image-to-image, or masked edit.
   * The task follows from the request shape (images present, mask present).
   */
  async runOnce(request: GenerationRequest): Promise<SingleResult> {
    const { modelId, explicitParams = {}, returnBase64 = false } = request;

    const model = this.getModelConfig(modelId);
    if (!model) {
      // Model not in registry (ADR-004 / #159: 404 model_not_found)
      return {
        success: false,
        validationError: true,
        error: `Unknown model: ${modelId}`,
        errorCode: "model_not_found",
      };
    }

    // Model exists but check if servable (ADR-004 / #159: 503 provider_unavailable)
    if (this.pools && !isModelServable(model, this.pools)) {
      const servableModels = listServableModels(
        // The overlaid registry, not the base one: a model the exposure
        // overlay disabled must not be advertised as servable (Kody #163).
        listRegistryModels(Object.fromEntries(this.models)),
        this.pools
      );
      // When the pool exists but every credential is parked on a failure
      // cooldown, say when to retry instead of a bare "no servable
      // credential" — the same hint the transport gives (Cubic #163).
      const pool = this.pools.forTransport(model.inferenceProvider);
      const retryIn = pool?.timeUntilServable(Date.now()) ?? null;
      const hint =
        retryIn !== null && retryIn > 0
          ? `; all credentials cooling down, retry in ${retryIn}ms`
          : "";
      return {
        success: false,
        error: `Model ${modelId} has no servable credential${hint}`,
        errorCode: "provider_unavailable",
        servableModels: servableModels.map((m) => m.id),
      };
    }

    try {
      if (request.mask !== undefined) {
        return await this.runMaskedEdit(
          model,
          request,
          explicitParams,
          returnBase64
        );
      }
      if (request.images !== undefined) {
        return await this.runImageToImage(
          model,
          request,
          explicitParams,
          returnBase64
        );
      }
      return await this.runTextToImage(
        model,
        request,
        explicitParams,
        returnBase64
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Image generation failed: ${message}`);
      if (error instanceof ValidationError) {
        return { success: false, validationError: true, error: message };
      }
      // Upstream provider failure (ADR-004 / #159: 502) - no errorCode
      return { success: false, error: message };
    }
  }

  /**
   * Run the same request n times (seeds increment when one is given).
   * A mid-batch failure keeps completed images and reports the error.
   */
  async runMany(
    request: GenerationRequest,
    n: number = 1
  ): Promise<BatchResult> {
    const results: GeneratedImage[] = [];
    const baseExplicit = request.explicitParams ?? {};

    // Normalize a numeric-string seed (JSON callers may send "5") so the
    // batch increment adds numbers: "5" + 1 would concatenate to "51".
    // Anything else passes through untouched for ParamParser to validate;
    // null counts as absent (pre-existing omission behavior).
    const rawSeed = baseExplicit.seed;
    const numericSeed =
      typeof rawSeed === "number"
        ? rawSeed
        : typeof rawSeed === "string" &&
            rawSeed.trim() !== "" &&
            Number.isInteger(Number(rawSeed))
          ? Number(rawSeed)
          : undefined;
    const hasSeed =
      numericSeed !== undefined || (rawSeed !== undefined && rawSeed !== null);

    for (let i = 0; i < n; i++) {
      const seed =
        numericSeed !== undefined
          ? numericSeed + i
          : hasSeed
            ? rawSeed
            : undefined;
      // Null counts as absent: delete a retained seed: null outright (a
      // present-but-undefined key would still clobber a prompt-embedded
      // --seed=... in the downstream merge, same as writing it would).
      const nextExplicit: Record<string, any> = {
        ...baseExplicit,
        // Omit the key when no base seed: writing seed: undefined would
        // clobber a --seed=... parsed from a string prompt.
        ...(seed !== undefined ? { seed } : {}),
      };
      if (rawSeed === null) {
        delete nextExplicit.seed;
      }
      const result = await this.runOnce({
        ...request,
        explicitParams: nextExplicit,
      });

      if (result.success) {
        if (request.returnBase64 && result.base64Data) {
          results.push({ b64_json: result.base64Data });
        } else if (result.imageUrl) {
          results.push({ url: result.imageUrl, id: result.imageId! });
        } else {
          return {
            success: false,
            images: results,
            error: "No image data returned",
          };
        }
      } else {
        return {
          success: false,
          images: results,
          error: result.error,
          ...(result.validationError ? { validationError: true } : {}),
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.servableModels
            ? { servableModels: result.servableModels }
            : {}),
        };
      }
    }

    return { success: true, images: results };
  }

  /**
   * Text-to-image: prompt in, stored image (or inline base64) out.
   */
  private async runTextToImage(
    model: ModelConfig,
    request: GenerationRequest,
    explicitParams: Record<string, any>,
    returnBase64: boolean
  ): Promise<SingleResult> {
    // Parse parameters (throws ValidationError on invalid caller input)
    const params = parseParams(request.prompt, explicitParams, model);

    // Build Cloudflare AI payload
    const payload = ParamParser.toCFPayload(params, model);

    // Run the model via the injected transport
    const result = await this.transport.run(model.id, payload, model);

    return await this.finishParsed(model, params, result, returnBase64);
  }

  /**
   * Shared tail of the three generation paths: interpret one transport
   * result with the parsed parameters. Collapses three identical
   * finishSingle call blocks (text carries guidance/negative_prompt too —
   * finishSingle only reads the fields it needs).
   */
  private async finishParsed(
    model: ModelConfig,
    params: ParsedParams,
    result: unknown,
    returnBase64: boolean
  ): Promise<SingleResult> {
    return await this.finishSingle(
      model,
      params.prompt,
      {
        size: params.size,
        steps: params.steps,
        seed: params.seed,
        guidance: params.guidance,
        negative_prompt: params.negative_prompt,
      },
      result,
      returnBase64
    );
  }

  /**
   * Image-to-image transformation (supports single or multiple inputs).
   */
  private async runImageToImage(
    model: ModelConfig,
    request: GenerationRequest,
    explicitParams: Record<string, any>,
    returnBase64: boolean
  ): Promise<SingleResult> {
    if (!model.supportedTasks.includes("image-to-image")) {
      return {
        success: false,
        validationError: true,
        error: `Model ${model.id} does not support image-to-image`,
      };
    }

    if (model.editCapabilities?.mask === "required") {
      return {
        success: false,
        validationError: true,
        error: `Model ${model.id} requires a mask; use /v1/images/edits with mask (masked edit).`,
      };
    }

    // Handle multi-image: validate count against model limits.
    // An explicitly empty array is invalid input (not text-to-image):
    // images[0] would be undefined and silently change the task.
    const images = Array.isArray(request.images)
      ? request.images
      : [request.images as string];
    if (images.length === 0) {
      return {
        success: false,
        validationError: true,
        error: "At least one input image is required for image edits",
      };
    }
    const maxInput = model.maxInputImages || 1;
    if (images.length > maxInput) {
      return {
        success: false,
        validationError: true,
        error: `Model ${model.id} supports up to ${maxInput} input image(s), got ${images.length}`,
      };
    }

    // For single image, set image param for ParamParser
    const mergedExplicit = { ...explicitParams, image: images[0] };

    // Parse parameters with image (throws ValidationError on invalid input)
    const params = parseParams(request.prompt, mergedExplicit, model);

    // Build payload with image
    const payload = ParamParser.toCFPayload(params, model);

    // Run the model via the injected transport (pass images for multipart handling)
    const result = await this.transport.run(model.id, payload, model, images);

    return await this.finishParsed(model, params, result, returnBase64);
  }

  /**
   * Inpainting / image editing with mask (exactly one input image).
   */
  private async runMaskedEdit(
    model: ModelConfig,
    request: GenerationRequest,
    explicitParams: Record<string, any>,
    returnBase64: boolean
  ): Promise<SingleResult> {
    if (!model.editCapabilities?.mask) {
      return {
        success: false,
        validationError: true,
        error: `Model ${model.id} does not support mask-based edits`,
      };
    }

    if (Array.isArray(request.images)) {
      return {
        success: false,
        validationError: true,
        error:
          `mask can only be used with a single image, got ` +
          `${request.images.length} input image(s)`,
      };
    }

    if (!request.images) {
      return {
        success: false,
        validationError: true,
        error: "image is required for masked edits",
      };
    }

    const params = parseParams(
      request.prompt,
      { ...explicitParams, image: request.images, mask: request.mask },
      model
    );

    const payload = ParamParser.toCFPayload(params, model);

    // Run the model via the injected transport
    const result = await this.transport.run(model.id, payload, model);

    return await this.finishParsed(model, params, result, returnBase64);
  }

  /**
   * Interpret one transport result: extract image bytes, then either
   * return them inline or persist via the injected store.
   */
  private async finishSingle(
    model: ModelConfig,
    prompt: string,
    parameters: {
      size?: string;
      steps?: number;
      seed?: number;
      guidance?: number;
      negative_prompt?: string;
    },
    result: unknown,
    returnBase64: boolean
  ): Promise<SingleResult> {
    // Extract image from response (base64 string OR binary)
    const extracted = await this.extractImageResult(result);
    if (!extracted) {
      return { success: false, error: "No image in model response" };
    }

    // If base64 format requested, return directly without uploading
    if (returnBase64) {
      const base64Data =
        extracted.kind === "base64"
          ? cleanBase64(extracted.data)
          : arrayBufferToBase64(extracted.data);

      return {
        success: true,
        base64Data,
      };
    }

    // Upload to R2 storage. A storage fault is ours, not the provider's:
    // name it internal_error so the endpoint answers 500, not 502 (ADR-004).
    // Only a typed StorageError counts: anything else (e.g. a malformed
    // provider payload that fails base64 decoding) is an upstream fault and
    // must stay a 502.
    let uploadResult;
    try {
      uploadResult = await this.store.uploadImage(
        extracted.kind === "base64"
          ? cleanBase64(extracted.data)
          : extracted.data,
        {
          model: model.id,
          prompt,
          parameters,
        }
      );
    } catch (error) {
      if (error instanceof StorageError) {
        // The reason is logged server-side only (operators need it); the
        // caller gets a generic message so no storage detail reaches the
        // API.
        const cause = error.cause;
        console.error(
          `Image storage failed: ${
            cause instanceof Error ? cause.message : String(cause ?? "unknown")
          }`
        );
        return {
          success: false,
          error: "Image storage failed",
          errorCode: "internal_error",
        };
      }
      // Not ours: rethrow so the upstream path reports 502.
      throw error;
    }

    return {
      success: true,
      imageUrl: uploadResult.url,
      imageId: uploadResult.id,
    };
  }

  /**
   * Get list of available models
   * ADR-004 / #160: when servableOnly=true, filter to models with servable credentials
   */
  // Projection of the config registry (C3): the registry owns model
  // knowledge (its listModels applies the exposure filter); this map
  // keeps the OpenAI/MCP caller shape byte-identical.
  listModels(options?: { servableOnly?: boolean }): Array<{
    id: string;
    name: string;
    description: string;
    provider: string;
    supportedSizes: string[];
    taskTypes: string[];
    editCapabilities?: ModelConfig["editCapabilities"];
  }> {
    const models = listRegistryModels(Object.fromEntries(this.models));
    if (options?.servableOnly) {
      // No pool set means nothing is servable: advertise the empty set
      // rather than every exposed model (Cubic #163).
      if (!this.pools) return [];
      return models
        .filter((config) => isModelServable(config, this.pools!))
        .map((config) => ({
          id: config.id,
          name: config.name,
          description: config.description,
          provider: config.provider,
          supportedSizes: config.supportedSizes,
          taskTypes: config.taskTypes,
          editCapabilities: config.editCapabilities,
        }));
    }
    return models.map((config) => ({
      id: config.id,
      name: config.name,
      description: config.description,
      provider: config.provider,
      supportedSizes: config.supportedSizes,
      taskTypes: config.taskTypes,
      editCapabilities: config.editCapabilities,
    }));
  }

  /**
   * Get parameter help for a model
   */
  getModelHelp(modelId: string): string {
    const model = this.getModelConfig(modelId);
    if (!model) {
      return `Unknown model: ${modelId}`;
    }
    return ParamParser.formatHelp(model);
  }

  /**
   * Cleanup expired images
   */
  async cleanupExpired(): Promise<number> {
    return this.store.cleanupExpired();
  }
}
