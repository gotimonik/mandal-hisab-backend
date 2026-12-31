import { isSupportedMethod, UNSUPPORTED_METHOD_MESSAGE } from "@/lib/org-defaults";
import { formatMoney } from "@/lib/currency";
import { ObjectId, type AnyBulkWriteOperation, type ClientSession } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { withTransaction } from "@/lib/db";
import { audit } from "@/lib/audit";
import { badRequest, conflict, isDuplicateKeyError, notFound } from "@/lib/errors";
import { formatIndianDate, parseDateOnly, todayIn, monthLabel } from "@/lib/dates";
import type { OrgContext } from "@/lib/auth";
import type { FundLoanDoc, FundLoanDueDoc, FundLoanPaymentDoc, OrganizationDoc, UpadInstallmentPlan } from "@/types/models";
import { dateOnly, idempotencyKey, money, optText, rateString, reason } from "@/validators/common";
import { assertSameEntry, type SaveGuard } from "./collect-guard.service";
import { FUND_LOANS, INCOME_KEYS, MEMBER_FUNDS, OPENING_EQUITY, UPAD_ADVANCE, faKey, fyNumber, postTransaction, reverseTransaction } from "./ledger.service";
import { aheadLimit, applyUpadAdvance, auditWaive, changeAdvance, checkWaive, reverseInterestPayment, undoWaivers, waiveRest } from "./upad-interest.service";
import { availableCashPaise, balanceOf, requireAccount } from "./account.service";
import { postMemberEntry } from "./member-ledger.service";
import { rateInterest } from "./member-interest.service";
import { lastOfMonth, monthOf } from "./monthly.service";
import { cancelReceiptFor, issueReceipt } from "./receipt.service";
import { notifyMember, notifyOrgMembers } from "./notification.service";
import { installmentStatus, makeInstallmentPlan, planForRunningUpad } from "./upad-installments";
import { copy } from "./notification-copy";
import { daysInterestFor, isByDays, lastDuePeriod, mandalCalendar, type CycleCalendar } from "./upad-cycle";

/**
 * Upad (ઉપાડ): loans from the Mandal fund.
 *
 *  - A member borrows cash from the fund (e.g. ₹3,000 out of ₹5,000).
 *  - From the month after it is given, interest is due every month on the amount still
 *    outstanding at the END OF THE PREVIOUS MONTH: interest = outstanding × monthly rate %,
 *    rounded half-up to the paisa (₹3,000 × 10% = ₹300).
 *  - Unpaid interest carries forward (next month shows both months); no penalty and no
 *    interest on interest.
 *  - The principal can be returned in part or in full at any time; interest from the next
 *    month is on what is left.
 *  - Mandal setting "by days" (upad-cycle.ts): interest follows the Mandal's own cycle (e.g.
 *    20th → 19th) and is charged by the day, so the part cycle the upad is given in, and the
 *    days after a repayment, are counted exactly. Fixed on each upad when it is given.
 *  - When interest is received it is shared among all members in proportion to their savings
 *    balances (member-savings Mandals), so the fund grows from ₹5,000 to ₹5,300. In Mandals
 *    that treat hapta as income, it is Mandal interest income instead.
 *
 * Books: given → Dr loans given / Cr cash. Payment → Dr cash / Cr member funds (each share)
 * + Cr loans given (principal). Monthly interest dues are memo records (not postings) until paid.
 */

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const nextMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7);
};
const prevMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
};
function dueDateFor(org: Pick<OrganizationDoc, "settings">, period: string, cal?: CycleCalendar | null) {
  // by days: due on the hapta due date that ends the cycle
  if (cal) return cal.end(period);
  const day = Math.min(28, Math.max(1, org.settings.fundLoans?.dueDay ?? 10));
  return parseDateOnly(`${period}-${String(day).padStart(2, "0")}`);
}

/* ------------------------------------------------------------------ monthly interest dues */

/**
 * Create / refresh the monthly interest dues of loans up to the current month. Idempotent.
 * Unpaid dues are recalculated (e.g. after a principal repayment recorded late); dues that have
 * been (partly) paid, or let off, are never changed.
 *
 * Done in a fixed number of round trips regardless of how many loans / months there are:
 * one read of the dues, one read of the payments, one bulk write of the changes.
 */
export async function refreshDuesFor(org: Pick<OrganizationDoc, "_id" | "settings">, loans: FundLoanDoc[], session?: ClientSession) {
  const live = loans.filter((l) => l.status !== "cancelled");
  if (live.length === 0) return;
  const c = await cols();
  const today = todayIn(org.settings.timezone);
  const current = monthOf(today);
  const ids = live.map((l) => l._id);
  const [existing, payments] = await Promise.all([
    c.fundLoanDues.find({ organizationId: org._id, loanId: { $in: ids } }, { session, projection: { loanId: 1, period: 1, paidPaise: 1, interestPaise: 1, principalBasisPaise: 1, days: 1, waivedPaise: 1 } }).toArray(),
    c.fundLoanPayments.find({ organizationId: org._id, loanId: { $in: ids }, status: "valid", principalPaise: { $gt: 0 } }, { session, projection: { loanId: 1, date: 1, principalPaise: 1 } }).toArray(),
  ]);
  const now = new Date();
  const ops: AnyBulkWriteOperation<FundLoanDueDoc>[] = [];
  const calendar = live.some(isByDays) ? await mandalCalendar(org, session) : null;
  for (const loan of live) {
    const key = loan._id.toHexString();
    const byPeriod = new Map(existing.filter((d) => d.loanId.toHexString() === key).map((d) => [d.period, d]));
    const repaid = payments.filter((p) => p.loanId.toHexString() === key);
    /** principal still outstanding at the end of `asOf` (inclusive) */
    const outstandingAt = (asOf: Date) => (asOf < loan.date ? 0 : loan.principalPaise - repaid.filter((p) => p.date <= asOf).reduce((t, p) => t + p.principalPaise, 0));
    const byDays = isByDays(loan) ? calendar : null;
    // by days: the cycles that have ended (their interest is final), see upad-cycle.ts
    const upTo = byDays !== null ? lastDuePeriod(loan, byDays, today, repaid) : current;
    // a due beyond that (e.g. after a full repayment was reversed) goes until its cycle ends
    for (const d of byPeriod.values()) if (d.period > upTo && d.paidPaise === 0 && !d.waivedPaise) ops.push({ deleteOne: { filter: { _id: d._id, paidPaise: 0 } } });
    for (let p = loan.firstInterestMonth; p <= upTo; p = nextMonth(p)) {
      let basis: number;
      let interest: number;
      let part: { days: number; cycleDays: number } | null = null;
      if (byDays !== null) {
        const r = daysInterestFor(loan, byDays, p, repaid);
        basis = r.basisPaise;
        interest = r.interestPaise;
        if (r.days < r.cycleDays) part = { days: r.days, cycleDays: r.cycleDays };
      } else {
        basis = outstandingAt(lastOfMonth(prevMonth(p)));
        interest = rateInterest(basis, loan.monthlyRate);
      }
      const due = byPeriod.get(p);
      if (due?.waivedPaise) continue; // settled with a round-off: not worked out again
      if (!due) {
        if (interest <= 0) continue;
        // upsert + $setOnInsert: never overwrites a due created concurrently
        ops.push({
          updateOne: {
            filter: { organizationId: org._id, loanId: loan._id, period: p },
            update: { $setOnInsert: { _id: new ObjectId(), organizationId: org._id, loanId: loan._id, memberId: loan.memberId, period: p, dueDate: dueDateFor(org, p, byDays), principalBasisPaise: basis, ...(part ?? {}), monthlyRate: loan.monthlyRate, interestPaise: interest, paidPaise: 0, createdAt: now, updatedAt: now } },
            upsert: true,
          },
        });
      } else if (due.paidPaise === 0 && (due.interestPaise !== interest || due.principalBasisPaise !== basis || (due.days ?? null) !== (part?.days ?? null))) {
        if (interest <= 0) ops.push({ deleteOne: { filter: { _id: due._id, paidPaise: 0 } } });
        else ops.push({ updateOne: { filter: { _id: due._id, paidPaise: 0 }, update: part ? { $set: { principalBasisPaise: basis, interestPaise: interest, monthlyRate: loan.monthlyRate, ...part, updatedAt: now } } : { $set: { principalBasisPaise: basis, interestPaise: interest, monthlyRate: loan.monthlyRate, updatedAt: now }, $unset: { days: "", cycleDays: "" } } } });
      }
    }
  }
  if (ops.length === 0) return;
  let created = 0;
  try {
    created = (await c.fundLoanDues.bulkWrite(ops, { ordered: false, session })).upsertedCount;
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e; // a concurrent request created the same month first
  }
  // New interest fell due: members who paid ahead have it paid from their advance straight away.
  if (created > 0 && !session) {
    const { applyAdvancesFor } = await import("./upad-interest.service");
    await applyAdvancesFor(org, [...new Map(live.map((l) => [l.memberId.toHexString(), l.memberId])).values()]);
  }
}

