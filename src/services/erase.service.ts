import { ObjectId } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { withTransaction } from "@/lib/db";
import { audit } from "@/lib/audit";
import { badRequest, notFound } from "@/lib/errors";
import { assertMonthOpen } from "@/lib/month-lock";
import type { OrgContext } from "@/lib/auth";
import type { FinancialTransactionDoc } from "@/types/models";
import { reversePayment } from "./payment.service";
import { reverseDonation, reverseExpense } from "./donation-expense.service";
import { reverseWithdrawal } from "./withdrawal.service";
import { reverseRepayment } from "./loan.service";
import { cancelFundLoan, refreshFundLoanDues, reverseFundLoanPayment } from "./fund-loan.service";
import { reverseInterestPayment } from "./upad-interest.service";
import { reverseGeneric } from "./account.service";

/**
 * Delete entries made by mistake — one or many at once — so they are gone as if never made.
 *
 * Each entry is first undone through its own screen's reversal (so hapta months, member savings,
 * interest shares, upad dues and advances, loan schedules and receipts are all put back exactly),
 * then the entry, its reversal, their ledger lines, member savings lines, receipts, the copies in
 * members' Personal Hisab and the record behind it (payment, donation, upad …) are erased. The
 * reversal's own notes on the Changes screen go too. One admin-only line stays in the audit log
 * ("transaction.erase": what was erased, by whom, why).
 *
 * Not in a closed month. Entries made by the Mandal itself (interest runs, opening balances of
 * members, joining / leaving, settlement) can't be deleted here.
 */

export const EraseSchema = z.object({
  ids: z.array(z.string().refine((v) => ObjectId.isValid(v), "Invalid transaction")).min(1, "Pick the entries to delete").max(100, "Delete at most 100 entries at a time"),
  reason: z.string().trim().max(300).optional(),
});

/** audit actions written by the reversals used here — erased with the entry */
const REVERSAL_ACTIONS = [
  "payment.reversal",
  "donation.reverse",
  "expense.reverse",
  "withdrawal.reverse",
  "fundLoan.cancel",
  "fundLoan.payment.reverse",
  "upadInterest.reverse",
  "loan.repayment_reverse",
  "transaction.reverse",
];

type Unit = {
  /** what the person sees in the result */
  number: string;
  description: string;
  amountPaise: number;
  date: Date;
  /** records behind the entry (their transactions are found by sourceType + sourceId) */
  sources: { type: NonNullable<FinancialTransactionDoc["sourceType"]>; id: ObjectId }[];
  /** undo it (skipped when already reversed) */
  undo: (() => Promise<unknown>) | null;
  /** erase the records behind it */
  drop: (session: import("mongodb").ClientSession) => Promise<void>;
};

const NOT_HERE = "This entry is made by the Mandal itself and can't be deleted here";

