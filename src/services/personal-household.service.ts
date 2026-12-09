import { ObjectId } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { badRequest, conflict, isDuplicateKeyError, notFound } from "@/lib/errors";
import { formatDateOnly, parseDateOnly, todayIn } from "@/lib/dates";
import { HOUSEHOLD_KINDS, HOUSEHOLD_UNITS, monthBill } from "@/lib/household";
import type { AuthContext } from "@/lib/auth";
import type { PersonalHouseholdDoc } from "@/types/models";
import { dateOnly, money, objectId } from "@/validators/common";
import { createEntry, ensureSetup, personalDefaults } from "./personal.service";

/**
 * Household hisab: the milkman, the newspaper, the maid, water cans. Each has a usual quantity a
 * day; the person taps the days that were different (no milk, 2 litres, maid on leave), and at
 * the month's end pays the bill in one tap — it becomes one spending entry.
 * Every query is filtered by the book's id, like the rest of Personal Hisab.
 */

const TZ = "Asia/Kolkata";
const MAX_ITEMS = 30;

const qty = z.coerce
  .number()
  .min(0, "Enter 0 or more")
  .max(100, "Enter 100 or less")
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "Use at most 2 decimals");

export const HouseholdSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(40),
  kind: z.enum(HOUSEHOLD_KINDS),
  unit: z.enum(HOUSEHOLD_UNITS),
  pricing: z.enum(["unit", "month"]),
  qty,
  rate: money({ allowZero: true }),
  cutPerLeave: money({ allowZero: true }).optional(),
  offDays: z.array(z.number().int().min(0).max(6)).max(6).default([]),
  startDate: dateOnly,
  categoryId: objectId,
  walletId: objectId.optional().nullable().or(z.literal("").transform(() => null)),
  /** made offline on the phone */
  id: objectId.optional(),
});
export const HouseholdUpdateSchema = HouseholdSchema.omit({ id: true }).partial().extend({ isArchived: z.boolean().optional() });

export const DaysSchema = z.object({
  dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a day")).min(1).max(62),
  /** null = back to usual */
  qty: qty.nullable(),
});

export const PaySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Choose a month"),
  /** what was actually paid (defaults to the worked-out bill) */
  amount: money().optional(),
  date: dateOnly.optional(),
  walletId: objectId.optional(),
  /** the id the phone gave the entry it already shows */
  entryId: objectId.optional(),
});

async function checkRefs(userId: ObjectId, v: { categoryId?: ObjectId | null; walletId?: ObjectId | null }) {
  const c = await cols();
  if (v.categoryId) {
    const k = await c.personalCategories.findOne({ _id: v.categoryId, userId });
    if (!k) throw notFound("Category");
    if (k.kind !== "expense") throw badRequest("Choose a spending category");
  }
  if (v.walletId && !(await c.personalWallets.findOne({ _id: v.walletId, userId }))) throw notFound("Wallet");
}

const offDaysOf = (d: number[]) => [...new Set(d)].sort();

/** As stored, for the phone (it works out the calendar and bills itself). */
export function householdRaw(h: PersonalHouseholdDoc) {
  return {
    _id: h._id.toHexString(),
    name: h.name,
    kind: h.kind,
    unit: h.unit,
    pricing: h.pricing,
    qty: h.qty,
    ratePaise: h.ratePaise,
    cutPerLeavePaise: h.cutPerLeavePaise,
    offDays: h.offDays,
    startDate: formatDateOnly(h.startDate),
    days: h.days ?? {},
    paid: Object.fromEntries(Object.entries(h.paid ?? {}).map(([m, p]) => [m, { entryId: p.entryId.toHexString(), amountPaise: p.amountPaise, date: formatDateOnly(p.date) }])),
    categoryId: h.categoryId ? h.categoryId.toHexString() : null,
    walletId: h.walletId ? h.walletId.toHexString() : null,
    isArchived: h.isArchived,
  };
}
const calcOf = (h: PersonalHouseholdDoc) => ({ ...h, startDate: formatDateOnly(h.startDate), days: h.days ?? {} });

export async function listHousehold(auth: AuthContext) {
  const c = await cols();
  const rows = await c.personalHousehold.find({ userId: auth.user._id }).sort({ createdAt: 1, _id: 1 }).toArray();
  return { items: rows.map(householdRaw) };
}

export async function createHousehold(auth: AuthContext, input: z.infer<typeof HouseholdSchema>) {
  await ensureSetup(auth);
  const c = await cols();
  const userId = auth.user._id;
  await checkRefs(userId, input);
  if ((await c.personalHousehold.countDocuments({ userId, isArchived: false })) >= MAX_ITEMS) throw badRequest(`You can keep up to ${MAX_ITEMS}`);
  const now = new Date();
  const doc: PersonalHouseholdDoc = {
    _id: input.id ?? new ObjectId(),
    userId,
    name: input.name,
    kind: input.kind,
    unit: input.unit,
    pricing: input.pricing,
    qty: input.qty,
    ratePaise: input.rate,
    cutPerLeavePaise: input.pricing === "month" ? (input.cutPerLeave ?? 0) : 0,
    offDays: offDaysOf(input.offDays),
    startDate: input.startDate,
    days: {},
    paid: {},
    categoryId: input.categoryId,
    walletId: input.walletId ?? null,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await c.personalHousehold.insertOne(doc);
  } catch (e) {
    if (!isDuplicateKeyError(e) || !input.id) throw e;
    const again = await c.personalHousehold.findOne({ _id: input.id, userId });
    if (!again) throw conflict("This could not be saved. Please add it again");
    return { item: householdRaw(again), duplicate: true };
  }
  return { item: householdRaw(doc) };
}

