// S1-13 (prism-control-plane#148): reconcile must not refund a whole charge.
//
// Before: each gateway row was compared ALONE with the full ledger charge, and a gateway cost of 0 read as
// "free". So (a) two gateway rows for one request id (the vision licence retry sends the same request
// twice) credited the charge once per row, and (b) any row with cost 0 on a priced request refunded all of
// it. A dry run moves nothing, so neither ever cost money; the live cron would have. Each test below fails
// on that code.

import { describe, expect, it, vi } from "vitest";
import { aggregateGatewayRows, decideAdjustment, holdBackTrailingGroup, SETTLE_MS } from "../src/reconcile";
import { runReconcile } from "../src/reconcile-run";
import type { UsageEvent } from "../src/store";
import { FakeLogSource, logRow } from "./fake-gateway-logs";
import { FakeStore, testPlan } from "./fake-store";

const NOW = new Date("2026-08-05T12:00:00.000Z");
const T0 = Date.parse("2026-08-05T10:00:00.000Z");
const at = (secs: number) => new Date(T0 + secs * 1000).toISOString();
const FLOOR = "2026-08-05T00:00:00.000Z";
/** A unit-priced model: the operator-priced image and video models the gateway has no per-token rate for. */
const UNIT_MODEL = "xai/grok-imagine-video";

async function ledger(rows: Partial<UsageEvent>[]): Promise<FakeStore> {
  const store = new FakeStore({ nowSeconds: Math.floor(NOW.getTime() / 1000) });
  store.plans.set("test", testPlan());
  await store.createAccount({
    id: "acct_1",
    plan_id: "test",
    label: null,
    credit_micro_usd: 10_000_000,
    grant_id: "grant_seed",
    grant_idempotency_key: "signup:acct_1",
  });
  let n = 0;
  for (const overrides of rows) {
    n += 1;
    await store.recordUsage({
      id: `ue_${n}`,
      request_id: `req_${n}`,
      account_id: "acct_1",
      client_id: "cli_1",
      model_id: "xai/grok-4.5",
      period_key: "2026-08",
      input_tokens: 10,
      output_tokens: 20,
      micro_usd: 250_000,
      from_allowance_micro_usd: 0,
      from_credit_micro_usd: 250_000,
      metered: true,
      price_basis: "measured",
      unmetered_reason: null,
      upstream_status: 200,
      gateway_log_id: null,
      ...overrides,
    });
    store.eventCreatedAt.set(`ue_${n}`, at(0));
  }
  return store;
}

function live(store: FakeStore, source: FakeLogSource, extra: Record<string, unknown> = {}) {
  let seq = 0;
  return runReconcile({
    store,
    source,
    now: NOW,
    dryRun: false,
    since: FLOOR,
    newId: () => `adj_${++seq}`,
    ...extra,
  });
}

