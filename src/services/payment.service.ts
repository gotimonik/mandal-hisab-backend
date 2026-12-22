import { formatMoney } from "@/lib/currency";
import { assertMonthOpen } from "@/lib/month-lock";
import { ObjectId, type ClientSession } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { withTransaction } from "@/lib/db";
import { audit } from "@/lib/audit";
import { badRequest, conflict, forbidden, isDuplicateKeyError, notFound } from "@/lib/errors";
import { formatIndianDate, monthLabel, todayIn } from "@/lib/dates";
import type { OrgContext } from "@/lib/auth";
import type { OrganizationDoc, PaymentAllocation, PaymentDoc, PaymentKind } from "@/types/models";
import { dateOnly, idempotencyKey, money, optText, reason } from "@/validators/common";
import { postMemberEntry } from "./member-ledger.service";
import { INCOME_KEYS, MEMBER_FUNDS, OPENING_EQUITY, faKey, postTransaction, reverseTransaction, type LedgerLine } from "./ledger.service";
import { cancelReceiptFor, issueReceipt } from "./receipt.service";
import { requireAccount } from "./account.service";
import { notifyMember, notifyRoles } from "./notification.service";
import { copy } from "./notification-copy";
import { assertNotRepeated, assertSameEntry, type SaveGuard } from "./collect-guard.service";
import { assertUtrUnused, normalizeUtr, upiPayInfo } from "./upi.service";
import { assertMethodEnabled, UTR_PATTERN } from "@/lib/org-defaults";

export const RecordPaymentSchema = z
  .object({
    kind: z.enum(["hapta", "membership_fee", "event", "other_income"]).default("hapta"),
    memberId: z.string().optional().nullable(),
    payerName: optText(120),
    amount: money(),
    date: dateOnly,
    method: z.string().min(2).max(30),
    reference: optText(100),
    accountId: z.string(),
    schemeId: z.string().optional().nullable(),
    allocations: z
      .array(z.object({ installmentId: z.string(), amount: money({ allowZero: true }), penalty: money({ allowZero: true }).default(0) }))
      .max(200)
      .optional(),
    eventName: optText(120),
    notes: optText(500),
    idempotencyKey,
    /** the person was told it looks already recorded, and says it is a second payment */
    confirmDuplicate: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "hapta" && !v.memberId) ctx.addIssue({ code: "custom", path: ["memberId"], message: "Select the member" });
    if (v.kind !== "hapta" && !v.memberId && !v.payerName) ctx.addIssue({ code: "custom", path: ["payerName"], message: "Enter the payer name" });
  });

export const MemberPaymentRequestSchema = z.object({
  /** hapta = applied to the member's oldest dues; other = donation / event / anything else */
  purpose: z.enum(["hapta", "other"]).default("hapta"),
  amount: money(),
  date: dateOnly,
  method: z.string().min(2).max(30),
  reference: optText(100),
  schemeId: z.string().optional().nullable(),
  notes: optText(500),
  idempotencyKey,
  /** the hapta due is already paid, and the member says this is for the coming months */
  advance: z.boolean().optional(),
  /** told it is already reported or recorded, the member says it is another payment */
  confirmDuplicate: z.boolean().optional(),
});

export const VerifySchema = z.object({
  accountId: z.string().optional(),
  /** the person was told it looks already recorded, and says it is a second payment */
  confirmDuplicate: z.boolean().optional(),
});
export const ReverseSchema = z.object({ reason, mode: z.enum(["reversal", "refund"]).default("reversal") });

