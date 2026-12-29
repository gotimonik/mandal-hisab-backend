import { beforeAll, describe, expect, it } from "vitest";
import { addUser, api, ok, registerAndLogin, setupOrg, uniq } from "../helpers/api";

const month = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 7);
const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

describe("copy a Mandal", () => {
  let o: Awaited<ReturnType<typeof setupOrg>>;
  const copy = (token: string, body: object) => api("POST", `/me/mandals/${o.orgId}/copy`, { token, body });
  const get = (id: string, p = "") => ok(api("GET", `/orgs/${id}${p}`, { token: o.admin.token }));

  beforeAll(async () => {
    o = await setupOrg("Original Mandal");
    const post = (p: string, body: object) => ok(api("POST", `/orgs/${o.orgId}${p}`, { token: o.admin.token, body }));
    await ok(api("PATCH", `/orgs/${o.orgId}`, { token: o.admin.token, body: { city: "Surat", settings: { fundLoans: { defaultMonthlyRate: "1.5", dueDay: 10, allowMemberRequests: true } } } }));
    await post("/monthly-hapta", { amount: "500", startMonth: month(), dueDay: 20 });
    const asha = await post("/members", { name: "Asha Patel", phone: "9876543210", haptaShares: 3 });
    const gone = await post("/members", { name: "Gone Member" });
    await ok(api("PATCH", `/orgs/${o.orgId}/members/${gone._id}`, { token: o.admin.token, body: { status: "inactive" } }));
    await post(`/members/${asha._id}/collect`, { hapta: "500", date: today(), idempotencyKey: uniq("pay") });
  });

  it("brings rules and active members with their haptas, never money", async () => {
    const before = await get(o.orgId, "/members");
    const r = await ok(copy(o.admin.token, { name: "New Mandal", haptaStartMonth: month(), monthlyHaptaAmount: "700" }));
    expect(r.id).not.toBe(o.orgId);
    const org = await get(r.id);
    expect(org).toMatchObject({ name: "New Mandal", city: "Surat", myRole: "admin" });
    expect(org.code).not.toBe(o.code);
    expect(org.settings.fundLoans.defaultMonthlyRate).toBe("1.5");
    expect(org.settings.monthlyHapta).toMatchObject({ amountPaise: 70_000, dueDay: 20 });
    const ms = (await get(r.id, "/members")).items;
    expect(ms.map((m: { name: string }) => m.name)).toEqual(["Asha Patel", "Org Admin"]); // not the inactive one
    expect(ms[0]).toMatchObject({ phone: "9876543210", haptaShares: 3 });
    expect(ms[0].balancePaise ?? 0).toBe(0);
    expect((await get(r.id, "/cashbook")).closingBalancePaise).toBe(0);
    // 3 × 700 to pay, nothing paid, and no joining amount owed
    const rows = (await get(r.id, `/monthly?month=${month()}`)).rows;
    expect(rows).toHaveLength(2);
    expect(rows.find((x: { memberId: string }) => x.memberId === ms[0]._id)).toMatchObject({ expectedPaise: 210_000, collectedPaise: 0 });
    expect((await get(r.id, `/members/${ms[0]._id}/joining`)).due).toBe(false);
    // the first Mandal is untouched
    expect(await get(o.orgId, "/members")).toEqual(before);
  });

  it("without members or hapta: just the rules", async () => {
    const r = await ok(copy(o.admin.token, { name: "Empty Copy", haptaStartMonth: month(), members: false }));
    expect(r.members).toBe(0);
    expect((await get(r.id)).settings.monthlyHapta ?? null).toBeNull();
  });

  it("only its own admin: not a manager, a stranger or a platform admin", async () => {
    const body = { name: "Not Mine", haptaStartMonth: month() };
    const manager = await addUser(o.orgId, o.code, o.admin.token, "manager");
    for (const token of [manager.token, (await registerAndLogin()).token, o.platformAdmin.token]) expect((await copy(token, body)).status).toBeGreaterThanOrEqual(403);
  });

  it("links me to my own record in the new Mandal", async () => {
    const u = await registerAndLogin("Self Admin");
    const src = await ok(api("POST", "/organizations", { token: u.token, body: { name: "Self Mandal", monthlyHaptaAmount: "100" } }));
    const r = await ok(api("POST", `/me/mandals/${src.id}/copy`, { token: u.token, body: { name: "Self Copy", haptaStartMonth: month(), monthlyHaptaAmount: "100" } }));
    const mine = (await ok(api("GET", "/auth/me", { token: u.token }))).organizations.find((x: { id: string }) => x.id === r.id);
    expect(mine.memberId).toBeTruthy();
    expect(mine.memberId).not.toBe(src.memberId);
  });
});
