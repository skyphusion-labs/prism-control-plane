// The persistence seam: row shapes and the ControlPlaneStore interface.
//
// AN INTERFACE RATHER THAN DIRECT D1 CALLS, for one concrete reason: it makes the whole request path
// -- auth, entitlement, quota, metering, the router itself -- testable in plain Node vitest with an
// in-memory fake, no workerd and no Miniflare. The estate pattern (vivijure-control-plane's
// ControlPlaneStore / store-d1 split) exists for the same reason, and the payoff is that the tests
// which matter here are about DECISIONS, not about SQL.
//
// Row types mirror migrations/0001_init.sql exactly, snake_case included. They are deliberately not
// prettified into camelCase at this layer: a row type that does not look like its table is a type that
// can silently drift from it.

import type { MeterUnit } from "./catalog";

export interface PlanRow {
  id: string;
  name: string;
  /** The opening prepaid grant, applied once at account creation. Renamed in migration 0002. */
  signup_credit_micro_usd: number;
  /**
   * Monthly included spend for the current UTC period, integer micro-USD. Migration 0004 / issue #11.
   * Zero means pure prepaid. Spent before credit; unused expires at period roll, never becomes credit.
   */
  monthly_included_micro_usd: number;
  requests_per_minute: number;
  max_output_tokens: number;
  allowed_tiers: string;
}

export interface AccountRow {
  id: string;
  plan_id: string;
  label: string | null;
  created_at: string;
  suspended_at: string | null;
  /** Why `suspended_at` is set. A fixed word. Null when not suspended. Migration 0013. */
  suspended_reason: string | null;
  /** An operator reset: the unmetered ceiling counts only rows at or after this. Migration 0013. */
  unmetered_reset_at: string | null;
  /** Total prepaid credit granted, ever. Monotonic. See balance.ts. */
  credit_micro_usd: number;
  /** Total metered spend recorded, ever. Monotonic. */
  spent_micro_usd: number;
  /** The signup door: 'ios', 'android' or 'web'. Null for an operator-made account. Migration 0014. */
  door: string | null;
  /** Set when the account is closed. A closed account refuses every route. Migration 0014. */
  closed_at: string | null;
}

/** One signup subject (a keyed hash, never the subject). Migration 0014. */
export interface SignupSubjectRow {
  provider: string;
  subject_hash: string;
  /** The HMAC key version that made `subject_hash`. */
  hmac_version: string;
  door: string;
  /** Null once the account is closed: the tombstone state. */
  account_id: string | null;
  /** 0 or 1. */
  trial_granted: number;
  trial_reason: string | null;
  created_at: string;
  closed_on: string | null;
}

