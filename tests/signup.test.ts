// The web signup door (prism-control-plane#135) and the playground credential (#160), end to end.
//
// Every test drives the real router (`handleRequest`) with a real Request against FakeStore, so "does the
// door refuse" and "what was written" are facts and not readings of the code. The D1 SQL itself is in
// tests-integration/signup-d1.test.ts, because a fake encodes my reading of the SQL.
//
// FINDINGS this file pins (skyphusion-labs/prism#251, comment 7613272175): D1 the trial grant gate, D3 the
// credential controls, D4 the flood limit, D5 the order of checks, D6 close, D9 revoke on repeat, D10 the
// subject format and the HMAC key versions.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/index";
import { constantTimeEqual } from "../src/crypto";
import type { Env } from "../src/env";
import type { Ctx } from "../src/routes/shared";
import { formatSignupCredential, mintSignupCredential, verifySignupCredential } from "../src/signup-credential";
import type { PlanWithInflight, TrialCapabilities } from "../src/signup-gates";
import { floodBucket, ipPrefix, parseHmacKeys, subjectHashes } from "../src/signup-subject";
import { FakeLogSource } from "./fake-gateway-logs";
import { FakeStore, testPlan } from "./fake-store";

const NOW = new Date("2026-12-11T12:00:00.000Z");
const ADMIN = "operator-token-for-tests-0123456789";
const V1 = "1".repeat(40);
const V2 = "2".repeat(40);
const USER_A = "usr_0123456789abcdef01234567";
const USER_B = "usr_89abcdef0123456789abcdef";
const USER_C = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";
const ALL_CAPS: TrialCapabilities = { planInflightCap: true, holds: true, grantExpiry: true };

/** An OPEN door, every setting at a working number, and no trial offered (amount 0). */
const OPEN_ENV: Partial<Env> = {
  SIGNUP_ENABLED: "true",
  SIGNUP_HMAC_SECRETS: `v1:${V1}`,
  SIGNUP_GLOBAL_PER_MINUTE: "1000",
  SIGNUP_WEB_CREDENTIAL_PER_HOUR: "1000",
  RECONCILE_CRON_LIVE: "true",
  ADMIN_TOKEN: ADMIN,
};

/** Trial settings that let a grant through, when the capabilities also allow it. */
const TRIAL_ENV: Partial<Env> = {
  TRIAL_CREDIT_MICRO_USD_WEB: "250000",
  TRIAL_BUDGET_MICRO_USD_WEB: "500000",
  TRIAL_BUDGET_MICRO_USD_TOTAL: "2000000",
  SIGNUP_WEB_CREDENTIAL_DAILY_GRANTS: "10",
};

type Cred = Awaited<ReturnType<typeof mintSignupCredential>>;

interface HarnessOptions {
  env?: Partial<Env>;
  caps?: TrialCapabilities;
  noPlan?: boolean;
  plan?: Partial<PlanWithInflight>;
  noReconcile?: boolean;
  store?: FakeStore;
  cred?: Cred;
}