export const PaymentListQuery = z.object({
  status: z.enum(["pending", "verified", "rejected", "reversed"]).optional(),
  kind: z.enum(["hapta", "membership_fee", "event", "other_income"]).optional(),
  memberId: z.string().optional(),
  method: z.string().optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

const KIND_INCOME: Record<PaymentKind, string> = {
  hapta: INCOME_KEYS.hapta,
  membership_fee: INCOME_KEYS.membership_fee,
  event: INCOME_KEYS.event,
  other_income: INCOME_KEYS.other,
};

const KIND_LABEL: Record<PaymentKind, string> = {
  hapta: "Hapta",
  membership_fee: "Membership fee",
  event: "Event collection",
  other_income: "Other income",
};

/**
 * Oldest-first allocation of an amount across a member's open installments:
 * outstanding late fee first, then the installment amount. Future installments
 * may be paid in advance. Throws if the amount exceeds everything outstanding.
 */
export async function autoAllocate(
  orgId: ObjectId,
  memberId: ObjectId,
  amountPaise: number,
  schemeId?: ObjectId | null,
  session?: ClientSession,
  currency?: string,
): Promise<PaymentAllocation[]> {
  const c = await cols();
  const q: Record<string, unknown> = {
    organizationId: orgId,
    memberId,
    state: "active",
    $expr: { $lt: [{ $add: ["$paidPaise", "$penaltyPaidPaise"] }, { $add: ["$amountPaise", "$penaltyPaise"] }] },
  };
  if (schemeId) q.schemeId = schemeId;
  const open = await c.installments.find(q, { session }).sort({ dueDate: 1, sequence: 1 }).limit(500).toArray();
  let left = amountPaise;
  const out: PaymentAllocation[] = [];
  for (const i of open) {
    if (left <= 0) break;
    const pen = Math.min(left, i.penaltyPaise - i.penaltyPaidPaise);
    left -= pen;
    const amt = Math.min(left, i.amountPaise - i.paidPaise);
    left -= amt;
    if (pen > 0 || amt > 0) out.push({ installmentId: i._id, amountPaise: amt, penaltyPaise: pen });
  }
  if (left > 0) {
    const total = amountPaise - left;
    throw badRequest(`Amount exceeds the member's outstanding installments (${formatMoney(total, currency)}). Record the extra as a donation or other income.`);
  }
  return out;
}

async function resolveMember(orgId: ObjectId, memberId: string | null | undefined, session?: ClientSession) {
  if (!memberId) return null;
  if (!ObjectId.isValid(memberId)) throw badRequest("Invalid member");
  const c = await cols();
  const m = await c.members.findOne({ _id: new ObjectId(memberId), organizationId: orgId }, { session });
  if (!m) throw notFound("Member");
  return m;
}

function assertMethod(org: OrganizationDoc, method: string) {
  assertMethodEnabled(org, method);
}

/**
 * Staff entering a UPI payment: the reference is optional, but when it is a UTR it is stored in
 * its plain 12-digit form and must not already be in the books.
 */
async function staffUpiReference(orgId: ObjectId, method: string, reference: string | undefined) {
  if (method !== "upi" || !reference) return reference;
  const utr = reference.replace(/[\s-]/g, "");
  if (!UTR_PATTERN.test(utr)) return reference;
  await assertUtrUnused(orgId, utr);
  return utr;
}

/**
 * UPI money goes into the UPI account, never the cash box: a form left on its first account (cash)
 * with UPI picked would otherwise mix the two.
 */
async function receivingAccount(ctx: OrgContext, accountId: string, method: string) {
  const account = await requireAccount(ctx.orgId, accountId);
  const upi = ctx.org.settings.upi?.accountId;
  return method === "upi" && account.type === "cash" && upi ? requireAccount(ctx.orgId, upi) : account;
}

async function findByKey(orgId: ObjectId, key: string) {
  const c = await cols();
  return c.payments.findOne({ organizationId: orgId, idempotencyKey: key });
}

export async function recordPayment(ctx: OrgContext, input: z.infer<typeof RecordPaymentSchema>, guard?: SaveGuard) {
  assertMethod(ctx.org, input.method);
  assertMonthOpen(ctx.org, input.date);
  const existing = await findByKey(ctx.orgId, input.idempotencyKey);
  if (existing) {
    assertSameEntry(ctx, existing.amountPaise === input.amount && (existing.memberId?.toHexString() ?? null) === (input.memberId || null), existing.amountPaise);
    return { payment: existing, duplicate: true };
  }
  input = { ...input, reference: await staffUpiReference(ctx.orgId, input.method, input.reference) };

  const member = await resolveMember(ctx.orgId, input.memberId);
  if (member && member.status !== "active" && input.kind === "hapta") throw badRequest("Member is not active");
  const account = await receivingAccount(ctx, input.accountId, input.method);
  const schemeId = input.schemeId && ObjectId.isValid(input.schemeId) ? new ObjectId(input.schemeId) : null;

  let allocations: PaymentAllocation[] = [];
  if (input.kind === "hapta") {
    if (input.allocations?.length) {
      allocations = input.allocations
        .filter((a) => a.amount > 0 || a.penalty > 0)
        .map((a) => ({ installmentId: new ObjectId(a.installmentId), amountPaise: a.amount, penaltyPaise: a.penalty }));
      const sum = allocations.reduce((s, a) => s + a.amountPaise + a.penaltyPaise, 0);
      if (sum !== input.amount) throw badRequest("Allocations must add up exactly to the payment amount");
      const c = await cols();
      const n = await c.installments.countDocuments({ _id: { $in: allocations.map((a) => a.installmentId) }, organizationId: ctx.orgId, memberId: member!._id });
      if (n !== allocations.length) throw badRequest("Allocations must be this member's installments");
    } else {
      allocations = await autoAllocate(ctx.orgId, member!._id, input.amount, schemeId, undefined, ctx.org.settings.currency);
    }
  }

  const autoVerify = !ctx.org.settings.requirePaymentVerification || ctx.can("payments.verify");
  const now = new Date();
  const doc: PaymentDoc = {
    _id: new ObjectId(),
    organizationId: ctx.orgId,
    kind: input.kind,
    memberId: member?._id ?? null,
    payerName: member?.name ?? input.payerName,
    amountPaise: input.amount,
    date: input.date,
    method: input.method,
    reference: input.reference,
    accountId: account._id,
    schemeId,
    allocations,
    autoAllocated: input.kind === "hapta" && !input.allocations?.length,
    eventName: input.eventName,
    notes: input.notes,
    status: "pending",
    source: "staff",
    idempotencyKey: input.idempotencyKey,
    recordedBy: ctx.user._id,
    createdAt: now,
    updatedAt: now,
  };
  try {
    const payment = await withTransaction(async (session) => {
      if (guard) await guard(session);
      await cols().then((c) => c.payments.insertOne(doc, { session }));
      await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "payment.record", entityType: "payment", entityId: doc._id, after: { amountPaise: doc.amountPaise, kind: doc.kind, memberId: doc.memberId } }, session);
      if (autoVerify) return verifyInSession(ctx, doc._id, undefined, session);
      return doc;
    });
    if (payment.status === "verified") await afterVerify(ctx, payment);
    else
      await notifyRoles(ctx.orgId, ["admin"], {
        actorId: ctx.user._id,
        type: "payment.pending",
        copy: copy("payment.pending", { amountPaise: doc.amountPaise, payer: doc.payerName ?? "a member" }, ctx.org.settings.currency),
        link: `/org/${ctx.orgId}/collections?status=pending`,
        dedupeKey: `payment-pending:${doc._id}`,
      });
    return { payment, duplicate: false };
  } catch (e) {
    if (isDuplicateKeyError(e)) {
      const p = await findByKey(ctx.orgId, input.idempotencyKey);
      if (p) return { payment: p, duplicate: true };
    }
    throw e;
  }
}

