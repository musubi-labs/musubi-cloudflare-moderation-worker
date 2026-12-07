# Agent & Developer Guide

This repo is a zero-backend-code Cloudflare Worker template that forwards configured routes (and optional R2 Event Notifications) to **Musubi Workflows** (`POST /api/v1/review`).

## Quick commands

```bash
npm install
npm run check      # typecheck + vitest + wrangler deploy --dry-run
npm run smoke      # 2-second live check against POST /api/v1/review (reads .dev.vars or env)
npm run dev        # local Cloudflare Worker on http://localhost:8787
npm run deploy     # deploy via wrangler
```

## File map

- [wrangler.jsonc](wrangler.jsonc) — Worker name, `MUSUBI_WORKFLOW`, default mode (`shadow`), rollout %, and optional R2/Queue bindings.
- [src/config.ts](src/config.ts) — `DEFAULT_ROUTES`, `DEFAULT_ERROR_TEMPLATE`, route matching, rollout bucketing, and mode validation.
- [src/extract.ts](src/extract.ts) — Extracts `text` (JSON dot-paths, URL-encoded forms, multipart, `text/*`), `media` (multipart files, raw `image/*` / PDF), and `subjectId` from a cloned `Request`.
- [src/orchestrator.ts](src/orchestrator.ts) — Calls `POST /api/v1/review` with timeout and normalizes workflow responses into `ALLOW | REJECT | ESCALATE`.
- [src/quarantine.ts](src/quarantine.ts) — Optional private R2 quarantine storage and HMAC-signed read route (`GET /musubi-quarantine/<id>?sig=...`).
- [src/index.ts](src/index.ts) — Main `fetch()` handler (all 6 modes + fractional rollout) and optional R2 `queue()` consumer.
- [test/worker.test.ts](test/worker.test.ts) — Unit & integration test suite (Vitest).
- [scripts/smoke.mjs](scripts/smoke.mjs) — Live check of the API key and workflow, run by `npm run smoke`.
- [README.md](README.md) (overview, modes, limits), [QUICKSTART.md](QUICKSTART.md) (setup, recipes, troubleshooting), [docs/reference.md](docs/reference.md) (settings, routes, workflow contract) — Customer docs. Each fact lives in one file; link instead of repeating. Keep modes, variables, defaults, and limits in step with `src/` when either changes.
- [docs/index.html](docs/index.html) — Interactive walkthrough page (hosted on GitHub Pages at `https://musubi-labs.github.io/musubi-cloudflare-moderation-worker/`).

## Playbook: customizing for a customer's app

1. **Gather 4 inputs:** target route paths (e.g. `POST /api/posts*`), request field names (JSON paths or form fields), desired `errorTemplate` JSON shape (for `block` mode), and their `MUSUBI_WORKFLOW` name.
2. **Set the workflow:** update `MUSUBI_WORKFLOW` in [wrangler.jsonc](wrangler.jsonc) (or set per-route `workflow` in [src/config.ts](src/config.ts)).
3. **Configure routes:** edit `DEFAULT_ROUTES` in [src/config.ts](src/config.ts) (or set `MUSUBI_ROUTES_JSON`, which replaces the defaults; note `wrangler deploy` resets variables edited in the Cloudflare Dashboard). Always start with `MUSUBI_DEFAULT_MODE = "shadow"`.
4. **Verify before deploying:** run `npm run check` and (if the user has a key in `.dev.vars`) `npm run smoke`.

## Invariants (do not break)

- **Never consume the original `request` body:** always `request.clone()` before reading JSON/form/bytes so the original stream can still forward to origin.
- **Check rollout before cloning:** fractional rollout (`isInRollout`) runs before `request.clone()` so passthrough traffic incurs zero body-parsing overhead.
- **Strip client-supplied `x-musubi-*` headers:** `buildOriginRequest()` strips all incoming `x-musubi-*` headers before setting trusted Worker headers to prevent spoofing.
- **Keep quarantine reads sandboxed:** `handleQuarantineRead()` must keep `Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff`, and raster-only inline MIME allowlisting.
- **Fail open on bad config:** malformed `MUSUBI_ROUTES_JSON`, unknown modes, or missing `MUSUBI_WORKFLOW` / `MUSUBI_API_KEY` must log an error and pass traffic safely to origin (or default to `shadow`).
- **Never commit `.dev.vars`:** it is gitignored and holds local API keys.
