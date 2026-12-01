import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin, setupOrg } from "../helpers/api";
import { resetEnvCache } from "@/config/env";
import { setJwksFetcherForTests } from "@/lib/id-token";
import { setApplePostForTests } from "@/lib/apple";

/** Delete my account: what goes, what stays, when it is refused, and the Apple revoke. */

const del = (token: string, confirm = "DELETE") => api("POST", "/auth/delete-account", { token, body: { confirm } });
const preview = (token: string) => ok(api("GET", "/auth/delete-account", { token }));
const db = async () => (await import("@/lib/collections")).cols();

async function joinAndApprove(orgId: string, code: string, adminToken: string, name = "Second Person") {
  const u = await registerAndLogin(name);
  await ok(api("POST", "/organizations/join", { token: u.token, body: { code } }));
  const ms = await ok<any[]>(api("GET", `/orgs/${orgId}/memberships?status=pending`, { token: adminToken }));
  const m = ms.find((x) => x.user._id === u.userId);
  await ok(api("PATCH", `/orgs/${orgId}/memberships/${m._id}`, { token: adminToken, body: { action: "approve" } }));
  return { ...u, membershipId: m._id as string };
}

describe("delete my account", () => {
  it("needs DELETE typed, then removes the login and the Personal Hisab", async () => {
    const u = await registerAndLogin("Leaving Soon");
    const c = await db();
    const userId = new ObjectId(u.userId);
    await c.personalWallets.insertOne({ _id: new ObjectId(), userId, name: "Cash" } as never);
    await c.personalEntries.insertOne({ _id: new ObjectId(), userId, amountPaise: 100 } as never);

    expect((await del(u.token, "delete please")).status).toBe(422);
    const p = await preview(u.token);
    expect(p).toMatchObject({ blockers: [], mandalsDeleted: [], mandalsLeft: [] });

    await ok(del(u.token));
    expect(await c.users.findOne({ _id: userId })).toBeNull();
    expect(await c.personalWallets.countDocuments({ userId })).toBe(0);
    expect(await c.personalEntries.countDocuments({ userId })).toBe(0);
    expect(await c.sessions.countDocuments({ userId })).toBe(0);
    // signed out everywhere, and can't sign in again
    expect((await api("GET", "/auth/me", { token: u.token })).status).toBe(401);
    expect((await api("POST", "/auth/login", { body: { email: u.email, password: u.password } })).status).toBe(401);
    // the email is free for a new account
    expect((await api("POST", "/auth/register", { body: { name: "Back Again", email: u.email, password: "secret1234" } })).status).toBe(200);
  });

  it("the only admin of a Mandal others use must hand it over first; then the member record stays", async () => {
    const o = await setupOrg("Busy Mandal");
    const other = await joinAndApprove(o.orgId, o.code, o.admin.token);
    const p = await preview(o.admin.token);
    expect(p.blockers.map((b: { name: string }) => b.name)).toEqual(["Busy Mandal"]);
    const r = await del(o.admin.token);
    expect(r.status).toBe(409);
    expect(r.error?.message).toMatch(/Busy Mandal/);

    // make the other person admin: now it goes
    await ok(api("PATCH", `/orgs/${o.orgId}/memberships/${other.membershipId}`, { token: o.admin.token, body: { action: "change_role", role: "admin" } }));
    expect((await preview(o.admin.token)).mandalsLeft.map((m: { name: string }) => m.name)).toEqual(["Busy Mandal"]);
    const c = await db();
    const adminMember = await c.members.findOne({ organizationId: new ObjectId(o.orgId), userId: new ObjectId(o.admin.userId) });
    expect(adminMember).toBeTruthy();
    await ok(del(o.admin.token));

    // the Mandal and the member record stay (Mandal's books), just without the login
    expect(await c.organizations.findOne({ _id: new ObjectId(o.orgId) })).toBeTruthy();
    const kept = await c.members.findOne({ _id: adminMember!._id });
    expect(kept?.userId ?? null).toBeNull();
    expect(await c.organizationMemberships.countDocuments({ userId: new ObjectId(o.admin.userId) })).toBe(0);
    // the other admin carries on
    expect((await api("GET", `/orgs/${o.orgId}/members`, { token: other.token })).status).toBe(200);
  });

  it("a Mandal nobody else can sign in to is deleted with the account", async () => {
    const o = await setupOrg("Solo Mandal");
    const orgId = new ObjectId(o.orgId);
    const p = await preview(o.admin.token);
    expect(p.mandalsDeleted.map((m: { name: string }) => m.name)).toEqual(["Solo Mandal"]);
    await ok(del(o.admin.token));
    const c = await db();
    expect(await c.organizations.findOne({ _id: orgId })).toBeNull();
    expect(await c.members.countDocuments({ organizationId: orgId })).toBe(0);
    expect(await c.financialAccounts.countDocuments({ organizationId: orgId })).toBe(0);
    expect(await c.haptaSchemes.countDocuments({ organizationId: orgId })).toBe(0);
    // the platform admin who approved it is untouched
    expect((await api("GET", "/auth/me", { token: o.platformAdmin.token })).status).toBe(200);
  });

  it("a platform admin can't delete themselves here", async () => {
    const o = await setupOrg("Another Mandal");
    expect((await preview(o.platformAdmin.token)).platformAdmin).toBe(true);
    expect((await del(o.platformAdmin.token)).status).toBe(400);
  });
});

