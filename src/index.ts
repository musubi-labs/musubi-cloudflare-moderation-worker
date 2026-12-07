import {
  buildRejectionResponse,
  buildSilentDropResponse,
  DEFAULT_EXTRACT,
  isFailOpen,
  isInRollout,
  loadRoutes,
  matchRoute,
  resolveFallbackMode,
  resolveMode,
  resolveRolloutPercent,
  resolveWorkflow,
} from "./config";
import { arrayBufferToBase64, extractPayload, MAX_INLINE_MEDIA_BYTES } from "./extract";
import { invokeWorkflow } from "./orchestrator";
import {
  buildQuarantineUrls,
  handleQuarantineRead,
  quarantinePrefix,
  signQuarantineId,
  storeQuarantinedMedia,
} from "./quarantine";
import type { Env, ExtractedMedia, ModerationMode, NormalizedVerdict, R2EventMessage } from "./types";

const CALLBACK_TIMEOUT_MS = 5000;

function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

function quarantineMediaId(itemId: string, index: number, total: number): string {
  return total === 1 ? itemId : `${itemId}-${index}`;
}

async function storeAllQuarantinedMedia(
  bucket: R2Bucket,
  itemId: string,
  media: ExtractedMedia[],
  metadata: Record<string, string>,
): Promise<void> {
  await Promise.all(
    media.map((item, idx) =>
      storeQuarantinedMedia(
        bucket,
        quarantineMediaId(itemId, idx, media.length),
        item.bytes,
        item.contentType,
        metadata,
      ),
    ),
  );
}

function buildOriginRequest(request: Request, env: Env, extraHeaders?: Record<string, string>): Request {
  let targetUrl = request.url;
  if (env.ORIGIN_URL) {
    const incoming = new URL(request.url);
    const origin = new URL(env.ORIGIN_URL);
    origin.pathname = incoming.pathname;
    origin.search = incoming.search;
    targetUrl = origin.toString();
  }
  const headers = new Headers(request.headers);
  // Strip any client-supplied x-musubi-* headers to prevent verdict/ID spoofing at origin
  for (const key of [...headers.keys()]) {
    if (key.toLowerCase().startsWith("x-musubi-")) {
      headers.delete(key);
    }
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v) {
        const sanitized = v.replace(/[\r\n]+/g, " ").trim().slice(0, 4096);
        if (sanitized) headers.set(k, sanitized);
      }
    }
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    redirect: "manual",
    ...(hasBody ? { body: request.body, duplex: "half" } : {}),
  };
  return new Request(targetUrl, init);
}

