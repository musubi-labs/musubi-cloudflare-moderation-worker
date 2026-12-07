import { describe, expect, it } from "vitest";
import { createWorker } from "../src/index";
import type { Env, R2EventMessage } from "../src/types";

class InMemoryR2Bucket {
  store = new Map<string, { body: ArrayBuffer; contentType: string; customMetadata: Record<string, string> }>();

  async put(
    key: string,
    value: ArrayBuffer,
    opts?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ) {
    this.store.set(key, {
      body: value,
      contentType: opts?.httpMetadata?.contentType ?? "application/octet-stream",
      customMetadata: opts?.customMetadata ?? {},
    });
    return {} as R2Object;
  }

  async get(key: string) {
    const item = this.store.get(key);
    if (!item) return null;
    return {
      body: item.body,
      size: item.body.byteLength,
      httpMetadata: { contentType: item.contentType },
      customMetadata: item.customMetadata,
      arrayBuffer: async () => item.body,
    } as unknown as R2ObjectBody;
  }

  async delete(key: string) {
    this.store.delete(key);
  }
}

function makeCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.all(pending);
    },
  };
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    MUSUBI_API_URL: "https://api.musubilabs.ai",
    MUSUBI_API_KEY: "test-api-key",
    MUSUBI_ENVIRONMENT: "prod",
    MUSUBI_WORKFLOW: "cloudflare-edge-moderation",
    MUSUBI_DEFAULT_MODE: "block",
    MUSUBI_TIMEOUT_MS: "1500",
    MUSUBI_FAIL_OPEN: "true",
    QUARANTINE_PATH_PREFIX: "/musubi-quarantine",
    QUARANTINE_HMAC_SECRET: "super-secret-hmac-key-for-tests",
    QUARANTINE_BUCKET: new InMemoryR2Bucket() as unknown as R2Bucket,
    ...overrides,
  };
}

