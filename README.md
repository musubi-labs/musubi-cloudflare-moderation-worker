# Musubi Moderation for Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/musubi-labs/cloudflare-moderation-worker)

Add AI content moderation, AI-generated media detection, and human review workflows to any app behind Cloudflare — **without changing a line of your backend code**.

> **Want to see it first?** Open the [interactive edge simulator](docs/index.html) to toggle modes and rollout percentages live.  
> **Ready to deploy?** Follow the copy-paste [5-Minute Quickstart](QUICKSTART.md).

If your domain already runs through Cloudflare (or stores uploads in Cloudflare R2), you can test Musubi on live traffic in **5 minutes** with zero user impact, then turn on automated blocking or alerts whenever you're ready.

---

## Why run moderation at the edge?

- **No backend changes.** Attach this Worker to the routes that accept user content (`POST /api/posts`, `/api/comments`, `/api/upload`). Your servers stay untouched.
- **Test safely on live traffic.** Start in `shadow` mode (even on just 1% or 10% of traffic) to evaluate real posts and uploads in the background with **0 ms added latency** before blocking anything.
- **Update policies without redeploying.** The Worker calls your Musubi Workflow, so your Trust & Safety team can edit plain-language rules, add AI-content detection, or route borderline cases to human review without touching Cloudflare again.
- **Keep your media in your own account.** Optionally save rejected uploads to a private R2 bucket you own (with automatic expiry) so moderators can handle appeals and compliance without Musubi storing your raw media.
- **Safe by default.** Configurable timeouts and fail-open behavior ensure an upstream issue or config typo never breaks your app.

---

## How it works

```text
User request (POST /api/posts or /api/upload)
        │
        ▼
┌───────────────────────────────────────┐
│   Cloudflare Edge (Musubi Worker)     │
│   • Reads configured text or media    │
└───────┬───────────────────────┬───────┘
        │                       │
        ▼                       ▼
┌───────────────────┐   ┌───────────────────────────────┐
│  Musubi Workflow  │   │  Your Origin Server           │
│  • Policy models  │   │  • Receives clean requests    │
│  • AI detection   │   │  • No SDK or backend changes  │
│  • Review Console │   └───────────────────────────────┘
└───────┬───────────┘
        │
        ▼ (optional, if media is rejected)
┌───────────────────────────────────────┐
│  Your Private R2 Quarantine Bucket    │
│  • Stores rejected media for appeals  │
│  • Auto-expires on your schedule      │
└───────────────────────────────────────┘
```

---

## 5-minute quickstart

### Prerequisites
- A domain proxied through Cloudflare (orange-cloud DNS).
- A **Musubi API key** and a **Musubi Workflow name** from your Musubi dashboard.
- Node.js 20+ and a Cloudflare account (`npx wrangler login`).

### 1. Set your Musubi Workflow name

Open [wrangler.jsonc](wrangler.jsonc) and replace `"your-workflow-name"` with the workflow name from your Musubi dashboard:

```jsonc
"vars": {
  "MUSUBI_WORKFLOW": "my-moderation-workflow",
  "MUSUBI_DEFAULT_MODE": "shadow"
}
```

*(You can also change `MUSUBI_WORKFLOW` anytime in **Cloudflare Dashboard → Workers → Settings → Variables**, or assign different workflows per route in [src/config.ts](src/config.ts).)*

### 2. Add your Musubi API key & deploy

```bash
npm install
npx wrangler secret put MUSUBI_API_KEY
npx wrangler deploy
```

### 3. Attach to a route

In **Cloudflare Dashboard → Workers Routes**, attach `musubi-moderation-worker` to the route you want to observe (for example, `app.yourdomain.com/api/posts*`).

Unmatched routes pass straight through untouched. Because `MUSUBI_DEFAULT_MODE` defaults to `"shadow"`, your users experience zero latency and zero blocking while verdicts begin flowing into your Musubi dashboard.

---

## Choose your rollout mode

Start in `shadow`, then switch `MUSUBI_DEFAULT_MODE` (or override per route) when ready:

| Mode | Added latency | What happens | Best for |
|---|---|---|---|
| **`shadow`** | **0 ms** | Forwards immediately; evaluates in the background. | **Start here.** Live accuracy testing with zero user impact. |
| **`block`** | ~20–50 ms | Evaluates inline; rejects violations with your app's own `400`/`422` error JSON before hitting origin. | Pre-publish blocking for posts, comments, and bios. |
| **`allow_and_callback`** | **0 ms** | Forwards immediately; on violation, sends a webhook to your backend for post-publish takedown. | Zero-latency UX with automated async removal. |

