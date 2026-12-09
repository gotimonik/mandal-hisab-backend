import { ObjectId } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { badRequest, conflict, isDuplicateKeyError, notFound } from "@/lib/errors";
import { formatDateOnly } from "@/lib/dates";
import type { AuthContext } from "@/lib/auth";
import type { PersonalOccasionDoc } from "@/types/models";
import { dateOnly, money, objectId } from "@/validators/common";
import { ensureSetup } from "./personal.service";

/**
 * Occasion budgets: Diwali, Navratri, a wedding, a trip. A budget for the days it runs, the
 * spending in those days (all of it, or a few categories), and how that compares with last time.
 * The phone adds the spending up from the entries itself, so only the plan is stored.
 */

const MAX = 50;
const KINDS = ["diwali", "navratri", "uttarayan", "wedding", "trip", "school", "other"] as const;

const Base = z.object({
  name: z.string().trim().min(1, "Enter a name").max(40),
  kind: z.enum(KINDS),
  from: dateOnly,
  to: dateOnly,
  budget: money(),
  categoryIds: z.array(objectId).max(30).default([]),
  compareFrom: dateOnly.nullable().optional(),
  compareTo: dateOnly.nullable().optional(),
});
export const OccasionSchema = Base.extend({ id: objectId.optional() });
export const OccasionUpdateSchema = Base.partial();

const days = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / 86_400_000);

function checkDates(from: Date, to: Date, cf: Date | null, ct: Date | null) {
  if (to < from) throw badRequest("The last day is before the first");
  if (days(from, to) > 92) throw badRequest("An occasion can be up to 3 months long");
  if (!!cf !== !!ct) throw badRequest("Choose both days to compare with");
  if (cf && ct && (ct < cf || days(cf, ct) > 92)) throw badRequest("Check the days to compare with");
}

async function checkCategories(userId: ObjectId, ids: ObjectId[]) {
  if (!ids.length) return;
  const n = await (await cols()).personalCategories.countDocuments({ userId, kind: "expense", _id: { $in: ids } });
  if (n !== new Set(ids.map(String)).size) throw badRequest("Choose spending categories");
}

export function occasionRaw(o: PersonalOccasionDoc) {
  return {
    _id: o._id.toHexString(),
    name: o.name,
    kind: o.kind,
    from: formatDateOnly(o.from),
    to: formatDateOnly(o.to),
    budgetPaise: o.budgetPaise,
    categoryIds: o.categoryIds.map((x) => x.toHexString()),
    compareFrom: o.compareFrom ? formatDateOnly(o.compareFrom) : null,
    compareTo: o.compareTo ? formatDateOnly(o.compareTo) : null,
  };
}

async function mine(auth: AuthContext, id: ObjectId) {
  const o = await (await cols()).personalOccasions.findOne({ _id: id, userId: auth.user._id });
  if (!o) throw notFound("Occasion");
  return o;
}

export async function listOccasions(auth: AuthContext) {
  const rows = await (await cols()).personalOccasions.find({ userId: auth.user._id }).sort({ from: -1, _id: 1 }).toArray();
  return { items: rows.map(occasionRaw) };
}

export async function createOccasion(auth: AuthContext, input: z.infer<typeof OccasionSchema>) {
  await ensureSetup(auth);
  const c = await cols();
  const userId = auth.user._id;
  checkDates(input.from, input.to, input.compareFrom ?? null, input.compareTo ?? null);
  await checkCategories(userId, input.categoryIds);
  if ((await c.personalOccasions.countDocuments({ userId })) >= MAX) throw badRequest(`You can keep up to ${MAX} occasions`);
  const now = new Date();
  const doc: PersonalOccasionDoc = { _id: input.id ?? new ObjectId(), userId, name: input.name, kind: input.kind, from: input.from, to: input.to, budgetPaise: input.budget, categoryIds: input.categoryIds, compareFrom: input.compareFrom ?? null, compareTo: input.compareTo ?? null, createdAt: now, updatedAt: now };
  try {
    await c.personalOccasions.insertOne(doc);
  } catch (e) {
    if (!isDuplicateKeyError(e) || !input.id) throw e;
    const again = await c.personalOccasions.findOne({ _id: input.id, userId });
    if (!again) throw conflict("This could not be saved. Please add it again");
    return { item: occasionRaw(again), duplicate: true };
  }
  return { item: occasionRaw(doc) };
}

export async function updateOccasion(auth: AuthContext, id: ObjectId, input: z.infer<typeof OccasionUpdateSchema>) {
  const o = await mine(auth, id);
  const next = {
    name: input.name ?? o.name,
    kind: input.kind ?? o.kind,
    from: input.from ?? o.from,
    to: input.to ?? o.to,
    budgetPaise: input.budget ?? o.budgetPaise,
    categoryIds: input.categoryIds ?? o.categoryIds,
    compareFrom: input.compareFrom !== undefined ? input.compareFrom : o.compareFrom,
    compareTo: input.compareTo !== undefined ? input.compareTo : o.compareTo,
  };
  checkDates(next.from, next.to, next.compareFrom, next.compareTo);
  if (input.categoryIds) await checkCategories(auth.user._id, input.categoryIds);
  await (await cols()).personalOccasions.updateOne({ _id: id, userId: auth.user._id }, { $set: { ...next, updatedAt: new Date() } });
  return { item: occasionRaw(await mine(auth, id)) };
}

export async function deleteOccasion(auth: AuthContext, id: ObjectId) {
  const r = await (await cols()).personalOccasions.deleteOne({ _id: id, userId: auth.user._id });
  if (!r.deletedCount) throw notFound("Occasion");
  return { ok: true };
}
