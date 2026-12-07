# Reference

Lookup material for the Musubi Cloudflare Worker. For setup, start with the [5-Minute Quickstart](../QUICKSTART.md). For what the Worker does and which mode to choose, see the [README](../README.md).

- [Settings](#settings)
- [Routes and error format](#routes-and-error-format)
- [Workflow input and output contract](#workflow-input-and-output-contract)
- [Security details](#security-details)

---

## Settings

Set variables in the `vars` block of [wrangler.jsonc](../wrangler.jsonc) and secrets with `npx wrangler secret put <NAME>`.

| Variable / Secret | Default | Description |
|---|---|---|
| `MUSUBI_WORKFLOW` | *(required)* | Name of the workflow in your Musubi dashboard. |
| `MUSUBI_API_KEY` *(secret)* | *(required)* | Your Musubi API key. |
| `MUSUBI_DEFAULT_MODE` | `"shadow"` | `shadow`, `block`, `allow_and_callback`, `block_and_quarantine`, `passthrough_headers`, or `silent_drop`. |
| `MUSUBI_ROLLOUT_PERCENT` | `"100"` | Percentage of traffic (`0`–`100`) that gets the configured mode. |
| `MUSUBI_FALLBACK_MODE` | `"passthrough"` | What the rest of the traffic gets: `"passthrough"` (skip Musubi) or `"shadow"`. |
| `MUSUBI_FAIL_OPEN` | `"true"` | In the modes that wait for Musubi's decision, pass the request to your origin when Musubi times out or errors. Set to `"false"` to reject it instead. |
| `MUSUBI_TIMEOUT_MS` | `"1500"` | Timeout for each call to Musubi, in every mode. |
| `MUSUBI_ROUTES_JSON` | *(optional)* | JSON array of route rules that replaces `DEFAULT_ROUTES` in [src/config.ts](../src/config.ts). |
| `MUSUBI_CALLBACK_URL` | *(optional)* | Webhook URL for `allow_and_callback` mode. |
| `MUSUBI_CALLBACK_SECRET` *(secret)* | *(optional)* | Signs `allow_and_callback` webhook bodies (`X-Musubi-Signature`). |
| `QUARANTINE_HMAC_SECRET` *(secret)* | *(optional)* | Signs R2 quarantine links. Required for R2 quarantine. |
| `QUARANTINE_PATH_PREFIX` | `"/musubi-quarantine"` | Path the Worker serves quarantine links from. Attach `yourapp.com/musubi-quarantine*` to the Worker in Cloudflare Dashboard when R2 quarantine is enabled. |
| `MUSUBI_ORG_ID` *(secret)* | *(optional)* | Only needed if your API key spans multiple Musubi organizations. |
| `MUSUBI_API_URL` | `"https://api.musubilabs.ai"` | Musubi API base URL. Leave as is. |
| `MUSUBI_ENVIRONMENT` | `"prod"` | Environment label sent with each request. Leave as is. |
| `ORIGIN_URL` | *(optional)* | Forwards to a different origin, for local development (`npm run dev`). |

R2 bindings, both optional and declared in `wrangler.jsonc`: `QUARANTINE_BUCKET` (where rejected media is saved) and `SOURCE_BUCKET` (an uploads bucket to scan through R2 Event Notifications).

---

## Routes and error format

By default the Worker checks `/api/posts*` (`POST`, `PUT`, `PATCH`), `/api/comments*` (`POST`, `PUT`), and `/api/upload*` (`POST`, `PUT`). There are two places to change that. Pick one.

**In code (recommended if you deploy with Wrangler).** Edit `DEFAULT_ROUTES` in [src/config.ts](../src/config.ts). This gives full control over field names, per-route workflows, rollout percentages, and the error your frontend receives:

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

**In a variable (no code edits).** Set `MUSUBI_ROUTES_JSON` to a JSON array. It **replaces** the built-in routes, so list every route you want checked. Methods (`POST`/`PUT`/`PATCH`) and common text and file field names are filled in for you:

```json
[{"pathPattern": "/api/messages*"}, {"pathPattern": "/api/profile*", "mode": "block"}]
```

> **Dashboard edits don't survive a deploy.** Variables you change in the Cloudflare Dashboard take effect immediately, but the next `npx wrangler deploy` resets them to what's in `wrangler.jsonc`. If you deploy with Wrangler, keep your settings in `wrangler.jsonc` and `src/config.ts`.

**Error format.** Set `errorTemplate` to the validation error your app already returns, and your frontend displays moderation rejections with no client changes. `{{reason}}` and `{{category}}` are filled in from Musubi's decision. Without a template, blocked requests get:

```json
{ "error": { "code": "CONTENT_POLICY_VIOLATION", "message": "<reason>", "category": "<category>" } }
```

with HTTP status `422`.

---

## Workflow input and output contract

### What the Worker sends (`POST /api/v1/review`)

```json
{
  "environment": "prod",
  "id": "<unique ID the Worker generates per request>",
  "subjectId": "<value of the user ID header, if present>",
  "data": {
    "workflow": "<MUSUBI_WORKFLOW>",
    "text": "extracted text (if present)",
    "imageBase64": "base64 string (or string[] when multiple files are uploaded)",
    "contentType": "image/jpeg (or string[] when multiple files are uploaded)",
    "quarantineUrl": "https://your-domain/musubi-quarantine/<id>?sig=... (or string[] for multiple files, if R2 quarantine is enabled)",
    "route": "POST /api/posts",
    "clientIp": "203.0.113.10"
  }
}
```

Your workflow reads its inputs from `data`. When several configured text fields are present, they are joined into `data.text`.

### What the Worker reads back

Your workflow's final `respond` step returns a decision:

```json
{
  "decision": "REJECT",
  "category": "Harassment",
  "reason": "Direct personal attacks are not allowed."
}
```

| `decision` value | The Worker treats it as |
|---|---|
| `REJECT`, `BLOCK`, `BAN`, `DENY` | Reject |
| `ESCALATE`, `REVIEW`, `HOLD` | Escalate to human review |
| `ALLOW`, `APPROVE`, or anything else | Allow |

A PolicyAI result passed straight through also works: `{ "assessment": "FLAGGED", "label": "...", "reason": "..." }` is a reject, and `"CLEAR"` is an allow.

### Callback webhook payload

In `allow_and_callback` mode, when Musubi rejects or escalates a request, the Worker POSTs this JSON to `MUSUBI_CALLBACK_URL`:

```json
{
  "itemId": "<same ID sent to your origin in the X-Musubi-Item-Id header>",
  "decisionId": "...",
  "runId": "...",
  "verdict": "REJECT",
  "category": "Harassment",
  "reason": "Direct personal attacks are not allowed.",
  "subjectId": "user-123",
  "route": "POST /api/posts",
  "quarantineUrl": "https://your-domain/musubi-quarantine/<id>?sig=...",
  "originStatus": 201
}
```

Your origin receives the original request with an `X-Musubi-Item-Id` header; store it so the webhook can find the content to remove. If you set `MUSUBI_CALLBACK_SECRET`, the webhook carries an `X-Musubi-Signature` header: the hex HMAC-SHA256 of the body.

---

## Security details

- **Fails open by default.** If Musubi times out or errors, the request goes to your origin. In the modes that wait for Musubi's decision, it carries an `X-Musubi-Verdict: FAIL_OPEN` header. A missing workflow name or API key, or an invalid `MUSUBI_ROUTES_JSON`, also passes traffic through and logs an error. An unknown mode falls back to `shadow`.
- **Auth headers and cookies stay private.** The original request (including `Authorization` headers, cookies, and unconfigured fields) is forwarded untouched to your origin. Musubi only receives the extracted text/media, route, optional `subjectId`, and `clientIp`.
- **No header spoofing.** The Worker strips any client-supplied `x-musubi-*` headers before forwarding to your origin. To prevent attackers from bypassing Cloudflare and sending headers directly to your origin, restrict origin ingress to Cloudflare IPs or use a Cloudflare Tunnel.
- **Trusted user IDs.** `subjectIdHeader` (`x-user-id` by default) is used for sticky rollout bucketing and audit attribution. Only rely on it for security decisions if it is set or overwritten by a trusted upstream gateway (such as Cloudflare Access), not raw client traffic.
- **Sandboxed quarantine links.** `/musubi-quarantine/<id>` validates the ID format and requires a valid HMAC signature. Responses carry `Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, and `Referrer-Policy: no-referrer`. Only common raster images display inline; everything else (SVG, HTML, PDF) is forced to download.
