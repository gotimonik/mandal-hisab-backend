import type { ObjectId } from "mongodb";
import { z } from "zod";
import { audit } from "@/lib/audit";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { badRequest, conflict, forbidden, notFound } from "@/lib/errors";
import type { FundLoanDoc, OrganizationDoc, UpadGuarantorAsk, UpadRequestDoc } from "@/types/models";
import { objectId } from "@/validators/common";
import { GiveLoanSchema, giveFundLoan } from "./fund-loan.service";
import { copy } from "./notification-copy";
import { notifyMember, notifyRoles } from "./notification.service";

/**
 * Upad guarantor: another member who stands behind someone's upad. The Mandal chooses
 * (settings.fundLoans.guarantor): not used, may be named, or must have agreed before upad is given.
 *
 * The member asking names someone; that person agrees or says no in the app (the admin notes the
 * answer of someone without a login). They can change their answer until the upad is given. It is
 * a record of who gave their word: no money ever moves from the guarantor by itself.
 *
 * The guarantor sees what is left of that upad until it is returned; the member is told so.
 */

type Org = Pick<OrganizationDoc, "_id" | "settings">;
export const modeOf = (org: Org) => org.settings.fundLoans.guarantor ?? "off";

export const NameSchema = z.object({ memberId: objectId });
export const LoanGuarantorSchema = z.object({ memberId: objectId.nullable() });
export const AnswerSchema = z.object({ agree: z.boolean() });
export const GiveWithGuarantorSchema = GiveLoanSchema.extend({ guarantorId: objectId.optional() });

/** An active member of this Mandal, other than the one taking the upad. */
async function candidate(orgId: ObjectId, forMember: ObjectId, id: ObjectId) {
  if (id.equals(forMember)) throw badRequest("A member can't stand guarantor for their own upad");
  const m = await (await cols()).members.findOne({ _id: id, organizationId: orgId, status: "active" }, { projection: { name: 1 } });
  if (!m) throw badRequest("Pick an active member as guarantor");
  return m;
}
const hasLogin = async (orgId: ObjectId, memberId: ObjectId) => !!(await (await cols()).organizationMemberships.findOne({ organizationId: orgId, memberId, status: "active" }, { projection: { _id: 1 } }));
const nameOf = async (orgId: ObjectId, id: ObjectId) => (await (await cols()).members.findOne({ _id: id, organizationId: orgId }, { projection: { name: 1 } }))?.name ?? "—";

/** The guarantor named with a new request, checked; null when none is needed or named. */
export async function askGuarantor(org: Org, forMember: ObjectId, id: ObjectId | null): Promise<UpadGuarantorAsk | null> {
  const mode = modeOf(org);
  if (mode === "off") return null;
  if (!id) {
    if (mode === "required") throw badRequest("Choose who stands guarantor for you");
    return null;
  }
  await candidate(org._id, forMember, id);
  return { memberId: id, status: "asked", askedAt: new Date() };
}

export async function notifyGuarantorAsked(org: Org, r: UpadRequestDoc, member: string, actorId: ObjectId) {
  if (!r.guarantor) return;
  await notifyMember(org._id, r.guarantor.memberId, {
    actorId,
    type: "upadGuarantor.asked",
    copy: copy("upadGuarantor.asked", { member, amountPaise: r.amountPaise, purpose: r.purpose ?? "" }, org.settings.currency),
    link: `/org/${org._id}/my/upad`,
    dedupeKey: `guar-ask:${r._id}:${r.guarantor.memberId}`,
  });
}

/** Tell the member asking (and, once agreed, the admins who were waiting for it). */
async function tellAnswer(ctx: OrgContext, r: UpadRequestDoc, agreed: boolean, guarantorId: ObjectId) {
  const [guarantor, member] = await Promise.all([nameOf(ctx.orgId, guarantorId), nameOf(ctx.orgId, r.memberId)]);
  const key = agreed ? "upadGuarantor.agreed" : "upadGuarantor.declined";
  const n = { actorId: ctx.user._id, type: key, copy: copy(key, { guarantor, member, amountPaise: r.amountPaise }, ctx.org.settings.currency), dedupeKey: `guar-ans:${r._id}:${guarantorId}:${agreed ? 1 : 0}` };
  await notifyMember(ctx.orgId, r.memberId, { ...n, link: `/org/${ctx.orgId}/my/upad` });
  if (agreed) await notifyRoles(ctx.orgId, ["admin"], { ...n, link: `/org/${ctx.orgId}/fund-loans`, dedupeKey: `${n.dedupeKey}:admins` });
}

