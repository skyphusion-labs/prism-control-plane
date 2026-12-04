// Video is priced by the duration asked for (prism-control-plane#150).
//
// Each test here fails on the old code, where the video door charged 1 unit per request while the
// client chose the length. Reading order: the table of what the old per-request price WAS, then the
// four money sites (pre-flight, sync charge, async admission, Workflow meter), then the operator
// override unit (S1-10), then the migration.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleRequest } from "../src/index";
import { mintClientKey } from "../src/auth";
import { CATALOG, findModel } from "../src/catalog";
import type { Env } from "../src/env";
import { workflowBillableUnits } from "../src/longrun-units";
import { resolveUnitPrice } from "../src/meter";
import type { NonChatRunner, NonChatRunRequest, NonChatRunResult } from "../src/nonchat-upstream";
import type { CredentialOutcome, UpstreamCredentialSource } from "../src/token-minter";
import type { Ctx } from "../src/routes/shared";
import { clampVideoDurationSec, hasVideoDurationSpec, wireVideoDuration } from "../src/video-duration";
import { FakeStore, testPlan } from "./fake-store";
import { driveFakeTimers } from "./fake-timer-drive";

const NOW = new Date("2026-08-04T12:00:00.000Z");

/** [model, old per-request micro-USD, basis seconds the old price was set for]. Source: the catalog before #150. */
const OLD: ReadonlyArray<readonly [string, number, number]> = [
  ["google/veo-3.1", 3_200_000, 8],
  ["google/veo-3.1-fast", 1_200_000, 8],
  ["bytedance/seedance-2.0", 500_000, 5],
  ["bytedance/seedance-2.0-fast", 300_000, 5],
  ["bytedance/seedance-2.0-mini", 200_000, 5],
  ["minimax/hailuo-2.3", 500_000, 6],
  ["minimax/hailuo-2.3-fast", 300_000, 6],
  ["xai/grok-imagine-video", 400_000, 8],
  ["xai/grok-imagine-video-1.5-preview", 640_000, 8],
  ["runwayml/gen-4.5", 500_000, 5],
  ["alibaba/hh1-t2v", 250_000, 5],
  ["alibaba/hh1-i2v", 250_000, 5],
  ["alibaba/hh1.1-t2v", 250_000, 5],
  ["alibaba/hh1.1-i2v", 250_000, 5],
  ["alibaba/wan-2.7-i2v", 250_000, 5],
  ["pixverse/v6", 250_000, 5],
  ["pixverse/v5.6", 200_000, 5],
  ["vidu/q3-pro", 300_000, 5],
  ["vidu/q3-turbo", 200_000, 5],
];

