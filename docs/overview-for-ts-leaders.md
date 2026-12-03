# Edge Moderation for Trust & Safety and Product Leaders

## The problem: moderation gets stuck in the engineering backlog

Most Trust & Safety teams know what they need to catch — spam waves, scam profiles, explicit uploads, AI-generated deepfakes — but integrating a moderation API normally requires backend engineering work, frontend error-handling changes, storage updates for appeals, and weeks of sprint planning.

If your site or app already runs behind **Cloudflare** (as most consumer web and mobile APIs do for DDoS protection), you can skip the engineering queue.

## The approach: moderate at the Cloudflare edge in 15 minutes

Musubi's Cloudflare Worker sits in front of the specific routes where users submit posts, comments, profiles, or images. Your engineering team attaches a pre-built Worker in the Cloudflare Dashboard — **no changes to your application code, no new servers, and no SDK integration.**

Once attached, your Trust & Safety team controls everything inside **Musubi**:

- **Plain-language policies:** Write and update enforcement rules in English and deploy changes in minutes without filing an engineering ticket.
- **Fast screening + deeper review in one place:** Combine visual safety labels, policy decisions, AI-image and deepfake detection, and deeper reasoning for nuanced cases automatically inside a single workflow.
- **Human review & appeals:** Route borderline items to Musubi's Moderator Console with written reasoning, DSA-ready statements of reasons, and NCMEC/C3P reporting.
- **Your media stays in your account:** When an image upload is rejected before reaching your servers, the Worker saves it to a private **Cloudflare R2 quarantine bucket** inside your own Cloudflare account. Moderators can view it in Musubi's Review Console for appeals and QA, and R2 automatically deletes it after your chosen retention window (e.g., 30 or 90 days).

## A low-risk, gradual rollout

Every stage can be dialed to any percentage of traffic (e.g., 1%, 10%, or 100%) without redeploying:

| Stage | Mode | User impact | What you get |
|---|---|---|---|
| **Week 1: Measure** | `shadow` | **Zero latency, zero blocking** | Live accuracy benchmark on your real production traffic (start at 1%–10% or 100%); tune policies and thresholds with zero risk. |
| **Week 2: Act asynchronously** *(optional)* | `allow_and_callback` | **Zero latency** | Uploads go through normally; violations notify your backend for takedown and land in your quarantine bucket + Review Console. |
| **Week 3+: Prevent harm inline** | `block_and_quarantine` or `silent_drop` | **Sub-second inline check** | High-confidence violations are blocked before reaching your database (showing your app's native error message, or silently dropped for spam/bots). Start at 10% while the rest stays in shadow. |

## What we need to start a 5-minute shadow pilot

1. Confirm your API or upload domain is proxied through Cloudflare (orange-cloud DNS).
2. Share the 1–3 URL paths you want to observe (for example, `POST /api/posts` or `POST /api/upload`) and your current moderation policy document.
3. We set up your workflow in Musubi, and your engineer pastes the workflow name + API key into Cloudflare and deploys in `shadow` mode (starting at 1%, 10%, or 100% of traffic).
