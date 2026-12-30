import { ObjectId, type ClientSession } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { withTransaction } from "@/lib/db";
import { audit } from "@/lib/audit";
import { badRequest, conflict, notFound } from "@/lib/errors";
import { suggestEnglishName } from "@/lib/transliterate";
import type { OrgContext } from "@/lib/auth";
import type { MemberDoc } from "@/types/models";
import { optText } from "@/validators/common";

/**
 * Remove a member added by mistake — typically a second record for someone already in the list,
 * made when their join request was accepted without picking their existing record.
 *
 * Only a record with no money on it can be removed: it goes with its unpaid hapta months and
 * enrolments, as if never added. A member with money leaves through "Leave the Mandal" instead
 * (or the entries, if they are the mistake, are deleted on Transactions first).
 *
 * When the record has an app login, the admin says what happens to it: moved to another member
 * record (the person's original one), kept without a member record, or its access turned off.
 */

/** What money (if any) the member record has: anything here means it can't simply be deleted. */
export async function moneyOn(orgId: ObjectId, memberId: ObjectId, session?: ClientSession) {
  const c = await cols();
  const q = { organizationId: orgId, memberId };
  const one = { limit: 1, session };
  // requests that were turned down never moved money
  const live = { ...q, status: { $ne: "rejected" as const } };
  const checks: [string, () => Promise<number>][] = [
    ["hapta paid", () => c.installments.countDocuments({ ...q, $or: [{ paidPaise: { $gt: 0 } }, { penaltyPaidPaise: { $gt: 0 } }] }, one)],
    ["hapta paid", () => c.payments.countDocuments(live, one)],
    ["savings entries", () => c.memberLedger.countDocuments(q, one)],
    ["savings entries", () => c.financialTransactions.countDocuments(q, one)],
    ["upad", () => c.fundLoans.countDocuments(q, one)],
    ["upad", () => c.loans.countDocuments(live, one)],
    ["withdrawals", () => c.withdrawals.countDocuments(q, one)],
    ["an upad payment waiting to be checked", () => c.upadPaymentClaims.countDocuments({ ...q, status: "pending" }, one)],
    ["the guarantee for someone's upad", () => c.fundLoans.countDocuments({ organizationId: orgId, "guarantor.memberId": memberId, status: "active" }, one)],
    ["donations", () => c.donations.countDocuments(live, one)],
  ];
  const counts: number[] = [];
  // one at a time inside a transaction (a session can't run queries in parallel)
  if (session) for (const [, run] of checks) counts.push(await run());
  else counts.push(...(await Promise.all(checks.map(([, run]) => run()))));
  return [...new Set(checks.filter((_, i) => counts[i] > 0).map(([label]) => label))];
}

/** Delete a member record that has no money on it, with everything that only belongs to it. */
export async function dropMemberRecord(orgId: ObjectId, memberId: ObjectId, session: ClientSession) {
  const c = await cols();
  const q = { organizationId: orgId, memberId };
  // the record goes first: money being recorded for it at the same moment then can't slip in
  const r = await c.members.deleteOne({ _id: memberId, organizationId: orgId }, { session });
  if (r.deletedCount !== 1) throw conflict("This was already done — reload the page");
  if ((await moneyOn(orgId, memberId, session)).length) throw conflict("Money was just recorded for this member — reload the page");
  await c.installments.deleteMany(q, { session });
  await c.memberSchemeEnrollments.deleteMany(q, { session });
  await c.upadRequests.deleteMany(q, { session });
  await c.upadPaymentClaims.deleteMany(q, { session });
  // someone counting on them as guarantor has to name another
  await c.upadRequests.updateMany({ organizationId: orgId, status: "pending", "guarantor.memberId": memberId }, { $set: { guarantor: null } }, { session });
  await c.payments.deleteMany({ ...q, status: "rejected" }, { session });
  await c.loans.deleteMany({ ...q, status: "rejected" }, { session });
  await c.donations.updateMany({ ...q, status: "rejected" }, { $set: { memberId: null } }, { session });
  // an invitation to this record would link a login to nothing
  await c.invitations.updateMany({ ...q, status: "pending" }, { $set: { status: "revoked", updatedAt: new Date() } }, { session });
}

/** A name with the usual spelling differences evened out: "મોનિક ગોટી", "Monik Goti" and "Moneek  Gotee" are the same. */
function foldName(name: string) {
  return (suggestEnglishName(name) ?? name)
    .toLowerCase()
    .replace(/ee/g, "i")
    .replace(/oo/g, "u")
    .replace(/sh/g, "s")
    .replace(/([a-z])\1+/g, "$1")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
}

const digits = (p?: string | null) => (p ?? "").replace(/\D/g, "").slice(-10);

type Person = { name: string; nameEnglish?: string | null; phone?: string | null; email?: string | null };

/** How surely two records are the same person (0 = no sign of it). */
function likeness(a: Person, b: Person) {
  let score = 0;
  if (digits(a.phone).length === 10 && digits(a.phone) === digits(b.phone)) score += 4;
  if (a.email && b.email && a.email.toLowerCase() === b.email.toLowerCase()) score += 4;
  const names = (p: Person) => [p.name, p.nameEnglish].filter((n): n is string => !!n).map(foldName);
  let byName = 0;
  for (const x of names(a)) {
    for (const y of names(b)) {
      if (!x.length || !y.length) continue;
      const [short, long] = x.length <= y.length ? [x, y] : [y, x];
      if (short.length === long.length && short.every((w) => long.includes(w))) byName = Math.max(byName, 3);
      // the same person with and without the father's name
      else if (short.length >= 2 && short.every((w) => long.includes(w))) byName = Math.max(byName, 2);
    }
  }
  return score + byName;
}