/** Hapta a member owes up to the end of this month (one scheme, or all), by member id. */
async function haptaDueNow(ctx: OrgContext, memberIds: ObjectId[], schemeId?: ObjectId | null) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const monthEnd = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0));
  const open = await c.installments
    .find(
      { organizationId: ctx.orgId, memberId: { $in: memberIds }, state: "active", ...(schemeId ? { schemeId } : {}), $expr: { $lt: [{ $add: ["$paidPaise", "$penaltyPaidPaise"] }, { $add: ["$amountPaise", "$penaltyPaise"] }] } },
      { projection: { memberId: 1, schemeId: 1, dueDate: 1, periodLabel: 1, amountPaise: 1, penaltyPaise: 1, paidPaise: 1, penaltyPaidPaise: 1 } },
    )
    .sort({ dueDate: 1, sequence: 1 })
    .toArray();
  const paidIn = await c.installments
    .aggregate<{ _id: { m: ObjectId; s: ObjectId } }>([{ $match: { organizationId: ctx.orgId, memberId: { $in: memberIds }, paidPaise: { $gt: 0 } } }, { $group: { _id: { m: "$memberId", s: "$schemeId" } } }])
    .toArray();
  return (memberId: ObjectId, scheme?: ObjectId | null) => {
    const mine = open.filter((i) => i.memberId.equals(memberId) && (!scheme || i.schemeId.equals(scheme)));
    return {
      duePaise: mine.filter((i) => i.dueDate <= monthEnd).reduce((s, i) => s + i.amountPaise + i.penaltyPaise - i.paidPaise - i.penaltyPaidPaise, 0),
      /** the month a payment made now would go to */
      nextLabel: mine[0]?.periodLabel ?? null,
      /** some hapta was paid (nothing due in a scheme that hasn't begun isn't "already paid") */
      paidBefore: paidIn.some((x) => x._id.m.equals(memberId) && (!scheme || x._id.s.equals(scheme))),
    };
  };
}

/**
 * Before a member's report is saved: is this hapta already paid (an admin entered it), or already
 * reported? Then they are asked, so it doesn't sit in the pending list to be counted twice.
 * Returns whether it is hapta in advance.
 */
