# 5-Minute Quickstart

Get Musubi moderating live Cloudflare traffic in **shadow mode** (0 ms added latency, zero blocking) in four copy-paste steps.

## Before you start

You need three things:
- [ ] A domain proxied through Cloudflare (orange-cloud DNS) + `npx wrangler login`
- [ ] Your **Musubi API key**
- [ ] The name of a **Musubi Workflow** from your Musubi dashboard

---

## Step 1: Clone & install

```bash
git clone https://github.com/musubi-labs/cloudflare-moderation-worker.git
cd cloudflare-moderation-worker
npm install
```

## Step 2: Set your workflow name

Open [wrangler.jsonc](wrangler.jsonc) and replace `"your-workflow-name"` with the workflow name from your Musubi dashboard:

```jsonc
"vars": {
  "MUSUBI_WORKFLOW": "my-moderation-workflow",
  "MUSUBI_DEFAULT_MODE": "shadow"
}
```

## Step 3: Verify your key & workflow (2 seconds)

```bash
MUSUBI_API_KEY="paste-your-key" \
MUSUBI_WORKFLOW="my-moderation-workflow" \
npm run smoke
```

You should see `Success (XX ms)` and a JSON response from your workflow.

## Step 4: Deploy & attach to one route

```bash
npx wrangler secret put MUSUBI_API_KEY
npx wrangler deploy
```

Then in **Cloudflare Dashboard → Workers Routes**, click **Add route**:
- **Route:** `yourapp.com/api/posts*` *(replace with one route that receives user posts, comments, or uploads)*
- **Worker:** `musubi-moderation-worker`

Done. Traffic is now evaluated in the background (`shadow` mode) and decisions will appear in your Musubi dashboard.

---

## Common next steps (copy-paste recipes)

### 1. Start on just 1% or 10% of traffic
In **Cloudflare Dashboard → Workers → Settings → Variables** (or `wrangler.jsonc`):

```jsonc
"MUSUBI_DEFAULT_MODE": "shadow",
"MUSUBI_ROLLOUT_PERCENT": "10",
"MUSUBI_FALLBACK_MODE": "passthrough"
```

### 2. Add your own route paths without editing code
Set `MUSUBI_ROUTES_JSON` in Cloudflare Dashboard (`POST`/`PUT`/`PATCH` and common text/file field names are filled in automatically):

```json
[{"pathPattern": "/api/messages*"}, {"pathPattern": "/api/profile*"}]
```

### 3. Turn on 10% canary blocking (while 90% stays in shadow)
```jsonc
"MUSUBI_DEFAULT_MODE": "block",
"MUSUBI_ROLLOUT_PERCENT": "10",
"MUSUBI_FALLBACK_MODE": "shadow"
```

To make blocked requests match your frontend's existing `400`/`422` error JSON, edit `errorTemplate` in [src/config.ts](src/config.ts):

```ts
errorTemplate: {
  status: 422,
  body: { error: { message: "{{reason}}", category: "{{category}}" } },
}
```

### 4. Save rejected image uploads in your own private R2 bucket
```bash
npx wrangler r2 bucket create musubi-quarantine
openssl rand -hex 32 | npx wrangler secret put QUARANTINE_HMAC_SECRET
```

Uncomment the `r2_buckets` block in [wrangler.jsonc](wrangler.jsonc), set `MUSUBI_DEFAULT_MODE` to `"block_and_quarantine"`, and run `npx wrangler deploy`. Set a 30- or 90-day lifecycle expiry rule on `musubi-quarantine` in the Cloudflare Dashboard.

---

## Troubleshooting (`npx wrangler tail`)

| What you see | Fix |
|---|---|
| `MUSUBI_WORKFLOW is not configured` | Replace `"your-workflow-name"` in `wrangler.jsonc` (or Cloudflare Dashboard variables) and redeploy. |
| `MUSUBI_API_KEY secret is not set` | Run `npx wrangler secret put MUSUBI_API_KEY`. |
| Requests pass through without calling Musubi | Check that your path matches `DEFAULT_ROUTES` in `src/config.ts` (or set `MUSUBI_ROUTES_JSON`) and that the request body contains one of the configured field names. |
| `failed to parse MUSUBI_ROUTES_JSON` | Validate your JSON array in Cloudflare Dashboard; the Worker fails open until fixed. |