async function load(ctx: OrgContext, memberId: ObjectId) {
  const c = await cols();
  const member = await c.members.findOne({ _id: memberId, organizationId: ctx.orgId });
  if (!member) throw notFound("Member");
  const login = await c.organizationMemberships.findOne({ organizationId: ctx.orgId, memberId });
  return { c, member, login };
}

async function blockersFor(ctx: OrgContext, member: MemberDoc) {
  const money = await moneyOn(ctx.orgId, member._id);
  const blockers: string[] = [];
  if (money.length) blockers.push(`This member's record has ${money.join(", ")}, so it can't be removed.`);
  if (member.leaving?.status === "in_progress") blockers.push("This member's leaving is half done — finish it first");
  if (ctx.org.settings.settlement) blockers.push("The Mandal is being closed");
  return { money, blockers };
}

/** What removing this member would do — shown before the admin confirms. */
export async function removalStatus(ctx: OrgContext, memberId: ObjectId) {
  const { c, member, login } = await load(ctx, memberId);
  const { money, blockers } = await blockersFor(ctx, member);
  const user = login ? await c.users.findOne({ _id: login.userId }, { projection: { name: 1, email: 1, phone: 1 } }) : null;
  // where the login can go: records nobody signs in with
  const free = login
    ? await c.members
        .find({ organizationId: ctx.orgId, _id: { $ne: memberId }, status: { $ne: "left" }, userId: null }, { projection: { name: 1, nameEnglish: 1, membershipNumber: 1, phone: 1, email: 1 } })
        .sort({ position: 1, name: 1, _id: 1 })
        .toArray()
    : [];
  const scored = free.map((m) => ({ id: m._id, score: Math.max(likeness(member, m), user ? likeness(user, m) : 0) })).sort((a, b) => b.score - a.score);
  // suggested only when one record clearly fits best
  const best = scored[0]?.score > 0 && scored[0].score !== scored[1]?.score ? scored[0].id : null;
  return {
    canRemove: blockers.length === 0,
    blockers,
    money,
    login: login ? { name: user?.name ?? "", email: user?.email ?? "", role: login.role, status: login.status, isSelf: login.userId.equals(ctx.user._id) } : null,
    moveTo: free.map((m) => ({ _id: m._id, name: m.name, membershipNumber: m.membershipNumber })),
    suggestedId: best,
  };
}

export const RemoveMemberSchema = z.object({
  /** needed when the record has an app login: move it to another record, keep it without one, or turn its access off */
  login: z.enum(["move", "keep", "deactivate"]).optional(),
  moveToMemberId: z
    .string()
    .refine((v) => ObjectId.isValid(v), "Invalid member")
    .optional(),
  reason: optText(300),
});

export async function removeMember(ctx: OrgContext, memberId: ObjectId, input: z.infer<typeof RemoveMemberSchema>) {
  const { c, member, login } = await load(ctx, memberId);
  const { blockers } = await blockersFor(ctx, member);
  if (blockers.length) throw conflict(blockers[0]);
  const action = login ? input.login : undefined;
  if (login && !action) throw badRequest("Choose what happens to this member's app login");
  if (action === "deactivate" && login!.userId.equals(ctx.user._id)) throw badRequest("You cannot deactivate yourself");
  let target: MemberDoc | null = null;
  if (action === "move") {
    if (!input.moveToMemberId) throw badRequest("Choose the member record to link the login to");
    const id = new ObjectId(input.moveToMemberId);
    if (id.equals(memberId)) throw badRequest("Choose a different member record");
    target = await c.members.findOne({ _id: id, organizationId: ctx.orgId });
    if (!target) throw notFound("Member");
    if (target.status === "left") throw badRequest("This member has already left");
  }
  const now = new Date();
  await withTransaction(async (session) => {
    await dropMemberRecord(ctx.orgId, memberId, session);
    if (login) {
      const r = await c.organizationMemberships.updateOne(
        { _id: login._id, memberId },
        { $set: { memberId: target?._id ?? null, ...(action === "deactivate" ? { status: "deactivated" as const } : {}), updatedAt: now } },
        { session },
      );
      if (r.matchedCount !== 1) throw conflict("This was already done — reload the page");
      if (target) {
        const t = await c.members.updateOne({ _id: target._id, organizationId: ctx.orgId, userId: null }, { $set: { userId: login.userId, updatedAt: now } }, { session });
        if (t.matchedCount !== 1) throw conflict("This member record is already linked to another user");
      }
    }
    await audit(
      {
        organizationId: ctx.orgId,
        actorId: ctx.user._id,
        action: "member.remove",
        entityType: "member",
        entityId: memberId,
        before: { name: member.name, membershipNumber: member.membershipNumber, status: member.status, phone: member.phone ?? null, email: member.email ?? null },
        after: { login: action ?? null, linkedTo: target ? { memberId: target._id, name: target.name, membershipNumber: target.membershipNumber } : null },
        reason: input.reason,
      },
      session,
    );
  });
  return { ok: true, name: member.name, linkedTo: target ? { _id: target._id, name: target.name } : null };
}