async function refreshLoanDues(org: Pick<OrganizationDoc, "_id" | "settings">, loan: FundLoanDoc, session?: ClientSession) {
  await refreshDuesFor(org, [loan], session);
}

export async function refreshFundLoanDues(org: Pick<OrganizationDoc, "_id" | "settings">, loanId?: ObjectId) {
  const c = await cols();
  const loans = await c.fundLoans.find({ organizationId: org._id, status: "active", ...(loanId ? { _id: loanId } : {}) }).toArray();
  await refreshDuesFor(org, loans);
}

/* ------------------------------------------------------------------ give a loan */

export const GiveLoanSchema = z.object({
  memberId: z.string(),
  amount: money(),
  date: dateOnly,
  /** % per month; defaults to the Mandal setting */
  monthlyRate: rateString.optional(),
  /** first installment month (YYYY-MM) when the upad gets installments; default the month after it is given */
  installmentStartMonth: z.string().regex(MONTH, "Use YYYY-MM").optional(),
  note: optText(300),
  accountId: z.string().optional(),
  idempotencyKey,
});

/** `guarantor`: who stands for it, already checked (upad-guarantor.service). */
export async function giveFundLoan(ctx: OrgContext, input: z.infer<typeof GiveLoanSchema>, guarantor: FundLoanDoc["guarantor"] = null) {
  const c = await cols();
  const prior = await c.fundLoans.findOne({ organizationId: ctx.orgId, idempotencyKey: input.idempotencyKey });
  if (prior) return { loan: prior, duplicate: true };
  if (!ObjectId.isValid(input.memberId)) throw notFound("Member");
  const member = await c.members.findOne({ _id: new ObjectId(input.memberId), organizationId: ctx.orgId });
  if (!member) throw notFound("Member");
  if (member.status !== "active") throw badRequest("Only active members can take upad");
  const today = todayIn(ctx.org.settings.timezone);
  if (input.date > today) throw badRequest("Upad can't be dated in the future");
  const rate = input.monthlyRate ?? ctx.org.settings.fundLoans.defaultMonthlyRate;
  if (Number(rate) <= 0) throw badRequest("Enter the monthly interest rate");

  let accountId = input.accountId;
  if (!accountId) {
    const cash = await c.financialAccounts.findOne({ organizationId: ctx.orgId, type: "cash", isActive: true }, { sort: { createdAt: 1 } });
    if (!cash) throw badRequest("Create a cash account first");
    accountId = cash._id.toHexString();
  }
  try {
    const loan = await withTransaction(async (session) => {
      const account = await requireAccount(ctx.orgId, accountId!, session);
      const cashBal = await balanceOf(ctx.orgId, account._id, session);
      if (cashBal < input.amount) throw badRequest(`${account.name} has only ${formatMoney(cashBal, ctx.org.settings.currency)} — the Mandal can't give more cash than it holds`);
      const id = new ObjectId();
      const number = await fyNumber(ctx.org, "UPAD", input.date, session);
      // by days: interest from the cycle it is given in (the part cycle is charged for its days)
      const cal = ctx.org.settings.fundLoans.interestBy === "days" ? await mandalCalendar(ctx.org, session) : null;
      const monthAfter = nextMonth(monthOf(input.date));
      const firstInterestMonth = cal ? cal.periodOf(input.date) : monthAfter;
      const plan = makeInstallmentPlan(input.amount, ctx.org.settings.fundLoans.installments, checkStartMonth(input.installmentStartMonth ?? monthAfter, monthAfter));
      const txn = await postTransaction(
        {
          org: ctx.org,
          type: "fund_loan_given",
          date: input.date,
          description: `Upad ${number} to ${member.name} @ ${rate}% per month${plan ? `, returned in ${plan.count} monthly installments of ${formatMoney(plan.amountPaise, ctx.org.settings.currency)}` : ""}${input.note ? ` (${input.note})` : ""}`,
          lines: [
            { accountKey: FUND_LOANS, debitPaise: input.amount, memberId: member._id },
            { accountKey: faKey(account._id), creditPaise: input.amount },
          ],
          createdBy: ctx.user._id,
          memberId: member._id,
          sourceType: "fundLoan",
          sourceId: id,
        },
        session,
      );
      const now = new Date();
      const doc: FundLoanDoc = {
        _id: id,
        organizationId: ctx.orgId,
        number,
        memberId: member._id,
        principalPaise: input.amount,
        outstandingPaise: input.amount,
        monthlyRate: rate,
        date: input.date,
        firstInterestMonth,
        ...(cal ? { interestBy: "days" as const } : {}),
        installmentPlan: plan,
        accountId: account._id,
        note: input.note,
        ...(guarantor ? { guarantor } : {}),
        status: "active",
        closedAt: null,
        idempotencyKey: input.idempotencyKey,
        transactionId: txn._id,
        createdBy: ctx.user._id,
        createdAt: now,
        updatedAt: now,
      };
      await c.fundLoans.insertOne(doc, { session });
      await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "fundLoan.give", entityType: "fundLoan", entityId: id, after: { number, memberId: member._id, amountPaise: input.amount, monthlyRate: rate, installmentPlan: plan, ...(guarantor ? { guarantorId: guarantor.memberId } : {}) } }, session);
      return doc;
    });
    await refreshLoanDues(ctx.org, loan);
    await notifyMember(ctx.orgId, loan.memberId, {
      actorId: ctx.user._id,
      type: "fundLoan.given",
      copy: copy(
        "fundLoan.given",
        {
          amountPaise: loan.principalPaise,
          number: loan.number,
          rate: loan.monthlyRate,
          fromMonth: loan.firstInterestMonth,
          ...(loan.installmentPlan ? { installments: String(loan.installmentPlan.count), installmentPaise: loan.installmentPlan.amountPaise } : {}),
        },
        ctx.org.settings.currency,
      ),
      link: `/org/${ctx.orgId}/my`,
      dedupeKey: `fl:${loan._id}`,
    });
    // everyone else in the Mandal hears about it too — it's their money (the borrower got the message above)
    await notifyOrgMembers(
      ctx.orgId,
      {
        actorId: ctx.user._id,
        type: "fundLoan.announced",
        copy: copy("fundLoan.announced", { member: member.name, amountPaise: loan.principalPaise, availablePaise: await availableCashPaise(ctx.orgId) }, ctx.org.settings.currency),
        link: `/org/${ctx.orgId}`,
        dedupeKey: `fl-ann:${loan._id}`,
      },
      { exceptUserIds: [member.userId, ctx.user._id] },
    );
    return { loan, duplicate: false };
  } catch (e) {
    if (isDuplicateKeyError(e)) {
      const again = await c.fundLoans.findOne({ organizationId: ctx.orgId, idempotencyKey: input.idempotencyKey });
      if (again) return { loan: again, duplicate: true };
    }
    throw e;
  }
}

