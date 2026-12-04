// The unmetered-ceiling and reconcile SQL (prism-control-plane#148, #150) against real D1 in workerd, with
// the real migrations applied. The node suite drives the same logic against FakeStore, and a fake encodes
// my reading of the SQL; this file runs the statements store-d1.ts actually sends.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { d1Store } from "../src/store-d1";
import type { UsageEvent } from "../src/store";

let n = 0;
async function account(id: string, plan = "dev"): Promise<void> {
  await env.DB.prepare(`INSERT INTO accounts (id, plan_id, label, credit_micro_usd) VALUES (?, ?, NULL, 0)`)
    .bind(id, plan)
    .run();
  // The ledger rows below name a client; the schema has the foreign key.
  await env.DB.prepare(
    `INSERT OR IGNORE INTO clients (id, account_id, key_id, secret_hash, label, platform)
     VALUES ('cli_x', ?, 'key_x', 'h', 'device', 'ios')`,
  )
    .bind(id)
    .run();
}

async function row(accountId: string, reason: string | null, createdAt: string): Promise<void> {
  n += 1;
  const store = d1Store(env.DB);
  const event: UsageEvent = {
    id: `ue_${n}`,
    request_id: `req_${n}`,
    account_id: accountId,
    client_id: "cli_x",
    model_id: "m",
    period_key: "2026-08",
    input_tokens: null,
    output_tokens: null,
    micro_usd: reason === null ? 5 : 0,
    from_allowance_micro_usd: 0,
    from_credit_micro_usd: reason === null ? 5 : 0,
    metered: reason === null,
    price_basis: reason === null ? "measured" : "unpriced",
    unmetered_reason: reason,
    upstream_status: 200,
    gateway_log_id: null,
  };
  await store.recordUsage(event);
  await env.DB.prepare(`UPDATE usage_events SET created_at = ? WHERE id = ?`).bind(createdAt, event.id).run();
}

describe("unmetered counts on D1", () => {
  it("writes the class at insert and counts only `counted` rows for the account", async () => {
    await account("a1");
    await account("a2");
    await row("a1", "no_image_payload", "2026-08-05 09:00:00");
    await row("a1", "no_video_payload", "2026-08-05 10:00:00");
    await row("a1", "upstream_error", "2026-08-05 10:30:00");
    await row("a1", "timeout", "2026-08-05 10:31:00");
    await row("a1", "upstream did not answer within 120000ms; tokens may have been generated", "2026-08-05 10:32:00");
    await row("a1", null, "2026-08-05 11:00:00");
    await row("a2", "no_image_payload", "2026-08-05 09:30:00");
    const classes = await env.DB.prepare(
      `SELECT unmetered_class AS c, COUNT(*) AS k FROM usage_events GROUP BY unmetered_class ORDER BY c`,
    ).all<{ c: string | null; k: number }>();
    expect(classes.results).toEqual([
      { c: null, k: 1 },
      { c: "counted", k: 3 },
      { c: "provider", k: 3 },
    ]);

    const store = d1Store(env.DB);
    expect(await store.countUnmeteredForAccount({ accountId: "a1", sinceIso: "2026-08-05T00:00:00.000Z" })).toBe(2);
    // The ISO instant and D1's `YYYY-MM-DD HH:MM:SS` compare as instants, not as strings.
    expect(await store.countUnmeteredForAccount({ accountId: "a1", sinceIso: "2026-08-05T09:30:00.000Z" })).toBe(1);
    expect(await store.countUnmeteredForAccount({ accountId: "a2", sinceIso: "2026-08-05T00:00:00.000Z" })).toBe(1);
  });

  it("counts ceiling days and the deployment total", async () => {
    await account("b1");
    // The D1 database is shared across tests, so the deployment total is read as a delta.
    const before = await d1Store(env.DB).countUnmeteredDeployment({ sinceIso: "2026-08-04T00:00:00.000Z" });
    for (let i = 0; i < 3; i += 1) await row("b1", "no_image_payload", `2026-08-04 0${i}:00:00`);
    for (let i = 0; i < 3; i += 1) await row("b1", "no_image_payload", `2026-08-05 0${i}:00:00`);
    await row("b1", "no_image_payload", "2026-08-03 01:00:00");
    const store = d1Store(env.DB);
    expect(await store.countCeilingDays({ accountId: "b1", sinceIso: "2026-08-01T00:00:00.000Z", ceiling: 3 })).toBe(2);
    expect(await store.countCeilingDays({ accountId: "b1", sinceIso: "2026-08-01T00:00:00.000Z", ceiling: 4 })).toBe(0);
    const dep = await store.countUnmeteredDeployment({ sinceIso: "2026-08-04T00:00:00.000Z" });
    expect({ total: dep.total - before.total, counted: dep.counted - before.counted }).toEqual({ total: 6, counted: 6 });
    // The pause reads other accounts only (ernst R2): excluding b1 leaves none of its 6 rows.
    const others = await store.countUnmeteredDeployment({ sinceIso: "2026-08-04T00:00:00.000Z", excludeAccountId: "b1" });
    expect({ total: dep.total - others.total, counted: dep.counted - others.counted }).toEqual({ total: 6, counted: 6 });
  });

  it("hasPurchasedCredit ignores the opening, reconcile and trial grants", async () => {
    await account("c1");
    const grant = (key: string, micro = 100) =>
      env.DB.prepare(`INSERT INTO credit_grants (id, account_id, micro_usd, idempotency_key) VALUES (?, 'c1', ?, ?)`)
        .bind(`g_${key}`, micro, key)
        .run();
    const store = d1Store(env.DB);
    await grant("signup:c1");
    await grant("aig:req:r1");
    await grant("trial:abc");
    expect(await store.hasPurchasedCredit("c1")).toBe(false);
    await grant("invoice-77");
    expect(await store.hasPurchasedCredit("c1")).toBe(true);
  });
});

