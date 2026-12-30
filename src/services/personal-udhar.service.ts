import { ObjectId } from "mongodb";
import { z } from "zod";
import { realUserId } from "./personal-books.service";
import { cols } from "@/lib/collections";
import { badRequest, conflict, isDuplicateKeyError, notFound } from "@/lib/errors";
import { formatDateOnly } from "@/lib/dates";
import type { AuthContext } from "@/lib/auth";
import type { PersonalUdharDoc } from "@/types/models";
import { dateOnly, money, objectId, phone } from "@/validators/common";
import { ensureSetup } from "./personal.service";

/**
 * Udhar: money lent to or borrowed from someone, kept like a khata — one page per person with
 * what was given and got, and what is left either way. It sits outside the wallets (lending is
 * not spending). Every query is filtered by the book's id, like the rest of Personal Hisab.
 */

const MAX_PEOPLE = 200;
const MAX_LINES = 1000;

export const UdharSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(60),
  phone: phone.nullable(),
  /** made offline on the phone */
  id: objectId.optional(),
});
export const UdharUpdateSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(60).optional(),
  phone: phone.nullable(),
  remindOn: dateOnly.nullable().optional(),
  isArchived: z.boolean().optional(),
});
export const LineSchema = z.object({
  type: z.enum(["gave", "got"]),
  amount: money(),
  date: dateOnly,
  note: z.string().trim().max(120).optional().nullable().transform((v) => v || null),
  /** the wallet the money left (gave) or came into (got); none = kept outside the wallets */
  walletId: objectId.optional().nullable().or(z.literal("").transform(() => null)),
  id: objectId.optional(),
  /** the id the phone gave the wallet's entry it already shows */
  entryId: objectId.optional(),
});

export function udharRaw(u: PersonalUdharDoc) {
  return {
    _id: u._id.toHexString(),
    name: u.name,
    phone: u.phone,
    lines: u.lines.map((l) => ({ _id: l._id.toHexString(), type: l.type, amountPaise: l.amountPaise, date: formatDateOnly(l.date), note: l.note, walletId: l.walletId ? l.walletId.toHexString() : null, entryId: l.entryId ? l.entryId.toHexString() : null, createdAt: l.createdAt.toISOString() })),
    remindOn: u.remindOn ? formatDateOnly(u.remindOn) : null,
    isArchived: u.isArchived,
    updatedAt: u.updatedAt.toISOString(),
  };
}

/** What is left: more than 0 = they will give you; less than 0 = you will give them. */
export const udharBalance = (u: Pick<PersonalUdharDoc, "lines">) => u.lines.reduce((a, l) => a + (l.type === "gave" ? l.amountPaise : -l.amountPaise), 0);

async function mine(auth: AuthContext, id: ObjectId) {
  const u = await (await cols()).personalUdhar.findOne({ _id: id, userId: auth.user._id });
  if (!u) throw notFound("Person");
  return u;
}

export async function listUdhar(auth: AuthContext) {
  const rows = await (await cols()).personalUdhar.find({ userId: auth.user._id }).sort({ updatedAt: -1, _id: 1 }).toArray();
  return { items: rows.map(udharRaw) };
}

export async function createUdhar(auth: AuthContext, input: z.infer<typeof UdharSchema>) {
  await ensureSetup(auth);
  const c = await cols();
  const userId = auth.user._id;
  if ((await c.personalUdhar.countDocuments({ userId })) >= MAX_PEOPLE) throw badRequest(`You can keep up to ${MAX_PEOPLE} people`);
  const now = new Date();
  const doc: PersonalUdharDoc = { _id: input.id ?? new ObjectId(), userId, name: input.name, phone: input.phone ?? null, lines: [], remindOn: null, isArchived: false, createdAt: now, updatedAt: now };
  try {
    await c.personalUdhar.insertOne(doc);
  } catch (e) {
    if (!isDuplicateKeyError(e) || !input.id) throw e;
    const again = await c.personalUdhar.findOne({ _id: input.id, userId });
    if (!again) throw conflict("This could not be saved. Please add it again");
    return { item: udharRaw(again), duplicate: true };
  }
  return { item: udharRaw(doc) };
}