/* ------------------------------------------------------------------ installments on running upads */

export const StartInstallmentsSchema = z.object({
  count: z.number().int().min(2).max(60),
  /** first installment month (YYYY-MM); default next month */
  startMonth: z.string().regex(MONTH, "Use YYYY-MM").optional(),
});

/** The first installment month must be from `earliest` and within two years of it. */
function checkStartMonth(month: string, earliest: string) {
  if (month < earliest) throw badRequest(`Installments can start from ${earliest} at the earliest`);
  let limit = earliest;
  for (let k = 0; k < 24; k++) limit = nextMonth(limit);
  if (month > limit) throw badRequest("Installments must start within two years");
  return month;
}

/**
 * Put a running upad (given before installments were turned on) on fixed installments: what is
 * outstanding now, in `count` equal monthly installments from next month. Interest is unchanged.
 */
export async function startInstallments(ctx: OrgContext, loanId: ObjectId, input: z.infer<typeof StartInstallmentsSchema>) {
  const c = await cols();
  const loan = await c.fundLoans.findOne({ _id: loanId, organizationId: ctx.orgId });
  if (!loan) throw notFound("Upad");
  if (loan.status !== "active") throw badRequest(`This upad is ${loan.status}`);
  if (loan.installmentPlan) throw badRequest("This upad already has installments");
  // a running upad: from this month at the earliest (default next month)
  const thisMonth = monthOf(todayIn(ctx.org.settings.timezone));
  const firstMonth = checkStartMonth(input.startMonth ?? nextMonth(thisMonth), thisMonth);
  const plan = planForRunningUpad(loan, input.count, firstMonth);
  if (!plan) throw badRequest("Nothing of this upad is outstanding");
  const r = await c.fundLoans.updateOne(
    { _id: loanId, organizationId: ctx.orgId, status: "active", outstandingPaise: loan.outstandingPaise, $or: [{ installmentPlan: null }, { installmentPlan: { $exists: false } }] },
    { $set: { installmentPlan: plan, updatedAt: new Date() } },
  );
  if (r.modifiedCount !== 1) throw conflict("The upad changed — please try again");
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "fundLoan.installments.start", entityType: "fundLoan", entityId: loanId, after: { installmentPlan: plan } });
  return { ok: true, installmentPlan: plan };
}

/** Every running upad without installments → installments (the Mandal's count unless given), only upad above the Mandal's limit. */
export async function startInstallmentsForAll(ctx: OrgContext, input: Partial<z.infer<typeof StartInstallmentsSchema>>) {
  const c = await cols();
  const count = input.count ?? ctx.org.settings.fundLoans.installments.count;
  if (input.startMonth) checkStartMonth(input.startMonth, monthOf(todayIn(ctx.org.settings.timezone)));
  const minAmountPaise = ctx.org.settings.fundLoans.installments.minAmountPaise ?? 0;
  const loans = await c.fundLoans
    .find({ organizationId: ctx.orgId, status: "active", outstandingPaise: { $gt: 0 }, principalPaise: { $gt: minAmountPaise }, $or: [{ installmentPlan: null }, { installmentPlan: { $exists: false } }] })
    .toArray();
  let started = 0;
  for (const l of loans) {
    try {
      await startInstallments(ctx, l._id, { count, startMonth: input.startMonth });
      started++;
    } catch {
      // changed meanwhile: left as it is
    }
  }
  return { ok: true, started, count };
}

/** Take a running upad off installments (back to returning it any time). */
export async function stopInstallments(ctx: OrgContext, loanId: ObjectId) {
  const c = await cols();
  const loan = await c.fundLoans.findOne({ _id: loanId, organizationId: ctx.orgId });
  if (!loan) throw notFound("Upad");
  if (!loan.installmentPlan) throw badRequest("This upad has no installments");
  await c.fundLoans.updateOne({ _id: loanId, organizationId: ctx.orgId }, { $set: { installmentPlan: null, updatedAt: new Date() } });
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "fundLoan.installments.stop", entityType: "fundLoan", entityId: loanId, before: { installmentPlan: loan.installmentPlan } });
  return { ok: true };
}

/** Take every running upad off installments (back to returning it any time). Interest is not affected. */
export async function stopInstallmentsForAll(ctx: OrgContext) {
  const c = await cols();
  const loans = await c.fundLoans.find({ organizationId: ctx.orgId, status: "active", installmentPlan: { $ne: null, $exists: true } }, { projection: { _id: 1, installmentPlan: 1 } }).toArray();
  if (loans.length === 0) return { ok: true, stopped: 0 };
  await c.fundLoans.updateMany({ _id: { $in: loans.map((l) => l._id) }, organizationId: ctx.orgId }, { $set: { installmentPlan: null, updatedAt: new Date() } });
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "fundLoan.installments.stopAll", entityType: "organization", entityId: ctx.orgId, before: { loans: loans.map((l) => ({ _id: l._id, installmentPlan: l.installmentPlan })) } });
  return { ok: true, stopped: loans.length };
}

/* ------------------------------------------------------------------ interest shares */

/** Split `amount` by weight (largest remainder, so the parts add up exactly). */
export function splitByWeight(amount: number, weights: { id: string; w: number }[]): Map<string, number> {
  const out = new Map<string, number>();
  const total = weights.reduce((s, x) => s + x.w, 0);
  if (amount <= 0 || total <= 0) return out;
  const parts = weights.map((x) => {
    const exact = (BigInt(amount) * BigInt(x.w)) / BigInt(total);
    const rem = (BigInt(amount) * BigInt(x.w)) % BigInt(total);
    return { id: x.id, base: Number(exact), rem };
  });
  let left = amount - parts.reduce((s, p) => s + p.base, 0);
  parts.sort((a, b) => (a.rem === b.rem ? a.id.localeCompare(b.id) : a.rem > b.rem ? -1 : 1));
  for (const p of parts) {
    const extra = left > 0 ? 1 : 0;
    left -= extra;
    if (p.base + extra > 0) out.set(p.id, p.base + extra);
  }
  return out;
}

/** Whether a member has a part in the Mandal's savings: on a hapta, or with savings (not someone only on the list). */
export async function saversOf(orgId: ObjectId, session?: ClientSession) {
  const c = await cols();
  const on = new Set((await c.memberSchemeEnrollments.find({ organizationId: orgId, status: "active" }, { session, projection: { memberId: 1 } }).toArray()).map((e) => e.memberId.toHexString()));
  return (m: { _id: ObjectId; balancePaise?: number }) => (m.balancePaise ?? 0) > 0 || on.has(m._id.toHexString());
}

/**
 * Who gets what of an upad interest payment: by hapta shares, so every share earns the same
 * whatever order the day's entries are typed in (it was by savings at that minute, which gave
 * more to whoever's hapta was entered first). Only members who fully belong: someone who still
 * owes their joining amount gets a part once it's paid. Goes to the borrower if there is no one.
 */
export async function interestShares(orgId: ObjectId, amount: number, borrower: ObjectId, session: ClientSession) {
  const c = await cols();
  const members = await c.members.find({ organizationId: orgId, status: "active" }, { session, projection: { haptaShares: 1, joining: 1, balancePaise: 1 } }).toArray();
  const saves = await saversOf(orgId, session);
  const holders = members.filter((m) => m.joining?.status !== "due" && saves(m));
  let weights = (holders.length ? holders : members).map((m) => ({ id: m._id.toHexString(), w: m.haptaShares ?? 1 }));
  if (weights.length === 0) weights = [{ id: borrower.toHexString(), w: 1 }];
  return splitByWeight(amount, weights);
}

