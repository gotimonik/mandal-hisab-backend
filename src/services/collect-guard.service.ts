import { ObjectId, type ClientSession, type Filter } from "mongodb";
import { cols } from "@/lib/collections";
import { AppError, conflict } from "@/lib/errors";
import { formatMoney } from "@/lib/currency";
import { formatIndianDate, todayIn, utcAddDays } from "@/lib/dates";
import type { OrgContext } from "@/lib/auth";
import type { FundLoanPaymentDoc, PaymentDoc, PaymentKind } from "@/types/models";

/**
 * The same money entered twice, from any two screens.
 *
 * Money is collected on several screens (Collection day, Members, Monthly, Collections, a scheme,
 * Upad) and by several people. An idempotency key stops one form being saved twice, but not two
 * people — or one person on two screens — entering the same payment. The second entry would not
 * fail: hapta would quietly pay the months ahead and interest would become an advance. So every
 * screen asks here first, and a likely repeat is refused with DUPLICATE_SUSPECTED; the person can
 * then say it really is a second payment (confirmDuplicate).
 *
 * A repeat is suspected when, for the same member:
 *  - the same amount is already recorded for the same day; or
 *  - it is more than what is due now, and there is already a payment that day (whatever the
 *    amount), or one of the same amount in the last week; or
 *  - the member has reported that amount ("I have paid") and it is waiting to be verified.
 *
 * Run again inside the saving transaction, holding the member record, so two people saving at the
 * same moment can't both get through.
 */

const NEAR_DAYS = 7;

export interface Collecting {
  memberId: ObjectId;
  date: Date;
  /** this form's own key: its own entries (a retry) are never a repeat of themselves */
  key: string;
  payment?: { kind: PaymentKind; amountPaise: number; schemeId?: ObjectId | null; eventName?: string; /** collecting one particular month: only that month's payments count */ installmentId?: ObjectId };
  /** upad interest: for one upad, or for all the member's upads */
  interest?: { amountPaise: number; loanId?: ObjectId };
  /** upad returned; duePaise: the installment due now, when known */
  principal?: { amountPaise: number; loanId?: ObjectId; duePaise?: number };
  /** verifying what a member reported: the same amount near that day is enough to ask */
  verifying?: boolean;
}

interface Prior {
  amountPaise: number;
  date: Date;
  by: ObjectId;
}

const ownKey = (key: string, k: string) => k === key || k.startsWith(`${key}:`);
const sameDay = (a: Date, b: Date) => a.getTime() === b.getTime();
const near = (date: Date) => ({ $gte: utcAddDays(date, -NEAR_DAYS), $lte: utcAddDays(date, NEAR_DAYS) });

/** The earlier entry this one seems to repeat, if any. */
function repeated(x: Collecting, amountPaise: number, prior: Prior[], duePaise: number | null): Prior | null {
  const today = prior.filter((p) => sameDay(p.date, x.date));
  const same = prior.filter((p) => p.amountPaise === amountPaise);
  const exact = same.find((p) => sameDay(p.date, x.date));
  if (exact) return exact;
  // recorded in parts elsewhere, now entered as one amount
  if (today.length > 1 && today.reduce((s, p) => s + p.amountPaise, 0) === amountPaise) return { ...today[0], amountPaise };
  if (x.verifying && same.length) return same[0];
  if (duePaise !== null && amountPaise > duePaise) return today[0] ?? same[0] ?? null;
  return null;
}

async function refuse(ctx: OrgContext, x: Collecting, what: string, p: Prior): Promise<never> {
  const c = await cols();
  const [member, user] = await Promise.all([c.members.findOne({ _id: x.memberId }, { projection: { name: 1 } }), c.users.findOne({ _id: p.by }, { projection: { name: 1 } })]);
  throw new AppError(
    "CONFLICT",
    `Already recorded: ${formatMoney(p.amountPaise, ctx.org.settings.currency)} ${what} from ${member?.name ?? "this member"}, dated ${formatIndianDate(p.date)}, entered by ${user?.name ?? "someone"}. Record it again only if this is a second payment.`,
    { code: "DUPLICATE_SUSPECTED" },
  );
}

