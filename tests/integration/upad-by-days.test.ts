import { beforeAll, describe, expect, it } from "vitest";
import { api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

/**
 * Upad interest "by days" on the Mandal's own cycle (meeting on the 20th → cycle 20th to 19th).
 * Dated in 2026 so the cycles checked have all ended whenever the tests run (from Dec 2026).
 */

async function createMandal(name: string) {
  const admin = await registerAndLogin(`${name} Admin`);
  const org = await ok(api("POST", "/organizations", { token: admin.token, body: { name, monthlyHaptaAmount: "5000", haptaStartMonth: "2026-06", haptaDueDay: 20 } }));
  if (org.status === "pending") {
    const pa = await registerAndLogin("Platform Admin");
    await makePlatformAdmin(pa.userId);
    await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
  }
  return { orgId: org.id as string, admin };
}

describe("upad interest by days on the Mandal's cycle", () => {
  let o: Awaited<ReturnType<typeof createMandal>>;
  let member: string;
  const give = (body: Record<string, unknown>) => ok(api("POST", `/orgs/${o.orgId}/fund-loans`, { token: o.admin.token, body: { memberId: member, monthlyRate: "10", idempotencyKey: uniq("fl"), ...body } }));
  const pay = (loanId: string, body: Record<string, unknown>) => api("POST", `/orgs/${o.orgId}/fund-loans/${loanId}/payments`, { token: o.admin.token, body: { idempotencyKey: uniq("flp"), ...body } });
  const dues = async (loanId: string) => (await ok(api("GET", `/orgs/${o.orgId}/fund-loans/${loanId}`, { token: o.admin.token }))).dues as { period: string; interestPaise: number; dueDate: string; days?: number; cycleDays?: number }[];
  const due = async (loanId: string, period: string) => (await dues(loanId)).find((d) => d.period === period);
  const setBy = (interestBy: "month" | "days") =>
    ok(api("PATCH", `/orgs/${o.orgId}`, { token: o.admin.token, body: { settings: { fundLoans: { defaultMonthlyRate: "2", dueDay: 10, allowMemberRequests: true, interestBy } } } }));
  let oldLoan: string;

  beforeAll(async () => {
    o = await createMandal("By Days Mandal");
    member = (await ok(api("GET", `/orgs/${o.orgId}/members`, { token: o.admin.token }))).items[0]._id;
    const jun = await ok(api("GET", `/orgs/${o.orgId}/monthly?month=2026-06`, { token: o.admin.token }));
    for (const r of jun.rows) await ok(api("POST", `/orgs/${o.orgId}/monthly/collect`, { token: o.admin.token, body: { installmentId: r.installmentId, amount: "5000", date: "2026-06-20", idempotencyKey: uniq("c") } }));
    // an upad from before the setting: stays on whole months
    oldLoan = (await give({ amount: "1000", date: "2026-07-09" })).loan._id;
  });

  it("is off by default; turning it on uses the hapta due dates as the cycle", async () => {
    const org = await ok(api("GET", `/orgs/${o.orgId}`, { token: o.admin.token }));
    expect(org.settings.fundLoans.interestBy ?? "month").toBe("month");
    const saved = await setBy("days");
    expect(saved.settings.fundLoans.interestBy).toBe("days");
    const list = await ok(api("GET", `/orgs/${o.orgId}/fund-loans`, { token: o.admin.token }));
    expect(list.interestCycle).toMatchObject({ defaultDay: 20, days: { "2026-06": 20, "2026-07": 20 } });
    // an older app saving fundLoans without the new fields keeps them
    const again = await ok(api("PATCH", `/orgs/${o.orgId}`, { token: o.admin.token, body: { settings: { fundLoans: { defaultMonthlyRate: "2", dueDay: 10, allowMemberRequests: true } } } }));
    expect(again.settings.fundLoans.interestBy).toBe("days");
  });

  it("given on 9 Jul: 9–19 Jul is 11 of 30 days → ₹110, at the 20 Jul meeting; then ₹300 a month", async () => {
    const { loan } = await give({ amount: "3000", date: "2026-07-09" });
    expect(loan).toMatchObject({ interestBy: "days", firstInterestMonth: "2026-07" });
    expect(await due(loan._id, "2026-07")).toMatchObject({ interestPaise: 11_000, days: 11, cycleDays: 30, dueDate: expect.stringMatching(/^2026-07-20/) });
    const aug = await due(loan._id, "2026-08");
    expect(aug).toMatchObject({ interestPaise: 30_000, dueDate: expect.stringMatching(/^2026-08-20/) });
    expect(aug?.days).toBeUndefined();

    // ₹1,000 back on 5 Sep: 20 Aug–4 Sep on ₹3,000 (16 days) + 5–19 Sep on ₹2,000 (15 days), of 31 → ₹251.61
    await ok(pay(loan._id, { principalAmount: "1000", date: "2026-09-05" }));
    expect(await due(loan._id, "2026-09")).toMatchObject({ interestPaise: 25_161, principalBasisPaise: 300_000 });
    expect(await due(loan._id, "2026-10")).toMatchObject({ interestPaise: 20_000, principalBasisPaise: 200_000 });

    // the old upad is unchanged: nothing in July, ₹100 from August
    expect(await due(oldLoan, "2026-07")).toBeUndefined();
    expect(await due(oldLoan, "2026-08")).toMatchObject({ interestPaise: 10_000 });

    // a repayment inside a cycle whose interest is paid is refused, with the date it can be from
    await ok(pay(loan._id, { interestAmount: "110", date: "2026-07-20" }));
    const late = await pay(loan._id, { principalAmount: "500", date: "2026-07-15" });
    expect(late.status).toBe(400);
    expect(late.error?.message).toMatch(/on 20-07-2026 or later/);
  });

  it("returned in full mid-cycle: the last part cycle is due at once and the upad closes when it's paid", async () => {
    const { loan } = await give({ amount: "2000", date: "2026-08-25" }); // Sep cycle: 25 Aug – 19 Sep = 26 of 31 days
    await ok(pay(loan._id, { principalAmount: "2000", date: "2026-10-03" })); // Oct cycle: 20 Sep – 2 Oct = 13 of 30 days
    const all = await dues(loan._id);
    expect(all.map((d) => [d.period, d.interestPaise])).toEqual([
      ["2026-09", 16_774], // 200 × 26/31
      ["2026-10", 8_667], // 200 × 13/30
    ]);
    const l = await ok(api("GET", `/orgs/${o.orgId}/fund-loans/${loan._id}`, { token: o.admin.token }));
    expect(l.loan).toMatchObject({ status: "active", interestDuePaise: 25_441, nextInterestPaise: 0 });
    await ok(pay(loan._id, { interestAmount: "254.41", date: "2026-10-03" }));
    expect((await ok(api("GET", `/orgs/${o.orgId}/fund-loans/${loan._id}`, { token: o.admin.token }))).loan.status).toBe("closed");
  });

  it("moving the hapta due day moves the cycles from that month on; switching back to whole months affects only new upads", async () => {
    // hapta due day 20 → 25 from Nov 2026: the Nov cycle is 20 Oct – 24 Nov (36 days), later ones 25th to 24th
    await ok(api("POST", `/orgs/${o.orgId}/monthly-hapta/due-day`, { token: o.admin.token, body: { dueDay: 25, fromMonth: "2026-11" } }));
    const { loan } = await give({ amount: "1000", date: "2026-11-21" }); // in the Nov cycle: 21–24 Nov = 4 of 36 days
    expect(loan.firstInterestMonth).toBe("2026-11");
    expect(await due(loan._id, "2026-11")).toMatchObject({ interestPaise: 1_111, days: 4, cycleDays: 36, dueDate: expect.stringMatching(/^2026-11-25/) });
    await setBy("month");
    const whole = (await give({ amount: "1000", date: "2026-09-01" })).loan;
    expect(whole.interestBy).toBeUndefined();
    expect(whole.firstInterestMonth).toBe("2026-10");
  });
});