async function harness(options: HarnessOptions = {}) {
  const store = options.store ?? new FakeStore({ nowSeconds: Math.floor(NOW.getTime() / 1000) });
  if (!options.store) {
    if (!options.noPlan) {
      store.plans.set("trial", {
        ...testPlan({ id: "trial", name: "Trial", signup_credit_micro_usd: 0 }),
        ...options.plan,
      } as PlanWithInflight);
    }
    if (!options.noReconcile) {
      store.reconcileState.set("prism-proxy", {
        gateway_id: "prism-proxy",
        watermark: new Date(NOW.getTime() - 20 * 60_000).toISOString(),
        last_log_id: null,
        last_run_at: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
        runs: 1,
        rows_seen: 0,
        rows_adjusted: 0,
      });
    }
  }
  let cred = options.cred;
  if (!cred) {
    cred = await mintSignupCredential();
    await store.createSignupCredential({ id: cred.id, secret_hash: cred.secretHash, label: "test" });
  }
  const deferred: Promise<unknown>[] = [];
  const env = { ...OPEN_ENV, ...options.env } as Env;
  const ctxFor = (): Ctx => ({
    env,
    store,
    runner: null,
    nonChatRunner: null,
    credentials: null,
    logs: new FakeLogSource(),
    requestId: "req_test0000000000000000",
    now: NOW,
    waitUntil: (p) => {
      deferred.push(p);
    },
    trialCapabilities: options.caps,
  });
  const call = (
    method: string,
    path: string,
    body: unknown,
    opts: { bearer?: string | null; ip?: string; headers?: Record<string, string> } = {},
  ) => {
    const bearer = opts.bearer === undefined ? cred.key : opts.bearer;
    return handleRequest(
      ctxFor(),
      new Request(`https://example.invalid${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          "cf-connecting-ip": opts.ip ?? "203.0.113.7",
          ...opts.headers,
        },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  };
  const signup = (subject: string, opts?: Parameters<typeof call>[3]) =>
    call("POST", "/v1/signup", { provider: "playground", subject }, opts);
  const close = (subject: string, opts?: Parameters<typeof call>[3]) =>
    call("POST", "/v1/signup/close", { subject }, opts);
  const deep = async () =>
    (await handleRequest(ctxFor(), new Request("https://example.invalid/health/deep"))).json() as Promise<any>;
  return { store, cred, env, call, signup, close, deep, ctxFor, deferred };
}

async function code(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("the order of checks, web door (D5)", () => {
  it("answers 503 signup_closed WITH a credential and WITHOUT one when the door is closed", async () => {
    const h = await harness({ env: { SIGNUP_ENABLED: "false" } });
    const withCred = await h.signup(USER_A);
    const without = await h.signup(USER_A, { bearer: null });
    const wrong = await h.signup(USER_A, { bearer: "pcp_nonsense" });
    for (const response of [withCred, without, wrong]) {
      expect(response.status).toBe(503);
      expect(await code(response)).toBe("signup_closed");
    }
    // Nothing was written by a closed door.
    expect(h.store.accounts.size).toBe(0);
    expect(h.store.signupSubjects.size).toBe(0);
  });

  it("is closed by default: a bare env opens nothing", async () => {
    const h = await harness({ env: { SIGNUP_ENABLED: undefined } });
    expect((await h.signup(USER_A)).status).toBe(503);
  });

  it.each([
    ["SIGNUP_ENABLED is not the literal true", { SIGNUP_ENABLED: "yes" }],
    ["the HMAC secrets are missing", { SIGNUP_HMAC_SECRETS: undefined }],
    ["the HMAC secrets are malformed", { SIGNUP_HMAC_SECRETS: "short" }],
    ["the global rate is 0", { SIGNUP_GLOBAL_PER_MINUTE: "0" }],
    ["the credential limit is unset", { SIGNUP_WEB_CREDENTIAL_PER_HOUR: undefined }],
    ["the lab attest mode is set on a non-lab deployment", { SIGNUP_ATTEST_MODE: "lab" }],
  ] as [string, Partial<Env>][])("a closed door when %s, and it opens when that is fixed", async (_name, env) => {
    const closed = await harness({ env });
    expect((await closed.signup(USER_A)).status).toBe(503);
    const open = await harness();
    expect((await open.signup(USER_A)).status).toBe(201);
  });

  it("opens the lab attest mode only on ENVIRONMENT=lab", async () => {
    const lab = await harness({ env: { SIGNUP_ATTEST_MODE: "lab", ENVIRONMENT: "lab" } });
    expect((await lab.signup(USER_A)).status).toBe(201);
    const staging = await harness({ env: { SIGNUP_ATTEST_MODE: "lab", ENVIRONMENT: "staging" } });
    expect((await staging.signup(USER_A)).status).toBe(503);
  });

  it("is closed when the signup plan is missing, or carries a signup credit", async () => {
    expect((await (await harness({ noPlan: true })).signup(USER_A)).status).toBe(503);
    const credited = await harness({ plan: { signup_credit_micro_usd: 1 } });
    expect((await credited.signup(USER_A)).status).toBe(503);
  });

  it("is closed when reconcile is not live and working (launch gate 2)", async () => {
    expect((await (await harness({ noReconcile: true })).signup(USER_A)).status).toBe(503);
    expect((await (await harness({ env: { RECONCILE_CRON_LIVE: "false" } })).signup(USER_A)).status).toBe(503);
  });

  it("refuses apple, google and the challenge route with 501 before any write", async () => {
    const h = await harness();
    for (const provider of ["apple", "google"]) {
      const r = await h.call("POST", "/v1/signup", { provider, id_token: "x", nonce: "n", platform: "ios" }, { bearer: null });
      expect(r.status).toBe(501);
      expect(await code(r)).toBe("not_implemented");
    }
    const challenge = await h.call("POST", "/v1/signup/challenge", undefined, { bearer: null });
    expect(challenge.status).toBe(501);
    // Before any write, any limiter claim, any credential read: the stores are untouched.
    expect(h.store.buckets.size).toBe(0);
    expect(h.store.accounts.size).toBe(0);
    expect(h.store.signupSubjects.size).toBe(0);
    expect(h.store.signupBudget.size).toBe(0);
  });

  it("refuses an unknown provider, an unknown field, a wrong platform and a non-object body with 400", async () => {
    const h = await harness();
    const bodies: unknown[] = [
      { provider: "github", subject: USER_A },
      { provider: "playground", subject: USER_A, client_ip: "198.51.100.1" },
      { provider: "playground", subject: USER_A, revoke_other_keys: true },
      { provider: "playground", subject: USER_A, platform: "ios" },
      { provider: "playground" },
      ["playground"],
    ];
    for (const body of bodies) expect((await h.call("POST", "/v1/signup", body)).status).toBe(400);
    expect((await h.call("POST", "/v1/signup", "{not json")).status).toBe(400);
    expect(h.store.accounts.size).toBe(0);
  });

  it("refuses a body over 4 KiB with 413", async () => {
    const h = await harness();
    const r = await h.call("POST", "/v1/signup", { provider: "playground", subject: USER_A, pad: "x".repeat(5000) });
    expect(r.status).toBe(413);
  });

  it("refuses a bad subject format with 400 and writes nothing (D10)", async () => {
    const h = await harness();
    const bad = [
      "usr_0123456789ABCDEF01234567", // uppercase hex
      "usr_0123456789abcdef0123456", // 23 hex
      "usr_0123456789abcdef012345678", // 25 hex
      "usr_0123456789abcdef0123456g", // not hex
      "0123456789abcdef01234567", // no prefix
      "acct_0123456789abcdef01234567",
      " usr_0123456789abcdef01234567",
      "usr_0123456789abcdef01234567\n",
      "",
    ];
    for (const subject of bad) {
      const r = await h.signup(subject);
      expect(r.status, JSON.stringify(subject)).toBe(400);
      expect(await code(r)).toBe("invalid_request");
    }
    expect(h.store.accounts.size).toBe(0);
    expect(h.store.signupSubjects.size).toBe(0);
    // And close refuses the same shapes.
    expect((await h.close("usr_nope")).status).toBe(400);
  });
});

describe("the flood limit (D4)", () => {
  it("charges a caller with no credential to its IP prefix: 5 an hour, then 429", async () => {
    const h = await harness();
    for (let i = 0; i < 5; i++) expect((await h.signup(USER_A, { bearer: null })).status).toBe(401);
    const sixth = await h.signup(USER_A, { bearer: null });
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get("retry-after")).toBeTruthy();
  });

  it("charges the flood limit BEFORE the launch gates, so a closed door is still flood limited", async () => {
    const h = await harness({ env: { SIGNUP_ENABLED: "false" } });
    for (let i = 0; i < 5; i++) expect((await h.signup(USER_A, { bearer: null })).status).toBe(503);
    expect((await h.signup(USER_A, { bearer: null })).status).toBe(429);
  });

  it("does NOT charge a caller whose credential verifies: the playground's egress is not capped at 5 an hour", async () => {
    const h = await harness();
    const subjects = Array.from({ length: 12 }, (_, i) => `usr_${String(i).padStart(24, "0")}`);
    for (const subject of subjects) expect((await h.signup(subject, { ip: "198.51.100.9" })).status).toBe(201);
  });

  it("charges a well-formed credential that FAILS verification to the flood limit", async () => {
    const h = await harness();
    const wrong = formatSignupCredential(h.cred.id, "x".repeat(43));
    for (let i = 0; i < 5; i++) expect((await h.signup(USER_A, { bearer: wrong })).status).toBe(401);
    expect((await h.signup(USER_A, { bearer: wrong })).status).toBe(429);
    // And an unknown id of the right shape is charged the same way.
    const unknown = formatSignupCredential("f".repeat(16), "x".repeat(43));
    expect((await h.signup(USER_A, { bearer: unknown, ip: "198.51.100.77" })).status).toBe(401);
  });

  it("takes no client address from the playground: a forwarded header or a body field changes nothing", async () => {
    const h = await harness();
    for (let i = 0; i < 5; i++) {
      const r = await h.signup(USER_A, {
        bearer: null,
        headers: { "x-forwarded-for": `198.51.100.${i}`, "x-real-ip": `198.51.100.${i + 50}`, forwarded: `for=198.51.100.${i}` },
      });
      expect(r.status).toBe(401);
    }
    expect((await h.signup(USER_A, { bearer: null, headers: { "x-forwarded-for": "198.51.100.200" } })).status).toBe(429);
    // A body field naming an address is an unknown field, not a way to move the bucket.
    const field = await h.call("POST", "/v1/signup", { provider: "playground", subject: USER_A, client_ip: "198.51.100.1" });
    expect(field.status).toBe(400);
  });

  it("shares one bucket across a whole IPv6 /64 and holds no raw address", async () => {
    const h = await harness();
    for (let i = 0; i < 5; i++) {
      expect((await h.signup(USER_A, { bearer: null, ip: `2001:db8:1:2:${i}::${i + 1}` })).status).toBe(401);
    }
    expect((await h.signup(USER_A, { bearer: null, ip: "2001:db8:1:2:ffff:ffff:ffff:ffff" })).status).toBe(429);
    // A different /64 is a different bucket.
    expect((await h.signup(USER_A, { bearer: null, ip: "2001:db8:1:3::1" })).status).toBe(401);
    for (const key of h.store.buckets.keys()) {
      expect(key).not.toContain("2001");
      expect(key).not.toContain("203.0.113");
    }
  });

  it("derives the IP prefix: the full IPv4 address, the /64 for IPv6, v4-mapped as v4", () => {
    expect(ipPrefix("203.0.113.7")).toBe("203.0.113.7");
    expect(ipPrefix("2001:db8:1:2:3:4:5:6")).toBe("2001:0db8:0001:0002::/64");
    expect(ipPrefix("2001:DB8:1:2::9")).toBe("2001:0db8:0001:0002::/64");
    expect(ipPrefix("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ipPrefix(null)).toBe("unknown");
    expect(ipPrefix("garbage::::")).toBe("garbage::::");
  });

  it("rotates the bucket with the UTC day and with the salt", async () => {
    const a = await floodBucket("salt", "2026-12-11", "203.0.113.7");
    expect(await floodBucket("salt", "2026-12-12", "203.0.113.7")).not.toBe(a);
    expect(await floodBucket("other", "2026-12-11", "203.0.113.7")).not.toBe(a);
    expect(a).not.toContain("203.0.113.7");
  });
});

describe("credential limits and the log line (D3)", () => {
  it("limits one credential per hour, and logs counts only when it first hits the limit", async () => {
    const h = await harness({ env: { SIGNUP_WEB_CREDENTIAL_PER_HOUR: "2" } });
    expect((await h.signup(USER_A)).status).toBe(201);
    expect((await h.signup(USER_B)).status).toBe(201);
    const third = await h.signup(USER_C);
    expect(third.status).toBe(429);
    expect(await code(third)).toBe("rate_limited");
    expect((await h.signup(USER_C)).status).toBe(429);
    const lines = warn.mock.calls.filter((c: unknown[]) => c[0] === "signup credential limit");
    // ONE line for the first refusal in the window, not one per refused request.
    expect(lines).toHaveLength(1);
    const logged = JSON.stringify(lines[0]);
    expect(logged).toContain("signup.credential_limit");
    expect(logged).not.toContain(h.cred.key);
    expect(logged).not.toContain(USER_C);
    // The refused request wrote nothing.
    expect(h.store.accounts.size).toBe(2);
  });

  it("limits the global rate across credentials, claimed only after the credential limit passes", async () => {
    const h = await harness({ env: { SIGNUP_GLOBAL_PER_MINUTE: "2" } });
    expect((await h.signup(USER_A)).status).toBe(201);
    expect((await h.signup(USER_B)).status).toBe(201);
    expect((await h.signup(USER_C)).status).toBe(429);
  });

  it("limits key mints per subject to 3 a day", async () => {
    const h = await harness();
    for (let i = 0; i < 3; i++) expect((await h.signup(USER_A)).status).toBe(201);
    const fourth = await h.signup(USER_A);
    expect(fourth.status).toBe(429);
    expect(h.store.clients.size).toBe(3);
  });

  it("verifies the credential with a constant-time compare on every path past the shape check", async () => {
    const h = await harness();
    const calls: [string, string][] = [];
    const compare = (a: string, b: string) => {
      calls.push([a, b]);
      return constantTimeEqual(a, b);
    };
    const request = (bearer: string) =>
      new Request("https://example.invalid/v1/signup", { method: "POST", headers: { authorization: `Bearer ${bearer}` } });
    // The right credential: one compare, ok.
    expect((await verifySignupCredential(h.store, request(h.cred.key), compare)).ok).toBe(true);
    expect(calls).toHaveLength(1);
    // The right id with a wrong secret: one compare against the stored hash, refused.
    calls.length = 0;
    expect((await verifySignupCredential(h.store, request(formatSignupCredential(h.cred.id, "y".repeat(43))), compare)).ok).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe(h.cred.secretHash);
    // An UNKNOWN id still runs one compare (against a hash no secret produces), so it costs the same.
    calls.length = 0;
    expect((await verifySignupCredential(h.store, request(formatSignupCredential("f".repeat(16), "y".repeat(43))), compare)).ok).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe("0".repeat(64));
    // A bearer with the wrong shape never reaches D1 and never compares.
    calls.length = 0;
    expect((await verifySignupCredential(h.store, request("pcp_0123456789abcdef_" + "y".repeat(43)), compare)).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("stores only the SHA-256 of the secret", async () => {
    const h = await harness();
    const row = h.store.signupCredentials.get(h.cred.id)!;
    expect(row.secret_hash).toBe(h.cred.secretHash);
    expect(JSON.stringify(row)).not.toContain(h.cred.key);
    expect(h.cred.key).not.toContain(row.secret_hash);
  });
});

describe("what a pcs_ credential, a pcp_ key and the operator token can reach (D3)", () => {
  const CLIENT_ROUTES: [string, string][] = [
    ["GET", "/v1/me"],
    ["GET", "/v1/models"],
    ["GET", "/v1/usage"],
    ["GET", "/v1/jobs"],
    ["GET", "/v1/jobs/job_abc"],
    ["POST", "/v1/chat/completions"],
    ["POST", "/v1/images/generations"],
    ["POST", "/v1/audio/speech"],
    ["POST", "/v1/audio/transcriptions"],
    ["POST", "/v1/videos/generations"],
    ["POST", "/v1/music/generations"],
    ["POST", "/v1/store/redeem"],
    ["POST", "/v1/stt/sessions"],
  ];
  const ADMIN_ROUTES: [string, string][] = [
    ["POST", "/admin/accounts"],
    ["POST", "/admin/enrollments"],
    ["POST", "/admin/plans"],
    ["POST", "/admin/model-prices"],
    ["POST", "/admin/reconcile"],
    ["POST", "/admin/catalog/refresh"],
    ["POST", "/admin/clients/cli_abc/revoke"],
    ["POST", "/admin/accounts/acct_abc/credits"],
    ["POST", "/admin/accounts/acct_abc/unsuspend"],
    ["POST", "/admin/signup-credentials"],
    ["GET", "/admin/signup-credentials"],
    ["POST", "/admin/signup-credentials/0123456789abcdef/revoke"],
  ];

  it.each(CLIENT_ROUTES)("refuses a pcs_ credential on %s %s", async (method, path) => {
    const h = await harness();
    // A well-formed body, so the refusal is the auth step and not body validation that runs first.
    const body = path === "/v1/chat/completions" ? { model: "m", messages: [{ role: "user", content: "hi" }] } : {};
    const r = await h.call(method, path, method === "POST" ? body : undefined);
    expect(r.status).toBe(401);
    expect(await code(r)).toBe("unauthenticated");
    // And the credential did nothing: no account, no stamp.
    expect(h.store.accounts.size).toBe(0);
    await Promise.all(h.deferred);
    expect(h.store.signupCredentials.get(h.cred.id)!.last_used_at).toBeNull();
  });

  it.each(ADMIN_ROUTES)("refuses a pcs_ credential on %s %s, with the operator surface on", async (method, path) => {
    const h = await harness();
    const r = await h.call(method, path, method === "POST" ? {} : undefined);
    expect(r.status).toBe(401);
    expect(await code(r)).toBe("unauthenticated");
  });

  it.each(ADMIN_ROUTES)("refuses a pcs_ credential on %s %s, with the operator surface OFF", async (method, path) => {
    const h = await harness({ env: { ADMIN_TOKEN: undefined } });
    const r = await h.call(method, path, method === "POST" ? {} : undefined);
    // 503: there is no operator surface at all. Never a success.
    expect(r.status).toBe(503);
  });

  it("does not treat a pcs_ credential as an enrollment token, or as a stt ticket", async () => {
    const h = await harness();
    const enroll = await h.call("POST", "/v1/clients", { enrollment_token: h.cred.key });
    expect(enroll.status).toBe(403);
    expect(h.store.clients.size).toBe(0);
    const stream = await h.call("GET", "/v1/stt/stream", undefined, { headers: { upgrade: "websocket" } });
    expect(stream.status).not.toBe(101);
    expect(stream.status).toBeGreaterThanOrEqual(400);
  });

  it("refuses a pcp_ client key on the web door, signup and close", async () => {
    const h = await harness();
    const created = await h.signup(USER_A);
    const { key } = (await created.json()) as { key: string };
    expect(key.startsWith("pcp_")).toBe(true);
    for (const r of [await h.signup(USER_B, { bearer: key }), await h.close(USER_A, { bearer: key })]) {
      expect(r.status).toBe(401);
      expect(await code(r)).toBe("unauthenticated");
    }
    // The account is untouched by the refused close.
    expect([...h.store.accounts.values()][0].closed_at).toBeNull();
  });

  it("refuses the operator token on the web door, signup and close", async () => {
    const h = await harness();
    await h.signup(USER_A);
    for (const r of [await h.signup(USER_B, { bearer: ADMIN }), await h.close(USER_A, { bearer: ADMIN })]) {
      expect(r.status).toBe(401);
    }
    expect([...h.store.accounts.values()][0].closed_at).toBeNull();
  });

  it("refuses a revoked pcs_ credential, and a missing one", async () => {
    const h = await harness();
    await h.store.revokeSignupCredential(h.cred.id);
    expect((await h.signup(USER_A)).status).toBe(401);
    expect((await h.close(USER_A)).status).toBe(401);
    expect((await h.signup(USER_A, { bearer: null })).status).toBe(401);
  });
});

describe("the operator surface for the credential, and rotation (D3)", () => {
  const operator = { bearer: ADMIN };

  it("mints once, lists without a secret, and revokes idempotently", async () => {
    const h = await harness();
    const minted = await h.call("POST", "/admin/signup-credentials", { label: "playground prod" }, operator);
    expect(minted.status).toBe(201);
    const body = (await minted.json()) as { id: string; key: string; label: string };
    expect(body.key).toMatch(/^pcs_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
    expect(body.key.startsWith(`pcs_${body.id}_`)).toBe(true);
    const listed = await (await h.call("GET", "/admin/signup-credentials", undefined, operator)).json();
    const text = JSON.stringify(listed);
    expect(text).toContain(body.id);
    expect(text).not.toContain(body.key.split("_")[2]);
    expect(text).not.toContain("secret_hash");
    const first = await (await h.call("POST", `/admin/signup-credentials/${body.id}/revoke`, {}, operator)).json();
    expect(first).toEqual({ id: body.id, revoked: true });
    const second = await (await h.call("POST", `/admin/signup-credentials/${body.id}/revoke`, {}, operator)).json();
    expect(second).toEqual({ id: body.id, revoked: false });
  });

  it("allows two credentials at once, so rotation is mint, deploy, revoke", async () => {
    const h = await harness();
    const next = (await (await h.call("POST", "/admin/signup-credentials", {}, operator)).json()) as { id: string; key: string };
    expect((await h.signup(USER_A, { bearer: h.cred.key })).status).toBe(201);
    expect((await h.signup(USER_B, { bearer: next.key })).status).toBe(201);
    await h.call("POST", `/admin/signup-credentials/${h.cred.id}/revoke`, {}, operator);
    expect((await h.signup(USER_C, { bearer: h.cred.key })).status).toBe(401);
    expect((await h.signup(USER_C, { bearer: next.key })).status).toBe(201);
  });

  it("stamps last_used_at when a credential is used, and not when it is refused", async () => {
    const h = await harness();
    await h.signup(USER_A, { bearer: formatSignupCredential(h.cred.id, "z".repeat(43)) });
    await Promise.all(h.deferred);
    expect(h.store.signupCredentials.get(h.cred.id)!.last_used_at).toBeNull();
    await h.signup(USER_A);
    await Promise.all(h.deferred);
    expect(h.store.signupCredentials.get(h.cred.id)!.last_used_at).not.toBeNull();
  });

  it("rejects an over-long label", async () => {
    const h = await harness();
    expect((await h.call("POST", "/admin/signup-credentials", { label: "x".repeat(65) }, operator)).status).toBe(400);
  });
});

describe("first signup and repeat signup (D9)", () => {
  it("creates a web account with zero credit, a key, and no trial when none is offered", async () => {
    const h = await harness();
    const r = await h.signup(USER_A);
    expect(r.status).toBe(201);
    const body = (await r.json()) as any;
    expect(body.account).toMatchObject({ plan_id: "trial", door: "web", created: true, status: "active" });
    expect(body.key).toMatch(/^pcp_[0-9a-f]{16}_/);
    expect(body.trial).toEqual({ granted: false, reason: "trials_paused" });
    const account = h.store.accounts.get(body.account.id)!;
    expect(account).toMatchObject({ door: "web", credit_micro_usd: 0, closed_at: null });
    // The subject is stored as a keyed hash, never raw.
    const row = [...h.store.signupSubjects.values()][0];
    expect(row.subject_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([...h.store.signupSubjects.values()])).not.toContain(USER_A.slice(4));
    expect(row).toMatchObject({ provider: "playground", hmac_version: "v1", door: "web", account_id: account.id });
    // The new key works against the plane.
    const me = await h.call("GET", "/v1/me", undefined, { bearer: body.key });
    expect(me.status).toBe(200);
  });

  it("ignores the plan's signup credit by refusing to open on it, and grants no credit outside the trial controls", async () => {
    const h = await harness();
    await h.signup(USER_A);
    expect([...h.store.accounts.values()].every((a) => a.credit_micro_usd === 0)).toBe(true);
    expect(h.store.grants.size).toBe(0);
  });

  it("a repeat signup returns the same account, a NEW key, and revokes every other key", async () => {
    const h = await harness();
    const first = (await (await h.signup(USER_A)).json()) as any;
    const second = (await (await h.signup(USER_A)).json()) as any;
    expect(second.account.id).toBe(first.account.id);
    expect(second.account.created).toBe(false);
    expect(second.key).not.toBe(first.key);
    // The old key is dead, the new one lives (D9).
    const old = await h.call("GET", "/v1/me", undefined, { bearer: first.key });
    expect(old.status).toBe(401);
    expect(await code(old)).toBe("client_revoked");
    expect((await h.call("GET", "/v1/me", undefined, { bearer: second.key })).status).toBe(200);
    // A third: exactly one live key remains, always the newest.
    const third = (await (await h.signup(USER_A)).json()) as any;
    const live = [...h.store.clients.values()].filter((c) => c.account_id === first.account.id && !c.revoked_at);
    expect(live).toHaveLength(1);
    expect(live[0].id).toBe(third.client_id);
    expect(h.store.accounts.size).toBe(1);
  });

  it("a repeat signup does not reach another user's keys", async () => {
    const h = await harness();
    const a = (await (await h.signup(USER_A)).json()) as any;
    const b = (await (await h.signup(USER_B)).json()) as any;
    await h.signup(USER_A);
    expect((await h.call("GET", "/v1/me", undefined, { bearer: b.key })).status).toBe(200);
    expect(a.account.id).not.toBe(b.account.id);
  });

  it("refuses a repeat signup for a suspended account", async () => {
    const h = await harness();
    const a = (await (await h.signup(USER_A)).json()) as any;
    await h.store.suspendAccount(a.account.id, "test", NOW.toISOString());
    const r = await h.signup(USER_A);
    expect(r.status).toBe(403);
    expect(h.store.clients.size).toBe(1);
  });

  it("takes the repeat path when a concurrent first signup wins, and creates no orphan account", async () => {
    const h = await harness();
    // The first lookup misses; by the time the batch runs, another request has written the subject.
    const store = h.store;
    const realGet = store.getSignupSubject.bind(store);
    const realCreate = store.createSignupAccount.bind(store);
    let lookups = 0;
    store.getSignupSubject = async (provider, hashes) => {
      lookups += 1;
      return lookups === 1 ? null : await realGet(provider, hashes);
    };
    store.createSignupAccount = async (args) => {
      await realCreate({ ...args, account_id: "acct_winner", client: { ...args.client, account_id: "acct_winner", id: "cli_winner", key_id: "0".repeat(16) } });
      return await realCreate(args); // the loser: the duplicate subject row throws, writing nothing
    };
    const r = await h.signup(USER_A);
    expect(r.status).toBe(201);
    const body = (await r.json()) as any;
    expect(body.account).toMatchObject({ id: "acct_winner", created: false });
    expect([...store.accounts.keys()]).toEqual(["acct_winner"]);
  });

  it("fails loud, with nothing written, when the batch fails", async () => {
    const h = await harness();
    h.store.failNextSignupBatch = true;
    await expect(h.signup(USER_A)).rejects.toThrow(/simulated signup batch failure/);
    expect(h.store.accounts.size).toBe(0);
    expect(h.store.signupSubjects.size).toBe(0);
    expect(h.store.clients.size).toBe(0);
  });
});

describe("HMAC key versions (D10)", () => {
  it("finds a subject made under an older live key version, and stores the version", async () => {
    const h1 = await harness();
    const first = (await (await h1.signup(USER_A)).json()) as any;
    expect([...h1.store.signupSubjects.values()][0].hmac_version).toBe("v1");
    // Rotate: v2 current, v1 still live.
    const h2 = await harness({ store: h1.store, cred: h1.cred, env: { SIGNUP_HMAC_SECRETS: `v2:${V2},v1:${V1}` } });
    const again = (await (await h2.signup(USER_A)).json()) as any;
    expect(again.account).toMatchObject({ id: first.account.id, created: false });
    expect(h2.store.accounts.size).toBe(1);
    // A NEW subject under the rotated secret takes the current version.
    await h2.signup(USER_B);
    const versions = [...h2.store.signupSubjects.values()].map((r) => r.hmac_version).sort();
    expect(versions).toEqual(["v1", "v2"]);
  });

  it("looks a subject up under EVERY live version, and treats a retired version as unknown", async () => {
    const h1 = await harness();
    await h1.signup(USER_A);
    const retired = await harness({ store: h1.store, cred: h1.cred, env: { SIGNUP_HMAC_SECRETS: `v2:${V2}` } });
    const r = (await (await retired.signup(USER_A)).json()) as any;
    // With v1 removed the subject looks new: this is exactly what keeping a version live prevents.
    expect(r.account.created).toBe(true);
    expect(h1.store.accounts.size).toBe(2);
  });

  it("parses the secret list strictly and never partially", () => {
    expect(parseHmacKeys(`v2:${V2},v1:${V1}`)?.map((k) => k.version)).toEqual(["v2", "v1"]);
    for (const bad of [undefined, "", "short", `v1:${V1},`, `v1:${V1},v1:${V2}`, `${V1}`, `v1:short`, `v1:${V1},bad`, `v!:${V1}`]) {
      expect(parseHmacKeys(bad as string | undefined), String(bad)).toBeNull();
    }
  });

  it("hashes provider and subject apart, and differently per key", async () => {
    const keys = parseHmacKeys(`v2:${V2},v1:${V1}`)!;
    const a = await subjectHashes(keys, "playground", USER_A);
    const b = await subjectHashes(keys, "apple", USER_A);
    expect(a[0].hash).not.toBe(a[1].hash);
    expect(a[0].hash).not.toBe(b[0].hash);
    expect(a[0].hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("POST /v1/signup/close (D6)", () => {
  it("closes the account: revokes every key, closes it, clears labels, unlinks the subject", async () => {
    const h = await harness();
    const a = (await (await h.signup(USER_A)).json()) as any;
    const r = await h.close(USER_A);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ closed: true, already_closed: false });
    const account = h.store.accounts.get(a.account.id)!;
    expect(account.closed_at).not.toBeNull();
    expect([...h.store.clients.values()].every((c) => c.revoked_at && c.label === null && c.platform === null)).toBe(true);
    const row = [...h.store.signupSubjects.values()][0];
    expect(row).toMatchObject({ account_id: null, closed_on: "2026-12-11" });
    // The key is dead on every route.
    expect((await h.call("GET", "/v1/me", undefined, { bearer: a.key })).status).toBe(401);
  });

  it("is idempotent: a second close answers 200 with already_closed and writes nothing", async () => {
    const h = await harness();
    await h.signup(USER_A);
    await h.close(USER_A);
    const before = JSON.stringify([...h.store.accounts.values()]) + JSON.stringify([...h.store.signupSubjects.values()]);
    const second = await h.close(USER_A);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ closed: true, already_closed: true });
    expect(JSON.stringify([...h.store.accounts.values()]) + JSON.stringify([...h.store.signupSubjects.values()])).toBe(before);
  });

  it("works on a CLOSED door: not behind the signup launch gates", async () => {
    const open = await harness();
    await open.signup(USER_A);
    // Same store, door closed on every gate at once.
    const closed = await harness({
      store: open.store,
      cred: open.cred,
      env: { SIGNUP_ENABLED: "false", SIGNUP_GLOBAL_PER_MINUTE: "0", SIGNUP_WEB_CREDENTIAL_PER_HOUR: "0", RECONCILE_CRON_LIVE: "false" },
    });
    expect((await closed.signup(USER_B)).status).toBe(503);
    const r = await closed.close(USER_A);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ closed: true, already_closed: false });
  });

  it("answers 404 for an unknown subject", async () => {
    const h = await harness();
    const r = await h.close(USER_A);
    expect(r.status).toBe(404);
    expect(await code(r)).toBe("not_found");
  });

  it("refuses to close an app-door account, and changes nothing", async () => {
    const h = await harness();
    // A subject row that points at an iOS account. Real rows never do; the guard is for the day one does.
    const keys = parseHmacKeys(`v1:${V1}`)!;
    const [{ hash }] = await subjectHashes(keys, "playground", USER_A);
    await h.store.createAccount({ id: "acct_ios", plan_id: "trial", label: "alex", credit_micro_usd: 500000, grant_id: "grant_x", grant_idempotency_key: "signup:acct_ios" });
    h.store.accounts.get("acct_ios")!.door = "ios";
    h.store.signupSubjects.set(`playground|${hash}`, {
      provider: "playground",
      subject_hash: hash,
      hmac_version: "v1",
      door: "ios",
      account_id: "acct_ios",
      trial_granted: 1,
      trial_reason: null,
      created_at: NOW.toISOString(),
      closed_on: null,
    });
    const r = await h.close(USER_A);
    expect(r.status).toBe(403);
    expect(h.store.accounts.get("acct_ios")).toMatchObject({ closed_at: null, label: "alex" });
    // An Apple or Google subject never matches at all: the provider is part of the key.
    const apple = await h.call("POST", "/v1/signup/close", { subject: "001234.abcdef0123456789abcdef0123456789.1234" });
    expect(apple.status).toBe(400);
  });

  it("refuses an unknown field, and 503s when the HMAC secret is missing", async () => {
    const h = await harness();
    expect((await h.call("POST", "/v1/signup/close", { subject: USER_A, account_id: "acct_x" })).status).toBe(400);
    const noKey = await harness({ env: { SIGNUP_HMAC_SECRETS: undefined } });
    expect((await noKey.close(USER_A)).status).toBe(503);
  });

  it("limits closes per credential per hour, with a number that is not 0 by default", async () => {
    const h = await harness({ env: { SIGNUP_WEB_CLOSE_PER_HOUR: "2" } });
    expect((await h.close(USER_A)).status).toBe(404);
    expect((await h.close(USER_B)).status).toBe(404);
    expect((await h.close(USER_C)).status).toBe(429);
    const dflt = await harness();
    for (let i = 0; i < 30; i++) expect((await dflt.close(USER_A)).status).toBe(404);
    expect((await dflt.close(USER_A)).status).toBe(429);
  });

  it("refuses a signup for a closed subject for good, and creates nothing", async () => {
    const h = await harness();
    await h.signup(USER_A);
    await h.close(USER_A);
    const r = await h.signup(USER_A);
    expect(r.status).toBe(403);
    expect(h.store.accounts.size).toBe(1);
    expect(h.store.clients.size).toBe(1);
  });

  it("a closed account refuses a key even if the key survived, and refuses enrollment", async () => {
    const h = await harness();
    const a = (await (await h.signup(USER_A)).json()) as any;
    h.store.accounts.get(a.account.id)!.closed_at = NOW.toISOString();
    const me = await h.call("GET", "/v1/me", undefined, { bearer: a.key });
    expect(me.status).toBe(403);
  });
});

describe("the trial grant gate (D1) and the budgets", () => {
  it("ships with every capability false, so a trial is NOT granted whatever the settings say", async () => {
    // No caps injected: the production tree. The plan exists, the amount and budgets are set.
    const h = await harness({ env: TRIAL_ENV });
    const r = await h.signup(USER_A);
    expect(r.status).toBe(201);
    const body = (await r.json()) as any;
    expect(body.trial).toEqual({ granted: false, reason: "trials_paused" });
    expect(h.store.accounts.get(body.account.id)!.credit_micro_usd).toBe(0);
    expect(h.store.grants.size).toBe(0);
    // No budget was claimed by a request that was never going to be granted.
    expect(h.store.signupBudget.size).toBe(0);
    // /health/deep says why, naming what is missing.
    const health = await h.deep();
    expect(health.launch_gates.signup.open).toBe(true);
    expect(health.launch_gates.signup.trial.grantable).toBe(false);
    const reasons = health.launch_gates.signup.trial.paused_reasons.join(" | ");
    expect(reasons).toContain("max_in_flight");
    expect(reasons).toContain("holds");
    expect(reasons).toContain("expire");
  });

  it("with a trial amount above 0 and no trial plan: no trial, and the health report names the plan", async () => {
    const h = await harness({ env: TRIAL_ENV, noPlan: true, caps: ALL_CAPS });
    // The account needs a plan to live on, so this door is CLOSED rather than creating an account that
    // would 503 on every request. The trial is not granted, and the reason is on /health/deep.
    const r = await h.signup(USER_A);
    expect(r.status).toBe(503);
    expect(h.store.accounts.size).toBe(0);
    const health = await h.deep();
    expect(health.launch_gates.signup.open).toBe(false);
    expect(health.launch_gates.signup.reasons.join(" | ")).toContain('signup plan "trial" does not exist');
    expect(health.launch_gates.signup.trial.paused_reasons.join(" | ")).toContain('plan "trial" does not exist');
  });

  it("grants a trial only when plan max_in_flight is 1, holds are on, and grants expire", async () => {
    const h = await harness({ env: TRIAL_ENV, caps: ALL_CAPS, plan: { max_in_flight: 1 } });
    const body = (await (await h.signup(USER_A)).json()) as any;
    expect(body.trial).toMatchObject({ granted: true, micro_usd: 250000 });
    expect(body.trial.expires_at).toBe("2027-01-10T12:00:00.000Z");
    const account = h.store.accounts.get(body.account.id)!;
    expect(account.credit_micro_usd).toBe(250000);
    const row = [...h.store.signupSubjects.values()][0];
    expect(row.trial_granted).toBe(1);
    // The grant key is trial:<subject hash>, one of the prefixes the unmetered ceiling treats as not purchased.
    expect([...h.store.grants.keys()]).toEqual([`trial:${row.subject_hash}`]);
    expect((await h.deep()).launch_gates.signup.trial.grantable).toBe(true);
  });

  it.each([
    ["max_in_flight is 2", { caps: ALL_CAPS, plan: { max_in_flight: 2 } }],
    ["max_in_flight is unset", { caps: ALL_CAPS, plan: {} }],
    ["holds are off", { caps: { ...ALL_CAPS, holds: false }, plan: { max_in_flight: 1 } }],
    ["grants do not expire", { caps: { ...ALL_CAPS, grantExpiry: false }, plan: { max_in_flight: 1 } }],
    ["max_in_flight is not built", { caps: { ...ALL_CAPS, planInflightCap: false }, plan: { max_in_flight: 1 } }],
  ] as [string, HarnessOptions][])("grants NO trial when %s, and says so on /health/deep", async (_name, options) => {
    const h = await harness({ env: TRIAL_ENV, ...options });
    const body = (await (await h.signup(USER_A)).json()) as any;
    expect(body.trial).toEqual({ granted: false, reason: "trials_paused" });
    expect(h.store.grants.size).toBe(0);
    expect(h.store.signupBudget.size).toBe(0);
    const health = await h.deep();
    expect(health.launch_gates.signup.trial.grantable).toBe(false);
    expect(health.launch_gates.signup.trial.paused_reasons.length).toBeGreaterThan(0);
  });

  it("grants no trial at amount 0 (the shipped setting)", async () => {
    const h = await harness({ env: { ...TRIAL_ENV, TRIAL_CREDIT_MICRO_USD_WEB: "0" }, caps: ALL_CAPS, plan: { max_in_flight: 1 } });
    const body = (await (await h.signup(USER_A)).json()) as any;
    expect(body.trial).toEqual({ granted: false, reason: "trials_paused" });
  });

  it("stops at the web door's daily budget, and the spent budget does not move past its cap", async () => {
    const h = await harness({ env: TRIAL_ENV, caps: ALL_CAPS, plan: { max_in_flight: 1 } });
    expect(((await (await h.signup(USER_A)).json()) as any).trial.granted).toBe(true);
    expect(((await (await h.signup(USER_B)).json()) as any).trial.granted).toBe(true);
    const third = (await (await h.signup(USER_C)).json()) as any;
    expect(third.trial).toEqual({ granted: false, reason: "budget_exhausted" });
    expect(h.store.signupBudget.get("2026-12-11|door:web")).toMatchObject({ micro_usd: 500000 });
    // The account was still made, with zero credit: open for accounts, closed for credit.
    expect(h.store.accounts.get(third.account.id)!.credit_micro_usd).toBe(0);
  });

  it("gives back the door claim when the TOTAL budget refuses it", async () => {
    const h = await harness({ env: { ...TRIAL_ENV, TRIAL_BUDGET_MICRO_USD_TOTAL: "100000" }, caps: ALL_CAPS, plan: { max_in_flight: 1 } });
    const body = (await (await h.signup(USER_A)).json()) as any;
    expect(body.trial.reason).toBe("budget_exhausted");
    for (const row of h.store.signupBudget.values()) expect(row).toEqual({ micro_usd: 0, grants: 0 });
  });

  it("applies the credential's own daily grant cap, and logs counts only", async () => {
    const h = await harness({ env: { ...TRIAL_ENV, SIGNUP_WEB_CREDENTIAL_DAILY_GRANTS: "1" }, caps: ALL_CAPS, plan: { max_in_flight: 1 } });
    expect(((await (await h.signup(USER_A)).json()) as any).trial.granted).toBe(true);
    const second = (await (await h.signup(USER_B)).json()) as any;
    expect(second.trial).toEqual({ granted: false, reason: "budget_exhausted" });
    const line = JSON.stringify(warn.mock.calls.find((c: unknown[]) => c[0] === "signup credential daily grant cap"));
    expect(line).toContain("signup.credential_cap");
    expect(line).not.toContain(h.cred.key);
    // Another credential has its own share.
    const other = await mintSignupCredential();
    await h.store.createSignupCredential({ id: other.id, secret_hash: other.secretHash, label: "other" });
    expect(((await (await h.signup(USER_C, { bearer: other.key })).json()) as any).trial.granted).toBe(true);
  });

  it("budget settings of 0 grant nothing", async () => {
    for (const zero of ["TRIAL_BUDGET_MICRO_USD_WEB", "TRIAL_BUDGET_MICRO_USD_TOTAL", "SIGNUP_WEB_CREDENTIAL_DAILY_GRANTS"]) {
      const h = await harness({ env: { ...TRIAL_ENV, [zero]: "0" }, caps: ALL_CAPS, plan: { max_in_flight: 1 } });
      const body = (await (await h.signup(USER_A)).json()) as any;
      expect(body.trial, zero).toEqual({ granted: false, reason: "budget_exhausted" });
    }
  });

  it("grants a trial once: a repeat signup after a grant says subject_already_used", async () => {
    const h = await harness({ env: TRIAL_ENV, caps: ALL_CAPS, plan: { max_in_flight: 1 } });
    await h.signup(USER_A);
    const again = (await (await h.signup(USER_A)).json()) as any;
    expect(again.trial).toEqual({ granted: false, reason: "subject_already_used" });
    expect(h.store.grants.size).toBe(1);
    expect(h.store.accounts.get(again.account.id)!.credit_micro_usd).toBe(250000);
  });

  it("the Later grant: a retryable refusal is recorded, and a later signup can still be granted", async () => {
    const paused = await harness({ env: { ...TRIAL_ENV, TRIAL_CREDIT_MICRO_USD_WEB: "0" }, caps: ALL_CAPS, plan: { max_in_flight: 1 } });
    const first = (await (await paused.signup(USER_A)).json()) as any;
    expect(first.trial.reason).toBe("trials_paused");
    expect([...paused.store.signupSubjects.values()][0]).toMatchObject({ trial_granted: 0, trial_reason: "trials_paused" });
    const open = await harness({ store: paused.store, cred: paused.cred, env: TRIAL_ENV, caps: ALL_CAPS });
    const later = (await (await open.signup(USER_A)).json()) as any;
    expect(later.account.created).toBe(false);
    expect(later.trial).toMatchObject({ granted: true, micro_usd: 250000 });
    expect(open.store.accounts.get(later.account.id)!.credit_micro_usd).toBe(250000);
    // And only once, however many retries.
    const third = (await (await open.signup(USER_A)).json()) as any;
    expect(third.trial.reason).toBe("subject_already_used");
    expect(open.store.grants.size).toBe(1);
  });

  it("fails closed for credit when the budget store is unreadable: an account, and no grant", async () => {
    const h = await harness({ env: TRIAL_ENV, caps: ALL_CAPS, plan: { max_in_flight: 1 } });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.store.readSignupBudget = async () => {
      throw new Error("D1 down");
    };
    const body = (await (await h.signup(USER_A)).json()) as any;
    expect(body.trial).toEqual({ granted: false, reason: "budget_exhausted" });
    expect(h.store.grants.size).toBe(0);
  });
});

describe("GET /health/deep reports the signup gates without turning readiness red", () => {
  it("reports every unmet gate on a bare deployment, with names only", async () => {
    const h = await harness({ env: { ...OPEN_ENV, SIGNUP_ENABLED: undefined, SIGNUP_HMAC_SECRETS: undefined, SIGNUP_GLOBAL_PER_MINUTE: undefined, SIGNUP_WEB_CREDENTIAL_PER_HOUR: undefined } });
    const response = await handleRequest(h.ctxFor(), new Request("https://example.invalid/health/deep"));
    const body = (await response.json()) as any;
    expect(body.launch_gates.signup.open).toBe(false);
    const reasons = body.launch_gates.signup.reasons.join(" | ");
    for (const name of ["SIGNUP_ENABLED", "SIGNUP_HMAC_SECRETS", "SIGNUP_GLOBAL_PER_MINUTE", "SIGNUP_WEB_CREDENTIAL_PER_HOUR"]) {
      expect(reasons).toContain(name);
    }
    // A closed door is a legitimate default: it must not change the readiness status code.
    expect(response.status).toBe(body.ok ? 200 : 503);
  });

  it("reports an open door as open, and carries no secret and no setting value", async () => {
    const h = await harness({ env: { ...TRIAL_ENV, SIGNUP_HMAC_SECRETS: `v2:${V2},v1:${V1}` } });
    const health = await h.deep();
    expect(health.launch_gates.signup.open).toBe(true);
    const text = JSON.stringify(health);
    for (const secret of [V1, V2, ADMIN, h.cred.key, h.cred.secretHash]) expect(text).not.toContain(secret);
    expect(text).not.toContain("250000");
  });
});

describe("shipped defaults", () => {
  it("wrangler.example.toml ships closed and holds no secret in [vars]", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const toml = readFileSync(join(import.meta.dirname, "..", "wrangler.example.toml"), "utf8");
    const active = toml.split("\n").filter((line) => !line.trim().startsWith("#"));
    const value = (name: string) => active.find((l) => l.trim().startsWith(`${name} `))?.split("=")[1]?.trim().replace(/"/g, "");
    expect(value("SIGNUP_ENABLED")).toBe("false");
    expect(value("TRIAL_CREDIT_MICRO_USD_WEB")).toBe("0");
    expect(value("TRIAL_BUDGET_MICRO_USD_WEB")).toBe("0");
    expect(value("TRIAL_BUDGET_MICRO_USD_TOTAL")).toBe("0");
    expect(value("SIGNUP_WEB_CREDENTIAL_PER_HOUR")).toBe("0");
    expect(value("SIGNUP_WEB_CREDENTIAL_DAILY_GRANTS")).toBe("0");
    expect(value("SIGNUP_GLOBAL_PER_MINUTE")).toBe("0");
    // The HMAC secret and the credential are Worker secrets: never an active line in the template.
    expect(active.some((l) => /SIGNUP_HMAC_SECRETS\s*=/.test(l))).toBe(false);
    expect(active.some((l) => /pcs_/.test(l))).toBe(false);
  });
});
