import { describe, expect, it } from "vitest";
import { api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

const IST = () => new Date(Date.now() + 5.5 * 3600_000);
const nowMonth = () => IST().toISOString().slice(0, 7);
const today = () => IST().toISOString().slice(0, 10);

/** The meeting day sheet: who paid, upads given, money out, cash in hand and who still owes. */
describe("meeting day sheet", () => {
  it("puts the day's hisab on one page", async () => {
    const admin = await registerAndLogin("Sheet Admin");
    const token = admin.token;
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Sabha Mandal", monthlyHaptaAmount: "500", haptaStartMonth: nowMonth(), creatorIsMember: false } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    const orgId = org.id;
    const add = async (name: string) => (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name, joiningDate: `${nowMonth()}-01` } })))._id as string;
    const [a, b, k] = [await add("Asha Patel"), await add("Bharat Shah"), await add("Kiran Joshi")];

    await ok(api("POST", `/orgs/${orgId}/members/${a}/collect`, { token, body: { hapta: "500", date: today(), method: "cash", idempotencyKey: uniq("c") } }));
    await ok(api("POST", `/orgs/${orgId}/members/${b}/collect`, { token, body: { hapta: "300", date: today(), method: "cash", idempotencyKey: uniq("c") } }));
    await ok(api("POST", `/orgs/${orgId}/fund-loans`, { token, body: { memberId: k, amount: "600", date: today(), monthlyRate: "2", idempotencyKey: uniq("fl") } }));

    const s = await ok(api("GET", `/orgs/${orgId}/meeting-sheet`, { token }));
    expect(s).toMatchObject({ mandal: "Sabha Mandal", date: today(), isToday: true });
    expect(s.totals).toMatchObject({ inPaise: 80_000, upadPaise: 60_000, outPaise: 60_000, netPaise: 20_000 });
    expect(s.paid.map((p: any) => [p.name, p.amountPaise])).toEqual([["Asha Patel", 50_000], ["Bharat Shah", 30_000]]);
    expect(s.upads).toEqual([expect.objectContaining({ memberId: k, name: "Kiran Joshi", amountPaise: 60_000 })]);
    expect(s.cash.totalPaise).toBe(20_000);
    // still to pay this month: Bharat ₹200, Kiran ₹500 (Asha has paid)
    const owe = Object.fromEntries(s.owing.rows.map((r: any) => [r.name, r.haptaPaise]));
    expect(owe).toEqual({ "Bharat Shah": 20_000, "Kiran Joshi": 50_000 });

    // a day still to come can't be picked
    const tomorrow = new Date(Date.parse(today()) + 86_400_000).toISOString().slice(0, 10);
    expect((await api("GET", `/orgs/${orgId}/meeting-sheet?date=${tomorrow}`, { token })).status).toBe(400);
  });
});

/** Member insights: who is behind, whose upad falls due, top savers, who never took an upad. */
describe("member insights", () => {
  it("sorts members into the lists an admin acts on", async () => {
    const admin = await registerAndLogin("Insight Admin");
    const token = admin.token;
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Insight Mandal", monthlyHaptaAmount: "500", haptaStartMonth: nowMonth(), creatorIsMember: false } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    const orgId = org.id;
    const add = async (name: string) => (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name, joiningDate: `${nowMonth()}-01` } })))._id as string;
    const [a, b, k] = [await add("Asha Patel"), await add("Bharat Shah"), await add("Kiran Joshi")];
    await ok(api("POST", `/orgs/${orgId}/members/${a}/collect`, { token, body: { hapta: "500", date: today(), method: "cash", idempotencyKey: uniq("c") } }));
    await ok(api("POST", `/orgs/${orgId}/members/${b}/collect`, { token, body: { hapta: "500", date: today(), method: "cash", idempotencyKey: uniq("c") } }));
    await ok(api("POST", `/orgs/${orgId}/fund-loans`, { token, body: { memberId: k, amount: "600", date: today(), monthlyRate: "2", idempotencyKey: uniq("fl") } }));

    const s = await ok(api("GET", `/orgs/${orgId}/member-insights`, { token }));
    expect(s.members).toBe(3);
    expect(s.savers.map((x: any) => x.name)).toEqual(expect.arrayContaining(["Asha Patel", "Bharat Shah"]));
    expect(s.savers.every((x: any) => x.savingsPaise === 50_000)).toBe(true);
    expect(s.neverUpad.map((x: any) => x.memberId).sort()).toEqual([a, b].sort());
    expect(s.summary.tookUpad).toBe(1);
    expect(s.behind).toEqual([]); // nobody owes for an earlier month yet

    // members can't open it
    const m = await registerAndLogin("Plain");
    expect((await api("GET", `/orgs/${orgId}/member-insights`, { token: m.token })).status).toBeGreaterThanOrEqual(400);
  });
});
