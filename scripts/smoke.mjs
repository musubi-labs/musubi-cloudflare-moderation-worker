#!/usr/bin/env node
/**
 * Quick 2-second smoke test: verifies MUSUBI_API_KEY and MUSUBI_WORKFLOW
 * against POST /api/v1/review before deploying to Cloudflare.
 *
 * Reads from environment variables or .dev.vars in the project root.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const devVarsPath = path.resolve(__dirname, "..", ".dev.vars");

if (fs.existsSync(devVarsPath)) {
  for (const line of fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = val;
  }
}

const apiUrl = (process.env.MUSUBI_API_URL || "https://api.musubilabs.ai").replace(/\/$/, "");
const apiKey = process.env.MUSUBI_API_KEY;
const workflow = process.env.MUSUBI_WORKFLOW || process.env.MUSUBI_DEFAULT_WORKFLOW;
const orgId = process.env.MUSUBI_ORG_ID;
const environment = process.env.MUSUBI_ENVIRONMENT || "prod";
const sampleText = process.argv.slice(2).join(" ") || "Hello world! Testing Musubi Cloudflare moderation.";

if (!apiKey || !workflow || workflow === "your-workflow-name") {
  console.error("Set MUSUBI_API_KEY and MUSUBI_WORKFLOW (in env or .dev.vars) first.");
  process.exit(1);
}

const start = Date.now();
const resp = await fetch(`${apiUrl}/api/v1/review`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "Musubi-Api-Key": apiKey,
  },
  body: JSON.stringify({
    environment,
    id: `smoke-${crypto.randomUUID()}`,
    ...(orgId ? { organizationId: orgId } : {}),
    data: {
      workflow,
      text: sampleText,
      route: "POST /api/smoke-test",
    },
  }),
});

const elapsed = Date.now() - start;
const body = await resp.text();
if (!resp.ok) {
  console.error(`Failed (HTTP ${resp.status} in ${elapsed} ms):\n${body}`);
  process.exit(1);
}

console.log(`Success (${elapsed} ms) — workflow "${workflow}" responded:\n`);
try {
  console.log(JSON.stringify(JSON.parse(body), null, 2));
} catch {
  console.log(body);
}
