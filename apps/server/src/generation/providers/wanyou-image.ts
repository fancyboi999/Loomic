import sharp from "sharp";

import type {
  GeneratedImage,
  ImageGenerateParams,
  ImageProvider,
  ModelInfo,
} from "../types.js";
import { GenerationError, fetchAsBase64 } from "../utils.js";
import {
  type FetchLike,
  WANYOU_DEFAULT_BASE_URL,
  WANYOU_PROVIDER_NAME,
  buildWanYouUrl,
  isRecord,
  mapWanYouApiError,
  normalizeWanYouBaseUrl,
  requireWanYouApiKey,
} from "./wanyou-client.js";

const MODEL_PREFIX = "wanyou/";
const REQUEST_TIMEOUT_MS = 120_000;

export const WANYOU_IMAGE_MODELS: readonly ModelInfo[] = [
  {
    id: `${MODEL_PREFIX}gpt-image-2.6-flare`,
    displayName: "GPT Image 2.6 Flare (WanYou)",
    description:
      "Fast OpenAI-compatible image generation and reference editing via WanYou (lxmone.xyz).",
  },
  {
    id: `${MODEL_PREFIX}gpt-image-2.6-sunburst`,
    displayName: "GPT Image 2.6 Sunburst (WanYou)",
    description:
      "High-detail OpenAI-compatible image generation and reference editing via WanYou (lxmone.xyz).",
  },
  {
    id: `${MODEL_PREFIX}seedream-5.5`,
    displayName: "Seedream 5.5 (WanYou)",
    description:
      "ByteDance Seedream 5.5 image generation and up to 9 reference images via WanYou (lxmone.xyz).",
  },
  {
    id: `${MODEL_PREFIX}nano-banana-3`,
    displayName: "Nano Banana 3 (WanYou)",
    description:
      "High-resolution image generation with multi-image editing and transparency support via WanYou (lxmone.xyz).",
  },
];

const SQUARE_SIZES = ["1024x1024", "2048x2048", "2048x2048"] as const;
const SIZES: Record<string, readonly [string, string, string]> = {
  "1:1": SQUARE_SIZES,
  "16:9": ["1280x720", "1920x1080", "2560x1440"],
  "9:16": ["720x1280", "1080x1920", "1440x2560"],
  "4:3": ["1152x864", "1600x1200", "2048x1536"],
  "3:4": ["864x1152", "1200x1600", "1536x2048"],
  "21:9": ["1680x720", "2520x1080", "2520x1080"],
};

export interface WanYouImageProviderOptions {
  fetch?: FetchLike;
}

function resolveSize(params: ImageGenerateParams): {
  size: string;
  width: number;
  height: number;
} {
  const sizes = SIZES[params.aspectRatio ?? "1:1"] ?? SQUARE_SIZES;
  const qualityIndex =
    params.quality === "standard" ? 0 : params.quality === "ultra" ? 2 : 1;
  const size = sizes[qualityIndex] ?? SQUARE_SIZES[1];
  const [widthStr, heightStr] = size.split("x");
  return {
    size,
    width: Number(widthStr) || 1024,
    height: Number(heightStr) || 1024,
  };
}

function resolveMimeType(format: ImageGenerateParams["outputFormat"]): string {
  if (format === "jpg") return "image/jpeg";
  if (format === "webp") return "image/webp";
  return "image/png";
}

export class WanYouImageProvider implements ImageProvider {
  readonly name = WANYOU_PROVIDER_NAME;
  readonly models = WANYOU_IMAGE_MODELS;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;

  constructor(
    apiKey: string,
    baseUrl = WANYOU_DEFAULT_BASE_URL,
    options: WanYouImageProviderOptions = {},
  ) {
    this.apiKey = requireWanYouApiKey(apiKey);
    this.baseUrl = normalizeWanYouBaseUrl(baseUrl);
    this.fetchFn = options.fetch ?? fetch;
  }