<details>
<summary><strong>More modes</strong> (media quarantine, custom app handling, silent drop, R2 queue)</summary>

| Mode | Added latency | What happens | Best for |
|---|---|---|---|
| **`block_and_quarantine`** | ~20–50 ms | Same as `block`, plus saves rejected media to your private R2 bucket so moderators can review it in Musubi for appeals and compliance. | Pre-publish blocking for image and media uploads. |
| **`passthrough_headers`** | ~20–50 ms | Evaluates inline and forwards the verdict in request headers (`X-Musubi-Verdict`, `X-Musubi-Category`, `X-Musubi-Reason`, `X-Musubi-Decision-Id`, `X-Musubi-Quarantine-Url`). | Holding flagged posts in a pending queue or applying step-up friction in your app. |
| **`silent_drop`** | ~20–50 ms | Drops violations before origin and returns a synthetic `200 OK` (`{ "ok": true }`). | Stopping spammers and bots without tipping them off. |

For files uploaded directly to **Cloudflare R2**, the Worker also includes a `queue()` consumer for **R2 Event Notifications** that scans new objects, moves violations to your quarantine bucket, and deletes them from the public bucket.

</details>

### Gradual percentage rollouts

Ramp any mode gradually (for example, 1% → 10% → 100%) using `MUSUBI_ROLLOUT_PERCENT` and `MUSUBI_FALLBACK_MODE` (or per-route `rolloutPercent` and `fallbackMode`):

- **1% shadow pilot on high-traffic apps:** `MUSUBI_DEFAULT_MODE = "shadow"`, `MUSUBI_ROLLOUT_PERCENT = "1"`, `MUSUBI_FALLBACK_MODE = "passthrough"`. The other 99% passes straight to origin without even parsing the request body.
- **10% canary enforcement:** `MUSUBI_DEFAULT_MODE = "block"`, `MUSUBI_ROLLOUT_PERCENT = "10"`, `MUSUBI_FALLBACK_MODE = "shadow"`. 10% of users are blocked inline while the other 90% stays in shadow.
- **Sticky per user:** When `subjectIdHeader` (e.g. `x-user-id`) is configured, the same user consistently stays in the same rollout bucket.

---

## Optional: save rejected media in your own R2 bucket

If you block image uploads and want moderators to inspect rejected files for appeals or DSA compliance without Musubi storing your raw media:

1. Create a private R2 bucket (and set a 30- or 90-day lifecycle expiry rule in Cloudflare Dashboard):
   ```bash
   npx wrangler r2 bucket create musubi-quarantine
   ```
2. Uncomment the `r2_buckets` block in [wrangler.jsonc](wrangler.jsonc).
3. Add a random secret to sign quarantine links and redeploy:
   ```bash
   openssl rand -hex 32 | npx wrangler secret put QUARANTINE_HMAC_SECRET
   npx wrangler deploy
   ```

---

## Customizing routes & error format

The fastest way to add your own routes in the Cloudflare Dashboard is `MUSUBI_ROUTES_JSON` — `methods` (`POST`/`PUT`/`PATCH`) and common text/file field names are filled in automatically:

```json
[{"pathPattern": "/api/messages*"}, {"pathPattern": "/api/profile*", "mode": "block"}]
```

For full control over field names, per-route workflows, rollout percentages, or your frontend's native validation error JSON, edit `DEFAULT_ROUTES` in [src/config.ts](src/config.ts):

```ts
{
  methods: ["POST"],
  pathPattern: "/api/posts*",
  workflow: "posts-moderation", // optional override of MUSUBI_WORKFLOW
  mode: "block",
  rolloutPercent: 10,
  fallbackMode: "shadow",
  extract: {
    textFields: ["text", "caption"],
    fileFields: ["image"],
    subjectIdHeader: "x-user-id",
  },
  errorTemplate: {
    status: 422,
    body: { error: { message: "{{reason}}", category: "{{category}}" } },
  },
}
```

Because `errorTemplate` matches your app's existing `400`/`422` validation JSON, your frontend displays moderation errors natively with no client code changes.

---

## Test locally in 30 seconds

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your MUSUBI_API_KEY and MUSUBI_WORKFLOW

