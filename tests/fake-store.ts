// In-memory ControlPlaneStore for the tests.
//
// This is the payoff for putting persistence behind an interface: the entire request path -- auth,
// entitlement, rate limit, quota, metering, routing -- runs in plain Node with no workerd, no Miniflare,
// and no network, so the tests are about DECISIONS rather than about SQL.
//
// It mirrors the D1 implementation's SEMANTICS where those semantics are load-bearing, which is the only
// way a test against this fake says anything about production:
//   - recordUsage is idempotent on (client_id, request_id) and only advances the counter when the ledger
//     row was actually new
//   - an unmetered event advances requests and unmetered_requests but NOT micro_usd
//   - consumeEnrollment is single-use and honours expiry
//   - consumeSttTicket is single-use and honours expiry
//   - revokeClient is idempotent and reports whether THIS call revoked a live client
//   - grantCredit is idempotent on the operator's key and reports whether THIS call granted
//   - a metered event advances accounts.spent_micro_usd, which is the column the money gate reads
//   - applyUsageAdjustment is idempotent on its key, moves money ONLY when the audit row was new, and
//     writes a credit_grants row on a downward true-up rather than decrementing spend
//   - advanceReconcileState treats a null watermark as "leave it alone", never as "clear it"

import type {
  AccountRow,
  AsyncJobRow,
  AsyncJobStatus,
  ClientRow,
  ControlPlaneStore,
  InflightClaim,
  ModelPriceRow,
  NewClient,
  PeriodRow,
  PlanRow,
  RateBucket,
  ReconcileStateRow,
  SignupBudgetClaim,
  SignupCredentialRow,
  SignupSubjectRow,
  SignupTrialGrant,
  UsageAdjustmentRow,
  UsageEvent,
  UserTokenRow,
} from "../src/store";
import { classifyUnmetered } from "../src/unmetered";

export interface FakeStoreOptions {
  /** Fixed clock in epoch seconds, so rate-limit windows are deterministic. */
  nowSeconds?: number;
}

export class FakeStore implements ControlPlaneStore {
  plans = new Map<string, PlanRow>();
  accounts = new Map<string, AccountRow>();
  clients = new Map<string, ClientRow>();
  enrollments = new Map<
    string,
    { account_id: string; expires_at: string; consumed_at: string | null; consumed_by_client: string | null }
  >();
  sttTickets = new Map<
    string,
    {
      account_id: string;
      client_id: string;
      expires_at: string;
      consumed_at: string | null;
    }
  >();
  periods = new Map<string, PeriodRow>();
  events: UsageEvent[] = [];
  buckets = new Map<string, RateBucket>();
  userTokens = new Map<string, UserTokenRow>();
  modelPrices = new Map<string, ModelPriceRow>();
  grants = new Map<string, { account_id: string; micro_usd: number }>();
  adjustments: UsageAdjustmentRow[] = [];
  reconcileState = new Map<string, ReconcileStateRow>();
  asyncJobs = new Map<string, AsyncJobRow>();
  /** In-flight slots (#100), keyed by id. */
  inflight = new Map<string, { account_id: string; kind: string; expires_at: number }>();
  /** Set to make the next claimInflightSlot throw, exercising the fail-closed path. */
  failNextInflightClaim = false;
  /** Mirrors the D1 column that has no equivalent on `UsageEvent`, for the reverse check's window. */
  eventCreatedAt = new Map<string, string>();
  nowSeconds: number;
  /** Set to make the next recordUsage throw, exercising the ledger-write-failure path. */
  failNextRecordUsage = false;
  probeFails = false;
  /** Web signup door (#135, #160), keyed `provider|subject_hash`. */
  signupSubjects = new Map<string, SignupSubjectRow>();
  signupCredentials = new Map<string, SignupCredentialRow>();
  /** Daily budget rows, keyed `day|scope`. */
  signupBudget = new Map<string, { micro_usd: number; grants: number }>();
  /** Set to make the next signup batch throw, exercising the "nothing was written" path. */
  failNextSignupBatch = false;

