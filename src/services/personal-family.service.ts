import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { badRequest, notFound } from "@/lib/errors";
import type { AuthContext } from "@/lib/auth";
import type { PersonalBookDoc } from "@/types/models";
import { copy } from "./notification-copy";
import { notify } from "./notification.service";
import { MAX_BOOKS, bookLink, dropBookBills, dropBookRecords, inBook, realUserId } from "./personal-books.service";

/**
 * Family book: a Personal Hisab book (never the main one) that several people share.
 *
 * It is an ordinary extra book, whose owner invites people with a link (7 days, can be stopped);
 * `withBook` lets the people who joined open it like one of their own, so the whole of Personal
 * Hisab — offline copy included — works on it. Everyone sees all of it and adds their own money;
 * an entry is changed only by who added it, and the book itself is looked after by its owner
 * (joinedMay, assertMyEntry). Each person's own books are never visible to the others.
 */

export const MAX_PEOPLE = 10;
const INVITE_DAYS = 7;
const CODE = /^[A-Za-z0-9_-]{22}$/;

/** `renew`: make a new link, so the old one stops working */
export const InviteSchema = z.object({ renew: z.boolean().optional() });

async function ownBook(me: ObjectId, id: ObjectId): Promise<PersonalBookDoc> {
  if (id.equals(me)) throw badRequest("Your main book is only yours. Make a family book to share");
  const book = await (await cols()).personalBooks.findOne({ _id: id, userId: me });
  if (!book) throw notFound("Book");
  return book;
}
const live = (b: PersonalBookDoc) => (b.invite && b.invite.expiresAt.getTime() > Date.now() ? b.invite : null);

/** The link's code: the one in use, or a new one. Sharing starts with the first. */
export async function makeInvite(auth: AuthContext, id: ObjectId, input: z.infer<typeof InviteSchema>) {
  const c = await cols();
  const book = await ownBook(auth.user._id, id);
  if ((book.members?.length ?? 0) + 1 >= MAX_PEOPLE) throw badRequest(`A family book can have up to ${MAX_PEOPLE} people`);
  let invite = input.renew ? null : live(book);
  if (!invite) {
    invite = { code: randomBytes(16).toString("base64url"), expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000) };
    const now = new Date();
    // what was noted before it was shared is the owner's
    if (!book.sharedAt) await c.personalEntries.updateMany({ userId: id, addedBy: { $exists: false } }, { $set: { addedBy: auth.user._id, updatedAt: now } });
    await c.personalBooks.updateOne({ _id: id, userId: auth.user._id }, { $set: { invite, sharedAt: book.sharedAt ?? now, updatedAt: now } });
  }
  return { invite: { code: invite.code, expiresAt: invite.expiresAt } };
}

export async function stopInvite(auth: AuthContext, id: ObjectId) {
  await ownBook(auth.user._id, id);
  await (await cols()).personalBooks.updateOne({ _id: id, userId: auth.user._id }, { $set: { invite: null, updatedAt: new Date() } });
  return { ok: true };
}

async function byCode(code: string) {
  const book = CODE.test(code) ? await (await cols()).personalBooks.findOne({ "invite.code": code }) : null;
  if (!book || !live(book)) throw badRequest("This invitation has ended. Ask for a new link");
  return book;
}
const isIn = (b: PersonalBookDoc, me: ObjectId) => b.userId.equals(me) || !!b.members?.some((m) => m.userId.equals(me));

/** What the person sees before joining: the book's name and who shares it. */
export async function previewInvite(auth: AuthContext, code: string) {
  const book = await byCode(code);
  const owner = await (await cols()).users.findOne({ _id: book.userId }, { projection: { name: 1 } });
  return { bookId: book._id, name: book.name, owner: owner?.name ?? "", people: (book.members?.length ?? 0) + 1, joined: isIn(book, auth.user._id) };
}

export async function joinFamily(auth: AuthContext, code: string) {
  const c = await cols();
  const me = auth.user._id;
  const book = await byCode(code);
  if (isIn(book, me)) return { bookId: book._id, name: book.name };
  if ((await c.personalBooks.countDocuments(inBook(me))) >= MAX_BOOKS - 1) throw badRequest(`You can keep up to ${MAX_BOOKS} books`);
  const now = new Date();
  // the link still works, there is room, and they aren't in it yet — checked with the write itself
  const r = await c.personalBooks.updateOne(
    { _id: book._id, "invite.code": code, "invite.expiresAt": { $gt: now }, "members.userId": { $ne: me }, [`members.${MAX_PEOPLE - 2}`]: { $exists: false } },
    { $push: { members: { userId: me, joinedAt: now } }, $pull: { past: { userId: me } }, $set: { updatedAt: now } },
  );
  if (!r.modifiedCount) {
    const again = await c.personalBooks.findOne({ _id: book._id });
    if (again && isIn(again, me)) return { bookId: book._id, name: book.name };
    if (again && (again.members?.length ?? 0) >= MAX_PEOPLE - 1) throw badRequest(`A family book can have up to ${MAX_PEOPLE} people`);
    throw badRequest("This invitation has ended. Ask for a new link");
  }
  await notify({ organizationId: null, userId: book.userId, type: "personal.family.joined", copy: copy("personal.family.joined", { name: auth.user.name, book: book.name }, "INR"), link: bookLink("/personal/family", book._id, book.userId), dedupeKey: `ph-family-in:${book._id.toHexString()}:${me.toHexString()}:${now.getTime()}` });
  return { bookId: book._id, name: book.name };
}

