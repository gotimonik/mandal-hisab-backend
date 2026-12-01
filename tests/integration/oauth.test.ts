import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { api, ok, registerAndLogin } from "../helpers/api";
import { resetEnvCache } from "@/config/env";
import { setJwksFetcherForTests } from "@/lib/id-token";

/**
 * Sign in / sign up with Google and Apple. Our own RSA key stands in for Google's and Apple's:
 * the JWKS fetch is pointed at it, and the ID tokens are signed with it.
 */

const GOOGLE_WEB = "web-client.apps.googleusercontent.com";
const APPLE_BUNDLE = "com.mandalhisab.app";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "test-key";

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(claims: Record<string, unknown>, key: KeyObject = privateKey, kid = KID) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "RS256", kid, typ: "JWT" });
  const body = b64({ iat: now, exp: now + 600, ...claims });
  return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url")}`;
}
const google = (c: Record<string, unknown>) => idToken({ iss: "https://accounts.google.com", aud: GOOGLE_WEB, email_verified: true, ...c });
const apple = (c: Record<string, unknown>) => idToken({ iss: "https://appleid.apple.com", aud: APPLE_BUNDLE, email_verified: "true", ...c });
const nonce = async () => (await ok(api("POST", "/auth/oauth/nonce", { body: {} }))).nonce as string;
const signIn = (body: Record<string, unknown>) => api("POST", "/auth/oauth", { body });

describe("sign in with Google / Apple", () => {
  beforeAll(() => {
    process.env.GOOGLE_CLIENT_IDS = `${GOOGLE_WEB}, ios-client.apps.googleusercontent.com`;
    process.env.APPLE_CLIENT_IDS = `${APPLE_BUNDLE},com.mandalhisab.web`;
    resetEnvCache();
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" };
    setJwksFetcherForTests(async () => ({ keys: [jwk] }));
  });
  afterAll(() => {
    delete process.env.GOOGLE_CLIENT_IDS;
    delete process.env.APPLE_CLIENT_IDS;
    resetEnvCache();
    setJwksFetcherForTests(null);
  });

  it("signs up a new person with Google: verified email, signed in straight away", async () => {
    const n = await nonce();
    const r = await ok(signIn({ provider: "google", nonce: n, idToken: google({ sub: "g-111", email: "Asha.Patel@Example.com", name: "Asha Patel", nonce: n }) }));
    expect(r.token).toBeTruthy();
    expect(r.user).toMatchObject({ name: "Asha Patel", email: "asha.patel@example.com", emailVerified: true });
    const me = await ok(api("GET", "/auth/me", { token: r.token }));
    expect(me.user?.email ?? me.email).toBe("asha.patel@example.com");

    // next time: the same account
    const n2 = await nonce();
    const again = await ok(signIn({ provider: "google", nonce: n2, idToken: google({ sub: "g-111", email: "asha.patel@example.com", nonce: n2 }) }));
    expect(again.user.id).toBe(r.user.id);
  });

  it("the sign-in page only signs in: no account is made there", async () => {
    const n = await nonce();
    const r = await signIn({ provider: "google", intent: "signin", nonce: n, idToken: google({ sub: "g-new-1", email: "nobody.yet@example.com", nonce: n }) });
    expect(r.status).toBe(404);
    expect(r.error?.code).toBe("NO_ACCOUNT");
    expect(r.error?.message).toMatch(/nobody.yet@example.com/);
    // an existing account (by email) still signs in from there
    const u = await registerAndLogin("Has Account");
    const n2 = await nonce();
    const ok2 = await ok(signIn({ provider: "google", intent: "signin", nonce: n2, idToken: google({ sub: "g-new-2", email: u.email, nonce: n2 }) }));
    expect(ok2.user.id).toBe(u.userId);
    // and the sign-up page makes the account
    const n3 = await nonce();
    const made = await ok(signIn({ provider: "google", intent: "signup", nonce: n3, idToken: google({ sub: "g-new-1", email: "nobody.yet@example.com", nonce: n3 }) }));
    expect(made.user.email).toBe("nobody.yet@example.com");
  });

  it("links to an existing email account (and keeps its password)", async () => {
    const u = await registerAndLogin("Bharat Shah");
    const n = await nonce();
    const r = await ok(signIn({ provider: "google", nonce: n, idToken: google({ sub: "g-222", email: u.email, nonce: n }) }));
    expect(r.user.id).toBe(u.userId);
    const pw = await api("POST", "/auth/login", { body: { email: u.email, password: u.password } });
    expect(pw.status).toBe(200);
  });

  it("an unverified email account loses its password when the real owner signs in with Google", async () => {
    const email = `squat${Date.now()}@example.com`;
    await ok(api("POST", "/auth/register", { body: { name: "Someone", email, password: "secret1234" } }));
    const n = await nonce();
    const r = await ok(signIn({ provider: "google", nonce: n, idToken: google({ sub: "g-333", email, nonce: n }) }));
    expect(r.user.emailVerified).toBe(true);
    const pw = await api("POST", "/auth/login", { body: { email, password: "secret1234" } });
    expect(pw.status).toBe(401);
  });

  it("Apple: the name comes from the app (first sign-in only), the id links later sign-ins", async () => {
    const n = await nonce();
    const r = await ok(signIn({ provider: "apple", nonce: n, name: "Chetna Shah", idToken: apple({ sub: "a-001.xyz", email: "abc123@privaterelay.appleid.com", nonce: n }) }));
    expect(r.user).toMatchObject({ name: "Chetna Shah", email: "abc123@privaterelay.appleid.com" });
    // later Apple sign-ins may carry no email at all
    const n2 = await nonce();
    const again = await ok(signIn({ provider: "apple", nonce: n2, idToken: apple({ sub: "a-001.xyz", nonce: n2 }) }));
    expect(again.user.id).toBe(r.user.id);
  });

  it("refuses tokens that aren't right", async () => {
    const n = await nonce();
    const claims = { sub: "g-999", email: "x@example.com", nonce: n };
    // made for another app
    expect((await signIn({ provider: "google", nonce: n, idToken: google({ ...claims, aud: "someone-else" }) })).status).toBe(401);
    // signed with another key
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    expect((await signIn({ provider: "google", nonce: n, idToken: idToken({ iss: "https://accounts.google.com", aud: GOOGLE_WEB, email_verified: true, ...claims }, other) })).status).toBe(401);
    // expired
    expect((await signIn({ provider: "google", nonce: n, idToken: google({ ...claims, exp: Math.floor(Date.now() / 1000) - 3600 }) })).status).toBe(401);
    // a nonce we didn't issue, or one that doesn't match the token
    expect((await signIn({ provider: "google", nonce: "1.2.3.made-up-nonce", idToken: google({ ...claims, nonce: "1.2.3.made-up-nonce" }) })).status).toBe(401);
    expect((await signIn({ provider: "google", nonce: n, idToken: google({ ...claims, nonce: await nonce() }) })).status).toBe(401);
    // Google token sent as Apple
    expect((await signIn({ provider: "apple", nonce: n, idToken: google(claims) })).status).toBe(401);
    // no verified email for a new person
    const r = await signIn({ provider: "google", nonce: n, idToken: google({ ...claims, email_verified: false }) });
    expect(r.status).toBe(400);
  });
});