  constructor(options: FakeStoreOptions = {}) {
    this.nowSeconds = options.nowSeconds ?? 1_785_900_000;
  }

  private iso(): string {
    return new Date(this.nowSeconds * 1000).toISOString();
  }

  async getPlan(id: string) {
    return this.plans.get(id) ?? null;
  }

  /**
   * A COPY, not the stored object, and this is load-bearing rather than tidiness.
   *
   * D1 returns a snapshot: a row read at the top of a request does not change underneath the handler when a
   * later write moves the same columns. Handing out the live Map value here breaks that, and it broke it in
   * the direction that matters -- `recordUsage` advancing `spent_micro_usd` retroactively changed the
   * `account` the route had already read, double-counting the spend in a response header. The bug was in this
   * fake and not in production, which is the worst kind: a test that fails for a reason the real store does
   * not have teaches the wrong lesson, and a test that PASSES that way hides a real one.
   */
  async getAccount(id: string) {
    const row = this.accounts.get(id);
    return row ? { ...row } : null;
  }

  async createAccount(args: {
    id: string;
    plan_id: string;
    label: string | null;
    credit_micro_usd: number;
    grant_id: string;
    grant_idempotency_key: string;
  }) {
    const row: AccountRow = {
      id: args.id,
      plan_id: args.plan_id,
      label: args.label,
      created_at: this.iso(),
      suspended_at: null,
      suspended_reason: null,
      unmetered_reset_at: null,
      credit_micro_usd: args.credit_micro_usd,
      spent_micro_usd: 0,
      door: null,
      closed_at: null,
    };
    this.accounts.set(row.id, row);
    this.grants.set(args.grant_idempotency_key, {
      account_id: row.id,
      micro_usd: args.credit_micro_usd,
    });
    return row;
  }

  /** Idempotent on the key, exactly like the D1 INSERT OR IGNORE it stands in for. */
  async grantCredit(args: {
    id: string;
    account_id: string;
    micro_usd: number;
    idempotency_key: string;
    note: string | null;
  }) {
    const account = this.accounts.get(args.account_id);
    const already = this.grants.has(args.idempotency_key);
    if (!already) {
      this.grants.set(args.idempotency_key, {
        account_id: args.account_id,
        micro_usd: args.micro_usd,
      });
      if (account) account.credit_micro_usd += args.micro_usd;
    }
    return { applied: !already, creditMicroUsd: account?.credit_micro_usd ?? 0 };
  }

  async getClientByKeyId(keyId: string) {
    for (const client of this.clients.values()) if (client.key_id === keyId) return client;
    return null;
  }

  async getClient(clientId: string) {
    return this.clients.get(clientId) ?? null;
  }

  async touchClient(clientId: string) {
    const client = this.clients.get(clientId);
    if (client) client.last_seen_at = this.iso();
  }

  async createClient(client: NewClient) {
    const row: ClientRow = {
      id: client.id,
      account_id: client.account_id,
      key_id: client.key_id,
      secret_hash: client.secret_hash,
      label: client.label,
      platform: client.platform,
      created_at: this.iso(),
      last_seen_at: null,
      revoked_at: null,
    };
    this.clients.set(row.id, row);
    return row;
  }

  async revokeClient(clientId: string) {
    const client = this.clients.get(clientId);
    if (!client || client.revoked_at) return false;
    client.revoked_at = this.iso();
    return true;
  }

  async consumeEnrollment(tokenHash: string, clientId: string) {
    const row = this.enrollments.get(tokenHash);
    if (!row) return null;
    if (row.consumed_at) return null;
    if (new Date(row.expires_at).getTime() <= this.nowSeconds * 1000) return null;
    row.consumed_at = this.iso();
    row.consumed_by_client = clientId;
    return { account_id: row.account_id };
  }