/** The playground credential, `pcs_<id>_<secret>`. Only the SHA-256 of the secret is stored. */
export interface SignupCredentialRow {
  id: string;
  secret_hash: string;
  door: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** The trial grant a signup batch writes. */
export interface SignupTrialGrant {
  grant_id: string;
  micro_usd: number;
  /** `trial:<subject hash>`. credit_grants enforces it unique, so retries grant at most once. */
  idempotency_key: string;
}

/** One scope of a daily budget claim. A null cap means "count only". */
export interface SignupBudgetClaim {
  scope: string;
  micro_usd: number;
  max_micro_usd: number | null;
  grants: number;
  max_grants: number | null;
}

/**
 * One minted upstream credential.
 *
 * `token_enc` is CIPHERTEXT and must never be logged, returned, or compared. Timestamps are epoch
 * seconds (integers) rather than the ISO strings used elsewhere in the schema, because this row is
 * written and read by code that already works in epoch seconds for the rate limiter.
 */
export interface UserTokenRow {
  account_id: string;
  cf_token_id: string;
  token_enc: string;
  minted_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
}

/**
 * Operator-set rate override. Token columns for chat; optional unit_micro_usd for non-chat.
 * unit_micro_usd null means this row is a token override only.
 */
export interface ModelPriceRow {
  model_id: string;
  input_micro_usd_per_mtok: number;
  output_micro_usd_per_mtok: number;
  /** Integer micro-USD per catalog unit (request / audio_minute / k_characters / second). */
  unit_micro_usd: number | null;
  /**
   * The unit `unit_micro_usd` is priced in. REQUIRED whenever `unit_micro_usd` is set: the meter
   * refuses an override whose unit is null or differs from the catalog's unit for the model, so a
   * per-request number can never be read as a per-second one (prism-control-plane#150).
   */
  unit_micro_usd_unit: MeterUnit | null;
  priced_at: string;
  note: string | null;
}

export interface ClientRow {
  id: string;
  account_id: string;
  key_id: string;
  /** SHA-256 hex of the bearer secret. The plaintext is never stored. */
  secret_hash: string;
  label: string | null;
  platform: string | null;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

export interface PeriodRow {
  account_id: string;
  period_key: string;
  micro_usd: number;
  requests: number;
  unmetered_requests: number;
  /**
   * Reconciliation true-ups for this month, in two monotonic counters. Migration 0003.
   *
   * SEPARATE FROM `micro_usd` ON PURPOSE. `micro_usd` is the sum of what our own meter ESTIMATED, and
   * keeping it that way is what makes estimate-versus-billed a readable comparison a month later. Folding
   * the drift into it would leave one number that is neither.
   */
  adjust_spend_micro_usd: number;
  adjust_credit_micro_usd: number;
  /** Allowance burned this period. Migration 0004. Does not touch accounts.spent_micro_usd. */
  allowance_spent_micro_usd: number;
}

/** One ledger write. Counts only; see the migration header for why there is no text field here. */
/**
 * How a ledger row's price was arrived at. Mirrors migration 0010.
 *
 * `metered` answers "did we charge for this". This answers "can we defend the number". They stopped
 * being the same question when issue #99 added the estimate path: a cancelled stream is charged, so
 * it is metered, but nothing measured it. A reader must not have to re-derive that from two other
 * columns.
 *
 *   measured          the upstream reported token counts, or the units were observed.
 *   estimated_output  the input came from the request text; the output was estimated from the bytes
 *                     received before the stream was cut. Rounded DOWN. Reconcile trues it up.
 *   unpriced          we could not price it at all. Pairs with `metered: false`.
 */
export type PriceBasis = "measured" | "estimated_output" | "unpriced";

export interface UsageEvent {
  id: string;
  request_id: string;
  account_id: string;
  client_id: string;
  model_id: string;
  period_key: string;
  input_tokens: number | null;
  output_tokens: number | null;
  micro_usd: number;
  /** Portion of micro_usd taken from this period's monthly allowance. Migration 0004. */
  from_allowance_micro_usd: number;
  /** Portion of micro_usd taken from prepaid credit (advances accounts.spent_micro_usd). */
  from_credit_micro_usd: number;
  metered: boolean;
  /**
   * REQUIRED, with no default, and that is the point. A money row must state its own basis at the
   * site that builds it, so a new settlement path cannot inherit the word "measured" by omission.
   */
  price_basis: PriceBasis;
  unmetered_reason: string | null;
  upstream_status: number | null;
  gateway_log_id: string | null;
}

/**
 * One true-up of a ledger row against AI Gateway's own cost figure. Mirrors migration 0003.
 *
 * `direction` names which monotonic column on `accounts` this row advanced, and `applied_micro_usd` is
 * always positive. Both are stored rather than derived from the sign of `delta_micro_usd` so a reader
 * never has to re-derive the rule that upward drift is spend and downward drift is credit.
 */
export interface UsageAdjustmentRow {
  id: string;
  account_id: string;
  /** The ledger row this trues up, or null when the gateway row matched nothing we recorded. */
  usage_event_id: string | null;
  request_id: string;
  gateway_log_id: string;
  period_key: string;
  model_id: string | null;
  estimate_micro_usd: number;
  gateway_micro_usd: number;
  /** gateway minus estimate. Signed. */
  delta_micro_usd: number;
  direction: "spend" | "credit";
  applied_micro_usd: number;
  /** `aig:<gateway log id>`. Unique, and what makes a re-run of the job a no-op. */
  idempotency_key: string;
  note: string | null;
}

/** Where reconciliation got to for one gateway. One row per gateway; see migration 0003. */
export interface ReconcileStateRow {
  gateway_id: string;
  /** ISO 8601. Null means the job has never run against this gateway. */
  watermark: string | null;
  last_log_id: string | null;
  last_run_at: string | null;
  runs: number;
  rows_seen: number;
  rows_adjusted: number;
}

/** The ledger fields the reverse check needs. Deliberately not the whole row. */
export interface UsageEventKey {
  id: string;
  request_id: string;
  model_id: string;
  gateway_log_id: string | null;
  micro_usd: number;
  metered: boolean;
  created_at: string;
}

export interface RateBucket {
  count: number;
  /** Epoch seconds. */
  window_start: number;
}

export interface NewClient {
  id: string;
  account_id: string;
  key_id: string;
  secret_hash: string;
  label: string | null;
  platform: string | null;
}

/** One in-flight claim (#100). Times are epoch seconds except `asyncSinceIso`, which matches async_jobs. */
export interface InflightClaim {
  id: string;
  accountId: string;
  kind: string;
  nowSec: number;
  expiresAtSec: number;
  asyncSinceIso: string;
  cap: number;
}

export interface ControlPlaneStore {
  getPlan(id: string): Promise<PlanRow | null>;
  getAccount(id: string): Promise<AccountRow | null>;
  /**
   * Create an account and apply its plan's opening grant in ONE write.
   *
   * The grant is part of creation rather than a follow-up call because an account that exists with zero
   * credit is an account that 402s on its first request, and a two-step create leaves exactly that state
   * behind whenever the second step fails.
   */
  createAccount(args: {
    id: string;
    plan_id: string;
    label: string | null;
    credit_micro_usd: number;
    grant_id: string;
    grant_idempotency_key: string;
  }): Promise<AccountRow>;

