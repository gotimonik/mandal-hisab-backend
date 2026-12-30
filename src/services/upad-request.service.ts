import { ObjectId } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { audit } from "@/lib/audit";
import { badRequest, conflict, forbidden, isDuplicateKeyError, notFound } from "@/lib/errors";
import { todayIn } from "@/lib/dates";
import type { OrgContext } from "@/lib/auth";
import type { UpadRequestDoc } from "@/types/models";
import { dateOnly, idempotencyKey, money, objectId, optText, rateString, reason } from "@/validators/common";
import { availableCashPaise } from "./account.service";
import { fundLoanTotals, giveFundLoan } from "./fund-loan.service";
import { notifyMember, notifyRoles } from "./notification.service";
import { copy } from "./notification-copy";
import { askGuarantor, guarantorToGive, namesOf, notifyGuarantorAsked } from "./upad-guarantor.service";
import { assertCanAsk, notePassed, pendingInOrder, upadQueue } from "./upad-queue.service";

/**
 * Members ask for upad from the app; an admin approves (which gives the upad) or rejects.
 * A request can be for more than the cash there is now: it waits in the queue (upad-queue.service)
 * until there is enough. The cash is checked when it is approved: the Mandal never lends more than
 * it holds.
 * One open request per member at a time.
 */

export { availableCashPaise };

export const UpadRequestSchema = z.object({
  amount: money(),
  purpose: optText(300),
  /** the member asked to stand guarantor (Mandals that use guarantors) */
  guarantorId: objectId.optional(),
  idempotencyKey,
});

function requireLinkedMember(ctx: OrgContext) {
  if (!ctx.membership.memberId) throw forbidden("Your login is not linked to a member record yet — ask the admin");
  return ctx.membership.memberId;
}

export async function requestUpad(ctx: OrgContext, input: z.infer<typeof UpadRequestSchema>) {
  const memberId = requireLinkedMember(ctx);
  if (!ctx.org.settings.fundLoans.allowMemberRequests) throw forbidden("This Mandal doesn't take upad requests in the app — speak to the admin");
  const c = await cols();
  const prior = await c.upadRequests.findOne({ organizationId: ctx.orgId, idempotencyKey: input.idempotencyKey });
  if (prior) return { request: prior, duplicate: true };
  const member = await c.members.findOne({ _id: memberId, organizationId: ctx.orgId }, { projection: { status: 1, name: 1 } });
  if (!member || member.status !== "active") throw forbidden("Only active members can request upad");
  const available = await assertCanAsk(ctx.org, input.amount);
  const guarantor = await askGuarantor(ctx.org, memberId, input.guarantorId ?? null);
  const now = new Date();
  const doc: UpadRequestDoc = {
    _id: new ObjectId(),
    organizationId: ctx.orgId,
    memberId,
    requestedBy: ctx.user._id,
    amountPaise: input.amount,
    purpose: input.purpose,
    guarantor,
    status: "pending",
    availableAtRequestPaise: available,
    decidedBy: null,
    decidedAt: null,
    loanId: null,
    idempotencyKey: input.idempotencyKey,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await c.upadRequests.insertOne(doc);
  } catch (e) {
    if (isDuplicateKeyError(e)) {
      const again = await c.upadRequests.findOne({ organizationId: ctx.orgId, idempotencyKey: input.idempotencyKey });
      if (again) return { request: again, duplicate: true };
      throw conflict("You already have an upad request waiting for approval");
    }
    throw e;
  }
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "upadRequest.create", entityType: "upadRequest", entityId: doc._id, after: { memberId, amountPaise: input.amount } });
  await notifyRoles(ctx.orgId, ["admin"], {
    actorId: ctx.user._id,
    type: "upadRequest.new",
    copy: copy("upadRequest.new", { member: member.name, amountPaise: input.amount, purpose: input.purpose ?? "" }, ctx.org.settings.currency),
    link: `/org/${ctx.orgId}/fund-loans`,
    dedupeKey: `upadreq:${doc._id}`,
  });
  if (guarantor) await notifyGuarantorAsked(ctx.org, doc, member.name, ctx.user._id);
  return { request: doc, duplicate: false };
}

