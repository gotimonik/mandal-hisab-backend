import { ObjectId } from "mongodb";
import { z } from "zod";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { badRequest } from "@/lib/errors";
import { todayIn } from "@/lib/dates";
import { refreshFundLoanDues } from "./fund-loan.service";
import { rateInterest } from "./member-interest.service";
import { firstOfMonth, lastOfMonth, month, monthOf } from "./monthly.service";
import { installmentStatus } from "./upad-installments";
import { daysInterestFor, isByDays, lastDuePeriod, mandalCalendar } from "./upad-cycle";

/**
 * The collection sheet: for an upcoming month (default next month), what each active member
 * will have to pay — that month's hapta, that month's upad interest and upad installment, and
 * whatever is still unpaid from before — so the admin knows how much to collect and can share it
 * in the members' group as a photo or PDF.
 *
 * It is a forecast, worked out as if nothing more is paid before that month:
 *  - hapta: the month's hapta entries (already made ahead), less anything paid ahead; earlier
 *    months still unpaid are "earlier dues" (late fees already charged included, future ones not);
 *  - upad interest: interest already due and unpaid is "earlier dues"; each month still to come
 *    is worked out the usual way (monthly rate × what is owed at the end of the month before),
 *    taking what is owed today — less, for upads in fixed installments, the installments that
 *    fall due before that month (they are expected to be paid on time). A member's upad advance
 *    pays the coming interest first. Repaying upad early makes the real interest lower;
 *  - upad installments (Mandals with fixed installments): the month's installment, and missed
 *    ones as earlier dues.
 * Upads given or members added after today aren't in it.
 */

export const CollectionSheetQuery = z.object({
  /** YYYY-MM, or "current" for this month in the Mandal's own time zone */
  month: z.union([month, z.literal("current")]).optional(),
  /** just this member (the WhatsApp reminder on a member's page) */
  memberId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
});

const nextMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7);
};
const prevMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
};
/** months from `from` to `to`, both included */
const monthsBetween = (from: string, to: string) => {
  const out: string[] = [];
  for (let m = from; m <= to; m = nextMonth(m)) out.push(m);
  return out;
};

const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);
const byMonth = (m: Map<string, number>) =>
  [...m.entries()]
    .filter(([, paise]) => paise > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, paise]) => ({ month, paise }));

/** how far ahead the sheet can be drawn (hapta entries are made this far ahead) */
const MAX_AHEAD = 12;