describe("two gateway rows for one request id", () => {
  it("a failed attempt at cost 0 plus the real row does NOT credit the charge", async () => {
    const store = await ledger([{}]);
    const source = new FakeLogSource({
      rows: [
        logRow({ id: "log_fail", createdAt: at(0), requestId: "req_1", costMicroUsd: 0 }),
        logRow({ id: "log_real", createdAt: at(1), requestId: "req_1", costMicroUsd: 250_000 }),
      ],
    });
    const result = await live(store, source);
    if (!result.ok) throw new Error("expected a report");
    expect(store.adjustments).toHaveLength(0);
    expect(result.report.totals).toMatchObject({ rows: 1, in_agreement: 1, adjusted_credit: 0 });
    expect(result.report.gateway_rows).toBe(2);
    expect(store.accounts.get("acct_1")?.credit_micro_usd).toBe(10_000_000);
  });

  it("two rows that sum below the charge credit the DIFFERENCE, once", async () => {
    const store = await ledger([{}]);
    const source = new FakeLogSource({
      rows: [
        logRow({ id: "log_a", createdAt: at(0), requestId: "req_1", costMicroUsd: 100_000 }),
        logRow({ id: "log_b", createdAt: at(1), requestId: "req_1", costMicroUsd: 100_000 }),
      ],
    });
    const first = await live(store, source);
    if (!first.ok) throw new Error("expected a report");
    expect(store.adjustments).toHaveLength(1);
    expect(store.adjustments[0]).toMatchObject({
      estimate_micro_usd: 250_000,
      gateway_micro_usd: 200_000,
      direction: "credit",
      applied_micro_usd: 50_000,
      idempotency_key: "aig:req:req_1",
    });
    // Run again over the same rows: nothing more moves.
    const second = await live(store, source);
    if (!second.ok) throw new Error("expected a report");
    expect(store.adjustments).toHaveLength(1);
    expect(store.accounts.get("acct_1")?.credit_micro_usd).toBe(10_050_000);
  });

  it("two rows that sum above the charge spend up by the difference, once", async () => {
    const store = await ledger([{}]);
    const source = new FakeLogSource({
      rows: [
        logRow({ id: "log_a", createdAt: at(0), requestId: "req_1", costMicroUsd: 200_000 }),
        logRow({ id: "log_b", createdAt: at(1), requestId: "req_1", costMicroUsd: 200_000 }),
      ],
    });
    await live(store, source);
    expect(store.adjustments).toHaveLength(1);
    expect(store.adjustments[0]).toMatchObject({ direction: "spend", applied_micro_usd: 150_000 });
  });

  it("rows of one request that disagree on the account are refused, not summed", async () => {
    const store = await ledger([{}]);
    const source = new FakeLogSource({
      rows: [
        logRow({ id: "log_a", createdAt: at(0), requestId: "req_1", costMicroUsd: 1, accountId: "acct_1" }),
        logRow({ id: "log_b", createdAt: at(1), requestId: "req_1", costMicroUsd: 1, accountId: "acct_9" }),
      ],
    });
    const result = await live(store, source);
    if (!result.ok) throw new Error("expected a report");
    expect(store.adjustments).toHaveLength(0);
    expect(result.report.totals.skipped_account_mismatch).toBe(1);
  });

  it("an earlier per-row true-up for the request blocks a second one under the new key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await ledger([{}]);
    // What an older run wrote: keyed by the gateway row, not the request.
    await store.applyUsageAdjustment({
      id: "adj_old",
      account_id: "acct_1",
      usage_event_id: "ue_1",
      request_id: "req_1",
      gateway_log_id: "log_old",
      period_key: "2026-08",
      model_id: UNIT_MODEL,
      estimate_micro_usd: 250_000,
      gateway_micro_usd: 200_000,
      delta_micro_usd: -50_000,
      direction: "credit",
      applied_micro_usd: 50_000,
      idempotency_key: "aig:log_old",
      note: null,
    });
    const source = new FakeLogSource({
      rows: [logRow({ id: "log_old", createdAt: at(0), requestId: "req_1", costMicroUsd: 200_000 })],
    });
    const result = await live(store, source);
    if (!result.ok) throw new Error("expected a report");
    expect(store.adjustments).toHaveLength(1);
    expect(result.report.already_applied).toBe(1);
    // Never silent (ernst N1): the skip is logged with its count.
    expect(JSON.stringify(warn.mock.calls)).toContain("reconcile.late_row_skipped");
  });
});

describe("a null-cost row inside a request group (ernst R1)", () => {
  it("[null, 40] against a 100 charge credits nothing: the request is unknown_cost", async () => {
    const store = await ledger([{ micro_usd: 100, from_credit_micro_usd: 100 }]);
    const source = new FakeLogSource({
      rows: [
        logRow({ id: "log_a", createdAt: at(0), requestId: "req_1", costMicroUsd: null }),
        logRow({ id: "log_b", createdAt: at(1), requestId: "req_1", costMicroUsd: 40 }),
      ],
    });
    const result = await live(store, source);
    if (!result.ok) throw new Error("expected a report");
    expect(store.adjustments).toHaveLength(0);
    expect(result.report.totals.skipped_unknown_cost).toBe(1);
    expect(result.report.totals.credit_micro_usd).toBe(0);
  });
});

