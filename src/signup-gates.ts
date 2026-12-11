// Launch gates and the trial grant gate for the signup doors (docs/CONTRACT.md, "Launch gates").
//
// ONE evaluator, read by BOTH the route (to answer 503 signup_closed) and GET /health/deep (to say which
// gate is unmet). Two copies would drift, and a health report that disagrees with the door is worse than
// none. Every setting is CLOSED when unset or invalid: a typo can shut the door, never open it.

import { evaluateReconcileGate } from "./reconcile-gate";
import { reconcileCronLive } from "./scheduled";
import { parseHmacKeys } from "./signup-subject";
import type { PlanRow } from "./store";
import type { Ctx } from "./routes/shared";
import type { Env } from "./env";

/** A non-negative integer setting. Unset, blank, negative, fractional or junk is `fallback`. */
export function intSetting(raw: string | undefined, fallback = 0): number {
  const text = (raw ?? "").trim();
  if (!/^\d{1,15}$/.test(text)) return fallback;
  return Number(text);
}

/** The default plan id for signup accounts. Same setting the unmetered ceiling reads. */
export function signupPlanId(env: Env): string {
  return (env.TRIAL_PLAN_ID ?? "").trim() || "trial";
}

/** Closes per hour per credential when the setting is unset. Deletion must work, so this is not 0. */
export const DEFAULT_CLOSE_PER_HOUR = 30;

/**
 * What the build can do about a trial, as facts about THIS tree.
 *
 * The three conditions of the trial grant gate (finding D1) need controls that do not exist yet:
 * `plans.max_in_flight` and the admission hold (prism-control-plane#144), and expiring grants
 * (prism-control-plane#147). Both issues are out of this PR's scope, so all three are FALSE, and the gate
 * can not pass in a real deploy whatever the settings say. The PRs that build those controls flip the
 * matching field here and change the grant write to match; until then the web door creates accounts and
 * grants no trial. `Ctx.trialCapabilities` lets a test inject a tree where they exist, which is the only
 * way to watch the gate go green.
 */
export interface TrialCapabilities {
  /** `plans.max_in_flight` exists and is read (cp#144). */
  planInflightCap: boolean;
  /** Admission holds the worst-case cost for trial accounts (cp#144). */
  holds: boolean;
  /** `credit_grants.kind` and `expires_at` exist and the grant write sets them (cp#147). */
  grantExpiry: boolean;
}

export const TRIAL_CAPABILITIES: TrialCapabilities = {
  planInflightCap: false,
  holds: false,
  grantExpiry: false,
};

export type PlanWithInflight = PlanRow & { max_in_flight?: number | null };

export interface TrialGateVerdict {
  ok: boolean;
  /** One short sentence per unmet condition. */
  reasons: string[];
}

/** The gate on the GRANT: plan `trial` with max_in_flight 1, holds on, grants expire. */
export function evaluateTrialGrantGate(args: {
  planId: string;
  plan: PlanWithInflight | null;
  caps: TrialCapabilities;
}): TrialGateVerdict {
  const reasons: string[] = [];
  if (!args.plan) {
    reasons.push(`plan "${args.planId}" does not exist`);
  } else if (!args.caps.planInflightCap) {
    reasons.push("plans.max_in_flight is not built (prism-control-plane#144), so plan max_in_flight = 1 can not be checked");
  } else if (args.plan.max_in_flight !== 1) {
    reasons.push(`plan "${args.planId}" has max_in_flight ${String(args.plan.max_in_flight ?? null)}, not 1`);
  }
  if (!args.caps.holds) reasons.push("admission holds are not built (prism-control-plane#144)");
  if (!args.caps.grantExpiry) reasons.push("trial grants do not expire yet (prism-control-plane#147)");
  return { ok: reasons.length === 0, reasons };
}

export interface WebSignupVerdict {
  /** True only when every gate holds. A closed door answers 503 signup_closed. */
  open: boolean;
  /** One short sentence per unmet gate. No setting values and no secrets. */
  reasons: string[];
  /** The signup plan row, when it was read. */
  plan: PlanWithInflight | null;
  trial: {
    amount_micro_usd: number;
    /** True when a trial could be granted now: amount above 0, the gate passes, the budgets are set. */
    grantable: boolean;
    /** Why trials are paused: the amount is 0, or the trial grant gate is unmet. */
    paused_reasons: string[];
    /** Why the budget can not cover a grant: a budget or cap setting is 0. */
    budget_reasons: string[];
  };
}

/**
 * Evaluate the `web` door's gates.
 *
 * `full: false` is the request path and stops reading as soon as an env-only gate fails, so a flood at a
 * closed door costs no D1 reads. `full: true` is /health/deep and reports every unmet gate.
 */