  /**
   * Add prepaid credit. Idempotent on `idempotency_key`.
   *
   * Returns `applied: false` when the key was already used, which is a SUCCESS: a retried top-up must be
   * safe. The distinction is returned rather than hidden so an operator can tell "granted" from
   * "already granted" without reading the grants table.
   */
  grantCredit(args: {
    id: string;
    account_id: string;
    micro_usd: number;
    idempotency_key: string;
    note: string | null;
  }): Promise<{ applied: boolean; creditMicroUsd: number }>;

  /** Look up by the non-secret half of the bearer. The caller compares the secret hash itself. */
  getClientByKeyId(keyId: string): Promise<ClientRow | null>;
  /** Look up by primary id (e.g. STT finalize after a signed handoff). */
  getClient(clientId: string): Promise<ClientRow | null>;
  /** Best-effort last-seen stamp. A failure here must never fail the request it belongs to. */
  touchClient(clientId: string): Promise<void>;
  createClient(client: NewClient): Promise<ClientRow>;
  /** Kill a client key. Idempotent; returns false when there was no such live client. */
  revokeClient(clientId: string): Promise<boolean>;

  /**
   * Suspend an account, with a reason. Idempotent: returns false when it was already suspended, and
   * never overwrites the first reason or time.
   */
  suspendAccount(accountId: string, reason: string, atIso: string): Promise<boolean>;
  /**
   * Operator reset: lift a suspension, clear its reason, and stamp `unmetered_reset_at` so the ceiling
   * starts counting again from `atIso`. Returns true when the account WAS suspended; the reset applies
   * either way (it also clears a day's lockout). Unknown account: false, nothing written.
   */
  unsuspendAccount(accountId: string, atIso: string): Promise<boolean>;

  /**
   * Unmetered rows of class `counted` for one account since an instant. The ceiling counts these and
   * nothing else: provider-side failures are not counted (src/unmetered.ts).
   */
  countUnmeteredForAccount(args: { accountId: string; sinceIso: string }): Promise<number>;
  /** UTC days since an instant on which one account's counted unmetered rows reached `ceiling`. */
  countCeilingDays(args: { accountId: string; sinceIso: string; ceiling: number }): Promise<number>;
  /** All unmetered rows in the deployment since an instant, and how many were class `counted`. */
  countUnmeteredDeployment(args: { sinceIso: string; excludeAccountId?: string }): Promise<{ total: number; counted: number }>;
  /**
   * Whether the account holds purchased or operator credit: any credit grant whose key is not the
   * opening `signup:` grant, a reconcile `aig:` true-up, or a `trial:` grant.
   */
  hasPurchasedCredit(accountId: string): Promise<boolean>;

