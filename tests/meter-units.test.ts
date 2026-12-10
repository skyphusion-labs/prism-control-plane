import { describe, expect, it } from "vitest";
import { priceUnits, resolveUnitPrice } from "../src/meter";
import { findModel, publicModel } from "../src/catalog";

describe("priceUnits", () => {
  it("charges N times the unit rate", () => {
    expect(
      priceUnits(3, { microUsdPerUnit: 100, unit: "request", pricedAt: "2026-08-05" }),
    ).toEqual({ microUsd: 300, units: 3 });
  });

  it("allows a measured free rate", () => {
    expect(
      priceUnits(1, { microUsdPerUnit: 0, unit: "request", pricedAt: "2026-08-05" }),
    ).toEqual({ microUsd: 0, units: 1 });
  });
});

describe("resolveUnitPrice", () => {
  it("uses catalog unit price for FLUX-1 schnell", () => {
    const entry = findModel("@cf/black-forest-labs/flux-1-schnell");
    expect(entry).toBeDefined();
    const price = resolveUnitPrice(entry!, null);
    expect(price?.unit).toBe("request");
    expect(price!.microUsdPerUnit).toBeGreaterThan(0);
  });

  it("keeps FLUX.2 unspendable pending a verified unit rate", () => {
    for (const name of ["flux-2-klein-9b", "flux-2-klein-4b", "flux-2-dev"]) {
      const entry = findModel(`@cf/black-forest-labs/${name}`)!;
      expect(resolveUnitPrice(entry, null)).toBeNull();
      expect(publicModel(entry)).toMatchObject({ spendable: false, unit_price: null });
    }
  });

  it("refuses old zero overrides unless the catalog explicitly allows them", () => {
    const entry = findModel("@cf/black-forest-labs/flux-1-schnell")!;
    const override = {
      model_id: entry.id,
      input_micro_usd_per_mtok: 0,
      output_micro_usd_per_mtok: 0,
      unit_micro_usd: 0,
      unit_micro_usd_unit: "request" as const,
      priced_at: "2026-08-05",
      note: null,
    };
    const resolved = resolveUnitPrice(entry, override);
    expect(resolved).toBeNull();
    expect(publicModel(entry, null, resolved)).toMatchObject({ spendable: false, unit_price: null });
    expect(resolveUnitPrice({ ...entry, freeUnitPrice: true }, override)?.microUsdPerUnit).toBe(0);
  });

  it("lets an operator unit override win", () => {
    const entry = findModel("@cf/black-forest-labs/flux-1-schnell")!;
    const price = resolveUnitPrice(entry, {
      model_id: entry.id,
      input_micro_usd_per_mtok: 0,
      output_micro_usd_per_mtok: 0,
      unit_micro_usd: 999,
      unit_micro_usd_unit: "request",
      priced_at: "2026-08-05",
      note: null,
    });
    expect(price).toMatchObject({ microUsdPerUnit: 999, unit: "request" });
  });
});

it("covers both measured Seedance Mini clips and ignores obsolete low overrides", () => {
  const entry = findModel("bytedance/seedance-2.0-mini")!;
  const price = resolveUnitPrice(entry, {
    model_id: entry.id,
    input_micro_usd_per_mtok: 0,
    output_micro_usd_per_mtok: 0,
    unit_micro_usd: 40_000,
    unit_micro_usd_unit: "second",
    priced_at: "2026-08-05",
    note: null,
  })!;
  expect(priceUnits(5, price).microUsd).toBeGreaterThan(450_000);
  expect(priceUnits(12, price).microUsd).toBeGreaterThan(1_080_000);
});

it.each([
  ["google/nano-banana-pro", 143_662],
  ["google/nano-banana-2", 93_903],
  ["google/nano-banana-2-lite", 33_603],
  ["openai/gpt-image-2", 210_805],
  ["recraft/recraftv4-1-pro", 250_000],
  ["minimax/music-2.6", 160_000],
])("covers the observed gateway cost for %s", (model, observedMicroUsd) => {
  const price = resolveUnitPrice(findModel(model)!, null);
  expect(price?.unit).toBe("request");
  expect(price?.microUsdPerUnit).toBeGreaterThan(observedMicroUsd);
});

// Worst-case provider cost pins (ernst review 6286106759): seedream-5-pro adds $0.03 per caller-supplied
// input image to the $0.045 output; music-2.6 adds the $0.01 lyrics fee to $0.15.
it.each([
  ["bytedance/seedream-5-pro", 75_000, 82_500],
  ["minimax/music-2.6", 160_000, 176_000],
])("prices %s at the worst-case floor %i with charge %i", (model, floorMicroUsd, chargeMicroUsd) => {
  const price = resolveUnitPrice(findModel(model)!, null);
  expect(price?.unit).toBe("request");
  expect(price?.microUsdPerUnit).toBe(chargeMicroUsd);
  expect(Math.ceil(floorMicroUsd * 1.1)).toBe(chargeMicroUsd);
  expect(priceUnits(1, price!).microUsd).toBe(chargeMicroUsd);
});
