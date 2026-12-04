import { beforeAll, describe, expect, it } from "vitest";
import { api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

/**
 * The Monthly hapta screen shows what is still unpaid from the months before the one shown:
 * hapta (and which months) and upad interest, per member and in total.
 * ₹500 hapta from last month; Kiran took ₹10,000 upad two months ago at 2% → ₹200 interest a month.
 */

const IST = () => new Date(Date.now() + 5.5 * 3600_000);
const nowMonth = () => IST().toISOString().slice(0, 7);
const today = () => IST().toISOString().slice(0, 10);
const addMonths = (m: string, n: number) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7);
};

describe("monthly screen: earlier dues", () => {
  let orgId: string;
  let token: string;
  let kiran: string;
  let asha: string;
  const THIS = nowMonth();
  const LAST = addMonths(THIS, -1);
  const view = (m: string) => ok(api("GET", `/orgs/${orgId}/monthly?month=${m}`, { token }));
  const row = (v: any, id: string) => v.rows.find((r: any) => r.memberId === id);

  beforeAll(async () => {
    const admin = await registerAndLogin("Earlier Admin");
    token = admin.token;
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Earlier Mandal", monthlyHaptaAmount: "500", haptaStartMonth: LAST, creatorIsMember: false } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    orgId = org.id;
    kiran = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Kiran Shah", joiningDate: `${LAST}-01` } })))._id;
    asha = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Asha Patel", joiningDate: `${LAST}-01` } })))._id;
    await ok(api("POST", `/orgs/${orgId}/cashbook/entries`, { token, body: { direction: "in", amount: "20000", date: today(), description: "Opening cash", idempotencyKey: uniq("ce") } }));
    await ok(api("POST", `/orgs/${orgId}/fund-loans`, { token, body: { memberId: kiran, amount: "10000", date: `${addMonths(THIS, -2)}-01`, monthlyRate: "2", idempotencyKey: uniq("fl") } }));
  });

  it("this month's rows carry last month's unpaid hapta and upad interest", async () => {
    const v = await view(THIS);
    expect(row(v, kiran).earlier).toEqual({ haptaPaise: 50_000, haptaMonths: [LAST], interestPaise: 20_000, interestMonths: [LAST] });
    expect(row(v, asha).earlier).toMatchObject({ haptaPaise: 50_000, interestPaise: 0 });
    expect(v.summary).toMatchObject({ earlierHaptaPaise: 100_000, earlierInterestPaise: 20_000, earlierMembers: 2 });
  });

  it("the first month has nothing earlier; paying last month clears it", async () => {
    const first = await view(LAST);
    expect(row(first, asha).earlier).toMatchObject({ haptaPaise: 0, haptaMonths: [] });
    const inst = row(first, asha);
    await ok(api("POST", `/orgs/${orgId}/monthly/collect`, { token, body: { installmentId: inst.installmentId, amount: "500", date: today(), idempotencyKey: uniq("c") } }));
    const v = await view(THIS);
    expect(row(v, asha).earlier.haptaPaise).toBe(0);
    expect(v.summary).toMatchObject({ earlierHaptaPaise: 50_000, earlierMembers: 1 });
  });
});
