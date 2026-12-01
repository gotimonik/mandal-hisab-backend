import { createPrivateKey, sign } from "node:crypto";
import { env } from "@/config/env";

/**
 * Sign in with Apple: the server side Apple asks for when an account is deleted.
 *
 * At sign-in the app / website gets a one-time authorization code from Apple. We swap it for a
 * refresh token (kept on the user) and, when they delete their account, ask Apple to revoke it —
 * the app then disappears from their Apple ID's "Sign in with Apple" list.
 *
 * Both calls are authenticated with a short-lived "client secret": a JWT signed (ES256) with the
 * Sign in with Apple key from Apple Developer (APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY).
 * Without them nothing is exchanged or revoked; sign-in and deletion still work.
 */

const APPLE = "https://appleid.apple.com";

type Post = (url: string, form: Record<string, string>) => Promise<{ ok: boolean; status: number; json(): Promise<Record<string, unknown>> }>;
const defaultPost: Post = (url, form) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form), signal: AbortSignal.timeout(10_000) });
let post: Post = defaultPost;

/** Tests: answer Apple's calls ourselves. */
export function setApplePostForTests(p: Post | null) {
  post = p ?? defaultPost;
}

export function appleKeyConfigured() {
  const e = env();
  return !!(e.APPLE_TEAM_ID && e.APPLE_KEY_ID && e.APPLE_PRIVATE_KEY);
}

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** The client secret for `clientId` (the bundle ID or the Services ID), valid 5 minutes. */
export function appleClientSecret(clientId: string, now = Date.now()) {
  const e = env();
  const iat = Math.floor(now / 1000);
  const body = `${b64({ alg: "ES256", kid: e.APPLE_KEY_ID })}.${b64({ iss: e.APPLE_TEAM_ID, iat, exp: iat + 300, aud: APPLE, sub: clientId })}`;
  // the .p8 file's text; "\n" may arrive written out in an environment variable
  const key = createPrivateKey(e.APPLE_PRIVATE_KEY!.replace(/\\n/g, "\n"));
  return `${body}.${sign("sha256", Buffer.from(body), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

/** Swap a sign-in's authorization code for a refresh token (null when it can't be done). */
export async function appleRefreshToken(code: string, clientId: string, redirectUri?: string): Promise<string | null> {
  if (!appleKeyConfigured()) return null;
  try {
    const form: Record<string, string> = { client_id: clientId, client_secret: appleClientSecret(clientId), code, grant_type: "authorization_code" };
    if (redirectUri) form.redirect_uri = redirectUri;
    const r = await post(`${APPLE}/auth/token`, form);
    if (!r.ok) {
      console.warn("[apple] code exchange failed", r.status, await r.json().catch(() => ({})));
      return null;
    }
    const data = await r.json();
    return typeof data.refresh_token === "string" ? data.refresh_token : null;
  } catch (e) {
    console.warn("[apple] code exchange failed", e);
    return null;
  }
}

/** Revoke a refresh token (account deletion). Returns whether Apple accepted it. */
export async function appleRevoke(refreshToken: string, clientId: string): Promise<boolean> {
  if (!appleKeyConfigured()) return false;
  try {
    const r = await post(`${APPLE}/auth/revoke`, { client_id: clientId, client_secret: appleClientSecret(clientId), token: refreshToken, token_type_hint: "refresh_token" });
    if (!r.ok) console.warn("[apple] revoke failed", r.status);
    return r.ok;
  } catch (e) {
    console.warn("[apple] revoke failed", e);
    return false;
  }
}
