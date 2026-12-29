import { ObjectId } from "mongodb";
import { z } from "zod";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { todayIn } from "@/lib/dates";
import { memberOrder } from "./member.service";
import { firstOfMonth, lastOfMonth, month as monthString, monthOf } from "./monthly.service";

/**
 * What was due, paid and pending, month by month — as it stood at the end of each month, not as it
 * stands today. Every hapta installment and upad interest month is a charge that belongs to the
 * month it was due in; every payment says which charges it paid, and when. From those two:
 *
 *   pending before + due this month − paid for this month − old pending collected = pending at month end
 *
 * A payment made later for an old month lowers "still pending now" but not that month's end figure.
 */
export interface DueFigures {
  /** left unpaid from the months before, when this month began */
  pendingBeforePaise: number;
  /** this month's hapta (with late fees) and upad interest */
  haptaDuePaise: number;
  interestDuePaise: number;
  duePaise: number;
  /** paid towards this month's dues by the end of the month (also when paid ahead, in an earlier month) */
  paidForMonthPaise: number;
  /** of that, what had already been paid before the month began */
  paidAheadBeforePaise: number;
  /** received this month for the months before it */
  oldCollectedPaise: number;
  oldHaptaCollectedPaise: number;
  oldInterestCollectedPaise: number;
  /** received this month for months still to come */
  advancePaise: number;
  /** left unpaid when the month ended: of this month, of the months before, and together */
  pendingOfMonthPaise: number;
  pendingOldPaise: number;
  pendingAtEndPaise: number;
  /** of what was pending at month end, still unpaid today */
  pendingNowPaise: number;
}

const ZERO: DueFigures = {
  pendingBeforePaise: 0,
  haptaDuePaise: 0,
  interestDuePaise: 0,
  duePaise: 0,
  paidForMonthPaise: 0,
  paidAheadBeforePaise: 0,
  oldCollectedPaise: 0,
  oldHaptaCollectedPaise: 0,
  oldInterestCollectedPaise: 0,
  advancePaise: 0,
  pendingOfMonthPaise: 0,
  pendingOldPaise: 0,
  pendingAtEndPaise: 0,
  pendingNowPaise: 0,
};
const KEYS = Object.keys(ZERO) as (keyof DueFigures)[];
const add = (a: DueFigures, b: DueFigures) => {
  for (const k of KEYS) a[k] += b[k];
  return a;
};

export interface Charge {
  memberId: string;
  kind: "hapta" | "interest";
  /** YYYY-MM it was due in */
  month: string;
  amountPaise: number;
  paid: { month: string; amountPaise: number }[];
}

/** One charge's part in one month's figures. */
export function chargeIn(x: Charge, m: string): DueFigures {
  const f = { ...ZERO };
  const paid = (test: (month: string) => boolean) => x.paid.reduce((s, p) => s + (test(p.month) ? p.amountPaise : 0), 0);
  if (x.month > m) {
    f.advancePaise = paid((p) => p === m);
    return f;
  }
  const left = (paidPaise: number) => Math.max(0, x.amountPaise - paidPaise);
  if (x.month === m) {
    f[x.kind === "hapta" ? "haptaDuePaise" : "interestDuePaise"] = x.amountPaise;
    f.duePaise = x.amountPaise;
    f.paidForMonthPaise = paid((p) => p <= m);
    f.paidAheadBeforePaise = paid((p) => p < m);
    f.pendingOfMonthPaise = left(f.paidForMonthPaise);
  } else {
    f.pendingBeforePaise = left(paid((p) => p < m));
    f.oldCollectedPaise = paid((p) => p === m);
    f[x.kind === "hapta" ? "oldHaptaCollectedPaise" : "oldInterestCollectedPaise"] = f.oldCollectedPaise;
    f.pendingOldPaise = left(paid((p) => p <= m));
  }
  f.pendingAtEndPaise = f.pendingOfMonthPaise + f.pendingOldPaise;
  f.pendingNowPaise = left(paid(() => true));
  return f;
}