/* ------------------------------------------------------------------ receive interest / principal */

export const LoanPaymentSchema = z
  .object({
    interestAmount: money({ allowZero: true }).default(0),
    principalAmount: money({ allowZero: true }).default(0),
    /** round-off: the few rupees of interest let off, so what is received settles all that is due */
    waive: money({ allowZero: true }).optional(),
    date: dateOnly,
    note: optText(300),
    accountId: z.string().optional(),
    method: z.string().refine(isSupportedMethod, UNSUPPORTED_METHOD_MESSAGE).default("cash"),
    reference: optText(100),
    idempotencyKey,
    /** the person was told it looks already recorded, and says it is a second payment */
    confirmDuplicate: z.boolean().optional(),
  })
  .refine((v) => v.interestAmount > 0 || v.principalAmount > 0, { message: "Enter the interest and/or upad amount received", path: ["interestAmount"] });

/** Whose upad it is. */
export async function borrowerOf(ctx: OrgContext, loanId: ObjectId) {
  const loan = await (await cols()).fundLoans.findOne({ _id: loanId, organizationId: ctx.orgId }, { projection: { memberId: 1 } });
  if (!loan) throw notFound("Upad");
  return loan.memberId;
}

export async function receiveFundLoanPayment(ctx: OrgContext, loanId: ObjectId, input: z.infer<typeof LoanPaymentSchema>, guard?: SaveGuard) {
  const c = await cols();
  const prior = await c.fundLoanPayments.findOne({ organizationId: ctx.orgId, idempotencyKey: input.idempotencyKey });
  if (prior) {
    const interest = prior.interestPaise + (prior.advanceAddedPaise ?? 0);
    assertSameEntry(ctx, prior.loanId.equals(loanId) && interest === input.interestAmount && prior.principalPaise === input.principalAmount, interest + prior.principalPaise);
    return { payment: prior, duplicate: true };
  }
  const loan = await c.fundLoans.findOne({ _id: loanId, organizationId: ctx.orgId });
  if (!loan) throw notFound("Upad");
  if (loan.status !== "active") throw badRequest(`This upad is ${loan.status}`);
  const today = todayIn(ctx.org.settings.timezone);
  if (input.date > today) throw badRequest("A payment can't be dated in the future");
  if (input.date < loan.date) throw badRequest("A payment can't be dated before the upad was given");
  await refreshLoanDues(ctx.org, loan);
  const savings = ctx.org.settings.haptaTreatment === "member_savings";
  const member = await c.members.findOne({ _id: loan.memberId }, { projection: { name: 1 } });

  // paid by UPI → into the Mandal's UPI account unless another is chosen
  let accountId = input.accountId ?? (input.method === "upi" ? ctx.org.settings.upi.accountId?.toHexString() : undefined);
  if (!accountId) {
    const acc = await c.financialAccounts.findOne({ _id: loan.accountId, organizationId: ctx.orgId, isActive: true });
    const cash = acc ?? (await c.financialAccounts.findOne({ organizationId: ctx.orgId, type: "cash", isActive: true }, { sort: { createdAt: 1 } }));
    if (!cash) throw badRequest("Create a cash account first");
    accountId = cash._id.toHexString();
  }

  try {
    const payment = await withTransaction(async (session) => {
      if (guard) await guard(session);
      const account = await requireAccount(ctx.orgId, accountId!, session);
      const id = new ObjectId();

      // interest: oldest unpaid month first; paid beyond what's due → the member's upad advance
      const allocations: FundLoanPaymentDoc["allocations"] = [];
      let applied = input.interestAmount;
      let extra = 0;
      // interest brought forward that members' savings already include: not shared out again
      let credited = 0;
      if (input.interestAmount > 0) {
        const dues = await c.fundLoanDues.find({ organizationId: ctx.orgId, loanId: loan._id }, { session }).sort({ period: 1 }).toArray();
        const unpaid = dues.reduce((s, d) => s + d.interestPaise - d.paidPaise, 0);
        if (input.waive) checkWaive(input.waive, input.interestAmount, unpaid);
        if (input.interestAmount > unpaid) {
          const ahead = aheadLimit([loan]);
          if (ahead === 0) throw badRequest(unpaid === 0 ? "No interest is due on this upad right now" : `Only ${formatMoney(unpaid, ctx.org.settings.currency)} interest is due on this upad`);
          if (input.interestAmount > unpaid + ahead) throw badRequest(`That's more than the interest due plus a year ahead (${formatMoney(unpaid + ahead, ctx.org.settings.currency)}). Check the amount.`);
          applied = unpaid;
          extra = input.interestAmount - unpaid;
          await changeAdvance(ctx.orgId, loan.memberId, extra, session);
        }
        let left = applied;
        for (const d of dues) {
          if (left <= 0) break;
          const take = Math.min(left, d.interestPaise - d.paidPaise);
          if (take <= 0) continue;
          const r = await c.fundLoanDues.updateOne(
            { _id: d._id, $expr: { $lte: [{ $add: ["$paidPaise", take] }, "$interestPaise"] } },
            { $inc: { paidPaise: take }, $set: { updatedAt: new Date() } },
            { session },
          );
          if (r.modifiedCount !== 1) throw conflict("The interest due changed — please try again");
          allocations.push({ dueId: d._id, period: d.period, amountPaise: take });
          if (d.inSavings) credited += take;
          left -= take;
        }
      }
      const waivers = input.waive && input.interestAmount > 0 ? await waiveRest(ctx.orgId, [loan], input.waive, session) : [];
      const waivedPaise = waivers.reduce((s, w) => s + w.amountPaise, 0);
      const waivedText = waivedPaise ? `${formatMoney(waivedPaise, ctx.org.settings.currency)} waived` : "";
      const shared = applied - credited;

      // principal returned
      if (input.principalAmount > 0) {
        // the months whose interest this repayment lowers must not be paid yet (whole months: from
        // next month; by days: from the cycle the repayment falls in)
        const cal = isByDays(loan) ? await mandalCalendar(ctx.org, session) : null;
        const affected = cal ? { $gte: cal.periodOf(input.date) } : { $gt: monthOf(input.date) };
        const paidLater = await c.fundLoanDues.findOne({ organizationId: ctx.orgId, loanId: loan._id, period: affected, paidPaise: { $gt: 0 } }, { session });
        if (paidLater) {
          const from = cal ? `on ${formatIndianDate(cal.end(paidLater.period))} or later` : `in ${paidLater.period} or later`;
          throw badRequest(`Interest for ${paidLater.period} has already been paid on the old amount — record the upad repayment with a date ${from}`);
        }
        const r = await c.fundLoans.updateOne(
          { _id: loan._id, status: "active", outstandingPaise: { $gte: input.principalAmount } },
          { $inc: { outstandingPaise: -input.principalAmount }, $set: { updatedAt: new Date() } },
          { session },
        );
        if (r.modifiedCount !== 1) {
          const now = await c.fundLoans.findOne({ _id: loan._id }, { session, projection: { outstandingPaise: 1 } });
          throw badRequest(`Only ${formatMoney(now?.outstandingPaise ?? 0, ctx.org.settings.currency)} of the upad is outstanding`);
        }
      }

      // interest shares (only what was due: the advance isn't shared until it's used)
      const shareMap = savings && shared > 0 ? await interestShares(ctx.orgId, shared, loan.memberId, session) : new Map<string, number>();
      const number = loan.number;
      const periods = allocations.map((a) => a.period);
      const inWords = (ym: string) => monthLabel(new Date(`${ym}-01T00:00:00Z`));
      const periodText = periods.length ? (periods.length === 1 ? inWords(periods[0]) : `${inWords(periods[0])} to ${inWords(periods[periods.length - 1])}`) : "";
      const total = input.interestAmount + input.principalAmount;
      const lines = [
        { accountKey: faKey(account._id), debitPaise: total },
        ...(savings ? [...shareMap.entries()].map(([mid, amt]) => ({ accountKey: MEMBER_FUNDS, creditPaise: amt, memberId: new ObjectId(mid) })) : shared > 0 ? [{ accountKey: INCOME_KEYS.interest, creditPaise: shared }] : []),
        ...(credited > 0 ? [{ accountKey: OPENING_EQUITY, creditPaise: credited }] : []),
        ...(extra > 0 ? [{ accountKey: UPAD_ADVANCE, creditPaise: extra, memberId: loan.memberId }] : []),
        ...(input.principalAmount > 0 ? [{ accountKey: FUND_LOANS, creditPaise: input.principalAmount, memberId: loan.memberId }] : []),
      ];
      const txn = await postTransaction(
        {
          org: ctx.org,
          type: "fund_loan_payment",
          date: input.date,
          description: `${member?.name ?? "Member"} — upad ${number}: ${[applied ? `interest ${formatMoney(applied, ctx.org.settings.currency)}${periodText ? ` (${periodText})` : ""}` : "", extra ? `${formatMoney(extra, ctx.org.settings.currency)} kept as advance` : "", waivedText, input.principalAmount ? `upad returned ${formatMoney(input.principalAmount, ctx.org.settings.currency)}` : ""].filter(Boolean).join(", ")}`,
          lines,
          createdBy: ctx.user._id,
          memberId: loan.memberId,
          sourceType: "fundLoanPayment",
          sourceId: id,
          reason: input.note,
        },
        session,
      );
      const shares: FundLoanPaymentDoc["shares"] = [];
      for (const [mid, amt] of shareMap) {
        const { entry } = await postMemberEntry(
          {
            org: ctx.org,
            memberId: new ObjectId(mid),
            date: input.date,
            kind: "interest",
            creditPaise: amt,
            description: `Share of upad interest — ${number} (${member?.name ?? "member"})${periodText ? `, ${periodText}` : ""}`,
            sourceType: "fundLoanPayment",
            sourceId: id,
            transactionId: txn._id,
            dedupeKey: `flp:${id.toHexString()}:${mid}`,
            createdBy: ctx.user._id,
          },
          session,
        );
        shares.push({ memberId: new ObjectId(mid), amountPaise: amt, ledgerEntryId: entry._id });
      }
      const receipt = await issueReceipt(
        ctx.org,
        {
          sourceType: "fundLoanPayment",
          sourceId: id,
          memberId: loan.memberId,
          payerName: member?.name ?? "Member",
          amountPaise: total,
          date: input.date,
          method: input.method,
          reference: input.reference,
          lines: [
            ...(applied ? [{ description: `Upad ${number} interest${periodText ? ` — ${periodText}` : ""}${waivedText ? ` (${waivedText})` : ""}`, amountPaise: applied }] : []),
            ...(extra ? [{ description: "Advance for the next upad interest", amountPaise: extra }] : []),
            ...(input.principalAmount ? [{ description: `Upad ${number} amount returned`, amountPaise: input.principalAmount }] : []),
          ],
          issuedBy: ctx.user._id,
        },
        session,
      );
      const doc: FundLoanPaymentDoc = {
        _id: id,
        organizationId: ctx.orgId,
        loanId: loan._id,
        memberId: loan.memberId,
        date: input.date,
        interestPaise: applied,
        principalPaise: input.principalAmount,
        allocations,
        shares,
        accountId: account._id,
        note: input.note,
        status: "valid",
        receiptId: receipt._id,
        transactionId: txn._id,
        idempotencyKey: input.idempotencyKey,
        recordedBy: ctx.user._id,
        createdAt: new Date(),
        ...(extra ? { advanceAddedPaise: extra } : {}),
        ...(waivedPaise ? { waivedPaise, waivers } : {}),
      };
      await c.fundLoanPayments.insertOne(doc, { session });
      await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "fundLoan.payment", entityType: "fundLoan", entityId: loan._id, after: { paymentId: id, interestPaise: applied, advanceAddedPaise: extra, principalPaise: input.principalAmount, periods } }, session);
      await auditWaive(ctx.orgId, ctx.user._id, loan.memberId, id, waivers, session);
      return doc;
    });
    const fresh = (await c.fundLoans.findOne({ _id: loan._id }))!;
    await refreshLoanDues(ctx.org, fresh);
    await closeIfSettled(ctx.orgId, fresh);
    // the extra pays any interest due on the member's other upads
    if (payment.advanceAddedPaise) await applyUpadAdvance(ctx.org, loan.memberId);
    return { payment, duplicate: false };
  } catch (e) {
    if (isDuplicateKeyError(e)) {
      const again = await c.fundLoanPayments.findOne({ organizationId: ctx.orgId, idempotencyKey: input.idempotencyKey });
      if (again) return { payment: again, duplicate: true };
    }
    throw e;
  }
}

