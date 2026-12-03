# GTM & Sales Outreach Snippets: Cloudflare Zero-Code Pilot

Use these when a prospect is behind Cloudflare (check with `dig +short <domain>` or HTTP response header `server: cloudflare`) and engineering bandwidth is the main blocker to starting a pilot.

---

## 1. Discovery question (when a prospect says "our engineers are slammed until Q2")

> Are your API or upload routes already behind Cloudflare? If they are, you don't need an engineering sprint to test Musubi. We have a pre-built Cloudflare Worker you can attach to one route in 15 minutes in shadow mode — zero changes to your backend code, 0 ms added latency, and zero risk to users. We run your real traffic against your policy for a week and hand you an accuracy report.

---

## 2. Short outbound email (for prospects behind Cloudflare)

**Subject:** Testing content moderation on [Company] without an engineering sprint

Hi [Name],

I noticed [Company]'s API runs behind Cloudflare. Most T&S teams we talk to want to test better moderation or AI-image detection, but getting backend engineering bandwidth for an integration takes quarters.

We built an open-source Cloudflare Worker for Musubi that attaches directly to your upload or post routes in about 15 minutes — no backend code changes, and **0 ms added latency** in shadow mode. If you want to block uploads later, rejected media stays in your own private Cloudflare R2 bucket and links straight into our Review Console for appeals and DSA compliance.

Happy to walk your team through a 15-minute shadow pilot on one endpoint (like profile photos or comments) and show you accuracy on your real traffic. Worth a quick look next week?

Best,
[Name]

---

## 3. Technical follow-up (for the prospect's VP Eng / Staff Engineer)

**Subject:** Re: Cloudflare Worker moderation architecture

Hi [Name],

Here is the Worker template we discussed: [repo link].

A few details your team will care about:
- **Zero origin changes:** Clones the request at the edge, extracts only the configured JSON/multipart fields, and leaves unmatched routes untouched.
- **Safe by default:** `shadow` mode forwards immediately and runs Musubi in `ctx.waitUntil()` (0 ms added latency). You can also dial any mode to `1%` or `10%` of traffic (`MUSUBI_ROLLOUT_PERCENT`, sticky per user ID) without redeploying, and synchronous modes default to `MUSUBI_FAIL_OPEN=true` with a configurable timeout.
- **No media stored by Musubi:** In quarantine modes, rejected media is written directly to a private R2 bucket in your own Cloudflare account and served to Musubi's Review Console via an HMAC-signed Worker route until your R2 lifecycle rule expires it.
- **5-minute deploy:** Set `MUSUBI_WORKFLOW` and `MUSUBI_API_KEY`, then run `npx wrangler deploy`.

Let me know which route you'd like to shadow first and we'll get your workflow provisioned ahead of our call.