npm run smoke   # 2-second check that your API key & workflow respond
npm run dev     # Start local Cloudflare Worker on http://localhost:8787
```

In another terminal:

```bash
curl -X POST http://localhost:8787/api/comments \
  -H "content-type: application/json" \
  -d '{"comment": "Hello world!"}'
```

Run the automated test suite:

```bash
npm run typecheck   # TypeScript check
npm test            # Unit + integration tests (all modes, rollout %, forms, fail-open, R2 queue)
```

---

## Workflow input fields

When the Worker invokes your Musubi Workflow (`POST /api/v1/review`), it passes the following fields in `data`:

```json
{
  "workflow": "<MUSUBI_WORKFLOW>",
  "text": "extracted text (if present)",
  "imageBase64": "base64-encoded media (if present)",
  "contentType": "image/jpeg",
  "quarantineUrl": "https://your-domain/musubi-quarantine/<id>?sig=... (if R2 quarantine is enabled)",
  "route": "POST /api/posts",
  "clientIp": "203.0.113.10"
}
```

If `subjectIdHeader` (e.g. `x-user-id`) is present, it is passed as top-level `subjectId`.

---

## Configuration reference

| Variable / Secret | Default | Description |
|---|---|---|
| `MUSUBI_WORKFLOW` | *(required)* | Name of the workflow in your Musubi dashboard. |
| `MUSUBI_API_KEY` *(secret)* | *(required)* | Your Musubi API key. |
| `MUSUBI_DEFAULT_MODE` | `"shadow"` | `shadow`, `block`, `allow_and_callback`, `block_and_quarantine`, `passthrough_headers`, or `silent_drop`. |
| `MUSUBI_ROLLOUT_PERCENT` | `"100"` | Percentage of traffic (`0`–`100`) that receives the configured mode. |
| `MUSUBI_FALLBACK_MODE` | `"passthrough"` | Behavior for traffic outside `MUSUBI_ROLLOUT_PERCENT` (`"passthrough"` or `"shadow"`). |
| `MUSUBI_FAIL_OPEN` | `"true"` | When `"true"`, upstream timeouts or errors pass the request to origin. |
| `MUSUBI_TIMEOUT_MS` | `"1500"` | Timeout for synchronous moderation calls. |
| `MUSUBI_ROUTES_JSON` | *(optional)* | JSON array of route rules overriding `DEFAULT_ROUTES` in [src/config.ts](src/config.ts). |
| `MUSUBI_CALLBACK_URL` | *(optional)* | Webhook URL called on violation in `allow_and_callback` mode (pairs with `X-Musubi-Item-Id` sent to origin). |
| `MUSUBI_CALLBACK_SECRET` *(secret)* | *(optional)* | Secret used to sign `allow_and_callback` webhook bodies (`X-Musubi-Signature` HMAC-SHA256). |
| `QUARANTINE_HMAC_SECRET` *(secret)* | *(optional)* | Secret signing authenticated R2 quarantine URLs (`/musubi-quarantine/<id>?sig=...`). |
| `MUSUBI_ORG_ID` *(secret)* | *(optional)* | Only needed if your API key spans multiple Musubi organizations. |
| `ORIGIN_URL` | *(optional)* | Override origin URL for local development (`npm run dev`). |

---

## What this covers (and what still needs a direct API call)

- **Works with zero backend code:** Any HTTP `POST`/`PUT`/`PATCH` JSON, URL-encoded form, multipart/raw media upload (up to 8 MB inline), or plain text passing through Cloudflare, plus any file landing in Cloudflare R2.
- **Still requires direct integration:** Direct-to-S3 presigned uploads that bypass Cloudflare, third-party WebSocket chat/video SDKs, and multi-turn conversation or behavioral scam-account models that require full account history from your database.

---

## Additional guides

- [Overview for Trust & Safety and Product Leaders](docs/overview-for-ts-leaders.md) — non-technical summary of the shadow pilot, gradual rollout, and appeals/DSA compliance.
- [Cloudflare Partnership Brief](docs/cloudflare-partnership-brief.md) — how this Worker connects to Cloudflare R2, Malicious Uploads Detection, and Workers AI Partner Models.
- [GTM & Sales Outreach Snippets](docs/gtm-outreach-snippets.md) — ready-to-use discovery questions and outreach blurbs for prospects behind Cloudflare.
