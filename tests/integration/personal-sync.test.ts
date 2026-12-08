import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin, uniq } from "../helpers/api";
import { idsHash } from "@/services/personal-sync.service";
import { STARTER_CATEGORIES, STARTER_WALLETS } from "@/services/personal.service";

/**
 * Personal Hisab offline: the phone pulls a copy of the book, makes entries offline with its own
 * ids, and later finds out about edits and deletions made elsewhere.
 */

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

describe("Personal Hisab sync", () => {
  let me: { token: string; userId: string };
  let other: { token: string; userId: string };
  let cash: any, food: any;
  const pull = (q = "", token = me.token, headers?: Record<string, string>) => ok(api("GET", `/me/personal/sync${q}`, { token, headers }));

  beforeAll(async () => {
    me = await registerAndLogin("Offline Saver");
    other = await registerAndLogin("Someone Else");
  });

  it("a first pull is the whole book", async () => {
    const s = await pull();
    expect(s.full).toBe(true);
    expect(s.user).toBe(me.userId);
    expect(s.book).toMatchObject({ id: me.userId, isMain: true });
    expect(s.wallets.map((w: any) => w.key)).toEqual(["cash", "bank"]);
    expect(s.categories.length).toBeGreaterThan(5);
    expect(s.entries).toEqual([]);
    expect(s.entryCount).toBe(0);
    expect(s.reminders.reminders).toEqual([]);
    cash = s.wallets[0];
    food = s.categories.find((k: any) => k.key === "food");
  });

  it("an entry made offline keeps the id the phone gave it, and saves once", async () => {
    const id = new ObjectId().toHexString();
    const body = { id, type: "expense", amount: "75", date: today(), walletId: cash._id, categoryId: food._id, idempotencyKey: uniq("pe") };
    const one = await ok(api("POST", "/me/personal/entries", { token: me.token, body }));
    expect(one.entry._id).toBe(id);
    const two = await ok(api("POST", "/me/personal/entries", { token: me.token, body }));
    expect(two).toMatchObject({ duplicate: true, entry: { _id: id } });
    // the phone can edit it by that id straight away
    await ok(api("PATCH", `/me/personal/entries/${id}`, { token: me.token, body: { ...body, amount: "80", note: "Tea" } }));
  });

  it("an id that is already someone else's is refused, not taken over", async () => {
    const theirs = await ok(api("POST", "/me/personal/entries", { token: other.token, body: { type: "expense", amount: "5", date: today(), walletId: (await pull("", other.token)).wallets[0]._id, categoryId: (await pull("", other.token)).categories[0]._id, idempotencyKey: uniq("pe") } }));
    const res = await api("POST", "/me/personal/entries", { token: me.token, body: { id: theirs.entry._id, type: "expense", amount: "9", date: today(), walletId: cash._id, categoryId: food._id, idempotencyKey: uniq("pe") } });
    expect(res.status).toBe(409);
  });

  it("later pulls give what changed, and the ids hash shows deletions", async () => {
    const first = await pull();
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0]).toMatchObject({ amountPaise: 8000, note: "Tea", walletId: cash._id, categoryId: food._id, date: today(), source: null });
    expect(first.entryHash).toBe(idsHash([first.entries[0]._id]));

    // nothing changed: the overlap may repeat recent entries, but the hash is the same
    const again = await pull(`?since=${encodeURIComponent(first.serverTime)}`);
    expect(again.full).toBe(false);
    expect(again.entryHash).toBe(first.entryHash);
    expect(again.ids).toBeUndefined();

    // deleted elsewhere: the hash changes; asking with ids=1 lists what is left
    await ok(api("DELETE", `/me/personal/entries/${first.entries[0]._id}`, { token: me.token }));
    const after = await pull(`?since=${encodeURIComponent(first.serverTime)}&ids=1`);
    expect(after.entryCount).toBe(0);
    expect(after.entryHash).not.toBe(first.entryHash);
    expect(after.ids).toEqual([]);
  });

  it("each book syncs on its own", async () => {
    const book = await ok(api("POST", "/me/personal/books", { token: me.token, body: { name: uniq("Office") } }));
    const id = book.book._id;
    const s = await pull("", me.token, { "x-personal-book": id });
    expect(s.book).toMatchObject({ id, isMain: false });
    expect(s.user).toBe(me.userId);
    expect(s.entries).toEqual([]);
  });

  it("wallets, categories and reminders made offline keep their ids and save once", async () => {
    const oid = () => new ObjectId().toHexString();
    const wid = oid();
    const w1 = await ok(api("POST", "/me/personal/wallets", { token: me.token, body: { id: wid, name: "Paytm", kind: "upi", upiApp: "paytm" } }));
    expect(w1.wallet._id).toBe(wid);
    const w2 = await ok(api("POST", "/me/personal/wallets", { token: me.token, body: { id: wid, name: "Paytm", kind: "upi" } }));
    expect(w2).toMatchObject({ duplicate: true, wallet: { _id: wid } });
    // another wallet with the same name is still refused
    expect((await api("POST", "/me/personal/wallets", { token: me.token, body: { id: oid(), name: "paytm" } })).status).toBe(409);

    const kid = oid();
    const k1 = await ok(api("POST", "/me/personal/categories", { token: me.token, body: { id: kid, kind: "expense", name: "Chai", tone: "amber" } }));
    expect(k1.category._id).toBe(kid);
    expect((await ok(api("POST", "/me/personal/categories", { token: me.token, body: { id: kid, kind: "expense", name: "Chai" } }))).duplicate).toBe(true);

    // an entry can use both straight away
    const eid = oid();
    await ok(api("POST", "/me/personal/entries", { token: me.token, body: { id: eid, type: "expense", amount: "20", date: today(), walletId: wid, categoryId: kid, idempotencyKey: uniq("pe") } }));

    const rid = oid();
    const rem = { id: rid, kind: "pay", title: "Rent", amount: "5000", categoryId: kid, walletId: wid, repeat: "monthly", dueDate: today(), time: "10:00", remindBeforeMinutes: 60 };
    const r1 = await ok(api("POST", "/me/personal/reminders", { token: me.token, body: rem }));
    expect(r1.reminder._id).toBe(rid);
    expect((await ok(api("POST", "/me/personal/reminders", { token: me.token, body: rem }))).duplicate).toBe(true);
    // "paid" offline: the entry the phone already shows keeps its id
    const paidId = oid();
    const paid = await ok(api("POST", `/me/personal/reminders/${rid}/paid`, { token: me.token, body: { record: true, entryId: paidId } }));
    expect(paid.entry._id).toBe(paidId);

    const s = await pull();
    expect(s.reminderDocs).toEqual([expect.objectContaining({ _id: rid, title: "Rent", anchorDay: Number(today().slice(8, 10)), isActive: true, lastPaidDate: today(), walletId: wid, categoryId: kid })]);
    expect(s.reminderDocs[0].dueDate > today()).toBe(true);
    expect(s.books.books[0]).toMatchObject({ _id: me.userId, isMain: true });
  });

  it("a book made offline gets its id, and its starter wallets and categories the ids the phone gave them", async () => {
    const oid = () => new ObjectId().toHexString();
    const id = oid();
    const starter = { wallets: Object.fromEntries(STARTER_WALLETS.map((w) => [w.key, oid()])), categories: Object.fromEntries(STARTER_CATEGORIES.map((k) => [k.key, oid()])) };
    const b1 = await ok(api("POST", "/me/personal/books", { token: me.token, body: { id, name: "Shop", starter } }));
    expect(b1.book._id).toBe(id);
    const b2 = await ok(api("POST", "/me/personal/books", { token: me.token, body: { id, name: "Shop", starter } }));
    expect(b2.duplicate).toBe(true);
    const s = await pull("", me.token, { "x-personal-book": id });
    expect(s.book.id).toBe(id);
    expect(s.wallets.map((w: any) => w._id)).toEqual(STARTER_WALLETS.map((w) => starter.wallets[w.key]));
    expect(s.categories.find((k: any) => k.key === "food")._id).toBe(starter.categories.food);
    // an entry made offline in that book, with those ids
    await ok(api("POST", "/me/personal/entries", { token: me.token, headers: { "x-personal-book": id }, body: { id: oid(), type: "expense", amount: "9", date: today(), walletId: starter.wallets.cash, categoryId: starter.categories.food, idempotencyKey: uniq("pe") } }));
    expect((await pull("", me.token, { "x-personal-book": id })).entryCount).toBe(1);
    expect((await pull()).books.books.map((b: any) => b._id)).toContain(id);
  });
});
