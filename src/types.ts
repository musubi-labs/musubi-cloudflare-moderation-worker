export type ModerationMode =
  | "shadow"
  | "allow_and_callback"
  | "passthrough_headers"
  | "block"
  | "block_and_quarantine"
  | "silent_drop";

export type FallbackMode = "passthrough" | "shadow";

export interface ErrorTemplate {
  status: number;
  /** JSON template object; any string value containing "{{reason}}" or "{{category}}" is interpolated. */
  body: Record<string, unknown>;
}

export interface RouteExtractConfig {
  /** Dot-separated JSON paths or multipart form field names for text content (e.g. ["text", "bio", "body.comment"]). */
  textFields?: string[];
  /** Multipart form field name(s) for uploaded media files (e.g. ["file", "image", "avatar"]). */
  fileFields?: string[];
  /** Optional header name carrying the end-user / subject ID (e.g. "x-user-id"). */
  subjectIdHeader?: string;
}

export interface RouteRule {
  /** Path prefix or exact match (supports trailing "*" wildcard, e.g. "/api/posts*"). */
  pathPattern: string;
  /** HTTP methods to intercept (defaults to ["POST", "PUT", "PATCH"]). */
  methods?: string[];
  /** Musubi workflow name to invoke. Defaults to env.MUSUBI_WORKFLOW. */
  workflow?: string;
  /** Action mode for this route. Defaults to env.MUSUBI_DEFAULT_MODE. */
  mode?: ModerationMode;
  /** Percentage of traffic (0–100) that receives `mode`. Defaults to env.MUSUBI_ROLLOUT_PERCENT (100). */
  rolloutPercent?: number;
  /** What happens to traffic outside `rolloutPercent`: "passthrough" (skip Musubi) or "shadow". Defaults to env.MUSUBI_FALLBACK_MODE ("passthrough"). */
  fallbackMode?: FallbackMode;
  /** Where to extract text/media/subjectId from the incoming request (defaults to common text/file field names). */
  extract?: RouteExtractConfig;
  /** Custom validation-error JSON shape returned on reject (for block / block_and_quarantine). */
  errorTemplate?: ErrorTemplate;
  /** Webhook URL to POST on violation in `allow_and_callback` mode (falls back to env.MUSUBI_CALLBACK_URL). */
  callbackUrl?: string;
  /** Synthetic success JSON returned to spammers/scammers in `silent_drop` mode (default: 200 `{ ok: true }`). */
  silentDropTemplate?: ErrorTemplate;
}

export interface ExtractedMedia {
  bytes: ArrayBuffer;
  base64: string;
  contentType: string;
  filename?: string;
}

export interface ExtractedPayload {
  text?: string;
  media?: ExtractedMedia[];
  subjectId?: string;
}

export interface OrchestratorReviewRequest {
  environment: string;
  id: string;
  subjectId?: string;
  organizationId?: string;
  data: {
    workflow: string;
    text?: string;
    imageBase64?: string | string[];
    contentType?: string | string[];
    quarantineUrl?: string | string[];
    route?: string;
    clientIp?: string;
  };
}

export interface NormalizedVerdict {
  action: "ALLOW" | "REJECT" | "ESCALATE";
  decisionId?: string;
  runId?: string;
  category?: string;
  reason?: string;
  raw?: unknown;
}

export interface R2EventMessage {
  account: string;
  bucket: string;
  object: {
    key: string;
    size: number;
    eTag: string;
  };
  action: string;
  eventTime: string;
}

export interface Env {
  MUSUBI_API_URL: string;
  MUSUBI_API_KEY: string;
  MUSUBI_ORG_ID?: string;
  MUSUBI_ENVIRONMENT?: string;
  /** Primary Musubi workflow name (can also be overridden per route). */
  MUSUBI_WORKFLOW?: string;
  /** Backwards-compatible alias for MUSUBI_WORKFLOW. */
  MUSUBI_DEFAULT_WORKFLOW?: string;
  MUSUBI_DEFAULT_MODE?: ModerationMode;
  /** Percentage of traffic (0–100) that receives the configured mode (default "100"). */
  MUSUBI_ROLLOUT_PERCENT?: string;
  /** Mode for traffic outside MUSUBI_ROLLOUT_PERCENT: "passthrough" (default) or "shadow". */
  MUSUBI_FALLBACK_MODE?: FallbackMode;
  MUSUBI_TIMEOUT_MS?: string;
  MUSUBI_FAIL_OPEN?: string;
  /** Optional JSON-encoded RouteRule[] override (lets customers configure routes via env/dashboard without editing code). */
  MUSUBI_ROUTES_JSON?: string;
  /** Optional origin override for local dev / staging (defaults to forwarding to the incoming request URL). */
  ORIGIN_URL?: string;
  QUARANTINE_PATH_PREFIX?: string;
  QUARANTINE_HMAC_SECRET?: string;
  /** Default webhook URL hit on violation in `allow_and_callback` mode. */
  MUSUBI_CALLBACK_URL?: string;
  /** Optional HMAC secret to sign outbound `allow_and_callback` webhook bodies (`X-Musubi-Signature`). */
  MUSUBI_CALLBACK_SECRET?: string;
  QUARANTINE_BUCKET?: R2Bucket;
  SOURCE_BUCKET?: R2Bucket;
}