describe("Musubi Cloudflare Moderation Worker", () => {
  it("passes unmatched routes straight through to origin", async () => {
    let originCalls = 0;
    let musubiCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai")) {
        musubiCalls++;
        return new Response("{}", { status: 200 });
      }
      originCalls++;
      return new Response("ok-origin", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(new Request("https://app.example.com/api/health"), makeEnv(), ctx);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok-origin");
    expect(originCalls).toBe(1);
    expect(musubiCalls).toBe(0);
  });

  it("shadow mode forwards immediately and runs Musubi workflow in waitUntil", async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        expect((init?.headers as Record<string, string>)["Musubi-Api-Key"]).toBe("test-api-key");
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-shadow-1",
            metadata: { result: { decision: "REJECT", category: "Spam", reason: "Spam link" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ created: true }), { status: 201 });
    };

    const worker = createWorker(mockFetch);
    const { ctx, flush } = makeCtx();
    const req = new Request("https://app.example.com/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": "user-42" },
      body: JSON.stringify({ text: "Buy cheap followers now!" }),
    });

    const res = await worker.fetch(req, makeEnv({ MUSUBI_DEFAULT_MODE: "shadow" }), ctx);
    expect(res.status).toBe(201);
    await flush();
    expect(calls.some((u) => u.includes("api.musubilabs.ai/api/v1/review"))).toBe(true);
  });

  it("block mode rejects violating text with interpolated template and never hits origin", async () => {
    let originHit = false;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-block-1",
            metadata: {
              result: {
                decision: "REJECT",
                category: "Harassment",
                reason: "Direct personal attack is not allowed.",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      originHit = true;
      return new Response("origin", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const req = new Request("https://app.example.com/api/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ comment: "abusive text" }),
    });

    const res = await worker.fetch(req, makeEnv({ MUSUBI_DEFAULT_MODE: "block" }), ctx);
    expect(originHit).toBe(false);
    expect(res.status).toBe(422);
    expect(res.headers.get("x-musubi-decision-id")).toBe("dec-block-1");
    const json = (await res.json()) as { error: { message: string; category: string } };
    expect(json.error.message).toBe("Direct personal attack is not allowed.");
    expect(json.error.category).toBe("Harassment");
  });

  it("block_and_quarantine pre-sends signed URL, stores media in R2 on reject, and serves via HMAC", async () => {
    const bucket = new InMemoryR2Bucket();
    let sentQuarantineUrl = "";

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        const payload = JSON.parse(String(init?.body));
        sentQuarantineUrl = payload.data.quarantineUrl;
        expect(payload.data.imageBase64).toBeTruthy();
        expect(sentQuarantineUrl).toMatch(/^https:\/\/app\.example\.com\/musubi-quarantine\/.+\?sig=[0-9a-f]{64}$/);
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-q-1",
            metadata: { result: { decision: "REJECT", category: "NSFW", reason: "Explicit image" } },
          }),
          { status: 200 },
        );
      }
      throw new Error("Origin should not be called on reject");
    };

    const worker = createWorker(mockFetch);
    const env = makeEnv({
      MUSUBI_DEFAULT_MODE: "block_and_quarantine",
      QUARANTINE_BUCKET: bucket as unknown as R2Bucket,
    });
    const { ctx, flush } = makeCtx();

    const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const req = new Request("https://app.example.com/api/upload", {
      method: "POST",
      headers: { "content-type": "image/jpeg" },
      body: imgBytes,
    });

    const res = await worker.fetch(req, env, ctx);
    expect(res.status).toBe(422);
    await flush();
    expect(bucket.store.size).toBe(1);

    // Valid signed URL returns the quarantined image
    const readOk = await worker.fetch(new Request(sentQuarantineUrl), env, ctx);
    expect(readOk.status).toBe(200);
    expect(readOk.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await readOk.arrayBuffer())).toEqual(imgBytes);

    // Tampered signature is rejected with 401
    const badSigUrl = sentQuarantineUrl.replace(/sig=[0-9a-f]+/, "sig=0000");
    const readBad = await worker.fetch(new Request(badSigUrl), env, ctx);
    expect(readBad.status).toBe(401);
  });

  it("passthrough_headers forwards to origin with Musubi verdict headers", async () => {
    let forwardedHeaders: Headers | undefined;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-pass-1",
            metadata: { result: { decision: "ESCALATE", category: "Scam", reason: "Suspicious off-platform link" } },
          }),
          { status: 200 },
        );
      }
      forwardedHeaders = (input as Request).headers;
      return new Response("accepted-for-review", { status: 202 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const req = new Request("https://app.example.com/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "DM me on Telegram for crypto" }),
    });

    const res = await worker.fetch(req, makeEnv({ MUSUBI_DEFAULT_MODE: "passthrough_headers" }), ctx);
    expect(res.status).toBe(202);
    expect(forwardedHeaders?.get("x-musubi-verdict")).toBe("ESCALATE");
    expect(forwardedHeaders?.get("x-musubi-category")).toBe("Scam");
    expect(forwardedHeaders?.get("x-musubi-decision-id")).toBe("dec-pass-1");
  });

  it("fails open to origin when Orchestrator errors and MUSUBI_FAIL_OPEN=true", async () => {
    let forwardedVerdict = "";
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai")) {
        return new Response("upstream error", { status: 503 });
      }
      forwardedVerdict = (input as Request).headers.get("x-musubi-verdict") ?? "";
      return new Response("origin-ok", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const req = new Request("https://app.example.com/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello world" }),
    });

    const res = await worker.fetch(req, makeEnv({ MUSUBI_DEFAULT_MODE: "block", MUSUBI_FAIL_OPEN: "true" }), ctx);
    expect(res.status).toBe(200);
    expect(forwardedVerdict).toBe("FAIL_OPEN");
  });

  it("R2 Event Notifications queue consumer quarantines and deletes rejected uploads", async () => {
    const sourceBucket = new InMemoryR2Bucket();
    const quarantineBucket = new InMemoryR2Bucket();
    const imgBytes = new Uint8Array([137, 80, 78, 71]).buffer;
    await sourceBucket.put("uploads/bad.png", imgBytes, { httpMetadata: { contentType: "image/png" } });

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          status: "success",
          decisionId: "dec-r2-1",
          metadata: { result: { decision: "REJECT", category: "Violence" } },
        }),
        { status: 200 },
      );

    const worker = createWorker(mockFetch);
    let acked = false;
    const batch = {
      messages: [
        {
          body: {
            account: "acc",
            bucket: "user-uploads",
            object: { key: "uploads/bad.png", size: 4, eTag: "abc" },
            action: "PutObject",
            eventTime: new Date().toISOString(),
          },
          ack() {
            acked = true;
          },
          retry() {},
        },
      ],
    } as unknown as MessageBatch<R2EventMessage>;

    await worker.queue(
      batch,
      makeEnv({
        SOURCE_BUCKET: sourceBucket as unknown as R2Bucket,
        QUARANTINE_BUCKET: quarantineBucket as unknown as R2Bucket,
      }),
    );

    expect(acked).toBe(true);
    expect(sourceBucket.store.has("uploads/bad.png")).toBe(false);
    expect(quarantineBucket.store.size).toBe(1);
  });

  it("allow_and_callback lets upload through, quarantines media, and fires HMAC-signed callback on violation", async () => {
    const bucket = new InMemoryR2Bucket();
    let originItemId = "";
    let callbackPayload: Record<string, unknown> | undefined;
    let callbackSig = "";

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-cb-1",
            metadata: { result: { decision: "REJECT", category: "NSFW", reason: "Explicit image" } },
          }),
          { status: 200 },
        );
      }
      if (url === "https://hooks.customer.example/musubi-violation") {
        callbackPayload = JSON.parse(String(init?.body));
        callbackSig = (init?.headers as Record<string, string>)["x-musubi-signature"] ?? "";
        return new Response("ok", { status: 200 });
      }
      originItemId = (input as Request).headers.get("x-musubi-item-id") ?? "";
      return new Response(JSON.stringify({ uploaded: true }), { status: 201 });
    };

    const worker = createWorker(mockFetch);
    const env = makeEnv({
      MUSUBI_DEFAULT_MODE: "allow_and_callback",
      MUSUBI_CALLBACK_URL: "https://hooks.customer.example/musubi-violation",
      MUSUBI_CALLBACK_SECRET: "cb-secret-123",
      QUARANTINE_BUCKET: bucket as unknown as R2Bucket,
    });
    const { ctx, flush } = makeCtx();

    const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7]);
    const res = await worker.fetch(
      new Request("https://app.example.com/api/upload", {
        method: "POST",
        headers: { "content-type": "image/jpeg", "x-user-id": "u-99" },
        body: imgBytes,
      }),
      env,
      ctx,
    );

    expect(res.status).toBe(201);
    expect(originItemId).toBeTruthy();
    await flush();
    expect(bucket.store.size).toBe(1);
    expect(callbackPayload?.itemId).toBe(originItemId);
    expect(callbackPayload?.verdict).toBe("REJECT");
    expect(callbackPayload?.category).toBe("NSFW");
    expect(callbackPayload?.subjectId).toBe("u-99");
    expect(callbackPayload?.originStatus).toBe(201);
    expect(callbackPayload?.quarantineUrl).toBeTruthy();
    expect(callbackSig).toMatch(/^[0-9a-f]{64}$/);
  });

  it("silent_drop blocks violating request before origin, quarantines media, and returns synthetic 200 OK", async () => {
    const bucket = new InMemoryR2Bucket();
    let originHit = false;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-drop-1",
            metadata: { result: { decision: "REJECT", category: "Spam" } },
          }),
          { status: 200 },
        );
      }
      originHit = true;
      return new Response("origin", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const env = makeEnv({
      MUSUBI_DEFAULT_MODE: "silent_drop",
      QUARANTINE_BUCKET: bucket as unknown as R2Bucket,
    });
    const { ctx, flush } = makeCtx();

    const res = await worker.fetch(
      new Request("https://app.example.com/api/upload", {
        method: "POST",
        headers: { "content-type": "image/jpeg" },
        body: new Uint8Array([1, 2, 3]),
      }),
      env,
      ctx,
    );

    expect(originHit).toBe(false);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; id: string };
    expect(body.ok).toBe(true);
    expect(body.id).toBeTruthy();
    await flush();
    expect(bucket.store.size).toBe(1);
  });

  it("fractional rollout skips Musubi completely when outside rolloutPercent with fallbackMode=passthrough", async () => {
    let musubiCalls = 0;
    let originCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai")) {
        musubiCalls++;
        return new Response("{}", { status: 200 });
      }
      originCalls++;
      return new Response("origin-ok", { status: 200 });
    };

    const worker = createWorker(mockFetch, () => 0.5); // 50% > 10%
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/comments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ comment: "hello world" }),
      }),
      makeEnv({
        MUSUBI_DEFAULT_MODE: "block",
        MUSUBI_ROLLOUT_PERCENT: "10",
        MUSUBI_FALLBACK_MODE: "passthrough",
      }),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(originCalls).toBe(1);
    expect(musubiCalls).toBe(0);
  });

  it("fractional rollout evaluates in shadow when outside rolloutPercent with fallbackMode=shadow", async () => {
    let musubiCalls = 0;
    let originCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        musubiCalls++;
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-fallback-shadow",
            metadata: { result: { decision: "REJECT", category: "Spam" } },
          }),
          { status: 200 },
        );
      }
      originCalls++;
      return new Response("origin-ok", { status: 201 });
    };

    const worker = createWorker(mockFetch, () => 0.5); // 50% > 10%
    const { ctx, flush } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/comments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ comment: "spammy text" }),
      }),
      makeEnv({
        MUSUBI_DEFAULT_MODE: "block",
        MUSUBI_ROLLOUT_PERCENT: "10",
        MUSUBI_FALLBACK_MODE: "shadow",
      }),
      ctx,
    );

    expect(res.status).toBe(201);
    expect(originCalls).toBe(1);
    await flush();
    expect(musubiCalls).toBe(1);
  });

  it("fractional rollout is sticky per subjectId header and distributes traffic across users", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-sticky",
            metadata: { result: { decision: "REJECT", category: "Harassment" } },
          }),
          { status: 200 },
        );
      }
      return new Response("origin-ok", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const env = makeEnv({
      MUSUBI_DEFAULT_MODE: "block",
      MUSUBI_ROLLOUT_PERCENT: "50",
      MUSUBI_FALLBACK_MODE: "passthrough",
    });

    // Same user gets the exact same decision across repeated requests
    const statusesForUserA: number[] = [];
    for (let i = 0; i < 5; i++) {
      const { ctx } = makeCtx();
      const res = await worker.fetch(
        new Request("https://app.example.com/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json", "x-user-id": "sticky-user-123" },
          body: JSON.stringify({ comment: "test" }),
        }),
        env,
        ctx,
      );
      statusesForUserA.push(res.status);
    }
    expect(new Set(statusesForUserA).size).toBe(1);

    // Across 100 distinct users at 50%, both buckets are well-represented
    let blocked = 0;
    let passed = 0;
    for (let i = 0; i < 100; i++) {
      const { ctx } = makeCtx();
      const res = await worker.fetch(
        new Request("https://app.example.com/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json", "x-user-id": `user-${i}` },
          body: JSON.stringify({ comment: "test" }),
        }),
        env,
        ctx,
      );
      if (res.status === 422) blocked++;
      else passed++;
    }
    expect(blocked).toBeGreaterThan(25);
    expect(passed).toBeGreaterThan(25);
  });

  it("extracts text from application/x-www-form-urlencoded form submissions", async () => {
    let seenText: string | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        const body = JSON.parse(String(init?.body)) as { data: { text?: string } };
        seenText = body.data.text;
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-form-1",
            metadata: { result: { decision: "REJECT", category: "Spam", reason: "Spam form post" } },
          }),
          { status: 200 },
        );
      }
      return new Response("origin", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/comments", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "comment=Buy+free+crypto+now&other=ignored",
      }),
      makeEnv({ MUSUBI_DEFAULT_MODE: "block" }),
      ctx,
    );

    expect(seenText).toBe("Buy free crypto now");
    expect(res.status).toBe(422);
  });

  it("fails open safely if MUSUBI_ROUTES_JSON is malformed", async () => {
    let originCalls = 0;
    const mockFetch: typeof fetch = async () => {
      originCalls++;
      return new Response("origin-safe", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/posts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      }),
      makeEnv({ MUSUBI_ROUTES_JSON: "{not valid json" }),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(originCalls).toBe(1);
  });

  it("fails open safely if MUSUBI_WORKFLOW is unset or still placeholder", async () => {
    let originCalls = 0;
    let musubiCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai")) {
        musubiCalls++;
        return new Response("{}", { status: 200 });
      }
      originCalls++;
      return new Response("origin-safe", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/posts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      }),
      makeEnv({ MUSUBI_WORKFLOW: "your-workflow-name" }),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(originCalls).toBe(1);
    expect(musubiCalls).toBe(0);
  });

  it("strips client-spoofed x-musubi-* headers before forwarding to origin", async () => {
    let forwardedHeaders: Headers | undefined;
    const mockFetch: typeof fetch = async (input) => {
      const req = input as Request;
      forwardedHeaders = req.headers;
      return new Response("ok", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/health", {
        headers: {
          "x-musubi-verdict": "ALLOW",
          "x-musubi-item-id": "spoofed-id",
          "x-user-id": "legit-user",
        },
      }),
      makeEnv(),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(forwardedHeaders?.get("x-musubi-verdict")).toBeNull();
    expect(forwardedHeaders?.get("x-musubi-item-id")).toBeNull();
    expect(forwardedHeaders?.get("x-user-id")).toBe("legit-user");
  });

  it("passthrough_headers stores rejected media in R2 and forwards x-musubi-quarantine-url", async () => {
    const bucket = new InMemoryR2Bucket();
    let forwardedQuarantineUrl: string | null = null;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-pt-media",
            metadata: { result: { decision: "ESCALATE", category: "Violence" } },
          }),
          { status: 200 },
        );
      }
      forwardedQuarantineUrl = (input as Request).headers.get("x-musubi-quarantine-url");
      return new Response("origin-ok", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx, flush } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/upload", {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: new Uint8Array([1, 2, 3, 4]),
      }),
      makeEnv({
        MUSUBI_DEFAULT_MODE: "passthrough_headers",
        QUARANTINE_BUCKET: bucket as unknown as R2Bucket,
      }),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(forwardedQuarantineUrl).toContain("/musubi-quarantine/");
    await flush();
    expect(bucket.store.size).toBe(1);
  });

  it("supports minimal MUSUBI_ROUTES_JSON with only pathPattern (defaulting methods and extract)", async () => {
    let seenText: string | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        const body = JSON.parse(String(init?.body)) as { data: { text?: string } };
        seenText = body.data.text;
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-min-route",
            metadata: { result: { decision: "REJECT", category: "Spam" } },
          }),
          { status: 200 },
        );
      }
      return new Response("origin", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/messages/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "spammy dm" }),
      }),
      makeEnv({
        MUSUBI_DEFAULT_MODE: "block",
        MUSUBI_ROUTES_JSON: JSON.stringify([{ pathPattern: "/api/messages*" }]),
      }),
      ctx,
    );

    expect(seenText).toBe("spammy dm");
    expect(res.status).toBe(422);
  });

  it("defaults safely to shadow mode if MUSUBI_DEFAULT_MODE has a typo", async () => {
    let originCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-typo",
            metadata: { result: { decision: "REJECT", category: "Spam" } },
          }),
          { status: 200 },
        );
      }
      originCalls++;
      return new Response("origin-ok", { status: 201 });
    };

    const worker = createWorker(mockFetch);
    const { ctx, flush } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/posts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      }),
      makeEnv({ MUSUBI_DEFAULT_MODE: "blocking" as unknown as Env["MUSUBI_DEFAULT_MODE"] }),
      ctx,
    );

    expect(res.status).toBe(201);
    expect(originCalls).toBe(1);
    await flush();
  });

  it("skips oversized R2 objects in queue() and acks without retrying", async () => {
    let musubiCalls = 0;
    const mockFetch: typeof fetch = async () => {
      musubiCalls++;
      return new Response("{}", { status: 200 });
    };
    const fakeSource = {
      async get() {
        return {
          size: 20 * 1024 * 1024, // 20 MB > 8 MB limit
          httpMetadata: { contentType: "image/jpeg" },
          async arrayBuffer() {
            throw new Error("should not buffer oversized object");
          },
        };
      },
    } as unknown as R2Bucket;

    let acked = false;
    let retried = false;
    const batch = {
      messages: [
        {
          body: { account: "a", bucket: "uploads", object: { key: "huge.jpg", size: 20 * 1024 * 1024, eTag: "1" }, action: "PutObject", eventTime: "" },
          ack: () => { acked = true; },
          retry: () => { retried = true; },
        },
      ],
    } as unknown as MessageBatch<R2EventMessage>;

    const worker = createWorker(mockFetch);
    await worker.queue(batch, makeEnv({ SOURCE_BUCKET: fakeSource }));

    expect(acked).toBe(true);
    expect(retried).toBe(false);
    expect(musubiCalls).toBe(0);
  });

  it("quarantine read neutralizes SVG uploads with CSP sandbox, nosniff, and attachment disposition", async () => {
    const bucket = new InMemoryR2Bucket();
    const svgBytes = new TextEncoder().encode("<svg onload=alert(1)></svg>").buffer as ArrayBuffer;
    await bucket.put("quarantine/svg-xss-id", svgBytes, {
      httpMetadata: { contentType: "image/svg+xml" },
    });

    const env = makeEnv({ QUARANTINE_BUCKET: bucket as unknown as R2Bucket });
    const { signQuarantineId } = await import("../src/quarantine");
    const sig = await signQuarantineId("svg-xss-id", env.QUARANTINE_HMAC_SECRET!);

    const worker = createWorker(async () => new Response("origin"));
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request(`https://app.example.com/musubi-quarantine/svg-xss-id?sig=${sig}`),
      env,
      ctx,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe("attachment");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("skips buffering oversized JSON payloads based on Content-Length", async () => {
    let musubiCalls = 0;
    let originCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai")) {
        musubiCalls++;
        return new Response("{}", { status: 200 });
      }
      originCalls++;
      return new Response("origin-ok", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/posts", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(5 * 1024 * 1024), // 5 MB > 1 MB text cap
        },
        body: JSON.stringify({ text: "small body with large header" }),
      }),
      makeEnv({ MUSUBI_DEFAULT_MODE: "block" }),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(originCalls).toBe(1);
    expect(musubiCalls).toBe(0);
  });

  it("returns 400 on malformed percent-encoding in quarantine URL instead of throwing 500", async () => {
    const worker = createWorker(async () => new Response("origin"));
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/musubi-quarantine/%E0%A4%A?sig=abc"),
      makeEnv(),
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("sanitizes multiline reasons in passthrough_headers so Headers.set never throws", async () => {
    let forwardedReason: string | null = null;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-multiline",
            metadata: { result: { decision: "REJECT", category: "Spam", reason: "Line one\r\nLine two" } },
          }),
          { status: 200 },
        );
      }
      forwardedReason = (input as Request).headers.get("x-musubi-reason");
      return new Response("origin-ok", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/comments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ comment: "test" }),
      }),
      makeEnv({ MUSUBI_DEFAULT_MODE: "passthrough_headers" }),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(forwardedReason).toBe("Line one Line two");
  });

  it("collects all media files and duplicate text fields across multipart uploads and quarantines every file", async () => {
    const bucket = new InMemoryR2Bucket();
    let capturedData: Record<string, unknown> | undefined;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        const body = JSON.parse(String(init?.body));
        capturedData = body.data;
        return new Response(
          JSON.stringify({
            status: "success",
            decisionId: "dec-multi",
            metadata: { result: { decision: "REJECT", category: "Explicit", reason: "Second image violated policy." } },
          }),
          { status: 200 },
        );
      }
      throw new Error("origin should not be called on block_and_quarantine reject");
    };

    const form = new FormData();
    form.append("caption", "benign caption");
    form.append("caption", "hidden violating caption");
    form.append("file", new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }));
    form.append("file", new File([new Uint8Array([4, 5, 6])], "b.jpg", { type: "image/jpeg" }));
    form.append("avatar", new File([new Uint8Array([7, 8, 9])], "c.webp", { type: "image/webp" }));

    const env = makeEnv({
      MUSUBI_DEFAULT_MODE: "block_and_quarantine",
      QUARANTINE_BUCKET: bucket as unknown as R2Bucket,
    });
    const worker = createWorker(mockFetch);
    const { ctx, flush } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/upload", { method: "POST", body: form }),
      env,
      ctx,
    );

    expect(res.status).toBe(422);
    await flush();

    expect(capturedData?.text).toBe("benign caption\n\nhidden violating caption");
    expect(capturedData?.imageBase64).toEqual(["AQID", "BAUG", "BwgJ"]);
    expect(capturedData?.contentType).toEqual(["image/png", "image/jpeg", "image/webp"]);
    const qUrls = capturedData?.quarantineUrl as string[];
    expect(Array.isArray(qUrls)).toBe(true);
    expect(qUrls).toHaveLength(3);

    // Every quarantined file should be readable via its signed URL
    const expectedBytes = [
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ];
    for (let i = 0; i < qUrls.length; i++) {
      const qRes = await worker.fetch(new Request(qUrls[i]), env, ctx);
      expect(qRes.status).toBe(200);
      expect([...new Uint8Array(await qRes.arrayBuffer())]).toEqual(expectedBytes[i]);
    }
  });

  it("collects all duplicate values for URL-encoded form fields", async () => {
    let capturedText: string | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        capturedText = JSON.parse(String(init?.body)).data.text;
        return new Response(
          JSON.stringify({ status: "success", metadata: { result: { decision: "ALLOW" } } }),
          { status: 200 },
        );
      }
      return new Response("origin-ok", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/comments", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "comment=first+part&comment=second+part",
      }),
      makeEnv({ MUSUBI_DEFAULT_MODE: "block" }),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(capturedText).toBe("first part\n\nsecond part");
  });

  it("normalizes duplicate slashes, percent-encoding, and case in route matching", async () => {
    let musubiCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        musubiCalls++;
        return new Response(
          JSON.stringify({ status: "success", metadata: { result: { decision: "REJECT", category: "Spam", reason: "Blocked" } } }),
          { status: 200 },
        );
      }
      throw new Error("origin should not be reached");
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const env = makeEnv({ MUSUBI_DEFAULT_MODE: "block" });

    for (const path of ["//api/posts", "/api/%70osts", "/API/POSTS"]) {
      const res = await worker.fetch(
        new Request(`https://app.example.com${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "buy crypto" }),
        }),
        env,
        ctx,
      );
      expect(res.status).toBe(422);
    }
    expect(musubiCalls).toBe(3);
  });

  it("extracts JSON from +json media types such as application/vnd.api+json", async () => {
    let capturedText: string | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        capturedText = JSON.parse(String(init?.body)).data.text;
        return new Response(
          JSON.stringify({ status: "success", metadata: { result: { decision: "REJECT", category: "Spam", reason: "No" } } }),
          { status: 200 },
        );
      }
      return new Response("origin-ok", { status: 200 });
    };

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/posts", {
        method: "POST",
        headers: { "content-type": "application/vnd.api+json; charset=utf-8" },
        body: JSON.stringify({ text: "sneaky vendor json" }),
      }),
      makeEnv({ MUSUBI_DEFAULT_MODE: "block" }),
      ctx,
    );

    expect(res.status).toBe(422);
    expect(capturedText).toBe("sneaky vendor json");
  });

  it("enforces streaming body limit when Content-Length header is absent", async () => {
    let musubiCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai")) {
        musubiCalls++;
        return new Response("{}", { status: 200 });
      }
      return new Response("origin-ok", { status: 200 });
    };

    const oversized = `{"text":"${"a".repeat(1.2 * 1024 * 1024)}"}`;
    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/posts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: oversized,
      }),
      makeEnv({ MUSUBI_DEFAULT_MODE: "block" }),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(musubiCalls).toBe(0);
  });

  it("caps multipart file extraction at MAX_MEDIA_FILES (10)", async () => {
    let capturedImages: unknown;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.musubilabs.ai/api/v1/review")) {
        capturedImages = JSON.parse(String(init?.body)).data.imageBase64;
        return new Response(
          JSON.stringify({ status: "success", metadata: { result: { decision: "ALLOW" } } }),
          { status: 200 },
        );
      }
      return new Response("origin-ok", { status: 200 });
    };

    const form = new FormData();
    for (let i = 0; i < 15; i++) {
      form.append("file", new File([new Uint8Array([i + 1])], `f${i}.png`, { type: "image/png" }));
    }

    const worker = createWorker(mockFetch);
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      new Request("https://app.example.com/api/upload", { method: "POST", body: form }),
      makeEnv({ MUSUBI_DEFAULT_MODE: "block" }),
      ctx,
    );

    expect(res.status).toBe(200);
    expect(Array.isArray(capturedImages)).toBe(true);
    expect((capturedImages as string[]).length).toBe(10);
  });

  it("quarantine read sets Referrer-Policy: no-referrer and rejects invalid IDs", async () => {
    const bucket = new InMemoryR2Bucket();
    const pngBytes = new Uint8Array([137, 80, 78, 71]).buffer as ArrayBuffer;
    await bucket.put("quarantine/valid-id-1234", pngBytes, {
      httpMetadata: { contentType: "image/png" },
    });

    const env = makeEnv({ QUARANTINE_BUCKET: bucket as unknown as R2Bucket });
    const { signQuarantineId } = await import("../src/quarantine");
    const validSig = await signQuarantineId("valid-id-1234", env.QUARANTINE_HMAC_SECRET!);
    const badIdSig = await signQuarantineId("../etc/passwd", env.QUARANTINE_HMAC_SECRET!);

    const worker = createWorker(async () => new Response("origin"));
    const { ctx } = makeCtx();

    const okRes = await worker.fetch(
      new Request(`https://app.example.com/musubi-quarantine/valid-id-1234?sig=${validSig}`),
      env,
      ctx,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("referrer-policy")).toBe("no-referrer");

    const badRes = await worker.fetch(
      new Request(`https://app.example.com/musubi-quarantine/..%2Fetc%2Fpasswd?sig=${badIdSig}`),
      env,
      ctx,
    );
    expect(badRes.status).toBe(401);
  });
});