/** A loan is closed once the full amount is returned and no interest is left unpaid. */
export async function closeIfSettled(orgId: ObjectId, loan: FundLoanDoc) {
  if (loan.outstandingPaise > 0 || loan.status !== "active") return;
  const c = await cols();
  const unpaid = await c.fundLoanDues.findOne({ organizationId: orgId, loanId: loan._id, $expr: { $lt: ["$paidPaise", "$interestPaise"] } });
  if (unpaid) return;
  await c.fundLoans.updateOne({ _id: loan._id, status: "active", outstandingPaise: 0 }, { $set: { status: "closed", closedAt: new Date(), updatedAt: new Date() } });
}

/* ------------------------------------------------------------------ corrections */

/** Reverse the most recent payment on a loan (entered by mistake). */
export async function reverseFundLoanPayment(ctx: OrgContext, paymentId: ObjectId, reasonText: string) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const p = await c.fundLoanPayments.findOne({ _id: paymentId, organizationId: ctx.orgId });
  if (!p) throw notFound("Payment");
  // part of one payment for several upads (or paid from the advance): reversed as a whole
  if (p.groupId) return reverseInterestPayment(ctx, p.groupId, reasonText);
  const latest = await c.fundLoanPayments.findOne({ organizationId: ctx.orgId, loanId: p.loanId, status: "valid" }, { sort: { date: -1, createdAt: -1 } });
  if (p.status === "valid" && latest && !latest._id.equals(p._id)) throw badRequest("Only the latest payment on an upad can be reversed. Reverse the later payments first.");
  await withTransaction(async (session) => {
    const claimed = await c.fundLoanPayments.updateOne({ _id: p._id, status: "valid" }, { $set: { status: "reversed", reversalReason: reasonText } }, { session });
    if (claimed.modifiedCount !== 1) throw conflict("This payment is already reversed");
    if (p.advanceAddedPaise) {
      try {
        await changeAdvance(ctx.orgId, p.memberId, -p.advanceAddedPaise, session);
      } catch {
        throw badRequest("The advance from this payment has already been used for later interest — reverse that first.");
      }
    }
    const rev = await reverseTransaction(ctx.org, p.transactionId, reasonText, ctx.user._id, today, session);
    await undoWaivers(p.waivers, session);
    for (const a of p.allocations) {
      await c.fundLoanDues.updateOne({ _id: a.dueId }, { $inc: { paidPaise: -a.amountPaise }, $set: { updatedAt: new Date() } }, { session });
    }
    for (const s of p.shares) {
      await postMemberEntry(
        { org: ctx.org, memberId: s.memberId, date: today, kind: "interest", debitPaise: s.amountPaise, description: `Reversed upad interest share: ${reasonText}`, sourceType: "fundLoanPayment", sourceId: p._id, transactionId: rev._id, dedupeKey: `flp-rev:${p._id.toHexString()}:${s.memberId.toHexString()}`, reversalOf: s.ledgerEntryId, createdBy: ctx.user._id },
        session,
      );
    }
    if (p.principalPaise > 0 || p.interestPaise > 0) {
      await c.fundLoans.updateOne({ _id: p.loanId }, { $inc: { outstandingPaise: p.principalPaise }, $set: { status: "active", closedAt: null, updatedAt: new Date() } }, { session });
    }
    await c.fundLoanPayments.updateOne({ _id: p._id }, { $set: { reversalTransactionId: rev._id } }, { session });
    if (p.receiptId) await cancelReceiptFor(ctx.orgId, "fundLoanPayment", p._id, session);
    await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "fundLoan.payment.reverse", entityType: "fundLoan", entityId: p.loanId, reason: reasonText, after: { paymentId: p._id } }, session);
  });
  const loan = await c.fundLoans.findOne({ _id: p.loanId });
  if (loan) await refreshLoanDues(ctx.org, loan);
  return { ok: true };
}

