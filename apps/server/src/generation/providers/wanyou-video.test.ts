import { beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationError } from "../utils.js";
import { WANYOU_DEFAULT_BASE_URL } from "./wanyou-client.js";
import { WanYouVideoProvider } from "./wanyou-video.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("WanYouVideoProvider", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("creates and polls a Protocol A (/v1/videos) task and resolves direct URL", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ id: "vid_123", status: "queued" }))
      .mockResolvedValueOnce(
        jsonResponse({ id: "vid_123", status: "processing" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: "vid_123",
          status: "completed",
          video_url: "https://cdn.example/seedance.mp4",
          duration: 5,
        }),
      );

    let clock = 0;
    const provider = new WanYouVideoProvider("wy-secret", undefined, {
      fetch: fetchMock as typeof fetch,
      pollIntervalMs: 1,
      maxWaitMs: 10,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    const result = await provider.generate({
      model: "wanyou/seedance-2.5-flash",
      prompt: "Raindrops falling on neon pavement",
      duration: 5,
      resolution: "720p",
      aspectRatio: "16:9",
      inputImages: ["https://cdn.example/ref.png"],
    });

    expect(result).toEqual({
      url: "https://cdn.example/seedance.mp4",
      mimeType: "video/mp4",
      width: 1280,
      height: 720,
      durationSeconds: 5,
    });

    const [createUrl, createInit] = fetchMock.mock.calls[0] as [
      URL,
      RequestInit,
    ];
    expect(createUrl.toString()).toBe(`${WANYOU_DEFAULT_BASE_URL}/v1/videos`);
    expect(createInit.method).toBe("POST");
    expect(JSON.parse(createInit.body as string)).toEqual({
      model: "seedance-2.5-flash",
      prompt: "Raindrops falling on neon pavement",
      duration: 5,
      resolution: "720p",
      aspect_ratio: "16:9",
      reference_images: ["https://cdn.example/ref.png"],
    });

    const [pollUrl] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(pollUrl.toString()).toBe(
      `${WANYOU_DEFAULT_BASE_URL}/v1/videos/vid_123`,
    );
  });

  it("routes Protocol B models to POST /v1/videos/generations and downloads via /content redirect", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ task_id: "hc_456" }))
      .mockResolvedValueOnce(
        jsonResponse({ id: "hc_456", status: "completed" }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example/signed-hc.mp4" },
        }),
      );

    const provider = new WanYouVideoProvider(
      "wy-secret",
      "https://lxmone.xyz/v1",
      {
        fetch: fetchMock as typeof fetch,
      },
    );

    const result = await provider.generate({
      model: "wanyou/seedance-2-5-hc",
      prompt: "A paper lantern rising into night clouds",
      duration: 6,
      resolution: "480p",
      enableAudio: true,
    });

    expect(result).toEqual({
      url: "https://cdn.example/signed-hc.mp4",
      mimeType: "video/mp4",
      width: 853,
      height: 480,
      durationSeconds: 6,
    });

    const [createUrl, createInit] = fetchMock.mock.calls[0] as [
      URL,
      RequestInit,
    ];
    expect(createUrl.toString()).toBe(
      "https://lxmone.xyz/v1/videos/generations",
    );
    expect(JSON.parse(createInit.body as string)).toEqual({
      model: "seedance-2-5-hc",
      prompt: "A paper lantern rising into night clouds",
      duration_seconds: 6,
      resolution: "480p",
      aspect_ratio: "16:9",
      generate_audio: true,
    });

    const [contentUrl, contentInit] = fetchMock.mock.calls[2] as [
      URL,
      RequestInit,
    ];
    expect(contentUrl.toString()).toBe(
      "https://lxmone.xyz/v1/videos/hc_456/content",
    );
    expect(contentInit.redirect).toBe("manual");
  });

  it("uses seconds duration key for minimax-h3-8s and falls back to binary /content data URI", async () => {
    const mp4Bytes = Buffer.from("fake-mp4-bytes");
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ request_id: "h3_789" }))
      .mockResolvedValueOnce(
        jsonResponse({ id: "h3_789", status: "succeeded" }),
      )
      .mockResolvedValueOnce(
        new Response(mp4Bytes, {
          status: 200,
          headers: { "content-type": "video/mp4" },
        }),
      );

    const provider = new WanYouVideoProvider("wy-secret", undefined, {
      fetch: fetchMock as typeof fetch,
    });

    const result = await provider.generate({
      model: "wanyou/minimax-h3-8s",
      prompt: "Ocean waves at dusk",
      duration: 8,
    });

    const [, createInit] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(JSON.parse(createInit.body as string)).toMatchObject({
      model: "minimax-h3-8s",
      seconds: 8,
      resolution: "720p",
    });
    expect(result.url).toBe(
      `data:video/mp4;base64,${mp4Bytes.toString("base64")}`,
    );
  });

  it("never retries POST submission on network error to prevent double-billing", async () => {
    fetchMock.mockRejectedValueOnce(new Error("socket hang up"));

    const provider = new WanYouVideoProvider("wy-secret", undefined, {
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      provider.generate({
        model: "wanyou/wan3.0-video",
        prompt: "A mountain sunrise",
      }),
    ).rejects.toMatchObject({ provider: "wanyou", code: "network_error" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops immediately on unverified or failed tasks and redacts secrets", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ id: "unv_1" }))
      .mockResolvedValueOnce(
        jsonResponse({ id: "unv_1", status: "unverified" }),
      );

    const provider = new WanYouVideoProvider("super-secret", undefined, {
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      provider.generate({
        model: "wanyou/kling-4.0-flash",
        prompt: "City skyline timelapse",
      }),
    ).rejects.toMatchObject({
      provider: "wanyou",
      code: "task_unverified",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ id: "fail_2" }))
      .mockResolvedValueOnce(
        jsonResponse({
          id: "fail_2",
          status: "failed",
          error: { code: "content_policy", message: "blocked super-secret" },
        }),
      );

    await expect(
      provider.generate({
        model: "wanyou/kling-4.0-flash",
        prompt: "Test",
      }),
    ).rejects.toMatchObject({
      provider: "wanyou",
      code: "content_policy",
      message: "blocked [redacted]",
    });
  });

  it("validates model capabilities and config before issuing network calls", async () => {
    expect(() => new WanYouVideoProvider(" ")).toThrow(GenerationError);

    const provider = new WanYouVideoProvider("wy-secret", undefined, {
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      provider.generate({
        model: "wanyou/kling-4.0-flash",
        prompt: "Test",
        resolution: "1080p",
      }),
    ).rejects.toThrow("does not support resolution");

    await expect(
      provider.generate({
        model: "wanyou/kling-4.0-flash",
        prompt: "Test",
        inputVideo: "https://cdn.example/clip.mp4",
      }),
    ).rejects.toThrow("reference video");

    await expect(
      provider.generate({
        model: "wanyou/seedance-2.5-flash",
        prompt: "Test",
        enableAudio: true,
      }),
    ).rejects.toThrow("audio generation");

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
