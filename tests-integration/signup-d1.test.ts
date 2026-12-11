// The web signup door's SQL (migration 0014, store-d1.ts) against real D1 in workerd, migrations applied.
//
// WHY HERE: the node suite drives the routes against FakeStore, and a fake encodes my reading of the SQL.
// This file runs the statements the store actually sends: the atomic batch that creates an account with
// its subject row, the duplicate subject that must write NOTHING, revoke-others inside the same batch, the
// close that unlinks, and the conditional budget UPDATE with its give-back.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { d1Store } from "../src/store-d1";
import type { NewClient } from "../src/store";

const store = d1Store(env.DB);

function client(accountId: string, n: number): NewClient {
  return { id: `cli_${accountId}_${n}`, account_id: accountId, key_id: `${accountId.replace(/\D/g, "")}${n}`.padStart(16, "0"), secret_hash: "h".repeat(64), label: "alex", platform: "web" };
}

async function count(table: string, where = "1=1"): Promise<number> {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<{ n: number }>();
  return r?.n ?? -1;
}

const SUBJECT = { provider: "playground", subject_hash: "a".repeat(64), hmac_version: "v1", trial_reason: "trials_paused" };

beforeEach(async () => {
  for (const t of ["clients", "credit_grants", "accounts", "signup_subjects", "signup_credentials", "signup_budget"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
});

describe("createSignupAccount", () => {
  it("writes the account, the subject, the client and no grant in one batch", async () => {
    await store.createSignupAccount({ account_id: "acct_1", plan_id: "dev", door: "web", client: client("acct_1", 1), subject: SUBJECT, trial: null });
    expect(await store.getAccount("acct_1")).toMatchObject({ door: "web", closed_at: null, credit_micro_usd: 0 });
    expect(await store.getSignupSubject("playground", [SUBJECT.subject_hash])).toMatchObject({
      account_id: "acct_1", hmac_version: "v1", trial_granted: 0, trial_reason: "trials_paused", closed_on: null,
    });
    expect(await count("clients")).toBe(1);
    expect(await count("credit_grants")).toBe(0);
  });

  it("writes the trial grant and the credit together", async () => {
    await store.createSignupAccount({
      account_id: "acct_1", plan_id: "dev", door: "web", client: client("acct_1", 1), subject: SUBJECT,
      trial: { grant_id: "grant_1", micro_usd: 250000, idempotency_key: `trial:${SUBJECT.subject_hash}` },
    });
    expect((await store.getAccount("acct_1"))?.credit_micro_usd).toBe(250000);
    expect(await count("credit_grants", `idempotency_key = 'trial:${SUBJECT.subject_hash}'`)).toBe(1);
    expect(await store.getSignupSubject("playground", [SUBJECT.subject_hash])).toMatchObject({ trial_granted: 1, trial_reason: null });
  });

  it("a duplicate subject throws and writes NOTHING, not even the account", async () => {
    await store.createSignupAccount({ account_id: "acct_1", plan_id: "dev", door: "web", client: client("acct_1", 1), subject: SUBJECT, trial: null });
    await expect(
      store.createSignupAccount({ account_id: "acct_2", plan_id: "dev", door: "web", client: client("acct_2", 1), subject: SUBJECT, trial: null }),
    ).rejects.toThrow();
    expect(await store.getAccount("acct_2")).toBeNull();
    expect(await count("accounts", "id = 'acct_2'")).toBe(0);
    expect(await count("clients", "account_id = 'acct_2'")).toBe(0);
  });

  it("finds a subject by any of several hashes, and none when none match", async () => {
    await store.createSignupAccount({ account_id: "acct_1", plan_id: "dev", door: "web", client: client("acct_1", 1), subject: SUBJECT, trial: null });
    expect(await store.getSignupSubject("playground", ["b".repeat(64), SUBJECT.subject_hash])).not.toBeNull();
    expect(await store.getSignupSubject("playground", ["b".repeat(64)])).toBeNull();
    expect(await store.getSignupSubject("apple", [SUBJECT.subject_hash])).toBeNull();
    expect(await store.getSignupSubject("playground", [])).toBeNull();
  });
});

describe("addSignupKey", () => {
  beforeEach(async () => {
    await store.createSignupAccount({ account_id: "acct_1", plan_id: "dev", door: "web", client: client("acct_1", 1), subject: SUBJECT, trial: null });
  });

  it("revokes every other live key in the same batch as the new one (D9)", async () => {
    await store.addSignupKey({ account_id: "acct_1", provider: "playground", subject_hash: SUBJECT.subject_hash, client: client("acct_1", 2), revoke_others: true, trial: null, trial_reason: "trials_paused" });
    await store.addSignupKey({ account_id: "acct_1", provider: "playground", subject_hash: SUBJECT.subject_hash, client: client("acct_1", 3), revoke_others: true, trial: null, trial_reason: "trials_paused" });
    expect(await count("clients", "account_id = 'acct_1' AND revoked_at IS NULL")).toBe(1);
    expect(await count("clients", "id = 'cli_acct_1_3' AND revoked_at IS NULL")).toBe(1);
  });

  it("does not touch another account's keys", async () => {
    await store.createSignupAccount({ account_id: "acct_2", plan_id: "dev", door: "web", client: client("acct_2", 1), subject: { ...SUBJECT, subject_hash: "c".repeat(64) }, trial: null });
    await store.addSignupKey({ account_id: "acct_1", provider: "playground", subject_hash: SUBJECT.subject_hash, client: client("acct_1", 2), revoke_others: true, trial: null, trial_reason: null });
    expect(await count("clients", "account_id = 'acct_2' AND revoked_at IS NULL")).toBe(1);
  });

  it("the Later grant writes the grant, the credit and the subject mark together, once", async () => {
    const trial = { grant_id: "grant_9", micro_usd: 250000, idempotency_key: `trial:${SUBJECT.subject_hash}` };
    await store.addSignupKey({ account_id: "acct_1", provider: "playground", subject_hash: SUBJECT.subject_hash, client: client("acct_1", 2), revoke_others: true, trial, trial_reason: null });
    expect((await store.getAccount("acct_1"))?.credit_micro_usd).toBe(250000);
    expect(await store.getSignupSubject("playground", [SUBJECT.subject_hash])).toMatchObject({ trial_granted: 1, trial_reason: null });
    // A second attempt trips the unique idempotency key and rolls the WHOLE batch back: no key, no credit.
    await expect(
      store.addSignupKey({ account_id: "acct_1", provider: "playground", subject_hash: SUBJECT.subject_hash, client: client("acct_1", 3), revoke_others: true, trial: { ...trial, grant_id: "grant_10" }, trial_reason: null }),
    ).rejects.toThrow();
    expect((await store.getAccount("acct_1"))?.credit_micro_usd).toBe(250000);
    expect(await count("clients", "id = 'cli_acct_1_3'")).toBe(0);
  });

  it("records a refusal reason on a subject with no trial, and never overwrites a granted one", async () => {
    await store.addSignupKey({ account_id: "acct_1", provider: "playground", subject_hash: SUBJECT.subject_hash, client: client("acct_1", 2), revoke_others: true, trial: null, trial_reason: "budget_exhausted" });
    expect((await store.getSignupSubject("playground", [SUBJECT.subject_hash]))?.trial_reason).toBe("budget_exhausted");
    await env.DB.prepare(`UPDATE signup_subjects SET trial_granted = 1, trial_reason = NULL`).run();
    await store.addSignupKey({ account_id: "acct_1", provider: "playground", subject_hash: SUBJECT.subject_hash, client: client("acct_1", 3), revoke_others: true, trial: null, trial_reason: "subject_already_used" });
    expect((await store.getSignupSubject("playground", [SUBJECT.subject_hash]))?.trial_reason).toBeNull();
  });
});

describe("closeSignupAccount", () => {
  beforeEach(async () => {
    await store.createSignupAccount({ account_id: "acct_1", plan_id: "dev", door: "web", client: client("acct_1", 1), subject: SUBJECT, trial: null });
    await store.addSignupKey({ account_id: "acct_1", provider: "playground", subject_hash: SUBJECT.subject_hash, client: client("acct_1", 2), revoke_others: false, trial: null, trial_reason: null });
  });

  it("revokes every key, closes the account, clears labels and unlinks the subject, once", async () => {
    const args = { provider: "playground", subject_hash: SUBJECT.subject_hash, account_id: "acct_1", day: "2026-12-11" };
    expect(await store.closeSignupAccount(args)).toBe(true);
    expect(await count("clients", "account_id = 'acct_1' AND revoked_at IS NULL")).toBe(0);
    expect(await count("clients", "account_id = 'acct_1' AND (label IS NOT NULL OR platform IS NOT NULL)")).toBe(0);
    expect(await store.getAccount("acct_1")).toMatchObject({ label: null });
    expect((await store.getAccount("acct_1"))?.closed_at).not.toBeNull();
    expect(await store.getSignupSubject("playground", [SUBJECT.subject_hash])).toMatchObject({ account_id: null, closed_on: "2026-12-11" });
    // The second close reports false: the unlink is the guard.
    expect(await store.closeSignupAccount(args)).toBe(false);
  });
});

describe("the playground credential rows", () => {
  it("creates, reads, stamps and revokes once", async () => {
    await store.createSignupCredential({ id: "0123456789abcdef", secret_hash: "s".repeat(64), label: "prod" });
    expect(await store.getSignupCredential("0123456789abcdef")).toMatchObject({ door: "web", revoked_at: null, last_used_at: null });
    await store.touchSignupCredential("0123456789abcdef");
    expect((await store.getSignupCredential("0123456789abcdef"))?.last_used_at).not.toBeNull();
    expect(await store.revokeSignupCredential("0123456789abcdef")).toBe(true);
    expect(await store.revokeSignupCredential("0123456789abcdef")).toBe(false);
    expect((await store.listSignupCredentials()).map((r) => r.id)).toEqual(["0123456789abcdef"]);
  });
});

describe("the daily budget claim", () => {
  const day = "2026-12-11";
  const door = (micro: number, max: number) => ({ scope: "door:web", micro_usd: micro, max_micro_usd: max, grants: 1, max_grants: null });
  const total = (micro: number, max: number) => ({ scope: "total", micro_usd: micro, max_micro_usd: max, grants: 1, max_grants: null });
  const cred = (max: number) => ({ scope: "cred:abc", micro_usd: 0, max_micro_usd: null, grants: 1, max_grants: max });

  it("claims up to the cap and refuses the claim that would pass it, naming the scope", async () => {
    expect(await store.claimSignupBudget(day, [door(250000, 500000), total(250000, 1000000)])).toEqual({ ok: true });
    expect(await store.claimSignupBudget(day, [door(250000, 500000), total(250000, 1000000)])).toEqual({ ok: true });
    expect(await store.claimSignupBudget(day, [door(250000, 500000), total(250000, 1000000)])).toEqual({ ok: false, scope: "door:web" });
    expect(await store.readSignupBudget(day, ["door:web", "total"])).toEqual({
      "door:web": { micro_usd: 500000, grants: 2 },
      total: { micro_usd: 500000, grants: 2 },
    });
  });

  it("gives back the scopes that were written when a later scope refuses", async () => {
    expect(await store.claimSignupBudget(day, [door(250000, 500000), total(250000, 100000)])).toEqual({ ok: false, scope: "total" });
    expect(await store.readSignupBudget(day, ["door:web", "total"])).toEqual({
      "door:web": { micro_usd: 0, grants: 0 },
      total: { micro_usd: 0, grants: 0 },
    });
  });

  it("applies the grant-count cap, a cap of 0 refuses everything, and a new day starts clean", async () => {
    expect(await store.claimSignupBudget(day, [cred(1)])).toEqual({ ok: true });
    expect(await store.claimSignupBudget(day, [cred(1)])).toEqual({ ok: false, scope: "cred:abc" });
    expect(await store.claimSignupBudget(day, [door(1, 0)])).toEqual({ ok: false, scope: "door:web" });
    expect(await store.claimSignupBudget("2026-12-12", [cred(1)])).toEqual({ ok: true });
  });

  it("concurrent claims for the last slot: exactly one wins", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => store.claimSignupBudget(day, [door(250000, 250000)])));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await store.readSignupBudget(day, ["door:web"]))["door:web"].micro_usd).toBe(250000);
  });
});
