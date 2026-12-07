import type {
  Env,
  ExtractedPayload,
  NormalizedVerdict,
  OrchestratorReviewRequest,
} from "./types";
import { resolveTimeoutMs } from "./config";

interface RawOrchestratorResponse {
  id?: string;
  runId?: string;
  decisionId?: string;
  status?: string;
  errors?: Array<{ code?: string; detail?: string }>;
  metadata?: {
    result?: Record<string, unknown>;
  };
}

/**
 * Normalizes flexible Musubi workflow `respond` outputs into a uniform ALLOW / REJECT / ESCALATE verdict.
 * Supports:
 *   - Explicit `{ decision: "REJECT" | "BLOCK" | "BAN" | "ESCALATE" | "APPROVE" | "ALLOW" }`
 *   - PolicyAI pass-through `{ assessment: "FLAGGED" | "CLEAR", category, reason }`
 *   - Nested `{ label_result: { result: { assessment, label, reason } } }`
 */
export function normalizeVerdict(body: RawOrchestratorResponse): NormalizedVerdict {
  const result = body.metadata?.result ?? {};

  const nestedLabel =
    (result.label_result as Record<string, unknown> | undefined)?.result as
      | Record<string, unknown>
      | undefined;

  const rawDecision = String(
    result.decision ?? result.action ?? "",
  ).toUpperCase();
  const rawAssessment = String(
    result.assessment ?? nestedLabel?.assessment ?? "",
  ).toUpperCase();
  const category = String(
    result.category ?? result.label ?? nestedLabel?.label ?? "",
  ) || undefined;
  const reason = String(
    result.reason ??
      result.explanation ??
      nestedLabel?.reason ??
      (category ? `Content flagged for ${category}` : ""),
  ) || undefined;

  let action: NormalizedVerdict["action"] = "ALLOW";
  if (["REJECT", "BLOCK", "BAN", "DENY"].includes(rawDecision)) {
    action = "REJECT";
  } else if (["ESCALATE", "REVIEW", "HOLD"].includes(rawDecision)) {
    action = "ESCALATE";
  } else if (rawDecision === "" && rawAssessment === "FLAGGED") {
    action = "REJECT";
  }

  return {
    action,
    decisionId: body.decisionId,
    runId: body.runId,
    category,
    reason,
    raw: body,
  };
}

export async function invokeWorkflow(
  env: Env,
  params: {
    itemId: string;
    workflow: string;
    payload: ExtractedPayload;
    quarantineUrl?: string | string[];
    routeLabel: string;
    clientIp?: string;
  },
  fetchFn: typeof fetch = fetch,
): Promise<NormalizedVerdict> {
  const baseUrl = (env.MUSUBI_API_URL || "https://api.musubilabs.ai").replace(/\/$/, "");
  const reviewUrl = `${baseUrl}/api/v1/review`;

  const media = params.payload.media;
  const mediaFields =
    media && media.length > 0
      ? media.length === 1
        ? { imageBase64: media[0].base64, contentType: media[0].contentType }
        : {
            imageBase64: media.map((m) => m.base64),
            contentType: media.map((m) => m.contentType),
          }
      : {};

  const envelope: OrchestratorReviewRequest = {
    environment: env.MUSUBI_ENVIRONMENT ?? "prod",
    id: params.itemId,
    ...(params.payload.subjectId ? { subjectId: params.payload.subjectId } : {}),
    ...(env.MUSUBI_ORG_ID ? { organizationId: env.MUSUBI_ORG_ID } : {}),
    data: {
      workflow: params.workflow,
      ...(params.payload.text ? { text: params.payload.text } : {}),
      ...mediaFields,
      ...(params.quarantineUrl ? { quarantineUrl: params.quarantineUrl } : {}),
      route: params.routeLabel,
      ...(params.clientIp ? { clientIp: params.clientIp } : {}),
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), resolveTimeoutMs(env));

  try {
    const resp = await fetchFn(reviewUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Musubi-Api-Key": env.MUSUBI_API_KEY,
      },
      body: JSON.stringify(envelope),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      throw new Error(`Musubi Orchestrator HTTP ${resp.status}: ${detail.slice(0, 300)}`);
    }

    const body = (await resp.json()) as RawOrchestratorResponse;
    if (body.status === "error") {
      const msg = body.errors?.[0]?.detail ?? "Workflow execution error";
      throw new Error(`Musubi Workflow error: ${msg}`);
    }
    return normalizeVerdict(body);
  } finally {
    clearTimeout(timer);
  }
}
