// POST /v1/signup (the `web` door only), POST /v1/signup/close, and POST /v1/signup/challenge.
//
// THE ORDER OF CHECKS IS THE CONTRACT (docs/CONTRACT.md, "Order of checks, `web` door"), and each step
// below is numbered as it is there. Cheap refusals come before costly ones, and a closed door answers
// the same with a credential and without one, so the door's state is not an oracle for the credential.
//
// WHO CALLS THIS: the playground Worker, server to server, with a `pcs_` credential. It is not a user
// door. It takes NO client address from the playground (finding D4): the address the plane sees is the
// playground's egress, so the per-IP flood limit applies only to a caller that has not passed the
// credential check, and the per-user /64 limit lives in the playground.
//
// FAIL CLOSED FOR CREDIT, OPEN FOR ACCOUNTS, but only for a request whose own credential verified. A trial
// is never granted by a failed or missing check. The account and key are still issued.

import { mintClientKey } from "../auth";
import { newId } from "../crypto";
import { errorResponse, jsonResponse, readJsonBody } from "../http";
import { checkRateLimit } from "../rate-limit";
import {
  hasWellFormedSignupBearer,
  verifySignupCredential,
} from "../signup-credential";
import {
  DEFAULT_CLOSE_PER_HOUR,
  evaluateWebSignupGates,
  intSetting,
  TRIAL_CAPABILITIES,
  type WebSignupVerdict,
} from "../signup-gates";
import {
  floodBucket,
  ipPrefix,
  parseHmacKeys,
  subjectHashes,
  WEB_PROVIDER,
  WEB_SUBJECT_RE,
  type VersionedHash,
} from "../signup-subject";
import type { SignupCredentialRow, SignupSubjectRow, SignupTrialGrant } from "../store";
import { clientIp, type Ctx } from "./shared";

/** Both routes cap the body at 4 KiB (contract step 1). A signup body is a few dozen bytes. */
const MAX_BODY_BYTES = 4 * 1024;
const SIGNUP_FIELDS = new Set(["provider", "subject", "platform"]);
const CLOSE_FIELDS = new Set(["subject"]);

/** Flood limit: attempts per IP prefix per hour, for a caller that has not passed the credential check. */
export const SIGNUP_FLOOD_PER_HOUR = 5;
/** Key mints per subject per day (contract step 7). */
export const SIGNUP_SUBJECT_MINTS_PER_DAY = 3;

const HOUR = 3600;
const DAY = 86_400;

/** The mobile providers. Known so a client gets an honest answer, not built here (cp#136). */
const MOBILE_PROVIDERS = new Set(["apple", "google"]);

type Parsed =
  | { ok: true; subject: string }
  | { ok: false; code: "invalid_request" | "not_implemented"; message: string };

/** Step 1, after the size cap: parse and refuse unknown fields. Unbuilt providers are refused here. */
function parseSignupBody(body: unknown): Parsed {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, code: "invalid_request", message: "Request body must be a JSON object." };
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.provider !== "string" || (raw.provider !== WEB_PROVIDER && !MOBILE_PROVIDERS.has(raw.provider))) {
    return { ok: false, code: "invalid_request", message: '"provider" must be one of apple, google, playground.' };
  }
  if (MOBILE_PROVIDERS.has(raw.provider)) {
    // Before any write, any limiter claim and any credential read. The doors move to cp#136.
    return {
      ok: false,
      code: "not_implemented",
      message: `The ${raw.provider} signup door is not built on this plane yet. Nothing was written.`,
    };
  }
  for (const key of Object.keys(raw)) {
    if (!SIGNUP_FIELDS.has(key)) return { ok: false, code: "invalid_request", message: `Unknown field "${key}".` };
  }
  if (typeof raw.subject !== "string") {
    return { ok: false, code: "invalid_request", message: '"subject" is required.' };
  }
  if (raw.platform !== undefined && raw.platform !== "web") {
    return { ok: false, code: "invalid_request", message: '"platform" must be "web" on this door.' };
  }
  return { ok: true, subject: raw.subject };
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Charge one attempt to the caller's IP prefix. Returns the 429, or null when within the limit.
 *
 * The bucket key is a salted hash (src/signup-subject.ts floodBucket), never an address. The address is the
 * CALLER's own connection address (cf-connecting-ip), never a field or header the playground forwards.
 */