  /**
   * Redeem an enrollment token, returning the account it was scoped to, or null.
   *
   * MUST be single-use by a conditional write (an UPDATE guarded on consumed_at IS NULL), never a read
   * followed by a write: two devices redeeming the same token concurrently must not both succeed.
   */
  consumeEnrollment(tokenHash: string, clientId: string): Promise<{ account_id: string } | null>;
  createEnrollment(args: {
    token_hash: string;
    account_id: string;
    expires_at: string;
    note: string | null;
  }): Promise<void>;

  /**
   * Mint a short-lived STT session ticket (hash only; plaintext returns once on POST /v1/stt/sessions).
   */
  createSttTicket(args: {
    token_hash: string;
    account_id: string;
    client_id: string;
    expires_at: string;
  }): Promise<void>;

  /**
   * Redeem an STT ticket. Single-use via conditional UPDATE (consumed_at IS NULL + not expired).
   * Returns account/client binding or null (unknown, already used, or expired).
   */
  consumeSttTicket(tokenHash: string): Promise<{ account_id: string; client_id: string } | null>;

  getPeriod(accountId: string, periodKey: string): Promise<PeriodRow | null>;

  /**
   * Write one ledger row, advance the period counter, and advance the account's spend.
   *
   * IDEMPOTENT on (client_id, request_id): a retried write is ignored rather than double-counted. Both
   * counter increments MUST be conditional on the ledger insert having actually happened, or a retry
   * would charge one request twice. The account spend is the one the money gate reads, so a
   * double-increment there is a user being denied service for a request they made once.
   */
  recordUsage(event: UsageEvent): Promise<void>;

  /**
   * The ledger row for one correlation id, or null.
   *
   * `request_id` alone is not the ledger's unique index -- (client_id, request_id) is -- but a request id
   * is minted per request by this plane, so at most one row can carry it. The lookup is by request id
   * because that is the only handle the gateway log carries: `cf-aig-metadata` has no room for a sixth
   * entry (Cloudflare keeps the first five), so the client id is not in it.
   */
  getUsageEventByRequestId(requestId: string): Promise<UsageEvent | null>;

  /**
   * Write one true-up and move the money it implies. Idempotent on `idempotency_key`.
   *
   * MUST BE GATED ON THE AUDIT INSERT, exactly like recordUsage and grantCredit: the money moves only
   * when the adjustment row was actually new, so a re-run of the reconciliation job over rows it has
   * already seen cannot charge or credit twice. `applied: false` means "already trued up", which is a
   * success.
   *
   * A `credit` direction MUST also write a `credit_grants` row, because `accounts.credit_micro_usd` is
   * a running total whose audit trail is that table; advancing the column without a grant row would
   * make the two unreconcilable, which is the state migration 0002 exists to prevent.
   */
  applyUsageAdjustment(row: UsageAdjustmentRow): Promise<{ applied: boolean }>;

  /**
   * How many true-ups already exist for one request id, under ANY idempotency key. Reconcile applies at
   * most one per request, and an earlier run may have keyed per gateway row.
   */
  countUsageAdjustmentsForRequest(requestId: string): Promise<number>;

  /** Reconciliation's watermark for one gateway, or null when it has never run. */
  getReconcileState(gatewayId: string): Promise<ReconcileStateRow | null>;
  /**
   * Record a completed run: advance the watermark and add to the run counters.
   *
   * `watermark` is null when the run decided not to advance it (see `nextWatermark`), and a null MUST
   * leave the stored value alone rather than clearing it. Clearing would send the next run back to the
   * beginning of the gateway's history.
   */
  advanceReconcileState(args: {
    gateway_id: string;
    watermark: string | null;
    last_log_id: string | null;
    rows_seen: number;
    rows_adjusted: number;
    at: string;
  }): Promise<void>;

