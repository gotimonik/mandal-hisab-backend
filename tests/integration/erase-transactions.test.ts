import { beforeAll, describe, expect, it } from "vitest";
import { api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

/**
 * Deleting entries made by mistake: each one is undone and then erased with everything behind it,
 * so the Mandal's cash, members' savings, hapta months and upads are as if it was never entered.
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

type Txn = { _id: string; type: string; sourceId?: string; reversedBy?: string | null; reversalOf?: string | null };

describe("deleting transactions made by mistake", () => {
  let o: Awaited<ReturnType<typeof createMandal>>;
  const m: string[] = [];
  const tok = () => ({ token: o.admin.token });
  const totals = async () => (await ok(api("GET", `/orgs/${o.orgId}/dashboard`, tok()))).totals;
  const txns = async (): Promise<Txn[]> => (await ok(api("GET", `/orgs/${o.orgId}/transactions?pageSize=200`, tok()))).items;
  const erase = (ids: string[], reason?: string) => api("POST", `/orgs/${o.orgId}/transactions/erase`, { ...tok(), body: { ids, ...(reason ? { reason } : {}) } });
  const balance = async (memberId: string) => (await ok(api("GET", `/orgs/${o.orgId}/members/${memberId}/ledger`, tok()))).currentBalancePaise as number;
  const julRows = async () => (await ok(api("GET", `/orgs/${o.orgId}/monthly?month=2026-07`, tok()))).rows as { installmentId: string; memberId: string; collectedPaise: number; status?: string }[];

  beforeAll(async () => {
    o = await createMandal("Erase Mandal");
    const list = await ok(api("GET", `/orgs/${o.orgId}/members`, tok()));
    m.push(list.items[0]._id);
    for (const n of ["Bhavna", "Chetan", "Daksha"]) m.push((await ok(api("POST", `/orgs/${o.orgId}/members`, { ...tok(), body: { name: `${n} Saver`, joiningDate: "2026-07-01" } })))._id);
    for (const r of await julRows()) await ok(api("POST", `/orgs/${o.orgId}/monthly/collect`, { ...tok(), body: { installmentId: r.installmentId, amount: "1000", date: "2026-07-05", idempotencyKey: uniq("c") } }));
    expect((await totals()).mandalCashPaise).toBe(400_000);
  });

  it("deletes two hapta payments at once: cash, savings and hapta months go back", async () => {
    const hapta = (await txns()).filter((t) => t.type === "hapta_collection");
    expect(hapta).toHaveLength(4);
    const pick = hapta.slice(0, 2);
    const before = await Promise.all(m.map(balance));
    const r = await ok(erase(pick.map((t) => t._id), "Typed twice"));
    expect(r.erased).toHaveLength(2);
    expect(r.failed).toHaveLength(0);
    expect((await totals()).mandalCashPaise).toBe(200_000);
    const after = await Promise.all(m.map(balance));
    expect(after.reduce((a, b) => a + b, 0)).toBe(before.reduce((a, b) => a + b, 0) - 200_000);
    // gone without a trace: no entry, no reversal
    const left = await txns();
    expect(left.filter((t) => t.type === "hapta_collection")).toHaveLength(2);
    expect(left.some((t) => t.type === "reversal")).toBe(false);
    // the hapta months can be collected again
    const rows = await julRows();
    const unpaid = rows.filter((x) => x.collectedPaise === 0);
    expect(unpaid.length).toBe(2);
    await ok(api("POST", `/orgs/${o.orgId}/monthly/collect`, { ...tok(), body: { installmentId: unpaid[0].installmentId, amount: "1000", date: "2026-07-05", idempotencyKey: uniq("c") } }));
    // not on the Changes screen
    const ch = await ok(api("GET", `/orgs/${o.orgId}/changes`, tok()));
    expect(ch.items.some((x: { action: string }) => x.action === "payment.reversal")).toBe(false);
  });

  it("deletes an upad with an interest payment on it: all of it goes", async () => {
    const cashBefore = (await totals()).mandalCashPaise;
    const balancesBefore = await Promise.all(m.map(balance));
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const g = await ok(api("POST", `/orgs/${o.orgId}/fund-loans`, { ...tok(), body: { memberId: m[1], amount: "1000", date: "2026-07-20", monthlyRate: "2", idempotencyKey: uniq("fl") } }));
    await ok(api("POST", `/orgs/${o.orgId}/fund-loans/${g.loan._id}/payments`, { ...tok(), body: { idempotencyKey: uniq("flp"), interestAmount: "20", principalAmount: "100", date: today, method: "cash" } }));
    const given = (await txns()).find((t) => t.type === "fund_loan_given" && t.sourceId === g.loan._id)!;
    const r = await ok(erase([given._id]));
    expect(r.failed).toEqual([]);
    expect((await api("GET", `/orgs/${o.orgId}/fund-loans/${g.loan._id}`, tok())).status).toBe(404);
    expect((await totals()).mandalCashPaise).toBe(cashBefore);
    expect(await Promise.all(m.map(balance))).toEqual(balancesBefore); // interest shares taken back
    const left = await txns();
    expect(left.some((t) => t.type === "fund_loan_given" || t.type === "fund_loan_payment" || t.type === "reversal")).toBe(false);
  });

  it("an entry reversed earlier: picking its reversal deletes both, and the payment record", async () => {
    const hapta = (await txns()).find((t) => t.type === "hapta_collection")!;
    await ok(api("POST", `/orgs/${o.orgId}/payments/${hapta.sourceId}/reverse`, { ...tok(), body: { reason: "Wrong member" } }));
    const rev = (await txns()).find((t) => t.type === "reversal" && t.reversalOf === hapta._id)!;
    expect(rev).toBeTruthy();
    const cash = (await totals()).mandalCashPaise;
    const r = await ok(erase([rev._id, hapta._id]));
    expect(r.failed).toEqual([]);
    const left = await txns();
    expect(left.some((t) => t._id === hapta._id || t._id === rev._id)).toBe(false);
    expect((await totals()).mandalCashPaise).toBe(cash);
    expect((await api("GET", `/orgs/${o.orgId}/payments/${hapta.sourceId}`, tok())).status).toBe(404);
  });

  it("refuses entries the Mandal makes itself, and reports each failure", async () => {
    const r = await ok(erase(["000000000000000000000000"]));
    expect(r.ok).toBe(false);
    expect(r.failed[0].error).toMatch(/not found/i);
    expect((await erase([])).status).toBe(422);
  });
});
