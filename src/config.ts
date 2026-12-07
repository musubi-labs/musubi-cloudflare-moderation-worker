import type { Env, ErrorTemplate, FallbackMode, ModerationMode, RouteExtractConfig, RouteRule } from "./types";

const VALID_MODES = new Set<ModerationMode>([
  "shadow",
  "allow_and_callback",
  "passthrough_headers",
  "block",
  "block_and_quarantine",
  "silent_drop",
]);

export const DEFAULT_METHODS = ["POST", "PUT", "PATCH"];

export const DEFAULT_EXTRACT: RouteExtractConfig = {
  textFields: ["text", "content", "body", "comment", "caption", "message", "description", "title"],
  fileFields: ["file", "image", "avatar", "media"],
  subjectIdHeader: "x-user-id",
};

export const DEFAULT_ERROR_TEMPLATE: ErrorTemplate = {
  status: 422,
  body: {
    error: {
      code: "CONTENT_POLICY_VIOLATION",
      message: "{{reason}}",
      category: "{{category}}",
    },
  },
};

/**
 * Default route rules used when MUSUBI_ROUTES_JSON is not set.
 * Customers can edit this array directly or override via MUSUBI_ROUTES_JSON in Cloudflare Dashboard.
 */
export const DEFAULT_ROUTES: RouteRule[] = [
  {
    methods: ["POST", "PUT", "PATCH"],
    pathPattern: "/api/posts*",
    extract: {
      textFields: ["text", "content", "body", "caption", "message"],
      fileFields: ["file", "image", "media"],
      subjectIdHeader: "x-user-id",
    },
  },
  {
    methods: ["POST", "PUT"],
    pathPattern: "/api/comments*",
    extract: {
      textFields: ["text", "comment", "body"],
      subjectIdHeader: "x-user-id",
    },
  },
  {
    methods: ["POST", "PUT"],
    pathPattern: "/api/upload*",
    extract: {
      textFields: ["caption", "description", "title"],
      fileFields: ["file", "image", "avatar", "media"],
      subjectIdHeader: "x-user-id",
    },
  },
];

function normalizeRule(raw: unknown): RouteRule | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Partial<RouteRule>;
  if (typeof obj.pathPattern !== "string" || !obj.pathPattern.trim()) return null;
  const methods =
    Array.isArray(obj.methods) && obj.methods.length > 0
      ? obj.methods.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      : DEFAULT_METHODS;
  return {
    ...obj,
    pathPattern: obj.pathPattern.trim(),
    methods: methods.length > 0 ? methods : DEFAULT_METHODS,
    extract: obj.extract ?? DEFAULT_EXTRACT,
  };
}

export function loadRoutes(env: Env): RouteRule[] {
  if (env.MUSUBI_ROUTES_JSON) {
    try {
      const parsed = JSON.parse(env.MUSUBI_ROUTES_JSON);
      if (Array.isArray(parsed)) {
        return parsed.map(normalizeRule).filter((r): r is RouteRule => r !== null);
      }
      console.error("Musubi: MUSUBI_ROUTES_JSON must be a JSON array; failing open.");
      return [];
    } catch (err) {
      console.error("Musubi: failed to parse MUSUBI_ROUTES_JSON; failing open:", err);
      return [];
    }
  }
  return DEFAULT_ROUTES;
}

function normalizePathname(pathname: string): string {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Keep raw pathname if percent-encoding is malformed
  }
  return decoded.replace(/\/+/g, "/").toLowerCase();
}

export function matchRoute(method: string, pathname: string, routes: RouteRule[]): RouteRule | undefined {
  const upper = method.toUpperCase();
  const normalizedPath = normalizePathname(pathname);
  for (const rule of routes) {
    const methods = rule.methods ?? DEFAULT_METHODS;
    if (!methods.some((m) => m.toUpperCase() === upper)) continue;
    const pattern = normalizePathname(rule.pathPattern);
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (normalizedPath.startsWith(prefix)) return rule;
    } else if (normalizedPath === pattern) {
      return rule;
    }
  }
  return undefined;
}

export function resolveMode(rule: RouteRule, env: Env): ModerationMode {
  const candidate = (rule.mode ?? env.MUSUBI_DEFAULT_MODE ?? "shadow") as ModerationMode;
  if (VALID_MODES.has(candidate)) {
    return candidate;
  }
  console.error(`Musubi: unknown mode "${String(candidate)}"; defaulting safely to "shadow".`);
  return "shadow";
}

export function resolveRolloutPercent(rule: RouteRule, env: Env): number {
  const raw = rule.rolloutPercent ?? Number(env.MUSUBI_ROLLOUT_PERCENT ?? "100");
  if (!Number.isFinite(raw)) return 100;
  return Math.max(0, Math.min(100, raw));
}

export function resolveFallbackMode(rule: RouteRule, env: Env): FallbackMode {
  const mode = rule.fallbackMode ?? env.MUSUBI_FALLBACK_MODE ?? "passthrough";
  return mode === "shadow" ? "shadow" : "passthrough";
}

/** Deterministic FNV-1a 32-bit hash mapped to [0, 100) for sticky per-user rollout bucketing. */
export function hashToPercent(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) / 0x100000000) * 100;
}

export function isInRollout(
  percent: number,
  stickyKey?: string,
  randomFn: () => number = Math.random,
): boolean {
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  const bucket = stickyKey ? hashToPercent(stickyKey) : randomFn() * 100;
  return bucket < percent;
}

export function resolveWorkflow(rule: RouteRule | undefined, env: Env): string {
  return (rule?.workflow ?? env.MUSUBI_WORKFLOW ?? env.MUSUBI_DEFAULT_WORKFLOW ?? "").trim();
}

export function isFailOpen(env: Env): boolean {
  return (env.MUSUBI_FAIL_OPEN ?? "true").toLowerCase() !== "false";
}

export function resolveTimeoutMs(env: Env): number {
  const parsed = Number(env.MUSUBI_TIMEOUT_MS ?? "1500");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1500;
}

export const DEFAULT_SILENT_DROP_TEMPLATE: ErrorTemplate = {
  status: 200,
  body: {
    ok: true,
    id: "{{itemId}}",
  },
};

function interpolate(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") {
    return value
      .replaceAll("{{reason}}", vars.reason)
      .replaceAll("{{category}}", vars.category)
      .replaceAll("{{itemId}}", vars.itemId ?? "");
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolate(item, vars));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolate(v, vars);
    }
    return out;
  }
  return value;
}

export function buildSilentDropResponse(rule: RouteRule, itemId: string): Response {
  const tpl = rule.silentDropTemplate ?? DEFAULT_SILENT_DROP_TEMPLATE;
  const rendered = interpolate(tpl.body, {
    reason: "",
    category: "",
    itemId,
  });
  return new Response(JSON.stringify(rendered), {
    status: tpl.status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function buildRejectionResponse(
  rule: RouteRule,
  reason: string,
  category: string,
  decisionId?: string,
): Response {
  const tpl = rule.errorTemplate ?? DEFAULT_ERROR_TEMPLATE;
  const rendered = interpolate(tpl.body, {
    reason: reason || "This content violates our community guidelines.",
    category: category || "policy_violation",
  });
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-musubi-verdict": "REJECT",
  };
  if (decisionId) headers["x-musubi-decision-id"] = decisionId;
  return new Response(JSON.stringify(rendered), { status: tpl.status, headers });
}