export async function collectionSheet(ctx: OrgContext, q: z.infer<typeof CollectionSheetQuery>) {
  const today = todayIn(ctx.org.settings.timezone);
  const current = monthOf(today);
  const target = q.month === "current" ? current : (q.month ?? nextMonth(current));
  let latest = current;
  for (let k = 0; k < MAX_AHEAD; k++) latest = nextMonth(latest);
  if (target < current) throw badRequest("Pick this month or a month still to come");
  if (target > latest) throw badRequest(`Pick a month up to ${MAX_AHEAD} months ahead`);
  const from = firstOfMonth(target);
  const to = lastOfMonth(target);

  await refreshFundLoanDues(ctx.org);
  const c = await cols();
  const [members, insts, loans, dues] = await Promise.all([
    c.members
      .find({ organizationId: ctx.orgId, status: "active", ...(q.memberId ? { _id: new ObjectId(q.memberId) } : {}) }, { projection: { name: 1, membershipNumber: 1, phone: 1, haptaShares: 1, upadAdvancePaise: 1, position: 1 } })
      .sort({ position: 1, name: 1, _id: 1 })
      .toArray(),
    c.installments
      .find(
        { organizationId: ctx.orgId, state: "active", dueDate: { $lte: to }, $expr: { $lt: [{ $add: ["$paidPaise", "$penaltyPaidPaise"] }, { $add: ["$amountPaise", "$penaltyPaise"] }] } },
        { projection: { memberId: 1, dueDate: 1, amountPaise: 1, penaltyPaise: 1, paidPaise: 1, penaltyPaidPaise: 1 } },
      )
      .toArray(),
    c.fundLoans.find({ organizationId: ctx.orgId, status: "active" }).toArray(),
    c.fundLoanDues
      .find({ organizationId: ctx.orgId, $expr: { $lt: ["$paidPaise", "$interestPaise"] } }, { projection: { memberId: 1, loanId: 1, period: 1, interestPaise: 1, paidPaise: 1 } })
      .toArray(),
  ]);
  // by-days upads: their repayments, for the part cycles (upad-cycle.ts)
  const byDaysIds = loans.filter((l) => isByDays(l)).map((l) => l._id);
  const calendar = byDaysIds.length ? await mandalCalendar(ctx.org) : null;
  const repayments = byDaysIds.length
    ? await c.fundLoanPayments.find({ organizationId: ctx.orgId, loanId: { $in: byDaysIds }, status: "valid", principalPaise: { $gt: 0 } }, { projection: { loanId: 1, date: 1, principalPaise: 1 } }).toArray()
    : [];

  type Acc = {
    hapta: number;
    haptaEarlier: number;
    interest: number;
    interestEarlier: number;
    /** interest already due (not worked out for days still to come): only this can be rounded off */
    interestDue: number;
    installment: number;
    installmentEarlier: number;
    projectedInterest: Map<string, number>;
    /** earlier months still unpaid, month by month (for the WhatsApp reminder) */
    haptaMonths: Map<string, number>;
    interestMonths: Map<string, number>;
  };
  const acc = new Map<string, Acc>();
  const get = (id: string) => {
    let a = acc.get(id);
    if (!a) acc.set(id, (a = { hapta: 0, haptaEarlier: 0, interest: 0, interestEarlier: 0, interestDue: 0, installment: 0, installmentEarlier: 0, projectedInterest: new Map(), haptaMonths: new Map(), interestMonths: new Map() }));
    return a;
  };

  // hapta: the month's entries, and earlier months still unpaid
  for (const i of insts) {
    const owed = i.amountPaise + i.penaltyPaise - i.paidPaise - i.penaltyPaidPaise;
    if (owed <= 0) continue;
    const a = get(i.memberId.toHexString());
    if (i.dueDate >= from) a.hapta += owed;
    else {
      a.haptaEarlier += owed;
      add(a.haptaMonths, monthOf(i.dueDate), owed);
    }
  }

  // upad interest already due and unpaid (months up to this one)
  for (const d of dues) {
    const owed = d.interestPaise - d.paidPaise;
    if (owed <= 0) continue;
    const a = get(d.memberId.toHexString());
    a.interestDue += owed;
    if (d.period === target) a.interest += owed;
    else {
      a.interestEarlier += owed;
      add(a.interestMonths, d.period, owed);
    }
  }

  // upad interest for the months still to come, and installments
  const dueDay = ctx.org.settings.fundLoans?.dueDay ?? 10;
  for (const loan of loans) {
    const a = get(loan.memberId.toHexString());
    const st = loan.installmentPlan ? installmentStatus(loan, { month: target, today, dueDay }) : null;
    if (st) {
      a.installment += st.thisMonthPaise;
      a.installmentEarlier += st.overduePaise;
    }
    // dues exist up to this month (by days: up to the last cycle that has ended, see refreshDuesFor)
    const byDays = isByDays(loan) ? calendar : null;
    const repaid = byDays ? repayments.filter((r) => r.loanId.equals(loan._id)) : [];
    const lastDue = byDays ? lastDuePeriod(loan, byDays, today, repaid) : current;
    const running = byDays ? byDays.periodOf(today) : null;
    const start = [nextMonth(lastDue), loan.firstInterestMonth].sort().at(-1)!;
    for (const p of start <= target ? monthsBetween(start, target) : []) {
      // owed at the end of the month before: today's balance less the installments due before then
      const before = prevMonth(p);
      const planned = st ? st.rows.filter((r) => r.period <= before).reduce((s, r) => s + r.amountPaise - r.paidPaise, 0) : 0;
      // by days, the cycle running today: its days so far as they stand (a part cycle if given in it)
      const interest =
        byDays && running !== null && p <= running ? daysInterestFor(loan, byDays, p, repaid).interestPaise : rateInterest(Math.max(0, loan.outstandingPaise - planned), loan.monthlyRate);
      if (interest > 0) a.projectedInterest.set(p, (a.projectedInterest.get(p) ?? 0) + interest);
    }
  }

  const rows = members.map((m) => {
    const a = get(m._id.toHexString());
    // the member's upad advance pays the interest still to come, earliest month first
    let advance = m.upadAdvancePaise ?? 0;
    let advanceUsed = 0;
    for (const p of [...a.projectedInterest.keys()].sort()) {
      const amt = a.projectedInterest.get(p)!;
      const use = Math.min(advance, amt);
      advance -= use;
      advanceUsed += use;
      if (p === target) a.interest += amt - use;
      else {
        a.interestEarlier += amt - use;
        if (amt - use > 0) add(a.interestMonths, p, amt - use);
      }
    }
    const earlierPaise = a.haptaEarlier + a.interestEarlier + a.installmentEarlier;
    return {
      memberId: m._id,
      membershipNumber: m.membershipNumber,
      name: m.name,
      phone: m.phone ?? null,
      shares: m.haptaShares ?? 1,
      haptaPaise: a.hapta,
      interestPaise: a.interest,
      installmentPaise: a.installment,
      haptaEarlierPaise: a.haptaEarlier,
      interestEarlierPaise: a.interestEarlier,
      interestDuePaise: a.interestDue,
      installmentEarlierPaise: a.installmentEarlier,
      earlierPaise,
      /** the earlier months behind haptaEarlierPaise / interestEarlierPaise, oldest first */
      haptaMonths: byMonth(a.haptaMonths),
      interestMonths: byMonth(a.interestMonths),
      advanceUsedPaise: advanceUsed,
      totalPaise: a.hapta + a.interest + a.installment + earlierPaise,
    };
  });

  const keys = ["haptaPaise", "interestPaise", "installmentPaise", "haptaEarlierPaise", "interestEarlierPaise", "installmentEarlierPaise", "earlierPaise", "advanceUsedPaise", "totalPaise", "shares"] as const;
  const totals = Object.fromEntries(keys.map((k) => [k, rows.reduce((s, r) => s + r[k], 0)])) as Record<(typeof keys)[number], number>;

  return {
    mandal: ctx.org.name,
    asOf: today,
    month: target,
    currentMonth: current,
    /** the months the sheet can be drawn for (this month up to MAX_AHEAD ahead) */
    months: monthsBetween(current, latest),
    haptaDueDay: ctx.org.settings.monthlyHapta?.dueDay ?? null,
    upadDueDay: dueDay,
    /** any upad in fixed installments (otherwise the installment column is left out) */
    hasInstallments: loans.some((l) => !!l.installmentPlan),
    members: rows.length,
    toCollectCount: rows.filter((r) => r.totalPaise > 0).length,
    rows,
    totals,
  };
}

