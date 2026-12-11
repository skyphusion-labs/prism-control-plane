// Primitives every route shares: the injected dependency bundle, and the ONE mapping from an auth
// failure to a wire response.

import { checkUnmeteredCeiling } from "../unmetered";
import { errorResponse } from "../http";
import type { Env } from "../env";
import type { GatewayLogSource } from "../aig-logs";
import type { InferenceRunner } from "../inference";
import type { NonChatRunner } from "../nonchat-upstream";
import type { Caller, ResolveFailure } from "../auth";
import { resolveClient } from "../auth";
import type { InflightHold } from "../inflight";
import type { TrialCapabilities } from "../signup-gates";
import type { ControlPlaneStore } from "../store";
import type { UpstreamCredentialSource } from "../token-minter";

/**
 * Everything a handler needs, injected.
 *
 * `runner` and `credentials` are nullable on purpose, and they are TWO separate nulls because they are two
 * separate misconfigurations:
 *
 *   runner null        no account id or no gateway slug. There is nowhere to send inference.
 *   credentials null   nothing to authenticate upstream with: in shared mode a missing CF_AIG_TOKEN, in
 *                      per-user mode a missing minting token, KEK, or budget.
 *
 * Either closes the inference door with a 503 while leaving the read surface (health, models, usage)
 * working, so a half-configured deploy is diagnosable instead of dark. Reporting them separately in
 * /health/deep is what turns "503" into "which secret is missing".
 *
 * The routes never learn WHICH credential mode answered, and must not branch on it. That is what makes the
 * mode a config decision rather than a second code path with its own gates to get wrong.
 *
 * `logs` is a THIRD null, and it is deliberately not folded into either of the other two. It is the read
 * side of the same gateway (src/aig-logs.ts): absent, POST /admin/reconcile answers 503 while inference
 * keeps working normally, because a deployment that can spend but cannot yet read its bill is a real and
 * recoverable state, not a reason to stop serving. It cannot reach a model and cannot read a payload.
 *
 * `waitUntil` is passed rather than reached for, so a test can assert that the ledger write was
 * scheduled without running inside workerd.
 */
export interface Ctx {
  env: Env;
  store: ControlPlaneStore;
  runner: InferenceRunner | null;
  /** Non-chat doors (image/tts/stt/video/music). Null when gateway wiring is missing. */
  nonChatRunner: NonChatRunner | null;
  credentials: UpstreamCredentialSource | null;
  logs: GatewayLogSource | null;
  requestId: string;
  now: Date;
  waitUntil: (promise: Promise<unknown>) => void;
  /**
   * The in-flight slot this request holds (#100, inflight.ts), set by admitInFlight. The router
   * releases it when the handler returns, unless a handler took it (a stream, a voice session).
   */
  inflight?: InflightHold | null;
  /**
   * What this tree can do about a trial grant (src/signup-gates.ts). Wiring never sets it, so production
   * always reads TRIAL_CAPABILITIES. A test sets it to watch the trial grant gate pass.
   */
  trialCapabilities?: TrialCapabilities;
}

/**
 * Auth failure to response, in one place.
 *
 * Every distinction here exists because a client must act differently on it, and the wording is part of
 * the contract's promise that `client_revoked` is TERMINAL. A single generic 401 would leave a device
 * retrying a dead key forever.
 */
export function authFailureResponse(
  requestId: string,
  failure: ResolveFailure,
  detail?: string,
): Response {
  switch (failure) {
    case "unauthenticated":
      return errorResponse(
        requestId,
        "unauthenticated",
        "A valid client key is required in the Authorization header.",
      );
    case "revoked":
      return errorResponse(
        requestId,
        "client_revoked",
        "This client key has been revoked. Delete the stored key and enroll again; retrying will not help.",
      );
    case "suspended":
      return errorResponse(requestId, "forbidden", "This account is suspended.");
    case "closed":
      return errorResponse(requestId, "forbidden", "This account is closed.");
    case "misconfigured":
      // 503, NOT 401. The credential is fine; our data is not. Telling the caller they are
      // unauthenticated would send them chasing a key that is already correct.
      console.error("control-plane misconfiguration", { requestId, detail });
      return errorResponse(
        requestId,
        "unavailable",
        "This client resolves to an account or plan that is not configured. The request was refused rather than served unmetered.",
      );
  }
}

export type AuthedResult = { ok: true; caller: Caller } | { ok: false; response: Response };

/** Resolve the caller or produce the refusal. Every /v1 route starts here. */
export async function requireCaller(ctx: Ctx, request: Request): Promise<AuthedResult> {
  const result = await resolveClient(ctx.store, request);
  if (!result.ok) {
    return { ok: false, response: authFailureResponse(ctx.requestId, result.failure, result.detail) };
  }
  // Best-effort, and deliberately not awaited into the critical path: a last-seen stamp is telemetry,
  // and a failed telemetry write must never fail a paid request.
  ctx.waitUntil(ctx.store.touchClient(result.caller.client.id).catch(() => undefined));
  return { ok: true, caller: result.caller };
}

/** Client IP for the enrollment limiter. "unknown" collapses absent-header callers into one bucket,
 * which throttles them together rather than exempting them. */
export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

/**
 * The unmetered-ceiling refusal for one admitted caller, or null to proceed (prism-control-plane#148).
 *
 * Called by every door that spends, right after the rate limit. `locked_out` is a 429 `unmetered_limit`
 * with `retry-after` set to the next UTC midnight. `suspended` is the same 403 the auth step gives a
 * suspended account, so a client sees one shape for "this account is switched off".
 */
export async function unmeteredCeilingRefusal(
  ctx: Ctx,
  account: { id: string; plan_id: string; unmetered_reset_at?: string | null },
): Promise<Response | null> {
  const decision = await checkUnmeteredCeiling({ store: ctx.store, env: ctx.env, account, now: ctx.now });
  if (decision.outcome === "ok") return null;
  if (decision.outcome === "suspended") {
    return errorResponse(ctx.requestId, "forbidden", "This account is suspended.");
  }
  return errorResponse(
    ctx.requestId,
    "unmetered_limit",
    "This account reached today's limit of requests the service could not price. It lifts at the next UTC midnight.",
    { unmetered_ceiling: decision.ceiling },
    { "retry-after": String(decision.retryAfterSeconds) },
  );
}
