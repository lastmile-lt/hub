import { describe, expect, it, vi } from "vitest";
import {
  ImageUnavailableError,
  describeImages,
  isSupportedImage,
  loadImages,
  type ImageCandidate,
} from "./images.js";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (bytes: number) => {
  const body = new Uint8Array(bytes);
  body.set(PNG);
  return body;
};
const candidate = (id: string, size: number | null = 100): ImageCandidate => ({
  id,
  filename: `${id}.png`,
  contentType: "image/png",
  size,
  message: "m1",
  origin: "trigger",
  locator: { id },
});
const limits = {
  maxImages: 2,
  maxImageBytes: 100,
  maxTotalBytes: 150,
  downloadTimeoutMs: 1_000,
  totalTimeoutMs: 5_000,
};
const context = { executionId: "execution" };

describe("agent images", () => {
  it("offers only png, jpeg, gif and webp", () => {
    expect(isSupportedImage({ filename: "a.png", contentType: "image/png" })).toBe(true);
    expect(isSupportedImage({ filename: "a", contentType: "image/webp; q=1" })).toBe(true);
    expect(isSupportedImage({ filename: "a.jpg", contentType: null })).toBe(true);
    expect(isSupportedImage({ filename: "a.gif", contentType: "application/octet-stream" })).toBe(
      true,
    );
    expect(isSupportedImage({ filename: "a.svg", contentType: "image/svg+xml" })).toBe(false);
    expect(isSupportedImage({ filename: "a.png", contentType: "application/pdf" })).toBe(false);
    expect(isSupportedImage({ filename: "a.heic", contentType: null })).toBe(false);
  });

  it("applies the count, per-image and total caps on declared and actual sizes", async () => {
    const bodies: Record<string, Uint8Array<ArrayBuffer>> = {
      declared: png(10),
      actual: png(101),
      first: png(90),
      total: png(70),
      second: png(50),
      third: png(10),
    };
    const downloaded: string[] = [];
    const { images, report } = await loadImages(
      [
        candidate("declared", 101),
        candidate("actual", 10),
        candidate("first", 90),
        candidate("total", null),
        candidate("second", 50),
        candidate("third", 10),
      ],
      async ({ id }) => {
        downloaded.push(id);
        return new Response(bodies[id] ?? null);
      },
      context,
      limits,
    );
    expect(report.map(({ id, status }) => [id, status])).toEqual([
      ["declared", "skipped_too_large"],
      ["actual", "skipped_too_large"],
      ["first", "loaded"],
      ["total", "skipped_limit"],
      ["second", "loaded"],
      ["third", "skipped_limit"],
    ]);
    expect(downloaded).toEqual(["actual", "first", "total", "second"]);
    expect(images).toEqual([
      { mimeType: "image/png", data: Buffer.from(png(90)).toString("base64") },
      { mimeType: "image/png", data: Buffer.from(png(50)).toString("base64") },
    ]);
  });

  it("reports each failed download with a fixed reason and keeps loading the rest", async () => {
    const { images, report } = await loadImages(
      [
        candidate("thrown"),
        candidate("refused"),
        candidate("http"),
        candidate("text"),
        candidate("ok"),
      ],
      async ({ id }) => {
        if (id === "thrown") throw new Error("https://files.example/secret-signed-url");
        if (id === "refused") throw new ImageUnavailableError("virus_scan_infected");
        if (id === "http") return new Response("no", { status: 403 });
        if (id === "text") return new Response("<html>login</html>");
        return new Response(png(20));
      },
      context,
      { ...limits, maxImages: 5 },
    );
    expect(report.map(({ id, status, reason }) => [id, status, reason])).toEqual([
      ["thrown", "failed", "download_failed"],
      ["refused", "failed", "virus_scan_infected"],
      ["http", "failed", "download_http_403"],
      ["text", "failed", "not_a_supported_image"],
      ["ok", "loaded", undefined],
    ]);
    expect(images).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain("secret-signed-url");
  });

  it("gives up on a download that does not answer in time", async () => {
    const { report } = await loadImages(
      [candidate("slow")],
      () => new Promise<Response>(() => {}),
      context,
      { ...limits, downloadTimeoutMs: 5 },
    );
    expect(report).toEqual([
      {
        id: "slow",
        filename: "slow.png",
        message: "m1",
        status: "failed",
        reason: "download_timeout",
      },
    ]);
  });

  it("aborts a timed-out download so its transfer stops buffering", async () => {
    const signals: AbortSignal[] = [];
    let pulls = 0;
    const { report } = await loadImages(
      [candidate("headers"), candidate("body"), candidate("done")],
      async ({ id }, signal) => {
        signals.push(signal);
        if (id === "headers") return new Promise<Response>(() => {});
        if (id === "done") return new Response(png(10));
        // Like fetch: the body keeps streaming until the signal aborts it.
        const body = new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            pulls += 1;
            await new Promise((resolve) => setTimeout(resolve, 1));
            if (signal.aborted) controller.error(signal.reason);
            else controller.enqueue(new Uint8Array(1));
          },
        });
        return new Response(body);
      },
      context,
      { ...limits, maxImageBytes: Number.MAX_SAFE_INTEGER, downloadTimeoutMs: 20 },
    );
    expect(report.map(({ status, reason }) => [status, reason])).toEqual([
      ["failed", "download_timeout"],
      ["failed", "download_timeout"],
      ["loaded", undefined],
    ]);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, true]);
    const pullsAfterTimeout = pulls;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pulls).toBe(pullsAfterTimeout);
  });

  it("shares one time budget across downloads and stops starting new ones when it runs out", async () => {
    vi.useFakeTimers();
    try {
      const started: string[] = [];
      const loading = loadImages(
        [candidate("a"), candidate("b"), candidate("c")],
        ({ id }) => {
          started.push(id);
          return new Promise<Response>(() => {});
        },
        context,
        { ...limits, maxImages: 5, downloadTimeoutMs: 15, totalTimeoutMs: 20 },
      );
      await vi.advanceTimersByTimeAsync(20);
      const { report } = await loading;
      expect(started).toEqual(["a", "b"]);
      expect(report.map(({ status, reason }) => [status, reason])).toEqual([
        ["failed", "download_timeout"],
        ["failed", "download_timeout"],
        ["failed", "download_timeout"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("describes the images for the agent, including an incomplete listing", () => {
    const text = describeImages(
      [{ id: "F1", filename: "a.png", message: "m1", status: "loaded" }],
      false,
    );
    expect(text).toContain('[{"id":"F1","filename":"a.png","message":"m1","status":"loaded"}]');
    expect(text).toContain("could not list every image");
  });
});
