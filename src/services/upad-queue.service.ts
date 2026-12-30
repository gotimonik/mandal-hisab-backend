import { ObjectId } from "mongodb";
import { z } from "zod";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { audit } from "@/lib/audit";
import { formatMoney } from "@/lib/currency";
import { clampedDate, todayIn, utcAddMonths } from "@/lib/dates";
import { badRequest, conflict, notFound } from "@/lib/errors";
import type { OrganizationDoc, UpadRequestDoc } from "@/types/models";
import { reason } from "@/validators/common";
import { availableCashPaise } from "./account.service";
import { refreshFundLoanDues } from "./fund-loan.service";
import { rateInterest } from "./member-interest.service";
import { copy } from "./notification-copy";
import { notifyMember } from "./notification.service";

/**
 * The upad queue. Whoever asked first is first. An admin can put someone earlier (or give upad out
 * of turn) but has to say why: the reason is on the Changes page for the whole Mandal, and the
 * members who were passed are told.
 *
 * When there will be enough money is worked out from what is already known: the cash now, the
 * hapta still to come, the interest and installments on the upad already out. It is a guide ("if
 * everyone pays on time"), never a promise: savings paid out, expenses and upad returned early
 * aren't known ahead.
 */

type Org = Pick<OrganizationDoc, "_id" | "settings">;
/** how far ahead the money is worked out */
const AHEAD_MONTHS = 12;

const at = (r: UpadRequestDoc) => (r.queueAt ?? r.createdAt).getTime();
const inOrder = (a: UpadRequestDoc, b: UpadRequestDoc) => at(a) - at(b) || a.createdAt.getTime() - b.createdAt.getTime() || (a._id.toHexString() < b._id.toHexString() ? -1 : 1);

export async function pendingInOrder(orgId: ObjectId) {
  const c = await cols();
  return (await c.upadRequests.find({ organizationId: orgId, status: "pending" }).toArray()).sort(inOrder);
}

/** The day of the month money comes in, on or after a day. */
function nextDueDay(from: Date, day: number) {
  const d = clampedDate(from.getUTCFullYear(), from.getUTCMonth(), day);
  return d >= from ? d : clampedDate(from.getUTCFullYear(), from.getUTCMonth() + 1, day);
}

export interface Coming {
  date: Date;
  /** everything expected from now up to this day */
  totalPaise: number;
}

/** Cash now, and what is expected over the next months (running total, by day). */
export async function moneyAhead(org: Org): Promise<{ cashPaise: number; coming: Coming[] }> {
  await refreshFundLoanDues(org);
  const c = await cols();
  const today = todayIn(org.settings.timezone);
  const until = utcAddMonths(today, AHEAD_MONTHS);
  const [cashPaise, insts, loans, dues] = await Promise.all([
    availableCashPaise(org._id),
    c.installments.find({ organizationId: org._id, state: "active", dueDate: { $lte: until } }, { projection: { dueDate: 1, amountPaise: 1, penaltyPaise: 1, paidPaise: 1, penaltyPaidPaise: 1 } }).toArray(),
    c.fundLoans.find({ organizationId: org._id, status: "active" }, { projection: { outstandingPaise: 1, monthlyRate: 1, installmentPlan: 1 } }).toArray(),
    c.fundLoanDues.find({ organizationId: org._id, $expr: { $lt: ["$paidPaise", "$interestPaise"] } }, { projection: { interestPaise: 1, paidPaise: 1 } }).toArray(),
  ]);
  const by = new Map<number, number>();
  const put = (d: Date, paise: number) => paise > 0 && by.set(d.getTime(), (by.get(d.getTime()) ?? 0) + paise);

  // hapta: on its own due date; what is already late, on the next one
  const late = nextDueDay(today, org.settings.monthlyHapta?.dueDay ?? org.settings.fundLoans.dueDay);
  for (const i of insts) put(i.dueDate < today ? late : i.dueDate, i.amountPaise + i.penaltyPaise - i.paidPaise - i.penaltyPaidPaise);

  // upad already out: interest every month, and the installments where there is a plan
  const thisMonth = today.toISOString().slice(0, 7);
  const upadDay = nextDueDay(today, org.settings.fundLoans.dueDay);
  put(upadDay, dues.reduce((s, d) => s + d.interestPaise - d.paidPaise, 0));
  for (const l of loans) {
    let left = l.outstandingPaise;
    for (let k = 0; k < AHEAD_MONTHS && left > 0; k++) {
      const d = clampedDate(upadDay.getUTCFullYear(), upadDay.getUTCMonth() + k, org.settings.fundLoans.dueDay);
      // this month's interest is among the dues above already
      if (d.toISOString().slice(0, 7) > thisMonth) put(d, rateInterest(left, l.monthlyRate));
      const plan = l.installmentPlan;
      if (plan && d.toISOString().slice(0, 7) >= plan.firstMonth) {
        const part = Math.min(left, plan.amountPaise);
        put(d, part);
        left -= part;
      }
    }
  }
  let total = 0;
  return { cashPaise, coming: [...by].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ date: new Date(t), totalPaise: (total += v) })) };
}

