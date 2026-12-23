import type {
  GeneratedVideo,
  VideoGenerateParams,
  VideoModelInfo,
  VideoProvider,
} from "../types.js";
import { GenerationError } from "../utils.js";
import {
  type FetchLike,
  WANYOU_DEFAULT_BASE_URL,
  WANYOU_PROVIDER_NAME,
  buildWanYouUrl,
  isRecord,
  mapWanYouApiError,
  normalizeWanYouBaseUrl,
  redactSensitiveValue,
  requireWanYouApiKey,
  sanitizeMessage,
} from "./wanyou-client.js";

const MODEL_PREFIX = "wanyou/";
const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_MAX_WAIT_MS = 300_000;
const REQUEST_TIMEOUT_MS = 60_000;

type WanYouVideoProtocol = "async-video-videos" | "async-video-generations";
type WanYouDurationKey = "duration" | "seconds" | "duration_seconds";

interface WanYouVideoModelSpec {
  apiModel: string;
  protocol: WanYouVideoProtocol;
  durationKey: WanYouDurationKey;
  minSeconds: number;
  maxSeconds: number;
  defaultSeconds: number;
  allowedResolutions: readonly ("480p" | "720p" | "1080p")[];
  defaultResolution: "480p" | "720p" | "1080p";
  allowedRatios: readonly string[];
  info: VideoModelInfo;
}

const WANYOU_VIDEO_SPECS: readonly WanYouVideoModelSpec[] = [
  {
    apiModel: "seedance-2.5-flash",
    protocol: "async-video-videos",
    durationKey: "duration",
    minSeconds: 4,
    maxSeconds: 30,
    defaultSeconds: 5,
    allowedResolutions: ["480p", "720p"],
    defaultResolution: "720p",
    allowedRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    info: {
      id: `${MODEL_PREFIX}seedance-2.5-flash`,
      displayName: "Seedance 2.5 Flash (WanYou)",
      description:
        "ByteDance Seedance 2.5 Flash video generation (4–30s, up to 720p, up to 10 reference images) via WanYou (lxmone.xyz).",
      capabilities: {
        textToVideo: true,
        imageToVideo: true,
        videoToVideo: true,
        audio: false,
      },
      limits: {
        maxDuration: 30,
        maxResolution: "720p",
        maxInputImages: 10,
      },
    },
  },
  {
    apiModel: "seedance-2.0",
    protocol: "async-video-videos",
    durationKey: "duration",
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
    allowedResolutions: ["480p", "720p", "1080p"],
    defaultResolution: "720p",
    allowedRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    info: {
      id: `${MODEL_PREFIX}seedance-2.0`,
      displayName: "Seedance 2.0 (WanYou)",
      description:
        "ByteDance Seedance 2.0 video generation (4–15s, up to 1080p, up to 9 reference images) via WanYou (lxmone.xyz).",
      capabilities: {
        textToVideo: true,
        imageToVideo: true,
        videoToVideo: true,
        audio: false,
      },
      limits: {
        maxDuration: 15,
        maxResolution: "1080p",
        maxInputImages: 9,
      },
    },
  },
  {
    apiModel: "kling-4.0-flash",
    protocol: "async-video-videos",
    durationKey: "duration",
    minSeconds: 4,
    maxSeconds: 10,
    defaultSeconds: 5,
    allowedResolutions: ["720p"],
    defaultResolution: "720p",
    allowedRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
    info: {
      id: `${MODEL_PREFIX}kling-4.0-flash`,
      displayName: "Kling 4.0 Flash (WanYou)",
      description:
        "Kuaishou Kling 4.0 Flash video generation (4–10s, 720p, up to 10 reference images) via WanYou (lxmone.xyz).",
      capabilities: {
        textToVideo: true,
        imageToVideo: true,
        videoToVideo: false,
        audio: false,
      },
      limits: {
        maxDuration: 10,
        maxResolution: "720p",
        maxInputImages: 10,
      },
    },
  },
  {
    apiModel: "wan3.0-video",
    protocol: "async-video-videos",
    durationKey: "duration",
    minSeconds: 4,
    maxSeconds: 30,
    defaultSeconds: 5,
    allowedResolutions: ["480p", "720p", "1080p"],
    defaultResolution: "720p",
    allowedRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
    info: {
      id: `${MODEL_PREFIX}wan3.0-video`,
      displayName: "Wan 3.0 Video (WanYou)",
      description:
        "Alibaba Wan 3.0 video generation (4–30s, up to 1080p, up to 10 reference images) via WanYou (lxmone.xyz).",
      capabilities: {
        textToVideo: true,
        imageToVideo: true,
        videoToVideo: true,
        audio: false,
      },
      limits: {
        maxDuration: 30,
        maxResolution: "1080p",
        maxInputImages: 10,
      },
    },
  },
  {
    apiModel: "minimax-h3-8s",
    protocol: "async-video-videos",
    durationKey: "seconds",
    minSeconds: 2,
    maxSeconds: 8,
    defaultSeconds: 8,
    allowedResolutions: ["480p", "720p", "1080p"],
    defaultResolution: "720p",
    allowedRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    info: {
      id: `${MODEL_PREFIX}minimax-h3-8s`,
      displayName: "MiniMax H3 8s (WanYou)",
      description:
        "MiniMax H3 8s video generation (2–8s, up to 1080p, up to 8 reference images) via WanYou (lxmone.xyz).",
      capabilities: {
        textToVideo: true,
        imageToVideo: true,
        videoToVideo: true,
        audio: false,
      },
      limits: {
        maxDuration: 8,
        maxResolution: "1080p",
        maxInputImages: 8,
      },
    },
  },
  {
    apiModel: "pixverse-v7",
    protocol: "async-video-videos",
    durationKey: "duration",
    minSeconds: 4,
    maxSeconds: 60,
    defaultSeconds: 5,
    allowedResolutions: ["480p", "720p", "1080p"],
    defaultResolution: "720p",
    allowedRatios: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"],
    info: {
      id: `${MODEL_PREFIX}pixverse-v7`,
      displayName: "PixVerse v7 (WanYou)",
      description:
        "PixVerse v7 video generation with optional native audio (4–60s, up to 1080p) via WanYou (lxmone.xyz).",
      capabilities: {
        textToVideo: true,
        imageToVideo: true,
        videoToVideo: true,
        audio: true,
      },
      limits: {
        maxDuration: 60,
        maxResolution: "1080p",
        maxInputImages: 30,
      },
    },
  },
  {
    apiModel: "seedance-2-5-hc",
    protocol: "async-video-generations",
    durationKey: "duration_seconds",
    minSeconds: 1,
    maxSeconds: 30,
    defaultSeconds: 5,
    allowedResolutions: ["480p", "720p"],
    defaultResolution: "480p",
    allowedRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    info: {
      id: `${MODEL_PREFIX}seedance-2-5-hc`,
      displayName: "Seedance 2.5 HC (WanYou)",
      description:
        "Seedance 2.5 high-concurrency video generation (1–30s, Protocol B) via WanYou (lxmone.xyz).",
      capabilities: {
        textToVideo: true,
        imageToVideo: true,
        videoToVideo: true,
        audio: true,
      },
      limits: {
        maxDuration: 30,
        maxResolution: "720p",
        maxInputImages: 10,
      },
    },
  },
];

