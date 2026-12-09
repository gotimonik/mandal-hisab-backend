import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin } from "../helpers/api";

/** Household hisab: milk, maid … marked day by day, the month paid as one spending entry. */
describe("Personal Hisab household", () => {
  let me: { token: string };
  let other: { token: string };
  let milkCat: string, salary: string;
  const id = new ObjectId().toHexString();

  beforeAll(async () => {
    me = await registerAndLogin("Home Keeper");
    other = await registerAndLogin("Someone Else");
    const s = await ok(api("GET", "/me/personal/sync", { token: me.token }));
    milkCat = s.categories.find((k: any) => k.kind === "expense")._id;
    salary = s.categories.find((k: any) => k.kind === "income")._id;
  });

  it("adds an item with the id the phone gave it (sending twice saves once)", async () => {
    const body = { id, name: "Milk", kind: "milk", unit: "litre", pricing: "unit", qty: 1, rate: "64", startDate: "2026-11-01", categoryId: milkCat };
    const a = await ok(api("POST", "/me/personal/household", { token: me.token, body }));
    expect(a.item).toMatchObject({ _id: id, name: "Milk", ratePaise: 6400, qty: 1, days: {}, paid: {}, offDays: [], cutPerLeavePaise: 0 });
    const again = await ok(api("POST", "/me/personal/household", { token: me.token, body }));
    expect(again.duplicate).toBe(true);
    expect((await ok(api("GET", "/me/personal/household", { token: me.token }))).items).toHaveLength(1);
    // checks
    expect((await api("POST", "/me/personal/household", { token: me.token, body: { ...body, id: undefined, categoryId: salary } })).status).toBe(400);
    expect((await api("POST", "/me/personal/household", { token: me.token, body: { ...body, id: undefined, qty: 0.333 } })).status).toBe(422);
  });

  it("marks days, and back to usual", async () => {
    await ok(api("POST", `/me/personal/household/${id}/days`, { token: me.token, body: { dates: ["2026-11-03", "2026-11-04"], qty: 0 } }));
    const r = await ok(api("POST", `/me/personal/household/${id}/days`, { token: me.token, body: { dates: ["2026-11-05"], qty: 2 } }));
    expect(r.item.days).toEqual({ "2026-11-03": 0, "2026-11-04": 0, "2026-11-05": 2 });
    const back = await ok(api("POST", `/me/personal/household/${id}/days`, { token: me.token, body: { dates: ["2026-11-04"], qty: null } }));
    expect(back.item.days).toEqual({ "2026-11-03": 0, "2026-11-05": 2 });
  });

  it("pays a month: one spending entry for the worked-out bill, once", async () => {
    const entryId = new ObjectId().toHexString();
    // November: 30 − 1 + 1 = 30 litres × ₹64
    const p = await ok(api("POST", `/me/personal/household/${id}/pay`, { token: me.token, body: { month: "2026-11", entryId, date: "2026-12-01" } }));
    expect(p.item.paid["2026-11"]).toEqual({ entryId, amountPaise: 192000, date: "2026-12-01" });
    const again = await ok(api("POST", `/me/personal/household/${id}/pay`, { token: me.token, body: { month: "2026-11", entryId, date: "2026-12-01" } }));
    expect(again.item.paid["2026-11"].entryId).toBe(entryId);
    const s = await ok(api("GET", "/me/personal/sync", { token: me.token }));
    expect(s.entries.filter((e: any) => e._id === entryId)).toEqual([expect.objectContaining({ type: "expense", amountPaise: 192000, categoryId: milkCat, note: "Milk · 2026-11" })]);
    expect(s.household[0].paid["2026-11"].entryId).toBe(entryId);
    // a second payment for the same month is refused while the first entry is there
    expect((await api("POST", `/me/personal/household/${id}/pay`, { token: me.token, body: { month: "2026-11", entryId: new ObjectId().toHexString() } })).status).toBe(409);
    // the entry deleted: the month can be paid again
    await ok(api("DELETE", `/me/personal/entries/${entryId}`, { token: me.token }));
    const third = await ok(api("POST", `/me/personal/household/${id}/pay`, { token: me.token, body: { month: "2026-11", amount: "1900" } }));
    expect(third.item.paid["2026-11"].amountPaise).toBe(190000);
  });

  it("is the person's own", async () => {
    expect((await api("POST", `/me/personal/household/${id}/days`, { token: other.token, body: { dates: ["2026-11-03"], qty: 1 } })).status).toBe(404);
    expect((await ok(api("GET", "/me/personal/sync", { token: other.token }))).household).toEqual([]);
  });

  it("edits, archives and deletes", async () => {
    const u = await ok(api("PATCH", `/me/personal/household/${id}`, { token: me.token, body: { rate: "66", offDays: [0, 0], isArchived: true } }));
    expect(u.item).toMatchObject({ ratePaise: 6600, offDays: [0], isArchived: true });
    await ok(api("DELETE", `/me/personal/household/${id}`, { token: me.token }));
    expect((await ok(api("GET", "/me/personal/household", { token: me.token }))).items).toEqual([]);
  });
});
