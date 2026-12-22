import { ObjectId } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { badRequest, notFound } from "@/lib/errors";
import { todayIn } from "@/lib/dates";
import type { OrgContext } from "@/lib/auth";
import { assertMethodEnabled, isSupportedMethod, UNSUPPORTED_METHOD_MESSAGE, UTR_PATTERN } from "@/lib/org-defaults";
import { dateOnly, idempotencyKey, money, optText } from "@/validators/common";
import { formatMoney } from "@/lib/currency";
import { assertMonthOpen } from "@/lib/month-lock";
import { assertNotRepeated, guardFor } from "./collect-guard.service";
import { assertUtrUnused } from "./upi.service";
import { autoAllocate, recordPayment } from "./payment.service";
import { checkWaive, memberUpadInterest, receiveMemberInterest } from "./upad-interest.service";
import { receiveFundLoanPayment } from "./fund-loan.service";
import { monthOf } from "./monthly.service";
import { installmentStatus, splitInstallment } from "./upad-installments";
import type { FundLoanDoc } from "@/types/models";

/**
 * Collect from one member on one screen: the hapta still due (oldest month first) and the
 * interest due on their upads — the two amounts are entered together and recorded as their own
 * receipts (a hapta payment and an upad-interest payment), with one date and one way of paying.
 * In Mandals where upad is returned in fixed installments, the upad installment due is collected
 * here too (its own receipt per upad).
 */

/** The member's upads that have an installment plan, with what is due on each now. */
async function plannedUpads(ctx: OrgContext, memberId: ObjectId) {
  const c = await cols();
  const loans = await c.fundLoans.find({ organizationId: ctx.orgId, memberId, status: "active", installmentPlan: { $ne: null, $exists: true } }).sort({ date: 1 }).toArray();
  const today = todayIn(ctx.org.settings.timezone);
  return loans.map((loan: FundLoanDoc) => {
    const st = installmentStatus(loan, { month: monthOf(today), today, dueDay: ctx.org.settings.fundLoans.dueDay });
    return { loan, duePaise: st?.duePaise ?? 0, status: st };
  });
}

/** What the member owes now: hapta months due so far and their upad interest. */
export async function memberDues(ctx: OrgContext, memberId: ObjectId) {
  const c = await cols();
  const member = await c.members.findOne({ _id: memberId, organizationId: ctx.orgId }, { projection: { name: 1, membershipNumber: 1, status: 1 } });
  if (!member) throw notFound("Member");
  const today = todayIn(ctx.org.settings.timezone);
  const open = await c.installments
    .find({ organizationId: ctx.orgId, memberId, state: "active", dueDate: { $lte: today }, $expr: { $lt: [{ $add: ["$paidPaise", "$penaltyPaidPaise"] }, { $add: ["$amountPaise", "$penaltyPaise"] }] } })
    .sort({ dueDate: 1, sequence: 1 })
    .limit(240)
    .toArray();
  const months = open.map((i) => ({
    installmentId: i._id,
    period: i.periodLabel,
    dueDate: i.dueDate,
    outstandingPaise: i.amountPaise + i.penaltyPaise - i.paidPaise - i.penaltyPaidPaise,
    lateFeePaise: Math.max(0, i.penaltyPaise - i.penaltyPaidPaise),
  }));
  const hasUpad = (await c.fundLoans.countDocuments({ organizationId: ctx.orgId, memberId, status: "active" }, { limit: 1 })) > 0;
  const interest = hasUpad ? await memberUpadInterest(ctx, memberId) : null;
  const planned = hasUpad ? await plannedUpads(ctx, memberId) : [];
  const installmentDue = planned.reduce((s, p) => s + p.duePaise, 0);
  return {
    member: { _id: member._id, name: member.name, membershipNumber: member.membershipNumber, status: member.status },
    hapta: { duePaise: months.reduce((s, m) => s + m.outstandingPaise, 0), months },
    interest: interest
      ? { duePaise: interest.interestDuePaise, advancePaise: interest.advancePaise, toPayPaise: interest.toPayPaise, maxPaise: interest.maxPaise, loans: interest.loans.map((l) => ({ _id: l._id, number: l.number, interestDuePaise: l.interestDuePaise, unpaidMonths: l.unpaidMonths })) }
      : null,
    /** upad installments (Mandals with fixed installments): due now, and the most that can be returned */
    installment: planned.length
      ? {
          duePaise: installmentDue,
          maxPaise: planned.reduce((s, p) => s + p.loan.outstandingPaise, 0),
          loans: planned.map((p) => ({ _id: p.loan._id, number: p.loan.number, outstandingPaise: p.loan.outstandingPaise, duePaise: p.duePaise, amountPaise: p.status?.amountPaise ?? 0, paidCount: p.status?.paidCount ?? 0, count: p.status?.count ?? 0, overduePaise: p.status?.overduePaise ?? 0 })),
        }
      : null,
    totalPaise: months.reduce((s, m) => s + m.outstandingPaise, 0) + (interest?.toPayPaise ?? 0) + installmentDue,
    methods: ctx.org.settings.paymentMethods,
  };
}

