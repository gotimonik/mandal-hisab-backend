import { ObjectId } from "mongodb";
import { z } from "zod";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { notFound } from "@/lib/errors";
import { financialYear, todayIn, utcAddMonths } from "@/lib/dates";

/**
 * A member's yearly statement for one financial year (the Mandal's FY start month): savings at
 * the start and end and what changed them, hapta due and paid, upad taken / returned and the
 * interest paid on it, month by month — for the member's own records, shared as a PDF.
 */

export const YearQuery = z.object({ fy: z.coerce.number().int().min(2000).max(2100).optional() });

const monthKey = (d: Date) => d.toISOString().slice(0, 7);

export async function yearStatement(ctx: OrgContext, memberId: ObjectId, fyStart?: number) {
  const c = await cols();
  const member = await c.members.findOne({ _id: memberId, organizationId: ctx.orgId }, { projection: { name: 1, membershipNumber: 1, joiningDate: 1, haptaShares: 1, status: 1 } });
  if (!member) throw notFound("Member");
  const startMonth = ctx.org.settings.financialYearStartMonth ?? 4;
  const today = todayIn(ctx.org.settings.timezone);
  const current = financialYear(today, startMonth);
  const first = financialYear(member.joiningDate > today ? today : member.joiningDate, startMonth);
  const fy = fyStart ? financialYear(new Date(Date.UTC(fyStart, startMonth - 1, 1)), startMonth) : current;
  const { start: from, end: to } = fy;
  const until = to < today ? to : today;

  const [ledger, insts, loans, loanPays] = await Promise.all([
    c.memberLedger.find({ organizationId: ctx.orgId, memberId, date: { $lte: to } }, { projection: { date: 1, kind: 1, creditPaise: 1, debitPaise: 1 } }).toArray(),
    c.installments.find({ organizationId: ctx.orgId, memberId, state: { $in: ["active", "waived"] }, dueDate: { $gte: from, $lte: until } }, { projection: { dueDate: 1, amountPaise: 1, penaltyPaise: 1, paidPaise: 1, penaltyPaidPaise: 1, state: 1 } }).toArray(),
    c.fundLoans.find({ organizationId: ctx.orgId, memberId, status: { $ne: "cancelled" }, date: { $lte: to } }, { projection: { number: 1, date: 1, principalPaise: 1, monthlyRate: 1, status: 1 } }).toArray(),
    c.fundLoanPayments.find({ organizationId: ctx.orgId, memberId, status: "valid", date: { $lte: to } }, { projection: { loanId: 1, date: 1, interestPaise: 1, principalPaise: 1 } }).toArray(),
  ]);

  const net = (e: { creditPaise: number; debitPaise: number }) => e.creditPaise - e.debitPaise;
  const before = ledger.filter((e) => e.date < from);
  const inYear = ledger.filter((e) => e.date >= from);
  const byKind = (k: string) => inYear.filter((e) => e.kind === k).reduce((s, e) => s + net(e), 0);
  const openingPaise = before.reduce((s, e) => s + net(e), 0);
  const closingPaise = openingPaise + inYear.reduce((s, e) => s + net(e), 0);

  const pays = loanPays.filter((p) => p.date >= from);
  const upads = loans.map((l) => {
    const mine = loanPays.filter((p) => p.loanId.equals(l._id));
    const returnedBefore = mine.filter((p) => p.date < from).reduce((s, p) => s + p.principalPaise, 0);
    const returnedIn = mine.filter((p) => p.date >= from).reduce((s, p) => s + p.principalPaise, 0);
    return {
      number: l.number,
      date: l.date,
      monthlyRate: l.monthlyRate,
      principalPaise: l.principalPaise,
      takenThisYear: l.date >= from,
      owedAtStartPaise: l.date < from ? l.principalPaise - returnedBefore : 0,
      returnedPaise: returnedIn,
      interestPaidPaise: mine.filter((p) => p.date >= from).reduce((s, p) => s + p.interestPaise, 0),
      owedAtEndPaise: l.principalPaise - returnedBefore - returnedIn,
    };
  });

  // month by month: hapta paid into savings, interest credited to savings, upad interest paid
  const months: { month: string; haptaPaise: number; interestPaise: number; upadInterestPaidPaise: number; withdrawnPaise: number }[] = [];
  for (let m = from; m <= to; m = utcAddMonths(m, 1)) {
    const k = monthKey(m);
    const ofMonth = inYear.filter((e) => monthKey(e.date) === k);
    months.push({
      month: k,
      haptaPaise: ofMonth.filter((e) => e.kind === "hapta").reduce((s, e) => s + net(e), 0),
      interestPaise: ofMonth.filter((e) => e.kind === "interest").reduce((s, e) => s + net(e), 0),
      upadInterestPaidPaise: pays.filter((p) => monthKey(p.date) === k).reduce((s, p) => s + p.interestPaise, 0),
      withdrawnPaise: -ofMonth.filter((e) => e.kind === "withdrawal").reduce((s, e) => s + net(e), 0),
    });
  }

  const due = insts.reduce((s, i) => s + i.amountPaise + i.penaltyPaise, 0);
  const unpaid = insts.filter((i) => i.state === "active").reduce((s, i) => s + i.amountPaise + i.penaltyPaise - i.paidPaise - i.penaltyPaidPaise, 0);

  const years: { fy: number; label: string }[] = [];
  for (let y = first.start.getUTCFullYear(); y <= current.start.getUTCFullYear(); y++) years.push({ fy: y, label: financialYear(new Date(Date.UTC(y, startMonth - 1, 1)), startMonth).label });

  return {
    mandal: { name: ctx.org.name, address: ctx.org.address ?? null, logoUrl: ctx.org.logoUrl ?? null, registrationNumber: ctx.org.registrationNumber ?? null },
    member: { _id: member._id, name: member.name, membershipNumber: member.membershipNumber, joiningDate: member.joiningDate, shares: member.haptaShares ?? 1 },
    fy: { start: from.getUTCFullYear(), label: fy.label, from, to, complete: to < today },
    asOf: until,
    years: years.reverse(),
    savings: {
      openingPaise,
      haptaPaise: byKind("hapta"),
      interestPaise: byKind("interest"),
      withdrawnPaise: -byKind("withdrawal"),
      otherPaise: byKind("adjustment") + byKind("opening") + byKind("reversal"),
      closingPaise,
    },
    hapta: { duePaise: due, paidPaise: due - unpaid, unpaidPaise: unpaid },
    upads,
    upadTotals: {
      takenPaise: upads.filter((u) => u.takenThisYear).reduce((s, u) => s + u.principalPaise, 0),
      returnedPaise: upads.reduce((s, u) => s + u.returnedPaise, 0),
      interestPaidPaise: upads.reduce((s, u) => s + u.interestPaidPaise, 0),
      owedAtEndPaise: upads.reduce((s, u) => s + u.owedAtEndPaise, 0),
    },
    months,
  };
}
