import { beforeEach, describe, expect, it, vi } from "vitest";

// The signature check is stubbed so these tests drive the DECISION that follows it (what a
// verified JWS is accepted for). The real chain verification is covered in store-redeem.test.ts
// and apple-jws tests; this file does not claim to test it.
const verdictState = vi.hoisted(() => ({ ok: true as boolean }));
vi.mock("../src/apple-jws", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/apple-jws")>();
  return {
    ...actual,
    verifyAppleTransactionJws: async () =>
      verdictState.ok ? { ok: true as const } : { ok: false as const, reason: "stub_unverified" },
  };
});

import { handleRequest } from "../src/index";
import { mintClientKey } from "../src/auth";
import type { Env } from "../src/env";
import type { Ctx } from "../src/routes/shared";
import { FakeStore, testPlan } from "./fake-store";

const NOW = new Date("2026-08-04T12:00:00.000Z");
const PRODUCT = "org.skyphusion.prism.credit.5";
const BUNDLE = "org.skyphusion.prism";

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function jws(environment: string | undefined, transactionId: string): string {
  const payload: Record<string, unknown> = { transactionId, productId: PRODUCT, bundleId: BUNDLE };
  if (environment !== undefined) payload.environment = environment;
  return `${b64url(JSON.stringify({ alg: "ES256" }))}.${b64url(JSON.stringify(payload))}.${b64url("x".repeat(64))}`;
}

async function setup(env: Partial<Env> = {}) {
  const store = new FakeStore({ nowSeconds: Math.floor(NOW.getTime() / 1000) });
  store.plans.set("test", testPlan());
  await store.createAccount({
    id: "acct_1",
    plan_id: "test",
    label: null,
    credit_micro_usd: 0,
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
  const ctx: Ctx = {
    env: { CF_ACCOUNT_ID: "fabcb25d9c7eb087110ec474a03e50d2", AI_GATEWAY_ID: "prism-proxy", ...env } as Env,
    store,
    runner: null,
    nonChatRunner: null,
    credentials: null,
    logs: null,
    requestId: "req_test0000000000000000",
    now: NOW,
    waitUntil: () => {},
  };
  return { ctx, store, key: minted.key };
}

function redeem(key: string, body: unknown): Request {
  return new Request("https://example.invalid/v1/store/redeem", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
}

async function credit(h: Awaited<ReturnType<typeof setup>>): Promise<number | undefined> {
  return (await h.store.getAccount("acct_1"))?.credit_micro_usd;
}

describe("a verified JWS redeems by its environment", () => {
  beforeEach(() => {
    verdictState.ok = true;
  });

  it.each(["Production", "production", " production ", "PRODUCTION\t"])(
    "accepts a verified %j",
    async (environment) => {
      const h = await setup();
      const res = await handleRequest(h.ctx, redeem(h.key, { signed_transaction: jws(environment, "tx-p") }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ verified: "jws", applied: true });
      expect(await credit(h)).toBe(5_000_000);
    },
  );

  it("refuses a verified Sandbox with no flags", async () => {
    const h = await setup();
    const res = await handleRequest(h.ctx, redeem(h.key, { signed_transaction: jws("Sandbox", "tx-s") }));
    expect(res.status).toBe(400);
    expect(await credit(h)).toBe(0);
  });

  it("accepts a verified Sandbox with STORE_REDEEM_ACCEPT_VERIFIED_SANDBOX=true", async () => {
    const h = await setup({ STORE_REDEEM_ACCEPT_VERIFIED_SANDBOX: "true" });
    const res = await handleRequest(h.ctx, redeem(h.key, { signed_transaction: jws(" sandbox", "tx-s2") }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ verified: "jws" });
    expect(await credit(h)).toBe(5_000_000);
  });

  it("does not let the new Sandbox flag accept other environments", async () => {
    const h = await setup({ STORE_REDEEM_ACCEPT_VERIFIED_SANDBOX: "true" });
    for (const environment of ["Xcode", "LocalTesting", "Staging", "", undefined]) {
      const res = await handleRequest(
        h.ctx,
        redeem(h.key, { signed_transaction: jws(environment, `tx-${String(environment)}`) }),
      );
      expect(res.status, String(environment)).toBe(400);
    }
    expect(await credit(h)).toBe(0);
  });

  it.each(["Xcode", "Staging", "", undefined])(
    "refuses a verified %j with no flags",
    async (environment) => {
      const h = await setup();
      const res = await handleRequest(
        h.ctx,
        redeem(h.key, { signed_transaction: jws(environment, "tx-o") }),
      );
      expect(res.status).toBe(400);
      expect(await credit(h)).toBe(0);
    },
  );
});

describe("an unverified JWS and the field-only path", () => {
  beforeEach(() => {
    verdictState.ok = false;
  });

  it("refuses an unverified JWS with no environment and no flags", async () => {
    const h = await setup();
    const res = await handleRequest(h.ctx, redeem(h.key, { signed_transaction: jws(undefined, "tx-n") }));
    expect(res.status).toBe(400);
    expect(await credit(h)).toBe(0);
  });

  it("refuses an unverified ' Production ' even with the lab flags set", async () => {
    const h = await setup({
      STORE_REDEEM_TRUST_DECODE: "true",
      STORE_REDEEM_ALLOW_SANDBOX_TRUST: "true",
    });
    const res = await handleRequest(h.ctx, redeem(h.key, { signed_transaction: jws(" Production ", "tx-pp") }));
    expect(res.status).toBe(400);
    expect(await credit(h)).toBe(0);
  });

  it.each(["Production", " production "])(
    "field-only redeem refuses environment %j even with STORE_REDEEM_TRUST_DECODE set",
    async (environment) => {
      const h = await setup({ STORE_REDEEM_TRUST_DECODE: "true" });
      const res = await handleRequest(
        h.ctx,
        redeem(h.key, { transaction_id: "t1", product_id: PRODUCT, environment }),
      );
      expect(res.status).toBe(400);
      expect(await credit(h)).toBe(0);
    },
  );

  it("field-only redeem still works for a lab environment with its flag", async () => {
    const h = await setup({ STORE_REDEEM_TRUST_DECODE: "true" });
    const res = await handleRequest(
      h.ctx,
      redeem(h.key, { transaction_id: "t2", product_id: PRODUCT, environment: "Xcode" }),
    );
    expect(res.status).toBe(200);
    expect(await credit(h)).toBe(5_000_000);
  });
});