  /**
   * Ledger rows created inside a window, for the reverse check.
   *
   * This is how "a request we metered but never actually made" becomes visible: the reconciliation run
   * already holds every gateway request id in the window, so a ledger row whose id is absent from that
   * set is either a call that never reached the gateway or a gateway row that has not landed yet.
   * Bounded by `limit` because an unbounded scan of the ledger is not something a request path may do.
   */
  listUsageEventsBetween(args: { fromIso: string; toIso: string; limit: number }): Promise<UsageEventKey[]>;

  /** This account's minted upstream credential, live or revoked, or null when it never had one. */
  getUserToken(accountId: string): Promise<UserTokenRow | null>;
  /** Insert or replace the credential row. Called only after a successful mint. */
  putUserToken(row: UserTokenRow): Promise<void>;
  /** Stamp revoked_at. Called only AFTER Cloudflare confirmed the revocation. */
  markUserTokenRevoked(accountId: string, at: number): Promise<void>;
  /** Best-effort usage stamp. A failure here must never fail the request it belongs to. */
  touchUserToken(accountId: string, at: number): Promise<void>;
  /**
   * How many un-revoked upstream credentials this plane currently holds.
   *
   * This is the number the per-user token budget is checked against, and it counts what WE minted, not what
   * the Cloudflare account holds in total -- the account's 500 slots are shared with vivijure and with every
   * operator token, so this number is a floor on consumption and the budget must be set with that headroom
   * already subtracted.
   */
  countLiveUserTokens(): Promise<number>;

  /** An operator price override for one model, or null when none is set. */
  getModelPrice(modelId: string): Promise<ModelPriceRow | null>;
  /** Every override, for the operator surface and for GET /v1/models. */
  listModelPrices(): Promise<ModelPriceRow[]>;
  /** Set or replace one override. */
  putModelPrice(row: ModelPriceRow): Promise<void>;

  /**
   * Atomically claim one rate-limit attempt. See rate-limit.ts -- a non-atomic read/write pair
   * multiplies the plan's rpm under parallel load.
   */
  claimRateBucket(
    key: string,
    nowSec: number,
    windowSeconds: number,
  ): Promise<RateBucket>;
  /** Epoch seconds from the STORE's clock, so the limiter and the stored windows agree. */
  nowEpochSeconds(): Promise<number>;

  /**
   * Claim one in-flight slot for an account (#100, inflight.ts). ATOMIC: count and insert in one
   * write, so concurrent claims cannot all pass. Counts the account's unexpired slots plus its async
   * jobs still `running` and created after `asyncSinceIso`. Inserts only when that count is below
   * `cap`. Expired slots for the account are deleted in the same transaction. Returns whether the
   * slot was inserted. An id that already exists is not a second claim: it returns false.
   */
  claimInflightSlot(args: InflightClaim): Promise<boolean>;
  /** Release one slot. Scoped by account, so an id alone can never free another account's slot. */
  releaseInflightSlot(id: string, accountId: string): Promise<void>;

  /**
   * Create or replace a plan row. Operator surface only; product numbers are not invented here.
   * Existing accounts keep their plan_id -- changing numbers on a live plan affects them immediately.
   */
  putPlan(row: PlanRow): Promise<void>;

  /** Cheap probe for GET /health/deep. Resolves when the schema this code expects is present. */
  probeSchema(): Promise<void>;

  // ---- web signup door (#135, #160) ----

