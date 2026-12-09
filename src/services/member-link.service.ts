import { createHmac } from "node:crypto";
import { ObjectId } from "mongodb";
import { env } from "@/config/env";
import { cols } from "@/lib/collections";
import { audit } from "@/lib/audit";
import { z } from "zod";
import { badRequest, conflict, forbidden, isDuplicateKeyError, notFound } from "@/lib/errors";
import { formatMoney } from "@/lib/currency";
import type { UpadRequestDoc } from "@/types/models";
import { idempotencyKey, money, optText } from "@/validators/common";
import { availableCashPaise } from "./account.service";
import { notifyRoles } from "./notification.service";
import { copy } from "./notification-copy";
import { safeEqual } from "@/lib/crypto";
import { rateLimit } from "@/lib/rate-limit";
import { todayIn } from "@/lib/dates";
import { withSettingsDefaults } from "@/lib/org-defaults";
import type { OrgContext } from "@/lib/auth";
import { memberDues } from "./member-collect.service";
import { refreshFundLoanDues } from "./fund-loan.service";
import { memberMandalShare } from "./membership.service";

/**
 * A member's own hisab, read-only, behind a private link the admin sends on WhatsApp — so members
 * without a login can see their savings, upad and what they owe. No sign-up.
 *
 * The link is `<memberId>.<version>.<signature>` (an HMAC with the server secret), so it is never
 * stored and can be sent again any time. "New link" bumps the version (old links stop working);
 * "Turn off" switches it off. Nothing on the page can change any money.
 */

const sign = (memberId: string, version: number) => createHmac("sha256", env().AUTH_SECRET).update(`member-link:${memberId}:${version}`).digest("base64url").slice(0, 24);
const tokenOf = (memberId: string, version: number) => `${memberId}.${version}.${sign(memberId, version)}`;

/** The member's link (made on first use). `fresh`: a new link — the one sent before stops working. */
export async function memberLink(ctx: OrgContext, memberId: ObjectId, fresh = false) {
  const c = await cols();
  const m = await c.members.findOne({ _id: memberId, organizationId: ctx.orgId }, { projection: { shareLink: 1, name: 1 } });
  if (!m) throw notFound("Member");
  const current = m.shareLink?.active ? m.shareLink.version : 0;
  let version = current;
  if (!current || fresh) {
    version = (m.shareLink?.version ?? 0) + 1;
    await c.members.updateOne({ _id: memberId }, { $set: { shareLink: { version, active: true }, updatedAt: new Date() } });
    await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: fresh && current ? "member.link.renew" : "member.link.create", entityType: "member", entityId: memberId, after: { version } });
  }
  return { token: tokenOf(memberId.toHexString(), version), path: `/h/${tokenOf(memberId.toHexString(), version)}`, active: true };
}

/**
 * Links for many members at once (for the one-by-one WhatsApp reminders). A member whose link is
 * on keeps it; one without a link gets one made; a member whose link was turned off is left out —
 * the admin switched it off on purpose.
 */
export async function memberLinks(ctx: OrgContext, memberIds: ObjectId[]) {
  const c = await cols();
  const ids = [...new Map(memberIds.map((id) => [id.toHexString(), id])).values()].slice(0, 1000);
  const members = await c.members.find({ _id: { $in: ids }, organizationId: ctx.orgId }, { projection: { shareLink: 1 } }).toArray();
  const links: Record<string, string> = {};
  const made: ObjectId[] = [];
  for (const m of members) {
    if (m.shareLink && !m.shareLink.active) continue;
    let version = m.shareLink?.version ?? 0;
    if (!version) {
      version = 1;
      await c.members.updateOne({ _id: m._id, shareLink: { $exists: false } }, { $set: { shareLink: { version, active: true }, updatedAt: new Date() } });
      made.push(m._id);
    }
    links[m._id.toHexString()] = `/h/${tokenOf(m._id.toHexString(), version)}`;
  }
  if (made.length) await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "member.link.create", entityType: "member", entityId: made[0], after: { count: made.length } });
  return { links };
}