/** Names of the guarantors on these requests. `staff`: also whether an admin can note the answer for them (no login). */
export async function namesOf(orgId: ObjectId, items: UpadRequestDoc[], staff = false) {
  const ids = items.flatMap((r) => (r.guarantor ? [r.guarantor.memberId] : []));
  if (!ids.length) return () => null;
  const c = await cols();
  const [members, logins] = await Promise.all([
    c.members.find({ organizationId: orgId, _id: { $in: ids } }, { projection: { name: 1 } }).toArray(),
    staff ? c.organizationMemberships.find({ organizationId: orgId, memberId: { $in: ids }, status: "active" }, { projection: { memberId: 1 } }).toArray() : [],
  ]);
  const name = new Map(members.map((m) => [m._id.toHexString(), m.name]));
  const uses = new Set(logins.map((l) => String(l.memberId)));
  return (r: UpadRequestDoc) => {
    if (!r.guarantor) return null;
    const id = r.guarantor.memberId.toHexString();
    return { memberId: id, name: name.get(id) ?? "—", status: r.guarantor.status, noted: !!r.guarantor.notedBy, ...(staff ? { usesApp: uses.has(id) } : {}) };
  };
}

/** Whom a member can ask: the other active members, by name only. */
export async function guarantorChoices(ctx: OrgContext) {
  const mode = modeOf(ctx.org);
  const me = ctx.membership.memberId;
  if (mode === "off" || !me) return { mode, members: [] };
  const members = await (await cols()).members.find({ organizationId: ctx.orgId, status: "active", _id: { $ne: me } }, { projection: { name: 1 } }).sort({ name: 1 }).toArray();
  return { mode, members: members.map((m) => ({ _id: m._id, name: m.name })) };
}

/** What this member is asked to stand for, and the upads they stand guarantor for now. */
export async function myGuarantees(ctx: OrgContext) {
  const me = ctx.membership.memberId;
  if (!me) return { asks: [], active: [] };
  const c = await cols();
  const [reqs, loans] = await Promise.all([
    c.upadRequests.find({ organizationId: ctx.orgId, status: "pending", "guarantor.memberId": me }).sort({ createdAt: 1 }).toArray(),
    c.fundLoans.find({ organizationId: ctx.orgId, status: "active", "guarantor.memberId": me }, { projection: { memberId: 1, principalPaise: 1, outstandingPaise: 1, date: 1 } }).sort({ date: 1 }).toArray(),
  ]);
  const people = await c.members.find({ organizationId: ctx.orgId, _id: { $in: [...reqs, ...loans].map((x) => x.memberId) } }, { projection: { name: 1 } }).toArray();
  const name = (id: ObjectId) => people.find((p) => p._id.equals(id))?.name ?? "—";
  return {
    asks: reqs.map((r) => ({ _id: r._id, name: name(r.memberId), amountPaise: r.amountPaise, purpose: r.purpose ?? null, status: r.guarantor!.status, askedAt: r.guarantor!.askedAt })),
    active: loans.map((l) => ({ _id: l._id, name: name(l.memberId), principalPaise: l.principalPaise, outstandingPaise: l.outstandingPaise, date: l.date })),
  };
}

/** The guarantor agrees or says no; they can change their mind until the upad is given. */
export async function answerGuarantee(ctx: OrgContext, id: ObjectId, input: z.infer<typeof AnswerSchema>) {
  const me = ctx.membership.memberId;
  if (!me) throw forbidden("Your login is not linked to a member record yet — ask the admin");
  const c = await cols();
  if (input.agree) await activeSelf(ctx, me);
  const status = input.agree ? ("agreed" as const) : ("declined" as const);
  const before = await c.upadRequests.findOneAndUpdate(
    { _id: id, organizationId: ctx.orgId, status: "pending", "guarantor.memberId": me },
    { $set: { "guarantor.status": status, "guarantor.answeredAt": new Date(), updatedAt: new Date() } },
    { returnDocument: "before" },
  );
  if (!before) throw notFound("Request");
  if (before.guarantor!.status === status) return { ok: true };
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: input.agree ? "upadGuarantor.agree" : "upadGuarantor.decline", entityType: "upadRequest", entityId: id, after: { guarantorId: me, memberId: before.memberId, amountPaise: before.amountPaise } });
  await tellAnswer(ctx, before, input.agree, me);
  return { ok: true };
}
async function activeSelf(ctx: OrgContext, me: ObjectId) {
  if (!(await (await cols()).members.findOne({ _id: me, organizationId: ctx.orgId, status: "active" }, { projection: { _id: 1 } }))) throw forbidden("Only active members can stand guarantor");
}

