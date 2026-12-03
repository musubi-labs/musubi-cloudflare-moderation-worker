# Musubi × Cloudflare: Edge Policy Moderation & AI Detection

*Internal / partnership discussion brief.*

## What we built today

The [Musubi Cloudflare Moderation Worker](../README.md) is a working, open-source Cloudflare Worker template that brings **policy-steered content moderation, AI-generated media detection, and R2 quarantine** to any orange-cloud Cloudflare customer with zero backend code changes.

It runs across six production modes (`shadow`, `allow_and_callback`, `passthrough_headers`, `block`, `block_and_quarantine`, `silent_drop`) plus an async **R2 Event Notifications** queue consumer, backed by Musubi Orchestrator Workflows.

## Why Cloudflare + Musubi is 1+1=3

Cloudflare already sits in the upload and request path of millions of applications and already sells **Malicious Uploads Detection** (malware scanning on proxied uploads up to 50 MB) and **Account Abuse Protection**. What Cloudflare does not offer today is **customer-authored content policy enforcement** on uploads, posts, and media in Images, Stream, and R2.

Cloudflare's longstanding principle — *we are not the internet's censor* — is preserved cleanly: **the customer writes and owns the policy**, and Cloudflare enforces it at the edge, exactly like WAF rules.

## The natural next step: Workers AI Partner Models

Today, this Worker calls Musubi's API over HTTPS and requires a separate Musubi API key. Hosting Musubi's four newly released small models natively as **Workers AI Partner Models** (the same commercial model as Deepgram and Black Forest Labs on Workers AI) removes API-key friction and turns edge moderation into a metered Cloudflare SKU:

| Model | Latency | GPU footprint | Benchmark highlight |
|---|---|---|---|
| **Policy Decisions** (`musubi-decision v1.2`) | 21–25 ms | 48 GB L40S (FP8) | 78.9% unseen-policy accuracy (40× faster than Gemini Flash-Lite); **0.0 pp geopolitical bias** (vs. +13–23 pp Qwen guardrails) |
| **Visual Labels** (`image-label-fast v2.1`) | 19 ms | L4 | 96 safety/content labels in one pass; beats AWS Rekognition on **10/10 categories (+58 pts on gore)** |
| **AI Images** (`ai-image-detect v1.19.1`) | 67 ms | L4 | 97.6% recall; **98% vs. 30% Pangram on face swaps (+68 pts)**; edit-vs.-generated attribution + C2PA/IPTC scan |
| **AI Text** (`ai-text-detect v0.8`) | 26.5 ms | L40S (8B BF16) | **95.5% vs. 74.5% Pangram on paraphrased AI text**; **0.00% ESL bias**; 0.22% FPR across 8 languages + code |

On a shared high-volume fleet, marginal compute is **under $0.01 per 1,000 items** — fitting Cloudflare's edge latency and unit economics while leaving Musubi's Review Console, appeals, DSA reporting, and per-customer behavioral fraud workflows as the enterprise upgrade path.

## Suggested joint milestone

1. **Near term:** Publish this Worker as a "Deploy to Cloudflare" R2 + Upload Moderation template with joint reference documentation.
2. **Developer Week / Security Week (Mar–Apr 2027):** Launch Musubi's four small models as Workers AI Partner Models with unified Cloudflare billing, paired with a native R2 / Images moderation recipe.
