// The playground credential: `pcs_<id>_<secret>` (prism-control-plane#160, control 19).
//
// It lets the playground Worker call POST /v1/signup (provider "playground") and POST /v1/signup/close,
// and NOTHING else. The prefix differs from `pcp_` on purpose: parseClientKey (src/auth.ts) refuses any
// bearer that does not start with `pcp_`, so every client route refuses a `pcs_` credential as a
// malformed bearer, and requireOperator compares against ADMIN_TOKEN, so the operator surface refuses it
// too. The reverse holds as well: this module accepts only `pcs_`, so a `pcp_` key and the operator
// token are refused on the web door. tests/signup-credential.test.ts pins both directions, route by route.
//
// Same two-part shape as a client key, for the same reason: `id` (16 hex, NOT secret) selects exactly one
// candidate row, then the secret's SHA-256 is compared in constant time against that one stored hash.
// Only the hash is stored (migration 0014), so a leaked table is not a set of usable credentials.

import { bearerFromRequest } from "./auth";
import { constantTimeEqual, newKeyId, randomSecret, sha256Hex } from "./crypto";
import type { ControlPlaneStore, SignupCredentialRow } from "./store";

export const SIGNUP_CREDENTIAL_PREFIX = "pcs";
const ID_RE = /^[0-9a-f]{16}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

export interface ParsedSignupCredential {
  id: string;
  secret: string;
}

/** Shape check only. Junk is refused with no D1 read, so a flood of garbage costs no queries. */
export function parseSignupCredential(raw: string): ParsedSignupCredential | null {
  const first = raw.indexOf("_");
  if (first < 0 || raw.slice(0, first) !== SIGNUP_CREDENTIAL_PREFIX) return null;
  const second = raw.indexOf("_", first + 1);
  if (second < 0) return null;
  const id = raw.slice(first + 1, second);
  const secret = raw.slice(second + 1);
  if (!ID_RE.test(id) || !SECRET_RE.test(secret)) return null;
  return { id, secret };
}

export function formatSignupCredential(id: string, secret: string): string {
  return `${SIGNUP_CREDENTIAL_PREFIX}_${id}_${secret}`;
}

/** True when the request carries a bearer that has the `pcs_` shape. No D1 read, no verification. */
export function hasWellFormedSignupBearer(request: Request): boolean {
  const bearer = bearerFromRequest(request);
  return bearer !== null && parseSignupCredential(bearer) !== null;
}

export interface MintedSignupCredential {
  id: string;
  /** The plaintext bearer. Exists in the mint response and nowhere else, ever. */
  key: string;
  secretHash: string;
}

export async function mintSignupCredential(): Promise<MintedSignupCredential> {
  const id = newKeyId();
  const secret = randomSecret();
  return { id, key: formatSignupCredential(id, secret), secretHash: await sha256Hex(secret) };
}

export type SignupCredentialResult = { ok: true; credential: SignupCredentialRow } | { ok: false };

/**
 * A hash no real secret produces. Compared against when the id is unknown, so an unknown id and a wrong
 * secret both run exactly one constant-time compare and cost the same.
 */
const ABSENT_SECRET_HASH = "0".repeat(64);

/**
 * Verify the request's `pcs_` credential. ONE answer for every failure (missing, malformed, unknown,
 * wrong secret, revoked), so this route is not an oracle for which ids exist.
 *
 * `compare` is a parameter ONLY so a test can prove the compare runs on every path that gets past the
 * shape check, including an unknown id. Production passes nothing and gets constantTimeEqual.
 *
 * Revocation is read AFTER the compare, as in resolveClient: checking it first would tell a holder of only
 * an id whether that credential had been revoked.
 */
export async function verifySignupCredential(
  store: ControlPlaneStore,
  request: Request,
  compare: (a: string, b: string) => boolean = constantTimeEqual,
): Promise<SignupCredentialResult> {
  const bearer = bearerFromRequest(request);
  const parsed = bearer ? parseSignupCredential(bearer) : null;
  if (!parsed) return { ok: false };
  const row = await store.getSignupCredential(parsed.id);
  const presented = await sha256Hex(parsed.secret);
  const matches = compare(presented, row?.secret_hash ?? ABSENT_SECRET_HASH);
  if (!row || !matches) return { ok: false };
  if (row.revoked_at !== null || row.door !== "web") return { ok: false };
  return { ok: true, credential: row };
}