async function checkMemberReport(ctx: OrgContext, memberId: ObjectId, schemeId: ObjectId | null, input: z.infer<typeof MemberPaymentRequestSchema>): Promise<boolean> {
  const c = await cols();
  const ask = (message: string) => {
    throw conflict(message, { code: "DUPLICATE_SUSPECTED" });
  };
  const cur = ctx.org.settings.currency;
  const sameScheme = (s?: ObjectId | null) => !schemeId || !s || s.equals(schemeId);
  const { duePaise, paidBefore } = (await haptaDueNow(ctx, [memberId], schemeId))(memberId);
  if (input.confirmDuplicate) return duePaise === 0;
  const waiting = (await c.payments.find({ organizationId: ctx.orgId, memberId, kind: "hapta", status: "pending", source: "member_request" }).sort({ createdAt: -1 }).toArray()).filter((p) => sameScheme(p.schemeId));
  const again = waiting.find((p) => p.amountPaise === input.amount) ?? (duePaise > 0 && waiting.reduce((s, p) => s + p.amountPaise, 0) >= duePaise ? waiting[0] : undefined);
  if (again) ask(`You have already reported paying ${formatMoney(again.amountPaise, cur)} on ${formatIndianDate(again.date)}, and it is waiting to be verified. Send this only if it is another payment.`);
  if (duePaise === 0) {
    if (!input.advance && paidBefore) {
      const last = (await c.payments.find({ organizationId: ctx.orgId, memberId, kind: "hapta", status: "verified" }).sort({ date: -1, createdAt: -1 }).limit(20).toArray()).find((p) => sameScheme(p.schemeId));
      ask(`Your hapta up to ${monthLabel(todayIn(ctx.org.settings.timezone))} is already paid${last ? ` (${formatMoney(last.amountPaise, cur)} on ${formatIndianDate(last.date)})` : ""}. Send this only if you paid again, in advance for the coming months.`);
    }
    return true;
  }
  // still owes something, but this very payment is already entered
  await assertNotRepeated(ctx, { memberId, date: input.date, key: input.idempotencyKey, payment: { kind: "hapta", amountPaise: input.amount, schemeId }, verifying: true });
  return false;
}

/** A member submits "I have paid" information for staff verification. */
export async function submitMemberPaymentRequest(ctx: OrgContext, input: z.infer<typeof MemberPaymentRequestSchema>) {
  assertMethod(ctx.org, input.method);
  const memberId = ctx.membership.memberId;
  if (!memberId) throw forbidden("Your login is not linked to a member record yet. Please contact your Mandal admin.");
  const existing = await findByKey(ctx.orgId, input.idempotencyKey);
  if (existing) return { payment: existing, duplicate: true };
  // UPI: paid to the Mandal's UPI ID, so the UTR is needed to check it and the account is known
  let upiAccountId: ObjectId | null = null;
  if (input.method === "upi") {
    const info = await upiPayInfo(ctx.org);
    if (!info) throw badRequest("UPI is not set up for this Mandal");
    const utr = normalizeUtr(input.reference);
    await assertUtrUnused(ctx.orgId, utr);
    input = { ...input, reference: utr };
    upiAccountId = info.accountId;
  }
  const isHapta = input.purpose === "hapta";
  if (!isHapta && !input.notes) throw badRequest("Say what this payment is for");
  let schemeId: ObjectId | null = null;
  if (isHapta && input.schemeId) {
    if (!ObjectId.isValid(input.schemeId)) throw notFound("Scheme");
    schemeId = new ObjectId(input.schemeId);
    // only a scheme this member is actually in
    const inScheme = await (await cols()).installments.findOne({ organizationId: ctx.orgId, memberId, schemeId, state: "active" }, { projection: { _id: 1 } });
    if (!inScheme) throw notFound("Scheme");
  }
  const allocations = isHapta ? await autoAllocate(ctx.orgId, memberId, input.amount, schemeId, undefined, ctx.org.settings.currency) : [];
  const advance = isHapta && (await checkMemberReport(ctx, memberId, schemeId, input));
  const c = await cols();
  const member = await c.members.findOne({ _id: memberId, organizationId: ctx.orgId });
  const now = new Date();
  const doc: PaymentDoc = {
    _id: new ObjectId(),
    organizationId: ctx.orgId,
    kind: isHapta ? "hapta" : "other_income",
    memberId,
    payerName: member?.name,
    amountPaise: input.amount,
    date: input.date,
    method: input.method,
    reference: input.reference,
    accountId: upiAccountId,
    schemeId,
    allocations,
    autoAllocated: isHapta,
    notes: input.notes,
    status: "pending",
    source: "member_request",
    ...(advance ? { advance: true } : {}),
    idempotencyKey: input.idempotencyKey,
    recordedBy: ctx.user._id,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await c.payments.insertOne(doc);
  } catch (e) {
    if (isDuplicateKeyError(e)) return { payment: (await findByKey(ctx.orgId, input.idempotencyKey))!, duplicate: true };
    throw e;
  }
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "payment.member_request", entityType: "payment", entityId: doc._id, after: { amountPaise: doc.amountPaise } });
  await notifyRoles(ctx.orgId, ["admin", "manager"], {
    actorId: ctx.user._id,
    type: "payment.request",
    copy: copy("payment.request", { member: member?.name ?? "A member", amountPaise: doc.amountPaise, purpose: isHapta ? "hapta" : "other", note: input.notes ?? "", scheme: schemeId ? ((await c.haptaSchemes.findOne({ _id: schemeId }, { projection: { name: 1 } }))?.name ?? "") : "", method: doc.method }, ctx.org.settings.currency),
    link: `/org/${ctx.orgId}/collections?status=pending`,
    dedupeKey: `payment-request:${doc._id}`,
  });
  return { payment: doc, duplicate: false };
}