export async function updateUdhar(auth: AuthContext, id: ObjectId, input: z.infer<typeof UdharUpdateSchema>) {
  await mine(auth, id);
  const set: Partial<PersonalUdharDoc> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name;
  if (input.phone !== undefined) set.phone = input.phone ?? null;
  if (input.remindOn !== undefined) set.remindOn = input.remindOn;
  if (input.isArchived !== undefined) set.isArchived = input.isArchived;
  await (await cols()).personalUdhar.updateOne({ _id: id, userId: auth.user._id }, { $set: set });
  return { item: udharRaw(await mine(auth, id)) };
}

/** Removing a person takes their wallet entries with them (the money goes back as it was). */
export async function deleteUdhar(auth: AuthContext, id: ObjectId) {
  const c = await cols();
  const r = await c.personalUdhar.deleteOne({ _id: id, userId: auth.user._id });
  if (!r.deletedCount) throw notFound("Person");
  await c.personalEntries.deleteMany({ userId: auth.user._id, "udhar.personId": id });
  return { ok: true };
}

/** Add "I gave" / "I got". Safe to send twice (the phone's id). */
export async function addLine(auth: AuthContext, id: ObjectId, input: z.infer<typeof LineSchema>) {
  const c = await cols();
  const u = await mine(auth, id);
  const lineId = input.id ?? new ObjectId();
  if (u.lines.some((l) => l._id.equals(lineId))) return { item: udharRaw(u), duplicate: true };
  if (u.lines.length >= MAX_LINES) throw badRequest(`Up to ${MAX_LINES} entries for one person`);
  const now = new Date();
  const userId = auth.user._id;
  let entryId: ObjectId | null = null;
  if (input.walletId) {
    const w = await c.personalWallets.findOne({ _id: input.walletId, userId });
    if (!w) throw notFound("Wallet");
    if (w.isArchived) throw badRequest(`"${w.name}" is hidden. Show it again in Wallets to use it`);
    // money out (gave) or in (got) of the wallet: not spending or income
    entryId = input.entryId ?? new ObjectId();
    try {
      await c.personalEntries.insertOne({
        _id: entryId,
        userId,
        type: input.type === "gave" ? "out" : "in",
        amountPaise: input.amount,
        date: input.date,
        walletId: w._id,
        toWalletId: null,
        categoryId: null,
        note: `Udhar · ${u.name}${input.note ? ` · ${input.note}` : ""}`,
        idempotencyKey: `udhar-${lineId.toHexString()}`,
        udhar: { personId: u._id, lineId },
        addedBy: realUserId(auth),
        createdAt: now,
        updatedAt: now,
      });
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;
      entryId = (await c.personalEntries.findOne({ userId, idempotencyKey: `udhar-${lineId.toHexString()}` }, { projection: { _id: 1 } }))?._id ?? entryId;
    }
  }
  const line = { _id: lineId, type: input.type, amountPaise: input.amount, date: input.date, note: input.note ?? null, walletId: input.walletId ?? null, entryId, createdAt: now };
  // settled: nothing left to ask for
  const settled = udharBalance({ lines: [...u.lines, line] }) === 0;
  await c.personalUdhar.updateOne(
    { _id: id, userId: auth.user._id, "lines._id": { $ne: lineId } },
    { $push: { lines: line }, $set: { updatedAt: now, ...(settled ? { remindOn: null } : {}) } },
  );
  return { item: udharRaw(await mine(auth, id)) };
}

export async function deleteLine(auth: AuthContext, id: ObjectId, lineId: ObjectId) {
  const c = await cols();
  const u = await mine(auth, id);
  if (!u.lines.some((l) => l._id.equals(lineId))) throw notFound("Entry");
  await c.personalUdhar.updateOne({ _id: id, userId: auth.user._id }, { $pull: { lines: { _id: lineId } }, $set: { updatedAt: new Date() } });
  // its wallet entry goes too: the money is back as it was
  await c.personalEntries.deleteMany({ userId: auth.user._id, "udhar.lineId": lineId });
  return { item: udharRaw(await mine(auth, id)) };
}