class FakeRunner implements NonChatRunner {
  calls: NonChatRunRequest[] = [];
  async run(request: NonChatRunRequest): Promise<NonChatRunResult> {
    this.calls.push(request);
    return {
      outcome: "ok",
      body: { state: "Completed", result: { video: "https://cdn.example.invalid/v.mp4" } },
      gatewayLogId: "log_1",
      contentType: null,
    };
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

interface LongRunCall {
  params: Record<string, unknown>;
}

async function harness(opts: { credit?: number; admin?: boolean } = {}) {
  const store = new FakeStore({ nowSeconds: Math.floor(NOW.getTime() / 1000) });
  store.plans.set("test", testPlan({ allowed_tiers: "standard,premium" }));
  await store.createAccount({
    id: "acct_1",
    plan_id: "test",
    label: null,
    credit_micro_usd: opts.credit ?? 500_000_000,
    grant_id: "grant_seed",
    grant_idempotency_key: "signup:acct_1",
  });
  const minted = await mintClientKey();
  await store.createClient({
    id: minted.clientId,
    account_id: "acct_1",
    key_id: minted.keyId,
    secret_hash: minted.secretHash,
    label: "device",
    platform: "ios",
  });
  const deferred: Promise<unknown>[] = [];
  const runner = new FakeRunner();
  const longrun: LongRunCall[] = [];
  const ctx = {
    env: {
      CF_ACCOUNT_ID: "fabcb25d9c7eb087110ec474a03e50d2",
      AI_GATEWAY_ID: "prism-proxy",
      CF_AIG_TOKEN: "x".repeat(32),
      ADMIN_TOKEN: "operator-secret",
      MEDIA: { head: async () => ({ key: "k" }) },
      LONGRUN: {
        create: async (arg: LongRunCall) => {
          longrun.push(arg);
          return { id: "wf_1" };
        },
      },
    } as unknown as Env,
    store,
    runner: null,
    nonChatRunner: runner,
    credentials: new FakeCredentials(),
    logs: null,
    requestId: "req_test0000000000000000",
    now: NOW,
    waitUntil: (p: Promise<unknown>) => {
      deferred.push(p);
    },
  } as unknown as Ctx;
  const video = (body: Record<string, unknown>) =>
    new Request("https://example.invalid/v1/videos/generations", {
      method: "POST",
      headers: { authorization: `Bearer ${minted.key}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a cat", image: "https://example.invalid/a.png", ...body }),
    });
  return {
    store,
    runner,
    longrun,
    ctx,
    send: async (body: Record<string, unknown>) => {
      const response = await driveFakeTimers(handleRequest(ctx, video(body)));
      await driveFakeTimers(Promise.allSettled(deferred));
      return response;
    },
    admin: (body: unknown) =>
      handleRequest(
        ctx,
        new Request("https://example.invalid/admin/model-prices", {
          method: "POST",
          headers: { authorization: "Bearer operator-secret", "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      ),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("video is priced by the duration asked for", () => {
  it("the table covers every video model in the catalog (denominator)", () => {
    const ids = CATALOG.filter((m) => m.modality === "video").map((m) => m.id);
    expect(ids.length).toBe(OLD.length);
    expect(new Set(OLD.map((o) => o[0]))).toEqual(new Set(ids));
    for (const id of ids) {
      expect(hasVideoDurationSpec(id)).toBe(true);
      expect(findModel(id)?.unitPrice?.unit).toBe("second");
    }
  });

  for (const [id, oldTotal, basis] of OLD) {
    it(`sync: ${id} at its longest duration is charged for every second`, async () => {
      const h = await harness();
      const longest = clampVideoDurationSec(id, 999);
      const response = await h.send({ model: id, duration: 999 });
      expect(response.status).toBe(200);
      const row = h.store.events.find((e) => e.metered);
      const rate = Math.ceil(oldTotal / basis);
      expect(row?.micro_usd).toBe(rate * longest);
      // Never below the old price per second, so no clip is cheaper than its published basis.
      expect(row!.micro_usd * basis).toBeGreaterThanOrEqual(oldTotal * longest);
      expect(response.headers.get("prism-units")).toBe(String(longest));
      expect(response.headers.get("prism-unit")).toBe("second");
      // The same clamped seconds went to the upstream body.
      const sent = h.runner.calls[0]!.params.duration;
      expect(sent).toBe(wireVideoDuration(id, longest));
    });
  }

  it("sync: a request with no duration is charged for the model default, not 1 unit", async () => {
    const h = await harness();
    const response = await h.send({ model: "xai/grok-imagine-video" });
    expect(response.status).toBe(200);
    // Default 5 s at 50_000 per second.
    expect(h.store.events.find((e) => e.metered)?.micro_usd).toBe(250_000);
  });

  it("pre-flight: credit for 1 second does not admit 15 seconds", async () => {
    const h = await harness({ credit: 50_000 * 14 });
    const response = await h.send({ model: "xai/grok-imagine-video", duration: 15 });
    expect(await response.json()).toMatchObject({ error: { code: "quota_exhausted" } });
    expect(h.runner.calls).toHaveLength(0);
    expect(h.store.events).toHaveLength(0);
  });

  it("pre-flight: credit for exactly 15 seconds admits 15 seconds", async () => {
    const h = await harness({ credit: 50_000 * 15 });
    const response = await h.send({ model: "xai/grok-imagine-video", duration: 15 });
    expect(response.status).toBe(200);
    expect(h.store.events.find((e) => e.metered)?.micro_usd).toBe(750_000);
  });

  it("refuses a video model with no duration spec of its own (the 1-15 s fallback is not priced)", async () => {
    const h = await harness();
    const entry = findModel("xai/grok-imagine-video") as { id: string };
    const original = entry.id;
    // Same catalog object under a new id: a video model the duration table does not know.
    entry.id = "vendor/new-video-model";
    try {
      const response = await h.send({ model: original, duration: 15 });
      expect(await response.json()).toMatchObject({ error: { code: "model_unpriced" } });
      expect(h.runner.calls).toHaveLength(0);
      expect(h.store.events).toHaveLength(0);
    } finally {
      entry.id = original;
    }
  });

  it("refuses a video model whose rate is not per second", async () => {
    const h = await harness();
    const entry = findModel("xai/grok-imagine-video") as { unitPrice: unknown };
    const original = entry.unitPrice;
    entry.unitPrice = { microUsdPerUnit: 400_000, unit: "request", pricedAt: "x" };
    try {
      const response = await h.send({ model: "xai/grok-imagine-video", duration: 15 });
      expect(await response.json()).toMatchObject({ error: { code: "model_unpriced" } });
      expect(h.runner.calls).toHaveLength(0);
    } finally {
      entry.unitPrice = original;
    }
  });

  it("async admission carries the admitted seconds and the per-second rate to the Workflow", async () => {
    const h = await harness();
    const response = await h.send({ model: "xai/grok-imagine-video", duration: 15, async: true });
    expect(response.status).toBe(202);
    expect(h.longrun).toHaveLength(1);
    expect(h.longrun[0]!.params).toMatchObject({
      unit: "second",
      unitMicroUsd: 50_000,
      billableUnits: 15,
      durationSec: 15,
    });
  });

  it("async admission also runs the pre-flight on the full duration", async () => {
    const h = await harness({ credit: 50_000 * 14 });
    const response = await h.send({ model: "xai/grok-imagine-video", duration: 15, async: true });
    expect(await response.json()).toMatchObject({ error: { code: "quota_exhausted" } });
    expect(h.longrun).toHaveLength(0);
  });
});

describe("workflow meter units (S1-11)", () => {
  it("charges the admitted seconds", () => {
    expect(
      workflowBillableUnits({ unit: "second", modelId: "xai/grok-imagine-video", billableUnits: 15, durationSec: 15 }),
    ).toBe(15);
  });

  it("never falls back to 1 second when billableUnits is missing", () => {
    expect(workflowBillableUnits({ unit: "second", modelId: "xai/grok-imagine-video", durationSec: 15 })).toBe(15);
    // No duration at all: the model default, still not 1.
    expect(workflowBillableUnits({ unit: "second", modelId: "xai/grok-imagine-video" })).toBe(5);
  });

  it("rejects a non-integer or non-positive billableUnits for a per-second job", () => {
    for (const bad of [0, -3, 2.5, Number.NaN]) {
      expect(
        workflowBillableUnits({ unit: "second", modelId: "xai/grok-imagine-video", billableUnits: bad, durationSec: 12 }),
      ).toBe(12);
    }
  });

  it("keeps the old default of 1 for other units", () => {
    expect(workflowBillableUnits({ unit: "request", modelId: "x" })).toBe(1);
    expect(workflowBillableUnits({ unit: "k_characters", modelId: "x", billableUnits: 3 })).toBe(3);
  });
});

describe("operator override unit (S1-10)", () => {
  const entry = () => findModel("xai/grok-imagine-video")!;
  const row = (unit: "request" | "second" | null, micro = 400_000) => ({
    model_id: "xai/grok-imagine-video",
    input_micro_usd_per_mtok: 0,
    output_micro_usd_per_mtok: 0,
    unit_micro_usd: micro,
    unit_micro_usd_unit: unit,
    priced_at: "2026-08-05",
    note: null,
  });

  it("refuses a per-request override on a per-second model", () => {
    expect(resolveUnitPrice(entry(), row("request"))).toBeNull();
  });

  it("refuses a legacy override with no unit", () => {
    expect(resolveUnitPrice(entry(), row(null))).toBeNull();
  });

  it("accepts an override in the catalog unit", () => {
    expect(resolveUnitPrice(entry(), row("second", 60_000))).toMatchObject({
      microUsdPerUnit: 60_000,
      unit: "second",
    });
  });

  it("door: a stale per-request override does not multiply the charge, the model is refused", async () => {
    const h = await harness();
    await h.store.putModelPrice(row("request"));
    const response = await h.send({ model: "xai/grok-imagine-video", duration: 15 });
    expect(await response.json()).toMatchObject({ error: { code: "model_unpriced" } });
    expect(h.runner.calls).toHaveLength(0);
    expect(h.store.events).toHaveLength(0);
  });

  it("door: a per-second override is the rate", async () => {
    const h = await harness();
    await h.store.putModelPrice(row("second", 1_000));
    const response = await h.send({ model: "xai/grok-imagine-video", duration: 15 });
    expect(response.status).toBe(200);
    expect(h.store.events.find((e) => e.metered)?.micro_usd).toBe(15_000);
  });

  it("admin: unit is required with unit_micro_usd", async () => {
    const h = await harness();
    const r = await h.admin({ model_id: "xai/grok-imagine-video", unit_micro_usd: 1000 });
    expect(r.status).toBe(400);
    expect(h.store.modelPrices.size).toBe(0);
  });

  it("admin: a unit that does not match the catalog is refused", async () => {
    const h = await harness();
    const r = await h.admin({ model_id: "xai/grok-imagine-video", unit_micro_usd: 1000, unit: "request" });
    expect(r.status).toBe(400);
    expect(h.store.modelPrices.size).toBe(0);
  });

  it("admin: the catalog unit is stored with the rate", async () => {
    const h = await harness();
    const r = await h.admin({ model_id: "xai/grok-imagine-video", unit_micro_usd: 1000, unit: "second" });
    expect(r.status).toBe(200);
    expect(h.store.modelPrices.get("xai/grok-imagine-video")).toMatchObject({
      unit_micro_usd: 1000,
      unit_micro_usd_unit: "second",
    });
  });
});

describe("migration 0012", () => {
  const sql = readFileSync(join(import.meta.dirname, "..", "migrations", "0012_unit_override_unit.sql"), "utf8");

  it("clears the rate of every video model (old rows were per request and cannot be converted)", () => {
    const clear = sql.slice(sql.indexOf("SET unit_micro_usd = NULL"), sql.indexOf("'audio_minute'"));
    for (const m of CATALOG.filter((x) => x.modality === "video")) {
      expect(clear).toContain(`'${m.id}'`);
    }
  });

  it("stamps the catalog unit on the other overrides", () => {
    const unitsByStatement = (unit: string) => {
      const start = sql.indexOf(`SET unit_micro_usd_unit = '${unit}'`);
      return sql.slice(start, sql.indexOf(");", start));
    };
    for (const m of CATALOG) {
      const u = m.unitPrice?.unit;
      if (u === "audio_minute" || u === "k_characters") {
        expect(unitsByStatement(u)).toContain(`'${m.id}'`);
      }
    }
    expect(sql).toContain("SET unit_micro_usd_unit = 'request'");
  });
});