/**
 * Finalize a pending payment inside a transaction:
 *   pending → verified (exactly once), allocate to installments with overpayment guards,
 *   post the balanced ledger entry, issue the receipt.
 */
async function verifyInSession(ctx: OrgContext, paymentId: ObjectId, accountOverride: string | undefined, session: ClientSession): Promise<PaymentDoc> {
  const c = await cols();
  const p = await c.payments.findOne({ _id: paymentId, organizationId: ctx.orgId }, { session });
  if (!p) throw notFound("Payment");
  if (p.status !== "pending") throw conflict(`Payment is already ${p.status}`);
  const accountId = accountOverride ?? p.accountId?.toHexString();
  if (!accountId) throw badRequest("Choose the account that received this payment");
  const account = await requireAccount(ctx.orgId, accountId, session);
  const now = new Date();

  const claimed = await c.payments.updateOne(
    { _id: p._id, organizationId: ctx.orgId, status: "pending" },
    { $set: { status: "verified", verifiedBy: ctx.user._id, verifiedAt: now, accountId: account._id, updatedAt: now } },
    { session },
  );
  if (claimed.modifiedCount !== 1) throw conflict("Payment was already processed");

  // System allocations are recomputed against the latest balances inside the
  // transaction, so concurrent payments for the same member never double-allocate.
  if (p.autoAllocated && p.memberId) {
    p.allocations = await autoAllocate(ctx.orgId, p.memberId, p.amountPaise, p.schemeId, session, ctx.org.settings.currency);
    await c.payments.updateOne({ _id: p._id }, { $set: { allocations: p.allocations } }, { session });
  }

  for (const a of p.allocations) {
    const r = await c.installments.updateOne(
      {
        _id: a.installmentId,
        organizationId: ctx.orgId,
        memberId: p.memberId!,
        state: "active",
        $expr: {
          $and: [
            { $lte: [{ $add: ["$paidPaise", a.amountPaise] }, "$amountPaise"] },
            { $lte: [{ $add: ["$penaltyPaidPaise", a.penaltyPaise] }, "$penaltyPaise"] },
          ],
        },
      },
      {
        $inc: { paidPaise: a.amountPaise, penaltyPaidPaise: a.penaltyPaise },
        $set: { updatedAt: now },
        $push: { history: { at: now, by: ctx.user._id, action: "payment_applied", to: { paymentId: p._id, amountPaise: a.amountPaise, penaltyPaise: a.penaltyPaise } } },
      },
      { session },
    );
    if (r.modifiedCount !== 1) {
      throw conflict("This payment would overpay an installment (it may already have been paid). Please re-allocate.");
    }
  }

  // old hapta brought in from a paper hisab whose savings already include it: it only adds to cash
  const held =
    p.kind === "hapta" && p.allocations.length
      ? new Set((await c.installments.find({ _id: { $in: p.allocations.map((a) => a.installmentId) }, inSavings: true }, { session, projection: { _id: 1 } }).toArray()).map((i) => i._id.toHexString()))
      : new Set<string>();
  const isHeld = (a: { installmentId: ObjectId }) => held.has(a.installmentId.toHexString());
  const heldPaise = p.allocations.filter(isHeld).reduce((s, a) => s + a.amountPaise, 0);
  const principal = p.allocations.reduce((s, a) => s + a.amountPaise, 0) - heldPaise;
  const savings = p.kind === "hapta" && ctx.org.settings.haptaTreatment === "member_savings";
  const penalty = p.allocations.reduce((s, a) => s + a.penaltyPaise, 0);
  const lines: LedgerLine[] = [{ accountKey: faKey(account._id), debitPaise: p.amountPaise }];
  if (p.kind === "hapta") {
    // Member-savings Mandals: hapta belongs to the member (liability), not Mandal income.
    if (savings) for (const a of p.allocations) {
      if (a.amountPaise > 0 && !isHeld(a)) lines.push({ accountKey: MEMBER_FUNDS, creditPaise: a.amountPaise, memberId: p.memberId });
    }
    else if (principal > 0) lines.push({ accountKey: INCOME_KEYS.hapta, creditPaise: principal });
    if (heldPaise > 0) lines.push({ accountKey: OPENING_EQUITY, creditPaise: heldPaise });
    if (penalty > 0) lines.push({ accountKey: INCOME_KEYS.penalty, creditPaise: penalty });
  } else {
    lines.push({ accountKey: KIND_INCOME[p.kind], creditPaise: p.amountPaise });
  }
  const txn = await postTransaction(
    {
      org: ctx.org,
      type: p.kind === "hapta" ? "hapta_collection" : "other_income",
      date: p.date,
      description: `${KIND_LABEL[p.kind]} from ${p.payerName ?? "member"}${p.reference ? ` (ref ${p.reference})` : ""}`,
      lines,
      createdBy: ctx.user._id,
      memberId: p.memberId,
      eventName: p.eventName,
      sourceType: "payment",
      sourceId: p._id,
    },
    session,
  );

  const insts = p.allocations.length
    ? await c.installments.find({ _id: { $in: p.allocations.map((a) => a.installmentId) } }, { session, projection: { periodLabel: 1, schemeId: 1, dueDate: 1 } }).toArray()
    : [];
  const im = new Map(insts.map((i) => [i._id.toHexString(), i]));
  const receiptLines =
    p.kind === "hapta"
      ? p.allocations.flatMap((a) => {
          const label = im.get(a.installmentId.toHexString())?.periodLabel ?? "Installment";
          const out = [];
          if (a.amountPaise) out.push({ description: `Hapta — ${label}`, amountPaise: a.amountPaise });
          if (a.penaltyPaise) out.push({ description: `Late fee — ${label}`, amountPaise: a.penaltyPaise });
          return out;
        })
      : [{ description: `${KIND_LABEL[p.kind]}${p.eventName ? ` — ${p.eventName}` : ""}`, amountPaise: p.amountPaise }];
  const receipt = await issueReceipt(
    ctx.org,
    {
      sourceType: "payment",
      sourceId: p._id,
      memberId: p.memberId,
      payerName: p.payerName ?? "",
      amountPaise: p.amountPaise,
      date: p.date,
      method: p.method,
      reference: p.reference,
      lines: receiptLines,
      issuedBy: ctx.user._id,
    },
    session,
  );
  await c.payments.updateOne({ _id: p._id }, { $set: { transactionId: txn._id, receiptId: receipt._id } }, { session });
  if (savings) {
    for (const a of p.allocations) {
      if (a.amountPaise <= 0 || isHeld(a)) continue;
      const inst = im.get(a.installmentId.toHexString());
      const due = insts.find((i) => i._id.equals(a.installmentId)) as { dueDate?: Date } | undefined;
      await postMemberEntry(
        {
          org: ctx.org,
          memberId: p.memberId!,
          date: p.date,
          kind: "hapta",
          creditPaise: a.amountPaise,
          description: `Hapta — ${inst?.periodLabel ?? "installment"} (receipt ${receipt.receiptNumber})`,
          period: due?.dueDate ? due.dueDate.toISOString().slice(0, 7) : undefined,
          sourceType: "payment",
          sourceId: p._id,
          transactionId: txn._id,
          dedupeKey: `hapta:${p._id.toHexString()}:${a.installmentId.toHexString()}`,
          createdBy: ctx.user._id,
        },
        session,
      );
    }
  }
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "payment.verify", entityType: "payment", entityId: p._id, after: { transaction: txn.number, receipt: receipt.receiptNumber } }, session);
  return { ...p, status: "verified", verifiedBy: ctx.user._id, verifiedAt: now, accountId: account._id, transactionId: txn._id, receiptId: receipt._id };
}

