import { ObjectId } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { badRequest, conflict, isDuplicateKeyError, notFound } from "@/lib/errors";
import { formatDateOnly, todayIn } from "@/lib/dates";
import type { AuthContext } from "@/lib/auth";
import type { PersonalLoanDoc } from "@/types/models";
import { dateOnly, money, objectId } from "@/validators/common";
import { createEntry, ensureSetup, personalDefaults } from "./personal.service";

/**
 * Loans from a bank, a finance company or a jeweller (not the Mandal's upad: that comes from the
 * Mandal itself). Kept: what was left to pay on a day, the interest, the EMI and its day. The phone
 * works out the rest — what is left now, when it ends, what an extra payment saves — taking every
 * EMI as paid on its day, as banks collect it (features/personal/offline/loans.ts). Noting an EMI
 * or an extra payment makes a spending entry. Every query is filtered by the book's id.
 */

const TZ = "Asia/Kolkata";
const MAX = 30;
const MAX_EXTRAS = 200;
const KINDS = ["home", "vehicle", "gold", "personal", "education", "business", "other"] as const;

const Base = z.object({
  name: z.string().trim().min(1, "Enter a name").max(40),
  kind: z.enum(KINDS),
  /** left to pay on `asOf`, without interest still to come */
  left: money(),
  asOf: dateOnly,
  /** % a year */
  rate: z.number().min(0).max(100),
  /** null: only the interest is paid each month, the loan itself at the end (many gold loans) */
  emi: money().nullable(),
  dueDay: z.number().int().min(1).max(31),
  categoryId: objectId,
  walletId: objectId.nullable().optional(),
});
export const LoanSchema = Base.extend({ id: objectId.optional() });
export const LoanUpdateSchema = Base.partial();
export const LoanPaySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Choose a month"),
  amount: money(),
  date: dateOnly.optional(),
  walletId: objectId.optional(),
  /** the id the phone gave the entry it already shows */
  entryId: objectId.optional(),
});
export const LoanExtraSchema = z.object({
  amount: money(),
  date: dateOnly,
  /** false: paid, but not noted in the spending */
  record: z.boolean().default(true),
  walletId: objectId.optional(),
  id: objectId.optional(),
  entryId: objectId.optional(),
});

type Terms = Pick<PersonalLoanDoc, "leftPaise" | "rate" | "emiPaise">;
/** An EMI that doesn't even cover the interest never ends the loan. */
function checkEmi(l: Terms) {
  if (l.emiPaise !== null && l.emiPaise <= Math.round((l.leftPaise * l.rate) / 1200)) throw badRequest("The EMI is less than the interest. Check the amounts");
}

async function checkRefs(userId: ObjectId, v: { categoryId?: ObjectId; walletId?: ObjectId | null }) {
  const c = await cols();
  if (v.categoryId) {
    const k = await c.personalCategories.findOne({ _id: v.categoryId, userId });
    if (!k) throw notFound("Category");
    if (k.kind !== "expense") throw badRequest("Choose a spending category");
  }
  if (v.walletId && !(await c.personalWallets.findOne({ _id: v.walletId, userId }))) throw notFound("Wallet");
}

export function loanRaw(l: PersonalLoanDoc) {
  return {
    _id: l._id.toHexString(),
    name: l.name,
    kind: l.kind,
    leftPaise: l.leftPaise,
    asOf: formatDateOnly(l.asOf),
    rate: l.rate,
    emiPaise: l.emiPaise,
    dueDay: l.dueDay,
    categoryId: l.categoryId ? l.categoryId.toHexString() : null,
    walletId: l.walletId ? l.walletId.toHexString() : null,
    paid: Object.fromEntries(Object.entries(l.paid).map(([m, p]) => [m, { entryId: p.entryId.toHexString(), amountPaise: p.amountPaise, date: formatDateOnly(p.date) }])),
    extras: l.extras.map((x) => ({ _id: x._id.toHexString(), amountPaise: x.amountPaise, date: formatDateOnly(x.date), entryId: x.entryId ? x.entryId.toHexString() : null })),
  };
}

async function mine(auth: AuthContext, id: ObjectId) {
  const l = await (await cols()).personalLoans.findOne({ _id: id, userId: auth.user._id });
  if (!l) throw notFound("Loan");
  return l;
}

export async function listLoans(auth: AuthContext) {
  const rows = await (await cols()).personalLoans.find({ userId: auth.user._id }).sort({ createdAt: 1, _id: 1 }).toArray();
  return { items: rows.map(loanRaw) };
}

export async function createLoan(auth: AuthContext, input: z.infer<typeof LoanSchema>) {
  await ensureSetup(auth);
  const c = await cols();
  const userId = auth.user._id;
  await checkRefs(userId, input);
  const now = new Date();
  const doc: PersonalLoanDoc = { _id: input.id ?? new ObjectId(), userId, name: input.name, kind: input.kind, leftPaise: input.left, asOf: input.asOf, rate: input.rate, emiPaise: input.emi, dueDay: input.dueDay, categoryId: input.categoryId, walletId: input.walletId ?? null, paid: {}, extras: [], createdAt: now, updatedAt: now };
  checkEmi(doc);
  if (input.id) {
    const again = await c.personalLoans.findOne({ _id: input.id, userId });
    if (again) return { item: loanRaw(again), duplicate: true };
  }
  if ((await c.personalLoans.countDocuments({ userId })) >= MAX) throw badRequest(`You can keep up to ${MAX} loans`);
  try {
    await c.personalLoans.insertOne(doc);
  } catch (e) {
    if (isDuplicateKeyError(e)) throw conflict("This could not be saved. Please add it again");
    throw e;
  }
  return { item: loanRaw(doc) };
}

