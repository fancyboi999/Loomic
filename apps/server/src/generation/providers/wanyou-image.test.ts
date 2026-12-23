import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadServerEnv } from "../../config/env.js";
import { GenerationError } from "../utils.js";
import { registerAllProviders } from "./register-all.js";
import {
  clearProviders,
  getAvailableImageModels,
  getAvailableVideoModels,
} from "./registry.js";
import {
  WANYOU_DEFAULT_BASE_URL,
  fetchWanYouModelCatalog,
  normalizeWanYouBaseUrl,
} from "./wanyou-client.js";
import { WANYOU_IMAGE_MODELS, WanYouImageProvider } from "./wanyou-image.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("WanYouImageProvider", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
  });

  afterEach(() => {
    clearProviders();
  });

  it("exposes verified WanYou image models and generates via /v1/images/generations", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: [{ url: "https://cdn.example/generated.png" }],
      }),
    );

    const provider = new WanYouImageProvider("wy-secret", undefined, {
      fetch: fetchMock as typeof fetch,
    });
    expect(provider.models.map((m) => m.id)).toEqual(
      WANYOU_IMAGE_MODELS.map((m) => m.id),
    );

    const result = await provider.generate({
      model: "wanyou/gpt-image-2.6-flare",
      prompt: "A warm lantern in rain",
      aspectRatio: "16:9",
      quality: "hd",
    });

    expect(result).toEqual({
      url: "https://cdn.example/generated.png",
      mimeType: "image/png",
      width: 1920,
      height: 1080,
    });

    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe(
      `${WANYOU_DEFAULT_BASE_URL}/v1/images/generations`,
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer wy-secret",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body as string)).toEqual({
      model: "gpt-image-2.6-flare",
      prompt: "A warm lantern in rain",
      size: "1920x1080",
      n: 1,
      response_format: "url",
    });
  });

  it("handles base64 responses and strips trailing /v1 from configured baseUrl", async () => {
    const png = await sharp({
      create: { width: 32, height: 24, channels: 4, background: "blue" },
    })
      .png()
      .toBuffer();

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: [{ b64_json: png.toString("base64") }],
      }),
    );

    const provider = new WanYouImageProvider(
      "wy-secret",
      "https://lxmone.xyz/v1/",
      { fetch: fetchMock as typeof fetch },
    );

    const result = await provider.generate({
      model: "wanyou/seedream-5.5",
      prompt: "Blue canvas",
    });

    const [url] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe("https://lxmone.xyz/v1/images/generations");
    expect(result).toEqual({
      url: `data:image/png;base64,${png.toString("base64")}`,
      mimeType: "image/png",
      width: 32,
      height: 24,
    });
  });

  it("uses multipart /v1/images/edits when reference images are supplied", async () => {
    const png = await sharp({
      create: { width: 16, height: 16, channels: 4, background: "green" },
    })
      .png()
      .toBuffer();

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: [{ url: "https://cdn.example/edited.png" }],
      }),
    );

    const provider = new WanYouImageProvider("wy-secret", undefined, {
      fetch: fetchMock as typeof fetch,
    });

    const result = await provider.generate({
      model: "wanyou/nano-banana-3",
      prompt: "Add dramatic rim light",
      quality: "standard",
      inputImages: [`data:image/png;base64,${png.toString("base64")}`],
    });

    expect(result.url).toBe("https://cdn.example/edited.png");
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe(`${WANYOU_DEFAULT_BASE_URL}/v1/images/edits`);
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect(form.get("model")).toBe("nano-banana-3");
    expect(form.get("prompt")).toBe("Add dramatic rim light");
    expect(form.get("size")).toBe("1024x1024");
    expect(form.getAll("image")).toHaveLength(1);
  });

  it("redacts API keys from error responses and rejects unknown models", async () => {
    const provider = new WanYouImageProvider("super-secret-key", undefined, {
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      provider.generate({ model: "wanyou/does-not-exist", prompt: "test" }),
    ).rejects.toMatchObject({ code: "model_not_found" });
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: "invalid_api_key",
            message: "Rejected token super-secret-key",
          },
        },
        401,
      ),
    );

    await expect(
      provider.generate({
        model: "wanyou/gpt-image-2.6-sunburst",
        prompt: "test",
      }),
    ).rejects.toMatchObject({
      provider: "wanyou",
      code: "invalid_api_key",
      message: "Rejected token [redacted]",
    });
  });

  it("fetches and filters live available models from /api/v1/docs/model-catalog", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: {
          models: [
            {
              name: "gpt-image-2.6-flare",
              purpose: "image",
              available: true,
              protocol_id: "openai-images",
            },
            {
              name: "seedance-2.5-flash",
              purpose: "video",
              available: true,
              protocol_id: "async-video-videos",
            },
            {
              name: "offline-model",
              purpose: "video",
              available: false,
              protocol_id: "async-video-videos",
            },
          ],
        },
      }),
    );

    const models = await fetchWanYouModelCatalog({
      baseUrl: "https://lxmone.xyz/v1",
      purpose: "video",
      fetch: fetchMock as typeof fetch,
    });

    expect(models).toHaveLength(1);
    expect(models[0]?.name).toBe("seedance-2.5-flash");
    const [url] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe("https://lxmone.xyz/api/v1/docs/model-catalog");
  });

  it("validates base URL normalization and stays strictly opt-in in registerAllProviders", () => {
    expect(normalizeWanYouBaseUrl("https://lxmone.xyz/v1/")).toBe(
      "https://lxmone.xyz",
    );
    expect(() => normalizeWanYouBaseUrl("ftp://lxmone.xyz")).toThrow(
      GenerationError,
    );

    clearProviders();
    const envWithoutWanYou = loadServerEnv({}, {});
    registerAllProviders(envWithoutWanYou);
    expect(getAvailableImageModels().some((m) => m.provider === "wanyou")).toBe(
      false,
    );
    expect(getAvailableVideoModels().some((m) => m.provider === "wanyou")).toBe(
      false,
    );

    const envWithWanYou = loadServerEnv(
      {},
      { WANYOU_API_KEY: "test-wy-key", WANYOU_API_BASE: "https://lxmone.xyz" },
    );
    registerAllProviders(envWithWanYou);
    expect(getAvailableImageModels().some((m) => m.provider === "wanyou")).toBe(
      true,
    );
    expect(getAvailableVideoModels().some((m) => m.provider === "wanyou")).toBe(
      true,
    );
  });
});
