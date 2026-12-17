import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin } from "../helpers/api";

/** Udhar: a khata page per person — given, got, and what is left either way. */
describe("Personal Hisab udhar", () => {
  let me: { token: string };
  let other: { token: string };
  const id = new ObjectId().toHexString();
  const line = new ObjectId().toHexString();

  beforeAll(async () => {
    me = await registerAndLogin("Udhar Keeper");
    other = await registerAndLogin("Someone Else");
  });

  it("adds a person with the phone's id (twice saves once)", async () => {
    const a = await ok(api("POST", "/me/personal/udhar", { token: me.token, body: { id, name: "Ramesh bhai", phone: "98250 12345" } }));
    expect(a.item).toMatchObject({ _id: id, name: "Ramesh bhai", phone: "98250 12345", lines: [], remindOn: null });
    expect((await ok(api("POST", "/me/personal/udhar", { token: me.token, body: { id, name: "Ramesh bhai" } }))).duplicate).toBe(true);
  });

  it("gives and gets; settling clears the ask-on day", async () => {
    await ok(api("POST", `/me/personal/udhar/${id}/lines`, { token: me.token, body: { id: line, type: "gave", amount: "3000", date: "2026-12-01", note: "Hospital" } }));
    // sent twice: once
    const twice = await ok(api("POST", `/me/personal/udhar/${id}/lines`, { token: me.token, body: { id: line, type: "gave", amount: "3000", date: "2026-12-01" } }));
    expect(twice.item.lines).toHaveLength(1);
    await ok(api("PATCH", `/me/personal/udhar/${id}`, { token: me.token, body: { remindOn: "2026-12-20" } }));
    const part = await ok(api("POST", `/me/personal/udhar/${id}/lines`, { token: me.token, body: { type: "got", amount: "1000", date: "2026-12-05" } }));
    expect(part.item.remindOn).toBe("2026-12-20");
    const done = await ok(api("POST", `/me/personal/udhar/${id}/lines`, { token: me.token, body: { type: "got", amount: "2000", date: "2026-12-09" } }));
    expect(done.item.remindOn).toBeNull();
    expect(done.item.lines.map((l: any) => [l.type, l.amountPaise])).toEqual([["gave", 300000], ["got", 100000], ["got", 200000]]);
    const s = await ok(api("GET", "/me/personal/sync", { token: me.token }));
    expect(s.udhar[0]._id).toBe(id);
  });

  it("removes a line, and is the person's own", async () => {
    const r = await ok(api("DELETE", `/me/personal/udhar/${id}/lines/${line}`, { token: me.token }));
    expect(r.item.lines).toHaveLength(2);
    expect((await api("POST", `/me/personal/udhar/${id}/lines`, { token: other.token, body: { type: "gave", amount: "5", date: "2026-12-01" } })).status).toBe(404);
    expect((await ok(api("GET", "/me/personal/sync", { token: other.token }))).udhar).toEqual([]);
    await ok(api("DELETE", `/me/personal/udhar/${id}`, { token: me.token }));
    expect((await ok(api("GET", "/me/personal/udhar", { token: me.token }))).items).toEqual([]);
  });
});

describe("Personal Hisab udhar from a wallet", () => {
  let me: { token: string };
  let cash: string;
  const balance = async () => (await ok(api("GET", "/me/personal/sync", { token: me.token }))).wallets.find((w: any) => w._id === cash).balancePaise;

  beforeAll(async () => {
    me = await registerAndLogin("Wallet Lender");
    cash = (await ok(api("GET", "/me/personal/sync", { token: me.token }))).wallets[0]._id;
  });

  it("gave from Cash takes it out of Cash, got into Cash puts it back — not spending or income", async () => {
    const start = await balance();
    const p = await ok(api("POST", "/me/personal/udhar", { token: me.token, body: { name: "Suresh" } }));
    const entryId = new ObjectId().toHexString();
    const gave = await ok(api("POST", `/me/personal/udhar/${p.item._id}/lines`, { token: me.token, body: { type: "gave", amount: "5000", date: "2026-12-10", walletId: cash, entryId } }));
    expect(gave.item.lines[0]).toMatchObject({ walletId: cash, entryId });
    expect(await balance()).toBe(start - 500000);
    const s = await ok(api("GET", "/me/personal/sync", { token: me.token }));
    expect(s.entries.find((e: any) => e._id === entryId)).toMatchObject({ type: "out", amountPaise: 500000, walletId: cash, note: "Udhar · Suresh", udhar: { personId: p.item._id, lineId: gave.item.lines[0]._id } });
    // the month's spending and income don't move
    const o = await ok(api("GET", "/me/personal/overview?month=2026-12", { token: me.token }));
    expect(o.monthTotals).toMatchObject({ incomePaise: 0, expensePaise: 0 });
    // changed only on the Udhar page
    expect((await api("DELETE", `/me/personal/entries/${entryId}`, { token: me.token })).status).toBe(400);
    expect((await api("PATCH", `/me/personal/entries/${entryId}`, { token: me.token, body: { type: "expense", amount: "1", date: "2026-12-10", walletId: cash } })).status).toBe(400);

    const got = await ok(api("POST", `/me/personal/udhar/${p.item._id}/lines`, { token: me.token, body: { type: "got", amount: "2000", date: "2026-12-12", walletId: cash } }));
    expect(await balance()).toBe(start - 300000);
    // kept outside the wallets: no change
    await ok(api("POST", `/me/personal/udhar/${p.item._id}/lines`, { token: me.token, body: { type: "gave", amount: "100", date: "2026-12-12" } }));
    expect(await balance()).toBe(start - 300000);

    // removing a line puts the money back; removing the person takes the rest
    await ok(api("DELETE", `/me/personal/udhar/${p.item._id}/lines/${got.item.lines[1]._id}`, { token: me.token }));
    expect(await balance()).toBe(start - 500000);
    await ok(api("DELETE", `/me/personal/udhar/${p.item._id}`, { token: me.token }));
    expect(await balance()).toBe(start);
  });
});