async function afterVerify(ctx: OrgContext, p: PaymentDoc) {
  await notifyMember(ctx.orgId, p.memberId, {
    actorId: ctx.user._id,
    type: "payment.verified",
    copy: copy("payment.verified", { amountPaise: p.amountPaise }, ctx.org.settings.currency),
    link: p.receiptId ? `/org/${ctx.orgId}/receipts/${p.receiptId}` : `/org/${ctx.orgId}/my`,
    dedupeKey: `payment-verified:${p._id}`,
  });
}

export async function verifyPayment(ctx: OrgContext, id: ObjectId, input: z.infer<typeof VerifySchema>) {
  const p = await withTransaction(async (session) => {
    // what a member reported may have been entered by an admin too (the cash box at the meeting)
    if (!input.confirmDuplicate) {
      const doc = await (await cols()).payments.findOne({ _id: id, organizationId: ctx.orgId, status: "pending", source: "member_request" }, { session });
      if (doc?.memberId) await assertNotRepeated(ctx, { memberId: doc.memberId, date: doc.date, key: doc.idempotencyKey, payment: { kind: doc.kind, amountPaise: doc.amountPaise, schemeId: doc.schemeId, eventName: doc.eventName }, verifying: true }, session);
    }
    return verifyInSession(ctx, id, input.accountId, session);
  });
  await afterVerify(ctx, p);
  return p;
}