/** The owner removes someone, or someone leaves. What they added stays, with their name. */
export async function removePerson(auth: AuthContext, id: ObjectId, who: ObjectId) {
  const c = await cols();
  const me = auth.user._id;
  const book = await c.personalBooks.findOne({ _id: id, ...inBook(me) });
  if (!book) throw notFound("Book");
  const leaving = who.equals(me);
  if (book.userId.equals(who)) throw badRequest("The person who made the book can't leave it. They can delete it in Books");
  if (!leaving && !book.userId.equals(me)) throw notFound("Person");
  const person = await c.users.findOne({ _id: who }, { projection: { name: 1 } });
  const now = new Date();
  const r = await c.personalBooks.updateOne(
    { _id: id, "members.userId": who },
    {
      $pull: { members: { userId: who } },
      $push: { past: { userId: who, name: person?.name ?? "" } },
      // someone removed can't come back with the link they still have
      $set: { updatedAt: now, ...(leaving ? {} : { invite: null }) },
    },
  );
  if (!r.modifiedCount) throw notFound("Person");
  const type = leaving ? "personal.family.left" : "personal.family.removed";
  const to = leaving ? book.userId : who;
  await notify({ organizationId: null, userId: to, type, copy: copy(type, { name: auth.user.name, book: book.name }, "INR"), link: leaving ? bookLink("/personal/family", id, to) : "/personal", dedupeKey: `ph-family-out:${id.toHexString()}:${who.toHexString()}:${now.getTime()}` });
  return { ok: true };
}

/** For the phone's copy of the book: who is in it (null: not shared). The link is the owner's to give. */
export async function familyOf(auth: AuthContext) {
  if (!auth.personal?.family) return null;
  const c = await cols();
  const book = await c.personalBooks.findOne({ _id: auth.personal.bookId });
  if (!book?.sharedAt) return null;
  const ids = [book.userId, ...(book.members ?? []).map((m) => m.userId)];
  const users = await c.users.find({ _id: { $in: ids } }, { projection: { name: 1 } }).toArray();
  const names = new Map(users.map((u) => [u._id.toHexString(), u.name]));
  const mine = book.userId.equals(realUserId(auth));
  const invite = mine ? live(book) : null;
  return {
    ownerId: book.userId.toHexString(),
    max: MAX_PEOPLE,
    people: ids.map((i) => ({ _id: i.toHexString(), name: names.get(i.toHexString()) ?? "" })),
    past: (book.past ?? []).map((p) => ({ _id: p.userId.toHexString(), name: p.name })),
    invite: invite ? { code: invite.code, expiresAt: invite.expiresAt.toISOString() } : null,
  };
}

/** The person is deleting their account (account-delete.service). */
export async function leaveAllBooks(me: ObjectId) {
  const c = await cols();
  const now = new Date();
  await c.personalBooks.updateMany({ "members.userId": me }, { $pull: { members: { userId: me } }, $set: { updatedAt: now } });
  for (const b of await c.personalBooks.find({ userId: me }).toArray()) {
    const next = b.members?.[0];
    if (!next) {
      await dropBookBills(b._id);
      await dropBookRecords(b._id);
      await c.personalBooks.deleteOne({ _id: b._id });
      continue;
    }
    await c.personalBooks.updateOne({ _id: b._id }, { $set: { userId: next.userId, invite: null, updatedAt: now }, $pull: { members: { userId: next.userId } } });
    await notify({ organizationId: null, userId: next.userId, type: "personal.family.yours", copy: copy("personal.family.yours", { book: b.name }, "INR"), link: bookLink("/personal/family", b._id, next.userId), dedupeKey: `ph-family-yours:${b._id.toHexString()}` });
  }
  // no name is kept, and their bills' files go with the account: the entries stay without them
  await c.personalBooks.updateMany({ "past.userId": me }, { $pull: { past: { userId: me } } });
  await c.personalEntries.updateMany({ addedBy: me, userId: { $ne: me }, bill: { $ne: null } }, { $set: { bill: null, updatedAt: now } });
}
