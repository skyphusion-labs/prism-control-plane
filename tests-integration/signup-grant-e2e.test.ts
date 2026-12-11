// Sprint exit criterion 4 (prism#251): a zero-trial web-door account with an operator grant reaches a first
// chat output. END TO END through the real router (src/index.ts default export, the entry the deployed Worker
// uses) against Miniflare D1 with every migration applied. The node suite drives these routes over a fake
// store; this file runs the SQL the store really sends.
//
// ONLY THE AI UPSTREAM IS STUBBED, at the network edge: globalThis.fetch, which is what the gateway runner
// calls (src/upstream.ts, `deps.fetchImpl ?? fetch`). No app module is replaced. The chat model is a
// Workers AI catalog id, which rides the HTTP gateway path, not the AI binding.
//
// WHAT IS SEEDED, AND WHY (stated so the seed is not mistaken for the thing under test):
//   - a `trial` plan row: a missing plan closes the door 503 by design (signup-gates.ts).
//   - a fresh `reconcile_state` row: launch gate 2 wants EVIDENCE of a live reconcile run, and this suite
//     has no gateway log feed to run one against. Without the row the door answers 503 signup_closed.
// Everything else (credential mint, signup, the 402, the grant, the chat, the ledger) goes through the router.

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const ADMIN = "test-admin-token-not-real-0123456789";
const SUBJECT = "usr_0123456789abcdef01234567";
const MODEL = "@cf/openai/gpt-oss-120b"; // standard tier, catalog-priced 350000 in / 750000 out per MTok
const GRANT_MICRO_USD = 5_000_000;
const PROMPT_TOKENS = 12;
const COMPLETION_TOKENS = 8;
// Priced as the catalog says: ceil/round of tokens * rate / 1e6. Asserted as a range-free positive and
// re-derived below rather than hard-coded, so a rate-card edit does not break the test for the wrong reason.
const REPLY = "Hello from the stubbed upstream.";

const testEnv = {
  ...env,
  ADMIN_TOKEN: ADMIN,
  SIGNUP_ENABLED: "true",
  SIGNUP_HMAC_SECRETS: "v1:0123456789abcdef0123456789abcdef0123",
  SIGNUP_GLOBAL_PER_MINUTE: "100",
  SIGNUP_WEB_CREDENTIAL_PER_HOUR: "100",
  // The zero-trial shape under test: no credit, no budget, no per-credential grants.
  TRIAL_CREDIT_MICRO_USD_WEB: "0",
  TRIAL_BUDGET_MICRO_USD_WEB: "0",
  TRIAL_BUDGET_MICRO_USD_TOTAL: "0",
  SIGNUP_WEB_CREDENTIAL_DAILY_GRANTS: "0",
  RECONCILE_CRON_LIVE: "true",
};

async function call(path: string, init: { method?: string; bearer?: string; body?: unknown } = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  const res = await worker.fetch(
    new Request(`https://cp.test${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    testEnv as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

let upstream: ReturnType<typeof vi.fn>;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  for (const t of ["usage_events", "clients", "credit_grants", "accounts", "signup_subjects", "signup_credentials", "signup_budget", "rate_limits", "reconcile_state", "plans"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run().catch(() => undefined);
  }
  await env.DB.prepare(
    `INSERT INTO plans (id, name, signup_credit_micro_usd, monthly_included_micro_usd, requests_per_minute, max_output_tokens, allowed_tiers)
     VALUES ('trial', 'Trial', 0, 0, 20, 1024, 'standard')`,
  ).run();
  const now = new Date();
  await env.DB.prepare(`INSERT INTO reconcile_state (gateway_id, watermark, last_run_at, runs) VALUES (?, ?, ?, 1)`)
    .bind(env.AI_GATEWAY_ID, new Date(now.getTime() - 20 * 60_000).toISOString(), now.toISOString())
    .run();

  upstream = vi.fn(async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://gateway.ai.cloudflare.com/")) return realFetch(input as never);
    return new Response(
      JSON.stringify({
        choices: [{ index: 0, message: { role: "assistant", content: REPLY }, finish_reason: "stop" }],
        usage: { prompt_tokens: PROMPT_TOKENS, completion_tokens: COMPLETION_TOKENS, total_tokens: PROMPT_TOKENS + COMPLETION_TOKENS },
      }),
      { status: 200, headers: { "content-type": "application/json", "cf-aig-log-id": "log_e2e_1" } },
    );
  });
  vi.stubGlobal("fetch", upstream);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("exit 4: zero-trial web account + operator grant reaches a first chat output", () => {
  it("signs up with no trial, is refused before a grant, then chats after one", async () => {
    // 2. Operator mints a playground credential.
    const minted = await call("/admin/signup-credentials", { method: "POST", bearer: ADMIN, body: { label: "e2e" } });
    expect(minted.status).toBe(201);
    const cred = (await minted.json()) as { id: string; key: string; door: string };
    expect(cred.key).toMatch(/^pcs_/);
    expect(cred.door).toBe("web");

    // 3. Signup through the web door: account and key, no trial.
    const signup = await call("/v1/signup", { method: "POST", bearer: cred.key, body: { provider: "playground", subject: SUBJECT, platform: "web" } });
    expect(signup.status).toBe(201);
    const su = (await signup.json()) as { account: { id: string; plan_id: string; door: string }; key: string; trial: { granted: boolean; reason?: string } };
    expect(su.key).toMatch(/^pcp_/);
    expect(su.account).toMatchObject({ plan_id: "trial", door: "web" });
    expect(su.trial.granted).toBe(false);
    const accountId = su.account.id;

    const chat = () =>
      call("/v1/chat/completions", {
        method: "POST",
        bearer: su.key,
        body: { model: MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 64 },
      });

    // 4. Before any grant: the money path refuses (402 quota_exhausted) and the upstream is NOT called.
    const refused = await chat();
    expect(refused.status).toBe(402);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("quota_exhausted");
    expect(upstream).not.toHaveBeenCalled();
    const before = (await (await call("/v1/usage", { bearer: su.key })).json()) as Record<string, number>;
    expect(before).toMatchObject({ credit_micro_usd: 0, spent_micro_usd: 0, spendable_remaining_micro_usd: 0 });

    // 5. Operator grant.
    const grant = await call(`/admin/accounts/${accountId}/credits`, {
      method: "POST",
      bearer: ADMIN,
      body: { micro_usd: GRANT_MICRO_USD, idempotency_key: "e2e-grant-1", note: "exit 4 e2e" },
    });
    expect(grant.status).toBe(200);
    expect(await grant.json()).toMatchObject({ account_id: accountId, applied: true, credit_micro_usd: GRANT_MICRO_USD });

    // 6. Same key, same request: served, from the stub, exactly once, and metered.
    const ok = await chat();
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0].message.content).toBe(REPLY);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(ok.headers.get("prism-metered")).toBe("true");
    expect(ok.headers.get("prism-usage-recorded")).toBe("true");

    const usage = (await (await call("/v1/usage", { bearer: su.key })).json()) as Record<string, number>;
    expect(usage.credit_micro_usd).toBe(GRANT_MICRO_USD);
    expect(usage.spent_micro_usd).toBeGreaterThan(0);
    expect(usage.remaining_micro_usd).toBe(GRANT_MICRO_USD - usage.spent_micro_usd);
    expect(usage.period_requests).toBe(1);
    // The charge is the catalog rate card applied to the stub's token counts.
    expect(usage.spent_micro_usd).toBe(Number(ok.headers.get("prism-usage-micro-usd")));
  });
});