export async function evaluateWebSignupGates(ctx: Ctx, opts: { full: boolean }): Promise<WebSignupVerdict> {
  const env = ctx.env;
  const caps = ctx.trialCapabilities ?? TRIAL_CAPABILITIES;
  const reasons: string[] = [];

  // Gate 1.
  if ((env.SIGNUP_ENABLED ?? "").trim() !== "true") reasons.push("SIGNUP_ENABLED is not true");
  // Gate 3, web: the HMAC secret, and the two limits that are above 0.
  if (parseHmacKeys(env.SIGNUP_HMAC_SECRETS) === null) reasons.push("SIGNUP_HMAC_SECRETS is missing or malformed");
  if (intSetting(env.SIGNUP_GLOBAL_PER_MINUTE) <= 0) reasons.push("SIGNUP_GLOBAL_PER_MINUTE is 0 or unset");
  if (intSetting(env.SIGNUP_WEB_CREDENTIAL_PER_HOUR) <= 0) reasons.push("SIGNUP_WEB_CREDENTIAL_PER_HOUR is 0 or unset");
  // Gate 4. No ENVIRONMENT variable is wired on the plane yet (prism-control-plane#159); until it is, an
  // unset one counts as production, which is the closed direction.
  if ((env.SIGNUP_ATTEST_MODE ?? "").trim() !== "" && (env.ENVIRONMENT ?? "").trim() !== "lab") {
    reasons.push("SIGNUP_ATTEST_MODE is set on a deployment that is not ENVIRONMENT=lab");
  }

  const amount = intSetting(env.TRIAL_CREDIT_MICRO_USD_WEB);
  const empty = (plan: PlanWithInflight | null): WebSignupVerdict => ({
    open: false,
    reasons,
    plan,
    trial: { amount_micro_usd: amount, grantable: false, paused_reasons: [], budget_reasons: [] },
  });
  if (reasons.length > 0 && !opts.full) return empty(null);

  // The store reads. Each can fail, and a failure CLOSES the door rather than guessing.
  const planId = signupPlanId(env);
  let plan: PlanWithInflight | null = null;
  try {
    plan = await ctx.store.getPlan(planId);
  } catch {
    reasons.push("the signup plan could not be read");
  }
  if (plan === null && !reasons.includes("the signup plan could not be read")) {
    reasons.push(`signup plan "${planId}" does not exist`);
  } else if (plan !== null && plan.signup_credit_micro_usd !== 0) {
    // The web door writes a 0 credit account whatever the plan says, but an operator who gave the plan a
    // signup credit meant it to be granted, and silently ignoring that hides a misconfiguration.
    reasons.push(`signup plan "${planId}" has signup_credit_micro_usd above 0`);
  }

  // Gate 2: scheduled reconcile is live AND working.
  try {
    const state = ctx.logs ? await ctx.store.getReconcileState(ctx.logs.gatewayId) : null;
    const verdict = evaluateReconcileGate({
      liveFlag: reconcileCronLive(env),
      feedConfigured: ctx.logs !== null,
      state,
      now: ctx.now,
    });
    if (!verdict.ok) for (const r of verdict.reasons) reasons.push(`reconcile: ${r}`);
  } catch {
    reasons.push("the reconcile state could not be read");
  }

  // The trial side. It never closes the door; it decides whether a trial can be granted.
  const paused: string[] = [];
  if (amount <= 0) paused.push("TRIAL_CREDIT_MICRO_USD_WEB is 0 or unset, so no trial is offered");
  const gate = evaluateTrialGrantGate({ planId, plan, caps });
  if (!gate.ok) paused.push(...gate.reasons);
  const budget: string[] = [];
  if (intSetting(env.TRIAL_BUDGET_MICRO_USD_WEB) <= 0) budget.push("TRIAL_BUDGET_MICRO_USD_WEB is 0 or unset");
  if (intSetting(env.TRIAL_BUDGET_MICRO_USD_TOTAL) <= 0) budget.push("TRIAL_BUDGET_MICRO_USD_TOTAL is 0 or unset");
  if (intSetting(env.SIGNUP_WEB_CREDENTIAL_DAILY_GRANTS) <= 0) budget.push("SIGNUP_WEB_CREDENTIAL_DAILY_GRANTS is 0 or unset");

  return {
    open: reasons.length === 0,
    reasons,
    plan,
    trial: {
      amount_micro_usd: amount,
      grantable: paused.length === 0 && budget.length === 0,
      paused_reasons: paused,
      budget_reasons: budget,
    },
  };
}
