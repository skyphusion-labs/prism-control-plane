import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/index";
import { mintClientKey } from "../src/auth";
import type { Env } from "../src/env";
import type { Ctx } from "../src/routes/shared";
import { REDEEM_LIMIT } from "../src/rate-limit";
import { FakeStore, testPlan } from "./fake-store";

const NOW = new Date("2026-08-04T12:00:00.000Z");
const PRODUCT = "org.skyphusion.prism.credit.5";
const BUNDLE = "org.skyphusion.prism";

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A signed_transaction whose signature and certificate chain do not verify against Apple. */
function unverifiedJws(environment: string, transactionId: string): string {
  const header = b64url(JSON.stringify({ alg: "ES256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ transactionId, productId: PRODUCT, bundleId: BUNDLE, environment }),
  );
  return `${header}.${payload}.${b64url("x".repeat(64))}`;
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
    env: {
      CF_ACCOUNT_ID: "fabcb25d9c7eb087110ec474a03e50d2",
      AI_GATEWAY_ID: "prism-proxy",
      ...env,
    } as Env,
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

const SPELLINGS = ["xcode", "Xcode", "XCODE", "localtesting", "xcode.storekit", "Sandbox", "Production"];

describe("POST /v1/store/redeem requires a verified App Store signature", () => {
  it.each(SPELLINGS)("refuses an unverified JWS claiming %s with no flags set", async (environment) => {
    const h = await setup();
    const res = await handleRequest(
      h.ctx,
      redeem(h.key, { signed_transaction: unverifiedJws(environment, `tx-${environment}`) }),
    );
    expect(res.status).toBe(400);
    const acct = await h.store.getAccount("acct_1");
    expect(acct?.credit_micro_usd).toBe(0);
  });

  it("refuses a field-only redeem with no flags set", async () => {
    const h = await setup();
    const res = await handleRequest(
      h.ctx,
      redeem(h.key, { transaction_id: "t1", product_id: PRODUCT, environment: "Xcode" }),
    );
    expect(res.status).toBe(400);
    expect((await h.store.getAccount("acct_1"))?.credit_micro_usd).toBe(0);
  });

  it("accepts an unverified Xcode JWS only on a worker with STORE_REDEEM_TRUST_DECODE=true", async () => {
    const h = await setup({ STORE_REDEEM_TRUST_DECODE: "true" });
    const res = await handleRequest(
      h.ctx,
      redeem(h.key, { signed_transaction: unverifiedJws("Xcode", "tx-lab") }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { verified: string; applied: boolean };
    expect(body).toMatchObject({ verified: "trust_decode", applied: true });
    expect((await h.store.getAccount("acct_1"))?.credit_micro_usd).toBe(5_000_000);
  });

  it("still refuses an unverified Production JWS when the lab flags are set", async () => {
    const h = await setup({
      STORE_REDEEM_TRUST_DECODE: "true",
      STORE_REDEEM_ALLOW_SANDBOX_TRUST: "true",
    });
    const res = await handleRequest(
      h.ctx,
      redeem(h.key, { signed_transaction: unverifiedJws("Production", "tx-prod") }),
    );
    expect(res.status).toBe(400);
    expect((await h.store.getAccount("acct_1"))?.credit_micro_usd).toBe(0);
  });

  it("accepts an unverified Sandbox JWS only with STORE_REDEEM_ALLOW_SANDBOX_TRUST=true", async () => {
    const off = await setup();
    const refused = await handleRequest(
      off.ctx,
      redeem(off.key, { signed_transaction: unverifiedJws("Sandbox", "tx-sb") }),
    );
    expect(refused.status).toBe(400);
    const on = await setup({ STORE_REDEEM_ALLOW_SANDBOX_TRUST: "true" });
    const ok = await handleRequest(
      on.ctx,
      redeem(on.key, { signed_transaction: unverifiedJws("Sandbox", "tx-sb") }),
    );
    expect(ok.status).toBe(200);
  });

  it("rate limits redeem per account", async () => {
    const h = await setup();
    for (let i = 0; i < REDEEM_LIMIT; i++) {
      const res = await handleRequest(
        h.ctx,
        redeem(h.key, { signed_transaction: unverifiedJws("Sandbox", `tx-${i}`) }),
      );
      expect(res.status).toBe(400);
    }
    const limited = await handleRequest(
      h.ctx,
      redeem(h.key, { signed_transaction: unverifiedJws("Sandbox", "tx-over") }),
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });
});
