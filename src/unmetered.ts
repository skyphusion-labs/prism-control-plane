// The unmetered ceiling (prism-control-plane#148, S1-14, S1-16).
//
// A request the plane cannot price is recorded UNMETERED with a zero charge. Reconcile charges it later,
// but only when the cron is live, so until then every such request is free service. An attacker who finds
// an input that lands in the unmetered path gets free inference on any number of trial accounts.
//
// THE CONTROL, in the order it acts:
//
//   1. COUNT FROM THE LEDGER inside the gate (usage_events), never from a second counter. A counter is a
//      second source of truth that can drift from the rows it counts.
//   2. PROVIDER-SIDE FAILURES DO NOT COUNT. A provider outage must not walk an honest trial user to the
//      ceiling, because a retry button turns five failed requests into a suspension. See classifyUnmetered.
//   3. FIRST STEP IS A LOCKOUT TO THE END OF THE UTC DAY (429 `unmetered_limit`), not a suspension. DECISION:
//      a suspension closes every route at auth, including /v1/me and job polling, and takes an operator to
//      lift. A lockout costs an honest user at most the rest of one day and needs no operator.
//   4. SUSPENSION ON REPEAT: an account that reaches the ceiling on a second UTC day inside the lookback
//      window is suspended, with a reason and a time.
//   5. SUSPENSION IS FOR TRIAL ACCOUNTS ONLY and never for an account that holds purchased credit: both are
//      exempt from the ceiling entirely (reconcile charges them, and they paid).
//   6. SUSPENSION PAUSES while the deployment-wide unmetered count is above the alert line, so a provider
//      or platform incident cannot suspend the user base. The lockout still applies during the pause.

import type { Env } from "./env";
import type { ControlPlaneStore } from "./store";

/** Recommended in docs/CONTRACT.md. */
export const DEFAULT_UNMETERED_DAILY_CEILING = 5;
/** Deployment-wide unmetered rows in the last hour above which the alert fires and suspension pauses. */
export const DEFAULT_UNMETERED_ALERT_PER_HOUR = 20;
export const DEFAULT_TRIAL_PLAN_ID = "trial";
/** How far back the repeat check looks, and how many ceiling days inside it earn a suspension. */
export const REPEAT_WINDOW_DAYS = 7;
export const REPEAT_DAYS_TO_SUSPEND = 2;
export const SUSPEND_REASON_REPEAT = "unmetered_ceiling_repeat";

export type UnmeteredClass = "provider" | "counted";

/**
 * Why an unmetered row counts toward the ceiling, from its reason. NULL reason (a metered row) is null.
 *
 * ONE FUNCTION, called at the single place a row is written, so the rule cannot differ between the writer
 * and a reader. The chat door writes prose reasons, so two are matched by prefix; the prefixes are the
 * first words of the strings in src/routes/chat.ts, and tests/unmetered.test.ts pins them to the source.
 * Anything not named here COUNTS: an unknown reason must not become a free pass.
 */
export function classifyUnmetered(reason: string | null): UnmeteredClass | null {
  if (reason === null) return null;
  if (reason === "upstream_error" || reason === "timeout" || reason === "provider_failed") return "provider";
  if (reason.startsWith("upstream did not ")) return "provider";
  if (reason.startsWith("the stream failed (upstream or transport error)")) return "provider";
  return "counted";
}

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  const s = (raw ?? "").trim();
  if (!/^[0-9]+$/.test(s)) return fallback;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

export function unmeteredDailyCeiling(env: Pick<Env, "UNMETERED_DAILY_CEILING">): number {
  return positiveInt(env.UNMETERED_DAILY_CEILING, DEFAULT_UNMETERED_DAILY_CEILING, 1000);
}

export function unmeteredAlertPerHour(env: Pick<Env, "UNMETERED_ALERT_PER_HOUR">): number {
  return positiveInt(env.UNMETERED_ALERT_PER_HOUR, DEFAULT_UNMETERED_ALERT_PER_HOUR, 1_000_000);
}

export function trialPlanId(env: Pick<Env, "TRIAL_PLAN_ID">): string {
  const s = (env.TRIAL_PLAN_ID ?? "").trim();
  return s || DEFAULT_TRIAL_PLAN_ID;
}

/** Start of the UTC day containing `now`, as ISO. */
export function utcDayStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

