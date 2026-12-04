import type { AttachmentResolver } from "../../attachments/capabilities.js";
import { ImageUnavailableError } from "../../attachments/images.js";
import type { PlainClient, PlainFileKind } from "./client.js";

const DOWNLOAD_TIMEOUT_MS = 30_000;

/**
 * Downloads a Plain file through a short-lived URL from the API key. The URL stays inside this
 * function: errors carry fixed codes only, so it never reaches logs or the agent.
 */
export function createPlainAttachmentResolver(
  client: Pick<PlainClient, "fileDownloadUrl">,
  transport: typeof fetch = fetch,
): AttachmentResolver {
  return async ({ locator }) => {
    const { kind, id } = readPlainLocator(locator);
    const download = await client.fileDownloadUrl(kind, id);
    if (download.status === "refused") throw new ImageUnavailableError("download_url_refused");
    if (download.status === "virus_scan")
      throw new ImageUnavailableError(`virus_scan_${download.result.toLowerCase()}`);
    let url: URL;
    try {
      url = new URL(download.url);
    } catch {
      throw new ImageUnavailableError("download_url_invalid");
    }
    if (url.protocol !== "https:") throw new ImageUnavailableError("download_url_invalid");
    try {
      return await transport(url, {
        method: "GET",
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch {
      throw new ImageUnavailableError("download_failed");
    }
  };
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
