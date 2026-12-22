import { beforeAll, describe, expect, it } from "vitest";
import { api, ok, setupOrg, uniq } from "../helpers/api";

/** Interest of ₹1,052.80 collected as ₹1,050: the ₹2.80 is waived, and nothing is left due. */

const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const month = (n: number) => {
  const [y, m] = today().split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};

describe("rounding off upad interest", () => {
  let o: Awaited<ReturnType<typeof setupOrg>>;
  const get = (p: string) => ok(api("GET", `/orgs/${o.orgId}${p}`, { token: o.admin.token }));
  const post = (p: string, body: Record<string, unknown> = {}) => api("POST", `/orgs/${o.orgId}${p}`, { token: o.admin.token, body });
  const add = async (name: string) => (await ok(post("/members", { name })))._id as string;
  // given last month at 1%: one month of interest is due
  const upad = async (memberId: string, amount: string) => (await ok(post("/fund-loans", { memberId, amount, date: `${month(-1)}-01`, monthlyRate: "1", idempotencyKey: uniq("fl") }))).loan._id as string;
  const due = async (id: string) => (await get(`/members/${id}/upad-interest`)).toPayPaise as number;
  const cash = async () => (await get("/accounts")).find((a: { _id: string }) => a._id === o.cashAccountId).balancePaise as number;
  const balanced = async () => expect(await get("/member-funds/reconcile")).toMatchObject({ reconciled: true });

  beforeAll(async () => {
    o = await setupOrg("Round Off Mandal");
    await ok(post("/cashbook/entries", { direction: "in", amount: "900000", date: `${month(-2)}-01`, description: "Opening cash", idempotencyKey: uniq("ce") }));
  });

  it("one upad: ₹1,050 received, ₹2.80 waived, still settled after the dues are worked out again", async () => {
    const id = await add("Asha");
    const loan = await upad(id, "105280");
    expect(await due(id)).toBe(105_280);
    const before = await cash();
    const key = uniq("flp");
    const r = await ok(post(`/fund-loans/${loan}/payments`, { interestAmount: "1050", waive: "2.80", date: today(), idempotencyKey: key }));
    expect(r.payment).toMatchObject({ interestPaise: 105_000, waivedPaise: 280 });
    expect(await cash()).toBe(before + 105_000);
    expect(r.payment.shares.reduce((s: number, x: { amountPaise: number }) => s + x.amountPaise, 0)).toBe(105_000);
    for (let i = 0; i < 2; i++) {
      const d = await get(`/fund-loans/${loan}`);
      expect(d.loan.interestDuePaise).toBe(0);
      expect(d.dues[0]).toMatchObject({ interestPaise: 105_000, paidPaise: 105_000, waivedPaise: 280, status: "paid" });
    }
    const receipt = await get(`/receipts/${r.payment.receiptId}`);
    expect(JSON.stringify(receipt)).toContain("2.80 waived");
    const ch = (await get("/changes")).items.find((x: { action: string }) => x.action === "upadInterest.waive");
    expect(ch).toMatchObject({ member: "Asha", amountPaise: 280 });
    // sent again: the same payment
    expect((await ok(post(`/fund-loans/${loan}/payments`, { interestAmount: "1050", waive: "2.80", date: today(), idempotencyKey: key }))).duplicate).toBe(true);

    // reversed: all of it is due again
    await ok(post(`/fund-loan-payments/${r.payment._id}/reverse`, { reason: "Wrong member" }));
    expect(await due(id)).toBe(105_280);
    expect(await cash()).toBe(before);
  });

  it("several upads together, and reversing brings everything back", async () => {
    const id = await add("Bhavin");
    await upad(id, "50000"); // 500
    await upad(id, "80"); // 0.80: waived whole
    await upad(id, "10240"); // 102.40
    expect(await due(id)).toBe(60_320);
    const r = await ok(post(`/members/${id}/upad-interest`, { amount: "600", waive: "3.20", date: today(), idempotencyKey: uniq("ui") }));
    expect(r.payment).toMatchObject({ amountPaise: 60_000, interestPaise: 60_000, waivedPaise: 320, advanceAddedPaise: 0 });
    expect(await due(id)).toBe(0);
    await ok(post(`/upad-interest-payments/${r.payment._id}/reverse`, { reason: "Typed wrong" }));
    expect(await due(id)).toBe(60_320);
  });

  it("collected with the hapta from one screen; the sheet shows nothing left", async () => {
    const id = await add("Chirag");
    await upad(id, "105280");
    const row = async () => (await get("/collection-sheet?month=current")).rows.find((r: { memberId: string }) => r.memberId === id);
    expect((await row()).interestDuePaise).toBe(105_280);
    await ok(post(`/members/${id}/collect`, { interest: "1050", interestWaive: "2.80", date: today(), idempotencyKey: uniq("mc") }));
    expect(await due(id)).toBe(0);
    expect((await row()).interestDuePaise).toBe(0);
    expect((await get(`/members/${id}/dues`)).interest.duePaise).toBe(0);
  });

  it("only the odd rupees, and only when that settles the interest", async () => {
    const id = await add("Dhruv");
    const loan = await upad(id, "105280");
    const pay = (interestAmount: string, waive: string) => post(`/fund-loans/${loan}/payments`, { interestAmount, waive, date: today(), idempotencyKey: uniq("flp") });
    expect((await pay("1000", "52.80")).status).toBe(400);
    expect((await pay("1000", "2.80")).status).toBe(409);
    expect((await pay("1052", "2.80")).status).toBe(409);
    expect((await post(`/members/${id}/collect`, { interest: "1000", interestWaive: "2.80", date: today(), idempotencyKey: uniq("mc") })).status).toBe(409);
    expect(await due(id)).toBe(105_280);
  });

  it("deleting the payment leaves no trace of the waiver", async () => {
    const id = await add("Esha");
    const loan = await upad(id, "105280");
    const r = await ok(post(`/fund-loans/${loan}/payments`, { interestAmount: "1050", waive: "2.80", date: today(), idempotencyKey: uniq("flp") }));
    expect((await ok(post("/transactions/erase", { ids: [r.payment.transactionId] }))).ok).toBe(true);
    expect(await due(id)).toBe(105_280);
    expect((await get("/changes")).items.some((x: { action: string; member: string }) => x.action === "upadInterest.waive" && x.member === "Esha")).toBe(false);
  });

  it("the books still balance", balanced);
});
