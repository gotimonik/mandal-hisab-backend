import { describe, expect, it } from "vitest";
import { addUser, api, ok, registerAndLogin, setupOrg } from "../helpers/api";

/** Two Mandals run by the same person: copy members, one list of all members, my hisab everywhere. */
describe("across my Mandals", () => {
  async function secondOrg(token: string, pa: { token: string }, name: string) {
    const org = await ok(api("POST", "/organizations", { token, body: { name } }));
    await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    return org.id as string;
  }

  it("copies members once, skips people already there, and refuses Mandals I'm not in", async () => {
    const a = await setupOrg("First Mandal");
    const t = a.admin.token;
    const b = await secondOrg(t, a.platformAdmin, "Second Mandal");
    const add = async (org: string, name: string, phone?: string) => (await ok(api("POST", `/orgs/${org}/members`, { token: t, body: { name, phone } })))._id as string;
    const asha = await add(a.orgId, "Asha Patel", "98765 43210");
    const bharat = await add(a.orgId, "Bharat Shah");
    await add(b, "Asha P", "+91 9876543210"); // same phone: already there

    const sources = await ok(api("GET", `/orgs/${b}/members-copy/sources`, { token: t }));
    expect(sources.map((s: any) => s.name)).toEqual(["First Mandal"]);
    const cand = await ok(api("GET", `/orgs/${b}/members-copy/from/${a.orgId}`, { token: t }));
    expect(cand.items.find((m: any) => m._id === asha).already).toBe(true);
    expect(cand.items.find((m: any) => m._id === bharat).already).toBe(false);

    const res = await ok(api("POST", `/orgs/${b}/members-copy`, { token: t, body: { fromOrgId: a.orgId, memberIds: [asha, bharat] } }));
    expect(res.created).toBe(1);
    expect(res.skipped.map((s: any) => s.name)).toEqual(["Asha Patel"]);
    const again = await ok(api("POST", `/orgs/${b}/members-copy`, { token: t, body: { fromOrgId: a.orgId, memberIds: [bharat] } }));
    expect(again.created).toBe(0);
    const names = (await ok(api("GET", `/orgs/${b}/members?pageSize=50`, { token: t }))).items.map((m: any) => m.name);
    expect(names).toContain("Bharat Shah");

    // a Mandal I don't belong to
    const other = await setupOrg("Someone Else's Mandal");
    const r = await api("GET", `/orgs/${b}/members-copy/from/${other.orgId}`, { token: t });
    expect(r.status).toBe(404);

    // one list over both Mandals; Asha's phone is in both
    const all = await ok(api("GET", `/me/all-members?q=asha`, { token: t }));
    expect(all.mandals.map((m: any) => m.name).sort()).toEqual(["First Mandal", "Second Mandal"]);
    expect(all.items.length).toBe(2);
    expect(all.items.every((m: any) => m.inMandals === 2)).toBe(true);
    // a plain member sees no one else's members
    const u = await registerAndLogin("Plain");
    expect((await ok(api("GET", `/me/all-members`, { token: u.token }))).items).toEqual([]);
  });

  it("shows my own hisab in each Mandal", async () => {
    const a = await setupOrg("Hisab One");
    const m = await ok(api("POST", `/orgs/${a.orgId}/members`, { token: a.admin.token, body: { name: "Chirag Joshi" } }));
    const u = await addUser(a.orgId, a.code, a.admin.token, "member", m._id);
    const res = await ok(api("GET", `/me/mandals`, { token: u.token }));
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({ name: "Hisab One", linked: true, member: { name: "Chirag Joshi" } });
    expect(typeof res.items[0].savingsPaise).toBe("number");
    // only someone who may record payments is offered "a member paid"
    expect(res.items[0].canCollect).toBe(false);
    const mine = await ok(api("GET", `/me/mandals`, { token: a.admin.token }));
    expect(mine.items.find((x: { _id: string }) => x._id === a.orgId).canCollect).toBe(true);
    expect(res.items[0].payNowPaise).toBe(res.items[0].haptaDuePaise + res.items[0].upadInterestDuePaise + res.items[0].upadInstallmentDuePaise);
    // the next hapta not yet due (or none)
    const next = res.items[0].nextHapta;
    if (next) expect(next).toEqual({ dueDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), amountPaise: expect.any(Number) });

    // Personal Hisab shows the same, offline too: in its sync when asked (main book only)
    const plain = await ok(api("GET", "/me/personal/sync", { token: u.token }));
    expect(plain.mandals).toBeUndefined();
    const withM = await ok(api("GET", "/me/personal/sync?mandals=1", { token: u.token }));
    expect(withM.mandals.items).toEqual([expect.objectContaining({ organizationId: a.orgId, name: "Hisab One", savingsPaise: res.items[0].savingsPaise, payNowPaise: res.items[0].payNowPaise, nextHapta: res.items[0].nextHapta })]);
    const book = await ok(api("POST", "/me/personal/books", { token: u.token, body: { name: "Office" } }));
    const extra = await ok(api("GET", "/me/personal/sync?mandals=1", { token: u.token, headers: { "x-personal-book": book.book._id } }));
    expect(extra.mandals).toBeUndefined();
  });
});