/** Seconds from `now` to the next UTC midnight. At least 1. */
export function secondsToUtcMidnight(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

export type CeilingDecision =
  | { outcome: "ok" }
  | { outcome: "locked_out"; countToday: number; ceiling: number; retryAfterSeconds: number }
  | { outcome: "suspended"; countToday: number; ceiling: number };

export interface CeilingArgs {
  store: ControlPlaneStore;
  env: Pick<Env, "UNMETERED_DAILY_CEILING" | "UNMETERED_ALERT_PER_HOUR" | "TRIAL_PLAN_ID">;
  account: { id: string; plan_id: string; unmetered_reset_at?: string | null };
  now: Date;
}

/**
 * The gate. Called once per admitted request on a door that spends, after authentication.
 *
 * Never throws: a failure to read the ledger fails OPEN here (returns ok) and says so at error level.
 * Failing closed would make a D1 hiccup refuse every trial user, and the ceiling is a second line of
 * defence behind admission holds and reconcile, not the only one.
 */
export async function checkUnmeteredCeiling(args: CeilingArgs): Promise<CeilingDecision> {
  const { store, env, account, now } = args;
  if (account.plan_id !== trialPlanId(env)) return { outcome: "ok" };
  try {
    const ceiling = unmeteredDailyCeiling(env);
    // An operator reset moves the floor of every count to that instant (see migration 0013).
    const resetMs = account.unmetered_reset_at ? Date.parse(account.unmetered_reset_at) : NaN;
    const floorIso = (iso: string): string =>
      Number.isFinite(resetMs) && resetMs > Date.parse(iso) ? new Date(resetMs).toISOString() : iso;
    const countToday = await store.countUnmeteredForAccount({
      accountId: account.id,
      sinceIso: floorIso(utcDayStart(now)),
    });
    if (countToday < ceiling) return { outcome: "ok" };

    // Over the ceiling. An account with purchased credit is exempt from lockout and suspension both.
    if (await store.hasPurchasedCredit(account.id)) return { outcome: "ok" };

    const lookback = new Date(now.getTime() - REPEAT_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const ceilingDays = await store.countCeilingDays({
      accountId: account.id,
      sinceIso: floorIso(lookback),
      ceiling,
    });
    if (ceilingDays >= REPEAT_DAYS_TO_SUSPEND) {
      const deployment = await store.countUnmeteredDeployment({
        sinceIso: new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
        // The pause answers an INCIDENT, so it reads only rows that count (a provider outage is class
        // provider and is not an incident of ours) and leaves out the account being judged (one account
        // cannot hold suspension off for everyone, ernst R2).
        excludeAccountId: account.id,
      });
      if (deployment.counted >= unmeteredAlertPerHour(env)) {
        // PAUSED, and said out loud: this is the incident case. Counts only.
        console.error("unmetered suspension paused", {
          event: "unmetered.suspension_paused",
          deployment_counted_last_hour: deployment.counted,
          alert_per_hour: unmeteredAlertPerHour(env),
        });
      } else {
        const suspended = await store.suspendAccount(account.id, SUSPEND_REASON_REPEAT, now.toISOString());
        console.error("unmetered ceiling suspension", {
          event: "unmetered.suspended",
          account_id: account.id,
          applied: suspended,
          count_today: countToday,
          ceiling,
          ceiling_days: ceilingDays,
        });
        return { outcome: "suspended", countToday, ceiling };
      }
    }
    return { outcome: "locked_out", countToday, ceiling, retryAfterSeconds: secondsToUtcMidnight(now) };
  } catch (err) {
    console.error("unmetered ceiling check failed; request admitted", {
      event: "unmetered.check_failed",
      error: err instanceof Error ? err.message : String(err),
    });
    return { outcome: "ok" };
  }
}

/**
 * The deployment alert: counts only, never a request body, an account id or a reason string. Never
 * throws, and a failure here never fails a request. Called from the scheduled tick ONLY: never from a
 * public route, which must neither return these counts nor write the alert line (ernst R3).
 *
 * `above_line` is what suspension pauses on and what an operator alert rule can watch for.
 */
export async function reportDeploymentUnmetered(args: {
  store: ControlPlaneStore;
  env: Pick<Env, "UNMETERED_ALERT_PER_HOUR">;
  now: Date;
}): Promise<{ last_hour: number; counted_last_hour: number; previous_hour: number; above_line: boolean } | null> {
  try {
    const line = unmeteredAlertPerHour(args.env);
    const hourAgo = new Date(args.now.getTime() - 60 * 60 * 1000).toISOString();
    const twoHoursAgo = new Date(args.now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const last = await args.store.countUnmeteredDeployment({ sinceIso: hourAgo });
    const both = await args.store.countUnmeteredDeployment({ sinceIso: twoHoursAgo });
    const report = {
      last_hour: last.total,
      counted_last_hour: last.counted,
      previous_hour: Math.max(0, both.total - last.total),
      above_line: last.total >= line,
    };
    if (report.above_line) {
      console.error("deployment unmetered count above the alert line", {
        event: "unmetered.alert",
        ...report,
        alert_per_hour: line,
      });
    } else {
      console.info("deployment unmetered count", { event: "unmetered.count", ...report, alert_per_hour: line });
    }
    return report;
  } catch (err) {
    console.error("unmetered count failed", {
      event: "unmetered.count_failed",
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