export async function rejectPayment(ctx: OrgContext, id: ObjectId, reasonText: string) {
  const c = await cols();
  const r = await c.payments.findOneAndUpdate(
    { _id: id, organizationId: ctx.orgId, status: "pending" },
    { $set: { status: "rejected", rejectedReason: reasonText, verifiedBy: ctx.user._id, updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!r) throw conflict("Only pending payments can be rejected");
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "payment.reject", entityType: "payment", entityId: id, reason: reasonText });
  await notifyMember(ctx.orgId, r.memberId, {
    actorId: ctx.user._id,
    type: "payment.rejected",
    copy: copy("payment.rejected", { amountPaise: r.amountPaise, reason: reasonText }, ctx.org.settings.currency),
    link: `/org/${ctx.orgId}/my`,
    dedupeKey: `payment-rejected:${id}`,
  });
  return r;
}

/**
 * Reverse (or refund) a verified payment. The original ledger entry stays; a mirror
 * entry is posted, installment paid amounts are reduced, and the receipt is cancelled.
 */
export async function reversePayment(ctx: OrgContext, id: ObjectId, input: z.infer<typeof ReverseSchema>) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const result = await withTransaction(async (session) => {
    const p = await c.payments.findOne({ _id: id, organizationId: ctx.orgId }, { session });
    if (!p) throw notFound("Payment");
    if (p.status !== "verified" || !p.transactionId) throw conflict("Only verified payments can be reversed");
    const now = new Date();
    const claimed = await c.payments.updateOne(
      { _id: id, status: "verified" },
      { $set: { status: "reversed", reversalReason: `${input.mode}: ${input.reason}`, updatedAt: now } },
      { session },
    );
    if (claimed.modifiedCount !== 1) throw conflict("Payment was already reversed");
    for (const a of p.allocations) {
      const r = await c.installments.updateOne(
        { _id: a.installmentId, organizationId: ctx.orgId, paidPaise: { $gte: a.amountPaise }, penaltyPaidPaise: { $gte: a.penaltyPaise } },
        {
          $inc: { paidPaise: -a.amountPaise, penaltyPaidPaise: -a.penaltyPaise },
          $set: { updatedAt: now },
          $push: { history: { at: now, by: ctx.user._id, action: "payment_reversed", from: { paymentId: p._id, amountPaise: a.amountPaise }, reason: input.reason } },
        },
        { session },
      );
      if (r.modifiedCount !== 1) throw conflict("Installment totals are inconsistent; reversal aborted");
    }
    const rev = await reverseTransaction(ctx.org, p.transactionId, `${input.mode}: ${input.reason}`, ctx.user._id, today, session);
    // Undo the member's savings credit(s) for this payment, if any (history kept: debit entries).
    const credits = await c.memberLedger.find({ organizationId: ctx.orgId, sourceType: "payment", sourceId: p._id, creditPaise: { $gt: 0 } }, { session }).toArray();
    for (const e of credits) {
      await postMemberEntry(
        { org: ctx.org, memberId: e.memberId, date: today, kind: e.kind, debitPaise: e.creditPaise, description: `Reversed: ${e.description} — ${input.reason}`, period: e.period, sourceType: "payment", sourceId: p._id, transactionId: rev._id, dedupeKey: `rev:${e._id.toHexString()}`, reversalOf: e._id, createdBy: ctx.user._id },
        session,
      );
    }
    await c.payments.updateOne({ _id: id }, { $set: { reversalTransactionId: rev._id } }, { session });
    await cancelReceiptFor(ctx.orgId, "payment", id, session);
    await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: `payment.${input.mode}`, entityType: "payment", entityId: id, before: { status: "verified" }, after: { status: "reversed", reversal: rev.number }, reason: input.reason }, session);
    return { ...p, status: "reversed" as const, reversalTransactionId: rev._id };
  });
  return result;
}

