import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin, uniq } from "../helpers/api";
import { idsHash } from "@/services/personal-sync.service";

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
});