async function chargeFlood(ctx: Ctx, request: Request): Promise<Response | null> {
  const keys = parseHmacKeys(ctx.env.SIGNUP_HMAC_SECRETS);
  const bucket = await floodBucket(keys?.[0].secret ?? "", utcDay(ctx.now), ipPrefix(clientIp(request)));
  const rate = await checkRateLimit(ctx.store, bucket, SIGNUP_FLOOD_PER_HOUR, HOUR);
  if (rate.allowed) return null;
  return errorResponse(
    ctx.requestId,
    "rate_limited",
    "Too many signup attempts from this network.",
    {},
    { "retry-after": String(rate.retryAfterSeconds) },
  );
}

/**
 * Step 2: the flood charge. A request with no well-formed `pcs_` bearer is charged to its IP prefix up
 * front. A well-formed bearer is NOT charged here (the playground's egress must not hit a 5 an hour
 * limit); it is charged at step 4 only if it then fails verification, so guessing credentials is bounded
 * too. Returns the 429, or null.
 */
async function floodStep(ctx: Ctx, request: Request): Promise<Response | null> {
  return hasWellFormedSignupBearer(request) ? null : await chargeFlood(ctx, request);
}

/** Step 4: verify the credential, or refuse. A failed well-formed credential is charged to the flood limit. */
async function credentialStep(
  ctx: Ctx,
  request: Request,
): Promise<{ ok: true; credential: SignupCredentialRow } | { ok: false; response: Response }> {
  const verified = await verifySignupCredential(ctx.store, request);
  if (!verified.ok) {
    if (hasWellFormedSignupBearer(request)) {
      const refused = await chargeFlood(ctx, request);
      if (refused) return { ok: false, response: refused };
    }
    return {
      ok: false,
      response: errorResponse(ctx.requestId, "unauthenticated", "A valid signup credential is required."),
    };
  }
  // Telemetry only. A failed stamp must never fail a signup.
  ctx.waitUntil(ctx.store.touchSignupCredential(verified.credential.id).catch(() => undefined));
  return { ok: true, credential: verified.credential };
}

/**
 * A per-credential window limit. The first refusal in a window writes ONE counts-only log line (an
 * operator watching for a leaked credential needs to see it hit its limit), not one per refused request.
 */
async function chargeCredential(
  ctx: Ctx,
  credentialId: string,
  kind: string,
  limit: number,
  windowSeconds: number,
): Promise<Response | null> {
  const rate = await checkRateLimit(ctx.store, `signup-${kind}:${credentialId}`, limit, windowSeconds);
  if (rate.allowed) return null;
  if (rate.nextCount === limit + 1) {
    console.warn("signup credential limit", {
      event: "signup.credential_limit",
      credential_id: credentialId,
      kind,
      limit,
      window_seconds: windowSeconds,
    });
  }
  return errorResponse(
    ctx.requestId,
    "rate_limited",
    "This credential reached its signup limit.",
    {},
    { "retry-after": String(rate.retryAfterSeconds) },
  );
}

/** POST /v1/signup/challenge. The nonce is for the mobile doors, which are not built (cp#136). */
export function handleSignupChallenge(ctx: Ctx): Response {
  return errorResponse(
    ctx.requestId,
    "not_implemented",
    "The signup challenge is for the mobile doors, which are not built on this plane yet. Nothing was written.",
  );
}

interface TrialDecision {
  grant: SignupTrialGrant | null;
  /** Set when `grant` is null. One of the fixed `trial.reason` words. */
  reason: string | null;
}

/**
 * Step 9: the trial gates, for one subject. NEVER stops the signup; it only decides the grant.
 *
 * 8a the offer (amount above 0, the trial grant gate), 8c a budget READ, 8e the atomic budget CLAIM. 8b, 8d
 * and 8f do not exist on the web door. The claim happens only after everything cheaper agreed, so a request
 * that was going to be refused anyway spends no budget. A claim that is written and then loses its batch
 * stays spent: it burns a little budget and never grants extra.
 */