export function createWorker(fetchFn: typeof fetch = fetch, randomFn: () => number = Math.random) {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);

      // 1. Authenticated quarantine media read route for Musubi Review Console
      if (url.pathname.startsWith(`${quarantinePrefix(env)}/`)) {
        return handleQuarantineRead(request, env);
      }

      // 2. Route matching — unmatched requests pass straight to origin untouched
      const routes = loadRoutes(env);
      const rule = matchRoute(request.method, url.pathname, routes);
      if (!rule) {
        return fetchFn(buildOriginRequest(request, env));
      }

      // 3. Fractional rollout check (before cloning/parsing the request body)
      const extractConfig = rule.extract ?? DEFAULT_EXTRACT;
      const rolloutPercent = resolveRolloutPercent(rule, env);
      const fallbackMode = resolveFallbackMode(rule, env);
      const stickyKey = extractConfig.subjectIdHeader
        ? request.headers.get(extractConfig.subjectIdHeader) ?? undefined
        : undefined;

      let mode: ModerationMode;
      if (isInRollout(rolloutPercent, stickyKey, randomFn)) {
        mode = resolveMode(rule, env);
      } else if (fallbackMode === "passthrough") {
        return fetchFn(buildOriginRequest(request, env));
      } else {
        mode = "shadow";
      }

      const workflow = resolveWorkflow(rule, env);
      if (!workflow || workflow === "your-workflow-name") {
        console.error("Musubi: MUSUBI_WORKFLOW is not configured; passing request through to origin.");
        return fetchFn(buildOriginRequest(request, env));
      }
      if (!env.MUSUBI_API_KEY) {
        console.error(
          "Musubi: MUSUBI_API_KEY secret is not set (run `npx wrangler secret put MUSUBI_API_KEY`); passing request through to origin.",
        );
        return fetchFn(buildOriginRequest(request, env));
      }
      const itemId = crypto.randomUUID();
      const clientIp = request.headers.get("cf-connecting-ip") ?? undefined;
      const routeLabel = `${request.method.toUpperCase()} ${url.pathname}`;

      // Clone BEFORE reading body so the original request can still stream to origin
      const cloned = request.clone();
      const payload = await extractPayload(cloned, extractConfig);

      // Nothing configured was found in this request — pass straight through
      const media = payload.media && payload.media.length > 0 ? payload.media : undefined;
      if (!payload.text && !media) {
        return fetchFn(buildOriginRequest(request, env));
      }

      // Pre-generate deterministic signed quarantine URL(s) before calling Musubi
      const hasR2Quarantine = Boolean(env.QUARANTINE_BUCKET && env.QUARANTINE_HMAC_SECRET);
      const shouldQuarantine =
        mode === "block_and_quarantine" ||
        mode === "allow_and_callback" ||
        mode === "silent_drop" ||
        ((mode === "shadow" || mode === "passthrough_headers") && hasR2Quarantine);
      const quarantineUrls =
        shouldQuarantine && media
          ? await buildQuarantineUrls(
              url.origin,
              media.map((_, idx) => quarantineMediaId(itemId, idx, media.length)),
              env,
            )
          : [];
      const quarantineUrl =
        quarantineUrls.length === 1
          ? quarantineUrls[0]
          : quarantineUrls.length > 1
            ? quarantineUrls
            : undefined;
      const quarantineUrlHeader = quarantineUrls.length > 0 ? quarantineUrls.join(", ") : undefined;

      // Async 0 ms modes: shadow | allow_and_callback
      if (mode === "shadow" || mode === "allow_and_callback") {
        const originReq = buildOriginRequest(
          request,
          env,
          mode === "allow_and_callback" ? { "x-musubi-item-id": itemId } : undefined,
        );
        const originRespPromise = fetchFn(originReq);

        ctx.waitUntil(
          (async () => {
            try {
              const verdict = await invokeWorkflow(
                env,
                { itemId, workflow, payload, quarantineUrl, routeLabel, clientIp },
                fetchFn,
              );
              if (verdict.action !== "ALLOW" && media && env.QUARANTINE_BUCKET) {
                await storeAllQuarantinedMedia(
                  env.QUARANTINE_BUCKET,
                  itemId,
                  media,
                  {
                    verdict: verdict.action,
                    category: verdict.category ?? "",
                    decisionId: verdict.decisionId ?? "",
                    route: routeLabel,
                  },
                );
              }
              const callbackUrl = rule.callbackUrl ?? env.MUSUBI_CALLBACK_URL;
              if (mode === "allow_and_callback" && verdict.action !== "ALLOW" && callbackUrl) {
                let originStatus: number | undefined;
                try {
                  const originResp = await originRespPromise;
                  originStatus = originResp.status;
                } catch {
                  // origin failure shouldn't suppress violation callback
                }
                const cbBody = JSON.stringify({
                  itemId,
                  decisionId: verdict.decisionId,
                  runId: verdict.runId,
                  verdict: verdict.action,
                  category: verdict.category,
                  reason: verdict.reason,
                  subjectId: payload.subjectId,
                  route: routeLabel,
                  quarantineUrl,
                  originStatus,
                });
                const cbHeaders: Record<string, string> = {
                  "content-type": "application/json",
                };
                if (env.MUSUBI_CALLBACK_SECRET) {
                  cbHeaders["x-musubi-signature"] = await signQuarantineId(
                    cbBody,
                    env.MUSUBI_CALLBACK_SECRET,
                  );
                }
                const cbController = new AbortController();
                const cbTimer = setTimeout(() => cbController.abort(), CALLBACK_TIMEOUT_MS);
                try {
                  const cbResp = await fetchFn(callbackUrl, {
                    method: "POST",
                    headers: cbHeaders,
                    body: cbBody,
                    signal: cbController.signal,
                  });
                  if (!cbResp.ok) {
                    console.error(
                      `Musubi allow_and_callback webhook returned HTTP ${cbResp.status} for ${redactUrl(callbackUrl)}`,
                    );
                  }
                } finally {
                  clearTimeout(cbTimer);
                }
              }
            } catch (err) {
              console.error(`Musubi ${mode} workflow failed:`, err);
            }
          })(),
        );
        return originRespPromise;
      }

      // Synchronous modes: block | block_and_quarantine | passthrough_headers
      let verdict: NormalizedVerdict;
      try {
        verdict = await invokeWorkflow(
          env,
          { itemId, workflow, payload, quarantineUrl, routeLabel, clientIp },
          fetchFn,
        );
      } catch (err) {
        console.error("Musubi workflow call failed:", err);
        if (isFailOpen(env)) {
          return fetchFn(
            buildOriginRequest(request, env, { "x-musubi-verdict": "FAIL_OPEN" }),
          );
        }
        return buildRejectionResponse(
          rule,
          "Content could not be verified at this time. Please try again.",
          "service_unavailable",
        );
      }

      // Mode: passthrough_headers — let customer's origin decide based on signed verdict headers
      if (mode === "passthrough_headers") {
        if (verdict.action !== "ALLOW" && media && env.QUARANTINE_BUCKET && quarantineUrl) {
          ctx.waitUntil(
            storeAllQuarantinedMedia(
              env.QUARANTINE_BUCKET,
              itemId,
              media,
              {
                verdict: verdict.action,
                category: verdict.category ?? "",
                decisionId: verdict.decisionId ?? "",
                route: routeLabel,
              },
            ),
          );
        }
        return fetchFn(
          buildOriginRequest(request, env, {
            "x-musubi-verdict": verdict.action,
            ...(verdict.category ? { "x-musubi-category": verdict.category } : {}),
            ...(verdict.reason ? { "x-musubi-reason": verdict.reason } : {}),
            ...(verdict.decisionId ? { "x-musubi-decision-id": verdict.decisionId } : {}),
            ...(verdict.action !== "ALLOW" && quarantineUrlHeader
              ? { "x-musubi-quarantine-url": quarantineUrlHeader }
              : {}),
          }),
        );
      }

      // Modes: block | block_and_quarantine | silent_drop
      if (verdict.action === "REJECT") {
        if (
          (mode === "block_and_quarantine" || mode === "silent_drop") &&
          media &&
          env.QUARANTINE_BUCKET
        ) {
          ctx.waitUntil(
            storeAllQuarantinedMedia(
              env.QUARANTINE_BUCKET,
              itemId,
              media,
              {
                verdict: verdict.action,
                category: verdict.category ?? "",
                reason: verdict.reason ?? "",
                decisionId: verdict.decisionId ?? "",
                route: routeLabel,
                clientIp: clientIp ?? "",
                timestamp: new Date().toISOString(),
              },
            ),
          );
        }
        if (mode === "silent_drop") {
          return buildSilentDropResponse(rule, itemId);
        }
        return buildRejectionResponse(
          rule,
          verdict.reason ?? "This content violates our community guidelines.",
          verdict.category ?? "policy_violation",
          verdict.decisionId,
        );
      }

      // Clear (or ESCALATE in block mode — allow through while Musubi logs/queues for human review)
      return fetchFn(buildOriginRequest(request, env));
    },

    /**
     * Optional async R2 Event Notifications consumer:
     * When a file lands in SOURCE_BUCKET, invoke Musubi Workflow and move rejected objects to QUARANTINE_BUCKET.
     */
    async queue(batch: MessageBatch<R2EventMessage>, env: Env): Promise<void> {
      if (!env.SOURCE_BUCKET) return;
      const workflow = resolveWorkflow(undefined, env);
      if (!workflow || workflow === "your-workflow-name") {
        console.error("Musubi: MUSUBI_WORKFLOW is not configured; skipping R2 queue batch.");
        return;
      }
      if (!env.MUSUBI_API_KEY) {
        console.error("Musubi: MUSUBI_API_KEY secret is not set; skipping R2 queue batch.");
        return;
      }
      for (const msg of batch.messages) {
        const key = msg.body?.object?.key;
        if (!key) {
          msg.ack();
          continue;
        }
        try {
          const obj = await env.SOURCE_BUCKET.get(key);
          if (!obj) {
            msg.ack();
            continue;
          }
          if (obj.size === 0 || obj.size > MAX_INLINE_MEDIA_BYTES) {
            console.warn(
              `Musubi R2 queue: skipping ${key} (${obj.size} bytes exceeds ${MAX_INLINE_MEDIA_BYTES}-byte inline limit).`,
            );
            msg.ack();
            continue;
          }
          const bytes = await obj.arrayBuffer();
          const contentType = obj.httpMetadata?.contentType ?? "application/octet-stream";
          const itemId = crypto.randomUUID();
          const verdict = await invokeWorkflow(
            env,
            {
              itemId,
              workflow,
              payload: {
                media: [
                  {
                    bytes,
                    base64: arrayBufferToBase64(bytes),
                    contentType,
                    filename: key,
                  },
                ],
              },
              routeLabel: `R2:${msg.body.bucket}/${key}`,
            },
            fetchFn,
          );

          if (verdict.action === "REJECT") {
            if (env.QUARANTINE_BUCKET) {
              await storeQuarantinedMedia(env.QUARANTINE_BUCKET, itemId, bytes, contentType, {
                originalKey: key,
                verdict: verdict.action,
                category: verdict.category ?? "",
                decisionId: verdict.decisionId ?? "",
              });
            }
            await env.SOURCE_BUCKET.delete(key);
          }
          msg.ack();
        } catch (err) {
          console.error(`Musubi R2 queue moderation failed for ${key}:`, err);
          msg.retry();
        }
      }
    },
  };
}

export default createWorker();