async function unitFor(ctx: OrgContext, t: FinancialTransactionDoc, why: string): Promise<Unit> {
  const c = await cols();
  const base = { number: t.number, description: t.description, amountPaise: t.amountPaise, date: t.date };
  const reversed = !!t.reversedBy;
  const sid = t.sourceId instanceof ObjectId ? t.sourceId : null;
  switch (t.sourceType) {
    case "payment":
      return {
        ...base,
        sources: [{ type: "payment", id: sid! }],
        undo: reversed ? null : () => reversePayment(ctx, sid!, { reason: why, mode: "reversal" }),
        drop: async (s) => void (await c.payments.deleteOne({ _id: sid!, organizationId: ctx.orgId }, { session: s })),
      };
    case "donation":
      return { ...base, sources: [{ type: "donation", id: sid! }], undo: reversed ? null : () => reverseDonation(ctx, sid!, why), drop: async (s) => void (await c.donations.deleteOne({ _id: sid!, organizationId: ctx.orgId }, { session: s })) };
    case "expense":
      return { ...base, sources: [{ type: "expense", id: sid! }], undo: reversed ? null : () => reverseExpense(ctx, sid!, why), drop: async (s) => void (await c.expenses.deleteOne({ _id: sid!, organizationId: ctx.orgId }, { session: s })) };
    case "withdrawal":
      return { ...base, sources: [{ type: "withdrawal", id: sid! }], undo: reversed ? null : () => reverseWithdrawal(ctx, sid!, why), drop: async (s) => void (await c.withdrawals.deleteOne({ _id: sid!, organizationId: ctx.orgId }, { session: s })) };
    case "loanRepayment": {
      const rep = await c.loanRepayments.findOne({ _id: sid!, organizationId: ctx.orgId }, { projection: { loanId: 1 } });
      if (!rep) throw notFound("Repayment");
      return { ...base, sources: [{ type: "loanRepayment", id: sid! }], undo: reversed ? null : () => reverseRepayment(ctx, rep.loanId, sid!, why), drop: async (s) => void (await c.loanRepayments.deleteOne({ _id: sid!, organizationId: ctx.orgId }, { session: s })) };
    }
    case "fundLoanPayment": {
      // one payment on an upad, or one payment for several upads / from the advance (a group)
      const group = await c.upadInterestPayments.findOne({ _id: sid!, organizationId: ctx.orgId }, { projection: { _id: 1 } });
      const payments = group ? await c.fundLoanPayments.find({ organizationId: ctx.orgId, groupId: group._id }, { projection: { _id: 1, loanId: 1 } }).toArray() : await c.fundLoanPayments.find({ _id: sid!, organizationId: ctx.orgId }, { projection: { _id: 1, loanId: 1 } }).toArray();
      const ids = payments.map((p) => p._id);
      return {
        ...base,
        sources: [{ type: "fundLoanPayment", id: sid! }, ...ids.map((id) => ({ type: "fundLoanPayment" as const, id }))],
        undo: reversed ? null : () => (group ? reverseInterestPayment(ctx, group._id, why) : reverseFundLoanPayment(ctx, sid!, why)),
        drop: async (s) => {
          await c.fundLoanPayments.deleteMany({ _id: { $in: ids }, organizationId: ctx.orgId }, { session: s });
          await c.auditLogs.deleteMany({ organizationId: ctx.orgId, action: "upadInterest.waive", "after.paymentId": sid! } as never, { session: s });
          if (group) await c.upadInterestPayments.deleteOne({ _id: group._id, organizationId: ctx.orgId }, { session: s });
        },
      };
    }
    case "fundLoan": {
      // the upad itself: its payments go first, then the upad, its interest months and everything paid on it
      const loan = await c.fundLoans.findOne({ _id: sid!, organizationId: ctx.orgId });
      if (!loan) throw notFound("Upad");
      // an earlier entry of an upad that was corrected (already reversed): only that pair goes
      if (!loan.transactionId.equals(t._id)) {
        if (!reversed) throw badRequest("This upad's entry has changed — refresh and try again");
        return { ...base, sources: [], undo: null, drop: async () => {} };
      }
      const pays = await c.fundLoanPayments.find({ organizationId: ctx.orgId, loanId: loan._id }).sort({ date: -1, createdAt: -1 }).toArray();
      const groups = [...new Map(pays.filter((p) => p.groupId).map((p) => [p.groupId!.toHexString(), p.groupId!])).values()];
      const groupPays = groups.length ? await c.fundLoanPayments.find({ organizationId: ctx.orgId, groupId: { $in: groups } }, { projection: { _id: 1 } }).toArray() : [];
      const payIds = [...new Map([...pays, ...groupPays].map((p) => [p._id.toHexString(), p._id])).values()];
      return {
        ...base,
        sources: [{ type: "fundLoan", id: loan._id }, ...payIds.map((id) => ({ type: "fundLoanPayment" as const, id })), ...groups.map((id) => ({ type: "fundLoanPayment" as const, id }))],
        undo:
          loan.status === "cancelled"
            ? null
            : async () => {
                for (const p of pays) {
                  const now = await c.fundLoanPayments.findOne({ _id: p._id }, { projection: { status: 1 } });
                  if (now?.status === "valid") await reverseFundLoanPayment(ctx, p._id, why);
                }
                await cancelFundLoan(ctx, loan._id, why);
              },
        drop: async (s) => {
          await c.fundLoanPayments.deleteMany({ _id: { $in: payIds }, organizationId: ctx.orgId }, { session: s });
          await c.auditLogs.deleteMany({ organizationId: ctx.orgId, action: "upadInterest.waive", "after.paymentId": { $in: [...payIds, ...groups] } } as never, { session: s });
          if (groups.length) await c.upadInterestPayments.deleteMany({ _id: { $in: groups }, organizationId: ctx.orgId }, { session: s });
          await c.fundLoanDues.deleteMany({ loanId: loan._id, organizationId: ctx.orgId }, { session: s });
          await c.fundLoans.deleteOne({ _id: loan._id, organizationId: ctx.orgId }, { session: s });
        },
      };
    }
    default:
      if (["transfer", "adjustment", "opening_balance"].includes(t.type) || t.sourceType === "cashEntry") {
        return { ...base, sources: [], undo: reversed ? null : () => reverseGeneric(ctx, t._id, why), drop: async () => {} };
      }
      throw badRequest(NOT_HERE);
  }
}

