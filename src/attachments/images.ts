import { readBoundedRequestBody } from "../http/request-body.js";
import { reportFailure } from "../failures/index.js";
import type { JsonValue } from "../config/compiler.js";

/** Formats every provider model accepts; anything else is not offered to the agent. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"]);
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

export const IMAGE_LIMITS = {
  maxImages: 5,
  maxImageBytes: 5 * 1024 * 1024,
  maxTotalBytes: 15 * 1024 * 1024,
  downloadTimeoutMs: 20_000,
  /** All downloads share this budget; they run inside the daemon dispatch timeout. */
  totalTimeoutMs: 45_000,
} as const;
export type ImageLimits = { [Key in keyof typeof IMAGE_LIMITS]: number };

/**
 * An image a person posted in the conversation, as metadata. The locator is provider-specific
 * and must never be a download URL: intents are stored, and only Hub downloads the bytes.
 */
export interface ImageCandidate {
  id: string;
  filename: string;
  contentType: string | null;
  size: number | null;
  /** The provider's message id, so the agent can match the image to the conversation. */
  message: string;
  /** `trigger` is the message that started this turn; `history` is an earlier one. */
  origin: "trigger" | "history";
  locator: JsonValue;
}

export interface ImageCollection {
  candidates: ImageCandidate[];
  /** False when Hub could not list every image, e.g. a failed history read. */
  complete: boolean;
}

export type ImageStatus = "loaded" | "skipped_too_large" | "skipped_limit" | "failed";

export interface ImageReport {
  id: string;
  filename: string;
  message: string;
  status: ImageStatus;
  reason?: string;
}

export interface AgentImage {
  data: string;
  mimeType: string;
}

/** Must stop the download when `signal` aborts: Hub aborts it on timeout and once it is done. */
export type ImageDownloader = (candidate: ImageCandidate, signal: AbortSignal) => Promise<Response>;

/** A download refused for a known reason; the reason is a fixed code safe to show the agent. */
export class ImageUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "ImageUnavailableError";
  }
}

/** Png, jpeg, gif or webp by declared type, or by extension when the type is generic. */
export function isSupportedImage(file: { filename: string; contentType: string | null }): boolean {
  const declared = file.contentType?.split(";")[0]?.trim().toLowerCase();
  if (declared !== undefined && declared.length > 0 && declared !== "application/octet-stream")
    return IMAGE_TYPES.has(declared);
  const extension = /\.([a-z0-9]+)$/iu.exec(file.filename)?.[1]?.toLowerCase();
  return extension !== undefined && IMAGE_EXTENSIONS.has(extension);
}

/**
 * Downloads candidates in order until the limits are reached. Never throws: every candidate
 * gets a status, so a run continues and the agent can say which images it could not see.
 */
export async function loadImages(
  candidates: readonly ImageCandidate[],
  download: ImageDownloader,
  context: { executionId: string },
  limits: ImageLimits = IMAGE_LIMITS,
): Promise<{ images: AgentImage[]; report: ImageReport[] }> {
  const images: AgentImage[] = [];
  const report: ImageReport[] = [];
  const deadline = Date.now() + limits.totalTimeoutMs;
  let total = 0;
  for (const candidate of candidates) {
    const entry = { id: candidate.id, filename: candidate.filename, message: candidate.message };
    if (images.length >= limits.maxImages) {
      report.push({ ...entry, status: "skipped_limit" });
      continue;
    }
    if (candidate.size !== null && candidate.size > limits.maxImageBytes) {
      report.push({ ...entry, status: "skipped_too_large" });
      continue;
    }
    if (candidate.size !== null && total + candidate.size > limits.maxTotalBytes) {
      report.push({ ...entry, status: "skipped_limit" });
      continue;
    }
    const result = await downloadImage(
      candidate,
      download,
      Math.min(limits.downloadTimeoutMs, deadline - Date.now()),
      { ...context, maxImageBytes: limits.maxImageBytes },
    );
    if ("status" in result) {
      report.push({ ...entry, ...result });
      continue;
    }
    if (total + result.bytes.byteLength > limits.maxTotalBytes) {
      report.push({ ...entry, status: "skipped_limit" });
      continue;
    }
    total += result.bytes.byteLength;
    images.push({ data: Buffer.from(result.bytes).toString("base64"), mimeType: result.mimeType });
    report.push({ ...entry, status: "loaded" });
  }
  return { images, report };
}

async function downloadImage(
  candidate: ImageCandidate,
  download: ImageDownloader,
  timeoutMs: number,
  context: { executionId: string; maxImageBytes: number },
): Promise<
  | { bytes: Uint8Array; mimeType: string }
  | { status: "skipped_too_large" | "failed"; reason?: string }
> {
  const { maxImageBytes } = context;
  if (timeoutMs <= 0) return { status: "failed", reason: "download_timeout" };
  // Aborting on timeout stops the transfer, so an abandoned download stops using memory.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ImageUnavailableError("download_timeout"));
      controller.abort(new ImageUnavailableError("download_timeout"));
    }, timeoutMs);
  });
  let response: Response | undefined;
  try {
    return await Promise.race([
      (async () => {
        response = await download(candidate, controller.signal);
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new ImageUnavailableError(`download_http_${response.status}`);
        }
        const body = await readBoundedRequestBody(response, maxImageBytes);
        if (body instanceof Response) return { status: "skipped_too_large" as const };
        const mimeType = sniffImageType(body);
        if (mimeType === undefined) throw new ImageUnavailableError("not_a_supported_image");
        return { bytes: body, mimeType };
      })(),
      timeout,
    ]);
  } catch (error) {
    const reason = error instanceof ImageUnavailableError ? error.reason : "download_failed";
    // Log only fixed fields: provider errors can carry signed download URLs.
    reportFailure(
      new Error(`image download failed: ${reason}`),
      { operation: "agent.images.download", component: "attachments" },
      {
        // A refused, unsafe or non-image file is expected; only transport problems are errors.
        kind: /^(download_failed|download_timeout|download_http_5)/u.test(reason)
          ? "upstreamUnavailable"
          : "validation",
        diagnostic: { executionId: context.executionId, imageId: candidate.id, reason },
      },
    );
    return { status: "failed", reason };
  } finally {
    clearTimeout(timer);
    if (!controller.signal.aborted) controller.abort();
    // A transport that ignores the signal still has its body cancelled; a read body is a no-op.
    if (response?.bodyUsed === false) await response.body?.cancel().catch(() => {});
  }
}

/** The declared type is untrusted; models reject an image whose bytes do not match its type. */
function sniffImageType(bytes: Uint8Array): string | undefined {
  const starts = (...signature: number[]) =>
    signature.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (
    starts(0x52, 0x49, 0x46, 0x46) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  return undefined;
}

/** The text Hub puts before the prompt so the agent knows which images it received. */
export function describeImages(report: readonly ImageReport[], complete: boolean): string {
  const lines = [
    "Images from this conversation: Hub attached those with status loaded to this message, in this order. Say so when an image you need was not loaded.",
    JSON.stringify(report),
  ];
  if (!complete) lines.push("Hub could not list every image in this conversation.");
  return lines.join("\n");
}
