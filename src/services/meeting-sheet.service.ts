import { z } from "zod";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { badRequest } from "@/lib/errors";
import { formatDateOnly, parseDateOnly, todayIn } from "@/lib/dates";
import { listAccounts } from "./account.service";
import { collectionSheet } from "./collection-sheet.service";

/**
 * The meeting day sheet: one page for the end of a Mandal meeting (or any day) — who paid and how
 * much (cash / UPI), the upads given, the expenses and withdrawals paid out, the cash in hand at
 * the end of the day, and who still has something to pay for this month. Printed or shared in the
 * members' group so everyone sees the same hisab.
 */

export const MeetingSheetQuery = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });

export async function meetingSheet(ctx: OrgContext, q: z.infer<typeof MeetingSheetQuery>) {
  const today = todayIn(ctx.org.settings.timezone);
  const day = q.date ? parseDateOnly(q.date) : today;
  if (day.getTime() > today.getTime()) throw badRequest("Pick today or a day before");
  const c = await cols();
  const notCancelled = { organizationId: ctx.orgId, date: day };

  const [receipts, loans, expenses, withdrawals, accounts, owing] = await Promise.all([
    c.receipts
      .find({ ...notCancelled, status: { $ne: "cancelled" }, sourceType: { $ne: "withdrawal" } }, { projection: { receiptNumber: 1, payerName: 1, memberId: 1, amountPaise: 1, method: 1, lines: 1, issuedAt: 1 } })
      .sort({ issuedAt: 1 })
      .toArray(),
    c.fundLoans.find({ ...notCancelled, status: { $ne: "cancelled" } }, { projection: { number: 1, memberId: 1, principalPaise: 1, monthlyRate: 1 } }).toArray(),
    c.expenses.find({ ...notCancelled, status: "approved", paidBy: "organization" }, { projection: { description: 1, payeeName: 1, amountPaise: 1, method: 1 } }).toArray(),
    c.withdrawals.find({ ...notCancelled, status: "paid" }, { projection: { number: 1, memberId: 1, amountPaise: 1 } }).toArray(),
    listAccounts(ctx, day),
    // who still owes for this month — only meaningful for today (the sheet is "as of now")
    day.getTime() === today.getTime() ? collectionSheet(ctx, { month: "current" }) : null,
  ]);

  const memberIds = [...loans.map((l) => l.memberId), ...withdrawals.map((w) => w.memberId)];
  const names = new Map((await c.members.find({ _id: { $in: memberIds } }, { projection: { name: 1 } }).toArray()).map((m) => [m._id.toHexString(), m.name]));

  // one row per payer: what they paid, how, and on how many receipts
  const paid = new Map<string, { memberId: string | null; name: string; amountPaise: number; methods: Set<string>; receipts: string[]; lines: Map<string, number> }>();
  for (const r of receipts) {
    const key = r.memberId?.toHexString() ?? `name:${r.payerName}`;
    const row = paid.get(key) ?? { memberId: r.memberId?.toHexString() ?? null, name: r.payerName, amountPaise: 0, methods: new Set<string>(), receipts: [] as string[], lines: new Map<string, number>() };
    row.amountPaise += r.amountPaise;
    row.methods.add(r.method);
    row.receipts.push(r.receiptNumber);
    for (const l of r.lines ?? []) row.lines.set(l.description, (row.lines.get(l.description) ?? 0) + l.amountPaise);
    paid.set(key, row);
  }
  const byMethod = new Map<string, number>();
  for (const r of receipts) byMethod.set(r.method, (byMethod.get(r.method) ?? 0) + r.amountPaise);

  const inPaise = receipts.reduce((s, r) => s + r.amountPaise, 0);
  const upadPaise = loans.reduce((s, l) => s + l.principalPaise, 0);
  const expensePaise = expenses.reduce((s, e) => s + e.amountPaise, 0);
  const withdrawalPaise = withdrawals.reduce((s, w) => s + w.amountPaise, 0);
  const active = accounts.filter((a) => a.isActive);

  return {
    mandal: ctx.org.name,
    date: formatDateOnly(day),
    isToday: day.getTime() === today.getTime(),
    totals: { inPaise, upadPaise, expensePaise, withdrawalPaise, outPaise: upadPaise + expensePaise + withdrawalPaise, netPaise: inPaise - upadPaise - expensePaise - withdrawalPaise },
    byMethod: [...byMethod.entries()].map(([method, amountPaise]) => ({ method, amountPaise })),
    paid: [...paid.values()]
      .sort((a, b) => b.amountPaise - a.amountPaise)
      .map((p) => ({ memberId: p.memberId, name: p.name, amountPaise: p.amountPaise, methods: [...p.methods], receipts: p.receipts, lines: [...p.lines.entries()].map(([description, amountPaise]) => ({ description, amountPaise })) })),
    upads: loans.map((l) => ({ number: l.number, memberId: l.memberId.toHexString(), name: names.get(l.memberId.toHexString()) ?? "—", amountPaise: l.principalPaise, monthlyRate: l.monthlyRate })),
    expenses: expenses.map((e) => ({ description: e.description || e.payeeName, amountPaise: e.amountPaise, method: e.method })),
    withdrawals: withdrawals.map((w) => ({ number: w.number, memberId: w.memberId.toHexString(), name: names.get(w.memberId.toHexString()) ?? "—", amountPaise: w.amountPaise })),
    cash: { totalPaise: active.reduce((s, a) => s + a.balancePaise, 0), accounts: active.map((a) => ({ name: a.name, type: a.type, balancePaise: a.balancePaise })) },
    owing: owing
      ? {
          month: owing.month,
          totalPaise: owing.rows.reduce((s, r) => s + r.totalPaise, 0),
          rows: owing.rows.filter((r) => r.totalPaise > 0).map((r) => ({ memberId: r.memberId, name: r.name, phone: r.phone, haptaPaise: r.haptaPaise + r.haptaEarlierPaise, upadPaise: r.interestPaise + r.installmentPaise + r.interestEarlierPaise + r.installmentEarlierPaise, totalPaise: r.totalPaise })),
        }
      : null,
  };
}