describe("suspension on D1", () => {
  it("suspends once with the first reason, and unsuspend clears it and stamps the reset", async () => {
    await account("s1");
    const store = d1Store(env.DB);
    expect(await store.suspendAccount("s1", "unmetered_ceiling_repeat", "2026-08-05T12:00:00.000Z")).toBe(true);
    expect(await store.suspendAccount("s1", "other", "2026-08-06T12:00:00.000Z")).toBe(false);
    const sus = await store.getAccount("s1");
    expect(sus).toMatchObject({ suspended_at: "2026-08-05T12:00:00.000Z", suspended_reason: "unmetered_ceiling_repeat" });

    expect(await store.unsuspendAccount("s1", "2026-08-06T00:00:00.000Z")).toBe(true);
    const lifted = await store.getAccount("s1");
    expect(lifted).toMatchObject({ suspended_at: null, suspended_reason: null, unmetered_reset_at: "2026-08-06T00:00:00.000Z" });
    expect(await store.unsuspendAccount("s1", "2026-08-06T01:00:00.000Z")).toBe(false);
    expect(await store.unsuspendAccount("nope", "2026-08-06T01:00:00.000Z")).toBe(false);
  });
});

describe("reconcile adjustments on D1", () => {
  it("counts true-ups for a request under any key", async () => {
    await account("r1");
    const store = d1Store(env.DB);
    expect(await store.countUsageAdjustmentsForRequest("req_z")).toBe(0);
    await store.applyUsageAdjustment({
      id: "adj_1",
      account_id: "r1",
      usage_event_id: null,
      request_id: "req_z",
      gateway_log_id: "log_old",
      period_key: "2026-08",
      model_id: "m",
      estimate_micro_usd: 10,
      gateway_micro_usd: 20,
      delta_micro_usd: 10,
      direction: "spend",
      applied_micro_usd: 10,
      idempotency_key: "aig:log_old",
      note: null,
    });
    expect(await store.countUsageAdjustmentsForRequest("req_z")).toBe(1);
  });
});