/** Switch the member's link off (any link sent before stops working). */
export async function revokeMemberLink(ctx: OrgContext, memberId: ObjectId) {
  const c = await cols();
  const r = await c.members.updateOne({ _id: memberId, organizationId: ctx.orgId }, { $set: { "shareLink.active": false, updatedAt: new Date() } });
  if (!r.matchedCount) throw notFound("Member");
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "member.link.revoke", entityType: "member", entityId: memberId });
  return { active: false };
}

/** The member and Mandal behind a link, or the same "not found" for anything wrong with it. */
async function resolveLink(token: string, bucket = "member-link", limit = 30) {
  const [id, v, sig] = token.split(".");
  // per link, not per IP: the page is fetched by the website's server, so every visitor shares its IP
  await rateLimit(`${bucket}:${(id ?? "").slice(0, 24)}`, limit, 60);
  const version = Number(v);
  if (!id || !ObjectId.isValid(id) || !Number.isInteger(version) || version < 1 || !sig || !safeEqual(sig, sign(id, version))) throw notFound("Link");
  const c = await cols();
  const member = await c.members.findOne({ _id: new ObjectId(id) });
  if (!member || !member.shareLink?.active || member.shareLink.version !== version) throw notFound("Link");
  const org = await c.organizations.findOne({ _id: member.organizationId });
  if (!org || (org.status !== "active" && org.status !== "pending")) throw notFound("Link");
  withSettingsDefaults(org);
  return { member, org };
}

/** What the private link shows. Anything wrong with the link → the same "not found". */
export async function publicMemberHisab(token: string) {
  const { member, org } = await resolveLink(token);
  const c = await cols();
  // the read-only money functions only need the Mandal; nobody is signed in here
  const ctx = { orgId: org._id, org } as unknown as OrgContext;
  await refreshFundLoanDues(org);
  const [dues, loans, recent, share, requests] = await Promise.all([
    memberDues(ctx, member._id),
    c.fundLoans.find({ organizationId: org._id, memberId: member._id, status: "active" }, { projection: { number: 1, date: 1, principalPaise: 1, outstandingPaise: 1, monthlyRate: 1 } }).sort({ date: 1 }).toArray(),
    c.memberLedger.find({ organizationId: org._id, memberId: member._id }, { projection: { date: 1, kind: 1, description: 1, creditPaise: 1, debitPaise: 1 } }).sort({ date: -1, createdAt: -1 }).limit(12).toArray(),
    memberMandalShare(org._id, member._id),
    c.upadRequests.find({ organizationId: org._id, memberId: member._id }).sort({ createdAt: -1 }).limit(1).toArray(),
  ]);
  const savingsPaise = member.balancePaise ?? 0;
  const upadOwedPaise = loans.reduce((t, l) => t + l.outstandingPaise, 0);
  const interestDuePaise = dues.interest?.toPayPaise ?? 0;
  const h = org.settings.monthlyHapta;
  return {
    asOf: todayIn(org.settings.timezone),
    mandal: { name: org.name, city: org.city ?? null, logoUrl: org.logoUrl ?? null, currency: org.settings.currency, contactPhone: org.contactPhone ?? null },
    member: { name: member.name, membershipNumber: member.membershipNumber, shares: member.haptaShares ?? 1, status: member.status, joiningDate: member.joiningDate },
    savingsPaise,
    haptaTreatment: org.settings.haptaTreatment,
    /**
     * Where the member stands if the Mandal were settled today (as leaving or closing works it
     * out): savings + their part of the Mandal's own money − upad still to return − upad interest
     * due. Unpaid hapta isn't taken off: paying it adds the same to their savings.
     */
    standing: {
      shares: share.shares,
      perSharePaise: share.perShareMandalPaise,
      mandalSharePaise: share.mandalSharePaise,
      savingsPaise,
      upadOwedPaise,
      interestDuePaise,
      netPaise: savingsPaise + share.mandalSharePaise - upadOwedPaise - interestDuePaise,
    },
    haptaPerMonthPaise: h ? h.amountPaise * (member.haptaShares ?? 1) : null,
    haptaDueDay: h?.dueDay ?? null,
    upads: loans.map((l) => ({ number: l.number, date: l.date, principalPaise: l.principalPaise, outstandingPaise: l.outstandingPaise, monthlyRate: l.monthlyRate })),
    dues: {
      haptaPaise: dues.hapta.duePaise,
      haptaMonths: dues.hapta.months.map((m) => m.period),
      interestPaise: dues.interest?.toPayPaise ?? 0,
      installmentPaise: dues.installment?.duePaise ?? 0,
      totalPaise: dues.totalPaise,
    },
    recent: recent.map((e) => ({ date: e.date, kind: e.kind, description: e.description, amountPaise: e.creditPaise - e.debitPaise })),
    /** asking for upad from the link: allowed when the Mandal takes requests; the latest request */
    upadRequest: {
      allowed: org.status === "active" && member.status === "active" && !!org.settings.fundLoans.allowMemberRequests,
      latest: requests[0] ? { status: requests[0].status, amountPaise: requests[0].amountPaise, purpose: requests[0].purpose ?? null, createdAt: requests[0].createdAt, decidedAt: requests[0].decidedAt ?? null, reason: requests[0].decisionReason ?? null } : null,
    },
  };
}

