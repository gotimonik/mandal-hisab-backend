import { beforeAll, describe, expect, it } from "vitest";
import { addUser, api, ok, registerAndLogin, setupOrg, uniq } from "../helpers/api";

/** Removing a member added by mistake: the usual case is a second record made by accepting a join request. */

const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

describe("removing a member added by mistake", () => {
  let o: Awaited<ReturnType<typeof setupOrg>>;
  const get = (p: string, token = o.admin.token) => api("GET", `/orgs/${o.orgId}${p}`, { token });
  const post = (p: string, body: unknown = {}, token = o.admin.token) => api("POST", `/orgs/${o.orgId}${p}`, { token, body });
  const add = async (name: string, extra = {}) => (await ok(post("/members", { name, inviteToApp: false, ...extra })))._id as string;
  const names = async () => (await ok(get("/members?pageSize=100"))).items.map((m: { name: string }) => m.name) as string[];

  /** someone asks to join and is accepted as a new member */
  async function joinAsNew(name: string) {
    const u = await registerAndLogin(name);
    await ok(api("POST", "/organizations/join", { token: u.token, body: { code: o.code } }));
    const ms = (await ok(get("/memberships?status=pending"))).find((m: { user: { _id: string } }) => m.user._id === u.userId);
    await ok(api("PATCH", `/orgs/${o.orgId}/memberships/${ms._id}`, { token: o.admin.token, body: { action: "approve", role: "member", createMember: true } }));
    const id = (await ok(api("GET", `/orgs/${o.orgId}/me`, { token: u.token }))).member._id as string;
    return { ...u, memberId: id };
  }

  beforeAll(async () => {
    o = await setupOrg("Remove Mandal");
    await ok(post("/monthly-hapta", { amount: "500", startMonth: today().slice(0, 7) }));
  });

  it("removes the duplicate and moves the login to the original record", async () => {
    const original = await add("કિરણ શાહ");
    await add("Bhavesh Patel");
    const dup = await joinAsNew("Kiran Shah");
    expect(await names()).toEqual(expect.arrayContaining(["કિરણ શાહ", "Kiran Shah"]));

    const st = await ok(get(`/members/${dup.memberId}/removal`));
    expect(st).toMatchObject({ canRemove: true, blockers: [], suggestedId: original, login: { name: "Kiran Shah", role: "member", isSelf: false } });

    expect((await post(`/members/${dup.memberId}/remove`)).status).toBe(400); // must say what happens to the login
    expect((await post(`/members/${dup.memberId}/remove`, { login: "move" })).status).toBe(400);
    expect((await post(`/members/${dup.memberId}/remove`, { login: "move", moveToMemberId: dup.memberId })).status).toBe(400);
    await ok(post(`/members/${dup.memberId}/remove`, { login: "move", moveToMemberId: original }));

    expect(await names()).not.toContain("Kiran Shah");
    expect((await get(`/members/${dup.memberId}`)).status).toBe(404);
    // they now see the original record when they sign in
    expect((await ok(get("/me", dup.token))).member).toMatchObject({ _id: original, userId: dup.userId });
    expect((await post(`/members/${dup.memberId}/remove`, { login: "move", moveToMemberId: original })).status).toBe(404);
    const log = await ok(get("/audit-logs?entityType=member"));
    expect(log[0]).toMatchObject({ action: "member.remove", before: { name: "Kiran Shah" } });
  });

  it("won't move a login onto a record someone else signs in with, and changes nothing", async () => {
    const taken = await add("Asha Mehta");
    await addUser(o.orgId, o.code, o.admin.token, "member", taken);
    const dup = await joinAsNew("Asha Mehta");
    const st = await ok(get(`/members/${dup.memberId}/removal`));
    expect(st.moveTo.map((m: { _id: string }) => m._id)).not.toContain(taken);
    expect((await post(`/members/${dup.memberId}/remove`, { login: "move", moveToMemberId: taken })).status).toBe(409);
    expect((await get(`/members/${dup.memberId}`)).status).toBe(200);
    expect((await ok(get("/me", dup.token))).member._id).toBe(dup.memberId);
  });

  it("can turn the login off, or keep it without a member record", async () => {
    const a = await joinAsNew("Wrong Person");
    await ok(post(`/members/${a.memberId}/remove`, { login: "deactivate" }));
    expect((await get("/me", a.token)).status).toBe(404); // the Mandal is hidden from them now
    const b = await joinAsNew("Only Looks");
    await ok(post(`/members/${b.memberId}/remove`, { login: "keep" }));
    expect(await ok(get("/me", b.token))).toMatchObject({ member: null, linked: false });
    expect(await names()).not.toEqual(expect.arrayContaining(["Wrong Person"]));
  });

  it("an admin can't turn off their own login", async () => {
    const mine = (await ok(get("/me"))).member;
    if (!mine) return;
    expect((await post(`/members/${mine._id}/remove`, { login: "deactivate" })).status).toBe(400);
  });

  it("a member without a login goes with their unpaid hapta and pending invitation", async () => {
    const { cols } = await import("@/lib/collections");
    const { ObjectId } = await import("mongodb");
    const id = await add("Typed Twice", { email: "typed.twice@example.com", inviteToApp: true });
    const c = await cols();
    const memberId = new ObjectId(id);
    expect(await c.invitations.countDocuments({ memberId, status: "pending" })).toBe(1);
    expect(await c.installments.countDocuments({ memberId })).toBeGreaterThan(0);
    await ok(post(`/members/${id}/remove`, { reason: "Added twice" }));
    expect(await c.installments.countDocuments({ memberId })).toBe(0);
    expect(await c.memberSchemeEnrollments.countDocuments({ memberId })).toBe(0);
    expect(await c.invitations.countDocuments({ memberId, status: "pending" })).toBe(0);
  });

  it("refuses while there is money on the record; fine again once those entries are deleted", async () => {
    const id = await add("Has Money");
    await ok(post("/cashbook/entries", { direction: "in", amount: "5000", date: today(), description: "Opening cash", idempotencyKey: uniq("ce") }));
    await ok(post("/fund-loans", { memberId: id, amount: "1000", date: today(), monthlyRate: "1", idempotencyKey: uniq("fl") }));
    const st = await ok(get(`/members/${id}/removal`));
    expect(st.canRemove).toBe(false);
    expect(st.money).toContain("upad");
    expect((await post(`/members/${id}/remove`)).status).toBe(409);
    expect(await names()).toContain("Has Money");

    const txns = (await ok(get(`/transactions?memberId=${id}`))).items;
    expect((await ok(post("/transactions/erase", { ids: txns.map((t: { _id: string }) => t._id) }))).ok).toBe(true);
    await ok(post(`/members/${id}/remove`));
    expect(await names()).not.toContain("Has Money");
  });

  it("is for admins of this Mandal only", async () => {
    const id = await add("Safe Member");
    const manager = await addUser(o.orgId, o.code, o.admin.token, "manager");
    expect((await post(`/members/${id}/remove`, {}, manager.token)).status).toBe(403);
    const other = await setupOrg("Other Mandal");
    expect((await api("POST", `/orgs/${other.orgId}/members/${id}/remove`, { token: other.admin.token, body: {} })).status).toBe(404);
    expect(await names()).toContain("Safe Member");
  });
});