/**
 * Collection day: what has come in today (by the receipts dated today), in total and by cash /
 * UPI, and the latest receipts — the summary at the end of the meeting.
 */
export async function collectDay(ctx: OrgContext) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const receipts = await c.receipts
    .find({ organizationId: ctx.orgId, date: today, status: { $ne: "cancelled" }, sourceType: { $ne: "withdrawal" } }, { projection: { receiptNumber: 1, payerName: 1, memberId: 1, amountPaise: 1, method: 1, issuedAt: 1 } })
    .sort({ issuedAt: -1 })
    .toArray();
  const byMethod = new Map<string, number>();
  for (const r of receipts) byMethod.set(r.method, (byMethod.get(r.method) ?? 0) + r.amountPaise);
  return {
    date: today,
    totalPaise: receipts.reduce((s, r) => s + r.amountPaise, 0),
    count: receipts.length,
    members: new Set(receipts.map((r) => r.memberId?.toHexString()).filter(Boolean)).size,
    byMethod: [...byMethod.entries()].map(([method, amountPaise]) => ({ method, amountPaise })),
    receipts: receipts.slice(0, 50).map((r) => ({ _id: r._id, receiptNumber: r.receiptNumber, payerName: r.payerName, memberId: r.memberId ?? null, amountPaise: r.amountPaise, method: r.method })),
  };
}