async function decideTrial(
  ctx: Ctx,
  verdict: WebSignupVerdict,
  credential: SignupCredentialRow,
  subjectHash: string,
): Promise<TrialDecision> {
  if (verdict.trial.paused_reasons.length > 0) return { grant: null, reason: "trials_paused" };
  if (verdict.trial.budget_reasons.length > 0) return { grant: null, reason: "budget_exhausted" };

  const amount = verdict.trial.amount_micro_usd;
  const day = utcDay(ctx.now);
  const doorCap = intSetting(ctx.env.TRIAL_BUDGET_MICRO_USD_WEB);
  const totalCap = intSetting(ctx.env.TRIAL_BUDGET_MICRO_USD_TOTAL);
  const grantCap = intSetting(ctx.env.SIGNUP_WEB_CREDENTIAL_DAILY_GRANTS);
  const credScope = `cred:${credential.id}`;

  try {
    // 8c: READ. No write, so a spent day stops here without touching a counter.
    const spent = await ctx.store.readSignupBudget(day, ["door:web", "total", credScope]);
    if ((spent["door:web"]?.micro_usd ?? 0) + amount > doorCap) return { grant: null, reason: "budget_exhausted" };
    if ((spent.total?.micro_usd ?? 0) + amount > totalCap) return { grant: null, reason: "budget_exhausted" };
    if ((spent[credScope]?.grants ?? 0) + 1 > grantCap) {
      logCredentialCap(credential.id, grantCap);
      return { grant: null, reason: "budget_exhausted" };
    }
    // 8e: CLAIM, the atomic version of the read above.
    const claim = await ctx.store.claimSignupBudget(day, [
      { scope: "door:web", micro_usd: amount, max_micro_usd: doorCap, grants: 1, max_grants: null },
      { scope: "total", micro_usd: amount, max_micro_usd: totalCap, grants: 1, max_grants: null },
      { scope: credScope, micro_usd: 0, max_micro_usd: null, grants: 1, max_grants: grantCap },
    ]);
    if (!claim.ok) {
      if (claim.scope === credScope) logCredentialCap(credential.id, grantCap);
      return { grant: null, reason: "budget_exhausted" };
    }
  } catch (err) {
    // A claim that can not be written is a refusal, so a broken counter grants nothing.
    console.error("signup budget unavailable", {
      event: "signup.budget_failed",
      error: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return { grant: null, reason: "budget_exhausted" };
  }
  return {
    grant: { grant_id: newId("grant"), micro_usd: amount, idempotency_key: `trial:${subjectHash}` },
    reason: null,
  };
}

function logCredentialCap(credentialId: string, cap: number): void {
  console.warn("signup credential daily grant cap", {
    event: "signup.credential_cap",
    credential_id: credentialId,
    daily_grants_cap: cap,
  });
}

function trialBody(ctx: Ctx, decision: TrialDecision): Record<string, unknown> {
  if (!decision.grant) return { granted: false, reason: decision.reason };
  const body: Record<string, unknown> = { granted: true, micro_usd: decision.grant.micro_usd };
  // The expiry is stated only when grants expire. The trial grant gate passes only then (finding D1).
  if ((ctx.trialCapabilities ?? TRIAL_CAPABILITIES).grantExpiry) {
    const days = intSetting(ctx.env.TRIAL_EXPIRY_DAYS, 30) || 30;
    body.expires_at = new Date(ctx.now.getTime() + days * 86_400_000).toISOString();
  }
  return body;
}

export async function handleSignup(ctx: Ctx, request: Request): Promise<Response> {
  // 1. Size cap, parse, unknown fields, unbuilt providers.
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (!body.ok) return errorResponse(ctx.requestId, body.code, body.message);
  const parsed = parseSignupBody(body.value);
  if (!parsed.ok) return errorResponse(ctx.requestId, parsed.code, parsed.message);

  // 2. Flood limit, for a caller with no well-formed credential.
  const flooded = await floodStep(ctx, request);
  if (flooded) return flooded;

  // 3. Launch gates. The same answer with a credential and without one, so the door's state tells a
  //    stranger nothing about a credential. The reasons stay on /health/deep, not on the wire.
  const gates = await evaluateWebSignupGates(ctx, { full: false });
  if (!gates.open) return errorResponse(ctx.requestId, "signup_closed", "Signup is closed.");

  // 4. The credential.
  const auth = await credentialStep(ctx, request);
  if (!auth.ok) return auth.response;
  const credential = auth.credential;

  // 5. Credential limits: its own per-hour limit, then the global rate.
  const limited =
    (await chargeCredential(ctx, credential.id, "cred", intSetting(ctx.env.SIGNUP_WEB_CREDENTIAL_PER_HOUR), HOUR)) ??
    (await chargeCredential(ctx, "all", "global", intSetting(ctx.env.SIGNUP_GLOBAL_PER_MINUTE), 60));
  if (limited) return limited;

  // 6. Subject format (finding D10).
  if (!WEB_SUBJECT_RE.test(parsed.subject)) {
    return errorResponse(ctx.requestId, "invalid_request", '"subject" must be "usr_" followed by 24 lowercase hex characters.');
  }
  const keys = parseHmacKeys(ctx.env.SIGNUP_HMAC_SECRETS);
  if (!keys) return errorResponse(ctx.requestId, "unavailable", "The signup subject key is not configured.");
  const hashes = await subjectHashes(keys, WEB_PROVIDER, parsed.subject);
  const current = hashes[0];

  // 7. Per subject: at most 3 key mints a day.
  const minted = await chargeSubject(ctx, current.hash);
  if (minted) return minted;

  // 8. Subject lookup under every live key version.
  let subject = await ctx.store.getSignupSubject(WEB_PROVIDER, hashes.map((h) => h.hash));
  if (!subject) {
    const created = await createNew(ctx, gates, credential, current);
    if (created.kind === "created") return created.response;
    subject = created.subject; // lost a race to a concurrent first signup: take the repeat path
  }
  return await repeat(ctx, gates, credential, subject);
}

async function chargeSubject(ctx: Ctx, hash: string): Promise<Response | null> {
  const rate = await checkRateLimit(ctx.store, `signup-subject:${hash}`, SIGNUP_SUBJECT_MINTS_PER_DAY, DAY);
  if (rate.allowed) return null;
  return errorResponse(
    ctx.requestId,
    "rate_limited",
    "Too many keys were minted for this account today.",
    {},
    { "retry-after": String(rate.retryAfterSeconds) },
  );
}

type CreateResult = { kind: "created"; response: Response } | { kind: "raced"; subject: SignupSubjectRow };

/** An unknown subject: a new account, a new key and the trial decision, in one batch. */
async function createNew(
  ctx: Ctx,
  gates: WebSignupVerdict,
  credential: SignupCredentialRow,
  current: VersionedHash,
): Promise<CreateResult> {
  const plan = gates.plan;
  if (!plan) throw new Error("signup plan was not read"); // unreachable: an open door has read it
  const accountId = newId("acct");
  const minted = await mintClientKey();
  const decision = await decideTrial(ctx, gates, credential, current.hash);
  try {
    await ctx.store.createSignupAccount({
      account_id: accountId,
      plan_id: plan.id,
      door: "web",
      client: {
        id: minted.clientId,
        account_id: accountId,
        key_id: minted.keyId,
        secret_hash: minted.secretHash,
        label: null,
        platform: "web",
      },
      subject: {
        provider: WEB_PROVIDER,
        subject_hash: current.hash,
        hmac_version: current.version,
        trial_reason: decision.reason,
      },
      trial: decision.grant,
    });
  } catch (err) {
    // A concurrent first signup for this subject won. Its subject row exists now, and the batch wrote
    // nothing (so there is no orphan account). Re-read and take the repeat path. The claim above, if any,
    // stays spent: it burns a little budget and never grants extra.
    const row = await ctx.store.getSignupSubject(WEB_PROVIDER, [current.hash]);
    if (!row) throw err;
    return { kind: "raced", subject: row };
  }
  return {
    kind: "created",
    response: jsonResponse(
      ctx.requestId,
      {
        account: { id: accountId, plan_id: plan.id, door: "web", created: true, status: "active" },
        client_id: minted.clientId,
        // The ONLY time the plaintext key exists outside the playground.
        key: minted.key,
        trial: trialBody(ctx, decision),
      },
      { status: 201 },
    ),
  };
}

/** A known open subject: a new key for the same account, every other key revoked (finding D9). */
async function repeat(
  ctx: Ctx,
  gates: WebSignupVerdict,
  credential: SignupCredentialRow,
  subject: SignupSubjectRow,
): Promise<Response> {
  // A closed subject is final. A `usr_` id is never reused, so a signup for one is refused and nothing is
  // created (a leaked credential can not reopen a deleted user).
  if (subject.account_id === null) {
    return errorResponse(ctx.requestId, "forbidden", "That account is closed.");
  }
  const account = await ctx.store.getAccount(subject.account_id);
  if (!account) {
    console.error("signup subject references a missing account", { requestId: ctx.requestId, accountId: subject.account_id });
    return errorResponse(ctx.requestId, "unavailable", "That subject points at an account that does not exist.");
  }
  if (account.suspended_at || account.closed_at) {
    return errorResponse(ctx.requestId, "forbidden", account.closed_at ? "That account is closed." : "That account is suspended.");
  }
  if (account.door !== "web") {
    // A subject row that points at another door's account is a data error, never a signup to serve.
    return errorResponse(ctx.requestId, "forbidden", "That account is not a web account.");
  }

  // Trial: a subject whose row says a trial was granted never gets another. Otherwise it is the Later
  // grant, run through the same gates in full.
  const decision: TrialDecision = subject.trial_granted
    ? { grant: null, reason: "subject_already_used" }
    : await decideTrial(ctx, gates, credential, subject.subject_hash);

  const minted = await mintClientKey();
  await ctx.store.addSignupKey({
    account_id: account.id,
    provider: WEB_PROVIDER,
    subject_hash: subject.subject_hash,
    client: {
      id: minted.clientId,
      account_id: account.id,
      key_id: minted.keyId,
      secret_hash: minted.secretHash,
      label: null,
      platform: "web",
    },
    // D9. A server rule, never a request field: a lost key or a lost response at the playground must not
    // leave the old keys live until a cap evicts them.
    revoke_others: true,
    trial: decision.grant,
    trial_reason: decision.reason,
  });
  return jsonResponse(
    ctx.requestId,
    {
      account: { id: account.id, plan_id: account.plan_id, door: "web", created: false, status: "active" },
      client_id: minted.clientId,
      key: minted.key,
      trial: trialBody(ctx, decision),
    },
    { status: 201 },
  );
}

/**
 * POST /v1/signup/close { subject }. NOT behind the signup launch gates (finding D6): deletion must work on a
 * closed door. It needs a verified credential, the HMAC secret and D1, and nothing else.
 */
export async function handleSignupClose(ctx: Ctx, request: Request): Promise<Response> {
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (!body.ok) return errorResponse(ctx.requestId, body.code, body.message);
  if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
    return errorResponse(ctx.requestId, "invalid_request", "Request body must be a JSON object.");
  }
  const raw = body.value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!CLOSE_FIELDS.has(key)) return errorResponse(ctx.requestId, "invalid_request", `Unknown field "${key}".`);
  }
  if (typeof raw.subject !== "string") return errorResponse(ctx.requestId, "invalid_request", '"subject" is required.');

  const flooded = await floodStep(ctx, request);
  if (flooded) return flooded;
  const auth = await credentialStep(ctx, request);
  if (!auth.ok) return auth.response;

  const limited = await chargeCredential(
    ctx,
    auth.credential.id,
    "close",
    intSetting(ctx.env.SIGNUP_WEB_CLOSE_PER_HOUR, DEFAULT_CLOSE_PER_HOUR),
    HOUR,
  );
  if (limited) return limited;

  if (!WEB_SUBJECT_RE.test(raw.subject)) {
    return errorResponse(ctx.requestId, "invalid_request", '"subject" must be "usr_" followed by 24 lowercase hex characters.');
  }
  const keys = parseHmacKeys(ctx.env.SIGNUP_HMAC_SECRETS);
  if (!keys) return errorResponse(ctx.requestId, "unavailable", "The signup subject key is not configured, so the subject can not be found.");

  const hashes = await subjectHashes(keys, WEB_PROVIDER, raw.subject);
  const subject = await ctx.store.getSignupSubject(WEB_PROVIDER, hashes.map((h) => h.hash));
  if (!subject) return errorResponse(ctx.requestId, "not_found", "No web account has that subject.");
  // Already closed: 200, no write. A second close is never an error.
  if (subject.account_id === null) return jsonResponse(ctx.requestId, { closed: true, already_closed: true });

  const account = await ctx.store.getAccount(subject.account_id);
  if (!account) {
    console.error("signup subject references a missing account", { requestId: ctx.requestId, accountId: subject.account_id });
    return errorResponse(ctx.requestId, "unavailable", "That subject points at an account that does not exist.");
  }
  // The credential closes WEB accounts only. This is the guard that keeps a leaked credential away from an
  // app account, even if a subject row were ever to point at one.
  if (account.door !== "web") {
    return errorResponse(ctx.requestId, "forbidden", "That account is not a web account.");
  }
  const closedNow = await ctx.store.closeSignupAccount({
    provider: WEB_PROVIDER,
    subject_hash: subject.subject_hash,
    account_id: account.id,
    day: utcDay(ctx.now),
  });
  return jsonResponse(ctx.requestId, { closed: true, already_closed: !closedNow });
}
