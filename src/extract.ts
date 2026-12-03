import type { ExtractedPayload, RouteExtractConfig } from "./types";

export const MAX_INLINE_MEDIA_BYTES = 8 * 1024 * 1024; // stay safely under Musubi's 9 MB inline base64 cap

function getByDotPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Extract text, optional media (bytes + base64), and subjectId from a cloned Request.
 * Never consumes the caller's original request body.
 */
export async function extractPayload(
  clonedRequest: Request,
  config: RouteExtractConfig,
): Promise<ExtractedPayload> {
  const result: ExtractedPayload = {};

  if (config.subjectIdHeader) {
    const val = clonedRequest.headers.get(config.subjectIdHeader);
    if (val) result.subjectId = val;
  }

  const contentType = (clonedRequest.headers.get("content-type") ?? "").toLowerCase();

  if (contentType.includes("application/json")) {
    try {
      const json = await clonedRequest.json();
      const parts: string[] = [];
      for (const field of config.textFields ?? []) {
        const val = getByDotPath(json, field);
        if (typeof val === "string" && val.trim()) {
          parts.push(val.trim());
        }
      }
      if (parts.length > 0) result.text = parts.join("\n\n");
    } catch {
      // Malformed JSON — let origin handle validation
    }
    return result;
  }

  if (contentType.includes("application/x-www-form-urlencoded")) {
    try {
      const params = new URLSearchParams(await clonedRequest.text());
      const parts: string[] = [];
      for (const field of config.textFields ?? []) {
        const val = params.get(field);
        if (val && val.trim()) parts.push(val.trim());
      }
      if (parts.length > 0) result.text = parts.join("\n\n");
    } catch {
      // Malformed form body — let origin handle validation
    }
    return result;
  }

  if (contentType.includes("multipart/form-data")) {
    try {
      const form = await clonedRequest.formData();
      const parts: string[] = [];
      for (const field of config.textFields ?? []) {
        const val = form.get(field);
        if (typeof val === "string" && val.trim()) parts.push(val.trim());
      }
      if (parts.length > 0) result.text = parts.join("\n\n");

      for (const field of config.fileFields ?? []) {
        const entry = form.get(field);
        if (entry && typeof entry !== "string") {
          const file = entry as File;
          if (file.size > 0 && file.size <= MAX_INLINE_MEDIA_BYTES) {
            const bytes = await file.arrayBuffer();
            result.media = {
              bytes,
              base64: arrayBufferToBase64(bytes),
              contentType: file.type || "application/octet-stream",
              filename: file.name,
            };
            break;
          }
        }
      }
    } catch {
      // Malformed multipart — let origin handle
    }
    return result;
  }

  if (contentType.startsWith("image/") || contentType === "application/pdf") {
    const contentLength = Number(clonedRequest.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_INLINE_MEDIA_BYTES) {
      return result;
    }
    const bytes = await clonedRequest.arrayBuffer();
    if (bytes.byteLength > 0 && bytes.byteLength <= MAX_INLINE_MEDIA_BYTES) {
      result.media = {
        bytes,
        base64: arrayBufferToBase64(bytes),
        contentType,
      };
    }
    return result;
  }

  if (contentType.startsWith("text/")) {
    const txt = (await clonedRequest.text()).trim();
    if (txt) result.text = txt;
  }

  return result;
}
