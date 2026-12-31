import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin } from "../helpers/api";
import { cols } from "@/lib/collections";
import { formatDateOnly, todayIn } from "@/lib/dates";

describe("Personal Hisab loans", () => {
  let me: { token: string; userId: string }, other: { token: string };
  let cat: string, salary: string;
  const id = new ObjectId().toHexString();
  const today = formatDateOnly(todayIn("Asia/Kolkata"));
  const sync = () => ok(api("GET", "/me/personal/sync", { token: me.token }));
  const body = (over = {}) => ({ id, name: "Home loan", kind: "home", left: "500000", asOf: today, rate: 8.5, emi: "12000", dueDay: 5, categoryId: cat, ...over });
  const post = (path: string, b: unknown, token = me.token) => api("POST", `/me/personal/loans${path}`, { token, body: b });
  beforeAll(async () => {
    me = await registerAndLogin("Loan Payer");
    other = await registerAndLogin("Someone Else");
    const s = await sync();
    cat = s.categories.find((k: any) => k.key === "loan")._id;
    salary = s.categories.find((k: any) => k.kind === "income")._id;
  });

  it("is added once, with the phone's id, and checked", async () => {
    expect((await ok(post("", body()))).item).toMatchObject({ _id: id, leftPaise: 50_000_000, emiPaise: 1_200_000, rate: 8.5, paid: {}, extras: [] });
    expect((await ok(post("", body()))).duplicate).toBe(true);
    expect((await sync()).loans).toHaveLength(1);
    // ₹5,00,000 at 8.5% is ₹3,542 of interest a month
    expect((await post("", body({ id: undefined, emi: "3500" }))).status).toBe(400);
    expect((await post("", body({ id: undefined, categoryId: salary }))).status).toBe(400);
    expect((await post("", body({ id: undefined, dueDay: 32 }))).status).toBe(422);
    const gold = await ok(post("", body({ id: undefined, name: "Gold loan", kind: "gold", emi: null })));
    expect(gold.item.emiPaise).toBeNull();
    await ok(api("DELETE", `/me/personal/loans/${gold.item._id}`, { token: me.token }));
  });

  it("an EMI becomes one spending entry, once a month", async () => {
    const entryId = new ObjectId().toHexString();
    const b = { month: today.slice(0, 7), amount: "12000", entryId };
    await ok(post(`/${id}/pay`, b));
    await ok(post(`/${id}/pay`, b)); // sent again
    const s = await sync();
    expect(s.entries.filter((e: any) => e.categoryId === cat)).toEqual([expect.objectContaining({ _id: entryId, amountPaise: 1_200_000, type: "expense" })]);
    expect((await post(`/${id}/pay`, { ...b, entryId: undefined })).status).toBe(409);
    // the entry deleted: it can be noted again
    await ok(api("DELETE", `/me/personal/entries/${entryId}`, { token: me.token }));
    await ok(post(`/${id}/pay`, { ...b, entryId: undefined }));
  });

  it("extra payments are kept, noted as spending or not", async () => {
    const x = { id: new ObjectId().toHexString(), amount: "20000", date: today };
    expect((await ok(post(`/${id}/extra`, x))).item.extras).toHaveLength(1);
    expect((await ok(post(`/${id}/extra`, x))).duplicate).toBe(true);
    const l = (await ok(post(`/${id}/extra`, { amount: "5000", date: today, record: false }))).item;
    expect(l.extras.map((e: any) => !!e.entryId)).toEqual([true, false]);
    expect((await sync()).entries.filter((e: any) => e.amountPaise === 2_000_000)).toHaveLength(1);
    expect((await post(`/${id}/extra`, { amount: "5", date: "2020-01-01" })).status).toBe(400);
  });

  it("is only the person's own; starting the book afresh takes it, the entries stay when a loan is removed", async () => {
    for (const r of [await post(`/${id}/pay`, { month: "2027-01", amount: "1" }, other.token), await api("PATCH", `/me/personal/loans/${id}`, { token: other.token, body: { name: "X" } }), await api("DELETE", `/me/personal/loans/${id}`, { token: other.token })]) expect(r.status).toBe(404);
    expect((await ok(api("PATCH", `/me/personal/loans/${id}`, { token: me.token, body: { left: "400000", rate: 9 } }))).item).toMatchObject({ leftPaise: 40_000_000, rate: 9, name: "Home loan" });
    const n = (await sync()).entryCount;
    await ok(api("DELETE", `/me/personal/loans/${id}`, { token: me.token }));
    expect((await sync()).entryCount).toBe(n);
    await ok(post("", body({ id: undefined })));
    await ok(api("POST", `/me/personal/books/${me.userId}/reset`, { token: me.token, body: { confirmName: "Personal" } }));
    expect(await (await cols()).personalLoans.countDocuments({ userId: new ObjectId(me.userId) })).toBe(0);
  });
});
