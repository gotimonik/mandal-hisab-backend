import { beforeAll, describe, expect, it } from "vitest";
import { addUser, api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

/**
 * Collection sheet: what each member has to pay next month — the month's hapta and upad interest,
 * plus whatever is still unpaid from before.
 * ₹500 hapta a month; Asha pays 2 shares (₹1,000). Kiran took ₹10,000 upad last month at 2% →
 * ₹200 interest a month.
 */

const IST = () => new Date(Date.now() + 5.5 * 3600_000);
const nowMonth = () => IST().toISOString().slice(0, 7);
const today = () => IST().toISOString().slice(0, 10);
const addMonths = (m: string, n: number) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7);
};

describe("collection sheet", () => {
  let orgId: string;
  let code: string;
  let token: string;
  let kiran: string;
  let asha: string;
  const THIS = nowMonth();
  const NEXT = addMonths(THIS, 1);
  const sheet = (m?: string) => ok(api("GET", `/orgs/${orgId}/collection-sheet${m ? `?month=${m}` : ""}`, { token }));
  const row = (s: any, id: string) => s.rows.find((r: any) => r.memberId === id);

  beforeAll(async () => {
    const admin = await registerAndLogin("Collect Admin");
    token = admin.token;
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Collect Mandal", monthlyHaptaAmount: "500", haptaStartMonth: THIS, creatorIsMember: false } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    orgId = org.id;
    code = org.code;
    kiran = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Kiran Shah", joiningDate: `${THIS}-01` } })))._id;
    asha = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Asha Patel", haptaShares: 2, joiningDate: `${THIS}-01` } })))._id;
    await ok(api("POST", `/orgs/${orgId}/cashbook/entries`, { token, body: { direction: "in", amount: "20000", date: today(), description: "Opening cash", idempotencyKey: uniq("ce") } }));
    await ok(api("POST", `/orgs/${orgId}/fund-loans`, { token, body: { memberId: kiran, amount: "10000", date: `${addMonths(THIS, -1)}-01`, monthlyRate: "2", idempotencyKey: uniq("fl") } }));
  });

  it("defaults to next month: that month's hapta and upad interest, and this month's still unpaid", async () => {
    const s = await sheet();
    expect(s.month).toBe(NEXT);
    expect(s.months[0]).toBe(THIS);
    expect(s.months).toHaveLength(13);
    expect(row(s, kiran)).toMatchObject({ haptaPaise: 50_000, interestPaise: 20_000, haptaEarlierPaise: 50_000, interestEarlierPaise: 20_000, earlierPaise: 70_000, totalPaise: 140_000 });
    expect(row(s, asha)).toMatchObject({ shares: 2, haptaPaise: 100_000, interestPaise: 0, earlierPaise: 100_000, totalPaise: 200_000 });
    expect(s.totals).toMatchObject({ haptaPaise: 150_000, interestPaise: 20_000, earlierPaise: 170_000, totalPaise: 340_000 });
    expect(s.hasInstallments).toBe(false);
  });

  it("this month: only what is due now", async () => {
    const s = await sheet(THIS);
    expect(row(s, kiran)).toMatchObject({ haptaPaise: 50_000, interestPaise: 20_000, earlierPaise: 0, totalPaise: 70_000 });
  });

  it("two months ahead: the month in between counts as still unpaid", async () => {
    const s = await sheet(addMonths(THIS, 2));
    expect(row(s, kiran)).toMatchObject({ haptaPaise: 50_000, interestPaise: 20_000, haptaEarlierPaise: 100_000, interestEarlierPaise: 40_000, totalPaise: 210_000 });
  });

  it("lists the earlier months one by one, and can be asked for one member", async () => {
    const s = await sheet(addMonths(THIS, 2));
    expect(row(s, kiran).haptaMonths).toEqual([
      { month: THIS, paise: 50_000 },
      { month: NEXT, paise: 50_000 },
    ]);
    expect(row(s, kiran).interestMonths).toEqual([
      { month: THIS, paise: 20_000 },
      { month: NEXT, paise: 20_000 },
    ]);
    const one = await ok(api("GET", `/orgs/${orgId}/collection-sheet?month=current&memberId=${kiran}`, { token }));
    expect(one.month).toBe(THIS);
    expect(one.rows.map((r: any) => r.memberId)).toEqual([kiran]);
    expect(one.rows[0].haptaMonths).toEqual([]);
  });

  it("what is paid now comes off next month's sheet", async () => {
    const m = await ok(api("GET", `/orgs/${orgId}/monthly?month=${THIS}`, { token }));
    const inst = m.rows.find((r: any) => r.memberId === asha);
    await ok(api("POST", `/orgs/${orgId}/monthly/collect`, { token, body: { installmentId: inst.installmentId, amount: "1000", date: today(), idempotencyKey: uniq("c") } }));
    expect(row(await sheet(), asha)).toMatchObject({ haptaPaise: 100_000, earlierPaise: 0, totalPaise: 100_000 });
  });

  it("rejects a past month or one too far ahead, and members can't see it", async () => {
    expect((await api("GET", `/orgs/${orgId}/collection-sheet?month=${addMonths(THIS, -1)}`, { token })).status).toBe(400);
    expect((await api("GET", `/orgs/${orgId}/collection-sheet?month=${addMonths(THIS, 13)}`, { token })).status).toBe(400);
    const member = await addUser(orgId, code, token, "member", asha);
    expect((await api("GET", `/orgs/${orgId}/collection-sheet`, { token: member.token })).status).toBe(403);
  });
});