/** Erase one entry (see above). */
async function eraseOne(ctx: OrgContext, txnId: ObjectId, why: string) {
  const c = await cols();
  let t = await c.financialTransactions.findOne({ _id: txnId, organizationId: ctx.orgId });
  if (!t) throw notFound("Transaction");
  // a reversal picked: erase what it reversed (both go)
  if (t.type === "reversal" && t.reversalOf) {
    const orig = await c.financialTransactions.findOne({ _id: t.reversalOf, organizationId: ctx.orgId });
    if (!orig) throw notFound("Transaction");
    t = orig;
  }
  // a closed month's hisab can't change
  assertMonthOpen(ctx.org, t.date);
  const unit = await unitFor(ctx, t, why);
  const started = new Date();
  if (unit.undo) await unit.undo();

  // every transaction behind it: the entry, the records' own entries and all their reversals
  const bySource = unit.sources.length ? await c.financialTransactions.find({ organizationId: ctx.orgId, $or: unit.sources.map((s) => ({ sourceType: s.type, sourceId: s.id })) }, { projection: { _id: 1 } }).toArray() : [];
  const first = [t._id, ...bySource.map((x) => x._id)];
  const reversals = await c.financialTransactions.find({ organizationId: ctx.orgId, reversalOf: { $in: first } }, { projection: { _id: 1, date: 1 } }).toArray();
  const txnIds = [...new Map([...first, ...reversals.map((r) => r._id)].map((id) => [id.toHexString(), id])).values()];
  const sourceIds = unit.sources.map((s) => s.id);

  await withTransaction(async (session) => {
    await c.ledgerEntries.deleteMany({ organizationId: ctx.orgId, transactionId: { $in: txnIds } }, { session });
    // savings lines and their reversals net to nothing, so the members' balances stay as they are now
    await c.memberLedger.deleteMany({ organizationId: ctx.orgId, transactionId: { $in: txnIds } }, { session });
    if (sourceIds.length) await c.receipts.deleteMany({ organizationId: ctx.orgId, sourceId: { $in: sourceIds } }, { session });
    await c.personalEntries.deleteMany({ "source.organizationId": ctx.orgId, "source.transactionId": { $in: txnIds } }, { session });
    await unit.drop(session);
    await c.financialTransactions.deleteMany({ organizationId: ctx.orgId, _id: { $in: txnIds } }, { session });
    // the reversal made a moment ago: its notes go with it
    await c.auditLogs.deleteMany({ organizationId: ctx.orgId, actorId: ctx.user._id, action: { $in: REVERSAL_ACTIONS }, createdAt: { $gte: started } }, { session });
    await audit(
      {
        organizationId: ctx.orgId,
        actorId: ctx.user._id,
        action: "transaction.erase",
        entityType: "financialTransaction",
        entityId: t._id,
        before: { number: unit.number, type: t.type, description: unit.description, amountPaise: unit.amountPaise, date: unit.date, memberId: t.memberId ?? null, erased: txnIds.length },
        ...(why ? { reason: why } : {}),
      },
      session,
    );
  });
  return { number: unit.number, description: unit.description, amountPaise: unit.amountPaise };
}

/**
 * Delete the picked entries. Newest first, so later payments on an upad or loan go before
 * earlier ones. Each one is all-or-nothing; one that can't go is reported and the rest carry on.
 */
export async function eraseTransactions(ctx: OrgContext, input: z.infer<typeof EraseSchema>) {
  const c = await cols();
  const why = input.reason?.trim() || "Entered by mistake";
  const ids = [...new Set(input.ids)].map((id) => new ObjectId(id));
  const txns = await c.financialTransactions.find({ _id: { $in: ids }, organizationId: ctx.orgId }, { projection: { _id: 1, date: 1, createdAt: 1, number: 1 } }).toArray();
  txns.sort((a, b) => b.date.getTime() - a.date.getTime() || b.createdAt.getTime() - a.createdAt.getTime());
  const erased: { id: string; number: string; amountPaise: number }[] = [];
  const failed: { id: string; number: string | null; error: string }[] = [];
  for (const id of ids) if (!txns.some((t) => t._id.equals(id))) failed.push({ id: id.toHexString(), number: null, error: "Not found — it may already be deleted" });
  for (const t of txns) {
    // already gone with an earlier one (e.g. a reversal and what it reversed were both picked)
    if (!(await c.financialTransactions.findOne({ _id: t._id }, { projection: { _id: 1 } }))) {
      erased.push({ id: t._id.toHexString(), number: t.number, amountPaise: 0 });
      continue;
    }
    try {
      const r = await eraseOne(ctx, t._id, why);
      erased.push({ id: t._id.toHexString(), number: r.number, amountPaise: r.amountPaise });
    } catch (e) {
      failed.push({ id: t._id.toHexString(), number: t.number, error: e instanceof Error ? e.message : "Couldn't delete" });
    }
  }
  if (erased.length) await refreshFundLoanDues(ctx.org).catch((e) => console.error("[erase] dues", e));
  return { ok: failed.length === 0, erased, failed };
}