async function loadCharges(ctx: OrgContext): Promise<Charge[]> {
  const { refreshFundLoanDues } = await import("./fund-loan.service");
  await refreshFundLoanDues(ctx.org);
  const c = await cols();
  const [insts, payments, dues, upadPayments] = await Promise.all([
    c.installments.find({ organizationId: ctx.orgId }, { projection: { memberId: 1, dueDate: 1, amountPaise: 1, penaltyPaise: 1, paidPaise: 1, penaltyPaidPaise: 1, state: 1 } }).toArray(),
    c.payments.find({ organizationId: ctx.orgId, status: "verified", "allocations.0": { $exists: true } }, { projection: { date: 1, allocations: 1 } }).toArray(),
    c.fundLoanDues.find({ organizationId: ctx.orgId }, { projection: { memberId: 1, period: 1, interestPaise: 1, paidPaise: 1 } }).toArray(),
    c.fundLoanPayments.find({ organizationId: ctx.orgId, status: "valid", "allocations.0": { $exists: true } }, { projection: { date: 1, allocations: 1 } }).toArray(),
  ]);
  const paid = new Map<string, Charge["paid"]>();
  const put = (id: ObjectId, date: Date, amountPaise: number) => {
    const k = id.toHexString();
    const l = paid.get(k);
    if (l) l.push({ month: monthOf(date), amountPaise });
    else paid.set(k, [{ month: monthOf(date), amountPaise }]);
  };
  for (const p of payments) for (const a of p.allocations) put(a.installmentId, p.date, a.amountPaise + a.penaltyPaise);
  for (const p of upadPayments) for (const a of p.allocations) put(a.dueId, p.date, a.amountPaise);

  const charge = (id: ObjectId, memberId: ObjectId, kind: Charge["kind"], month: string, amountPaise: number, paidPaise: number): Charge => {
    const list = paid.get(id.toHexString()) ?? [];
    // counted as paid with no payment behind it (brought in from an old hisab): taken as paid in its own month
    const unknown = paidPaise - list.reduce((s, p) => s + p.amountPaise, 0);
    return { memberId: memberId.toHexString(), kind, month, amountPaise, paid: unknown > 0 ? [...list, { month, amountPaise: unknown }] : list };
  };
  return [
    // a waived or cancelled installment asks for nothing more than was paid on it
    ...insts.map((i) => {
      const got = i.paidPaise + i.penaltyPaidPaise;
      return charge(i._id, i.memberId, "hapta", monthOf(i.dueDate), i.state === "active" ? i.amountPaise + i.penaltyPaise : got, got);
    }),
    ...dues.map((d) => charge(d._id, d.memberId, "interest", d.period, d.interestPaise, d.paidPaise)),
  ].filter((x) => x.amountPaise > 0 || x.paid.length > 0);
}

async function membersOf(ctx: OrgContext, ids: string[]) {
  const c = await cols();
  const list = await c.members.find({ organizationId: ctx.orgId, _id: { $in: ids.map((x) => new ObjectId(x)) } }, { projection: { name: 1, membershipNumber: 1, position: 1 } }).toArray();
  return list.sort(memberOrder);
}

/** Each member's dues for one month, and the Mandal's total. */
export async function monthDues(ctx: OrgContext, m: string) {
  const by = new Map<string, DueFigures>();
  for (const x of await loadCharges(ctx)) add(by.get(x.memberId) ?? by.set(x.memberId, { ...ZERO }).get(x.memberId)!, chargeIn(x, m));
  const some = [...by].filter(([, f]) => KEYS.some((k) => f[k] !== 0));
  const figures = new Map(some);
  const rows = (await membersOf(ctx, some.map(([id]) => id))).map((mem) => ({ memberId: mem._id, name: mem.name, membershipNumber: mem.membershipNumber, ...figures.get(mem._id.toHexString())! }));
  return { rows, totals: rows.reduce((t, r) => add(t, r), { ...ZERO }) };
}

export const MonthHistoryQuery = z.object({ month: monthString.optional(), months: z.coerce.number().int().min(1).max(36).default(6) });

const shift = (m: string, n: number) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7);
};

/**
 * The months up to `month`, newest first: due, paid and pending in each — and for every member,
 * how much of each month's dues is paid and still pending today. Starts at the first month with dues.
 */
export async function monthHistory(ctx: OrgContext, q: z.infer<typeof MonthHistoryQuery>) {
  const last = q.month ?? monthOf(todayIn(ctx.org.settings.timezone));
  const charges = await loadCharges(ctx);
  const first = charges.reduce((a, x) => (x.month < a ? x.month : a), last);
  const months: string[] = [];
  for (let m = last; months.length < q.months && m >= first; m = shift(m, -1)) months.push(m);

  const by = new Map<string, Map<string, { duePaise: number; paidPaise: number }>>();
  for (const x of charges) {
    if (!months.includes(x.month)) continue;
    const mem = by.get(x.memberId) ?? by.set(x.memberId, new Map()).get(x.memberId)!;
    const cell = mem.get(x.month) ?? mem.set(x.month, { duePaise: 0, paidPaise: 0 }).get(x.month)!;
    cell.duePaise += x.amountPaise;
    cell.paidPaise += Math.min(x.amountPaise, x.paid.reduce((s, p) => s + p.amountPaise, 0));
  }
  const members = (await membersOf(ctx, [...by.keys()])).map((mem) => {
    const cells = months.map((month) => {
      const cell = by.get(mem._id.toHexString())!.get(month) ?? { duePaise: 0, paidPaise: 0 };
      return { month, ...cell, pendingPaise: cell.duePaise - cell.paidPaise };
    });
    const sum = (k: "duePaise" | "paidPaise" | "pendingPaise") => cells.reduce((s, x) => s + x[k], 0);
    return { memberId: mem._id, name: mem.name, membershipNumber: mem.membershipNumber, months: cells, duePaise: sum("duePaise"), paidPaise: sum("paidPaise"), pendingPaise: sum("pendingPaise") };
  });
  return {
    from: firstOfMonth(months[months.length - 1]),
    to: lastOfMonth(last),
    months: months.map((month) => ({ month, ...charges.reduce((t, x) => add(t, chargeIn(x, month)), { ...ZERO }) })),
    members,
    /** there are older months than the ones given */
    hasOlder: months[months.length - 1] > first,
  };
}