/** Cancel a loan given by mistake (only while nothing has been paid on it). */
export async function cancelFundLoan(ctx: OrgContext, loanId: ObjectId, reasonText: string) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const loan = await c.fundLoans.findOne({ _id: loanId, organizationId: ctx.orgId });
  if (!loan) throw notFound("Upad");
  if (await c.fundLoanPayments.findOne({ organizationId: ctx.orgId, loanId, status: "valid" })) throw badRequest("Payments have been recorded on this upad — reverse them first");
  await withTransaction(async (session) => {
    const r = await c.fundLoans.updateOne({ _id: loanId, status: "active" }, { $set: { status: "cancelled", cancelReason: reasonText, updatedAt: new Date() } }, { session });
    if (r.modifiedCount !== 1) throw conflict(`This upad is already ${loan.status}`);
    await reverseTransaction(ctx.org, loan.transactionId, reasonText, ctx.user._id, today, session);
    await c.fundLoanDues.deleteMany({ organizationId: ctx.orgId, loanId, paidPaise: 0 }, { session });
    await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "fundLoan.cancel", entityType: "fundLoan", entityId: loanId, reason: reasonText }, session);
  });
  return { ok: true };
}

/* ------------------------------------------------------------------ correct a running upad */

export const EditLoanSchema = z
  .object({
    /** the right amount given */
    amount: money().optional(),
    /** the right % per month */
    monthlyRate: rateString.optional(),
    reason,
  })
  .refine((v) => v.amount !== undefined || v.monthlyRate !== undefined, "Enter the correct amount or interest rate");

/** A running upad's installments for a corrected amount: same count and months, the installment worked out again. */
function replan(plan: UpadInstallmentPlan, newPrincipalPaise: number, deltaPaise: number): UpadInstallmentPlan {
  const base = plan.basePaise !== undefined ? plan.basePaise + deltaPaise : newPrincipalPaise;
  const amountPaise = Math.ceil(base / plan.count / 100) * 100;
  return { ...plan, amountPaise, ...(plan.basePaise !== undefined ? { basePaise: base } : {}) };
}

/**
 * Correct the amount and / or interest rate of a running upad entered wrongly.
 *
 *  - Rate: every month's interest not yet paid is worked out again at the new rate. Months
 *    already paid (in full or in part) are kept as they were — reverse those payments first to
 *    have them worked out again.
 *  - Amount: the "upad given" entry is reversed and posted again for the right amount on the
 *    same date and from the same account (so the cash book is right from that day). What has
 *    been returned stays returned; the outstanding amount moves by the difference. Installments,
 *    if any, keep their count and months with the installment worked out again.
 */
export async function editFundLoan(ctx: OrgContext, loanId: ObjectId, input: z.infer<typeof EditLoanSchema>) {
  const c = await cols();
  const loan = await c.fundLoans.findOne({ _id: loanId, organizationId: ctx.orgId });
  if (!loan) throw notFound("Upad");
  if (loan.status !== "active") throw badRequest(`This upad is ${loan.status} — only a running upad can be changed`);
  const cur = ctx.org.settings.currency;
  const amount = input.amount ?? loan.principalPaise;
  const rate = input.monthlyRate ?? loan.monthlyRate;
  if (Number(rate) <= 0) throw badRequest("Enter the monthly interest rate");
  const amountChanged = amount !== loan.principalPaise;
  const rateChanged = Number(rate) !== Number(loan.monthlyRate);
  if (!amountChanged && !rateChanged) throw badRequest("Nothing changed — enter the correct amount or interest rate");
  const returned = loan.principalPaise - loan.outstandingPaise;
  if (amount <= returned) throw badRequest(`${formatMoney(returned, cur)} of this upad has already been returned — the amount must be more than that`);
  const delta = amount - loan.principalPaise;
  const member = await c.members.findOne({ _id: loan.memberId, organizationId: ctx.orgId }, { projection: { name: 1 } });

  const updated = await withTransaction(async (session) => {
    let transactionId = loan.transactionId;
    let plan = loan.installmentPlan ?? null;
    if (amountChanged) {
      const lines = await c.ledgerEntries.find({ transactionId: loan.transactionId, organizationId: ctx.orgId }, { session }).toArray();
      // where the money came from: the fund's cash / bank account (or opening balance for a brought-forward upad)
      const from = lines.find((l) => l.creditPaise > 0);
      if (!from) throw badRequest("This upad's entry can't be found — cancel it and give it again instead");
      if (delta > 0 && from.financialAccountId) {
        const account = await requireAccount(ctx.orgId, from.financialAccountId, session);
        const bal = await balanceOf(ctx.orgId, account._id, session);
        if (bal < delta) throw badRequest(`${account.name} has only ${formatMoney(bal, cur)} — the Mandal can't give ${formatMoney(delta, cur)} more than it holds`);
      }
      const why = `Upad ${loan.number} corrected: ${input.reason}`;
      await reverseTransaction(ctx.org, loan.transactionId, why, ctx.user._id, loan.date, session);
      const txn = await postTransaction(
        {
          org: ctx.org,
          type: "fund_loan_given",
          date: loan.date,
          description: `Upad ${loan.number} to ${member?.name ?? "member"} @ ${rate}% per month (corrected from ${formatMoney(loan.principalPaise, cur)})`,
          lines: [
            { accountKey: FUND_LOANS, debitPaise: amount, memberId: loan.memberId },
            { accountKey: from.accountKey, creditPaise: amount },
          ],
          createdBy: ctx.user._id,
          memberId: loan.memberId,
          sourceType: "fundLoan",
          sourceId: loan._id,
          reason: why,
        },
        session,
      );
      transactionId = txn._id;
      if (plan) plan = replan(plan, amount, delta);
    }
    const r = await c.fundLoans.updateOne(
      { _id: loanId, organizationId: ctx.orgId, status: "active", principalPaise: loan.principalPaise, outstandingPaise: loan.outstandingPaise, transactionId: loan.transactionId },
      { $set: { principalPaise: amount, outstandingPaise: loan.outstandingPaise + delta, monthlyRate: rate, installmentPlan: plan, transactionId, updatedAt: new Date() } },
      { session },
    );
    if (r.modifiedCount !== 1) throw conflict("The upad changed — please try again");
    await audit(
      {
        organizationId: ctx.orgId,
        actorId: ctx.user._id,
        action: "fundLoan.edit",
        entityType: "fundLoan",
        entityId: loanId,
        before: { amountPaise: loan.principalPaise, monthlyRate: loan.monthlyRate, installmentPlan: loan.installmentPlan ?? null },
        after: { amountPaise: amount, monthlyRate: rate, installmentPlan: plan },
        reason: input.reason,
      },
      session,
    );
    return { ...loan, principalPaise: amount, outstandingPaise: loan.outstandingPaise + delta, monthlyRate: rate, installmentPlan: plan, transactionId };
  });
  // unpaid months worked out again for the new amount / rate (paid months are left as they are)
  await refreshLoanDues(ctx.org, updated);
  await notifyMember(ctx.orgId, loan.memberId, {
    actorId: ctx.user._id,
    type: "fundLoan.edited",
    copy: copy("fundLoan.edited", { number: loan.number, amountPaise: amount, rate, reason: input.reason }, cur),
    link: `/org/${ctx.orgId}/my`,
    dedupeKey: `fl-edit:${loan._id}:${updated.transactionId}:${rate}`,
  });
  return { ok: true, loan: updated };
}