describe("a gateway cost of 0 is no evidence", () => {
  it("a zero-cost row on a unit-priced model is a skip and a finding, never a credit", async () => {
    const store = await ledger([{ model_id: UNIT_MODEL, input_tokens: null, output_tokens: null }]);
    const source = new FakeLogSource({
      rows: [logRow({ id: "log_z", createdAt: at(0), requestId: "req_1", costMicroUsd: 0, model: UNIT_MODEL })],
    });
    const result = await live(store, source);
    if (!result.ok) throw new Error("expected a report");
    expect(store.adjustments).toHaveLength(0);
    expect(store.accounts.get("acct_1")?.credit_micro_usd).toBe(10_000_000);
    expect(result.report.totals.skipped_zero_cost).toBe(1);
    expect(result.report.totals.adjusted_credit).toBe(0);
    expect(result.report.findings.map((f) => f.kind)).toContain("zero_cost");
  });

  it("decideAdjustment: cost 0 against a charge above 0 skips with reason zero_cost", () => {
    const outcome = decideAdjustment(
      logRow({ id: "l", createdAt: at(0), requestId: "req_1", costMicroUsd: 0 }),
      {
        id: "ue_1",
        request_id: "req_1",
        account_id: "acct_1",
        period_key: "2026-08",
        model_id: UNIT_MODEL,
        micro_usd: 250_000,
        metered: true,
        unitPriced: true,
      },
    );
    expect(outcome).toMatchObject({ outcome: "skipped", reason: "zero_cost" });
  });

  it("decideAdjustment: cost 0 against an unmetered row is still in agreement (nothing was charged)", () => {
    const outcome = decideAdjustment(
      logRow({ id: "l", createdAt: at(0), requestId: "req_1", costMicroUsd: 0 }),
      {
        id: "ue_1",
        request_id: "req_1",
        account_id: "acct_1",
        period_key: "2026-08",
        model_id: UNIT_MODEL,
        micro_usd: 0,
        metered: false,
        unitPriced: true,
      },
    );
    expect(outcome).toMatchObject({ outcome: "in_agreement" });
  });

  it("a real positive cost below the token charge still credits", async () => {
    const store = await ledger([{}]);
    const source = new FakeLogSource({
      rows: [logRow({ id: "log_1", createdAt: at(0), requestId: "req_1", costMicroUsd: 1 })],
    });
    await live(store, source);
    expect(store.adjustments[0]).toMatchObject({ direction: "credit", applied_micro_usd: 249_999 });
  });
});