export const WANYOU_VIDEO_MODELS: readonly VideoModelInfo[] =
  WANYOU_VIDEO_SPECS.map((spec) => spec.info);

const SPEC_BY_MODEL_ID = new Map<string, WanYouVideoModelSpec>(
  WANYOU_VIDEO_SPECS.map((spec) => [spec.info.id, spec]),
);

const PENDING_STATUSES = new Set([
  "queued",
  "pending",
  "processing",
  "in_progress",
  "running",
]);
const COMPLETED_STATUSES = new Set(["completed", "succeeded"]);
const FAILED_STATUSES = new Set(["failed", "error"]);
const CANCELLED_STATUSES = new Set(["cancelled", "canceled"]);

export interface WanYouVideoProviderOptions {
  fetch?: FetchLike;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
}

export class WanYouVideoProvider implements VideoProvider {
  readonly name = WANYOU_PROVIDER_NAME;
  readonly models = WANYOU_VIDEO_MODELS;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly pollIntervalMs: number;
  private readonly maxWaitMs: number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    apiKey: string,
    baseUrl = WANYOU_DEFAULT_BASE_URL,
    options: WanYouVideoProviderOptions = {},
  ) {
    this.apiKey = requireWanYouApiKey(apiKey);
    this.baseUrl = normalizeWanYouBaseUrl(baseUrl);
    this.fetchFn = options.fetch ?? fetch;
    this.pollIntervalMs = positiveInteger(
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      "pollIntervalMs",
    );
    this.maxWaitMs = positiveInteger(
      options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
      "maxWaitMs",
    );
    this.sleep =
      options.sleep ??
      ((milliseconds) =>
        new Promise((resolve) => {
          setTimeout(resolve, milliseconds);
        }));
    this.now = options.now ?? Date.now;
  }

  async generate(params: VideoGenerateParams): Promise<GeneratedVideo> {
    const built = buildCreateRequest(params);
    const endpoint =
      built.spec.protocol === "async-video-generations"
        ? "/v1/videos/generations"
        : "/v1/videos";

    // Never retry POST task submission on network/timeout errors to avoid double-billing.
    const createResponse = await this.requestJson(endpoint, {
      method: "POST",
      body: JSON.stringify(built.payload),
    });
    const taskId = extractTaskId(createResponse);

    return this.pollUntilComplete(taskId, {
      duration: built.duration,
      resolution: built.resolution,
      aspectRatio: built.aspectRatio,
    });
  }

  private async pollUntilComplete(
    taskId: string,
    request: {
      duration: number;
      resolution: "480p" | "720p" | "1080p";
      aspectRatio: string;
    },
  ): Promise<GeneratedVideo> {
    const deadline = this.now() + this.maxWaitMs;

    while (this.now() < deadline) {
      const response = await this.requestJson(
        `/v1/videos/${encodeURIComponent(taskId)}`,
        { method: "GET" },
      );
      const task = unwrapTask(response);
      const status = readStatus(task);

      if (COMPLETED_STATUSES.has(status)) {
        const outputUrl =
          extractVideoUrl(task) ?? (await this.resolveContentUrl(taskId));
        const duration =
          readOptionalPositiveNumber(task.duration ?? task.seconds) ??
          request.duration;
        const { width, height } = estimateDimensions(
          request.resolution,
          request.aspectRatio,
        );
        return {
          url: outputUrl,
          mimeType: "video/mp4",
          width,
          height,
          durationSeconds: Math.round(duration),
        };
      }

      if (status === "unverified") {
        throw new GenerationError(
          this.name,
          "task_unverified",
          `WanYou video task ${sanitizeMessage(taskId)} is pending manual verification; do not resubmit automatically`,
        );
      }

      if (FAILED_STATUSES.has(status)) {
        const errorObj = isRecord(task.error) ? task.error : undefined;
        const code =
          typeof errorObj?.code === "string"
            ? sanitizeMessage(errorObj.code)
            : "task_failed";
        const rawDetail =
          typeof errorObj?.message === "string"
            ? errorObj.message
            : typeof task.message === "string"
              ? task.message
              : "WanYou video generation failed";
        throw new GenerationError(
          this.name,
          code,
          redactSensitiveValue(sanitizeMessage(rawDetail), this.apiKey),
        );
      }

      if (CANCELLED_STATUSES.has(status)) {
        throw new GenerationError(
          this.name,
          "cancelled",
          "WanYou video generation was cancelled",
        );
      }

      if (!PENDING_STATUSES.has(status)) {
        throw new GenerationError(
          this.name,
          "malformed_response",
          `WanYou returned an unknown task status: ${sanitizeMessage(status)}`,
        );
      }

      await this.sleep(this.pollIntervalMs);
    }

    throw new GenerationError(
      this.name,
      "timeout",
      `WanYou video generation timed out after ${Math.round(this.maxWaitMs / 1000)}s (task ${sanitizeMessage(taskId)})`,
    );
  }

  private async resolveContentUrl(taskId: string): Promise<string> {
    const contentUrl = buildWanYouUrl(
      this.baseUrl,
      `/v1/videos/${encodeURIComponent(taskId)}/content`,
    );

    let response: Response;
    try {
      response = await this.fetchFn(contentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const detail =
        error instanceof Error && error.name === "TimeoutError"
          ? "content request timed out"
          : "content request failed";
      throw new GenerationError(this.name, "network_error", `WanYou ${detail}`);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location")?.trim();
      if (location) {
        validateOutputUrl(location);
        return location;
      }
    }

    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      throw mapWanYouApiError(response.status, errorBody, this.apiKey);
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const body = await response.json().catch(() => null);
      const url = isRecord(body)
        ? extractVideoUrl(unwrapTask(body))
        : undefined;
      if (url) return url;
      throw new GenerationError(
        this.name,
        "malformed_response",
        "WanYou content endpoint returned JSON without a video URL",
      );
    }

    const mimeType = contentType.split(";")[0]?.trim() || "video/mp4";
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength === 0) {
      throw new GenerationError(
        this.name,
        "no_output",
        "WanYou returned an empty video payload",
      );
    }
    return `data:${mimeType};base64,${buffer.toString("base64")}`;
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
          ...(init.method === "POST"
            ? { "Content-Type": "application/json" }
            : {}),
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