export const LinkUpadRequestSchema = z.object({ amount: money(), purpose: optText(300), idempotencyKey });

/**
 * Ask for upad from the private link, without signing in — the same request as from the app, so
 * it waits for an admin to approve it (approving gives the upad) or reject it. The admins are
 * told at once. One open request at a time; no more than the cash the Mandal has.
 */
export async function linkUpadRequest(token: string, input: z.infer<typeof LinkUpadRequestSchema>) {
  const { member, org } = await resolveLink(token, "member-link-req", 5);
  if (org.status !== "active") throw forbidden("This Mandal is not taking upad requests yet");
  if (!org.settings.fundLoans.allowMemberRequests) throw forbidden("This Mandal doesn't take upad requests online — speak to the admin");
  if (member.status !== "active") throw forbidden("Only active members can ask for upad");
  const c = await cols();
  const prior = await c.upadRequests.findOne({ organizationId: org._id, idempotencyKey: input.idempotencyKey });
  if (prior) return { ok: true, duplicate: true };
  const available = await availableCashPaise(org._id);
  if (input.amount > available) throw badRequest(available > 0 ? `Only ${formatMoney(available, org.settings.currency)} is available in the Mandal right now` : "The Mandal has no cash available for upad right now");
  const now = new Date();
  const doc: UpadRequestDoc = {
    _id: new ObjectId(),
    organizationId: org._id,
    memberId: member._id,
    requestedBy: null,
    via: "link",
    amountPaise: input.amount,
    purpose: input.purpose,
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
    if (isDuplicateKeyError(e)) throw conflict("You already have an upad request waiting for approval");
    throw e;
  }
  await audit({ organizationId: org._id, actorId: null, action: "upadRequest.create", entityType: "upadRequest", entityId: doc._id, after: { memberId: member._id, amountPaise: input.amount, via: "link" } });
  await notifyRoles(org._id, ["admin"], {
    actorId: null,
    type: "upadRequest.new",
    copy: copy("upadRequest.new", { member: member.name, amountPaise: input.amount, purpose: input.purpose ?? "" }, org.settings.currency),
    link: `/org/${org._id}/fund-loans`,
    dedupeKey: `upadreq:${doc._id}`,
  });
  return { ok: true, duplicate: false };
}

/** Take back an upad request still waiting, from the link. */
export async function linkCancelUpadRequest(token: string) {
  const { member, org } = await resolveLink(token, "member-link-req", 5);
  const c = await cols();
  const r = await c.upadRequests.findOneAndUpdate({ organizationId: org._id, memberId: member._id, status: "pending" }, { $set: { status: "cancelled", decidedAt: new Date(), updatedAt: new Date() } });
  if (!r) throw notFound("Pending request");
  await audit({ organizationId: org._id, actorId: null, action: "upadRequest.cancel", entityType: "upadRequest", entityId: r._id, after: { via: "link" } });
  return { ok: true };
}