async function reported(ctx: OrgContext, x: Collecting, what: string, amountPaise: number): Promise<never> {
  const member = await (await cols()).members.findOne({ _id: x.memberId }, { projection: { name: 1 } });
  throw new AppError(
    "CONFLICT",
    `${member?.name ?? "This member"} has already reported paying ${formatMoney(amountPaise, ctx.org.settings.currency)} ${what}, waiting to be verified. Verify that one instead; record this only if it is a second payment.`,
    { code: "DUPLICATE_SUSPECTED" },
  );
}

async function checkPayment(ctx: OrgContext, x: Collecting, session?: ClientSession) {
  const c = await cols();
  const p = x.payment!;
  const filter: Filter<PaymentDoc> = { organizationId: ctx.orgId, memberId: x.memberId, kind: p.kind, status: { $in: ["verified", "pending"] }, $or: [{ date: near(x.date) }, { status: "pending", source: "member_request" }] };
  const docs = (await c.payments.find(filter, { session }).sort({ createdAt: -1 }).limit(200).toArray()).filter(
    (d) => !ownKey(x.key, d.idempotencyKey) && (p.kind !== "event" || (d.eventName ?? "") === (p.eventName ?? "")) && !(p.schemeId && d.schemeId && !d.schemeId.equals(p.schemeId)),
  );
  const what = p.kind === "hapta" ? "hapta" : "payment";
  if (!x.verifying && docs.some((d) => d.status === "pending" && d.source === "member_request" && d.amountPaise === p.amountPaise)) await reported(ctx, x, what, p.amountPaise);
  const prior = docs.filter((d) => !(d.status === "pending" && d.source === "member_request")).map((d) => ({ amountPaise: d.amountPaise, date: d.date, by: d.recordedBy, doc: d }));
  let hit: Prior | null;
  if (p.installmentId) {
    // months collected one by one: the same amount for another month is normal, unless someone else entered it
    hit = prior.find((d) => sameDay(d.date, x.date) && d.amountPaise === p.amountPaise && (d.doc.allocations.some((a) => a.installmentId.equals(p.installmentId!)) || !d.by.equals(ctx.user._id))) ?? null;
  } else {
    let due: number | null = null;
    if (p.kind === "hapta" && prior.length) {
      const today = todayIn(ctx.org.settings.timezone);
      const upTo = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0));
      const open = await c.installments
        .find({ organizationId: ctx.orgId, memberId: x.memberId, state: "active", dueDate: { $lte: upTo }, ...(p.schemeId ? { schemeId: p.schemeId } : {}) }, { session, projection: { amountPaise: 1, penaltyPaise: 1, paidPaise: 1, penaltyPaidPaise: 1 } })
        .toArray();
      due = open.reduce((s, i) => s + Math.max(0, i.amountPaise + i.penaltyPaise - i.paidPaise - i.penaltyPaidPaise), 0);
    }
    hit = repeated(x, p.amountPaise, prior, due);
  }
  if (hit) await refuse(ctx, x, what, hit);
}

/** Money received on the member's upads near this day (their advance being used isn't money received). */
async function upadPayments(ctx: OrgContext, x: Collecting, loanId: ObjectId | undefined, session?: ClientSession) {
  const c = await cols();
  const q = { organizationId: ctx.orgId, memberId: x.memberId, status: "valid" as const, date: near(x.date) };
  const docs = (await c.fundLoanPayments.find({ ...q, receiptId: { $ne: null }, ...(loanId ? { loanId } : {}) } as Filter<FundLoanPaymentDoc>, { session }).sort({ createdAt: -1 }).limit(200).toArray()).filter((d) => !ownKey(x.key, d.idempotencyKey));
  return { q, docs };
}