  async createEnrollment(args: {
    token_hash: string;
    account_id: string;
    expires_at: string;
    note: string | null;
  }) {
    this.enrollments.set(args.token_hash, {
      account_id: args.account_id,
      expires_at: args.expires_at,
      consumed_at: null,
      consumed_by_client: null,
    });
  }

  async createSttTicket(args: {
    token_hash: string;
    account_id: string;
    client_id: string;
    expires_at: string;
  }) {
    this.sttTickets.set(args.token_hash, {
      account_id: args.account_id,
      client_id: args.client_id,
      expires_at: args.expires_at,
      consumed_at: null,
    });
  }

  async consumeSttTicket(tokenHash: string) {
    const row = this.sttTickets.get(tokenHash);
    if (!row) return null;
    if (row.consumed_at) return null;
    if (new Date(row.expires_at).getTime() <= this.nowSeconds * 1000) return null;
    row.consumed_at = this.iso();
    return { account_id: row.account_id, client_id: row.client_id };
  }

  async suspendAccount(accountId: string, reason: string, atIso: string) {
    const a = this.accounts.get(accountId);
    if (!a || a.suspended_at) return false;
    a.suspended_at = atIso;
    a.suspended_reason = reason;
    return true;
  }

  async unsuspendAccount(accountId: string, atIso: string) {
    const a = this.accounts.get(accountId);
    if (!a) return false;
    const was = a.suspended_at !== null;
    a.suspended_at = null;
    a.suspended_reason = null;
    a.unmetered_reset_at = atIso;
    return was;
  }

  private countedRows(accountId: string | null, sinceIso: string) {
    const since = Date.parse(sinceIso);
    return this.events.filter(
      (e) =>
        !e.metered &&
        classifyUnmetered(e.unmetered_reason) === "counted" &&
        (accountId === null || e.account_id === accountId) &&
        Date.parse(this.eventCreatedAt.get(e.id) ?? this.iso()) >= since,
    );
  }

  async countUnmeteredForAccount(args: { accountId: string; sinceIso: string }) {
    return this.countedRows(args.accountId, args.sinceIso).length;
  }