/** Name (or change) the guarantor on a waiting request; it keeps its place in the queue. */
async function putOnRequest(ctx: OrgContext, id: ObjectId, guarantorId: ObjectId, mine: ObjectId | null) {
  if (modeOf(ctx.org) === "off") throw badRequest("This Mandal doesn't use guarantors. Turn it on in Settings");
  const c = await cols();
  const r = await c.upadRequests.findOne({ _id: id, organizationId: ctx.orgId, ...(mine ? { memberId: mine } : {}) });
  if (!r) throw notFound("Request");
  if (r.status !== "pending") throw conflict(`This request is already ${r.status}`);
  await candidate(ctx.orgId, r.memberId, guarantorId);
  // the admin has spoken to someone who doesn't use the app: that is their answer
  const noted = !mine && !(await hasLogin(ctx.orgId, guarantorId));
  const same = r.guarantor?.memberId.equals(guarantorId);
  if (same && (r.guarantor!.status === "agreed" || !noted)) return { ok: true };
  const now = new Date();
  const guarantor: UpadGuarantorAsk = { memberId: guarantorId, status: noted ? "agreed" : "asked", askedAt: now, ...(noted ? { answeredAt: now, notedBy: ctx.user._id } : {}) };
  const done = await c.upadRequests.updateOne({ _id: id, status: "pending" }, { $set: { guarantor, updatedAt: now } });
  if (!done.modifiedCount) throw conflict("This request was just changed — refresh and try again");
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "upadGuarantor.name", entityType: "upadRequest", entityId: id, after: { guarantorId, memberId: r.memberId, noted } });
  if (noted) await tellAnswer(ctx, { ...r, guarantor }, true, guarantorId);
  else await notifyGuarantorAsked(ctx.org, { ...r, guarantor }, await nameOf(ctx.orgId, r.memberId), ctx.user._id);
  return { ok: true };
}
export async function changeMyGuarantor(ctx: OrgContext, id: ObjectId, input: z.infer<typeof NameSchema>) {
  if (!ctx.membership.memberId) throw forbidden("Your login is not linked to a member record yet — ask the admin");
  return putOnRequest(ctx, id, input.memberId, ctx.membership.memberId);
}
export const setRequestGuarantor = (ctx: OrgContext, id: ObjectId, input: z.infer<typeof NameSchema>) => putOnRequest(ctx, id, input.memberId, null);

/** Approving a request: the guarantor that goes on the upad (they must have agreed, where the Mandal needs one). */
export async function guarantorToGive(ctx: OrgContext, r: UpadRequestDoc): Promise<FundLoanDoc["guarantor"]> {
  const mode = modeOf(ctx.org);
  const g = r.guarantor;
  const active = g?.status === "agreed" && !!(await (await cols()).members.findOne({ _id: g.memberId, organizationId: ctx.orgId, status: "active" }, { projection: { _id: 1 } }));
  if (mode === "required" && !active) throw badRequest(!g ? "This Mandal needs a guarantor for upad. Name one first" : g.status === "agreed" ? "The guarantor is no longer an active member. Name another" : g.status === "declined" ? "The guarantor said no. Another one has to agree first" : "The guarantor hasn't agreed yet");
  if (mode === "off" || !g || !active) return null;
  return { memberId: g.memberId, at: g.answeredAt ?? new Date(), ...(g.notedBy ? { by: g.notedBy } : {}) };
}

/** "Give upad" by the admin, with the guarantor they spoke to (told in the app). */
export async function giveWithGuarantor(ctx: OrgContext, input: z.infer<typeof GiveWithGuarantorSchema>) {
  const { guarantorId, ...loan } = input;
  const mode = modeOf(ctx.org);
  if (mode === "required" && !guarantorId) throw badRequest("This Mandal needs a guarantor for upad. Choose who stands guarantor");
  if (!guarantorId || mode === "off") return giveFundLoan(ctx, loan);
  await candidate(ctx.orgId, objectId.parse(loan.memberId), guarantorId);
  const r = await giveFundLoan(ctx, loan, { memberId: guarantorId, at: new Date(), by: ctx.user._id });
  if (!r.duplicate) await tellSet(ctx, r.loan);
  return r;
}

async function tellSet(ctx: OrgContext, l: FundLoanDoc) {
  if (!l.guarantor) return;
  await notifyMember(ctx.orgId, l.guarantor.memberId, { actorId: ctx.user._id, type: "upadGuarantor.set", copy: copy("upadGuarantor.set", { member: await nameOf(ctx.orgId, l.memberId), amountPaise: l.outstandingPaise }, ctx.org.settings.currency), link: `/org/${ctx.orgId}/my/upad`, dedupeKey: `guar-set:${l._id}:${l.guarantor.memberId}` });
}

/** Put down, change or take off the guarantor of an upad already given. */
export async function setLoanGuarantor(ctx: OrgContext, id: ObjectId, input: z.infer<typeof LoanGuarantorSchema>) {
  const c = await cols();
  const l = await c.fundLoans.findOne({ _id: id, organizationId: ctx.orgId });
  if (!l) throw notFound("Upad");
  if (l.status !== "active") throw conflict("This upad is no longer running");
  if (input.memberId) await candidate(ctx.orgId, l.memberId, input.memberId);
  else if (modeOf(ctx.org) === "required") throw badRequest("This Mandal needs a guarantor for every upad. Choose another instead");
  if (input.memberId ? l.guarantor?.memberId.equals(input.memberId) : !l.guarantor) return { ok: true };
  const guarantor = input.memberId ? { memberId: input.memberId, at: new Date(), by: ctx.user._id } : null;
  if (guarantor) await c.fundLoans.updateOne({ _id: id }, { $set: { guarantor, updatedAt: new Date() } });
  else await c.fundLoans.updateOne({ _id: id }, { $unset: { guarantor: "" }, $set: { updatedAt: new Date() } });
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "upadGuarantor.set", entityType: "fundLoan", entityId: id, before: { guarantorId: l.guarantor?.memberId ?? null }, after: { guarantorId: input.memberId } });
  await tellSet(ctx, { ...l, guarantor });
  return { ok: true };
}