async function checkInterest(ctx: OrgContext, x: Collecting, session?: ClientSession) {
  const c = await cols();
  const { amountPaise, loanId } = x.interest!;
  const { q, docs } = await upadPayments(ctx, x, loanId, session);
  const groups = (await c.upadInterestPayments.find({ ...q, kind: "payment" }, { session }).sort({ createdAt: -1 }).limit(200).toArray()).filter((g) => !ownKey(x.key, g.idempotencyKey));
  const ofLoan = (d: FundLoanPaymentDoc): Prior => ({ amountPaise: d.interestPaise + (d.advanceAddedPaise ?? 0), date: d.date, by: d.recordedBy });
  const prior = (
    loanId
      ? docs.map(ofLoan)
      : // one payment for several upads counts once, by what was received
        [...groups.map((g) => ({ amountPaise: g.amountPaise, date: g.date, by: g.recordedBy })), ...docs.filter((d) => !d.groupId).map(ofLoan)]
  ).filter((d) => d.amountPaise > 0);

  if (!x.verifying) {
    const claims = await c.upadPaymentClaims.find({ organizationId: ctx.orgId, memberId: x.memberId, status: "pending", interestPaise: amountPaise }, { session }).toArray();
    // on one upad, a report for exactly that upad is closed with this payment (settleMatchingClaim)
    if (claims.some((k) => !loanId || !k.loanId)) await reported(ctx, x, "upad interest", amountPaise);
  }
  if (!prior.length) return;
  const loans = await c.fundLoans.find({ organizationId: ctx.orgId, memberId: x.memberId, status: "active", ...(loanId ? { _id: loanId } : {}) }, { session, projection: { _id: 1 } }).toArray();
  const dues = await c.fundLoanDues.find({ organizationId: ctx.orgId, loanId: { $in: loans.map((l) => l._id) } }, { session, projection: { interestPaise: 1, paidPaise: 1 } }).toArray();
  const advance = loanId ? 0 : ((await c.members.findOne({ _id: x.memberId }, { session, projection: { upadAdvancePaise: 1 } }))?.upadAdvancePaise ?? 0);
  const due = Math.max(0, dues.reduce((s, d) => s + d.interestPaise - d.paidPaise, 0) - advance);
  const hit = repeated(x, amountPaise, prior, due);
  if (hit) await refuse(ctx, x, "upad interest", hit);
}

async function checkPrincipal(ctx: OrgContext, x: Collecting, session?: ClientSession) {
  const c = await cols();
  const { amountPaise, loanId, duePaise } = x.principal!;
  const { docs } = await upadPayments(ctx, x, loanId, session);
  const prior = docs.filter((d) => d.principalPaise > 0).map((d) => ({ amountPaise: d.principalPaise, date: d.date, by: d.recordedBy }));
  if (!x.verifying) {
    const claims = await c.upadPaymentClaims.find({ organizationId: ctx.orgId, memberId: x.memberId, status: "pending", principalPaise: amountPaise }, { session }).toArray();
    if (claims.some(() => !loanId)) await reported(ctx, x, "upad returned", amountPaise);
  }
  const hit = repeated(x, amountPaise, prior, duePaise ?? null);
  if (hit) await refuse(ctx, x, "upad returned", hit);
}

/** Refuse a payment that looks like one already recorded (see above). */
export async function assertNotRepeated(ctx: OrgContext, x: Collecting, session?: ClientSession) {
  // inside the saving transaction: hold the member, so the same payment being saved elsewhere at
  // this moment finishes first and is seen here
  if (session) await (await cols()).members.updateOne({ _id: x.memberId, organizationId: ctx.orgId }, { $set: { updatedAt: new Date() } }, { session });
  if (x.payment && x.payment.amountPaise > 0) await checkPayment(ctx, x, session);
  if (x.interest && x.interest.amountPaise > 0) await checkInterest(ctx, x, session);
  if (x.principal && x.principal.amountPaise > 0) await checkPrincipal(ctx, x, session);
}

export type SaveGuard = (session: ClientSession) => Promise<void>;

/** The check to run inside the saving transaction; none when the person confirmed a second payment. */
export function guardFor(ctx: OrgContext, x: Collecting, confirmed: boolean | undefined): SaveGuard | undefined {
  return confirmed ? undefined : (session) => assertNotRepeated(ctx, x, session);
}

/**
 * A form saved once and sent again with something else in it (its key is the same): say so, rather
 * than answer "recorded" for an amount that wasn't.
 */
export function assertSameEntry(ctx: OrgContext, same: boolean, savedPaise: number) {
  if (!same) throw conflict(`${formatMoney(savedPaise, ctx.org.settings.currency)} from this form is already recorded. Close it and open it again to record another payment.`);
}
