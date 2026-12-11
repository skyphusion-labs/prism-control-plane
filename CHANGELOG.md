# Changelog

## [1.5.0] - 2026-12-11

The web signup door and the `pcs_` playground credential. The door ships CLOSED: `SIGNUP_ENABLED` is off and every number is 0, so `POST /v1/signup` answers `503 signup_closed` on a deploy with the defaults. One migration, new vars, one new secret (not needed while closed).

### Added

- **Web signup door (skyphusion-labs/prism-control-plane#135, PR skyphusion-labs/prism-control-plane#177).**
  `POST /v1/signup` with `provider: "playground"` and a `pcs_` bearer creates an account and returns a `pcp_` key. A repeat signup returns a new key for the same account and revokes every other key. `POST /v1/signup/close` is idempotent and works on a closed door. `POST /v1/signup/challenge` and the `apple` and `google` providers answer `501` before any write. A trial is granted only when the trial plan, admission holds and grant expiry exist (they do not yet, so no trial is granted); `/health/deep` names the unmet condition under `launch_gates.signup`. A missing `trial` plan closes the door with `503 signup_closed`.
- **The `pcs_` playground credential (skyphusion-labs/prism-control-plane#160).** Minted and revoked on the operator surface (`POST /admin/signup-credentials`, `GET`, `POST /admin/signup-credentials/{id}/revoke`). Only its SHA-256 is stored; constant-time compare; two may be active for rotation; `last_used_at`; refused on every other route.
- `docs/CONTRACT.md` "Self-signup" amended for the web door (threat model skyphusion-labs/prism#251 comment 7613272175, D1, D4, D5, D6, D9, D10). `docs/openapi.yaml` declares the three routes.

### Fixed

- **Catalog (skyphusion-labs/prism#292, PR skyphusion-labs/prism-control-plane#176).** Drops the retired `google/imagen-4`. `google/gemini-3.1-pro` now calls the GA upstream `gemini-3.1-pro` instead of `gemini-3.1-pro-preview`, at the same rate.

### Deployer steps (in this order)

1. Apply the migration BEFORE the code deploys (`/health/deep` probes the new tables). The tag-gated `deploy.yml` does this for you; a hand deploy runs:

   ```bash
   npx wrangler d1 migrations apply prism-control-plane --remote
   ```

   `migrations/0014_web_signup_door.sql` adds `accounts.door`, `accounts.closed_at`, and the tables `signup_subjects`, `signup_credentials`, `signup_budget`.
2. Vars. Unset reads as closed; to state it, add:

   ```toml
   SIGNUP_ENABLED = "false"
   SIGNUP_GLOBAL_PER_MINUTE = "0"
   SIGNUP_WEB_CREDENTIAL_PER_HOUR = "0"
   SIGNUP_WEB_CREDENTIAL_DAILY_GRANTS = "0"
   SIGNUP_WEB_CLOSE_PER_HOUR = "30"
   TRIAL_CREDIT_MICRO_USD_WEB = "0"
   TRIAL_BUDGET_MICRO_USD_WEB = "0"
   TRIAL_BUDGET_MICRO_USD_TOTAL = "0"
   ```
3. Secret, only when you open the door: `npx wrangler secret put SIGNUP_HMAC_SECRETS` with `v1:<32+ chars of [A-Za-z0-9_-]>`. HMAC rotation is not finished (skyphusion-labs/prism-control-plane#178); do not rotate it yet.
4. Opening the door also needs a `trial` plan row and the operator numbers; the hosted plane stays closed in this release.

### Code

- `docs/CONTRACT.md`, `docs/openapi.yaml`, `migrations/0014_web_signup_door.sql`, `src/auth.ts`, `src/env.ts`, `src/http.ts`, `src/index.ts`, `src/routes/admin.ts`, `src/routes/clients.ts`, `src/routes/health.ts`, `src/routes/shared.ts`, `src/routes/signup.ts`, `src/signup-credential.ts`, `src/signup-gates.ts`, `src/signup-subject.ts`, `src/store-d1.ts`, `src/store.ts`, `wrangler.example.toml`, `tests-integration/signup-d1.test.ts`, `tests/fake-store.ts`, `tests/signup.test.ts` (#177)
- `src/catalog.ts`, `src/nonchat-upstream.ts`, `tests/image-params.test.ts` (#176)
- `package.json` and `package-lock.json` 1.4.2 -> 1.5.0; `src/version.ts` VERSION.

## [1.4.2] - 2026-12-10

Media pricing now covers verified provider cost. No migration, no new binding.

### Fixed

- **Video is repriced to cover the verified provider cost (skyphusion-labs/prism-control-plane#166, PR skyphusion-labs/prism-control-plane#169).**
  Each video rate now covers the verified provider cost for the configuration the plane sends, plus the owner-ruled 10% markup (Conrad, 2026-12-10; PR 169 comment 7596549833).
  Measured example: Seedance 2.0 Mini, 5 s, costs $0.45 and is now charged $0.495.
- **Image and music rates are raised to worst-case cost.** This covers Nano Banana, GPT Image 2, Recraft V4.1 Pro, Seedream 5 Pro (worst case with a caller-supplied input image: $0.075 cost, $0.0825 charge) and MiniMax Music 2.6 (with the $0.01 lyrics fee: $0.16 cost, $0.176 charge).
- **Verified rates have a cost floor.** A legacy price override below the floor uses the catalog rate. A new override below the floor is refused by `POST /admin/model-prices`. A zero override still means unpriced.
- **Gateway calls through the AI binding carry the request id and account id** as gateway metadata. The payload-logging opt-out is kept.

### Code

- `src/catalog.ts`, `src/meter.ts`, `src/nonchat-upstream.ts`, `src/routes/account.ts`, `src/routes/admin.ts`, `docs/CONTRACT.md` (#169)
- `tests/meter-units.test.ts`, `tests/router.test.ts`, `tests/video-params.test.ts`, `tests/video-pricing.test.ts` (#169)
- `package.json` and `package-lock.json` 1.4.1 -> 1.4.2; `src/version.ts` VERSION.

## [1.4.1] - 2026-12-10

Two billing fixes for unit-priced models. No migration, no new binding.

### Fixed

- **FLUX needs a verified unit rate (skyphusion-labs/prism-control-plane#168, closes skyphusion-labs/prism-control-plane#164).**
  A FLUX model is metered only when its unit rate is verified. Without one it reads as unpriced and the request is not charged at a guessed rate.
- **The unit price is the charge of record (skyphusion-labs/prism-control-plane#170, closes skyphusion-labs/prism-control-plane#167).**
  This is owner ruling Option A. Reconcile never credits down a unit-priced row and reports underpricing by model. This applies to metered rows only: an unmetered unit row has no charge of record and keeps the spend true-up. Chat keeps the two-way true-up. `RECONCILE_CRON_LIVE` is unchanged.

### Code

- `src/catalog.ts`, `src/meter.ts`, `src/nonchat-upstream.ts`, `src/routes/admin.ts` (#168)
- `src/reconcile.ts`, `src/reconcile-run.ts`, `src/store.ts`, `src/store-d1.ts` (#170)
- Dependency bumps: skyphusion-labs/prism-control-plane#171 (actions/setup-node) and skyphusion-labs/prism-control-plane#172 (npm minor and patch group).
- `package.json` and `package-lock.json` 1.4.0 -> 1.4.1; `src/version.ts` VERSION.

## [1.4.0] - 2026-12-04

Sprint 1 of PRISM-E1 (skyphusion-labs/prism#251). Two migrations: 0012 and 0013. Apply both before
the new code serves.

### Read before you deploy

- **Migration 0012 clears video price overrides.** An old video rate was priced per request, and the
  clip length it was priced for is not recorded, so it cannot convert to per second. The migration
  clears the rate (the row stays) and the model falls back to the catalog per-second rate. The live
  table had 0 rows on 2026-12-04, so it clears nothing there. A deployment that wants its own video
  rate must set it again with `unit: "second"` through `POST /admin/model-prices`. Other overrides
  keep their rate and gain the unit the catalog gave them.
- **`RECONCILE_CRON_LIVE` stays unset after this release.** This is the owner ruling. The reconcile
  fixes below ship, and the plane stays in dry-run until the owner turns the flag on.
- **The trial ceiling is inert until a `trial` plan exists.** The ceiling and suspension apply to
  accounts on the plan named by `TRIAL_PLAN_ID` (default `trial`). No such plan exists yet; it
  arrives in Sprint 2. Until then no account is limited by it.

### Changed

- **Video bills per second (skyphusion-labs/prism-control-plane#150).** The charge is the clamped
  duration the request asked for, times the per-second rate, rounded up. All 19 video models are
  priced per second. A duration over the model limit is clamped at admission, so the pre-flight
  check, the charge, and the async and Workflow meter use the same number of seconds. A model with
  no duration field in its spec is refused rather than billed as one unit.
- **A price override carries its unit.** `POST /admin/model-prices` needs `unit` with
  `unit_micro_usd`. An override whose unit does not match the model's meter unit is refused, and the
  model reads as unpriced. The published unit for video is `second`.

### Added

- **Unmetered ceiling (skyphusion-labs/prism-control-plane#148).** A trial account that reaches the
  daily limit of requests the service could not price gets `429 unmetered_limit` until the next UTC
  midnight (`UNMETERED_DAILY_CEILING`, default 5). A second ceiling day inside 7 days suspends the
  account (`suspended_reason = unmetered_ceiling_repeat`). Provider-side failures do not count. An
  account that holds purchased credit is exempt. The check fails open and logs
  `unmetered.check_failed`.
- **`POST /admin/accounts/{id}/unsuspend`.** An operator lifts a suspension. It clears the reason
  and resets the ceiling count to that moment. It is idempotent.
- **Deployment alert.** The scheduled tick logs `unmetered.alert` at error level when unmetered
  requests in the last hour reach `UNMETERED_ALERT_PER_HOUR` (default 20). Suspension pauses while
  counted rows from other accounts are at that line. `GET /health/deep` does not return these
  counts and does not write the alert.
- **Launch gate 2 checks a live run.** `GET /health/deep` reports `launch_gates.reconcile`. It is ok
  only when the flag is set, a live run is recorded within 3 hours, and the watermark is close. It
  does not turn readiness red.

### Fixed

- **Reconcile sums the gateway rows of one request before it compares.** Before, each row was
  compared alone with the full charge, so a request with two rows could be credited twice.
- **A gateway cost of 0 or a missing cost is no evidence of a refund.** A request with any row that
  has no cost is skipped as `unknown_cost`. A cost of 0 on a priced request is skipped as
  `zero_cost`. Nothing is credited for either.
- **One true-up per request id**, and a skip for a request that is already settled is logged
  (`reconcile.late_row_skipped`).

## [1.3.0] - 2026-12-03

### Changed

- **`POST /v1/store/redeem` requires a verified App Store signature.** A `signed_transaction` now
  redeems credit only when its certificate chain verifies against the pinned Apple root. The
  `environment` field inside the payload no longer selects an accepting path. Local Xcode
  `Configuration.storekit` transactions and Sandbox transactions that do not verify redeem only on a
  lab worker that sets `STORE_REDEEM_TRUST_DECODE=true` (or, for Sandbox,
  `STORE_REDEEM_ALLOW_SANDBOX_TRUST=true`). A payload that claims `Production` and does not verify is
  refused whatever flags are set. The `verified` response value `xcode` is gone; lab redemptions
  report `trust_decode`.
- **Redeem accepts a verified JWS only for the Production environment.** The decoded environment is
  compared after trim and case-folding. A verified Sandbox purchase redeems only on workers with
  `STORE_REDEEM_ACCEPT_VERIFIED_SANDBOX=true` (off in production). A verified JWS with any other
  environment, or none, is not accepted on the verified path. Field-only redeem refuses an
  environment of Production even when `STORE_REDEEM_TRUST_DECODE` is set.
- **Redeem is rate limited per account:** 10 requests per minute, answered with `429 rate_limited`
  and `retry-after`.

### Fixed

- **Removed the 13 Workers AI models Cloudflare retired on 2026-11-20 (#133).** They answered HTTP 410
  (error 5028). Chat: deepseek-r1-distill-qwen-32b, nemotron-3-120b-a12b, qwq-32b, qwen3-30b-a3b-fp8,
  kimi-k2.6, kimi-k2.7-code, glm-5.2, llama-3.2-1b-instruct, llama-3.2-3b-instruct. Image:
  stable-diffusion-xl-base-1.0, dreamshaper-8-lcm. TTS: melotts. STT: whisper-tiny-en. Added the four
  replacements prism#250 chose (deepseek-v4.1-flash-1017, glm-5.3, qwen3.8-27b, inkling-2-small),
  priced from the Workers AI pricing page on 2026-12-03. `tests/retired-models.test.ts` fails if any
  retired id returns to the catalog.

## [1.2.0] - 2026-12-02

### Changed

- **Media is kept 30 days (#91).** `docs/CONTRACT.md`, `docs/ARCHITECTURE.md` and `README.md` now
  state the retention window Conrad set on 2026-11-11. Each object in `prism-control-plane-media`
  is deleted 30 days after it is written, by an R2 lifecycle rule applied through IaC under
  fleet-chezmoi#2530. Before this, nothing deleted media and the contract said so. No code changes:
  R2 lifecycle cannot be set in `wrangler.toml`.

### Added

- **A per-account in-flight cap on the prepaid gate (#100, options B and D).** The gate reads the
  recorded balance and reserves nothing, so the stated "at most one request" overshoot held only one
  request at a time: with several in flight, or an async job priced minutes after it was admitted,
  the overshoot was one request per in-flight request and the account had no bound. Now an account
  may have at most `MAX_IN_FLIGHT_PER_ACCOUNT` (default 4, at most 32) requests, chat streams, live
  voice sessions and running async jobs in flight at once. The next is refused with
  `429 rate_limited`, `retry-after: 5` and `in_flight_cap`, the existing temporal code, so clients
  need no change. The claim is one atomic D1 write (`inflight_slots`, migration 0011) that counts
  live slots plus `running` rows in `async_jobs`. The router releases the slot on every exit; a chat
  stream releases it after its ledger row is written, and a voice session in the session DO's
  finalize. A slot that is never released expires (30 minutes, 20 for voice; a stale running job
  stops counting after two hours). A claim that cannot be written answers `503`, never an unbounded
  admit. `docs/CONTRACT.md` and `src/balance.ts` now state the bound as the cap times one request,
  and say it holds only inside those windows: a request still unpaid past its window stops counting
  and adds one more request to the bound.
  Migration 0011 must be applied before this Worker is deployed (deploy.yml applies it first); until
  it is, every spend door answers 503 and `/health/deep` reports the missing table.

- **Payload opt-out now covers the `env.AI.run` binding path, not just HTTP (#91).**
  `docs/CONTRACT.md` claimed `cf-aig-collect-log-payload: false` was sent on every upstream call as
  an invariant. It was sent on the two HTTP sites only; the binding dispatch passed
  `{ gateway: { id } }` and nothing else, so for the models that ride the binding (the Anthropic,
  Gemini and Grok chat ids, Unified Billing non-chat, and the live-voice socket) whether the gateway
  kept prompt and completion bodies was decided by the dashboard, which the contract says it must
  not be. `GatewayOptions.collectLog` could not fix it: that is the METADATA switch and the binding's
  options have no payload field, verified against the pinned `@cloudflare/workers-types`, so the
  opt-out rides `AiOptions.extraHeaders`. New `bindingGatewayOptions()` in `src/upstream.ts` is the
  single seam all gateway-transiting binding calls go through, and it shares one constant with the
  HTTP header builder so the two cannot drift. Scope was wider than the issue: it also covers the
  Deepgram live-voice socket (`src/stt-session.ts`), which the issue did not mention and which
  carries AUDIO.
  **The suite previously pinned the opt-out's ABSENCE** (two `toHaveBeenCalledWith` assertions
  compared the third argument by exact equality without it), so it could not have caught this. Those
  now pin its presence, plus five new tests including one that fails if ANY gateway-naming binding
  call omits it, which is the case that catches a binding site added later.

### Changed

- **A stream the client cancels is now charged from an estimate, not left unmetered (#99).** Conrad
  ruled this on 2026-10-08 (Option C on the issue). Cancelling does not stop the upstream: it keeps
  generating for a moment and bills us for what it sent, so the old behaviour (`metered = false`,
  `micro_usd = 0`, no counter movement) made a cancelled stream free service. The plane now prices the
  request from the prompt it sent plus the assistant text that actually arrived, and records the row as
  an estimate.
  **The rounding goes to the customer at every step**, which is the condition the ruling carried:
  4 bytes per token (a stated choice, documented in `docs/CONTRACT.md`, not a magic number), floored on
  each side, floored again on the money, with streamed reasoning text, tool-call arguments, the chat
  template and image payloads not counted at all. The estimate is a lower bound on what the request
  cost us, and reconcile replaces it with Cloudflare's own figure when the gateway log appears.
  **New `usage_events.price_basis` (migration 0010) answers "measured or estimated" in one column
  read**: `measured`, `estimated_output`, or `unpriced`. `metered = 1` no longer implies a measurement,
  so inferring the basis from the other columns is no longer possible, which is why it is stored. The
  field is REQUIRED on `UsageEvent` with no default, so a future settlement path cannot inherit the
  word "measured" by omission; the column default is the conservative `unpriced`.
  **An upstream error mid-stream is still unmetered.** `StreamSettlement.termination` now distinguishes
  `cancelled` from `error`: a customer who cancelled chose to stop, a customer whose stream broke got a
  failure, and charging a guess for a failure was not ruled on.

### Fixed

- **Metering reads usage from the Responses API `completed` event (#94).**
- **No charge is recorded for a Grok video job that produced none (#96).**
- **A provider call that has already returned is not run again during metering (#98).**
- **Dependencies:** `sharp` is pinned to 0.35.4 for GHSA-rgj7-g3m4-5g8c (#90), and the `undici`, `sharp` and `ws` overrides move to patched versions (#131).
- **CI:** the coverage job runs the real test suite (fc#2279, #121).

- **README said AI Gateway request logging was off by default; it is on (#91).** `src/env.ts`
  defaults `collectLog` to true and only an explicit `"false"` disables it, as the repo's own
  `docs/CONTRACT.md` and `docs/ARCHITECTURE.md` already said. The metadata row (counts, model, cost,
  duration, no content) is what makes Cloudflare's per-request cost reconcilable against our ledger,
  so the row is defensible and the sentence was not. README now matches the contract.
- **Published what this plane DOES retain, which was previously silence (#91).**
  `docs/ARCHITECTURE.md` carried an unqualified "NO payload retention" in a diagram box beside the
  MEDIA R2 box, reading as covering both, while `docs/CONTRACT.md` said nothing about media at all.
  In fact generated and uploaded media (including user-supplied reference images) are written to R2
  and **nothing in this repository deletes them**: zero `MEDIA.delete` sites, zero `MEDIA.list`, no
  lifecycle rule, no cron, queue, alarm, TTL column or cleanup migration. What is time-bounded is
  ACCESS (`DOWNLOAD_TTL_SEC`, 24h on the signed URL), not storage. `usage_events` likewise has no
  published deletion window. Both are now stated, narrowly and truthfully, rather than implied away.
  **The lifecycle rule itself is NOT in this change:** R2 lifecycle is a bucket-level setting not
  expressible in `wrangler.toml`, so it needs a Cloudflare-credentialed vantage and stays open on #91.

- **`GET /v1/jobs`: a client can find its own jobs again.** `GET /v1/jobs/{id}` was the only job
  route, so the id was the single handle on paid work: a poll that timed out, a crash, or a reinstall
  destroyed it permanently, and `GET /v1/usage` returns aggregates only, so a user could see THAT
  they were charged and never FOR WHAT. The new collection route is scoped to the calling client by
  `client_id`, the same ownership predicate `handleGetJob` already applied, so it opens no
  cross-account enumeration; the companion test asserts a second account's job is absent AND that
  the second account can still see that job itself, so a blanket hide cannot pass for correct
  scoping. Supports `?status=` and `?limit=` (1 to 100, default 20), and REFUSES an out-of-range
  limit or unknown status rather than clamping, because a silently clamped list reads as a complete
  one, which is the exact failure this route exists to prevent. Deliberately an index and not a
  result feed: `result_json` stays on `GET /v1/jobs/{id}`, so exactly one route serves signed asset
  URLs. No migration: it rides `async_jobs_client_created (client_id, created_at DESC)` from
  migration 0009, which existed and was unused. Found while fixing prism-ios#65. (#92)

- **Workers-runtime Durable Object harness for live-voice STT.** The STT metering
  path in `src/stt-session.ts` shipped with no test because this repo could not
  construct a SQLite-backed Durable Object, so the node suite passed both
  before and after the metering fixes. `tests-integration/stt-session.test.ts`
  binds `STT_SESSION` the same way `wrangler.example.toml` does and drives
  `finalize()` plus the gateway metadata call site red against the pre-fix
  behaviour (a bare return left no usage row; a session without
  `cf-aig-metadata.request_id` was invisible to reconcile). The fake
  `env.AI.run` never opens a live Flux socket. Refs
  https://github.com/skyphusion-labs/fleet-chezmoi/issues/1639

## [1.1.1] - 2026-08-08

### Added

- **Derived `version` field on `/health` and `/health/deep`.** The Worker advertises the version it
  is running on its unauthenticated health surfaces, so "is the fix actually serving?" is answerable
  from the wire rather than only with an account-scoped Cloudflare token from a system separate from
  the one serving traffic. The value is a guarded literal in `src/version.ts`;
  `tests/version.test.ts` derives the expected value by reading `package.json` off disk rather than
  carrying a transcribed second copy, so a release that bumps one and not the other goes red. Merged
  after the `v1.1.0` tag, so it first reaches the wire under this release. (#75,
  fleet-chezmoi#1641)

### Fixed

- **`package-lock.json` root version.** Both root `version` fields read `1.0.0` while
  `package.json` read `1.1.0`: the 1.0.0 and 1.1.0 release commits moved `package.json` and left the
  lockfile behind. Both now read `1.1.1`.

### Notes

- PATCH per the repo rule (post-1.0 SemVer: MINOR for features, PATCH for fixes): this release
  changes no behaviour, no schema and no binding, and there is nothing for a deployer to apply by
  hand. It exists so a tag can be cut, because `v1.1.0` already points at the previous release and
  a tag is not re-pointed.
- Version pins moved here: `package.json`, `src/version.ts`, and the two root `version` fields in
  `package-lock.json`.
- Enumerated and deliberately NOT moved, each for a measured reason: `src/http.ts` `API_VERSION`
  (the API contract major on the `prism-api-version` header, unchanged by a patch);
  `docs/openapi.yaml` `info.version` (reads `1.0.0` and did not move at the 1.1.0 release, so it
  does not track the package version); the `CLAUDE.md` status line (a claim about what is DEPLOYED,
  and `v1.1.1` is not deployed at the time of this PR).

## [1.1.0] - 2026-08-07

### Added

- **App Store JWS certificate chain validation against a pinned Apple root.** Redeem validates the
  App Store JWS certificate chain against a pinned Apple root, with marker OIDs and validity
  windows. Chain validation is implemented directly in `src/x509.ts`, since Workers WebCrypto offers
  none; runtime dependencies remain at zero. (#71, fleet-chezmoi#1609)

### Fixed

- **base64url decoding** of inputs containing an underscore. (#71)
- **Metered spend allocation.** Allocates metered spend across the allowance and credit pools
  whenever a request is priced, rather than only while the balance still reads allow; attaches
  request metadata at the STT gateway call site so reconciliation can join on it; ensures a
  finalized STT session records its usage. `tests/money-path.test.ts` states the invariant that for
  any metered row `from_allowance` plus `from_credit` equals `micro_usd`, and holds both metering
  doors to it. (#72, fleet-chezmoi#1610)
- **STT error responses carry a stable client message.** Provider detail is logged server-side and
  is not part of the response; clients branch on `code`, not on message prose. (#69)
- **deps:** npm override `undici@7.29.0` (Dependabot; transitive of wrangler/miniflare, dev and
  tooling only, not the Worker runtime). (#68)

### Docs

- `CLAUDE.md` refreshed for the plane 1.0.0 estate. (#70)

### Notes

- MINOR per the repo rule (post-1.0 SemVer: MINOR for features, PATCH for fixes): chain validation
  is new functionality, not a tweak.
- No schema change and no new binding; nothing for a deployer to apply by hand.
- Housekeeping in this entry: the file previously opened with a stray `## Unreleased` section
  sitting above its own `# Changelog` heading. Its one item (the undici override) is folded into
  this release and the duplicate heading is gone.

## [1.0.0] - 2026-08-07

### Added

- **Stable 1.0 cut** aligned with Prism for iOS / Android 1.0.0 clients.
- Full multimodal metering plane: chat, image, video, music, TTS, STT (file + live),
  async Workflow jobs, dual-pool usage, Google Play / App Store redeem.

### Included (from 0.4.x train)

- Video per-model duration clamp (`video-duration.ts`); client-selectable clip length.
- Async Prefer + `GET /v1/jobs` for video, music, speech, gpt-image-2.
- Production StoreKit JWS leaf verify (0.4.36); Play Billing redeem path.
- Gemini native binding; FLUX-2 multipart; STT empty-transcript honesty.
- Catalog + architecture docs for the 1.0 client estate.

### Notes

- SemVer: post-1.0, MINOR for features, PATCH for fixes.
- Deploy remains tag-gated on `main` (`v*`).

## [0.4.36] - 2026-08-06

### Fixed

- **Store redeem Production JWS (1.0):** leaf ES256 verify extracts SPKI from the
  X.509 cert in `x5c[0]` (was incorrectly importing the raw cert as SPKI). Production
  environment requires successful crypto verify + x5c chain length >= 2. Sandbox no
  longer trusts decode-only by default; optional `STORE_REDEEM_ALLOW_SANDBOX_TRUST=true`
  for lab only. `STORE_REDEEM_TRUST_DECODE` never applies to Production claims.

## [0.4.35] - 2026-08-06

### Fixed

- **FLUX-2 image gen 5006 multipart:** FLUX-2 (dev / klein-4b / klein-9b) requires
  `{ multipart: { body, contentType } }` on `env.AI.run`. Plane was POSTing JSON via
  REST → AiError "required properties at '/' are 'multipart'". Now binding path with
  FormData (same as prism playground), gateway bypassed (stream in unsupported).
- **Phoenix / Dreamshaper / SDXL empty image:** these return PNG `ReadableStream`;
  AI Gateway cannot proxy stream out. Binding bypass + drain stream into `{ image: b64 }`.
- **Imagen-4 7003 User Input Error:** schema is `prompt` + `aspect_ratio` (not nano-banana
  `output_format`). Additional properties rejected.
- **Aura-2 Spanish default voice:** default was `luna` (EN-only enum); ES defaults to
  `sirio`. Explicit client voice still wins.
- **Nova empty transcript → 502:** silent clips now return `200` + `text: ""` when the
  provider envelope is present but empty (not upstream_error).
- **Gemini 3.x thought budget:** floor `maxOutputTokens` at 256 in the binding body so
  short client `max_tokens` (16-32) do not finish with empty answer (MAX_TOKENS).
- **Gemini chat 502:** binding sent OpenAI `messages`/`max_completion_tokens`; Gemini needs
  native `contents` / `systemInstruction` / `generationConfig` (assistant→model). Stream path
  buffers non-stream like Anthropic and emits OpenAI SSE. Meter reads `usageMetadata`.
- **gpt-image-2 mobile timeout:** auto-async Workflow (`kind: image`) for gpt-image-2
  (and any image request with Prefer: respond-async); poll `GET /v1/jobs/{id}` for
  `result.data[].url`.

## [0.4.34] - 2026-08-06

### Added

- **Video duration control:** `POST /v1/videos/generations` accepts optional `duration`
  (seconds or Veo-style `"8s"`). Clamped per CF model limits (Grok 1-15, Seedance 4-12,
  Veo 4|6|8, etc.). Async Workflow + sync path both honor it.

## [0.4.33] - 2026-08-06

### Fixed

- **STT classic Whisper / tiny-en 5006 Bad input:** CF schema requires `audio` as a uint8
  array (0-255), not a base64 string. Plane was sending base64 for all Whisper models;
  only `whisper-large-v3-turbo` accepts base64. Live symptom: AIError oneOf type mismatch
  on `/audio` (iOS Transcribe).
- **Deepgram Nova-3 batch:** REST JSON cannot carry ReadableStream; call `env.AI.run` with
  `{ audio: { body, contentType } }` (same as prism playground; gateway rejects streams).

## [0.4.32] - 2026-08-06

### Added

- **Speech (TTS) on Workflows:** `POST /v1/audio/speech` with `async: true` / Prefer:
  respond-async starts `PlaneLongRunWorkflow` kind `speech`, rehosts mp3 to MEDIA, poll
  `GET /v1/jobs/{id}` for `result.audio` URL. Mobile long doors = video + music + speech;
  image stays sync.

## [0.4.31] - 2026-08-06

### Fixed

- **Async music/video never completed / never hit AI Gateway:** `ctx.waitUntil` cannot hold
  multi-minute `env.AI.run` (same lesson as prism playground). Jobs stuck `status=running`
  forever. Replaced waitUntil long-run path with **Cloudflare Workflows**
  (`PlaneLongRunWorkflow` / `LONGRUN` binding), matching prism `LongRunWorkflow`.

### Added

- `[[workflows]]` binding `LONGRUN` + class `PlaneLongRunWorkflow` (wrangler.example.toml).
- Workflow steps: invoke-model → rehost-asset → finalize (meter + async_jobs row).

## [0.4.30] - 2026-08-06

### Fixed

- **Async video/music never hit AI Gateway on client disconnect:** `waitUntil` was registered
  only *after* `await createAsyncJob`. Phone lock during the D1 insert aborted the request
  before waitUntil was attached, so MiniMax/Grok never started. Now: start upstream immediately,
  `waitUntil` first, D1 insert races with OR IGNORE.

## [0.4.29] - 2026-08-06

### Added

- **Async video/music jobs:** `POST /v1/videos/generations` and `POST /v1/music/generations`
  accept `"async": true` (or `Prefer: respond-async`) and return **202** with a job id.
  Poll `GET /v1/jobs/{job_id}` for `status` + `result.video` / `result.audio`. Prompt/lyrics
  stay in the Worker waitUntil closure only (never written to D1). Lets mobile unlock/poll
  without holding a multi-minute HTTP connection across lock.
- Migration `0009_async_jobs.sql`.

### Fixed

- **Grok video playback on iOS:** `GET /v1/media/{token}` now supports **HTTP Range**
  (`Accept-Ranges: bytes`, 206 Partial Content). AVPlayer requires Range for progressive mp4.
- **Grok ZDR race:** after Completing, wait up to 45s for the xAI PUT into R2 before returning
  the signed download URL (avoids immediate 404 / unplayable URL).

## [0.4.28] - 2026-08-06

### Fixed

- **Music long-run Internal Server Error:** after MiniMax returns, the plane was including the full
  provider `result` in the JSON body. Large/non-JSON-safe envelopes after multi-minute gens could
  throw in `JSON.stringify` → bare CF 500. Response is now slim (`model`, `audio`, `rehosted`).
  Rehost streams into R2 when possible; handler is try/caught with structured `internal` errors.

## [0.4.27] - 2026-08-06

### Fixed

- **Aura-2 TTS empty audio:** REST `ai/run` returns raw `audio/mpeg` for Aura-2. Plane was
  `res.text()` + JSON parse, so `extractAudioBase64` always missed and clients saw
  "TTS returned no audio payload" / no playable audio despite gateway 200. Binary audio
  bodies (and binding ReadableStream/ArrayBuffer) are now base64-wrapped as `{ audio }`.

## [0.4.26] - 2026-08-06

### Fixed

- **Music/video 3-minute cutoffs:** non-chat upstream default timeout raised **180s → 300s**,
  and the hard max for non-chat is now **360s** (chat remains max 180s). MiniMax full songs
  were hitting the plane Promise.race at exactly ~3 min → client "Generation timed out".

## [0.4.25] - 2026-08-06

### Fixed

- **Music audio rehost (Grok-video pattern):** after MiniMax returns a short-lived Aliyun HTTPS
  URL, the plane fetches the bytes into MEDIA R2 under `music/…` and returns a signed
  `GET /v1/media/{token}` on play-proxy (24h). iOS can open/play/save without fighting OSS
  URLs. Falls back to the provider URL if MEDIA/signing is missing or fetch fails.
- **Aura-2 TTS missing voice:** `buildTtsParams` now always sends `speaker` + `voice`
  (default `luna`) and `encoding: mp3`. Runtime was rejecting with "Must provide a voice
  parameter when using Aura-2 models" when only `{ text }` was forwarded.

## [0.4.24] - 2026-08-06

### Fixed

- **Music 7003 User Input Error:** `POST /v1/music/generations` now sends MiniMax Music 2.6
  required fields `is_instrumental` + `lyrics_optimizer` (+ `format: mp3`). Style-only prompts
  default to instrumental; with `lyrics` → vocal + optimizer off. Optional body overrides
  `is_instrumental` / `lyrics_optimizer`. Omitting the booleans made CF reject every mobile
  music call (iOS More → Music) while the door looked healthy.

## [0.4.23] - 2026-08-06

### Added

- **Vision multiparty chat content:** `messages[].content` may be a string or an OpenAI-style
  array of `{type:text|image_url}` parts. Images become Anthropic image blocks on the binding
  path and `image_url` parts on OpenAI-compatible upstreams. Caps: data-URL images ≤ 4 MiB;
  image parts only on user turns.

## [0.4.22] - 2026-08-06

### Fixed

- **Fable Empty stream on device (buffered path first-byte):** non-stream AI.run no longer
  blocks the HTTP Response. Plane returns SSE immediately (open chunk + keepalives), runs
  the binding call inside the stream, then emits text + usage + `[DONE]`. Holding the
  Worker until completion left mobile clients with no first byte for the whole think
  window → Empty stream completion while curl succeeded.

## [0.4.21] - 2026-08-06

### Fixed

- **Anthropic binding consecutive roles:** after clients drop failed assistant shells
  (prism-ios `(error)` / `(cancelled)`), the request can contain back-to-back `user`
  turns. Anthropic rejects that → 502 "model or gateway failed". Plane now merges
  same-role neighbors and drops a leading assistant when building Messages bodies.

## [0.4.20] - 2026-08-06

### Fixed

- **Fable stream (device Empty stream completion), take 2:** Anthropic `binding` +
  client `stream:true` no longer uses native Messages SSE. Non-stream `env.AI.run`
  (the path that already works) buffers the full answer, then the plane synthesizes
  OpenAI `chat.completion.chunk` frames + usage + `[DONE]`. True token streaming was
  losing iOS clients during Fable thinking despite keepalives; buffered synthetic SSE
  is reliable. Anthropic binding timeout raised to 180s for long thinks.

## [0.4.19] - 2026-08-06

### Fixed

- **Fable Empty stream completion (idle timeout):** Anthropic binding streams emit long
  stretches of `thinking_delta` before any `text_delta`. The plane dropped those frames
  with **zero wire bytes**, so URLSession's 60s idle timeout killed the connection and
  prism-ios reported Empty stream completion. Now: SSE comment keepalives on thinking /
  block lifecycle frames, plus a 15s timer keepalive while blocked on the binding reader.
  Clients ignore `:` comments; text deltas are unchanged.

## [0.4.18] - 2026-08-06

### Fixed

- **Anthropic binding stream close:** always emit finish + usage + `[DONE]` when the
  binding stream ends or aborts (edge/idle cut without `message_stop`), so clients
  do not hang after partial text deltas. Accept string chunks if the runtime yields them.

## [0.4.17] - 2026-08-06

### Fixed

- **Claude Fable 5 streaming (Empty stream completion):** Anthropic `binding: true` models
  return native Messages SSE (`content_block_delta` / `text_delta`). OpenAI-compatible clients
  (prism-ios, SDKs) only read `choices[].delta.content`, so stream-on looked empty. Plane now
  transforms Anthropic binding streams to OpenAI `chat.completion.chunk` frames + trailing usage
  + `[DONE]` before relay/meter (`src/anthropic-sse-to-openai.ts`). Non-Anthropic streams still
  pass through unmodified.
- **Anthropic non-stream extractText:** when the body has only `type:thinking` blocks (budget
  exhausted before text), fall back to thinking text instead of 502 "could not read as text".

## [0.4.16] - 2026-08-06

### Added

- **Google Play redeem** on `POST /v1/store/redeem` (`platform=google_play`,
  `purchase_token`, `product_id`). Verifies via Android Publisher when
  `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` is set; lab field path via `STORE_REDEEM_TRUST_DECODE`.


## [0.4.15] - 2026-08-06

### Added

- **App Store credit redeem:** `POST /v1/store/redeem` (device key). Accepts StoreKit 2
  `signed_transaction` JWS; maps `org.skyphusion.prism.credit.{5,20,50}` to prepaid micro-USD;
  idempotent on `appstore:<transactionId>`. Xcode StoreKit Configuration redeems without extra
  config; set `STORE_REDEEM_TRUST_DECODE=true` only for lab field-only tests.
- Unparks CONTRACT open decision #1 for **credit apply after purchase** (enrollment remains
  operator tokens; this is top-up, not enroll).

## [0.4.14] - 2026-08-05

### Fixed

- **Grok video (ZDR upload_url):** CF Unified Billing uses managed xAI credentials that are a
  **ZDR team**. xAI refuses video without `output.upload_url` ("Zero Data Retention teams must
  provide output.upload_url"). Plane now mints a short-lived HMAC ingress URL
  (`PUT /v1/media/ingress/{token}` → R2 `MEDIA`), passes it as `output.upload_url`, and returns a
  signed download URL (`GET /v1/media/{token}`) as `video`. Requires R2 binding `MEDIA` (bucket
  `prism-control-plane-media`). Other video models unchanged.

## [0.4.13] - 2026-08-05

### Added

- **Image reference input:** `POST /v1/images/generations` accepts optional `image` / `image_url`
  (https or data:) for i2i / edit. Provider field names mapped in `buildImageParams` (Google
  `image_input[]`, OpenAI `images[]`, xAI `image: { url }`, Flux 2 `input_image_0`).
  Many catalog image models are dual-mode (t2i + refs): Flux 2 multi-ref, nano-banana, gpt-image,
  Grok Imagine Image. Pure t2i (Flux-1 schnell, SDXL, Seedream, Recraft, Imagen, Leonardo) ignore refs.
- **`capabilities` on GET /v1/models:** `text-to-image`, `image-input` (optional ref / i2i),
  `text-to-video`, `image-input-required` (e.g. Hailuo). Client picker hints only.

## [0.4.12] - 2026-08-05

### Fixed

- **Image:** UB providers often return an **https URL**, not base64. That string was stuffed into
  `data[].b64_json`, so iOS clients failed to decode. URLs now go in `data[].url`; raw base64 stays
  in `b64_json`.
- **Video:** non-chat default upstream timeout **180s** (Seedance full/fast can exceed 120s).

## [0.4.11] - 2026-08-05

### Fixed

- **Video timeout:** non-chat doors no longer inherit `UPSTREAM_TIMEOUT_MS` (often 60s for chat).
  Only `NONCHAT_UPSTREAM_TIMEOUT_MS` or the **120s** default applies, so Seedance is not cut off
  after params succeed.

## [0.4.10] - 2026-08-05

### Fixed

- **Video:** Hailuo prompt-only returns clear `invalid_request` (i2v requires image). Non-chat doors
  use a **120s** default upstream timeout when `NONCHAT_UPSTREAM_TIMEOUT_MS` is unset (max 180s).

## [0.4.9] - 2026-08-05

### Fixed

- **Video t2v params (7003):** do not send Veo-only shape (`duration: "8s"`, `generate_audio`) to every model.
  CF schemas are `additionalProperties: false` and types differ: xAI Grok wants **integer** duration (1-15) and
  no `generate_audio`; Seedance/Hailuo/Runway/Alibaba get their own t2v fields. Veo keeps the string-duration
  shape. iOS clients posting only `{model,prompt}` were fine; the plane was rewriting the body wrong.

## [0.4.8] - 2026-08-05

### Fixed

- **Video t2v params:** match prism (`duration: "8s"`, `generate_audio`, full i2v shapes). Rebase xAI/Veo unit rates to 8s default.

## [0.4.7] - 2026-08-05

### Added

- **UB non-chat unit rates (unpark):** operator `unitPrice` for all catalog Unified Billing
  **image** (13), **video** (19), and **music** (1) models so `GET /v1/models` marks them
  `spendable: true` and `/v1/images|videos|music/generations` can meter. Per-request unit;
  video meters the door's default clip length (8s text-to-video). xAI image/video and several
  Google/OpenAI image rates track vendor docs; others are conservative operator estimates
  (refine via `POST /admin/model-prices` when gateway cost rows land). CONTRACT open decision 4
  updated.

### Removed

- **LLaVA 1.5** (`@cf/llava-hf/llava-1.5-7b-hf`): retired. Upstream hangs; vision covered by modern multimodal chat. Chat-door `image` field refused.

### Fixed

- **LLaVA:** use 120s upstream timeout (default 60s was cold-path 504).

### Fixed

- **Grok multi-agent:** xAI forbids chat completions (and binding chat body returns 400). Dispatch via
  **Responses API** on gateway `/grok/v1/responses` (`api: "responses"`, unprefixed model, no
  max_output_tokens, default `reasoning.effort: low`). See xAI multi-agent docs.

## [0.4.2] - 2026-08-05

### Fixed

- **Hard-fail chat models (smoke 2026-08-05):**
  - **Gemini 3.x:** `binding: true` (compat `google/*` = Invalid provider; several `google-ai-studio/*` fail keyless Authorization).
  - **gpt-5.5-pro:** `api: "responses"` → gateway `/openai/v1/responses` (chat completions 404 "not a chat model").
  - **Grok multi-agent:** first attempt used binding (still 400); fixed in follow-up.
  - **extractText:** reasoning_content / reasoning fallback, Responses `output_text`, Gemini candidates (fixes "unreadable" 502 for gpt-oss / qwen3 / glm reasoning bodies).
  - **llama-3.2-11b-vision:** on 403 model-agreement, REST `ai/run` with `{"prompt":"agree"}` then retry.

### Fixed (prior, shipped)

- **Grok + Fable chat on play-proxy.** Root causes measured against AI Gateway:
  - Public catalog ids `xai/grok-*` hit `/compat` as provider `xai` → **400 Invalid provider**. Compat expects **`grok/grok-*`**. Catalog `upstream` for Grok chat remapped; public `id` stays `xai/*` for clients.
  - **Grok 4.5** and **Claude Fable 5** still fail keyless `/compat` (no credentials / Invalid Anthropic API Key). Same as prism: dispatch via **`env.AI.run` binding** with `gateway: { id }` (catalog `binding: true`).
  - `outputTokenField` treats `grok/*` like OpenAI/xAI (`max_completion_tokens`).
  - `extractText` accepts Anthropic Messages `content[]` blocks from the binding path.
  - Runner re-allowlists `bindingModel` (`isAllowedBindingChatModel`); security FP notes for
    binding + `/compat` Authorization posture in `docs/security-false-positives.md`.

### Fixed (prior)

- **Dev plan `max_output_tokens` 1024 → 8192** (migration `0008`). 1024 was a provisional seed, not a normal chat ceiling; Opus/Sonnet on hard prompts burned the budget on invisible reasoning and returned empty content with `finish_reason=length`. Live D1 already applied; this lands the migration in git for deploy parity.

## [0.4.0] - 2026-08-05

Ship the commercial metering surface past the v0.3.0 voice/non-chat cut: rate refresh, reconcile cron, DO sqlite migration fix, and product decision parking.

### Added

- **`POST /admin/catalog/refresh`** -- pull chat token rates from AI Gateway `compat/models` into `model_prices` (dry-run default; does not rewrite `catalog.ts`).
- **Hourly reconcile cron** (`scheduled()`, `[triggers] crons = ["0 * * * *"]`) -- same `runReconcile` as admin POST; dry-run unless `RECONCILE_CRON_LIVE=true`.
- D1 migration path for STT tickets and unit prices already on main from the 0.3.x line; this tag ensures deploy carries wrangler DO + cron config.

### Fixed

- **SttSession Durable Object** registered as `new_sqlite_classes` (CF error 10099; KV-backed classes rejected).

### Docs / product

- Open decisions: enrollment, commercial plan numbers, and UB non-chat unit rates **deferred** until further development + hosted web client testing.
- Deployment identity **settled:** `play-proxy.skyphusion.org` (separate from play).

### Deploy notes

- Applies any pending D1 migrations on deploy.
- Cron is dry-run only until `RECONCILE_CRON_LIVE=true` is set on the Worker vars.
- After deploy: dry-run `POST /admin/catalog/refresh` and confirm `scheduled.reconcile_start` in logs.

## [0.3.0] - 2026-08-05

Unit-metered non-chat doors, Flux live STT, STT session tickets. See git history for PR #22.
### Fixed

- **Grok multi-agent:** xAI forbids chat completions (and binding chat body returns 400). Dispatch via
  **Responses API** on gateway `/grok/v1/responses` (`api: "responses"`, unprefixed model, no
  max_output_tokens, default `reasoning.effort: low`). See xAI multi-agent docs.

## [0.4.2] - 2026-08-05

### Fixed

- **Hard-fail chat models (smoke 2026-08-05):**
  - **Gemini 3.x:** `binding: true` (compat `google/*` = Invalid provider; several `google-ai-studio/*` fail keyless Authorization).
  - **gpt-5.5-pro:** `api: "responses"` → gateway `/openai/v1/responses` (chat completions 404 "not a chat model").
  - **Grok multi-agent:** first attempt used binding (still 400); fixed in follow-up.
  - **extractText:** reasoning_content / reasoning fallback, Responses `output_text`, Gemini candidates (fixes "unreadable" 502 for gpt-oss / qwen3 / glm reasoning bodies).
  - **llama-3.2-11b-vision:** on 403 model-agreement, REST `ai/run` with `{"prompt":"agree"}` then retry.

### Fixed (prior, shipped)

- **Grok + Fable chat on play-proxy.** Root causes measured against AI Gateway:
  - Public catalog ids `xai/grok-*` hit `/compat` as provider `xai` → **400 Invalid provider**. Compat expects **`grok/grok-*`**. Catalog `upstream` for Grok chat remapped; public `id` stays `xai/*` for clients.
  - **Grok 4.5** and **Claude Fable 5** still fail keyless `/compat` (no credentials / Invalid Anthropic API Key). Same as prism: dispatch via **`env.AI.run` binding** with `gateway: { id }` (catalog `binding: true`).
  - `outputTokenField` treats `grok/*` like OpenAI/xAI (`max_completion_tokens`).
  - `extractText` accepts Anthropic Messages `content[]` blocks from the binding path.
  - Runner re-allowlists `bindingModel` (`isAllowedBindingChatModel`); security FP notes for
    binding + `/compat` Authorization posture in `docs/security-false-positives.md`.

### Fixed (prior)

- **Dev plan `max_output_tokens` 1024 → 8192** (migration `0008`). 1024 was a provisional seed, not a normal chat ceiling; Opus/Sonnet on hard prompts burned the budget on invisible reasoning and returned empty content with `finish_reason=length`. Live D1 already applied; this lands the migration in git for deploy parity.

## [0.4.0] - 2026-08-05

Ship the commercial metering surface past the v0.3.0 voice/non-chat cut: rate refresh, reconcile cron, DO sqlite migration fix, and product decision parking.

### Added

- **`POST /admin/catalog/refresh`** -- pull chat token rates from AI Gateway `compat/models` into `model_prices` (dry-run default; does not rewrite `catalog.ts`).
- **Hourly reconcile cron** (`scheduled()`, `[triggers] crons = ["0 * * * *"]`) -- same `runReconcile` as admin POST; dry-run unless `RECONCILE_CRON_LIVE=true`.
- D1 migration path for STT tickets and unit prices already on main from the 0.3.x line; this tag ensures deploy carries wrangler DO + cron config.

### Fixed

- **SttSession Durable Object** registered as `new_sqlite_classes` (CF error 10099; KV-backed classes rejected).

### Docs / product

- Open decisions: enrollment, commercial plan numbers, and UB non-chat unit rates **deferred** until further development + hosted web client testing.
- Deployment identity **settled:** `play-proxy.skyphusion.org` (separate from play).

### Deploy notes

- Applies any pending D1 migrations on deploy.
- Cron is dry-run only until `RECONCILE_CRON_LIVE=true` is set on the Worker vars.
- After deploy: dry-run `POST /admin/catalog/refresh` and confirm `scheduled.reconcile_start` in logs.

## [0.3.0] - 2026-08-05

Unit-metered non-chat doors, Flux live STT, STT session tickets. See git history for PR #22.
