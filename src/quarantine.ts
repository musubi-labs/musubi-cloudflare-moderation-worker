import type { Env } from "./types";

const encoder = new TextEncoder();

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function signQuarantineId(id: string, secret: string): Promise<string> {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(id));
  return toHex(sig);
}

export async function verifyQuarantineSignature(
  id: string,
  sigHex: string,
  secret: string,
): Promise<boolean> {
  const sigBytes = fromHex(sigHex);
  if (!sigBytes) return false;
  const key = await importHmacKey(secret);
  return crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(id));
}

export function quarantinePrefix(env: Env): string {
  const raw = env.QUARANTINE_PATH_PREFIX ?? "/musubi-quarantine";
  return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

/**
 * Approach 1: Pre-generate a deterministic, HMAC-signed quarantine URL *before* calling Musubi.
 * If the item is approved, nothing is written to R2.
 * If rejected/escalated, bytes are stored under `quarantine/<id>` in ctx.waitUntil() so the URL
 * already logged in Musubi's Review Console resolves immediately.
 */
export async function buildQuarantineUrl(
  origin: string,
  id: string,
  env: Env,
): Promise<string | undefined> {
  if (!env.QUARANTINE_BUCKET || !env.QUARANTINE_HMAC_SECRET) return undefined;
  const sig = await signQuarantineId(id, env.QUARANTINE_HMAC_SECRET);
  return `${origin}${quarantinePrefix(env)}/${encodeURIComponent(id)}?sig=${sig}`;
}

export async function storeQuarantinedMedia(
  bucket: R2Bucket,
  id: string,
  bytes: ArrayBuffer,
  contentType: string,
  metadata: Record<string, string>,
): Promise<void> {
  await bucket.put(`quarantine/${id}`, bytes, {
    httpMetadata: { contentType },
    customMetadata: metadata,
  });
}

/**
 * Authenticated read endpoint (`GET /musubi-quarantine/<id>?sig=<hmac>`) so Musubi's Review Console
 * can display quarantined media for appeals, QA, and DSA compliance until R2's lifecycle rule purges it.
 */
export async function handleQuarantineRead(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  if (!env.QUARANTINE_BUCKET || !env.QUARANTINE_HMAC_SECRET) {
    return new Response("Quarantine not configured", { status: 503 });
  }

  const url = new URL(request.url);
  const prefix = `${quarantinePrefix(env)}/`;
  const id = decodeURIComponent(url.pathname.slice(prefix.length));
  const sig = url.searchParams.get("sig") ?? "";

  if (!id || !sig) {
    return new Response("Unauthorized", { status: 401 });
  }

  const valid = await verifyQuarantineSignature(id, sig, env.QUARANTINE_HMAC_SECRET);
  if (!valid) {
    return new Response("Unauthorized", { status: 401 });
  }

  const obj = await env.QUARANTINE_BUCKET.get(`quarantine/${id}`);
  if (!obj) {
    return new Response("Not Found", { status: 404 });
  }

  const headers = new Headers();
  headers.set("content-type", obj.httpMetadata?.contentType ?? "application/octet-stream");
  headers.set("cache-control", "private, max-age=300");
  return new Response(request.method === "HEAD" ? null : obj.body, { status: 200, headers });
}
