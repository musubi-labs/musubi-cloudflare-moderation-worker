# 5-Minute Quickstart

Get Musubi evaluating live Cloudflare traffic in **shadow mode** in 5 minutes. Shadow mode adds 0 ms of latency and blocks nothing.

## Before you start

You need:

- [ ] A domain proxied through Cloudflare (orange-cloud DNS). Cloudflare's free Workers plan (100k requests/day) is enough for a shadow pilot; Workers Paid ($5/mo) is needed for higher volume or R2/Queues.
- [ ] Your **Musubi API key**
- [ ] The name of a **Musubi Workflow** from your Musubi dashboard (a workflow runs your plain-English policies, AI detection, and human review, and logs every verdict in **Decision History**)
- [ ] For CLI deploy (Option B): Node.js 20+ and a Cloudflare login (`npx wrangler login`)

> **Don't have a Musubi API key yet?** Email [sales@musubilabs.ai](mailto:sales@musubilabs.ai?subject=Cloudflare%20Moderation%20Trial%20API%20Key) with a quick note on what you'd like to moderate. Our team will send a trial API key and starter workflow the same day.

---

## Option A: 1-click deploy (Cloudflare Dashboard)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/musubi-labs/musubi-cloudflare-moderation-worker)

1. Click **Deploy to Cloudflare** above to copy and deploy this Worker into your Cloudflare account.
2. In the Cloudflare Dashboard, open **Workers & Pages → `musubi-moderation-worker` → Settings → Variables and Secrets** and set:
   - `MUSUBI_WORKFLOW` *(Text)* — your workflow name from the Musubi dashboard.
   - `MUSUBI_API_KEY` *(Secret)* — your Musubi API key.
   - `MUSUBI_ROUTES_JSON` *(Text, if your path isn't `/api/posts*`, `/api/comments*`, or `/api/upload*`)* — for example: `[{"pathPattern": "/v1/messages*"}]`.
3. Open **Settings → Domains & Routes** and add the matching route (for example, `yourapp.com/v1/messages*`).
4. **Verify it's working:** submit a test post or upload to that route and confirm the decision appears in Musubi's **Decision History** (or stream Worker logs under **Observability / Logs**).

---

## Option B: Deploy with Wrangler (CLI)

### Step 1: Clone and install

```bash
git clone https://github.com/musubi-labs/musubi-cloudflare-moderation-worker.git
cd musubi-cloudflare-moderation-worker
npm install
```

### Step 2: Set your workflow name and route

Open [wrangler.jsonc](wrangler.jsonc) and replace `"your-workflow-name"` with the workflow name from your Musubi dashboard:

```jsonc
"vars": {
  "MUSUBI_WORKFLOW": "my-moderation-workflow",
  "MUSUBI_DEFAULT_MODE": "shadow"
}
```

By default the Worker matches `/api/posts*` (`POST`, `PUT`, `PATCH`), `/api/comments*` (`POST`, `PUT`), and `/api/upload*` (`POST`, `PUT`). **If your app uses a different path**, update `DEFAULT_ROUTES` in [src/config.ts](src/config.ts) (or set `MUSUBI_ROUTES_JSON` in `wrangler.jsonc`) before deploying — otherwise unmatched requests will pass through unchecked. See [Routes and error format](docs/reference.md#routes-and-error-format).

### Step 3: Check your key and workflow

```bash
MUSUBI_API_KEY="paste-your-key" \
MUSUBI_WORKFLOW="my-moderation-workflow" \
npm run smoke
```

You should see `Success (XX ms)` and a JSON response from your workflow.

### Step 4: Deploy, attach a route, and verify

```bash
npx wrangler secret put MUSUBI_API_KEY
npx wrangler deploy
```

Then in the Cloudflare Dashboard, open **Workers & Pages → `musubi-moderation-worker` → Settings → Domains & Routes** and add the route you configured in Step 2 (for example, `yourapp.com/api/posts*`).

**Verify it's working:** send a test request to that route (or watch live logs with `npx wrangler tail`), then open **Decision History** in your Musubi dashboard to confirm the verdict arrived.

---

## How your request maps to your Musubi Workflow

The Worker reads text and media from JSON, HTML forms (`x-www-form-urlencoded`), multipart uploads, and raw image or PDF bodies, then sends them to your workflow:

| In your app's request | Fallback field names (`MUSUBI_ROUTES_JSON` without `extract`) | Sent to your workflow as |
|---|---|---|
| Text field (JSON or form) | `text`, `content`, `body`, `comment`, `caption`, `message`, `description`, `title` | `data.text` |
| Uploaded file, or a raw image/PDF body | `file`, `image`, `avatar`, `media` | `data.imageBase64` and `data.contentType` |
| User ID header | `x-user-id` | `subjectId` (top level) |
| Method and path | — | `data.route`, for example `"POST /api/posts"` |
| Client IP | `cf-connecting-ip` | `data.clientIp` |
| R2 quarantine link, if enabled | — | `data.quarantineUrl` |

The three built-in routes in [src/config.ts](src/config.ts) (`DEFAULT_ROUTES`) use narrower per-route subsets (for example, `/api/comments*` checks `text`, `comment`, and `body` only). When several text fields are present, they are joined into `data.text`. All files in configured file fields are collected up to 7 MB combined and 10 files per request (sent as an array when multiple files are present); larger files pass through unchecked.

### Mapping custom or nested fields

If your API uses different field names, including nested JSON paths like `post.body_text`, add `extract` to the route in [src/config.ts](src/config.ts) or in `MUSUBI_ROUTES_JSON`:

```json
[
  {
    "pathPattern": "/api/messages*",
    "extract": {
      "textFields": ["post.title", "post.body_text"],
      "fileFields": ["attachment"],
      "subjectIdHeader": "x-account-id"
    }
  }
]
```

`extract` replaces the defaults for that route, so list every text field, file field, and the user ID header you need.

### What your Musubi Workflow returns

Your workflow's final `respond` step returns a decision such as `{ "decision": "REJECT", "category": "Harassment", "reason": "..." }`. The accepted values, and how the Worker treats each one, are in the [workflow contract](docs/reference.md#workflow-input-and-output-contract).

---

## Common next steps (copy-paste recipes)

Make these changes in the `vars` block of [wrangler.jsonc](wrangler.jsonc), then run `npx wrangler deploy`.

> You can also edit variables in the Cloudflare Dashboard (**Settings → Variables and Secrets**) and they take effect immediately. The next `npx wrangler deploy` resets them to what's in `wrangler.jsonc`, so keep the file up to date if you deploy with Wrangler.

### Start on just 1% or 10% of traffic

```jsonc
"MUSUBI_DEFAULT_MODE": "shadow",
"MUSUBI_ROLLOUT_PERCENT": "10",
"MUSUBI_FALLBACK_MODE": "passthrough"
```

### Check your own route paths

Edit `DEFAULT_ROUTES` in [src/config.ts](src/config.ts), or set `MUSUBI_ROUTES_JSON`. Both are explained, with examples, in [Routes and error format](docs/reference.md#routes-and-error-format).

### Turn on blocking for 10% of users (the other 90% stays in shadow)

```jsonc
"MUSUBI_DEFAULT_MODE": "block",
"MUSUBI_ROLLOUT_PERCENT": "10",
"MUSUBI_FALLBACK_MODE": "shadow"
```

To make blocked requests match the validation error your frontend already handles, set an `errorTemplate` on the route. See [Routes and error format](docs/reference.md#routes-and-error-format).

### Save rejected image uploads in your own private R2 bucket

```bash
npx wrangler r2 bucket create musubi-quarantine
openssl rand -hex 32 | npx wrangler secret put QUARANTINE_HMAC_SECRET
```

Then:

1. Uncomment the `r2_buckets` block in [wrangler.jsonc](wrangler.jsonc).
2. Set `MUSUBI_DEFAULT_MODE` to `"block_and_quarantine"`.
3. Run `npx wrangler deploy`.
4. In the Cloudflare Dashboard (**Workers & Pages → `musubi-moderation-worker` → Settings → Domains & Routes**), attach `yourapp.com/musubi-quarantine*` to the Worker so Musubi's Review Console can load signed quarantine links.
5. In **R2 → `musubi-quarantine` → Settings**, add a lifecycle rule that deletes objects after 30 or 90 days.

---

## Test locally before deploying

Optional. This runs the Worker on your machine against your real Musubi workflow.

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your MUSUBI_API_KEY and MUSUBI_WORKFLOW

npm run smoke   # checks that your API key and workflow respond
npm run dev     # starts the Worker on http://localhost:8787
```

In another terminal:

```bash
curl -X POST http://localhost:8787/api/comments \
  -H "content-type: application/json" \
  -d '{"comment": "Hello world!"}'
```

The example file runs in `block` mode and forwards allowed requests to `httpbin.org`, which echoes them back. A clean comment returns the echo; a violating one returns a `422` error.

Before committing changes, run the full check (typecheck, tests, and a Wrangler bundle dry run):

```bash
npm run check
```

---

## Troubleshooting

Watch the Worker's logs with `npx wrangler tail`.

| What you see | Fix |
|---|---|
| `MUSUBI_WORKFLOW is not configured` | Replace `"your-workflow-name"` in `wrangler.jsonc` and redeploy. |
| `MUSUBI_API_KEY secret is not set` | Run `npx wrangler secret put MUSUBI_API_KEY`. |
| Requests pass through without calling Musubi | Check that the path and method match a route in `src/config.ts` (or `MUSUBI_ROUTES_JSON`), and that the body contains one of the configured field names. |
| `failed to parse MUSUBI_ROUTES_JSON` | Fix the JSON array. Until then the Worker checks nothing and passes all traffic through. |
| Settings changed in the Dashboard disappeared | `npx wrangler deploy` resets variables to what's in `wrangler.jsonc`. Put the change there. |
| Large uploads never show a decision | Media over 7 MB combined (or >10 files) is not checked. Slow checks can also hit `MUSUBI_TIMEOUT_MS` (1500 ms by default). |
