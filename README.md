# Musubi Moderation for Cloudflare

Add AI content moderation, AI-generated media detection, and human review to any app behind Cloudflare — **without changing a line of your backend code**.

If your domain already runs through Cloudflare, you can test Musubi on live traffic in **5 minutes** with zero user impact, then turn on blocking whenever you're ready.

- **See it first:** the [interactive walkthrough](https://musubi-labs.github.io/musubi-cloudflare-moderation-worker/) shows how a request flows in shadow and blocking modes.
- **Need a trial API key?** Email [sales@musubilabs.ai](mailto:sales@musubilabs.ai?subject=Cloudflare%20Moderation%20Trial%20API%20Key) and our team will send a key and starter workflow the same day.
- **Deploy it:** follow the [5-Minute Quickstart](QUICKSTART.md) (1-click Cloudflare Dashboard deploy or Wrangler CLI).

---

## Why run moderation at the edge?

- **Skip the engineering sprint.** Attach this Worker to the routes that accept user content (`/api/posts`, `/api/comments`, `/api/upload`). There are no changes to your app, servers, or user interface.
- **Test safely on real traffic.** Start in `shadow` mode, on as little as 1% of traffic. Musubi evaluates real posts and uploads in the background with **0 ms added latency** and blocks nothing. Turn on blocking only when you trust the results.
- **Own your policies in plain English.** The Worker calls your Musubi Workflow, so your Trust & Safety team writes, evaluates, and deploys policies directly in Musubi, with no engineering tickets or redeploys.
- **Unlock the full Trust & Safety stack.** Add CSAM and CSAI screening, EU DSA compliance, AI-content and deepfake detection, and moderator queues with appeals, all inside the same workflow.
- **Keep your media in your own account.** Optionally save rejected uploads to a private R2 bucket you own, with automatic expiry, so moderators can handle appeals without Musubi storing your raw media.
- **Safe by default.** If Musubi is slow or the Worker is misconfigured, requests pass through to your app. A typo never takes your site down.

---

## How it works

```mermaid
flowchart LR
    U(["User request<br/>POST /api/posts"]) --> W["<b>Musubi Worker</b><br/>on Cloudflare's edge"]
    W <-- "content out,<br/>decision back" --> M["<b>Musubi Workflow</b><br/>policies, AI detection,<br/>human review"]
    W -- "allowed requests" --> O["<b>Your origin server</b><br/>no backend changes"]
    W -. "rejected media<br/>(optional)" .-> Q[("<b>Your R2 bucket</b><br/>private quarantine,<br/>auto-expires")]

    classDef musubi fill:#eef0ff,stroke:#697eff,color:#1f2140,stroke-width:1.5px
    classDef yours fill:#f7f7f8,stroke:#9a9aae,color:#1f2140
    class W,M musubi
    class U,O,Q yours
```

- **In `shadow` mode** the Worker forwards every request to your origin immediately and asks Musubi in the background. Nothing is blocked; decisions appear in your Musubi dashboard.
- **In a blocking mode** the Worker waits for Musubi's decision, then forwards the request or rejects it before it reaches your origin.
- **Requests on other routes** pass straight through untouched.

---

## Choose your rollout mode

Start in `shadow`. When you trust the results, change `MUSUBI_DEFAULT_MODE` in [wrangler.jsonc](wrangler.jsonc) and redeploy, or set `mode` on a single route ([how](docs/reference.md#routes-and-error-format)).

| Mode | Added latency | What happens | Best for |
|---|---|---|---|
| **`shadow`** | **0 ms** | Forwards immediately and evaluates in the background. | **Start here.** Measuring accuracy on live traffic with zero user impact. |
| **`block`** | ~150 ms text / ~300 ms image | Evaluates first. Rejects violations with your app's own error JSON before they reach your origin. | Pre-publish blocking for posts, comments, and bios. |
| **`allow_and_callback`** | **0 ms** | Forwards immediately. On a violation, sends a webhook to your backend so it can take the content down. Requires `MUSUBI_CALLBACK_URL` ([payload](docs/reference.md#callback-webhook-payload)). | Zero-latency UX with automated removal after publishing. |

<details>
<summary><strong>More modes</strong> (media quarantine, custom app handling, silent drop, R2 uploads)</summary>

| Mode | Added latency | What happens | Best for |
|---|---|---|---|
| **`block_and_quarantine`** | ~150 ms text / ~300 ms image | Same as `block`, and also saves rejected media to your private R2 bucket so moderators can review it for appeals and compliance. | Pre-publish blocking for image and media uploads. |
| **`passthrough_headers`** | ~150 ms text / ~300 ms image | Evaluates first, then forwards every request with the verdict in headers: `X-Musubi-Verdict`, `X-Musubi-Category`, `X-Musubi-Reason`, `X-Musubi-Decision-Id`, `X-Musubi-Quarantine-Url`. Your app decides what to do. | Holding flagged posts in a pending queue or adding step-up friction in your app. |
| **`silent_drop`** | ~150 ms text / ~300 ms image | Drops violations before your origin and returns a fake `200 OK` (`{ "ok": true, "id": "..." }`). | Stopping spammers and bots without tipping them off. |

**Files uploaded directly to Cloudflare R2.** The Worker also includes a queue consumer for R2 Event Notifications. It scans each new object, moves violations to your quarantine bucket, and deletes them from the source bucket. Create the queue (`npx wrangler queues create r2-uploads-moderation`), attach an R2 event notification from your uploads bucket (`npx wrangler r2 bucket notification create <your-uploads-bucket> --event-type object-create --queue r2-uploads-moderation`), and uncomment the bindings at the bottom of [wrangler.jsonc](wrangler.jsonc).

</details>

### What happens to "escalate" decisions

A workflow can return `ESCALATE` to send an item to human review. The Worker never blocks an escalated request: blocking modes forward it to your origin while it waits in Musubi's Review Console. `allow_and_callback` sends the webhook, and `passthrough_headers` passes `X-Musubi-Verdict: ESCALATE` to your app.

### Gradual percentage rollouts

Ramp any mode up gradually (for example 1% → 10% → 100%) with `MUSUBI_ROLLOUT_PERCENT` and `MUSUBI_FALLBACK_MODE`, or per route with `rolloutPercent` and `fallbackMode`.

- **1% shadow pilot on a high-traffic app:** `MUSUBI_DEFAULT_MODE = "shadow"`, `MUSUBI_ROLLOUT_PERCENT = "1"`, `MUSUBI_FALLBACK_MODE = "passthrough"`. The other 99% goes straight to your origin; the Worker doesn't even read the request body.
- **10% canary blocking:** `MUSUBI_DEFAULT_MODE = "block"`, `MUSUBI_ROLLOUT_PERCENT = "10"`, `MUSUBI_FALLBACK_MODE = "shadow"`. Violations are blocked for 10% of users while the other 90% stays in shadow.
- **Sticky per user:** When a request carries the user ID header (`x-user-id` by default), the same user always lands in the same group. Requests without it are assigned at random each time.

---

## Optional: save rejected media in your own R2 bucket

Use this if you block image uploads and want moderators to inspect rejected files for appeals or DSA compliance, without Musubi storing your raw media.

- **What it does.** In `block_and_quarantine` mode the Worker saves each rejected file to a private R2 bucket in your Cloudflare account, and sends Musubi a signed link so moderators can open it from the Review Console. A lifecycle rule on the bucket deletes files after your retention window.
- **Which modes save media.** `block_and_quarantine` and `silent_drop` save rejected media. Once the bucket is attached, the non-blocking modes (`shadow`, `allow_and_callback`, `passthrough_headers`) also save media that Musubi rejects or escalates. Plain `block` never saves media.
- **How to set it up.** Follow the [R2 quarantine recipe in the quickstart](QUICKSTART.md#save-rejected-image-uploads-in-your-own-private-r2-bucket): create the bucket, add a signing secret, and switch the mode.

---

## Security and privacy

- **Fails open by default.** If Musubi is slow, errors, or the Worker is misconfigured, requests pass through to your origin and an error is logged.
- **Auth headers and cookies stay private.** Your full request (including `Authorization` headers and cookies) forwards untouched to your origin. Musubi only receives the extracted text/media, route, optional user ID, and client IP.
- **No header spoofing.** The Worker strips any client-supplied `x-musubi-*` headers before forwarding to your origin.
- **Quarantined media stays in your account.** Files are served only through signed, sandboxed links.

Details are in the [reference](docs/reference.md#security-details).

---

## What this covers, and what still needs a direct API call

**Works with zero backend code:**

- Any `POST`, `PUT`, or `PATCH` request through Cloudflare that carries JSON, a URL-encoded form, a multipart upload, a raw image or PDF body, or plain text.
- Files landing in a Cloudflare R2 bucket.

**Limits to know about:**

- Media up to 7 MB combined (up to 10 files per request) is checked. Larger files, multipart bodies over 10 MB, and JSON or form bodies over 1 MB pass through **unchecked**.
- All files in configured file fields are collected and sent as an array when multiple files are uploaded in one request.

**Still needs a direct integration:**

- Direct-to-S3 presigned uploads that bypass Cloudflare.
- Third-party WebSocket chat and video SDKs.
- Multi-turn conversation or scam-account models that need full account history from your database.

---

## Guides

- [5-Minute Quickstart](QUICKSTART.md) — the setup checklist with field mapping, recipes, local testing, and troubleshooting.
- [Reference](docs/reference.md) — every setting, custom routes and error format, the workflow request and response contract, and the webhook payload.
- [Interactive Walkthrough](https://musubi-labs.github.io/musubi-cloudflare-moderation-worker/) — a visual simulator of how requests flow through Cloudflare and Musubi.