  async countCeilingDays(args: { accountId: string; sinceIso: string; ceiling: number }) {
    const perDay = new Map<string, number>();
    for (const e of this.countedRows(args.accountId, args.sinceIso)) {
      const day = (this.eventCreatedAt.get(e.id) ?? this.iso()).slice(0, 10);
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    return [...perDay.values()].filter((n) => n >= args.ceiling).length;
  }

  async countUnmeteredDeployment(args: { sinceIso: string; excludeAccountId?: string }) {
    const since = Date.parse(args.sinceIso);
    const rows = this.events.filter(
      (e) =>
        !e.metered &&
        e.account_id !== args.excludeAccountId &&
        Date.parse(this.eventCreatedAt.get(e.id) ?? this.iso()) >= since,
    );
    return {
      total: rows.length,
      counted: rows.filter((e) => classifyUnmetered(e.unmetered_reason) === "counted").length,
    };
  }

  async hasPurchasedCredit(accountId: string) {
    for (const [key, grant] of this.grants) {
      if (grant.account_id !== accountId || grant.micro_usd <= 0) continue;
      if (key.startsWith("signup:") || key.startsWith("aig:") || key.startsWith("trial:")) continue;
      return true;
    }
    return false;
  }

  async getPeriod(accountId: string, periodKey: string) {
    return this.periods.get(`${accountId}|${periodKey}`) ?? null;
  }

  async recordUsage(event: UsageEvent) {
    if (this.failNextRecordUsage) {
      this.failNextRecordUsage = false;
      throw new Error("simulated ledger failure");
    }
    const duplicate = this.events.some(
      (existing) => existing.client_id === event.client_id && existing.request_id === event.request_id,
    );
    if (duplicate) return;
    this.events.push(event);
    // The D1 table stamps `created_at` itself and `UsageEvent` has no field for it, so the fake keeps it
    // beside the row. The reverse check queries on it, and a test that could not set it could not exercise
    // the window boundaries at all.
    if (!this.eventCreatedAt.has(event.id)) this.eventCreatedAt.set(event.id, this.iso());

    const key = `${event.account_id}|${event.period_key}`;
    const row =
      this.periods.get(key) ??
      ({
        account_id: event.account_id,
        period_key: event.period_key,
        micro_usd: 0,
        requests: 0,
        unmetered_requests: 0,
        adjust_spend_micro_usd: 0,
        adjust_credit_micro_usd: 0,
        allowance_spent_micro_usd: 0,
      } satisfies PeriodRow);
    row.requests += 1;
    if (event.metered) {
      row.micro_usd += event.micro_usd;
      row.allowance_spent_micro_usd += event.from_allowance_micro_usd;
    } else {
      row.unmetered_requests += 1;
    }
    this.periods.set(key, row);

    // Prepaid credit only. Allowance never advances this column (mirrors store-d1).
    if (event.metered && event.from_credit_micro_usd > 0) {
      const account = this.accounts.get(event.account_id);
      if (account) account.spent_micro_usd += event.from_credit_micro_usd;
    }
  }

  async getUsageEventByRequestId(requestId: string) {
    return this.events.find((event) => event.request_id === requestId) ?? null;
  }

  /**
   * Idempotent on the key, and the money moves ONLY when the audit row was new.
   *
   * That conditional is the entire safety property of the reconciliation job, so the fake reproduces it
   * rather than approximating it: a test that re-runs a reconciliation against this store must see the
   * second pass change no balance, exactly as production does through `INSERT OR IGNORE`.
   *
   * A `credit` direction also writes a `credit_grants` row under the SAME key, because
   * `accounts.credit_micro_usd` is a running total whose audit trail is that table.
   */
  async countUsageAdjustmentsForRequest(requestId: string) {
    return this.adjustments.filter((existing) => existing.request_id === requestId).length;
  }

  async applyUsageAdjustment(row: UsageAdjustmentRow) {
    if (this.adjustments.some((existing) => existing.idempotency_key === row.idempotency_key)) {
      return { applied: false };
    }
    this.adjustments.push({ ...row });

    const account = this.accounts.get(row.account_id);
    if (row.direction === "spend") {
      if (account) account.spent_micro_usd += row.applied_micro_usd;
    } else {
      this.grants.set(row.idempotency_key, {
        account_id: row.account_id,
        micro_usd: row.applied_micro_usd,
      });
      if (account) account.credit_micro_usd += row.applied_micro_usd;
    }

    const key = `${row.account_id}|${row.period_key}`;
    const period =
      this.periods.get(key) ??
      ({
        account_id: row.account_id,
        period_key: row.period_key,
        micro_usd: 0,
        requests: 0,
        unmetered_requests: 0,
        adjust_spend_micro_usd: 0,
        adjust_credit_micro_usd: 0,
        allowance_spent_micro_usd: 0,
      } satisfies PeriodRow);
    if (row.direction === "spend") period.adjust_spend_micro_usd += row.applied_micro_usd;
    else period.adjust_credit_micro_usd += row.applied_micro_usd;
    this.periods.set(key, period);

    return { applied: true };
  }

  async getReconcileState(gatewayId: string) {
    return this.reconcileState.get(gatewayId) ?? null;
  }

  /** A null watermark LEAVES THE STORED VALUE ALONE, mirroring the D1 `COALESCE(?, watermark)`. */
  async advanceReconcileState(args: {
    gateway_id: string;
    watermark: string | null;
    last_log_id: string | null;
    rows_seen: number;
    rows_adjusted: number;
    at: string;
  }) {
    const existing = this.reconcileState.get(args.gateway_id);
    this.reconcileState.set(args.gateway_id, {
      gateway_id: args.gateway_id,
      watermark: args.watermark ?? existing?.watermark ?? null,
      last_log_id: args.last_log_id ?? existing?.last_log_id ?? null,
      last_run_at: args.at,
      runs: (existing?.runs ?? 0) + 1,
      rows_seen: (existing?.rows_seen ?? 0) + args.rows_seen,
      rows_adjusted: (existing?.rows_adjusted ?? 0) + args.rows_adjusted,
    });
  }

  async listUsageEventsBetween(args: { fromIso: string; toIso: string; limit: number }) {
    const from = Date.parse(args.fromIso);
    const to = Date.parse(args.toIso);
    return this.events
      .map((event) => ({
        id: event.id,
        request_id: event.request_id,
        model_id: event.model_id,
        gateway_log_id: event.gateway_log_id,
        micro_usd: event.micro_usd,
        metered: event.metered,
        created_at: this.eventCreatedAt.get(event.id) ?? this.iso(),
      }))
      .filter((row) => {
        const at = Date.parse(row.created_at);
        return at > from && at <= to;
      })
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .slice(0, Math.max(0, args.limit));
  }

  async getUserToken(accountId: string) {
    return this.userTokens.get(accountId) ?? null;
  }

  async putUserToken(row: UserTokenRow) {
    this.userTokens.set(row.account_id, { ...row });
  }

  async markUserTokenRevoked(accountId: string, at: number) {
    const row = this.userTokens.get(accountId);
    if (row && row.revoked_at === null) row.revoked_at = at;
  }

  async touchUserToken(accountId: string, at: number) {
    const row = this.userTokens.get(accountId);
    if (row) row.last_used_at = at;
  }

  async countLiveUserTokens() {
    let n = 0;
    for (const row of this.userTokens.values()) if (row.revoked_at === null) n += 1;
    return n;
  }

  async getModelPrice(modelId: string) {
    return this.modelPrices.get(modelId) ?? null;
  }

  async listModelPrices() {
    return [...this.modelPrices.values()].sort((a, b) => a.model_id.localeCompare(b.model_id));
  }

  async putModelPrice(row: ModelPriceRow) {
    this.modelPrices.set(row.model_id, { ...row });
  }

  async claimRateBucket(key: string, nowSec: number, windowSeconds: number) {
    const row = this.buckets.get(key);
    if (!row || nowSec - row.window_start >= windowSeconds) {
      const next = { count: 1, window_start: nowSec };
      this.buckets.set(key, next);
      return next;
    }
    const next = { count: row.count + 1, window_start: row.window_start };
    this.buckets.set(key, next);
    return next;
  }

  async putPlan(row: PlanRow) {
    this.plans.set(row.id, { ...row });
  }

  async nowEpochSeconds() {
    return this.nowSeconds;
  }

  async probeSchema() {
    if (this.probeFails) throw new Error("simulated schema probe failure");
  }

  // ---- web signup door (#135, #160) ----

  async getSignupSubject(provider: string, hashes: string[]) {
    for (const hash of hashes) {
      const row = this.signupSubjects.get(`${provider}|${hash}`);
      if (row) return { ...row };
    }
    return null;
  }

  async createSignupAccount(args: {
    account_id: string;
    plan_id: string;
    door: string;
    client: NewClient;
    subject: { provider: string; subject_hash: string; hmac_version: string; trial_reason: string | null };
    trial: SignupTrialGrant | null;
  }) {
    if (this.failNextSignupBatch) {
      this.failNextSignupBatch = false;
      throw new Error("simulated signup batch failure");
    }
    const key = `${args.subject.provider}|${args.subject.subject_hash}`;
    // The D1 batch is atomic: a duplicate subject row writes NOTHING, not even the account.
    if (this.signupSubjects.has(key)) throw new Error("UNIQUE constraint failed: signup_subjects");
    if (args.trial && this.grants.has(args.trial.idempotency_key)) {
      throw new Error("UNIQUE constraint failed: credit_grants.idempotency_key");
    }
    this.accounts.set(args.account_id, {
      id: args.account_id,
      plan_id: args.plan_id,
      label: null,
      created_at: this.iso(),
      suspended_at: null,
      suspended_reason: null,
      unmetered_reset_at: null,
      credit_micro_usd: args.trial?.micro_usd ?? 0,
      spent_micro_usd: 0,
      door: args.door,
      closed_at: null,
    });
    if (args.trial) {
      this.grants.set(args.trial.idempotency_key, { account_id: args.account_id, micro_usd: args.trial.micro_usd });
    }
    await this.createClient(args.client);
    this.signupSubjects.set(key, {
      provider: args.subject.provider,
      subject_hash: args.subject.subject_hash,
      hmac_version: args.subject.hmac_version,
      door: args.door,
      account_id: args.account_id,
      trial_granted: args.trial ? 1 : 0,
      trial_reason: args.trial ? null : args.subject.trial_reason,
      created_at: this.iso(),
      closed_on: null,
    });
  }

  async addSignupKey(args: {
    account_id: string;
    provider: string;
    subject_hash: string;
    client: NewClient;
    revoke_others: boolean;
    trial: SignupTrialGrant | null;
    trial_reason: string | null;
  }) {
    if (this.failNextSignupBatch) {
      this.failNextSignupBatch = false;
      throw new Error("simulated signup batch failure");
    }
    if (args.trial && this.grants.has(args.trial.idempotency_key)) {
      throw new Error("UNIQUE constraint failed: credit_grants.idempotency_key");
    }
    await this.createClient(args.client);
    if (args.revoke_others) {
      for (const c of this.clients.values()) {
        if (c.account_id === args.account_id && c.id !== args.client.id && !c.revoked_at) c.revoked_at = this.iso();
      }
    }
    const subject = this.signupSubjects.get(`${args.provider}|${args.subject_hash}`);
    if (args.trial) {
      this.grants.set(args.trial.idempotency_key, { account_id: args.account_id, micro_usd: args.trial.micro_usd });
      const account = this.accounts.get(args.account_id);
      if (account) account.credit_micro_usd += args.trial.micro_usd;
      if (subject) {
        subject.trial_granted = 1;
        subject.trial_reason = null;
      }
    } else if (subject && !subject.trial_granted) {
      subject.trial_reason = args.trial_reason;
    }
  }

  async closeSignupAccount(args: { provider: string; subject_hash: string; account_id: string; day: string }) {
    const account = this.accounts.get(args.account_id);
    if (account && !account.closed_at) {
      account.closed_at = this.iso();
      account.label = null;
    }
    for (const c of this.clients.values()) {
      if (c.account_id !== args.account_id) continue;
      if (!c.revoked_at) c.revoked_at = this.iso();
      c.label = null;
      c.platform = null;
    }
    const subject = this.signupSubjects.get(`${args.provider}|${args.subject_hash}`);
    if (!subject || subject.account_id !== args.account_id) return false;
    subject.account_id = null;
    subject.closed_on = args.day;
    return true;
  }

  async getSignupCredential(id: string) {
    const row = this.signupCredentials.get(id);
    return row ? { ...row } : null;
  }

  async listSignupCredentials() {
    return [...this.signupCredentials.values()].map((r) => ({ ...r }));
  }

  async createSignupCredential(args: { id: string; secret_hash: string; label: string | null }) {
    this.signupCredentials.set(args.id, {
      id: args.id,
      secret_hash: args.secret_hash,
      door: "web",
      label: args.label,
      created_at: this.iso(),
      last_used_at: null,
      revoked_at: null,
    });
  }

  async revokeSignupCredential(id: string) {
    const row = this.signupCredentials.get(id);
    if (!row || row.revoked_at) return false;
    row.revoked_at = this.iso();
    return true;
  }

  async touchSignupCredential(id: string) {
    const row = this.signupCredentials.get(id);
    if (row) row.last_used_at = this.iso();
  }

  async readSignupBudget(day: string, scopes: string[]) {
    const out: Record<string, { micro_usd: number; grants: number }> = {};
    for (const scope of scopes) {
      const row = this.signupBudget.get(`${day}|${scope}`);
      if (row) out[scope] = { ...row };
    }
    return out;
  }

  async claimSignupBudget(day: string, claims: SignupBudgetClaim[]) {
    const taken: SignupBudgetClaim[] = [];
    for (const c of claims) {
      const key = `${day}|${c.scope}`;
      const row = this.signupBudget.get(key) ?? { micro_usd: 0, grants: 0 };
      const fitsMicro = c.max_micro_usd === null || row.micro_usd + c.micro_usd <= c.max_micro_usd;
      const fitsGrants = c.max_grants === null || row.grants + c.grants <= c.max_grants;
      if (!fitsMicro || !fitsGrants) {
        for (const t of taken) {
          const r = this.signupBudget.get(`${day}|${t.scope}`);
          if (r) {
            r.micro_usd -= t.micro_usd;
            r.grants -= t.grants;
          }
        }
        return { ok: false as const, scope: c.scope };
      }
      this.signupBudget.set(key, { micro_usd: row.micro_usd + c.micro_usd, grants: row.grants + c.grants });
      taken.push(c);
    }
    return { ok: true as const };
  }

  async claimInflightSlot(c: InflightClaim) {
    if (this.failNextInflightClaim) {
      this.failNextInflightClaim = false;
      throw new Error("simulated in-flight claim failure");
    }
    for (const [id, s] of this.inflight) {
      if (s.account_id === c.accountId && s.expires_at <= c.nowSec) this.inflight.delete(id);
    }
    if (this.inflight.has(c.id)) return false;
    let live = 0;
    for (const s of this.inflight.values()) {
      if (s.account_id === c.accountId && s.expires_at > c.nowSec) live++;
    }
    for (const j of this.asyncJobs.values()) {
      if (j.account_id === c.accountId && j.status === "running" && j.created_at > c.asyncSinceIso) live++;
    }
    if (live >= c.cap) return false;
    this.inflight.set(c.id, { account_id: c.accountId, kind: c.kind, expires_at: c.expiresAtSec });
    return true;
  }

  async releaseInflightSlot(id: string, accountId: string) {
    const s = this.inflight.get(id);
    if (s && s.account_id === accountId) this.inflight.delete(id);
  }

  async createAsyncJob(row: AsyncJobRow) {
    // Mirror INSERT OR IGNORE: first writer wins.
    if (this.asyncJobs.has(row.id)) return;
    this.asyncJobs.set(row.id, { ...row });
  }

  async getAsyncJob(id: string) {
    const row = this.asyncJobs.get(id);
    return row ? { ...row } : null;
  }

  async listAsyncJobsByClient({
    clientId,
    limit,
    status,
  }: {
    clientId: string;
    limit: number;
    status?: AsyncJobStatus;
  }) {
    return [...this.asyncJobs.values()]
      .filter((j) => j.client_id === clientId && (status === undefined || j.status === status))
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
      .slice(0, limit)
      .map((j) => ({ ...j }));
  }

  async updateAsyncJob(args: {
    id: string;
    status: AsyncJobRow["status"];
    result_json?: string | null;
    error_code?: string | null;
    error_detail?: string | null;
    updated_at: string;
  }) {
    const row = this.asyncJobs.get(args.id);
    if (!row) return;
    this.asyncJobs.set(args.id, {
      ...row,
      status: args.status,
      result_json: args.result_json !== undefined ? args.result_json : row.result_json,
      error_code: args.error_code !== undefined ? args.error_code : row.error_code,
      error_detail: args.error_detail !== undefined ? args.error_detail : row.error_detail,
      updated_at: args.updated_at,
    });
  }
}

/** A plan whose numbers are convenient for arithmetic assertions, not a product tier. */
export function testPlan(overrides: Partial<PlanRow> = {}): PlanRow {
  return {
    id: "test",
    name: "Test",
    signup_credit_micro_usd: 1_000_000,
    monthly_included_micro_usd: 0,
    requests_per_minute: 20,
    max_output_tokens: 1024,
    allowed_tiers: "standard",
    ...overrides,
  };
}