  /** The subject row whose hash is any of `hashes` (one per live HMAC key version), or null. */
  getSignupSubject(provider: string, hashes: string[]): Promise<SignupSubjectRow | null>;
  /**
   * First signup for a subject: the account, the subject row, the client and (when `trial` is set) the
   * trial grant, in ONE atomic batch. The account's credit is the trial amount, or 0. MUST throw when the
   * subject row already exists, so two concurrent first signups for one subject cannot both create an
   * account; the loser re-reads and takes the repeat path.
   */
  createSignupAccount(args: {
    account_id: string;
    plan_id: string;
    door: string;
    client: NewClient;
    subject: { provider: string; subject_hash: string; hmac_version: string; trial_reason: string | null };
    trial: SignupTrialGrant | null;
  }): Promise<void>;
  /**
   * Repeat signup: a new client for an existing account, in ONE atomic batch. `revoke_others` revokes every
   * other live key of the account in the same batch (D9). A `trial` is the Later grant, and marks the
   * subject row. Without a trial, `trial_reason` is written back to the row when it has no trial.
   */
  addSignupKey(args: {
    account_id: string;
    provider: string;
    subject_hash: string;
    client: NewClient;
    revoke_others: boolean;
    trial: SignupTrialGrant | null;
    trial_reason: string | null;
  }): Promise<void>;
  /**
   * Close one account: revoke every key, set closed_at, null the account and client labels and platform,
   * and unlink the subject row (account_id null, closed_on = `day`). Returns true when THIS call closed it,
   * false when the subject was already unlinked.
   */
  closeSignupAccount(args: {
    provider: string;
    subject_hash: string;
    account_id: string;
    day: string;
  }): Promise<boolean>;

  getSignupCredential(id: string): Promise<SignupCredentialRow | null>;
  listSignupCredentials(): Promise<SignupCredentialRow[]>;
  createSignupCredential(args: { id: string; secret_hash: string; label: string | null }): Promise<void>;
  /** Idempotent. Returns true when THIS call revoked a live credential. */
  revokeSignupCredential(id: string): Promise<boolean>;
  /** Best-effort last-used stamp. A failure must never fail the request. */
  touchSignupCredential(id: string): Promise<void>;

  /** Budget rows for one UTC day. A scope with no row has spent nothing. */
  readSignupBudget(day: string, scopes: string[]): Promise<Record<string, { micro_usd: number; grants: number }>>;
  /**
   * Claim a day's budget across scopes. ATOMIC per scope: each claim is one conditional write that adds
   * only if the result stays at or under its caps. If any scope refuses, the scopes that were written are
   * given back and the refused scope is named. A claim that can not be written is a refusal.
   */
  claimSignupBudget(day: string, claims: SignupBudgetClaim[]): Promise<{ ok: true } | { ok: false; scope: string }>;

  // ---- async long-run jobs (video / music poll) ----

  createAsyncJob(row: AsyncJobRow): Promise<void>;
  getAsyncJob(id: string): Promise<AsyncJobRow | null>;
  /**
   * Recent jobs for ONE caller, newest first, for GET /v1/jobs (#92).
   *
   * Why this exists: getAsyncJob is keyed by id alone, so a client that lost a
   * job id had no way back to paid work (a poll timeout, a crash, a reinstall).
   * Scoped by client_id, which is the same ownership predicate handleGetJob
   * already applies, so this opens no cross-account enumeration.
   *
   * Rides async_jobs_client_created (client_id, created_at DESC) from migration
   * 0009, which existed and was unused.
   */
  listAsyncJobsByClient(args: {
    clientId: string;
    limit: number;
    status?: AsyncJobStatus;
  }): Promise<AsyncJobRow[]>;
  /**
   * Update status / result / error. `result_json` is asset URLs only (no prompts).
   */
  updateAsyncJob(args: {
    id: string;
    status: AsyncJobStatus;
    result_json?: string | null;
    error_code?: string | null;
    error_detail?: string | null;
    updated_at: string;
  }): Promise<void>;
}

/** Status for long-run video/music jobs (mobile poll). */
export type AsyncJobStatus = "queued" | "running" | "succeeded" | "failed";

export type AsyncJobKind = "video" | "music" | "speech" | "image";

/**
 * One long-run job. `result_json` is JSON like `{ "video": "https://..." }`,
 * `{ "audio": "https://..." }`, or image `{ "data": [{ "url": "..." }] }`,
 * never prompts or lyrics (privacy).
 */
export interface AsyncJobRow {
  id: string;
  account_id: string;
  client_id: string;
  kind: AsyncJobKind;
  model_id: string;
  status: AsyncJobStatus;
  result_json: string | null;
  error_code: string | null;
  error_detail: string | null;
  request_id: string;
  created_at: string;
  updated_at: string;
}