describe("a run that stops early never trues up a request from part of its rows", () => {
  it("holds the trailing request back whole, and decides it on the next run with both rows", async () => {
    const store = await ledger([{}, {}, {}]);
    const rows = [
      logRow({ id: "a", createdAt: at(0), requestId: "req_1", costMicroUsd: 250_000 }),
      logRow({ id: "b", createdAt: at(1), requestId: "req_2", costMicroUsd: 0 }),
      // req_3 has two gateway rows; the cap of 3 falls between... after this one.
      logRow({ id: "c", createdAt: at(2), requestId: "req_3", costMicroUsd: 100_000 }),
      logRow({ id: "d", createdAt: at(3), requestId: "req_3", costMicroUsd: 150_000 }),
    ];
    const source = new FakeLogSource({ rows });
    const first = await live(store, source, { maxRows: 3, perPage: 50 });
    if (!first.ok) throw new Error("expected a report");
    expect(first.report.truncated).toBe(true);
    // req_3 is held back: not decided from its first row alone.
    expect(first.report.totals.rows).toBe(2);
    expect(store.adjustments).toHaveLength(0);
    expect(store.reconcileState.get("prism-proxy")?.watermark).toBe(at(1));

    const second = await live(store, source, { maxRows: 3, perPage: 50 });
    if (!second.ok) throw new Error("expected a report");
    // Both rows of req_3 are now summed: 250_000 equals the charge, so no adjustment.
    expect(second.report.totals).toMatchObject({ rows: 1, in_agreement: 1 });
    expect(store.adjustments).toHaveLength(0);
  });

  it("holdBackTrailingGroup never leaves the batch empty and never splits a time", () => {
    expect(holdBackTrailingGroup([])).toEqual([]);
    const one = [logRow({ id: "a", createdAt: at(0), requestId: "req_1" })];
    expect(holdBackTrailingGroup(one)).toEqual(one);
    const tie = [
      logRow({ id: "a", createdAt: at(0), requestId: "req_1" }),
      logRow({ id: "b", createdAt: at(1), requestId: "req_2" }),
      logRow({ id: "c", createdAt: at(1), requestId: "req_3" }),
    ];
    // The tail is req_3 (at(1)); req_2 shares its instant, so it is held back too: the strict
    // "created after" watermark could otherwise step over a held row.
    expect(holdBackTrailingGroup(tie).map((r) => r.id)).toEqual(["a"]);
  });

  it("the settling edge holds a split request back whole: no partial sum, no credit", async () => {
    const store = await ledger([{}]);
    const edge = NOW.getTime() - SETTLE_MS;
    const rows = [
      logRow({ id: "a", createdAt: new Date(edge - 2000).toISOString(), requestId: "req_1", costMicroUsd: 100_000 }),
      // The second row of req_1 is newer than the settled instant, so it is not read yet.
      logRow({ id: "b", createdAt: new Date(edge + 2000).toISOString(), requestId: "req_1", costMicroUsd: 150_000 }),
    ];
    const result = await live(store, new FakeLogSource({ rows }));
    if (!result.ok) throw new Error("expected a report");
    expect(result.report.truncated).toBe(true);
    // Deciding on the first row alone would credit 150_000 of a 250_000 charge that was in fact exactly
    // matched by 100_000 + 150_000.
    expect(result.report.gateway_rows).toBe(0);
    expect(store.adjustments).toHaveLength(0);
    expect(store.accounts.get("acct_1")?.credit_micro_usd).toBe(10_000_000);
    // The watermark stays strictly before the held row. Moving it to the settling edge (nothing was
    // processed) would step over a row that was read and never decided: invisible forever.
    const watermark = store.reconcileState.get("prism-proxy")?.watermark;
    expect(Date.parse(watermark as string)).toBeLessThan(edge - 2000);
  });
});

describe("aggregateGatewayRows", () => {
  it("sums costs, and ANY row without one makes the whole request cost unknown (ernst R1)", () => {
    const rows = [
      logRow({ id: "a", createdAt: at(0), requestId: "r", costMicroUsd: 3 }),
      logRow({ id: "b", createdAt: at(1), requestId: "r", costMicroUsd: 4 }),
    ];
    expect(aggregateGatewayRows(rows).costMicroUsd).toBe(7);
    expect(
      aggregateGatewayRows([
        logRow({ id: "a", createdAt: at(0), requestId: "r", costMicroUsd: 3 }),
        logRow({ id: "b", createdAt: at(1), requestId: "r", costMicroUsd: null }),
        logRow({ id: "c", createdAt: at(2), requestId: "r", costMicroUsd: 4 }),
      ]).costMicroUsd,
    ).toBeNull();
    expect(
      aggregateGatewayRows([
        logRow({ id: "a", createdAt: at(0), requestId: "r", costMicroUsd: null }),
        logRow({ id: "b", createdAt: at(1), requestId: "r", costMicroUsd: null }),
      ]).costMicroUsd,
    ).toBeNull();
  });

  it("any cached row keeps the whole request out of scope", () => {
    const agg = aggregateGatewayRows([
      logRow({ id: "a", createdAt: at(0), requestId: "r", costMicroUsd: 3 }),
      logRow({ id: "b", createdAt: at(1), requestId: "r", costMicroUsd: 0, cached: true }),
    ]);
    expect(agg.cached).toBe(true);
  });
});
