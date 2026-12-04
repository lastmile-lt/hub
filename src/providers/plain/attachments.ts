import type { AttachmentResolver } from "../../attachments/capabilities.js";
import { ImageUnavailableError } from "../../attachments/images.js";
import type { PlainClient, PlainFileKind } from "./client.js";

const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;

/**
 * Downloads a Plain file through a short-lived URL from the API key. The URL stays inside this
 * function: errors carry fixed codes only, so it never reaches logs or the agent.
 *
 * Plain documents the URL only as a presigned link and names no storage host, so the host is not
 * pinned. Every hop must be https: redirects are followed by hand, at most three, and a redirect
 * to any other scheme is refused.
 */
export function createPlainAttachmentResolver(
  client: Pick<PlainClient, "fileDownloadUrl">,
  transport: typeof fetch = fetch,
): AttachmentResolver {
  return async ({ locator, signal }) => {
    const { kind, id } = readPlainLocator(locator);
    const download = await client.fileDownloadUrl(kind, id, signal);
    if (download.status === "refused") throw new ImageUnavailableError("download_url_refused");
    if (download.status === "virus_scan")
      throw new ImageUnavailableError(`virus_scan_${download.result.toLowerCase()}`);
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const aborted = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    let url = httpsUrl(download.url);
    for (let redirects = 0; ; redirects += 1) {
      let response: Response;
      try {
        response = await transport(url, { method: "GET", redirect: "manual", signal: aborted });
      } catch {
        throw new ImageUnavailableError("download_failed");
      }
      if (response.status < 300 || response.status >= 400) return response;
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (redirects >= MAX_REDIRECTS || location === null)
        throw new ImageUnavailableError("download_redirect_refused");
      url = httpsUrl(location, url);
    }
  };
}

function httpsUrl(value: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new ImageUnavailableError("download_url_invalid");
  }
  if (url.protocol !== "https:") throw new ImageUnavailableError("download_url_invalid");
  return url;
}

function readPlainLocator(locator: unknown): { kind: PlainFileKind; id: string } {
  if (typeof locator === "object" && locator !== null && !Array.isArray(locator)) {
    const kind: unknown = Reflect.get(locator, "kind");
    const id: unknown = Reflect.get(locator, "id");
    if (
      (kind === "attachment" || kind === "workspaceFile") &&
      typeof id === "string" &&
      id.length > 0
    )
      return { kind, id };
  }
  throw new ImageUnavailableError("invalid_locator");
}