async function mine(auth: AuthContext, id: ObjectId) {
  const h = await (await cols()).personalHousehold.findOne({ _id: id, userId: auth.user._id });
  if (!h) throw notFound("Household item");
  return h;
}

export async function updateHousehold(auth: AuthContext, id: ObjectId, input: z.infer<typeof HouseholdUpdateSchema>) {
  const c = await cols();
  const h = await mine(auth, id);
  await checkRefs(auth.user._id, input);
  const set: Partial<PersonalHouseholdDoc> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name;
  if (input.kind !== undefined) set.kind = input.kind;
  if (input.unit !== undefined) set.unit = input.unit;
  if (input.pricing !== undefined) set.pricing = input.pricing;
  if (input.qty !== undefined) set.qty = input.qty;
  if (input.rate !== undefined) set.ratePaise = input.rate;
  if (input.cutPerLeave !== undefined) set.cutPerLeavePaise = input.cutPerLeave;
  if ((set.pricing ?? h.pricing) === "unit") set.cutPerLeavePaise = 0;
  if (input.offDays !== undefined) set.offDays = offDaysOf(input.offDays);
  if (input.startDate !== undefined) set.startDate = input.startDate;
  if (input.categoryId !== undefined) set.categoryId = input.categoryId;
  if (input.walletId !== undefined) set.walletId = input.walletId ?? null;
  if (input.isArchived !== undefined) set.isArchived = input.isArchived;
  await c.personalHousehold.updateOne({ _id: id, userId: auth.user._id }, { $set: set });
  return { item: householdRaw((await mine(auth, id))!) };
}

export async function deleteHousehold(auth: AuthContext, id: ObjectId) {
  const r = await (await cols()).personalHousehold.deleteOne({ _id: id, userId: auth.user._id });
  if (!r.deletedCount) throw notFound("Household item");
  return { ok: true };
}

/** Mark days as different from usual (or back to usual). */
export async function setDays(auth: AuthContext, id: ObjectId, input: z.infer<typeof DaysSchema>) {
  const c = await cols();
  await mine(auth, id);
  for (const d of input.dates) parseDateOnly(d);
  const $set: Record<string, unknown> = { updatedAt: new Date() };
  const $unset: Record<string, ""> = {};
  for (const d of input.dates) {
    if (input.qty === null) $unset[`days.${d}`] = "";
    else $set[`days.${d}`] = input.qty;
  }
  await c.personalHousehold.updateOne({ _id: id, userId: auth.user._id }, Object.keys($unset).length ? { $set, $unset } : { $set });
  return { item: householdRaw(await mine(auth, id)) };
}

/** Pay a month's bill: one spending entry, and the month marked paid. Safe to send twice. */
export async function payMonth(auth: AuthContext, id: ObjectId, input: z.infer<typeof PaySchema>) {
  const c = await cols();
  const userId = auth.user._id;
  const h = await mine(auth, id);
  const before = h.paid?.[input.month];
  if (before && !before.entryId.equals(input.entryId ?? new ObjectId()) && (await c.personalEntries.findOne({ _id: before.entryId, userId }, { projection: { _id: 1 } }))) {
    throw conflict("This month is already paid");
  }
  const amount = input.amount ?? monthBill(calcOf(h), input.month).amountPaise;
  if (!amount) throw badRequest("Enter the amount paid");
  if (!h.categoryId || !(await c.personalCategories.findOne({ _id: h.categoryId, userId }))) throw badRequest("Choose a category");
  const walletId = input.walletId ?? h.walletId ?? (await personalDefaults(userId)).walletId ?? (await c.personalWallets.findOne({ userId, isArchived: false }, { sort: { createdAt: 1, _id: 1 } }))?._id;
  if (!walletId) throw badRequest("Add a wallet first");
  const entryId = input.entryId ?? new ObjectId();
  const date = input.date ?? todayIn(TZ);
  const res = await createEntry(auth, {
    type: "expense",
    amount,
    date,
    walletId,
    categoryId: h.categoryId,
    toWalletId: null,
    note: `${h.name} · ${input.month}`,
    idempotencyKey: `hh-${h._id.toHexString()}-${input.month}-${entryId.toHexString()}`,
    id: entryId,
  });
  await c.personalHousehold.updateOne({ _id: id, userId }, { $set: { [`paid.${input.month}`]: { entryId, amountPaise: amount, date }, updatedAt: new Date() } });
  return { entry: res.entry, item: householdRaw(await mine(auth, id)) };
}