/* ------------------------------------------------------------------ queries */

/** Where the upad stands against its installments (no rows), as of today. */
function installmentNow(org: Pick<OrganizationDoc, "settings">, l: FundLoanDoc) {
  if (l.status !== "active" || !l.installmentPlan) return null;
  const today = todayIn(org.settings.timezone);
  const st = installmentStatus(l, { month: monthOf(today), today, dueDay: org.settings.fundLoans?.dueDay ?? 10 });
  if (!st) return null;
  const { rows: _rows, ...rest } = st;
  return rest;
}

type LoanSummary = Omit<FundLoanDoc, "guarantor"> & {
  /** who stands for it; agreedInApp false: put down by an admin */
  guarantor: { memberId: ObjectId; name: string; agreedInApp: boolean } | null;
  member: { _id: ObjectId; name: string; membershipNumber: string } | null;
  interestDuePaise: number;
  unpaidMonths: string[];
  interestPaidPaise: number;
  nextInterestPaise: number;
  /** by-days upads: the meeting the next interest is due at */
  nextDueDate?: Date;
  /** the borrower's upad advance (shared by all their upads) */
  memberAdvancePaise: number;
  /** compulsory installments (Mandals with fixed installments), null otherwise */
  installment: ReturnType<typeof installmentNow>;
};

async function summarize(org: Pick<OrganizationDoc, "_id" | "settings">, loans: FundLoanDoc[]): Promise<LoanSummary[]> {
  const c = await cols();
  const orgId = org._id;
  const ids = loans.map((l) => l._id);
  const byDaysIds = loans.filter((l) => isByDays(l) && l.status === "active").map((l) => l._id);
  const [dues, members, repayments] = await Promise.all([
    c.fundLoanDues.find({ organizationId: orgId, loanId: { $in: ids } }).sort({ period: 1 }).toArray(),
    c.members.find({ _id: { $in: loans.flatMap((l) => (l.guarantor ? [l.memberId, l.guarantor.memberId] : [l.memberId])) } }, { projection: { name: 1, membershipNumber: 1, upadAdvancePaise: 1 } }).toArray(),
    byDaysIds.length ? c.fundLoanPayments.find({ organizationId: orgId, loanId: { $in: byDaysIds }, status: "valid", principalPaise: { $gt: 0 } }, { projection: { loanId: 1, date: 1, principalPaise: 1 } }).toArray() : Promise.resolve([]),
  ]);
  const today = todayIn(org.settings.timezone);
  const cal = byDaysIds.length ? await mandalCalendar(org) : null;
  /** the interest that falls due next: by days, the cycle running today (a part cycle if given in it) */
  const nextInterest = (l: FundLoanDoc) => {
    if (l.status !== "active") return 0;
    if (!isByDays(l) || !cal) return rateInterest(l.outstandingPaise, l.monthlyRate);
    if (l.outstandingPaise === 0) return 0;
    return daysInterestFor(l, cal, cal.periodOf(today), repayments.filter((r) => r.loanId.equals(l._id))).interestPaise;
  };
  return loans.map((l) => {
    const m = members.find((x) => x._id.equals(l.memberId));
    const ld = dues.filter((d) => d.loanId.equals(l._id));
    const unpaid = ld.filter((d) => d.paidPaise < d.interestPaise);
    return {
      ...l,
      member: m ? { _id: m._id, name: m.name, membershipNumber: m.membershipNumber } : null,
      guarantor: l.guarantor ? { memberId: l.guarantor.memberId, name: members.find((x) => x._id.equals(l.guarantor!.memberId))?.name ?? "—", agreedInApp: !l.guarantor.by } : null,
      interestDuePaise: unpaid.reduce((s, d) => s + d.interestPaise - d.paidPaise, 0),
      unpaidMonths: unpaid.map((d) => d.period),
      interestPaidPaise: ld.reduce((s, d) => s + d.paidPaise, 0),
      nextInterestPaise: nextInterest(l),
      ...(cal && isByDays(l) && l.status === "active" ? { nextDueDate: cal.end(cal.periodOf(today)) } : {}),
      memberAdvancePaise: m?.upadAdvancePaise ?? 0,
      installment: installmentNow(org, l),
    };
  });
}

export const FundLoanListQuery = z.object({ status: z.enum(["active", "closed", "cancelled", "all"]).default("active"), memberId: z.string().optional() });

export async function listFundLoans(ctx: OrgContext, q: z.infer<typeof FundLoanListQuery>, restrictMemberId?: ObjectId) {
  const c = await cols();
  const filter: Record<string, unknown> = { organizationId: ctx.orgId };
  if (q.status !== "all") filter.status = q.status;
  if (restrictMemberId) filter.memberId = restrictMemberId;
  else if (q.memberId && ObjectId.isValid(q.memberId)) filter.memberId = new ObjectId(q.memberId);
  // the dues refresh only writes dues, so the loans can be read at the same time
  const [, loans] = await Promise.all([refreshFundLoanDues(ctx.org), c.fundLoans.find(filter).sort({ status: 1, date: -1 }).limit(500).toArray()]);
  const items = await summarize(ctx.org, loans);
  const active = items.filter((l) => l.status === "active");
  return {
    items,
    totals: {
      outstandingPaise: active.reduce((s, l) => s + l.outstandingPaise, 0),
      interestDuePaise: items.reduce((s, l) => s + l.interestDuePaise, 0),
      interestPaidPaise: items.reduce((s, l) => s + l.interestPaidPaise, 0),
      activeLoans: active.length,
      /** upad installments due now (Mandals with fixed installments) */
      installmentDuePaise: active.reduce((s, l) => s + (l.installment?.duePaise ?? 0), 0),
    },
    defaultMonthlyRate: ctx.org.settings.fundLoans.defaultMonthlyRate,
    installments: ctx.org.settings.fundLoans.installments,
    /** new upad interest by the day on the Mandal's cycle: its hapta due days by month; null = whole months */
    interestCycle: ctx.org.settings.fundLoans.interestBy === "days" ? (await mandalCalendar(ctx.org)).toJSON() : null,
  };
}

export async function getFundLoan(ctx: OrgContext, loanId: ObjectId, restrictMemberId?: ObjectId | null) {
  const c = await cols();
  const loan = await c.fundLoans.findOne({ _id: loanId, organizationId: ctx.orgId });
  if (!loan) throw notFound("Upad");
  if (restrictMemberId !== undefined && (!restrictMemberId || !loan.memberId.equals(restrictMemberId))) throw notFound("Upad");
  await refreshLoanDues(ctx.org, loan);
  const [summary] = await summarize(ctx.org, [loan]);
  const [dues, payments] = await Promise.all([
    c.fundLoanDues.find({ organizationId: ctx.orgId, loanId }).sort({ period: 1 }).toArray(),
    c.fundLoanPayments.find({ organizationId: ctx.orgId, loanId }, { projection: { shares: 0 } }).sort({ date: -1, createdAt: -1 }).toArray(),
  ]);
  const users = await c.users.find({ _id: { $in: payments.map((p) => p.recordedBy) } }, { projection: { name: 1 } }).toArray();
  const today = todayIn(ctx.org.settings.timezone);
  const installments = loan.installmentPlan ? installmentStatus(loan, { month: monthOf(today), today, dueDay: ctx.org.settings.fundLoans.dueDay }) : null;
  return {
    loan: summary,
    installments,
    dues: dues.map((d) => ({ ...d, unpaidPaise: d.interestPaise - d.paidPaise, status: d.paidPaise >= d.interestPaise ? "paid" : d.dueDate < today ? "overdue" : d.paidPaise > 0 ? "partially_paid" : "pending" })),
    payments: payments.map((p) => ({ ...p, recordedByName: users.find((u) => u._id.equals(p.recordedBy))?.name ?? null })),
  };
}

