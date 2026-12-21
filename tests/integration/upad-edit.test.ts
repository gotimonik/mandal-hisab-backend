import { beforeAll, describe, expect, it } from "vitest";
import { api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

/**
 * Correcting a running upad given with the wrong amount or interest rate: unpaid months are
 * worked out again, paid months stay, the cash book is put right from the day it was given.
 */

async function createMandal(name: string) {
  const admin = await registerAndLogin(`${name} Admin`);
  const org = await ok(api("POST", "/organizations", { token: admin.token, body: { name, monthlyHaptaAmount: "1000", haptaStartMonth: "2026-07" } }));
  if (org.status === "pending") {
    const pa = await registerAndLogin("Platform Admin");
    await makePlatformAdmin(pa.userId);
    await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
  }
  return { orgId: org.id as string, admin };
}

describe("correcting an upad", () => {
  let o: Awaited<ReturnType<typeof createMandal>>;
  const m: string[] = [];
  let loanId: string;
  const get = () => ok(api("GET", `/orgs/${o.orgId}/fund-loans/${loanId}`, { token: o.admin.token }));
  const edit = (body: Record<string, unknown>) => api("POST", `/orgs/${o.orgId}/fund-loans/${loanId}/edit`, { token: o.admin.token, body });
  const cash = async () => (await ok(api("GET", `/orgs/${o.orgId}/dashboard`, { token: o.admin.token }))).totals.mandalCashPaise as number;

  beforeAll(async () => {
    o = await createMandal("Upad Edit Mandal");
    const list = await ok(api("GET", `/orgs/${o.orgId}/members`, { token: o.admin.token }));
    m.push(list.items[0]._id);
    for (const n of ["Bhavna", "Chetan", "Daksha", "Esha"]) m.push((await ok(api("POST", `/orgs/${o.orgId}/members`, { token: o.admin.token, body: { name: `${n} Saver`, joiningDate: "2026-07-01" } })))._id);
    const jul = await ok(api("GET", `/orgs/${o.orgId}/monthly?month=2026-07`, { token: o.admin.token }));
    for (const r of jul.rows) await ok(api("POST", `/orgs/${o.orgId}/monthly/collect`, { token: o.admin.token, body: { installmentId: r.installmentId, amount: "1000", date: "2026-07-05", idempotencyKey: uniq("c") } }));
    // ₹3,000 at 10% — but it should have been ₹2,000 at 2%
    const r = await ok(api("POST", `/orgs/${o.orgId}/fund-loans`, { token: o.admin.token, body: { memberId: m[0], amount: "3000", date: "2026-07-20", monthlyRate: "10", idempotencyKey: uniq("fl") } }));
    loanId = r.loan._id;
  });

  it("refuses an edit that changes nothing, or no reason", async () => {
    expect((await edit({ monthlyRate: "10", reason: "same" })).status).toBe(400);
    expect((await edit({ monthlyRate: "2" })).status).toBe(422);
    expect((await edit({ amount: "100000", reason: "too much" })).status).toBe(400); // more than the cash
  });

  it("corrects the rate: unpaid months are worked out again", async () => {
    const before = await get();
    expect(before.dues.length).toBeGreaterThan(0);
    expect(before.dues[0].interestPaise).toBe(30_000);
    await ok(edit({ monthlyRate: "2", reason: "Wrong rate entered" }));
    const after = await get();
    expect(after.loan.monthlyRate).toBe("2");
    for (const d of after.dues) {
      expect(d.monthlyRate).toBe("2");
      expect(d.interestPaise).toBe(6_000);
    }
  });

  it("corrects the amount: cash, outstanding and interest follow", async () => {
    expect(await cash()).toBe(200_000);
    await ok(edit({ amount: "2000", reason: "Gave 2000, not 3000" }));
    const after = await get();
    expect(after.loan).toMatchObject({ principalPaise: 200_000, outstandingPaise: 200_000, monthlyRate: "2" });
    for (const d of after.dues) expect(d.interestPaise).toBe(4_000);
    expect(await cash()).toBe(300_000);
    // the correction shows on the changes screen
    const ch = await ok(api("GET", `/orgs/${o.orgId}/changes`, { token: o.admin.token }));
    expect(ch.items.some((x: { action: string }) => x.action === "fundLoan.edit")).toBe(true);
  });

  it("keeps paid months and what was returned", async () => {
    const d = await get();
    const firstDue = d.dues[0];
    // pay the first month's interest and return ₹500
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    await ok(api("POST", `/orgs/${o.orgId}/fund-loans/${loanId}/payments`, { token: o.admin.token, body: { idempotencyKey: uniq("flp"), interestAmount: String(firstDue.interestPaise / 100), principalAmount: "500", date: today, method: "cash" } }));
    expect((await edit({ amount: "400", reason: "less than returned" })).status).toBe(400);
    await ok(edit({ monthlyRate: "3", amount: "2500", reason: "Rate 3%, amount 2500" }));
    const after = await get();
    expect(after.loan).toMatchObject({ principalPaise: 250_000, outstandingPaise: 200_000, monthlyRate: "3" });
    const paid = after.dues.find((x: { period: string }) => x.period === firstDue.period);
    expect(paid).toMatchObject({ interestPaise: 4_000, monthlyRate: "2" }); // paid month stays
  });
});
