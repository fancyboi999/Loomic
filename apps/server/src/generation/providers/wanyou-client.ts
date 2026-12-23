import { GenerationError } from "../utils.js";

export const WANYOU_PROVIDER_NAME = "wanyou";
export const WANYOU_DEFAULT_BASE_URL = "https://lxmone.xyz";
export const WANYOU_CATALOG_PATH = "/api/v1/docs/model-catalog";

export type FetchLike = typeof fetch;

export interface WanYouCatalogCapabilities {
  resolutions?: string[];
  min_seconds?: number;
  max_seconds?: number;
  fixed_seconds?: number[];
  aspect_ratios?: string[];
  reference_images?: boolean;
  reference_videos?: boolean;
  reference_audios?: boolean;
  audio_output?: boolean;
  max_reference_images?: number;
  max_reference_videos?: number;
  max_reference_audios?: number;
}

export interface WanYouCatalogModel {
  name: string;
  description?: string;
  description_en?: string;
  family?: string;
  purpose?: "video" | "image" | "language" | "audio" | string;
  billing_mode?: string;
  available: boolean;
  protocol_id?: string;
  capabilities?: WanYouCatalogCapabilities;
}

type WanYouErrorEnvelope = {
  error?: {
    code?: unknown;
    type?: unknown;
    message?: unknown;
  };
  message?: unknown;
  msg?: unknown;
  request_id?: unknown;
};

/**
 * Normalizes the WanYou API origin/base URL so callers can configure either
 * `https://lxmone.xyz` or `https://lxmone.xyz/v1` without duplicating `/v1`.
 */
export function normalizeWanYouBaseUrl(
  value: string = WANYOU_DEFAULT_BASE_URL,
): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "invalid_config",
      "WanYou base URL is invalid",
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "invalid_config",
      "WanYou base URL must use HTTP or HTTPS",
    );
  }
  parsed.search = "";
  parsed.hash = "";
  let normalized = parsed.toString().replace(/\/+$/, "");
  if (normalized.endsWith("/v1")) {
    normalized = normalized.slice(0, -3);
  }
  return normalized;
}

export function buildWanYouUrl(baseUrl: string, path: string): URL {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return new URL(`${baseUrl}${normalizedPath}`);
}

export function requireWanYouApiKey(apiKey: string): string {
  const normalized = apiKey.trim();
  if (!normalized) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "invalid_config",
      "WanYou API key is required",
    );
  }
  return normalized;
}

export function redactSensitiveValue(
  value: string,
  sensitiveValue: string,
): string {
  return sensitiveValue
    ? value.replaceAll(sensitiveValue, "[redacted]")
    : value;
}

export function sanitizeMessage(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").slice(0, 300);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mapWanYouApiError(
  status: number,
  body: unknown,
  sensitiveValue: string,
): GenerationError {
  const envelope = isRecord(body) ? (body as WanYouErrorEnvelope) : undefined;
  const apiCode =
    typeof envelope?.error?.code === "string"
      ? sanitizeMessage(envelope.error.code)
      : typeof envelope?.error?.type === "string"
        ? sanitizeMessage(envelope.error.type)
        : undefined;
  const rawMessage =
    typeof envelope?.error?.message === "string"
      ? envelope.error.message
      : typeof envelope?.message === "string"
        ? envelope.message
        : typeof envelope?.msg === "string"
          ? envelope.msg
          : undefined;
  const apiMessage = rawMessage
    ? redactSensitiveValue(sanitizeMessage(rawMessage), sensitiveValue)
    : undefined;
  const requestId =
    typeof envelope?.request_id === "string"
      ? sanitizeMessage(envelope.request_id)
      : undefined;

  const code =
    apiCode ??
    (
      {
        400: "bad_request_error",
        401: "authorized_error",
        402: "insufficient_balance_error",
        403: "forbidden_error",
        404: "not_found_error",
        422: "unprocessable_entity_error",
        429: "rate_limit_error",
        500: "server_error",
        503: "service_unavailable",
      } as Record<number, string>
    )[status] ??
    "api_error";

  const detail = apiMessage ?? `WanYou API request failed with HTTP ${status}`;
  const suffix = requestId ? ` (request ${requestId})` : "";
  return new GenerationError(WANYOU_PROVIDER_NAME, code, `${detail}${suffix}`);
}

/**
 * Fetches the live public model catalog from WanYou (`/api/v1/docs/model-catalog`).
 * Returns only currently available models, optionally filtered by purpose.
 */
export async function fetchWanYouModelCatalog(
  options: {
    baseUrl?: string;
    purpose?: "video" | "image" | "language" | "audio";
    fetch?: FetchLike;
    timeoutMs?: number;
  } = {},
): Promise<WanYouCatalogModel[]> {
  const baseUrl = normalizeWanYouBaseUrl(options.baseUrl);
  const fetchFn = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  let response: Response;
  try {
    response = await fetchFn(buildWanYouUrl(baseUrl, WANYOU_CATALOG_PATH), {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const detail =
      error instanceof Error && error.name === "TimeoutError"
        ? "catalog request timed out"
        : "catalog request failed";
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "network_error",
      `WanYou ${detail}`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "malformed_response",
      `WanYou catalog returned invalid JSON (HTTP ${response.status})`,
    );
  }

  if (!response.ok) {
    throw mapWanYouApiError(response.status, body, "");
  }

  const data = isRecord(body) && isRecord(body.data) ? body.data : body;
  const rawModels =
    isRecord(data) && Array.isArray(data.models) ? data.models : null;
  if (!rawModels) {
    throw new GenerationError(
      WANYOU_PROVIDER_NAME,
      "malformed_response",
      "WanYou catalog response is missing models array",
    );
  }

  const models: WanYouCatalogModel[] = [];
  for (const item of rawModels) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) {
      continue;
    }
    if (item.available !== true) {
      continue;
    }
    if (options.purpose && item.purpose !== options.purpose) {
      continue;
    }
    models.push(item as unknown as WanYouCatalogModel);
  }

  return models;
}
