# Threat model: PRISM-E1 (open multimodal studio)

Tracking issue: skyphusion-labs/prism#256. Epic: skyphusion-labs/prism#251.
Written 2026-12-03 by ernst (security review lane). This is a design review. Nothing here was
tested against a live service.

Code read for this document:

- `prism-control-plane` at `d15fee6` (tag `v1.2.0`). Paths below with no prefix are in this repo.
- `prism` at `161e942` (`v1.4.1`). Paths in that repo are written `prism:src/...`.
- `prism-ios` and `prism-android` by code search only.

## What this document can not see

- It reads code and issue text. It does not know what the deployed Workers run, or how the live
  plans, flags and secrets are set.
- Self-signup, attestation, credit routing and share links do not exist yet. Findings on them are
  about the design in the epic issues. They are requirements, not observed bugs.
- This is not legal advice. Finding 18 names a decision that needs the owner and real counsel.

## What changes in this epic

Today a control plane account exists only when an operator makes one (`src/routes/clients.ts:3-7`,
`docs/CONTRACT.md:122-123`). Every spending caller was chosen by a person. The epic removes that
person:

| Story | New surface |
| --- | --- |
| prism-control-plane#135 | `POST /v1/signup` gives any verified identity an account, a `pcp_` key and trial credit |
| prism-control-plane#136, prism-ios#84, prism-android#99 | App Attest and Play Integrity decide who gets the trial |
| prism#263 | Playground signup makes a control plane account, with no attestation |
| prism#264 | Limits on the model paths the host pays for |
| prism#265, prism#268, prism-control-plane#138, prism-control-plane#139 | The playground spends plane credit for image, speech, video and music |
| prism#272 | Public read-only links to conversations and stored media |

## What we protect

1. Host money. The plane spends one shared Cloudflare token for every account
   (`src/index.ts:86-97`). Trial credit and every overshoot is paid by the host.
2. User credit and user keys. A `pcp_` key is a spend credential.
3. User content. Chats, uploads and generated media in the playground's D1 and R2.
4. The privacy invariant. No third-party telemetry, and no new store of data that tracks people.

## Who attacks

- **Farmer.** Scripts many signups to collect trial credit, then spends or resells it.
- **Modified client.** A repackaged, rooted, jailbroken or emulated app, or a script that speaks the API.
- **Paying abuser.** A real account that tries to get more than it paid for.
- **Stranger with a link.** Anyone who holds, guesses or finds a share link.
- **Content abuser.** Uses share links to publish harmful or illegal content on our domain.

## Findings

Severity is for the design as written in the epic, if it ships with no further control.

| # | Severity | Finding | Owner |
| --- | --- | --- | --- |
| 1 | High | Signup limits do not set a real price on an account | prism-control-plane |
| 2 | High | A trial account can spend several times its credit | prism-control-plane |
| 3 | High | Identity tokens and key minting on `POST /v1/signup` | prism-control-plane |
| 4 | High | Attestation gates: replay, fail-open, device reuse | prism-control-plane |
| 5 | Medium | Trial credit never expires and is granted again after deletion | prism-control-plane |
| 6 | Medium | Unmetered requests are free while reconcile is a dry run | prism-control-plane |
| 7 | Medium | Job holds, refunds, retries and media URLs | prism-control-plane |
| 8 | Medium | Video is one flat price for any duration | prism-control-plane |
| 9 | Medium | Play credit redeem is documented as live but has no route | prism-control-plane |
| 10 | Low | Limiter state keeps raw IP addresses with no pruning | prism-control-plane |
| 11 | Low | Large bodies are read before the caller is known | prism-control-plane |
| 12 | High | Playground signup has no bot check | prism |
| 13 | High | Provisioning a plane account from the playground | prism |
| 14 | High | Host-billed paths need a global cap, not only a per-user cap | prism |
| 15 | Medium | Credit routing must not trust URLs and bodies from the plane | prism |
| 16 | High | Share links: token, revocation and caching | prism |
| 17 | High | Shared media can run as script on the app origin | prism |
| 18 | Medium | Share links: what is exposed, and the abuse path | prism |

