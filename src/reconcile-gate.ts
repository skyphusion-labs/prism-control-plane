// Launch gate 2: is scheduled reconcile actually WORKING, not merely switched on (prism-control-plane#148,
// S1-15).
//
// `RECONCILE_CRON_LIVE=true` is a flag. The flag can be true while reconcile does nothing:
//   - the token cannot read gateway logs, so every run fails and writes nothing;
//   - a half-set deploy (no gateway id or token) skips every tick;
//   - the cron stops running;
//   - a run stops at MAX_ROWS_PER_RUN (2000) rows. At more than 2000 gateway rows per hour on an hourly
//     cron the watermark never catches up and the lag grows without bound.
// Each of those leaves unmetered requests as free service while the flag reads green.
//
// So the gate needs EVIDENCE: a live run recorded within a stated time, and a watermark close behind
// "now". Both come from the `reconcile_state` row, which only a LIVE run writes (a dry run writes nothing,
// by design), so a dry-run deployment can never satisfy this gate by accident.
//
// PURE. It takes the state and the clock and returns a verdict plus the figures it judged on, so the same
// object is what /health/deep reports and what the signup gate will read.

import type { ReconcileStateRow } from "./store";
import { SETTLE_MS } from "./reconcile";

/** A live run must have completed within this long. 3 hours: an hourly cron may miss two ticks. */
export const RECONCILE_MAX_RUN_AGE_MS = 3 * 60 * 60 * 1000;
/**
 * The watermark may sit this far behind now. The settling window (15 minutes) is always behind by design,
 * so the bound is that plus 2 hours of backlog. A watermark further back means runs are not keeping up.
 */
export const RECONCILE_MAX_WATERMARK_LAG_MS = SETTLE_MS + 2 * 60 * 60 * 1000;

export interface ReconcileGateVerdict {
  ok: boolean;
  /** One short sentence per unmet condition. Empty when ok. */
  reasons: string[];
  live_flag: boolean;
  last_live_run_at: string | null;
  last_live_run_age_seconds: number | null;
  watermark: string | null;
  watermark_lag_seconds: number | null;
  max_run_age_seconds: number;
  max_watermark_lag_seconds: number;
}

export function evaluateReconcileGate(args: {
  liveFlag: boolean;
  feedConfigured: boolean;
  state: ReconcileStateRow | null;
  now: Date;
}): ReconcileGateVerdict {
  const nowMs = args.now.getTime();
  const reasons: string[] = [];
  const lastRunMs = args.state?.last_run_at ? Date.parse(args.state.last_run_at) : NaN;
  const watermarkMs = args.state?.watermark ? Date.parse(args.state.watermark) : NaN;
  const runAgeMs = Number.isFinite(lastRunMs) ? nowMs - lastRunMs : null;
  const lagMs = Number.isFinite(watermarkMs) ? nowMs - watermarkMs : null;

  if (!args.liveFlag) reasons.push("RECONCILE_CRON_LIVE is not true");
  if (!args.feedConfigured) reasons.push("the gateway log feed is not configured, so no run can read it");
  if (runAgeMs === null) {
    reasons.push("no live reconcile run is recorded");
  } else if (runAgeMs > RECONCILE_MAX_RUN_AGE_MS) {
    reasons.push(`the last live run was ${Math.round(runAgeMs / 3_600_000)} h ago; the bound is ${RECONCILE_MAX_RUN_AGE_MS / 3_600_000} h`);
  }
  if (lagMs === null) {
    reasons.push("no reconcile watermark is recorded");
  } else if (lagMs > RECONCILE_MAX_WATERMARK_LAG_MS) {
    reasons.push(
      `the watermark is ${Math.round(lagMs / 60_000)} min behind; the bound is ${RECONCILE_MAX_WATERMARK_LAG_MS / 60_000} min ` +
        "(runs are not keeping up: a run stops at 2000 gateway rows)",
    );
  }

  return {
    ok: reasons.length === 0,
    reasons,
    live_flag: args.liveFlag,
    last_live_run_at: Number.isFinite(lastRunMs) ? (args.state?.last_run_at ?? null) : null,
    last_live_run_age_seconds: runAgeMs === null ? null : Math.round(runAgeMs / 1000),
    watermark: Number.isFinite(watermarkMs) ? (args.state?.watermark ?? null) : null,
    watermark_lag_seconds: lagMs === null ? null : Math.round(lagMs / 1000),
    max_run_age_seconds: RECONCILE_MAX_RUN_AGE_MS / 1000,
    max_watermark_lag_seconds: RECONCILE_MAX_WATERMARK_LAG_MS / 1000,
  };
}