export async function myUpadRequests(ctx: OrgContext) {
  const memberId = ctx.membership.memberId;
  const c = await cols();
  const [items, queue, upad] = await Promise.all([
    memberId ? c.upadRequests.find({ organizationId: ctx.orgId, memberId }).sort({ createdAt: -1 }).limit(50).toArray() : Promise.resolve([] as UpadRequestDoc[]),
    upadQueue(ctx.org),
    fundLoanTotals(ctx.org),
  ]);
  const available = queue.money.cashPaise;
  const names = await namesOf(ctx.orgId, items);
  // why "available" is less than the Mandal fund: upad already given out isn't cash in hand
  return {
    // their own place in the queue; nothing about who else is waiting
    items: items.map((r) => ({ ...r, guarantor: names(r), queue: queue.places.get(r._id.toHexString()) ?? null })),
    /** for someone about to ask: how many wait, for how much, and the money expected (if everyone pays on time) */
    waiting: { count: queue.list.length, askedPaise: queue.askedPaise, coming: queue.money.coming },
    availablePaise: available, upadOutPaise: upad.outstandingPaise, fundPaise: available + upad.outstandingPaise, allowRequests: ctx.org.settings.fundLoans.allowMemberRequests, guarantorMode: ctx.org.settings.fundLoans.guarantor ?? "off", linked: !!memberId,
  };
}

export async function cancelMyUpadRequest(ctx: OrgContext, id: ObjectId) {
  const memberId = requireLinkedMember(ctx);
  const c = await cols();
  const r = await c.upadRequests.updateOne({ _id: id, organizationId: ctx.orgId, memberId, status: "pending" }, { $set: { status: "cancelled", decidedAt: new Date(), updatedAt: new Date() } });
  if (r.modifiedCount !== 1) throw notFound("Pending request");
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "upadRequest.cancel", entityType: "upadRequest", entityId: id });
  return { ok: true };
}

export const UpadRequestListQuery = z.object({ status: z.enum(["pending", "approved", "rejected", "cancelled", "all"]).default("pending") });

export async function listUpadRequests(ctx: OrgContext, q: z.infer<typeof UpadRequestListQuery>) {
  const c = await cols();
  const filter: Record<string, unknown> = { organizationId: ctx.orgId };
  if (q.status !== "all") filter.status = q.status;
  const items = await c.upadRequests.find(filter).sort({ createdAt: -1 }).limit(200).toArray();
  const queue = await upadQueue(ctx.org);
  // the waiting ones in the order of the queue, before everything already decided
  const place = (i: UpadRequestDoc) => queue.places.get(i._id.toHexString()) ?? null;
  items.sort((a, b) => (place(a)?.place ?? Infinity) - (place(b)?.place ?? Infinity) || b.createdAt.getTime() - a.createdAt.getTime());
  const members = await c.members.find({ _id: { $in: items.map((i) => i.memberId) } }, { projection: { name: 1, membershipNumber: 1, balancePaise: 1 } }).toArray();
  const available = queue.money.cashPaise;
  const upad = await fundLoanTotals(ctx.org);
  const names = await namesOf(ctx.orgId, items, true);
  return {
    guarantorMode: ctx.org.settings.fundLoans.guarantor ?? "off",
    items: items.map((i) => ({ ...i, guarantor: names(i), member: members.find((m) => m._id.equals(i.memberId)) ?? null, queue: place(i), withinAvailable: i.amountPaise <= available })),
    availablePaise: available,
    upadOutPaise: upad.outstandingPaise,
    fundPaise: available + upad.outstandingPaise,
  };
}

export const ApproveUpadSchema = z.object({
  monthlyRate: rateString.optional(),
  date: dateOnly.optional(),
  accountId: z.string().optional(),
  /** needed when others asked earlier and are still waiting: why this one goes first (everyone can read it) */
  outOfTurnReason: reason.optional().or(z.literal("").transform(() => undefined)),
  /** first installment month (YYYY-MM), when the upad gets installments */
  installmentStartMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM").optional(),
});