describe("collection sheet with upad in fixed installments", () => {
  it("adds the month's installment, and works out interest on what is left after the installments before it", async () => {
    const admin = await registerAndLogin("Collect Inst Admin");
    const token = admin.token;
    const THIS = nowMonth();
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Collect Inst Mandal", creatorIsMember: false } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    const orgId = org.id;
    await ok(api("PATCH", `/orgs/${orgId}`, { token, body: { settings: { fundLoans: { defaultMonthlyRate: "1", dueDay: 10, allowMemberRequests: true, installments: { enabled: true, count: 10 } } } } }));
    const ramesh = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Ramesh Patel" } })))._id;
    await ok(api("POST", `/orgs/${orgId}/cashbook/entries`, { token, body: { direction: "in", amount: "20000", date: today(), description: "Opening cash", idempotencyKey: uniq("ce") } }));
    // ₹10,000 today at 1% → 10 × ₹1,000 from next month; ₹100 interest next month
    await ok(api("POST", `/orgs/${orgId}/fund-loans`, { token, body: { memberId: ramesh, amount: "10000", date: today(), idempotencyKey: uniq("fl") } }));
    const sheet = (m: string) => ok(api("GET", `/orgs/${orgId}/collection-sheet?month=${m}`, { token }));

    const next = await sheet(addMonths(THIS, 1));
    expect(next.hasInstallments).toBe(true);
    expect(next.rows[0]).toMatchObject({ installmentPaise: 100_000, interestPaise: 10_000, earlierPaise: 0, totalPaise: 110_000 });

    // two months ahead: next month's ₹1,000 is expected to be paid, so interest is on ₹9,000
    const after = await sheet(addMonths(THIS, 2));
    expect(after.rows[0]).toMatchObject({ installmentPaise: 100_000, installmentEarlierPaise: 100_000, interestPaise: 9_000, interestEarlierPaise: 10_000, totalPaise: 219_000 });
  });
});

describe("collection day", () => {
  it("adds up what came in today, by cash and UPI", async () => {
    const admin = await registerAndLogin("Day Admin");
    const token = admin.token;
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Day Mandal", monthlyHaptaAmount: "500", haptaStartMonth: nowMonth(), creatorIsMember: false } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    const orgId = org.id;
    const a = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Asha Patel", joiningDate: `${nowMonth()}-01` } })))._id;
    const b = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Bharat Shah", joiningDate: `${nowMonth()}-01` } })))._id;
    expect(await ok(api("GET", `/orgs/${orgId}/collect-day`, { token }))).toMatchObject({ totalPaise: 0, count: 0 });
    await ok(api("POST", `/orgs/${orgId}/members/${a}/collect`, { token, body: { hapta: "500", date: today(), method: "cash", idempotencyKey: uniq("c") } }));
    await ok(api("POST", `/orgs/${orgId}/members/${b}/collect`, { token, body: { hapta: "300", date: today(), method: "cash", idempotencyKey: uniq("c") } }));
    const d = await ok(api("GET", `/orgs/${orgId}/collect-day`, { token }));
    expect(d).toMatchObject({ totalPaise: 80_000, count: 2, members: 2, byMethod: [{ method: "cash", amountPaise: 80_000 }] });
    expect(d.receipts.map((r: any) => r.payerName).sort()).toEqual(["Asha Patel", "Bharat Shah"]);
  });
});
