import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin, uniq } from "../helpers/api";
import { cols } from "@/lib/collections";
import { formatDateOnly, todayIn } from "@/lib/dates";
import { runPersonalReminders } from "@/services/personal-reminders.service";

/** Family book: one Personal Hisab book that several people share. */
describe("Family book", () => {
  type P = { token: string; userId: string };
  let papa: P, mummy: P, son: P, stranger: P;
  let fam: string, code: string;
  const today = formatDateOnly(todayIn("Asia/Kolkata"));
  const call = (u: P, method: string, path: string, body?: unknown, book: string | null = fam) => api(method, `/me/personal${path}`, { token: u.token, body, headers: book ? { "x-personal-book": book } : {} });
  const sync = (u: P, book: string | null = fam) => ok(call(u, "GET", "/sync", undefined, book));
  const spend = async (u: P, amount: string, book: string | null = fam) => {
    const s = await sync(u, book);
    return call(u, "POST", "/entries", { type: "expense", amount, date: today, walletId: s.wallets[0]._id, categoryId: s.categories.find((k: any) => k.kind === "expense")._id, idempotencyKey: uniq("family") }, book);
  };
  const edit = async (u: P, id: string, amount: string) => {
    const s = await sync(papa);
    return call(u, "PATCH", `/entries/${id}`, { type: "expense", amount, date: today, walletId: s.wallets[0]._id, categoryId: s.categories.find((k: any) => k.kind === "expense")._id });
  };
  const notes = async (u: P, type: string) => (await cols()).notifications.find({ userId: new ObjectId(u.userId), type }).toArray();

  beforeAll(async () => {
    [papa, mummy, son, stranger] = [await registerAndLogin("Papa Shah"), await registerAndLogin("Mummy Shah"), await registerAndLogin("Son Shah"), await registerAndLogin("Stranger")];
    fam = (await ok(call(papa, "POST", "/books", { name: "Family" }, null))).book._id;
    await ok(spend(papa, "100")); // before it is shared
    await ok(spend(papa, "999", null)); // papa's own book
  });

  it("only the owner invites, never into the main book", async () => {
    expect((await call(papa, "POST", `/books/${papa.userId}/invite`, {}, null)).status).toBe(400);
    expect((await call(stranger, "POST", `/books/${fam}/invite`, {}, null)).status).toBe(404);
    expect((await sync(papa)).book.family).toBeNull();
    const a = await ok(call(papa, "POST", `/books/${fam}/invite`, {}));
    code = (await ok(call(papa, "POST", `/books/${fam}/invite`, {}))).invite.code;
    expect(code).toBe(a.invite.code);
    const renewed = (await ok(call(papa, "POST", `/books/${fam}/invite`, { renew: true }))).invite.code;
    expect(renewed).not.toBe(code);
    expect((await call(mummy, "GET", `/family/${code}`, undefined, null)).status).toBe(400);
    code = renewed;
  });

  it("a person sees who invited them, joins once, and the owner is told", async () => {
    expect(await ok(call(mummy, "GET", `/family/${code}`, undefined, null))).toMatchObject({ name: "Family", owner: "Papa Shah", people: 1, joined: false });
    // knowing the book's id is not enough
    expect((await sync(mummy)).book.id).toBe(mummy.userId);
    await ok(call(mummy, "POST", `/family/${code}`, {}, null));
    await ok(call(mummy, "POST", `/family/${code}`, {}, null));
    await ok(call(son, "POST", `/family/${code}`, {}, null));
    const s = await sync(papa);
    expect(s.book.family.people.map((p: any) => p.name)).toEqual(["Papa Shah", "Mummy Shah", "Son Shah"]);
    expect(await notes(papa, "personal.family.joined")).toHaveLength(2);
    const m = await sync(mummy);
    expect(m.book).toMatchObject({ id: fam, isMain: false });
    expect(m.book.family.invite).toBeNull(); // the link is the owner's to give
    expect(m.books.books.find((b: any) => b._id === fam)).toMatchObject({ shared: true, mine: false });
    expect(m.entries).toHaveLength(1);
    expect(m.entries[0].by).toBe(papa.userId);
  });

  it("everyone adds; an entry is changed only by who added it", async () => {
    const e = (await ok(spend(mummy, "250"))).entry._id;
    expect((await sync(papa)).entries.find((x: any) => x._id === e).by).toBe(mummy.userId);
    expect((await edit(papa, e, "1")).status).toBe(403);
    expect((await call(son, "DELETE", `/entries/${e}`)).status).toBe(403);
    expect((await edit(mummy, e, "260")).status).toBe(200);
    const mine = (await ok(spend(son, "10"))).entry._id;
    expect((await call(son, "DELETE", `/entries/${mine}`)).status).toBe(200);
    // no one's own book shows up anywhere, and theirs are untouched
    expect((await sync(papa, null)).entryCount).toBe(1);
    expect((await sync(mummy, null)).entryCount).toBe(0);
  });

  it("the book itself is looked after by the owner", async () => {
    const s = await sync(papa);
    const no = async (method: string, path: string, body?: unknown) => expect((await call(mummy, method, path, body)).status, `${method} ${path}`).toBe(403);
    await no("POST", "/wallets", { name: "X", kind: "cash" });
    await no("PATCH", `/wallets/${s.wallets[0]._id}`, { name: "Mine" });
    await no("DELETE", `/categories/${s.categories[0]._id}`);
    await no("PATCH", "/settings", { monthlyBudget: "10" });
    await no("POST", "/occasions", {});
    for (const [m, p, b] of [["PATCH", `/books/${fam}`, { name: "Mine" }], ["DELETE", `/books/${fam}`, { confirmName: "Family" }], ["POST", `/books/${fam}/reset`, { confirmName: "Family" }], ["POST", `/books/${fam}/invite`, {}], ["DELETE", `/books/${fam}/members/${son.userId}`, undefined]] as const) expect((await call(mummy, m, p, b)).status, `${m} ${p}`).toBe(404);
    await ok(call(papa, "PATCH", "/settings", { monthlyBudget: "5000" }));
    // udhar and reminders can be added by anyone
    const u = await ok(call(mummy, "POST", "/udhar", { name: "Neighbour" }));
    await no("DELETE", `/udhar/${u.item._id}`);
  });

  it("a reminder reaches everyone in the book", async () => {
    const cat = (await sync(mummy)).categories.find((k: any) => k.kind === "expense")._id;
    const r = await ok(call(mummy, "POST", "/reminders", { title: "Light bill", categoryId: cat, amount: "900", repeat: "once", dueDate: "2099-01-05", time: "09:00", remindBeforeMinutes: 0 }));
    await runPersonalReminders(new Date("2099-01-05T04:00:00Z"));
    for (const u of [papa, mummy, son]) expect((await notes(u, "personal.reminder")).filter((n) => n.title.includes("Light bill"))).toHaveLength(1);
    expect(await notes(stranger, "personal.reminder")).toHaveLength(0);
    await ok(call(son, "POST", `/reminders/${r.reminder._id}/paid`, { amount: "900" }));
    expect((await sync(papa)).entries.find((e: any) => e.amountPaise === 90000).by).toBe(son.userId);
  });

  it("someone removed sees nothing more, and their waiting changes never land in their own book", async () => {
    const s = await sync(son);
    await ok(call(papa, "DELETE", `/books/${fam}/members/${son.userId}`));
    const back = await sync(son);
    expect(back.book.id).toBe(son.userId);
    expect(back.entries).toHaveLength(0);
    const late = await call(son, "POST", "/entries", { type: "expense", amount: "5", date: today, walletId: s.wallets[0]._id, categoryId: s.categories[0]._id, idempotencyKey: uniq("late") });
    expect(late.status).toBe(403);
    expect((await call(son, "POST", "/categories", { name: "Sneaky", kind: "expense", tone: "sky" })).status).toBe(403);
    expect((await sync(son, null)).categories.some((k: any) => k.name === "Sneaky")).toBe(false);
    expect((await call(son, "POST", `/family/${code}`, {}, null)).status).toBe(400); // the old link is stopped
    expect(await notes(son, "personal.family.removed")).toHaveLength(1);
    // what he added stays, under his name, and the owner can now look after it
    const p = await sync(papa);
    expect(p.book.family.past).toEqual([{ _id: son.userId, name: "Son Shah" }]);
    const his = p.entries.find((e: any) => e.by === son.userId)._id;
    expect((await call(mummy, "DELETE", `/entries/${his}`)).status).toBe(403);
    expect((await call(papa, "DELETE", `/entries/${his}`)).status).toBe(200);
  });

  it("leaving is up to the person; the owner can't leave", async () => {
    code = (await ok(call(papa, "POST", `/books/${fam}/invite`, {}))).invite.code;
    await ok(call(son, "POST", `/family/${code}`, {}, null));
    expect((await sync(papa)).book.family.past).toEqual([]);
    expect((await call(papa, "DELETE", `/books/${fam}/members/${papa.userId}`)).status).toBe(400);
    await ok(call(son, "DELETE", `/books/${fam}/members/${son.userId}`));
    expect(await notes(papa, "personal.family.left")).toHaveLength(1);
    await ok(call(papa, "DELETE", `/books/${fam}/invite`));
    expect((await call(son, "POST", `/family/${code}`, {}, null)).status).toBe(400);
  });

  it("no more than 10 people, also when many join at once", async () => {
    const c = await cols();
    const id = (await ok(call(papa, "POST", "/books", { name: "Big" }, null))).book._id;
    const inv = (await ok(call(papa, "POST", `/books/${id}/invite`, {}, null))).invite.code;
    await c.personalBooks.updateOne({ _id: new ObjectId(id) }, { $set: { members: Array.from({ length: 8 }, () => ({ userId: new ObjectId(), joinedAt: new Date() })) } });
    const r = await Promise.all([mummy, son, stranger].map((u) => call(u, "POST", `/family/${inv}`, {}, null)));
    expect(r.map((x) => x.status).sort()).toEqual([200, 400, 400]);
    expect((await c.personalBooks.findOne({ _id: new ObjectId(id) }))!.members).toHaveLength(9);
    await c.personalBooks.updateOne({ _id: new ObjectId(id) }, { $set: { members: [], "invite.expiresAt": new Date(Date.now() - 1000) } });
    expect((await call(stranger, "GET", `/family/${inv}`, undefined, null)).status).toBe(400);
  });

  it("when the owner deletes their account the book goes to the next person", async () => {
    const c = await cols();
    const { deleteAccount } = await import("@/services/account-delete.service");
    const user = (await c.users.findOne({ _id: new ObjectId(papa.userId) }))!;
    const office = (await ok(call(papa, "POST", "/books", { name: "Office" }, null))).book._id;
    await ok(spend(papa, "77", office));
    await deleteAccount({ user } as never, { confirm: "DELETE" }, "127.0.0.1");
    const m = await sync(mummy);
    expect(m.book.id).toBe(fam);
    expect(m.book.family).toMatchObject({ ownerId: mummy.userId, people: [{ name: "Mummy Shah" }] });
    expect(m.entries.some((e: any) => e.by === papa.userId)).toBe(true);
    expect(await notes(mummy, "personal.family.yours")).toHaveLength(1);
    await ok(call(mummy, "PATCH", `/books/${fam}`, { name: "Our home" }));
    // his other, unshared book went with him
    expect(await c.personalEntries.countDocuments({ userId: new ObjectId(office) })).toBe(0);
  });
});
