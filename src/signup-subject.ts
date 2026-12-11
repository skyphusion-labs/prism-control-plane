// Subject identity for the signup doors: the web subject format, the versioned HMAC keys, and the IP prefix.
//
// The plane never stores a subject. It stores HMAC-SHA256(key, provider || ":" || subject), hex, so a
// leaked table does not list who signed up. docs/CONTRACT.md, "Identity and repeat signup" and "The
// subject hash", is the contract for everything here.

import { sha256Hex } from "./crypto";

/**
 * The only web subject the plane accepts (finding D10): `usr_` and exactly 24 lowercase hex characters,
 * 96 random bits. The plane can not verify the subject, because the only proof is the caller's
 * credential, so the format is the one thing it can check. Anything else is refused before any write.
 */
export const WEB_SUBJECT_RE = /^usr_[0-9a-f]{24}$/;
export const WEB_PROVIDER = "playground";

export interface HmacKey {
  version: string;
  secret: string;
}

const VERSION_RE = /^[A-Za-z0-9]{1,8}$/;
const HMAC_SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;

/**
 * Parse SIGNUP_HMAC_SECRETS: `v2:<secret>,v1:<secret>`. The first key is current; every listed key is live.
 *
 * Returns null on ANY problem (unset, an entry with no version, a short secret, a repeated version) and
 * never a partial list: a half-parsed secret list would hash subjects under a key nobody meant to use,
 * and every subject would then look new (a second trial for all). Null closes the door.
 */
export function parseHmacKeys(raw: string | undefined): HmacKey[] | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const keys: HmacKey[] = [];
  for (const entry of text.split(",")) {
    const cut = entry.indexOf(":");
    if (cut < 0) return null;
    const version = entry.slice(0, cut).trim();
    const secret = entry.slice(cut + 1).trim();
    if (!VERSION_RE.test(version) || !HMAC_SECRET_RE.test(secret)) return null;
    if (keys.some((k) => k.version === version)) return null;
    keys.push({ version, secret });
  }
  return keys.length > 0 ? keys : null;
}

function hex(bytes: ArrayBuffer): string {
  let out = "";
  for (const b of new Uint8Array(bytes)) out += b.toString(16).padStart(2, "0");
  return out;
}

/** HMAC-SHA256(key, provider || ":" || subject), hex. */
export async function subjectHash(key: HmacKey, provider: string, subject: string): Promise<string> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", material, new TextEncoder().encode(`${provider}:${subject}`));
  return hex(mac);
}

export interface VersionedHash {
  version: string;
  hash: string;
}

/** The subject's hash under EVERY live key version, current first. A lookup matches any of them. */
export async function subjectHashes(keys: HmacKey[], provider: string, subject: string): Promise<VersionedHash[]> {
  return await Promise.all(keys.map(async (key) => ({ version: key.version, hash: await subjectHash(key, provider, subject) })));
}

/**
 * The IP prefix a flood limit keys on: the full address for IPv4, the /64 for IPv6. One home line holds
 * 2^64 IPv6 addresses, so a limit on the full address is no limit. Anything unparseable is returned as is,
 * so junk still lands in one bucket per distinct value rather than escaping the limiter.
 */
export function ipPrefix(raw: string | null): string {
  const ip = (raw ?? "").trim().toLowerCase().split("%")[0];
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  let groups: string[];
  if (ip.includes("::")) {
    const [head, tail] = ip.split("::", 2);
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const fill = 8 - left.length - right.length;
    if (fill < 1) return ip;
    groups = [...left, ...Array<string>(fill).fill("0"), ...right];
  } else {
    groups = ip.split(":");
  }
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
}

/**
 * The limiter bucket for one IP prefix. HASHED with a salt that rotates daily (the UTC date), so no limiter
 * row holds a raw address and yesterday's rows can not be joined to today's. `salt` is the current HMAC
 * secret when there is one; the date alone still rotates it when there is not.
 */
export async function floodBucket(salt: string, utcDate: string, prefix: string): Promise<string> {
  return `signup-ip:${(await sha256Hex(`${salt}|${utcDate}|${prefix}`)).slice(0, 32)}`;
}
