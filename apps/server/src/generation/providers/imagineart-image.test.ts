import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ImagineArtImageProvider } from "./imagineart-image.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function pngBytes(): Promise<Buffer> {
  return sharp({
    create: { width: 32, height: 18, channels: 4, background: "red" },
  })
    .png()
    .toBuffer();
}

describe("ImagineArtImageProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("submits, polls and returns the downloaded image inline", async () => {
    const png = await pngBytes();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { status: "success", data: { id: "gen-1", status: "pending" } },
          202,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          status: "success",
          data: { id: "gen-1", status: "processing" },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          status: "success",
          data: {
            id: "gen-1",
            status: "completed",
            images: [{ url: "https://cdn.example.com/out.png" }],
          },
        }),
      )
      .mockResolvedValueOnce(new Response(new Uint8Array(png)));
    vi.stubGlobal("fetch", fetchMock);

    const provider = new ImagineArtImageProvider("test-key", {
      pollIntervalMs: 0,
    });
    expect(provider.models.map((model) => model.id)).toEqual([
      "imagineart/imagineart-2.0",
      "imagineart/imagineart-2.0-edit",
    ]);

    const result = await provider.generate({
      model: "imagineart/imagineart-2.0",
      prompt: "A red square",
      aspectRatio: "16:9",
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://api.imagine.art/v1/image/generate",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer test-key",
        }),
        body: JSON.stringify({
          model: "imagineart-2.0",
          input: { prompt: "A red square", aspect_ratio: "16:9" },
        }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://api.imagine.art/v1/generations/gen-1/status",
      expect.objectContaining({ method: "GET" }),
    );
    expect(result).toEqual({
      url: `data:image/png;base64,${png.toString("base64")}`,
      mimeType: "image/png",
      width: 32,
      height: 18,
    });
  });

  it("sends reference image URLs to the edit model", async () => {
    const png = await pngBytes();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { status: "success", data: { id: "gen-2", status: "pending" } },
          202,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          status: "success",
          data: {
            id: "gen-2",
            status: "completed",
            images: [{ url: "https://cdn.example.com/edit.png" }],
          },
        }),
      )
      .mockResolvedValueOnce(new Response(new Uint8Array(png)));
    vi.stubGlobal("fetch", fetchMock);

    const provider = new ImagineArtImageProvider("test-key", {
      pollIntervalMs: 0,
    });
    await provider.generate({
      model: "imagineart/imagineart-2.0-edit",
      prompt: "Make it blue",
      inputImages: ["https://example.com/ref.png"],
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://api.imagine.art/v1/image/generate",
      expect.objectContaining({
        body: JSON.stringify({
          model: "imagineart-2.0-edit",
          input: {
            prompt: "Make it blue",
            image_urls: ["https://example.com/ref.png"],
          },
        }),
      }),
    );
  });

  it("rejects bad input before calling the API", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new ImagineArtImageProvider("test-key");

    await expect(
      provider.generate({ model: "imagineart/other", prompt: "test" }),
    ).rejects.toMatchObject({ code: "model_not_found" });
    await expect(
      provider.generate({
        model: "imagineart/imagineart-2.0",
        prompt: "test",
        aspectRatio: "7:5",
      }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await expect(
      provider.generate({
        model: "imagineart/imagineart-2.0",
        prompt: "test",
        inputImages: ["https://example.com/ref.png"],
      }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await expect(
      provider.generate({
        model: "imagineart/imagineart-2.0-edit",
        prompt: "test",
        inputImages: ["data:image/png;base64,AAAA"],
      }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces a failed generation", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { status: "success", data: { id: "gen-3", status: "pending" } },
          202,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          status: "success",
          data: { id: "gen-3", status: "failed", error: "content blocked" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const provider = new ImagineArtImageProvider("test-key", {
      pollIntervalMs: 0,
    });
    await expect(
      provider.generate({
        model: "imagineart/imagineart-2.0",
        prompt: "test",
      }),
    ).rejects.toThrow("content blocked");
  });
});