  async generate(params: ImageGenerateParams): Promise<GeneratedImage> {
    if (!this.models.some((candidate) => candidate.id === params.model)) {
      throw new GenerationError(
        this.name,
        "model_not_found",
        `Unknown WanYou image model: ${params.model}`,
      );
    }

    const prompt = params.prompt.trim();
    if (!prompt) {
      throw new GenerationError(
        this.name,
        "invalid_input",
        "WanYou image prompt cannot be empty",
      );
    }

    const apiModel = params.model.slice(MODEL_PREFIX.length);
    const { size, width, height } = resolveSize(params);
    const inputImages = params.inputImages ?? [];

    const response =
      inputImages.length > 0
        ? await this.requestEdit(apiModel, prompt, size, inputImages)
        : await this.requestGeneration(apiModel, prompt, size);

    const dataList = Array.isArray(response.data) ? response.data : [];
    const firstItem = isRecord(dataList[0]) ? dataList[0] : undefined;

    if (typeof firstItem?.b64_json === "string" && firstItem.b64_json.trim()) {
      const base64 = firstItem.b64_json.trim();
      const buffer = Buffer.from(base64, "base64");
      const metadata = await sharp(buffer).metadata();
      const mimeType =
        metadata.format === "jpeg"
          ? "image/jpeg"
          : metadata.format === "webp"
            ? "image/webp"
            : resolveMimeType(params.outputFormat);
      return {
        url: `data:${mimeType};base64,${base64}`,
        mimeType,
        width: metadata.width || width,
        height: metadata.height || height,
      };
    }

    if (typeof firstItem?.url === "string" && firstItem.url.trim()) {
      const outputUrl = firstItem.url.trim();
      validateHttpUrl(outputUrl);
      return {
        url: outputUrl,
        mimeType: resolveMimeType(params.outputFormat),
        width,
        height,
      };
    }

    throw new GenerationError(
      this.name,
      "no_output",
      "WanYou returned no image data or URL",
    );
  }

  private async requestGeneration(
    model: string,
    prompt: string,
    size: string,
  ): Promise<Record<string, unknown>> {
    return this.requestJson("/v1/images/generations", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        prompt,
        size,
        n: 1,
        response_format: "url",
      }),
    });
  }

  private async requestEdit(
    model: string,
    prompt: string,
    size: string,
    inputImages: string[],
  ): Promise<Record<string, unknown>> {
    const form = new FormData();
    form.set("model", model);
    form.set("prompt", prompt);
    form.set("size", size);
    form.set("n", "1");
    form.set("response_format", "url");

    const loadedImages = await Promise.all(
      inputImages.map((url) => fetchAsBase64(this.name, url)),
    );
    loadedImages.forEach(({ data, mimeType }, index) => {
      const extension =
        mimeType === "image/webp"
          ? "webp"
          : mimeType === "image/jpeg"
            ? "jpg"
            : "png";
      const blob = new Blob([Buffer.from(data, "base64")], { type: mimeType });
      form.append("image", blob, `reference-${index}.${extension}`);
    });

    return this.requestJson("/v1/images/edits", {
      method: "POST",
      body: form,
    });
  }

  private async requestJson(
    path: string,
    init: RequestInit,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetchFn(buildWanYouUrl(this.baseUrl, path), {
        ...init,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          ...init.headers,
        },
        signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const detail =
        error instanceof Error && error.name === "TimeoutError"
          ? "request timed out"
          : "request failed";
      throw new GenerationError(this.name, "network_error", `WanYou ${detail}`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new GenerationError(
        this.name,
        "malformed_response",
        `WanYou returned invalid JSON (HTTP ${response.status})`,
      );
    }

    if (!response.ok) {
      throw mapWanYouApiError(response.status, body, this.apiKey);
    }
    if (!isRecord(body)) {
      throw new GenerationError(
        this.name,
        "malformed_response",
        "WanYou returned a non-object response",
      );
    }
    return body;
  }
}

function validateHttpUrl(value: string): void {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return;
  } catch {
    // Fall through to error below.
  }
  throw new GenerationError(
    WANYOU_PROVIDER_NAME,
    "malformed_response",
    "WanYou returned an invalid image URL",
  );
}