export const MemberCollectSchema = z
  .object({
    /** hapta received: applied to the oldest months first (more than is due pays months ahead) */
    hapta: money({ allowZero: true }).default(0),
    /** upad interest received: oldest month first; more than is due is kept as their advance */
    interest: money({ allowZero: true }).default(0),
    /** round-off: the few rupees of interest let off, so the interest received settles all that is due */
    interestWaive: money({ allowZero: true }).optional(),
    /** upad installment returned: what is due on each upad first (oldest upad first), the rest returns the oldest upad early */
    installment: money({ allowZero: true }).default(0),
    date: dateOnly,
    method: z.string().refine(isSupportedMethod, UNSUPPORTED_METHOD_MESSAGE).default("cash"),
    reference: optText(100),
    note: optText(300),
    idempotencyKey,
    /** the person was told it looks already recorded, and says it is a second payment */
    confirmDuplicate: z.boolean().optional(),
  })
  .refine((v) => v.hapta > 0 || v.interest > 0 || v.installment > 0, { message: "Enter the hapta, interest or upad installment received", path: ["hapta"] });

export async function collectFromMember(ctx: OrgContext, memberId: ObjectId, input: z.infer<typeof MemberCollectSchema>) {
  assertMethodEnabled(ctx.org, input.method);
  const c = await cols();
  const member = await c.members.findOne({ _id: memberId, organizationId: ctx.orgId }, { projection: { name: 1, status: 1 } });
  if (!member) throw notFound("Member");
  if (input.date > todayIn(ctx.org.settings.timezone)) throw badRequest("A payment can't be dated in the future");
  if (input.hapta > 0 && member.status !== "active") throw badRequest(`${member.name} is not an active member — hapta can't be collected`);

  // the account the money went into: the Mandal's UPI account for UPI, else the cash box
  let accountId = input.method === "upi" ? ctx.org.settings.upi?.accountId?.toHexString() : undefined;
  if (!accountId) {
    const cash = await c.financialAccounts.findOne({ organizationId: ctx.orgId, type: "cash", isActive: true }, { sort: { createdAt: 1 } });
    if (!cash) throw badRequest("Create a cash account first");
    accountId = cash._id.toHexString();
  }
  // what an earlier try of this same form already recorded (it stopped halfway, or its answer was lost)
  const instKey = `${input.idempotencyKey}:installment:`;
  const [doneHapta, doneInterest, doneInstallments] = await Promise.all([
    c.payments.findOne({ organizationId: ctx.orgId, idempotencyKey: `${input.idempotencyKey}:hapta` }, { projection: { _id: 1 } }),
    c.upadInterestPayments.findOne({ organizationId: ctx.orgId, idempotencyKey: `${input.idempotencyKey}:interest` }, { projection: { _id: 1 } }),
    c.fundLoanPayments.find({ organizationId: ctx.orgId, memberId, idempotencyKey: { $gte: instKey, $lt: `${instKey}~` } }).toArray(),
  ]);
  const retry = !!doneHapta || !!doneInterest || doneInstallments.length > 0;
  if (input.method === "upi" && input.reference && !retry) {
    const utr = input.reference.replace(/[\s-]/g, "");
    if (UTR_PATTERN.test(utr)) {
      await assertUtrUnused(ctx.orgId, utr);
      input = { ...input, reference: utr };
    }
  }

  // Two receipts from one form. Each has its own key, so a retry finishes whichever is missing
  // and never records one twice. A UPI reference (UTR) is unique: it goes on the hapta receipt,
  // and the interest receipt mentions it in its note.
  // check the installment fits before recording anything
  let installmentParts: { loan: FundLoanDoc; amountPaise: number }[] = [];
  let installmentDue = 0;
  // on a retry: only what is still missing, and never again on an upad it already reached
  const installmentLeft = input.installment - doneInstallments.reduce((s, p) => s + p.principalPaise, 0);
  if (installmentLeft > 0) {
    const planned = (await plannedUpads(ctx, memberId)).filter((p) => !doneInstallments.some((d) => d.loanId.equals(p.loan._id)));
    installmentDue = planned.reduce((s, p) => s + p.duePaise, 0);
    if (planned.length === 0) throw badRequest(`${member.name} has no upad that is returned in installments`);
    const split = splitInstallment(installmentLeft, planned.map((p) => ({ loan: p.loan, duePaise: p.duePaise })));
    if (split.leftPaise > 0) throw badRequest(`That's more than ${member.name}'s upad still outstanding — check the installment amount`);
    installmentParts = split.parts;
  }
  // everything is checked before anything is recorded, so a refusal never leaves half of it saved
  if (!retry) {
    assertMonthOpen(ctx.org, input.date);
    if (input.hapta > 0) await autoAllocate(ctx.orgId, memberId, input.hapta, null, undefined, ctx.org.settings.currency);
    if (input.interest > 0) {
      const due = await memberUpadInterest(ctx, memberId);
      if (due.loans.length === 0) throw badRequest(`${member.name} has no upad to pay interest on`);
      if (input.interestWaive) checkWaive(input.interestWaive, input.interest, due.toPayPaise);
      if (due.maxPaise === 0) throw badRequest("No interest is due, and these upads don't charge interest");
      if (input.interest > due.maxPaise) throw badRequest(`That's more than the interest due plus a year ahead (${formatMoney(due.maxPaise, ctx.org.settings.currency)}). Check the amount.`);
    }
    if (installmentParts.some((p) => input.date < p.loan.date)) throw badRequest("A payment can't be dated before the upad was given");
  }
  const base = { memberId, date: input.date, key: input.idempotencyKey };
  const checks = {
    hapta: { ...base, payment: { kind: "hapta" as const, amountPaise: input.hapta } },
    interest: { ...base, interest: { amountPaise: input.interest } },
    installment: { ...base, principal: { amountPaise: input.installment, duePaise: installmentDue } },
  };
  if (!input.confirmDuplicate && !retry) await assertNotRepeated(ctx, { ...checks.hapta, ...checks.interest, ...checks.installment });
  const out: { hapta: unknown; interest: unknown; installments: unknown[] } = { hapta: null, interest: null, installments: doneInstallments.map((payment) => ({ payment, duplicate: true })) };
  if (input.hapta > 0) {
    out.hapta = await recordPayment(ctx, {
      kind: "hapta",
      memberId: memberId.toHexString(),
      payerName: undefined,
      amount: input.hapta,
      date: input.date,
      method: input.method,
      reference: input.reference,
      accountId,
      schemeId: null,
      allocations: undefined,
      eventName: undefined,
      notes: input.note,
      idempotencyKey: `${input.idempotencyKey}:hapta`,
    }, guardFor(ctx, checks.hapta, input.confirmDuplicate));
  }
  if (input.interest > 0) {
    const both = input.hapta > 0 && input.reference;
    const note = both ? [input.note, `Paid with the hapta (UPI ${input.reference})`].filter(Boolean).join(" — ") : input.note;
    out.interest = await receiveMemberInterest(ctx, memberId, {
      amount: input.interest,
      waive: input.interestWaive,
      date: input.date,
      method: input.method,
      reference: both ? undefined : input.reference,
      note,
      accountId,
      idempotencyKey: `${input.idempotencyKey}:interest`,
    }, ctx.user._id, guardFor(ctx, checks.interest, input.confirmDuplicate));
  }
  // after the interest, so this month's interest is still worked out on last month's upad
  for (const [i, part] of installmentParts.entries()) {
    const earlier = input.hapta > 0 || input.interest > 0 || i > 0;
    const note = earlier && input.reference ? [input.note, `Paid with the hapta/interest (UPI ${input.reference})`].filter(Boolean).join(" — ") : input.note;
    out.installments.push(
      await receiveFundLoanPayment(ctx, part.loan._id, {
        interestAmount: 0,
        principalAmount: part.amountPaise,
        date: input.date,
        method: input.method,
        reference: earlier ? undefined : input.reference,
        note,
        accountId,
        idempotencyKey: `${instKey}${part.loan._id.toHexString()}`,
      }, i === 0 && !doneInstallments.length ? guardFor(ctx, checks.installment, input.confirmDuplicate) : undefined),
    );
  }
  return { ok: true, ...out };
}
