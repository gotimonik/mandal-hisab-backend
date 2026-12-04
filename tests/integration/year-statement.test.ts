import { describe, expect, it } from "vitest";
import { addUser, api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

/** A member's yearly statement: savings start/end, hapta due and paid, upad and its interest. */
const IST = () => new Date(Date.now() + 5.5 * 3600_000);
const today = () => IST().toISOString().slice(0, 10);
const thisMonth = () => today().slice(0, 7);

describe("yearly statement", () => {
  it("adds up the member's year, for the admin and for the member", async () => {
    const admin = await registerAndLogin("Year Admin");
    const token = admin.token;
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Year Mandal", monthlyHaptaAmount: "500", haptaStartMonth: thisMonth(), haptaDueDay: 1, creatorIsMember: false } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    const orgId = org.id;
    const kiran = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Kiran Shah", joiningDate: `${thisMonth()}-01` } })))._id;
    await ok(api("POST", `/orgs/${orgId}/members/${kiran}/collect`, { token, body: { hapta: "500", date: today(), method: "cash", idempotencyKey: uniq("c") } }));
    await ok(api("POST", `/orgs/${orgId}/fund-loans`, { token, body: { memberId: kiran, amount: "300", date: today(), monthlyRate: "2", idempotencyKey: uniq("fl") } }));

    const y = await ok(api("GET", `/orgs/${orgId}/members/${kiran}/year-statement`, { token }));
    expect(y.member.name).toBe("Kiran Shah");
    expect(y.savings).toMatchObject({ openingPaise: 0, haptaPaise: 50_000, closingPaise: 50_000 });
    expect(y.hapta).toMatchObject({ duePaise: 50_000, paidPaise: 50_000, unpaidPaise: 0 });
    expect(y.upadTotals).toMatchObject({ takenPaise: 30_000, owedAtEndPaise: 30_000 });
    expect(y.months.length).toBe(12);
    expect(y.months.find((m: any) => m.month === thisMonth()).haptaPaise).toBe(50_000);
    expect(y.years[0].fy).toBe(y.fy.start);

    // the member sees their own
    const org2 = await ok(api("GET", `/orgs/${orgId}`, { token }));
    const me = await addUser(orgId, org2.code, token, "member", kiran);
    expect((await ok(api("GET", `/orgs/${orgId}/me/year-statement`, { token: me.token }))).savings.closingPaise).toBe(50_000);
    expect((await api("GET", `/orgs/${orgId}/members/${kiran}/year-statement`, { token: me.token })).status).toBe(403);
  });
});
