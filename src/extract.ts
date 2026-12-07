import type { ExtractedMedia, ExtractedPayload, RouteExtractConfig } from "./types";

export const MAX_INLINE_MEDIA_BYTES = 7 * 1024 * 1024; // 7 MB raw (~9.3 MB base64) stays safely under a 10 MB proxy body limit
export const MAX_TEXT_BODY_BYTES = 1 * 1024 * 1024; // 1 MB cap for JSON / form / text bodies
export const MAX_MULTIPART_BODY_BYTES = 10 * 1024 * 1024; // 10 MB cap for multipart uploads
export const MAX_MEDIA_FILES = 10; // cap files per request to prevent subrequest / R2 fanout DoS

const JSON_CONTENT_TYPE_RE = /^application\/([^;\s]+\+)?json(?:\s*;|$)/i;

/**
 * Reads a Request body up to `maxBytes` without buffering unbounded chunked streams into Worker memory.
 * Returns `null` if Content-Length or the streamed byte count exceeds `maxBytes`.
 */
async function readBodyWithinLimit(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const rawLen = request.headers.get("content-length");
  if (rawLen && Number(rawLen) > maxBytes) return null;
  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let canceled = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        // Do not await cancel(): on a tee'd stream from request.clone(), awaiting cancel()
        // can block until the original request branch is consumed by fetch(origin).
        canceled = true;
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    if (!canceled) reader.releaseLock();
  }

  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function getByDotPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur == null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, part)) {
      return undefined;
    }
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

  const rawContentType = clonedRequest.headers.get("content-type") ?? "";
  const contentType = rawContentType.toLowerCase();

  if (JSON_CONTENT_TYPE_RE.test(contentType)) {
    const raw = await readBodyWithinLimit(clonedRequest, MAX_TEXT_BODY_BYTES);
    if (!raw) return result;
    try {
      const json = JSON.parse(new TextDecoder().decode(raw));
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
    const raw = await readBodyWithinLimit(clonedRequest, MAX_TEXT_BODY_BYTES);
    if (!raw) return result;
    try {
      const params = new URLSearchParams(new TextDecoder().decode(raw));
      const parts: string[] = [];
      for (const field of new Set(config.textFields ?? [])) {
        for (const val of params.getAll(field)) {
          if (val.trim()) parts.push(val.trim());
        }
      }
      if (parts.length > 0) result.text = parts.join("\n\n");
    } catch {
      // Malformed form body — let origin handle validation
    }
    return result;
  }

  if (contentType.includes("multipart/form-data")) {
    const raw = await readBodyWithinLimit(clonedRequest, MAX_MULTIPART_BODY_BYTES);
    if (!raw) return result;
    try {
      const form = await new Response(raw, {
        headers: { "content-type": rawContentType },
      }).formData();
      const parts: string[] = [];
      for (const field of new Set(config.textFields ?? [])) {
        for (const val of form.getAll(field)) {
          if (typeof val === "string" && val.trim()) parts.push(val.trim());
        }
      }
      if (parts.length > 0) result.text = parts.join("\n\n");

      const mediaItems: ExtractedMedia[] = [];
      let totalMediaBytes = 0;
      outer: for (const field of new Set(config.fileFields ?? [])) {
        for (const entry of form.getAll(field)) {
          if (entry && typeof entry !== "string") {
            if (mediaItems.length >= MAX_MEDIA_FILES) {
              console.warn(`Musubi: multipart upload exceeded ${MAX_MEDIA_FILES}-file limit; remaining files skipped.`);
              break outer;
            }
            const file = entry as File;
            if (file.size > 0 && totalMediaBytes + file.size <= MAX_INLINE_MEDIA_BYTES) {
              const bytes = await file.arrayBuffer();
              totalMediaBytes += bytes.byteLength;
              mediaItems.push({
                bytes,
                base64: arrayBufferToBase64(bytes),
                contentType: file.type || "application/octet-stream",
                filename: file.name,
              });
            }
          }
        }
      }
      if (mediaItems.length > 0) result.media = mediaItems;
    } catch {
      // Malformed multipart — let origin handle
    }
    return result;
  }

  if (contentType.startsWith("image/") || contentType === "application/pdf") {
    const raw = await readBodyWithinLimit(clonedRequest, MAX_INLINE_MEDIA_BYTES);
    if (raw && raw.byteLength > 0) {
      const bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
      result.media = [
        {
          bytes,
          base64: arrayBufferToBase64(bytes),
          contentType,
        },
      ];
    }
    return result;
  }

  if (contentType.startsWith("text/")) {
    const raw = await readBodyWithinLimit(clonedRequest, MAX_TEXT_BODY_BYTES);
    if (!raw) return result;
    const txt = new TextDecoder().decode(raw).trim();
    if (txt) result.text = txt;
  }

  return result;
}
