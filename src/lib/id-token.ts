import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature, type JsonWebKey } from "node:crypto";

/**
 * Sign in with Google / Apple: check the ID token the provider gave the person's browser or phone.
 *
 * The token is a JWT signed by the provider (RS256). Its signature is checked against the
 * provider's published keys (fetched once and cached), then the issuer, the audience (one of our
 * own client IDs — a token made for another app is refused) and the expiry.
 *
 * Every sign-in also carries a nonce we issued a moment before (signed with AUTH_SECRET, valid
 * 10 minutes) and that the provider copied into the token: a token taken from somewhere else can't
 * be replayed here.
 */

export type IdProvider = "google" | "apple";

const ISSUERS: Record<IdProvider, string[]> = {
  google: ["https://accounts.google.com", "accounts.google.com"],
  apple: ["https://appleid.apple.com"],
};
const JWKS_URL: Record<IdProvider, string> = {
  google: "https://www.googleapis.com/oauth2/v3/certs",
  apple: "https://appleid.apple.com/auth/keys",
};

type Jwk = JsonWebKey & { kid?: string; alg?: string };
type JwksFetcher = (url: string) => Promise<{ keys: Jwk[] }>;

const defaultFetcher: JwksFetcher = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`JWKS ${url}: HTTP ${r.status}`);
  return (await r.json()) as { keys: Jwk[] };
};
let fetchJwks: JwksFetcher = defaultFetcher;
const cache = new Map<IdProvider, { at: number; keys: Jwk[] }>();
const KEYS_TTL = 60 * 60_000;
const REFETCH_GAP = 60_000;

/** Tests: serve our own keys instead of Google's / Apple's. */
export function setJwksFetcherForTests(f: JwksFetcher | null) {
  fetchJwks = f ?? defaultFetcher;
  cache.clear();
}

async function keyFor(provider: IdProvider, kid: string): Promise<Jwk | null> {
  const hit = cache.get(provider);
  const found = hit?.keys.find((k) => k.kid === kid);
  if (hit && found && Date.now() - hit.at < KEYS_TTL) return found;
  // keys rotate: fetch again when the key is unknown (but not more than once a minute)
  if (hit && !found && Date.now() - hit.at < REFETCH_GAP) return null;
  const { keys } = await fetchJwks(JWKS_URL[provider]);
  cache.set(provider, { at: Date.now(), keys });
  return keys.find((k) => k.kid === kid) ?? null;
}

const part = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>;

export interface IdClaims {
  sub: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  nonce?: string;
  [k: string]: unknown;
}

/** Verify a provider's ID token for one of `audiences`; throws when anything is off. */
export async function verifyIdToken(provider: IdProvider, token: string, audiences: string[], now = Date.now()): Promise<IdClaims> {
  const bits = token.split(".");
  if (bits.length !== 3) throw new Error("Not a JWT");
  const [h, p, s] = bits;
  const header = part(h);
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("Unexpected token algorithm");
  const jwk = await keyFor(provider, header.kid);
  if (!jwk) throw new Error("Unknown signing key");
  const ok = verifySignature("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url"));
  if (!ok) throw new Error("Bad signature");
  const claims = part(p) as IdClaims;
  if (!ISSUERS[provider].includes(String(claims.iss))) throw new Error("Wrong issuer");
  const aud = Array.isArray(claims.aud) ? claims.aud.map(String) : [String(claims.aud)];
  if (!aud.some((a) => audiences.includes(a))) throw new Error("Token is for another app");
  const skew = 60;
  const t = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp + skew < t) throw new Error("Token expired");
  if (typeof claims.iat === "number" && claims.iat - skew > t) throw new Error("Token from the future");
  if (typeof claims.sub !== "string" || !claims.sub) throw new Error("No subject");
  return claims;
}

/* ------------------------------------------------------------------ nonce */

const NONCE_TTL = 10 * 60_000;
const mac = (secret: string, body: string) => createHmac("sha256", secret).update(`oauth-nonce:${body}`).digest("base64url");

/** A one-sign-in nonce: `<expires>.<random>.<signature>`. */
export function issueNonce(secret: string, now = Date.now()) {
  const body = `${now + NONCE_TTL}.${randomBytes(16).toString("base64url")}`;
  return `${body}.${mac(secret, body)}`;
}

/** True for a nonce we issued that hasn't expired. */
export function nonceValid(secret: string, nonce: string, now = Date.now()) {
  const bits = nonce.split(".");
  if (bits.length !== 3) return false;
  const [exp, rand, sig] = bits;
  if (!/^\d+$/.test(exp) || Number(exp) < now || !rand) return false;
  const want = Buffer.from(mac(secret, `${exp}.${rand}`));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}
