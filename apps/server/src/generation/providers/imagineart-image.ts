import sharp from "sharp";

import type {
  GeneratedImage,
  ImageGenerateParams,
  ImageProvider,
  ModelInfo,
} from "../types.js";
import { GenerationError } from "../utils.js";

const DEFAULT_BASE_URL = "https://api.imagine.art/v1";
const MODEL_PREFIX = "imagineart/";

// Aspect ratios from the live ImagineArt model catalog
// (GET https://api.imagine.art/v1/models).
const ASPECT_RATIOS = [
  "1:1",
  "9:16",
  "16:9",
  "4:3",
  "3:4",
  "2:3",
  "3:2",
  "21:9",
  "4:5",
  "5:4",
] as const;

const IMAGINEART_IMAGE_MODELS: readonly ModelInfo[] = [
  {
    id: `${MODEL_PREFIX}imagineart-2.0`,
    displayName: "ImagineArt 2.0",
    description:
      "ImagineArt's flagship text-to-image model. Takes a prompt and an aspect ratio, no input images.",
  },
  {
    id: `${MODEL_PREFIX}imagineart-2.0-edit`,
    displayName: "ImagineArt 2.0 Edit",
    description:
      "Edits one to three reference images from public https URLs using a text prompt.",
  },
];

interface Generation {
  id: string;
  status: "pending" | "processing" | "completed" | "failed";
  images?: Array<{ url?: string }>;
  error?: string;
}

export interface ImagineArtImageProviderOptions {
  baseUrl?: string;
  /** Delay between status polls. The API docs suggest about 3s for images. */
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ImagineArtImageProvider implements ImageProvider {
  readonly name = "imagineart";
  readonly models = IMAGINEART_IMAGE_MODELS;
  private apiKey: string;
  private baseUrl: string;
  private pollIntervalMs: number;
  private maxPollAttempts: number;

  constructor(apiKey: string, options: ImagineArtImageProviderOptions = {}) {
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.pollIntervalMs = options.pollIntervalMs ?? 3000;
    this.maxPollAttempts = options.maxPollAttempts ?? 200;
  }

  async generate(params: ImageGenerateParams): Promise<GeneratedImage> {
    const model = params.model.startsWith(MODEL_PREFIX)
      ? params.model.slice(MODEL_PREFIX.length)
      : "";
    if (!this.models.some((candidate) => candidate.id === params.model)) {
      throw new GenerationError(
        this.name,
        "model_not_found",
        `Unknown ImagineArt image model: ${params.model}`,
      );
    }
    if (
      params.aspectRatio &&
      !(ASPECT_RATIOS as readonly string[]).includes(params.aspectRatio)
    ) {
      throw new GenerationError(
        this.name,
        "invalid_params",
        `ImagineArt aspect ratios: ${ASPECT_RATIOS.join(", ")}; not ${params.aspectRatio}`,
      );
    }

    const inputImages = params.inputImages ?? [];
    if (model === "imagineart-2.0" && inputImages.length > 0) {
      throw new GenerationError(
        this.name,
        "invalid_params",
        "ImagineArt 2.0 is text-to-image only. Use imagineart/imagineart-2.0-edit for reference images.",
      );
    }
    if (model === "imagineart-2.0-edit") {
      if (inputImages.length === 0 || inputImages.length > 3) {
        throw new GenerationError(
          this.name,
          "invalid_params",
          "ImagineArt 2.0 Edit needs one to three reference images.",
        );
      }
      if (inputImages.some((url) => !url.startsWith("https://"))) {
        throw new GenerationError(
          this.name,
          "invalid_params",
          "ImagineArt 2.0 Edit takes reference images as public https URLs.",
        );
      }
    }

    const submitted = await this.request<Generation>("/image/generate", {
      method: "POST",
      body: JSON.stringify({
        model,
        input: {
          prompt: params.prompt,
          ...(params.aspectRatio
            ? { aspect_ratio: params.aspectRatio }
            : {}),
          ...(inputImages.length > 0 ? { image_urls: inputImages } : {}),
        },
      }),
    });

    const completed = await this.poll(submitted.id);
    const imageUrl = completed.images?.[0]?.url;
    if (!imageUrl) {
      throw new GenerationError(
        this.name,
        "no_output",
        "ImagineArt completed without an image URL",
      );
    }

    // Output URLs are signed and temporary, so download the image now and
    // return it inline, the same way the OpenAI provider does.
    const response = await fetch(imageUrl);
    if (!response.ok) {
      throw new GenerationError(
        this.name,
        "api_error",
        `ImagineArt image download failed with HTTP ${response.status}`,
      );
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const metadata = await sharp(bytes).metadata();
    if (!metadata.width || !metadata.height || !metadata.format) {
      throw new GenerationError(
        this.name,
        "no_output",
        "ImagineArt returned image data without dimensions",
      );
    }
    const mimeType =
      metadata.format === "jpg" ? "image/jpeg" : `image/${metadata.format}`;
    return {
      url: `data:${mimeType};base64,${bytes.toString("base64")}`,
      mimeType,
      width: metadata.width,
      height: metadata.height,
    };
  }

  private async poll(id: string): Promise<Generation> {
    for (let attempt = 0; attempt < this.maxPollAttempts; attempt++) {
      if (attempt > 0) {
        await sleep(this.pollIntervalMs);
      }
      const generation = await this.request<Generation>(
        `/generations/${encodeURIComponent(id)}/status`,
        { method: "GET" },
      );
      if (generation.status === "completed") {
        return generation;
      }
      if (generation.status === "failed") {
        throw new GenerationError(
          this.name,
          "api_error",
          generation.error ?? "ImagineArt image generation failed",
        );
      }
    }
    throw new GenerationError(
      this.name,
      "timeout",
      `ImagineArt generation ${id} did not finish in time`,
    );
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    const payload = (await response.json().catch(() => null)) as {
      data?: T;
      error?: { message?: string } | string;
      message?: string;
    } | null;
    if (!response.ok || !payload?.data) {
      const message =
        (typeof payload?.error === "object"
          ? payload.error?.message
          : payload?.error) ??
        payload?.message ??
        "Unknown error";
      throw new GenerationError(
        this.name,
        "api_error",
        `ImagineArt API error ${response.status}: ${message}`,
      );
    }
    return payload.data;
  }
}