function buildCreateRequest(params: VideoGenerateParams) {
  const spec = SPEC_BY_MODEL_ID.get(params.model);
  if (!spec) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "model_not_found",
      `Unknown WanYou video model: ${params.model}`,
    );
  }

  const prompt = params.prompt.trim();
  if (!prompt) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "invalid_input",
      "WanYou video prompt cannot be empty",
    );
  }

  const duration = params.duration ?? spec.defaultSeconds;
  if (
    !Number.isInteger(duration) ||
    duration < spec.minSeconds ||
    duration > spec.maxSeconds
  ) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "invalid_input",
      `WanYou model ${spec.apiModel} requires an integer duration from ${spec.minSeconds} through ${spec.maxSeconds} seconds`,
    );
  }

  const resolution = params.resolution ?? spec.defaultResolution;
  if (!spec.allowedResolutions.includes(resolution)) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "invalid_input",
      `WanYou model ${spec.apiModel} does not support resolution ${sanitizeMessage(String(resolution))}`,
    );
  }

  const aspectRatio = params.aspectRatio ?? "16:9";
  if (!spec.allowedRatios.includes(aspectRatio)) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "invalid_input",
      `WanYou model ${spec.apiModel} does not support aspect ratio ${sanitizeMessage(aspectRatio)}`,
    );
  }

  if (params.enableAudio === true && !spec.info.capabilities.audio) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "unsupported_input",
      `WanYou model ${spec.apiModel} does not support audio generation`,
    );
  }

  if (params.inputVideo && !spec.info.capabilities.videoToVideo) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "unsupported_input",
      `WanYou model ${spec.apiModel} does not support reference video input`,
    );
  }

  const images = params.inputImages ?? [];
  if (images.length > spec.info.limits.maxInputImages) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "invalid_input",
      `WanYou model ${spec.apiModel} accepts at most ${spec.info.limits.maxInputImages} reference images`,
    );
  }
  images.forEach(validateMediaReference);
  if (params.inputVideo) {
    validateMediaReference(params.inputVideo);
  }

  const payload: Record<string, unknown> = {
    model: spec.apiModel,
    prompt,
    [spec.durationKey]: duration,
    resolution,
    aspect_ratio: aspectRatio,
  };

  if (images.length > 0) {
    payload.reference_images = images;
  }
  if (params.inputVideo) {
    payload.reference_videos = [params.inputVideo];
  }
  if (params.enableAudio === true && spec.info.capabilities.audio) {
    payload.generate_audio = true;
  }

  return {
    spec,
    duration,
    resolution,
    aspectRatio,
    payload,
  };
}

