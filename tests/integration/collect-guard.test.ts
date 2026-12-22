import { beforeAll, describe, expect, it } from "vitest";
import { addUser, api, ok, setupOrg, uniq } from "../helpers/api";

/**
 * Money is collected on many screens and by several people: the same payment entered on two of
 * them is caught, every page shows the same amounts, and nothing is recorded twice.
 */

const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const month = (n: number) => {
  const [y, m] = today().split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
const DUP = "DUPLICATE_SUSPECTED";

describe("one payment, many screens", () => {
  let o: Awaited<ReturnType<typeof setupOrg>>;
  let manager: Awaited<ReturnType<typeof addUser>>;
  const get = (p: string) => ok(api("GET", `/orgs/${o.orgId}${p}`, { token: o.admin.token }));
  const post = (p: string, body: Record<string, unknown>, token = o.admin.token) => api("POST", `/orgs/${o.orgId}${p}`, { token, body });
  const add = async (name: string) => (await ok(post("/members", { name, haptaStartMonth: month(-1) })))._id as string;
  const upad = async (memberId: string, amount = "10000") => (await ok(post("/fund-loans", { memberId, amount, date: `${month(-2)}-01`, monthlyRate: "1", idempotencyKey: uniq("fl") }))).loan._id as string;

  // the screens
  const collectDay = (id: string, b: Record<string, unknown>, token?: string) => post(`/members/${id}/collect`, { date: today(), idempotencyKey: uniq("cday"), ...b }, token);
  const collections = (id: string, amount: string, b: Record<string, unknown> = {}, token?: string) => post("/payments", { kind: "hapta", memberId: id, amount, date: today(), method: "cash", accountId: o.cashAccountId, idempotencyKey: uniq("pay"), ...b }, token);
  const monthRow = async (id: string, m: string) => (await get(`/monthly?month=${m}`)).rows.find((r: { memberId: string }) => r.memberId === id);
  const monthly = async (id: string, m: string, amount: string, b: Record<string, unknown> = {}, token?: string) => post("/monthly/collect", { installmentId: (await monthRow(id, m)).installmentId, amount, date: today(), idempotencyKey: uniq("col"), ...b }, token);
  const code = (r: { error?: { details?: unknown } }) => (r.error?.details as { code?: string } | undefined)?.code;
  const balance = async (id: string) => (await get(`/members/${id}/ledger`)).currentBalancePaise as number;
  const cash = async () => (await get("/accounts")).find((a: { _id: string }) => a._id === o.cashAccountId).balancePaise as number;

  beforeAll(async () => {
    o = await setupOrg("Many Screens Mandal");
    await ok(post("/monthly-hapta", { amount: "500", startMonth: month(-1) }));
    await ok(post("/cashbook/entries", { direction: "in", amount: "100000", date: `${month(-2)}-01`, description: "Opening cash", idempotencyKey: uniq("ce") }));
    manager = await addUser(o.orgId, o.code, o.admin.token, "manager");
  });

  it("the full hapta taken on Collection day isn't taken again on Collections (it would pay next months)", async () => {
    const id = await add("Asha");
    const before = await cash();
    await ok(collectDay(id, { hapta: "1000" }));
    const again = await collections(id, "1000", {}, manager.token);
    expect(again.status).toBe(409);
    expect(code(again)).toBe(DUP);
    expect(again.error!.message).toContain("Org Admin"); // who entered it
    // a different amount, but nothing is due any more: still asked
    expect(code(await collections(id, "500"))).toBe(DUP);
    expect(await balance(id)).toBe(100_000);
    expect(await cash()).toBe(before + 100_000);

    // a real second payment (hapta in advance) goes through once confirmed
    await ok(collections(id, "500", { confirmDuplicate: true }));
    expect(await balance(id)).toBe(150_000);
  });

  it("every page shows the same after a part payment", async () => {
    const id = await add("Bhavin");
    await ok(collectDay(id, { hapta: "700" }));
    const dues = await get(`/members/${id}/dues`);
    const sheet = (await get("/collection-sheet?month=current")).rows.find((r: { memberId: string }) => r.memberId === id);
    const list = (await get("/members?q=bhavin")).items[0];
    expect(dues.hapta.duePaise + 0).toBeLessThanOrEqual(30_000);
    expect(sheet.totalPaise).toBe(30_000);
    expect((await monthRow(id, month(-1))).outstandingPaise).toBe(0);
    expect((await monthRow(id, month(0))).outstandingPaise).toBe(30_000);
    expect(list.balancePaise).toBe(70_000);
    expect(await balance(id)).toBe(70_000);
    // the rest, on another screen, needs no question
    expect((await monthly(id, month(0), "300")).status).toBe(200);
    expect(await balance(id)).toBe(100_000);
  });

  it("two months collected one after the other on Monthly is normal; someone else entering it is asked", async () => {
    const id = await add("Chirag");
    await ok(monthly(id, month(-1), "500"));
    await ok(monthly(id, month(0), "500"));
    const id2 = await add("Dhruv");
    await ok(monthly(id2, month(-1), "500"));
    expect(code(await monthly(id2, month(0), "500", {}, manager.token))).toBe(DUP);
  });

  it("two people saving at the same moment: only one is recorded", async () => {
    const id = await add("Esha");
    const rs = await Promise.all([collectDay(id, { hapta: "1000" }), collections(id, "1000", {}, manager.token), collectDay(id, { hapta: "1000" }, manager.token)]);
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => code(r) === DUP)).toHaveLength(2);
    expect(await balance(id)).toBe(100_000);
  });

  it("upad interest taken on one screen isn't taken again on another", async () => {
    const id = await add("Farhan");
    const loan = await upad(id);
    const due = (await get(`/members/${id}/upad-interest`)).toPayPaise as number;
    expect(due).toBeGreaterThan(0);
    const amt = String(due / 100);
    await ok(post(`/fund-loans/${loan}/payments`, { interestAmount: amt, date: today(), idempotencyKey: uniq("flp") }));
    expect(code(await post(`/members/${id}/upad-interest`, { amount: amt, date: today(), idempotencyKey: uniq("ui") }))).toBe(DUP);
    // hapta is new, the interest is a repeat: nothing at all is saved until it's answered
    expect(code(await collectDay(id, { hapta: "1000", interest: amt }))).toBe(DUP);
    expect(code(await post(`/fund-loans/${loan}/payments`, { interestAmount: amt, date: today(), idempotencyKey: uniq("flp") }))).toBe(DUP);
    const now = await get(`/members/${id}/upad-interest`);
    expect(now).toMatchObject({ interestDuePaise: 0, advancePaise: 0 });
    expect((await get(`/payments?memberId=${id}`)).total).toBe(0);
  });

  it("upad returned twice on the same day is asked, and interest on two different upads isn't", async () => {
    const id = await add("Gopal");
    const [a, b] = [await upad(id), await upad(id)];
    const pay = (loan: string, x: Record<string, unknown>) => post(`/fund-loans/${loan}/payments`, { date: today(), idempotencyKey: uniq("flp"), ...x });
    const due = String((await get(`/fund-loans/${a}`)).loan.interestDuePaise / 100);
    await ok(pay(a, { interestAmount: due }));
    await ok(pay(b, { interestAmount: due }));
    await ok(pay(a, { principalAmount: "2000" }));
    expect(code(await pay(a, { principalAmount: "2000" }))).toBe(DUP);
    expect((await get(`/fund-loans/${a}`)).loan.outstandingPaise).toBe(800_000);
  });

  it("a payment the member reported isn't also collected by the admin, or verified after it was", async () => {
    const id = await add("Hetal");
    const u = await addUser(o.orgId, o.code, o.admin.token, "member", id);
    const report = () => ok(post("/me/payment-requests", { amount: "1000", date: today(), method: "cash", idempotencyKey: uniq("req") }, u.token));
    const p1 = (await report()).payment._id;
    const r = await collectDay(id, { hapta: "1000" });
    expect(code(r)).toBe(DUP);
    expect(r.error!.message).toContain("reported");
    await ok(post(`/payments/${p1}/verify`, {}).then(async (x) => (x.status === 400 ? post(`/payments/${p1}/verify`, { accountId: o.cashAccountId }) : x)));
    expect(await balance(id)).toBe(100_000);

    // the other way round: collected at the meeting, reported in the evening
    const id2 = await add("Isha");
    const u2 = await addUser(o.orgId, o.code, o.admin.token, "member", id2);
    await ok(collectDay(id2, { hapta: "1000" }));
    const opts = await ok(api("GET", `/orgs/${o.orgId}/me/payment-options`, { token: u2.token }));
    expect(opts.schemes[0]).toMatchObject({ duePaise: 0, lastPaid: { amountPaise: 100_000 } });
    const send = (b: Record<string, unknown> = {}) => post("/me/payment-requests", { amount: "1000", date: today(), method: "cash", idempotencyKey: uniq("req"), ...b }, u2.token);
    const told = await send();
    expect(code(told)).toBe(DUP);
    expect(told.error!.message).toContain("already paid");
    expect((await get(`/payments?status=pending&memberId=${id2}`)).total).toBe(0); // nothing for the admin to check
    // the member says it really is in advance: the admin sees that, and what was already paid
    const p2 = (await ok(send({ advance: true }))).payment._id;
    const row = (await get(`/payments?status=pending&memberId=${id2}`)).items[0];
    expect(row).toMatchObject({ advance: true, alreadyPaid: { payment: { amountPaise: 100_000, by: "Org Admin" } } });
    expect(row.alreadyPaid.advanceFor).toBeTruthy();
    // sent again by mistake
    expect((await send({ advance: true })).error!.message).toContain("already reported");
    expect(code(await post(`/payments/${p2}/verify`, { accountId: o.cashAccountId }))).toBe(DUP);
    expect(await balance(id2)).toBe(100_000);
  });

  it("a hapta that is due can be reported without any question", async () => {
    const id = await add("Om");
    const u = await addUser(o.orgId, o.code, o.admin.token, "member", id);
    await ok(post("/me/payment-requests", { amount: "500", date: today(), method: "cash", idempotencyKey: uniq("req") }, u.token));
    const row = (await get(`/payments?status=pending&memberId=${id}`)).items[0];
    expect(row.alreadyPaid).toBeNull();
    expect(row.advance).toBeUndefined();
  });

  it("sending the same form again records nothing new, and never answers for a different amount", async () => {
    const id = await add("Jignesh");
    const key = uniq("cday");
    await ok(collectDay(id, { hapta: "1000", idempotencyKey: key }));
    const again = await ok(collectDay(id, { hapta: "1000", idempotencyKey: key }));
    expect(again.hapta.duplicate).toBe(true);
    expect((await collectDay(id, { hapta: "800", idempotencyKey: key })).status).toBe(409);
    expect(await balance(id)).toBe(100_000);
  });

  it("a refused part leaves nothing half saved", async () => {
    const id = await add("Kiran");
    expect((await collectDay(id, { hapta: "1000", interest: "100" })).status).toBe(400); // no upad
    expect(await balance(id)).toBe(0);
  });

  it("installments sent again are not returned twice", async () => {
    const id = await add("Lata");
    const [a, b] = [await upad(id), await upad(id)];
    for (const l of [a, b]) await ok(post(`/fund-loans/${l}/installments`, { count: 10, startMonth: month(0) }));
    const body = { installment: "2000", idempotencyKey: uniq("cday") };
    await ok(collectDay(id, body));
    const left = async () => (await get(`/fund-loans/${a}`)).loan.outstandingPaise + (await get(`/fund-loans/${b}`)).loan.outstandingPaise;
    expect(await left()).toBe(1_800_000);
    await ok(collectDay(id, body));
    expect(await left()).toBe(1_800_000);
  });

  it("one UPI payment (UTR) is recorded once, whichever screen; UPI money goes to the UPI account", async () => {
    const upi = await ok(post("/accounts", { name: "Mandal UPI", type: "upi", upiId: "mandal@okaxis" }));
    await ok(api("PATCH", `/orgs/${o.orgId}`, { token: o.admin.token, body: { settings: { upi: { enabled: true, accountId: upi._id } } } }));
    const id = await add("Manish");
    const loan = await upad(id);
    const due = String((await get(`/members/${id}/upad-interest`)).toPayPaise / 100);
    await ok(collectDay(id, { interest: due, method: "upi", reference: "123456789012" }));
    expect((await collections(id, "1000", { method: "upi", reference: "123456789012" })).status).toBe(409);
    const before = await cash();
    // the form was left on the cash account
    await ok(collections(id, "1000", { method: "upi", reference: "123456789099" }));
    expect(await cash()).toBe(before);
    expect(loan).toBeTruthy();
  });
});