/**
 * Loan interest for a month (for the Monthly hapta screen): every loan with interest due for
 * the month, plus any interest still unpaid from earlier months.
 */
export async function fundLoanMonth(ctx: OrgContext, monthParam?: string) {
  const month = monthParam ?? monthOf(todayIn(ctx.org.settings.timezone));
  if (!MONTH.test(month)) throw badRequest("Use YYYY-MM");
  await refreshFundLoanDues(ctx.org);
  const c = await cols();
  const dues = await c.fundLoanDues.find({ organizationId: ctx.orgId, period: { $lte: month } }).toArray();
  const relevant = dues.filter((d) => d.period === month || d.paidPaise < d.interestPaise);
  const loanIds = [...new Set(relevant.map((d) => d.loanId.toHexString()))].map((x) => new ObjectId(x));
  const loans = await c.fundLoans.find({ _id: { $in: loanIds } }).toArray();
  const items = await summarize(ctx.org, loans);
  const today = todayIn(ctx.org.settings.timezone);
  // installments are judged by what had been returned by the end of the month shown
  const planned = loans.filter((l) => l.installmentPlan);
  const monthEnd = lastOfMonth(month);
  const returnedBy = new Map<string, number>();
  if (planned.length) {
    const ps = await c.fundLoanPayments.find({ organizationId: ctx.orgId, loanId: { $in: planned.map((l) => l._id) }, status: "valid", principalPaise: { $gt: 0 }, date: { $lte: monthEnd } }, { projection: { loanId: 1, principalPaise: 1 } }).toArray();
    for (const p of ps) returnedBy.set(p.loanId.toHexString(), (returnedBy.get(p.loanId.toHexString()) ?? 0) + p.principalPaise);
  }
  const rows = items
    .map((l) => {
      const ld = relevant.filter((d) => d.loanId.equals(l._id));
      const thisMonth = ld.find((d) => d.period === month) ?? null;
      const earlier = ld.filter((d) => d.period < month);
      const unpaidEarlier = earlier.reduce((s, d) => s + d.interestPaise - d.paidPaise, 0);
      const unpaidThis = thisMonth ? thisMonth.interestPaise - thisMonth.paidPaise : 0;
      return {
        loanId: l._id,
        number: l.number,
        member: l.member,
        memberId: l.memberId,
        outstandingPaise: l.outstandingPaise,
        monthlyRate: l.monthlyRate,
        thisMonth: thisMonth ? { period: thisMonth.period, principalBasisPaise: thisMonth.principalBasisPaise, interestPaise: thisMonth.interestPaise, paidPaise: thisMonth.paidPaise, dueDate: thisMonth.dueDate } : null,
        carriedForwardPaise: unpaidEarlier,
        carriedForwardMonths: earlier.map((d) => d.period),
        totalDuePaise: unpaidEarlier + unpaidThis,
        installment: (() => {
          if (!l.installmentPlan || l.status === "cancelled") return null;
          const st = installmentStatus(l, { month, today, dueDay: ctx.org.settings.fundLoans.dueDay, returnedPaise: returnedBy.get(l._id.toHexString()) ?? 0 });
          return st ? { count: st.count, amountPaise: st.amountPaise, thisMonthPaise: st.thisMonthPaise, overduePaise: st.overduePaise, duePaise: st.duePaise, sequence: st.rows.find((r) => r.period === month)?.sequence ?? null } : null;
        })(),
        status: unpaidEarlier + unpaidThis === 0 ? "paid" : thisMonth && thisMonth.paidPaise > 0 && unpaidEarlier === 0 ? "partially_paid" : (thisMonth ? thisMonth.dueDate < today : true) ? "overdue" : "pending",
      };
    })
    .sort((a, b) => (a.member?.name ?? "").localeCompare(b.member?.name ?? ""));
  return {
    month,
    rows,
    summary: {
      loans: rows.length,
      interestThisMonthPaise: rows.reduce((s, r) => s + (r.thisMonth?.interestPaise ?? 0), 0),
      collectedThisMonthPaise: rows.reduce((s, r) => s + (r.thisMonth?.paidPaise ?? 0), 0),
      totalDuePaise: rows.reduce((s, r) => s + r.totalDuePaise, 0),
      installmentDuePaise: rows.reduce((s, r) => s + (r.installment?.duePaise ?? 0), 0),
    },
  };
}

/** Upad installments due now per member (Mandals with fixed installments): memberId → paise, only members owing some. */
export async function installmentDueByMember(org: Pick<OrganizationDoc, "_id" | "settings">, memberIds?: ObjectId[]) {
  const c = await cols();
  const loans = await c.fundLoans
    .find({ organizationId: org._id, status: "active", installmentPlan: { $ne: null, $exists: true }, ...(memberIds ? { memberId: { $in: memberIds } } : {}) }, { projection: { memberId: 1, principalPaise: 1, outstandingPaise: 1, installmentPlan: 1, status: 1 } })
    .toArray();
  const out = new Map<string, number>();
  for (const l of loans) {
    const due = installmentNow(org, l as FundLoanDoc)?.duePaise ?? 0;
    if (due > 0) out.set(l.memberId.toHexString(), (out.get(l.memberId.toHexString()) ?? 0) + due);
  }
  return out;
}

/** For dashboards. */
export async function fundLoanTotals(org: Pick<OrganizationDoc, "_id" | "settings">, memberId?: ObjectId) {
  await refreshFundLoanDues(org);
  const c = await cols();
  const match: Record<string, unknown> = { organizationId: org._id };
  if (memberId) match.memberId = memberId;
  const [loans, dues, adv] = await Promise.all([
    c.fundLoans.find({ ...match, status: "active" }, { projection: { outstandingPaise: 1, monthlyRate: 1, number: 1, principalPaise: 1, installmentPlan: 1, status: 1 } }).toArray(),
    c.fundLoanDues.aggregate<{ t: number }>([{ $match: match }, { $group: { _id: null, t: { $sum: { $subtract: ["$interestPaise", "$paidPaise"] } } } }]).toArray(),
    c.members.aggregate<{ t: number }>([{ $match: { organizationId: org._id, ...(memberId ? { _id: memberId } : {}), upadAdvancePaise: { $gt: 0 } } }, { $group: { _id: null, t: { $sum: "$upadAdvancePaise" } } }]).toArray(),
  ]);
  return {
    activeLoans: loans.length,
    outstandingPaise: loans.reduce((s, l) => s + l.outstandingPaise, 0),
    /** a full month's interest on the upad out now (monthly rate × outstanding, per upad) */
    monthlyInterestPaise: loans.reduce((s, l) => s + rateInterest(l.outstandingPaise, l.monthlyRate), 0),
    interestDuePaise: dues[0]?.t ?? 0,
    /** upad interest members have paid ahead (owed to them until used) */
    advancePaise: adv[0]?.t ?? 0,
    /** upad installments due now (Mandals with fixed installments) */
    installmentDuePaise: loans.reduce((s, l) => s + (installmentNow(org, l as FundLoanDoc)?.duePaise ?? 0), 0),
  };
}
