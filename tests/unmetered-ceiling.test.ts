// The unmetered ceiling, the suspension path, the operator unsuspend, the alert, and launch gate 2
// (prism-control-plane#148: S1-14, S1-15, S1-16). Each test fails on the code before this change, where
// nothing counted unmetered rows, nothing set or cleared `suspended_at`, and the gate read only a flag.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleRequest } from "../src/index";
import { mintClientKey, resolveClient } from "../src/auth";
import type { Env } from "../src/env";
import type { NonChatRunner, NonChatRunRequest, NonChatRunResult } from "../src/nonchat-upstream";
import { evaluateReconcileGate, RECONCILE_MAX_RUN_AGE_MS, RECONCILE_MAX_WATERMARK_LAG_MS } from "../src/reconcile-gate";
import type { Ctx } from "../src/routes/shared";
import { runScheduledTick } from "../src/scheduled";
import type { CredentialOutcome, UpstreamCredentialSource } from "../src/token-minter";
import {
  checkUnmeteredCeiling,
  classifyUnmetered,
  reportDeploymentUnmetered,
  secondsToUtcMidnight,
} from "../src/unmetered";
import { FakeLogSource } from "./fake-gateway-logs";
import { FakeStore, testPlan } from "./fake-store";

const NOW = new Date("2026-08-05T12:00:00.000Z");
const YESTERDAY = "2026-08-04T12:00:00.000Z";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";

class FakeRunner implements NonChatRunner {
  calls: NonChatRunRequest[] = [];
  async run(request: NonChatRunRequest): Promise<NonChatRunResult> {
    this.calls.push(request);
    return { outcome: "ok", body: { image: "b64" }, gatewayLogId: "log_1", contentType: null };
  }
}
class FakeCredentials implements UpstreamCredentialSource {
  readonly mode = "shared" as const;
  async forAccount(): Promise<CredentialOutcome> {
    return { outcome: "ok", credential: { tokenId: "cftok_1", value: "cf-secret-value" }, minted: false };
  }
  async revokeForAccount(): Promise<boolean> {
    return true;
  }
}

let seq = 0;
async function addAccount(store: FakeStore, id: string, planId: string): Promise<string> {
  await store.createAccount({
    id,
    plan_id: planId,
    label: null,
    credit_micro_usd: 50_000_000,
    grant_id: `grant_${id}`,
    grant_idempotency_key: `signup:${id}`,
  });
  const minted = await mintClientKey();
  await store.createClient({
    id: minted.clientId,
    account_id: id,
    key_id: minted.keyId,
    secret_hash: minted.secretHash,
    label: "device",
    platform: "ios",
  });
  return minted.key;
}

async function unmetered(
  store: FakeStore,
  accountId: string,
  reason: string,
  opts: { at?: string; count?: number } = {},
): Promise<void> {
  for (let i = 0; i < (opts.count ?? 1); i += 1) {
    seq += 1;
    const id = `ue_${seq}`;
    await store.recordUsage({
      id,
      request_id: `req_${seq}`,
      account_id: accountId,
      client_id: "cli_x",
      model_id: IMAGE_MODEL,
      period_key: "2026-08",
      input_tokens: null,
      output_tokens: null,
      micro_usd: 0,
      from_allowance_micro_usd: 0,
      from_credit_micro_usd: 0,
      metered: false,
      price_basis: "unpriced",
      unmetered_reason: reason,
      upstream_status: 200,
      gateway_log_id: null,
    });
    if (opts.at) store.eventCreatedAt.set(id, opts.at);
  }
}