/** When this much can be given: now, on a day, or not within the months worked out (null). */
export function readyFor(paise: number, m: { cashPaise: number; coming: Coming[] }): { now: boolean; on: Date | null } {
  if (m.cashPaise >= paise) return { now: true, on: null };
  return { now: false, on: m.coming.find((x) => m.cashPaise + x.totalPaise >= paise)?.date ?? null };
}

export interface Place {
  place: number;
  of: number;
  /** asked for by those before them */
  aheadPaise: number;
  readyNow: boolean;
  readyOn: Date | null;
}

/** Every waiting request with its place and when its turn can come (those before it are given first). */
export async function upadQueue(org: Org) {
  const [list, money] = await Promise.all([pendingInOrder(org._id), moneyAhead(org)]);
  let ahead = 0;
  const places = new Map<string, Place>();
  list.forEach((r, i) => {
    const ready = readyFor(ahead + r.amountPaise, money);
    places.set(r._id.toHexString(), { place: i + 1, of: list.length, aheadPaise: ahead, readyNow: ready.now, readyOn: ready.on });
    ahead += r.amountPaise;
  });
  return { list, places, money, askedPaise: ahead };
}

/** The most that can be asked for: what the Mandal can have in hand within the months worked out. */
export async function assertCanAsk(org: Org, paise: number) {
  const m = await moneyAhead(org);
  const most = m.cashPaise + (m.coming.at(-1)?.totalPaise ?? 0);
  if (paise > most) throw badRequest(most > 0 ? `That's more than the Mandal can have in the next ${AHEAD_MONTHS} months (${formatMoney(most, org.settings.currency)})` : "The Mandal has no money for upad yet");
  return m.cashPaise;
}

/** Someone went ahead of these members: noted on their requests, and told to them. */
export async function notePassed(ctx: OrgContext, passed: UpadRequestDoc[], why: string, key: string) {
  if (!passed.length) return;
  const c = await cols();
  await c.upadRequests.updateMany({ _id: { $in: passed.map((r) => r._id) } }, { $push: { passedBy: { at: new Date(), reason: why, byName: ctx.user.name } } });
  for (const r of passed)
    await notifyMember(ctx.orgId, r.memberId, { actorId: ctx.user._id, type: "upadRequest.passed", copy: copy("upadRequest.passed", { reason: why }, ctx.org.settings.currency), link: `/org/${ctx.orgId}/my/upad`, dedupeKey: `upadreq-passed:${r._id}:${key}` });
}

export const MoveUpadSchema = z.object({ place: z.number().int().min(1), reason });

/** Put a request earlier in the queue, with the reason everyone can read. */
export async function moveUpadRequest(ctx: OrgContext, id: ObjectId, input: z.infer<typeof MoveUpadSchema>) {
  const c = await cols();
  const list = await pendingInOrder(ctx.orgId);
  const from = list.findIndex((r) => r._id.equals(id));
  if (from < 0) {
    const r = await c.upadRequests.findOne({ _id: id, organizationId: ctx.orgId }, { projection: { status: 1 } });
    throw r ? conflict(`This request is already ${r.status}`) : notFound("Request");
  }
  const to = input.place - 1;
  if (to >= from) throw badRequest("Pick an earlier place in the queue");
  const moved = list[from];
  const passed = list.slice(to, from);
  const order = [...list.slice(0, to), moved, ...passed, ...list.slice(from + 1)];
  // the same times, dealt out again in the new order (each at least a moment after the one before): someone asking later still comes last
  const times = list.map(at);
  for (let i = times.length - 2; i >= 0; i--) times[i] = Math.min(times[i], times[i + 1] - 1);
  const now = new Date();
  await c.upadRequests.bulkWrite(
    order.map((r, i) => ({
      updateOne: {
        filter: { _id: r._id, status: "pending" as const },
        update: { $set: { queueAt: new Date(times[i]), updatedAt: now, ...(r === moved ? { moved: { from: from + 1, to: input.place, reason: input.reason, byName: ctx.user.name, at: now } } : {}) } },
      },
    })),
  );
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "upadRequest.move", entityType: "upadRequest", entityId: id, before: { place: from + 1 }, after: { place: input.place, memberId: moved.memberId }, reason: input.reason });
  await notePassed(ctx, passed, input.reason, now.getTime().toString(36));
  return { ok: true, place: input.place };
}