function unwrapTask(
  response: Record<string, unknown>,
): Record<string, unknown> {
  if (isRecord(response.task)) return response.task;
  if (isRecord(response.data)) return response.data;
  return response;
}

function extractTaskId(response: Record<string, unknown>): string {
  const target = unwrapTask(response);
  for (const field of ["id", "task_id", "request_id"] as const) {
    const candidate = target[field] ?? response[field];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  throw new GenerationError(
    WANYOU_PROVIDER_NAME,
    "malformed_response",
    "WanYou create response is missing task ID (id / task_id / request_id)",
  );
}

function readStatus(task: Record<string, unknown>): string {
  if (typeof task.status !== "string" || !task.status.trim()) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "malformed_response",
      "WanYou status response is missing status",
    );
  }
  return task.status.trim().toLowerCase();
}

function extractVideoUrl(task: Record<string, unknown>): string | undefined {
  const candidates: unknown[] = [
    task.video_url,
    task.url,
    isRecord(task.content) ? task.content.url : undefined,
    isRecord(task.output) ? task.output.url : undefined,
    isRecord(task.output) ? task.output.video_url : undefined,
    isRecord(task.result) ? task.result.url : undefined,
    isRecord(task.result) ? task.result.video_url : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      const value = candidate.trim();
      validateOutputUrl(value);
      return value;
    }
  }
  return undefined;
}

function validateMediaReference(value: string): void {
  if (/^data:(image|video)\/[a-z0-9.+-]+;base64,/i.test(value)) return;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return;
  } catch {
    // Fall through to error below.
  }
  throw new GenerationError(
    WANYOU_PROVIDER_NAME,
    "invalid_input",
    "WanYou media inputs must be public HTTP(S) URLs or base64 data URIs",
  );
}

function validateOutputUrl(value: string): void {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return;
  } catch {
    // Fall through to error below.
  }
  throw new GenerationError(
    WANYOU_PROVIDER_NAME,
    "malformed_response",
    "WanYou returned an invalid video URL",
  );
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "invalid_config",
      `${name} must be positive`,
    );
  }
  return value;
}

function readOptionalPositiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function estimateDimensions(
  resolution: "480p" | "720p" | "1080p",
  aspectRatio: string,
): { width: number; height: number } {
  const shortSide =
    resolution === "1080p" ? 1_080 : resolution === "480p" ? 480 : 720;
  const [widthPart, heightPart] = aspectRatio.split(":").map(Number);
  if (!widthPart || !heightPart) return { width: shortSide, height: shortSide };
  const ratio = widthPart / heightPart;
  if (ratio >= 1) {
    return { width: Math.round(shortSide * ratio), height: shortSide };
  }
  return { width: shortSide, height: Math.round(shortSide / ratio) };
}