async function harness(env: Record<string, string> = {}) {
  const store = new FakeStore({ nowSeconds: Math.floor(NOW.getTime() / 1000) });
  store.plans.set("trial", testPlan({ id: "trial", allowed_tiers: "standard,premium" }));
  store.plans.set("paid", testPlan({ id: "paid", allowed_tiers: "standard,premium" }));
  const trialKey = await addAccount(store, "acct_trial", "trial");
  const runner = new FakeRunner();
  const ctx = {
    env: {
      CF_ACCOUNT_ID: "fabcb25d9c7eb087110ec474a03e50d2",
      AI_GATEWAY_ID: "prism-proxy",
      CF_AIG_TOKEN: "x".repeat(32),
      ADMIN_TOKEN: "operator-secret",
      ...env,
    } as unknown as Env,
    store,
    runner: null,
    nonChatRunner: runner,
    credentials: new FakeCredentials(),
    logs: null,
    requestId: "req_test0000000000000000",
    now: NOW,
    waitUntil: () => undefined,
  } as unknown as Ctx;
  const image = (key: string) =>
    handleRequest(
      ctx,
      new Request("https://example.invalid/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: IMAGE_MODEL, prompt: "a cat" }),
      }),
    );
  const admin = (path: string, token = "operator-secret") =>
    handleRequest(
      ctx,
      new Request(`https://example.invalid${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      }),
    );
  return { store, ctx, runner, trialKey, image, admin };
}

let errorLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("which unmetered reasons count (S1-14)", () => {
  it("provider-side reasons do not count; everything else does", () => {
    for (const r of ["upstream_error", "timeout", "provider_failed"]) expect(classifyUnmetered(r)).toBe("provider");
    expect(classifyUnmetered("upstream did not answer within 120000ms; tokens may have been generated")).toBe("provider");
    expect(classifyUnmetered("the stream failed (upstream or transport error) before a usage frame arrived")).toBe(
      "provider",
    );
    for (const r of ["no_image_payload", "no_video_payload", "no_transcript", "something we never listed"]) {
      expect(classifyUnmetered(r)).toBe("counted");
    }
    expect(classifyUnmetered(null)).toBeNull();
  });

  it("the prose prefixes still match the strings the chat door writes", () => {
    const chat = readFileSync(join(import.meta.dirname, "..", "src", "routes", "chat.ts"), "utf8");
    expect(chat).toContain("upstream did not answer within");
    expect(chat).toContain("the stream failed (upstream or transport error)");
    const nonchat = readFileSync(join(import.meta.dirname, "..", "src", "routes", "nonchat.ts"), "utf8");
    for (const r of ["timeout", "upstream_error", "provider_failed"]) expect(nonchat).toContain(`"${r}"`);
  });

  it("migration 0013 backfills with the same rule", () => {
    const sql = readFileSync(join(import.meta.dirname, "..", "migrations", "0013_unmetered_ceiling.sql"), "utf8");
    for (const piece of ["'upstream_error'", "'timeout'", "'provider_failed'", "'upstream did not %'", "'the stream failed (upstream or transport error)%'"]) {
      expect(sql).toContain(piece);
    }
  });
});

describe("the ceiling and the lockout", () => {
  it("below the ceiling the request runs", async () => {
    const h = await harness();
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 4 });
    const r = await h.image(h.trialKey);
    expect(r.status).toBe(200);
    expect(h.runner.calls).toHaveLength(1);
  });

  it("at the ceiling: 429 unmetered_limit until the next UTC midnight, and the model is not called", async () => {
    const h = await harness();
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5 });
    const r = await h.image(h.trialKey);
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: { code: "unmetered_limit" } });
    expect(r.headers.get("retry-after")).toBe(String(secondsToUtcMidnight(NOW)));
    expect(secondsToUtcMidnight(NOW)).toBe(12 * 3600);
    expect(h.runner.calls).toHaveLength(0);
    // A lockout is not a suspension.
    expect(h.store.accounts.get("acct_trial")?.suspended_at).toBeNull();
  });

  it("provider-side failures never reach the ceiling, however many (an outage)", async () => {
    const h = await harness();
    await unmetered(h.store, "acct_trial", "upstream_error", { count: 30 });
    await unmetered(h.store, "acct_trial", "timeout", { count: 30 });
    await unmetered(h.store, "acct_trial", "provider_failed", { count: 30 });
    const r = await h.image(h.trialKey);
    expect(r.status).toBe(200);
    expect(h.store.accounts.get("acct_trial")?.suspended_at).toBeNull();
  });

  it("yesterday's rows do not lock out today", async () => {
    const h = await harness();
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 9, at: YESTERDAY });
    expect((await h.image(h.trialKey)).status).toBe(200);
  });

  it("only the trial plan is counted", async () => {
    const h = await harness();
    const paidKey = await addAccount(h.store, "acct_paid", "paid");
    await unmetered(h.store, "acct_paid", "no_image_payload", { count: 20 });
    expect((await h.image(paidKey)).status).toBe(200);
  });

  it("an account holding purchased credit is exempt from the lockout", async () => {
    const h = await harness();
    await h.store.grantCredit({
      id: "g1",
      account_id: "acct_trial",
      micro_usd: 1_000_000,
      idempotency_key: "invoice-0001",
      note: null,
    });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 9 });
    expect((await h.image(h.trialKey)).status).toBe(200);
  });

  it("a reconcile true-up grant is not purchased credit", async () => {
    const h = await harness();
    await h.store.grantCredit({ id: "g2", account_id: "acct_trial", micro_usd: 5, idempotency_key: "aig:req:r1", note: null });
    expect(await h.store.hasPurchasedCredit("acct_trial")).toBe(false);
  });

  it("the ceiling comes from the environment, and a bad value is the default", async () => {
    const h = await harness({ UNMETERED_DAILY_CEILING: "2" });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 2 });
    expect((await h.image(h.trialKey)).status).toBe(429);
    const bad = await harness({ UNMETERED_DAILY_CEILING: "0" });
    await unmetered(bad.store, "acct_trial", "no_image_payload", { count: 4 });
    expect((await bad.image(bad.trialKey)).status).toBe(200);
  });

  it("fails open and loud when the ledger cannot be read", async () => {
    const h = await harness();
    h.store.countUnmeteredForAccount = async () => {
      throw new Error("d1 down");
    };
    const decision = await checkUnmeteredCeiling({
      store: h.store,
      env: h.ctx.env,
      account: { id: "acct_trial", plan_id: "trial" },
      now: NOW,
    });
    expect(decision.outcome).toBe("ok");
    expect(JSON.stringify(errorLog.mock.calls)).toContain("unmetered.check_failed");
  });
});

describe("suspension on repeat", () => {
  it("a second ceiling day inside 7 days suspends, with a reason and a time", async () => {
    const h = await harness();
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5, at: YESTERDAY });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5 });
    const r = await h.image(h.trialKey);
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: { code: "forbidden" } });
    const account = h.store.accounts.get("acct_trial");
    expect(account?.suspended_at).toBe(NOW.toISOString());
    expect(account?.suspended_reason).toBe("unmetered_ceiling_repeat");
    expect(h.runner.calls).toHaveLength(0);
    // And auth now refuses every route.
    const minted = await resolveClient(
      h.store,
      new Request("https://example.invalid/v1/me", { headers: { authorization: `Bearer ${h.trialKey}` } }),
    );
    expect(minted).toMatchObject({ ok: false, failure: "suspended" });
  });

  it("one ceiling day alone never suspends", async () => {
    const h = await harness();
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 50 });
    await h.image(h.trialKey);
    expect(h.store.accounts.get("acct_trial")?.suspended_at).toBeNull();
  });

  it("does not suspend an account that holds purchased credit", async () => {
    const h = await harness();
    await h.store.grantCredit({ id: "g1", account_id: "acct_trial", micro_usd: 1, idempotency_key: "invoice-1", note: null });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5, at: YESTERDAY });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5 });
    await h.image(h.trialKey);
    expect(h.store.accounts.get("acct_trial")?.suspended_at).toBeNull();
  });

  it("PAUSES while the deployment-wide count is above the alert line (an incident)", async () => {
    const h = await harness({ UNMETERED_ALERT_PER_HOUR: "10" });
    await addAccount(h.store, "acct_other", "trial");
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5, at: YESTERDAY });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5 });
    await unmetered(h.store, "acct_other", "no_image_payload", { count: 12 });
    const r = await h.image(h.trialKey);
    // Locked out for the day, NOT suspended.
    expect(r.status).toBe(429);
    expect(h.store.accounts.get("acct_trial")?.suspended_at).toBeNull();
    expect(JSON.stringify(errorLog.mock.calls)).toContain("unmetered.suspension_paused");
  });
});

describe("what the suspension pause reads (ernst R2)", () => {
  it("provider-class rows from another account do NOT hold suspension off", async () => {
    const h = await harness({ UNMETERED_ALERT_PER_HOUR: "10" });
    await addAccount(h.store, "acct_other", "trial");
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5, at: YESTERDAY });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5 });
    await unmetered(h.store, "acct_other", "upstream_error", { count: 50 });
    const r = await h.image(h.trialKey);
    expect(r.status).toBe(403);
    expect(h.store.accounts.get("acct_trial")?.suspended_reason).toBe("unmetered_ceiling_repeat");
  });

  it("the account being judged does not hold its own suspension off", async () => {
    const h = await harness({ UNMETERED_ALERT_PER_HOUR: "5" });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5, at: YESTERDAY });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5 });
    const r = await h.image(h.trialKey);
    expect(r.status).toBe(403);
    expect(h.store.accounts.get("acct_trial")?.suspended_at).toBe(NOW.toISOString());
  });
});

describe("operator unsuspend", () => {
  it("lifts the suspension, clears the reason, and the account is not suspended again at once", async () => {
    const h = await harness();
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5, at: YESTERDAY });
    // Earlier today, before the operator acts at NOW.
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5, at: "2026-08-05T09:00:00.000Z" });
    expect((await h.image(h.trialKey)).status).toBe(403);

    const lifted = await h.admin("/admin/accounts/acct_trial/unsuspend");
    expect(lifted.status).toBe(200);
    expect(await lifted.json()).toMatchObject({
      account_id: "acct_trial",
      was_suspended: true,
      previous_reason: "unmetered_ceiling_repeat",
    });
    const account = h.store.accounts.get("acct_trial");
    expect(account?.suspended_at).toBeNull();
    expect(account?.suspended_reason).toBeNull();
    // The reset floors the count: the old ceiling days no longer re-suspend on the next request.
    const again = await h.image(h.trialKey);
    expect(again.status).toBe(200);
    expect(h.store.accounts.get("acct_trial")?.suspended_at).toBeNull();
  });

  it("is idempotent", async () => {
    const h = await harness();
    const r = await h.admin("/admin/accounts/acct_trial/unsuspend");
    expect(await r.json()).toMatchObject({ was_suspended: false });
  });

  it("is operator-only and 404s an unknown account", async () => {
    const h = await harness();
    expect((await h.admin("/admin/accounts/acct_trial/unsuspend", "wrong-token")).status).toBe(401);
    expect((await h.admin("/admin/accounts/acct_nope/unsuspend")).status).toBe(404);
    const noOperator = await harness({ ADMIN_TOKEN: "" });
    expect((await noOperator.admin("/admin/accounts/acct_trial/unsuspend")).status).toBe(503);
  });
});

describe("the deployment alert (S1-16)", () => {
  it("fires at error level above the line, with counts only", async () => {
    const h = await harness({ UNMETERED_ALERT_PER_HOUR: "5" });
    await unmetered(h.store, "acct_trial", "upstream_error", { count: 6 });
    const report = await reportDeploymentUnmetered({ store: h.store, env: h.ctx.env, now: NOW });
    expect(report).toMatchObject({ last_hour: 6, above_line: true });
    const alert = errorLog.mock.calls.find((call: unknown[]) => String(call[0]).includes("above the alert line"));
    expect(alert).toBeDefined();
    const fields = Object.keys(alert![1] as Record<string, unknown>);
    expect(fields).not.toContain("account_id");
    expect(fields).not.toContain("reason");
  });

  it("stays at info level below the line", async () => {
    const h = await harness({ UNMETERED_ALERT_PER_HOUR: "50" });
    await unmetered(h.store, "acct_trial", "upstream_error", { count: 2 });
    const report = await reportDeploymentUnmetered({ store: h.store, env: h.ctx.env, now: NOW });
    expect(report?.above_line).toBe(false);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it("a failing alert returns null and never throws", async () => {
    const h = await harness();
    h.store.countUnmeteredDeployment = async () => {
      throw new Error("d1 down");
    };
    expect(await reportDeploymentUnmetered({ store: h.store, env: h.ctx.env, now: NOW })).toBeNull();
  });

  it("the cron tick emits it, and a skipped tick logs at ERROR level", async () => {
    const h = await harness({ UNMETERED_ALERT_PER_HOUR: "1" });
    await unmetered(h.store, "acct_trial", "upstream_error", { count: 3 });
    const out = await runScheduledTick({
      store: h.store,
      logs: null,
      now: NOW,
      dryRun: true,
      lookbackMs: 1000,
      env: h.ctx.env,
    });
    expect(out).toEqual({ outcome: "skipped", reason: "no_logs" });
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).toContain("scheduled.skip");
    expect(logged).toContain("above the alert line");
  });
});

describe("launch gate 2: reconcile is working, not just switched on (S1-15)", () => {
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
  const state = (runH: number | null, wmMin: number | null) => ({
    gateway_id: "prism-proxy",
    watermark: wmMin === null ? null : new Date(NOW.getTime() - wmMin * 60_000).toISOString(),
    last_log_id: null,
    last_run_at: runH === null ? null : hoursAgo(runH),
    runs: 1,
    rows_seen: 0,
    rows_adjusted: 0,
  });

  it("passes with the flag, a recent live run and a close watermark", () => {
    const v = evaluateReconcileGate({ liveFlag: true, feedConfigured: true, state: state(0.5, 30), now: NOW });
    expect(v.ok).toBe(true);
    expect(v.reasons).toEqual([]);
  });

  it("FAILS with the flag true and no live run recorded (the flag alone is not the gate)", () => {
    const v = evaluateReconcileGate({ liveFlag: true, feedConfigured: true, state: null, now: NOW });
    expect(v.ok).toBe(false);
    expect(v.reasons.join(" ")).toContain("no live reconcile run");
  });

  it("FAILS when the last live run is older than the bound", () => {
    const v = evaluateReconcileGate({
      liveFlag: true,
      feedConfigured: true,
      state: state(RECONCILE_MAX_RUN_AGE_MS / 3_600_000 + 1, 30),
      now: NOW,
    });
    expect(v.ok).toBe(false);
    expect(v.reasons.join(" ")).toContain("last live run");
  });

  it("FAILS when the watermark lags past the bound (runs not keeping up)", () => {
    const v = evaluateReconcileGate({
      liveFlag: true,
      feedConfigured: true,
      state: state(0.5, RECONCILE_MAX_WATERMARK_LAG_MS / 60_000 + 5),
      now: NOW,
    });
    expect(v.ok).toBe(false);
    expect(v.reasons.join(" ")).toContain("watermark");
  });

  it("FAILS with a good state but the flag off, and with the feed unconfigured", () => {
    expect(evaluateReconcileGate({ liveFlag: false, feedConfigured: true, state: state(0.5, 30), now: NOW }).ok).toBe(false);
    expect(evaluateReconcileGate({ liveFlag: true, feedConfigured: false, state: state(0.5, 30), now: NOW }).ok).toBe(false);
  });

  it("GET /health/deep reports the verdict and does NOT turn readiness red for it", async () => {
    const h = await harness({ RECONCILE_CRON_LIVE: "true" });
    (h.ctx as unknown as { logs: unknown }).logs = new FakeLogSource();
    const r = await handleRequest(h.ctx, new Request("https://example.invalid/health/deep"));
    const body = (await r.json()) as { checks: unknown[]; launch_gates: { reconcile: { ok: boolean; reasons: string[] } } };
    expect(body.launch_gates.reconcile.ok).toBe(false);
    expect(body.launch_gates.reconcile.reasons.join(" ")).toContain("no live reconcile run");
    // Readiness is about serving. The deep probe's own checks decide the status, not this verdict.
    const gatewayOk = body.checks.every((check) => (check as { ok: boolean }).ok);
    expect(r.status).toBe(gatewayOk ? 200 : 503);
  });
});

describe("/health/deep is public (ernst R3)", () => {
  it("returns no unmetered counts and never writes the alert line, even above the line", async () => {
    const h = await harness({ UNMETERED_ALERT_PER_HOUR: "1" });
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5 });
    const r = await handleRequest(h.ctx, new Request("https://example.invalid/health/deep"));
    const body = (await r.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("unmetered");
    expect(JSON.stringify(body)).not.toContain("above_line");
    expect(body).toHaveProperty("launch_gates");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("unmetered.alert");
  });
});

describe("every door runs the ceiling (ernst R4)", () => {
  it("the chat door refuses a locked-out account", async () => {
    const h = await harness();
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5 });
    const r = await handleRequest(
      h.ctx,
      new Request("https://example.invalid/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${h.trialKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "@cf/meta/llama-3.1-8b-instruct", messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: { code: "unmetered_limit" } });
  });

  it("the live voice door (STT upgrade) refuses a locked-out account before the Durable Object", async () => {
    const h = await harness();
    await unmetered(h.store, "acct_trial", "no_image_payload", { count: 5 });
    let reached = 0;
    const env = {
      ...(h.ctx.env as unknown as Record<string, unknown>),
      AI: {},
      STT_SESSION: {
        newUniqueId: () => "do_1",
        get: () => ({
          async fetch(): Promise<Response> {
            reached += 1;
            return { status: 101 } as unknown as Response;
          },
        }),
      },
    } as unknown as Env;
    const r = await handleRequest(
      { ...h.ctx, env },
      new Request("https://example.invalid/v1/stt/stream", {
        method: "GET",
        headers: { upgrade: "websocket", authorization: `Bearer ${h.trialKey}` },
      }),
    );
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: { code: "unmetered_limit" } });
    expect(reached).toBe(0);
  });
});
