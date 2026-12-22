import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { cols } from "@/lib/collections";
import { splitByWeight } from "@/services/fund-loan.service";
import { api, ok, setupOrg, uniq } from "../helpers/api";

/** Upad interest is the same for every hapta share, whatever order the day's entries were typed in. */

const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const month = (n: number) => {
  const [y, m] = today().split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};

describe("upad interest by hapta shares", () => {
  let o: Awaited<ReturnType<typeof setupOrg>>;
  let abhi: string, monik: string, ravi: string, loan: string;
  const paid: string[] = [];
  const get = (p: string) => ok(api("GET", `/orgs/${o.orgId}${p}`, { token: o.admin.token }));
  const post = (p: string, body: Record<string, unknown> = {}) => api("POST", `/orgs/${o.orgId}${p}`, { token: o.admin.token, body });
  const add = async (name: string, shares: number) => {
    const id = (await ok(post("/members", { name })))._id as string;
    await (await cols()).members.updateOne({ _id: new ObjectId(id) }, { $set: { haptaShares: shares } });
    return id;
  };
  const save = (id: string, amount: string) => ok(post(`/members/${id}/opening`, { amount, date: today() }));
  const interest = async (amount: string) => {
    const r = await ok(post(`/fund-loans/${loan}/payments`, { interestAmount: amount, date: today(), idempotencyKey: uniq("flp"), confirmDuplicate: true }));
    paid.push(r.payment._id);
    return r.payment;
  };
  const ledger = (id: string) => get(`/members/${id}/ledger`);
  const earned = async (id: string) => (await ledger(id)).totals.interestPaise as number;
  const balanced = async () => expect(await get("/member-funds/reconcile")).toMatchObject({ reconciled: true });

  beforeAll(async () => {
    o = await setupOrg("Share Mandal");
    await ok(post("/cashbook/entries", { direction: "in", amount: "900000", date: `${month(-2)}-01`, description: "Opening cash", idempotencyKey: uniq("ce") }));
    abhi = await add("Abhi", 1);
    monik = await add("Monik", 4);
    ravi = await add("Ravi", 1);
    // these three are on the hapta; the admin is on the members list only
    const now = new Date();
    for (const id of [monik, ravi, abhi]) await (await cols()).memberSchemeEnrollments.insertOne({ _id: new ObjectId(), organizationId: new ObjectId(o.orgId), schemeId: new ObjectId(), memberId: new ObjectId(id), status: "active", startDate: now, createdAt: now, updatedAt: now } as never);
    loan = (await ok(post("/fund-loans", { memberId: ravi, amount: "300000", date: `${month(-1)}-01`, monthlyRate: "1", idempotencyKey: uniq("fl") }))).loan._id;
  });

  it("4 shares earn 4 times 1 share, even when only the 1-share member has savings yet", async () => {
    await save(abhi, "1000");
    await interest("600");
    await save(monik, "4000");
    await interest("600");
    expect([await earned(abhi), await earned(monik), await earned(ravi)]).toEqual([20_000, 80_000, 20_000]);
    expect(await get("/fund-loans/reshare")).toMatchObject({ payments: 0, movedPaise: 0 });
    await balanced();
  });

  it("puts right what was shared by savings at that minute, once", async () => {
    // as the old rule left it: the first payment all to Abhi, the second by savings
    const c = await cols();
    const old = [{ [abhi]: 60_000 }, Object.fromEntries(splitByWeight(60_000, [{ id: abhi, w: 160_000 }, { id: monik, w: 400_000 }]))];
    for (const [i, want] of old.entries()) {
      const p = (await c.fundLoanPayments.findOne({ _id: new ObjectId(paid[i]) }))!;
      for (const s of p.shares) {
        const id = s.memberId.toHexString();
        const n = want[id] ?? 0;
        await c.members.updateOne({ _id: s.memberId }, { $inc: { balancePaise: n - s.amountPaise } });
        const line = { transactionId: p.transactionId, memberId: s.memberId, accountKey: "liability:member_funds" };
        if (n) {
          await c.memberLedger.updateOne({ _id: s.ledgerEntryId }, { $set: { creditPaise: n } });
          await c.ledgerEntries.updateOne(line, { $set: { creditPaise: n } });
        } else {
          await c.memberLedger.deleteOne({ _id: s.ledgerEntryId });
          await c.ledgerEntries.deleteOne(line);
        }
      }
      await c.fundLoanPayments.updateOne({ _id: p._id }, { $set: { shares: p.shares.filter((s) => want[s.memberId.toHexString()]).map((s) => ({ ...s, amountPaise: want[s.memberId.toHexString()] })) } });
    }
    await balanced();
    expect(await earned(monik)).toBeLessThan((await earned(abhi)) * 4);

    const pre = await get("/fund-loans/reshare");
    expect(pre.payments).toBe(2);
    expect(pre.rows.find((r: { name: string }) => r.name === "Monik")).toMatchObject({ shares: 4, correctPaise: 80_000, balanceAfterPaise: 480_000 });
    expect((await post("/fund-loans/reshare", { expectedMovedPaise: pre.movedPaise + 1 })).status).toBe(409);
    await ok(post("/fund-loans/reshare", { expectedMovedPaise: pre.movedPaise }));
    expect([await earned(abhi), await earned(monik), await earned(ravi)]).toEqual([20_000, 80_000, 20_000]);
    expect((await ledger(monik)).currentBalancePaise).toBe(480_000);
    expect((await ledger(monik)).closingBalancePaise).toBe(480_000);
    await balanced();
    // every transaction still balances
    for (const id of paid) {
      const p = (await c.fundLoanPayments.findOne({ _id: new ObjectId(id) }))!;
      const l = await c.ledgerEntries.find({ transactionId: p.transactionId }).toArray();
      expect(l.reduce((s, x) => s + x.debitPaise - x.creditPaise, 0)).toBe(0);
    }
    expect(await ok(post("/fund-loans/reshare", { expectedMovedPaise: 0 }))).toMatchObject({ payments: 0 });
    expect((await get("/changes")).items[0]).toMatchObject({ action: "upadInterest.reshare", amountPaise: pre.movedPaise });
  });

  it("undoing a corrected payment takes back exactly what it gave", async () => {
    await ok(post(`/fund-loan-payments/${paid[1]}/reverse`, { reason: "Typed wrong" }));
    expect([await earned(abhi), await earned(monik), await earned(ravi)]).toEqual([10_000, 40_000, 10_000]);
    await balanced();
  });

  it("someone who still owes their joining amount gets nothing yet", async () => {
    const late = await add("Late", 2);
    await (await cols()).members.updateOne({ _id: new ObjectId(late) }, { $set: { joining: { status: "due", since: new Date() } } });
    await interest("60");
    expect(await earned(late)).toBe(0);
    expect(await earned(monik)).toBe(44_000);
    await balanced();
  });
});