/** Approve: gives the upad (same rules as "Give upad", incl. the cash check) and links it. */
export async function approveUpadRequest(ctx: OrgContext, id: ObjectId, input: z.infer<typeof ApproveUpadSchema>) {
  const c = await cols();
  const req = await c.upadRequests.findOne({ _id: id, organizationId: ctx.orgId });
  if (!req) throw notFound("Request");
  if (req.status !== "pending") throw conflict(`This request is already ${req.status}`);
  const queue = await pendingInOrder(ctx.orgId);
  const earlier = queue.slice(0, Math.max(0, queue.findIndex((r) => r._id.equals(id))));
  if (earlier.length > 0 && !input.outOfTurnReason) throw badRequest(`${earlier.length} ${earlier.length === 1 ? "member" : "members"} asked before this one. Say why this upad goes first`);
  const guarantor = await guarantorToGive(ctx, req);
  // claim it first so the member can't cancel it while the upad is being given
  const claimed = await c.upadRequests.updateOne({ _id: id, status: "pending" }, { $set: { status: "approved", decidedBy: ctx.user._id, decidedAt: new Date(), updatedAt: new Date() } });
  if (claimed.modifiedCount !== 1) throw conflict("This request was just changed — refresh and try again");
  try {
    const { loan } = await giveFundLoan(ctx, {
      memberId: req.memberId.toHexString(),
      amount: req.amountPaise,
      date: input.date ?? todayIn(ctx.org.settings.timezone),
      monthlyRate: input.monthlyRate,
      installmentStartMonth: input.installmentStartMonth,
      note: req.purpose ? `Requested: ${req.purpose}` : "Requested in the app",
      accountId: input.accountId,
      idempotencyKey: `upadreq:${id.toHexString()}`,
    }, guarantor);
    await c.upadRequests.updateOne({ _id: id }, { $set: { loanId: loan._id, updatedAt: new Date() } });
    await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "upadRequest.approve", entityType: "upadRequest", entityId: id, after: { loanId: loan._id, number: loan.number } });
    if (earlier.length > 0) {
      await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "upadRequest.outOfTurn", entityType: "upadRequest", entityId: id, after: { memberId: req.memberId, place: earlier.length + 1 }, reason: input.outOfTurnReason });
      await notePassed(ctx, earlier, input.outOfTurnReason!, id.toHexString());
    }
    return { ok: true, loanId: loan._id, number: loan.number };
  } catch (e) {
    // couldn't give it (e.g. not enough cash any more) → back to pending
    await c.upadRequests.updateOne({ _id: id, status: "approved", loanId: null }, { $set: { status: "pending", decidedBy: null, decidedAt: null, updatedAt: new Date() } });
    throw e;
  }
}

export async function rejectUpadRequest(ctx: OrgContext, id: ObjectId, reasonText: string) {
  const c = await cols();
  const req = await c.upadRequests.findOne({ _id: id, organizationId: ctx.orgId });
  if (!req) throw notFound("Request");
  const r = await c.upadRequests.updateOne({ _id: id, status: "pending" }, { $set: { status: "rejected", decisionReason: reasonText, decidedBy: ctx.user._id, decidedAt: new Date(), updatedAt: new Date() } });
  if (r.modifiedCount !== 1) throw conflict(`This request is already ${req.status}`);
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "upadRequest.reject", entityType: "upadRequest", entityId: id, reason: reasonText });
  await notifyMember(ctx.orgId, req.memberId, { actorId: ctx.user._id, type: "upadRequest.rejected", copy: copy("upadRequest.rejected", { amountPaise: req.amountPaise, reason: reasonText }, ctx.org.settings.currency), link: `/org/${ctx.orgId}/my`, dedupeKey: `upadreq-rej:${id}` });
  return { ok: true };
}