export async function updateLoan(auth: AuthContext, id: ObjectId, input: z.infer<typeof LoanUpdateSchema>) {
  const l = await mine(auth, id);
  await checkRefs(auth.user._id, input);
  const next = {
    name: input.name ?? l.name,
    kind: input.kind ?? l.kind,
    leftPaise: input.left ?? l.leftPaise,
    asOf: input.asOf ?? l.asOf,
    rate: input.rate ?? l.rate,
    emiPaise: input.emi !== undefined ? input.emi : l.emiPaise,
    dueDay: input.dueDay ?? l.dueDay,
    categoryId: input.categoryId ?? l.categoryId,
    walletId: input.walletId !== undefined ? input.walletId : l.walletId,
  };
  checkEmi(next);
  await (await cols()).personalLoans.updateOne({ _id: id, userId: auth.user._id }, { $set: { ...next, updatedAt: new Date() } });
  return { item: loanRaw(await mine(auth, id)) };
}

/** The loan goes; what was noted as spent stays. */
export async function deleteLoan(auth: AuthContext, id: ObjectId) {
  const r = await (await cols()).personalLoans.deleteOne({ _id: id, userId: auth.user._id });
  if (!r.deletedCount) throw notFound("Loan");
  return { ok: true };
}

async function spend(auth: AuthContext, l: PersonalLoanDoc, v: { amount: number; date: Date; walletId?: ObjectId; entryId: ObjectId; note: string; key: string }) {
  const c = await cols();
  const userId = auth.user._id;
  if (!l.categoryId || !(await c.personalCategories.findOne({ _id: l.categoryId, userId }))) throw badRequest("Choose a category");
  const walletId = v.walletId ?? l.walletId ?? (await personalDefaults(userId)).walletId ?? (await c.personalWallets.findOne({ userId, isArchived: false }, { sort: { createdAt: 1, _id: 1 } }))?._id;
  if (!walletId) throw badRequest("Add a wallet first");
  return (await createEntry(auth, { type: "expense", amount: v.amount, date: v.date, walletId, categoryId: l.categoryId, toWalletId: null, note: v.note, idempotencyKey: v.key, id: v.entryId })).entry;
}

/** This month's EMI (or interest) was paid: one spending entry. */
export async function payEmi(auth: AuthContext, id: ObjectId, input: z.infer<typeof LoanPaySchema>) {
  const c = await cols();
  const userId = auth.user._id;
  const l = await mine(auth, id);
  const entryId = input.entryId ?? new ObjectId();
  const before = l.paid[input.month];
  if (before && !before.entryId.equals(entryId) && (await c.personalEntries.findOne({ _id: before.entryId, userId }, { projection: { _id: 1 } }))) throw conflict("This month is already paid");
  const date = input.date ?? todayIn(TZ);
  const entry = await spend(auth, l, { amount: input.amount, date, walletId: input.walletId, entryId, note: `${l.name} · ${input.month}`, key: `loan-${id.toHexString()}-${input.month}-${entryId.toHexString()}` });
  await c.personalLoans.updateOne({ _id: id, userId }, { $set: { [`paid.${input.month}`]: { entryId, amountPaise: input.amount, date }, updatedAt: new Date() } });
  return { entry, item: loanRaw(await mine(auth, id)) };
}

/** Something paid over and above the EMI: it comes straight off the loan. */
export async function payExtra(auth: AuthContext, id: ObjectId, input: z.infer<typeof LoanExtraSchema>) {
  const c = await cols();
  const userId = auth.user._id;
  const l = await mine(auth, id);
  const extraId = input.id ?? new ObjectId();
  if (l.extras.some((x) => x._id.equals(extraId))) return { item: loanRaw(l), duplicate: true };
  if (l.extras.length >= MAX_EXTRAS) throw badRequest(`You can note up to ${MAX_EXTRAS} extra payments`);
  if (input.date < l.asOf) throw badRequest("This is before the day the loan was noted");
  let entryId: ObjectId | null = null;
  if (input.record) {
    entryId = input.entryId ?? new ObjectId();
    await spend(auth, l, { amount: input.amount, date: input.date, walletId: input.walletId, entryId, note: l.name, key: `loanx-${extraId.toHexString()}` });
  }
  await c.personalLoans.updateOne({ _id: id, userId, "extras._id": { $ne: extraId } }, { $push: { extras: { _id: extraId, amountPaise: input.amount, date: input.date, entryId } }, $set: { updatedAt: new Date() } });
  return { item: loanRaw(await mine(auth, id)) };
}