describe("Sign in with Apple: refresh token kept at sign-in, revoked on delete", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const appleKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const calls: { url: string; form: Record<string, string> }[] = [];

  beforeAll(() => {
    process.env.APPLE_CLIENT_IDS = "com.mandalhisab.app";
    process.env.APPLE_TEAM_ID = "TEAM123456";
    process.env.APPLE_KEY_ID = "KEY1234567";
    process.env.APPLE_PRIVATE_KEY = appleKey.replace(/\n/g, "\\n"); // as pasted into an env var
    resetEnvCache();
    setJwksFetcherForTests(async () => ({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" }] }));
    setApplePostForTests(async (url, form) => {
      calls.push({ url, form });
      return { ok: true, status: 200, json: async () => (url.endsWith("/auth/token") ? { refresh_token: "apple-refresh-1" } : {}) };
    });
  });
  afterAll(() => {
    for (const k of ["APPLE_CLIENT_IDS", "APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"]) delete process.env[k];
    resetEnvCache();
    setJwksFetcherForTests(null);
    setApplePostForTests(null);
  });

  it("exchanges the code, then revokes the token when the account is deleted", async () => {
    const { nonce } = await ok(api("POST", "/auth/oauth/nonce", { body: {} }));
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const head = b64({ alg: "RS256", kid: "k1" });
    const body = b64({ iss: "https://appleid.apple.com", aud: "com.mandalhisab.app", sub: "apple-del-1", email: "del@privaterelay.appleid.com", email_verified: "true", nonce, iat: now, exp: now + 600 });
    const idToken = `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
    const r = await ok(api("POST", "/auth/oauth", { body: { provider: "apple", idToken, nonce, code: "one-time-code-123", name: "Apple Person" } }));

    const token = calls.find((x) => x.url.endsWith("/auth/token"))!;
    expect(token.form).toMatchObject({ client_id: "com.mandalhisab.app", code: "one-time-code-123", grant_type: "authorization_code" });
    // the client secret is an ES256 JWT for our team and key
    const [h, p] = token.form.client_secret.split(".").slice(0, 2).map((x) => JSON.parse(Buffer.from(x, "base64url").toString()));
    expect(h).toMatchObject({ alg: "ES256", kid: "KEY1234567" });
    expect(p).toMatchObject({ iss: "TEAM123456", sub: "com.mandalhisab.app", aud: "https://appleid.apple.com" });

    await ok(del(r.token));
    const revoke = calls.find((x) => x.url.endsWith("/auth/revoke"))!;
    expect(revoke.form).toMatchObject({ client_id: "com.mandalhisab.app", token: "apple-refresh-1", token_type_hint: "refresh_token" });
  });
});