### 1. Signup limits do not set a real price on an account (High)

**Attack.** The farmer uses the cheapest door. prism-control-plane#136 says the playground path
"has no attestation, so it relies on the rate limits". Playground signup is a username and a
password with no email (`prism:src/auth.ts:72-74`, `prism:src/auth.ts:131-171`). Its only limit
is 10 signups per hour per IP (`prism:src/auth.ts:114-115`, `prism:src/auth.ts:146-147`). Both
repos key that limit on the full `cf-connecting-ip` value (`prism:src/auth.ts:106-108`,
`src/routes/shared.ts:113-115`, `src/rate-limit.ts:107-109`). One IPv6 /64 holds 2^64 addresses,
so one home line is an endless supply of buckets. A proxy pool does the same for IPv4. The
attestation gates on the store doors do not matter while this door is open.

**Control required.**

- Record the door on every account (`ios`, `android`, `web`). Set the trial amount per door.
- A global budget: a ceiling on trial credit granted per day, per door and in total. When it is
  reached, signup still works and grants zero credit. An operator switch stops trial grants at once.
- Key IP limits on the /64 for IPv6. Treat the per-IP limit as flood control only, never as the
  Sybil control.
- Limit by verified subject as well as by IP (prism-control-plane#135 already asks for this).
- The web door gets a bot check before it can reach the plane (finding 12).

### 2. A trial account can spend several times its credit (High)

**Attack.** The spend gate reserves nothing and allows a request while any credit is left
(`src/balance.ts:15-20`, `src/balance.ts:118`, `docs/CONTRACT.md:496-497`). Chat is admitted when
remaining credit is above zero (`src/routes/chat.ts:183-188`). A non-chat request is admitted when
one unit fits (`src/routes/nonchat.ts:235-259`). An account may hold 4 requests in flight
(`src/inflight.ts:42`). So an account with 1 micro-USD left can start 4 of the most expensive
chat requests its plan allows. An account with 0.50 USD left can start 4 jobs at 0.50 USD each.
The contract states this bound for accounts an operator chose. With open signup the farmer gets
it on every account: the loss per account is the trial credit plus up to 4 requests. The only
seeded plan allows the premium tier (`migrations/0005_dev_plan_all_chat_tiers.sql:13`), and the
catalog's largest unit price is 3.20 USD per request (`src/catalog.ts:1258`). The compare API
(prism#266) sends 2 to 4 requests at once by design, so it reaches the cap in normal use.

**Control required.**

- A dedicated trial plan. Standard tier only, a small `max_output_tokens`, no monthly allowance,
  and no model whose unit price is above the trial credit.
- An in-flight cap per plan. The trial plan's cap is 1. Today the cap is one value for the whole
  deployment (`src/inflight.ts:92`).
- Admit a request only when remaining credit covers its worst-case cost: the unit price times the
  units asked for, or `max_tokens` at the output rate plus the request size at the input rate.
  Hold that amount at admission and settle it when the charge is written. prism-control-plane#139
  asks for a hold on jobs; every door needs it for trial accounts.

### 3. Identity tokens and key minting on `POST /v1/signup` (High)

**Attack.** prism-control-plane#135 takes a Sign in with Apple or Google ID token. Three ways in:

- *Confused deputy.* A token issued to another app is a valid, signed token. If the audience is
  not checked against our own client ids, any app that offers Google sign-in can mint Prism accounts
  for its users.
- *Replay.* An ID token lives for minutes to an hour. A copy taken from a log, a proxy or a
  device mints a key for the victim's account. That key keeps working after the victim signs out.
- *Key minting.* If a repeat signup returns a new key each time, one identity makes unlimited
  keys. No cap on clients per account exists (`src/store-d1.ts:139-151`). A user can not revoke a
  key: revocation is an operator route only (`src/index.ts:76`, `src/index.ts:210-211`).

**Control required.**

- Verify signature against the provider's published keys, an algorithm allowlist, issuer,
  expiry, and audience equal to one of our own client ids. Refuse everything else.
- The server issues a single-use nonce. The ID token and the attestation must both carry it.
- Key accounts on (provider, subject). Never on email.
- A repeat signup for a known subject returns a clear refusal or rotates the key. Cap active keys
  per account. Add a user route to list and revoke the account's own keys.
- Never log the ID token, the nonce or the key.

### 4. Attestation gates: replay, fail-open, device reuse (High)

No attestation code exists yet in either client (code search, 2026-12-03). This finding is the
list the design must meet (prism-control-plane#136, prism-ios#84, prism-android#99).

**Attack.**

- *Replay.* An attestation or verdict that is not bound to a server challenge is captured once
  from a real device and sent with every scripted signup.
- *Fail-open.* The client reports "attestation not supported" or the verifier call fails, and the
  server grants the trial anyway. The attacker then only has to cause that state.
- *One device, many keys.* An App Attest key proves a real app on a real device. It does not
  prove a new device. One phone can make many keys. A device farm of one is enough.
- *Weak verdict.* On Android, basic integrity alone passes on rooted devices that hide root.
- *Lab mode.* A debug or sandbox acceptance path that a request can select by a field it sends.
- *Quota exhaustion.* The verifier calls a Google API with a daily quota. A flood of junk tokens
  spends the quota, and then every real signup fails or falls into the fail-open case.
- *Reviewer path.* A bypass made for App Review is found in the binary and used by everyone.

**Control required.**

- Server challenge, single use, short life, bound into the attestation and the signup request.
- iOS: verify the chain to Apple's App Attest root, the app id hash, the nonce, counter 0 at
  attestation and a rising counter on each assertion. Accept the production environment only.
  Store the key and allow one trial per key.
- iOS: use DeviceCheck's two per-device bits to record "trial granted". This is the control for
  one trial per device. The bits live at Apple, so we store no device id.
- Android: decode the verdict on the server. Check package name, signing certificate digest,
  request hash, freshness, `PLAY_RECOGNIZED`, at least `MEETS_DEVICE_INTEGRITY`, and a licensed
  install. Tie the trial to the Google subject from finding 3.
- Fail closed for credit. A verifier error, an unsupported device or a failed check gives an
  account with zero trial credit, or a refusal. It never gives the trial.
- No acceptance path chosen by request content. A lab mode is a deploy setting, and it is off in
  production.
- Rate-limit before the verifier call.
- A minimum app version, so an old build with a known weakness can not sign up.
- App Review uses an ordinary account made in advance with a fixed credit. No code path skips the gate.

### 5. Trial credit never expires and is granted again after deletion (Medium)

**Attack.** Signup credit is an ordinary prepaid grant (`src/routes/admin.ts:91-99`) and prepaid
credit never expires (`docs/CONTRACT.md:385-386`). Farmed accounts can be stockpiled and sold
later. Playground account deletion removes the user and the stored key
(`prism:src/auth.ts:265-325`) but tells the plane nothing, so the plane account lives on. A new
playground signup is a new subject, so delete and sign up again is a fresh trial.
prism-control-plane#135 also says to store "no data beyond the account id and the time", which
conflicts with one account per subject.

**Control required.**

- Trial credit is its own grant kind. It expires. It is spent before purchased credit. The trial
  plan has no monthly allowance.
- Keep a keyed hash of (provider, subject) after deletion, so a returning subject gets an account
  and no second trial. State this in the privacy notice. Store nothing else about the subject.
- Playground deletion revokes the plane key and closes the plane account (finding 13).

### 6. Unmetered requests are free while reconcile is a dry run (Medium)

**Attack.** A request the plane can not price is recorded unmetered with zero charge
(`docs/CONTRACT.md:523-533`). Reconciliation is what charges it later, and the scheduled run is a
dry run unless a flag is set (`src/index.ts:274-283`, `wrangler.example.toml:60-63`,
`wrangler.example.toml:85`). An attacker who finds any input that lands in the unmetered path
gets service the host pays for, on any number of trial accounts.

**Control required.**

- Scheduled reconcile runs live before self-signup opens.
- A ceiling on unmetered requests per account per day. A trial account that passes it is suspended.
- An alert when the unmetered count for the deployment rises.

### 7. Job holds, refunds, retries and media URLs (Medium)

**Attack.** prism-control-plane#139 adds a hold at job start and a refund when a job fails.

- A hold that is checked and written in two steps has the same race as today's gate.
- A refund for a job whose output was already written gives the user the output and the money.
- The playground calls the plane from a Workflow, and Workflows retry. The generation routes take
  no idempotency key (none in `src/routes/nonchat.ts` or `src/routes/chat.ts`), so a retry is a
  second charge and a second job.
- Media URLs are bearer links that last 24 hours and can not be revoked (`src/media.ts:15`).
  They are signed with a key derived from the upstream spend token (`src/media.ts:176-179`).

**Control required.**

- The hold and the balance check are one atomic write, like the in-flight claim.
- Refund only when no output exists. On refund, delete the object.
- An idempotency key on every generation route. A repeat returns the first job.
- A separate signing secret for media. A short life for URLs handed to the playground.
- Job ownership follows the account, so a rotated key (finding 3) does not strand paid work.
  Today it follows the client (`src/routes/jobs.ts:25`).

### 8. Video is one flat price for any duration (Medium)

**Attack.** The video door charges 1 unit per request (`src/routes/nonchat.ts:732-735`) while the
client picks the duration (`src/routes/nonchat.ts:723-724`). Limits reach 15 seconds on models
whose default is 5 (`src/video-duration.ts:29-31`, `src/video-duration.ts:53-60`). A caller who
always asks for the longest clip gets up to three times the priced output. With trial credit this
is free money for the farmer.

**Control required.** Price video by the duration asked for, at admission. Test each model's
longest duration against its charge.

### 9. Play credit redeem is documented as live but has no route (Medium)

**Finding.** `docs/CONTRACT.md:609-617` says `POST /v1/store/redeem` takes a Play purchase.
`src/google-play.ts:100` exports the verifier, and nothing calls it. The redeem route has no Play
branch. Read from code: an Android purchase is not credited. This is a money defect for a paying user, not an attack.
It matters here because the epic sends store users to this route (prism-control-plane#137).

**Control required.** Wire and test the Play path, or correct the contract. Verify on the server:
package name, product id, purchased state, and one grant per order id.

### 10. Limiter state keeps raw IP addresses with no pruning (Low)

**Finding.** Enrollment buckets are keyed `enroll:<ip>` (`src/rate-limit.ts:107-109`). Nothing
deletes rows from `rate_buckets` (no `DELETE` in `src/store-d1.ts`). The playground fixed the
same defect in prism#192. Self-signup adds more of this state: IP buckets, subject hashes,
attestation key ids. Without a rule, the abuse controls become a store that tracks people.

**Control required.**

- Prune limiter rows after their window. Key them on a salted hash, with a salt that rotates.
- Store no device id. Store attestation key ids hashed.
- Funnel counters (prism#259) are counts only.
- Update the privacy notices in both repos before signup opens.

### 11. Large bodies are read before the caller is known (Low)

**Finding.** The non-chat doors read and parse up to 4 MiB before authentication
(`src/routes/nonchat.ts:53`, `src/routes/nonchat.ts:74-77`). A stranger with no key can make the
Worker buffer and parse that on every request.

**Control required.** Authenticate first on doors with a large body cap.

### 12. Playground signup has no bot check (High)

**Attack.** See finding 1. After prism#263, each playground signup is worth trial credit. The
signup route has no challenge (`prism:src/auth.ts:131-171`). The README names Turnstile as a
follow-on (`prism:src/rate-limit.ts:4-5`).

**Control required.**

- Cloudflare Turnstile on signup, verified on the server before the user row is written.
  Turnstile is the host's own platform, so it adds no third party. Self-hosters can leave it off.
- Key the per-IP limit on the /64 for IPv6.
- No plane account is made until the check passes.

### 13. Provisioning a plane account from the playground (High)

**Attack.**

- *The service credential.* The plane must trust the playground's word that a user signed up. If
  that trust is a static bearer, whoever holds it mints unlimited accounts with trial credit.
  The operator token must not be used for this: it also grants credit and sets prices
  (`src/routes/admin.ts:31-60`).
- *Keys at rest.* The playground stores each user's `pcp_` key as plain text in D1
  (`prism:src/user-prefs.ts:69-72`). After prism#263 that table holds a spend credential for every
  user. One database read is every account.
- *Deletion.* Deleting a playground account leaves the plane account and its key alive (finding 5).

**Control required.**

- A dedicated credential for playground signup. It can call signup and nothing else. The plane
  rate-limits it and caps its daily grants (finding 1).
- The plane enforces one account per playground user. The playground is not trusted to.
- Encrypt stored keys with a key held as a Worker secret. Never return the key to the browser
  (already true: `prism:src/routes/prefs.ts:28`).
- Account deletion revokes the key and closes the plane account.

### 14. Host-billed paths need a global cap, not only a per-user cap (High)

**Attack.** prism#264 adds a per-user daily limit to the paths that run on the host's binding:
FLUX.2 and Phoenix (`prism:src/routes/chat.ts:630-631`, `prism:src/routes/chat.ts:697-705`),
Deepgram file transcription (`prism:src/routes/chat.ts:920-923`), and the live voice socket
(`prism:src/stt-session.ts:73-75`). A per-user limit times unlimited users is no limit
(finding 1). The live voice session in the playground has no maximum length in
`prism:src/stt-session.ts`; the plane's session ends at 15 minutes (`src/stt-session.ts:28`).
After prism#263 a trial key may be all a user needs to pass the inference gate.

**Control required.**

- A per-user daily limit and a global daily budget for each host-billed path. When the global
  budget is reached the path answers 429 for everyone, and an operator switch turns a path off.
- Count with one atomic write. If the counter can not be written, refuse.
- A hard maximum length for a live voice session.
- When prism#265 lands, credit users reach these models through the plane, where they are metered.
  The host-billed path is then not open to a user whose only credential is a trial key.

### 15. Credit routing must not trust URLs and bodies from the plane (Medium)

**Attack.** prism-control-plane#138 returns "the binary or a short-lived URL". The playground
then fetches that URL and stores the bytes. The plane can return a provider's URL as-is when its
own rehost fails (`src/routes/nonchat.ts:1107`). The playground's allowlist covers three fixed
plane paths only (`prism:src/control-plane.ts:15-17`, `prism:src/control-plane.ts:122`). A fetch
of whatever URL arrives is a server-side request the caller steers.

**Control required.**

- Fetch media only from the allowlisted plane origin. Follow no redirect that leaves it.
- A size cap and a content type allowlist on what is stored (see finding 17).
- Send an idempotency key with each job (finding 7).
- The `pcp_` key stays on the server. It is never sent to the browser or put in a URL.

### 16. Share links: token, revocation and caching (High)

**Attack.**

- *Enumeration.* History ids are sequential integers (`prism:src/index.ts:271`). Conversation ids
  can be chosen by the client (`prism:src/routes/chat.ts:225`). A share link built on either is
  guessable.
- *Revocation that does not hold.* A cached copy at the edge or in a browser outlives the revoke.
  Deleting a conversation or an account must also end its links: the deletion cascade
  (`prism:src/auth.ts:265-325`) does not know about shares yet.
- *Scope creep.* The artifact route serves any R2 key to its owner (`prism:src/index.ts:289-291`,
  `prism:src/routes/artifacts.ts:25-28`). If a share token is accepted there, one link may open
  objects the user never shared.

**Control required.**

- The token is at least 128 random bits, made by the server, stored hashed. Never a row id.
- One answer, 404, for unknown, revoked and expired tokens. Rate-limit the public route.
- A share names an exact list of turns and objects, fixed when it is made. Turns added later are
  not shared. The public route serves only objects on that list, and checks ownership when the
  share is made.
- `cache-control: no-store` on every shared response.
- Revoke on conversation delete and on account delete. Test both.
- The public route ignores the session cookie and offers no action that changes state.

### 17. Shared media can run as script on the app origin (High)

**Attack.** An uploaded image keeps the content type the client put in its data URL
(`prism:src/utils.ts:12-16`, `prism:src/routes/chat.ts:262-265`, `prism:src/routes/shared.ts:192-197`).
The artifact route serves it inline with that type (`prism:src/routes/artifacts.ts:36`,
`prism:src/routes/artifacts.ts:43`). The content security policy is set on HTML assets only
(`prism:src/index.ts:313`, `prism:src/index.ts:330`), and `nosniff` comes from an edge rule that
a self-hosted instance does not have (`prism:src/index.ts:304-306`). Today only the owner can
open the object, so this harms nobody. With share links, an attacker uploads a file typed as
HTML or SVG, shares it, and a signed-in visitor runs the attacker's script on the playground
origin. That script can read the visitor's chats and spend the visitor's credit.

**Control required.**

- Allowlist content types when an object is stored and when it is served. Refuse the rest.
- Serve shared objects with `content-disposition: attachment` or a sandbox policy, and set
  `x-content-type-options: nosniff` in the Worker.
- Prefer a separate origin for shared content, with no session cookie.
- The shared conversation page renders model and user text as text. Test it with script payloads.

### 18. Share links: what is exposed, and the abuse path (Medium)

**Attack.**

- *More than the user meant.* A conversation can hold the system prompt, retrieved document text,
  uploaded images with location data, a project name and the username.
- *Token leak.* The token sits in the URL. It reaches other sites in the `Referer` header when a
  visitor clicks a link in the shared text, and it sits in logs and browser history.
- *Publishing harm.* Share links make the host a publisher of user content on its own domain.
  The content abuser uses them for phishing pages, harassment, or illegal images.

**Control required.**

- Before sharing, show the user exactly what will be public. Leave out the system prompt,
  retrieved text, input attachments and the username unless the user adds them. Strip image metadata.
- `referrer-policy: no-referrer` and `x-robots-tag: noindex` on shared pages. Consider carrying
  the token in the URL fragment and sending it in a header.
- A report link on every shared page. An operator route that takes a link down at once.
- Links expire by default.
- Update the acceptable use and privacy notices before launch.
- **Owner decision, with counsel.** What the host must do when it learns a shared link holds
  illegal content, child sexual abuse material above all: removal, preservation and reporting.
  This document does not answer that. It must be answered before share links ship.

## Controls the self-signup design must include

For prism-control-plane#134 (`docs/CONTRACT.md`). Each maps to a finding above.

1. A door field on every account, and a trial amount per door (1).
2. A global daily trial budget per door and in total, plus an operator stop switch (1).
3. IP limits keyed on /64 for IPv6, and a limit per verified subject (1).
4. A dedicated trial plan: standard tier, small output cap, no monthly allowance, no model priced
   above the trial (2).
5. An in-flight cap per plan, 1 for trial (2).
6. Admission holds the worst-case cost for trial accounts on every door (2).
7. ID token checks: signature, algorithm allowlist, issuer, expiry, audience is ours (3).
8. A single-use server nonce bound into the ID token and the attestation (3, 4).
9. Accounts keyed on (provider, subject). Repeat signup does not mint unlimited keys. A cap on
   active keys and a user revoke route (3).
10. App Attest verification as listed in finding 4, plus DeviceCheck bits for one trial per device (4).
11. Play Integrity verification as listed in finding 4, tied to the Google subject (4).
12. Fail closed: no verified attestation means no trial credit (4).
13. No acceptance path selected by request content. Lab modes are deploy settings, off in production (4).
14. Rate limit before any call to Apple or Google (4).
15. The App Review path is an ordinary account made in advance (4).
16. Trial credit is its own grant kind and expires (5).
17. A keyed hash of the subject survives deletion, and the privacy notice says so (5).
18. Scheduled reconcile is live, and unmetered requests per account have a ceiling (6).
19. Playground signup uses its own credential, limited to signup, with its own budget (13).
20. Limiter and attestation state is hashed, pruned and stated in the privacy notice (10).
21. A redeemed store purchase is bound to the account that bought it.
22. App Store and Play refunds are handled: the plane learns of a refund and adjusts the credit.

## Not covered

- Team workspaces, SSO, tool use and MCP in chat. They are out of the epic.
- The store review rules and the licence questions in prism-ios#86 and prism-android#101.
- Any live test. Each security story still gets its own review before merge, as the epic says.