interface AlreadyPaid {
  /** the payment already entered; null when it was paid some other way (e.g. brought-in hisab) */
  payment: { amountPaise: number; date: Date; by: string | null } | null;
  /** nothing is due up to this month: verifying would pay this coming month in advance */
  advanceFor: string | null;
}

/** Reported hapta waiting to be verified that seems already paid: nothing is due any more, or the same payment is entered. */
async function alreadyPaidFor(ctx: OrgContext, items: PaymentDoc[]) {
  const out = new Map<string, AlreadyPaid>();
  const waiting = items.filter((p) => p.status === "pending" && p.source === "member_request" && p.kind === "hapta" && p.memberId);
  if (!waiting.length) return out;
  const c = await cols();
  const ids = waiting.map((p) => p.memberId!);
  const [due, paid] = await Promise.all([
    haptaDueNow(ctx, ids),
    c.payments.find({ organizationId: ctx.orgId, memberId: { $in: ids }, kind: "hapta", status: "verified" }, { projection: { memberId: 1, schemeId: 1, amountPaise: 1, date: 1, recordedBy: 1 } }).sort({ date: -1, createdAt: -1 }).limit(1000).toArray(),
  ]);
  const users = await c.users.find({ _id: { $in: paid.map((p) => p.recordedBy) } }, { projection: { name: 1 } }).toArray();
  for (const p of waiting) {
    const { duePaise, nextLabel, paidBefore } = due(p.memberId!, p.schemeId);
    const mine = paid.filter((x) => x.memberId!.equals(p.memberId!) && (!p.schemeId || !x.schemeId || x.schemeId.equals(p.schemeId)));
    const same = mine.find((x) => x.amountPaise === p.amountPaise && x.date.getTime() === p.date.getTime());
    if (!same && (duePaise > 0 || !paidBefore)) continue;
    const hit = same ?? mine[0];
    out.set(p._id.toHexString(), { payment: hit ? { amountPaise: hit.amountPaise, date: hit.date, by: users.find((u) => u._id.equals(hit.recordedBy))?.name ?? null } : null, advanceFor: duePaise === 0 ? nextLabel : null });
  }
  return out;
}

export async function listPayments(ctx: OrgContext, q: z.infer<typeof PaymentListQuery>, restrictMemberId?: ObjectId) {
  const c = await cols();
  const filter: Record<string, unknown> = { organizationId: ctx.orgId };
  if (q.status) filter.status = q.status;
  if (q.kind) filter.kind = q.kind;
  if (q.method) filter.method = q.method;
  if (restrictMemberId) filter.memberId = restrictMemberId;
  else if (q.memberId && ObjectId.isValid(q.memberId)) filter.memberId = new ObjectId(q.memberId);
  const d: Record<string, Date> = {};
  if (q.from) d.$gte = q.from;
  if (q.to) d.$lte = q.to;
  if (Object.keys(d).length) filter.date = d;
  const [items, total, sum] = await Promise.all([
    c.payments.find(filter).sort({ date: -1, _id: -1 }).skip((q.page - 1) * q.pageSize).limit(q.pageSize).toArray(),
    c.payments.countDocuments(filter),
    c.payments.aggregate<{ t: number }>([{ $match: filter }, { $group: { _id: null, t: { $sum: "$amountPaise" } } }]).toArray(),
  ]);
  const accounts = await c.financialAccounts.find({ organizationId: ctx.orgId }, { projection: { name: 1 } }).toArray();
  const am = new Map(accounts.map((a) => [a._id.toHexString(), a.name]));
  const already = restrictMemberId ? new Map<string, AlreadyPaid>() : await alreadyPaidFor(ctx, items);
  return {
    items: items.map((p) => ({ ...p, accountName: p.accountId ? am.get(p.accountId.toHexString()) ?? null : null, alreadyPaid: already.get(p._id.toHexString()) ?? null })),
    total,
    totalAmountPaise: sum[0]?.t ?? 0,
    page: q.page,
    pageSize: q.pageSize,
  };
}

export async function getPayment(ctx: OrgContext, id: ObjectId, restrictMemberId?: ObjectId) {
  const c = await cols();
  const p = await c.payments.findOne({ _id: id, organizationId: ctx.orgId });
  if (!p || (restrictMemberId && !p.memberId?.equals(restrictMemberId))) throw notFound("Payment");
  const insts = await c.installments
    .find({ _id: { $in: p.allocations.map((a) => a.installmentId) } }, { projection: { periodLabel: 1, dueDate: 1, amountPaise: 1, paidPaise: 1, schemeId: 1 } })
    .toArray();
  return { payment: p, installments: insts };
}
