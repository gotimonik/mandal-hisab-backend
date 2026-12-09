import { createHmac } from "node:crypto";
import { ObjectId } from "mongodb";
import { env } from "@/config/env";
import { cols } from "@/lib/collections";
import { audit } from "@/lib/audit";
import { notFound } from "@/lib/errors";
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

/** Switch the member's link off (any link sent before stops working). */
export async function revokeMemberLink(ctx: OrgContext, memberId: ObjectId) {
  const c = await cols();
  const r = await c.members.updateOne({ _id: memberId, organizationId: ctx.orgId }, { $set: { "shareLink.active": false, updatedAt: new Date() } });
  if (!r.matchedCount) throw notFound("Member");
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "member.link.revoke", entityType: "member", entityId: memberId });
  return { active: false };
}

/** What the private link shows. Anything wrong with the link → the same "not found". */
export async function publicMemberHisab(token: string) {
  const [id, v, sig] = token.split(".");
  // per link, not per IP: the page is fetched by the website's server, so every visitor shares its IP
  await rateLimit(`member-link:${(id ?? "").slice(0, 24)}`, 30, 60);
  const version = Number(v);
  if (!id || !ObjectId.isValid(id) || !Number.isInteger(version) || version < 1 || !sig || !safeEqual(sig, sign(id, version))) throw notFound("Link");
  const c = await cols();
  const member = await c.members.findOne({ _id: new ObjectId(id) });
  if (!member || !member.shareLink?.active || member.shareLink.version !== version) throw notFound("Link");
  const org = await c.organizations.findOne({ _id: member.organizationId });
  if (!org || (org.status !== "active" && org.status !== "pending")) throw notFound("Link");
  withSettingsDefaults(org);
  // the read-only money functions only need the Mandal; nobody is signed in here
  const ctx = { orgId: org._id, org } as unknown as OrgContext;
  await refreshFundLoanDues(org);
  const [dues, loans, recent, share] = await Promise.all([
    memberDues(ctx, member._id),
    c.fundLoans.find({ organizationId: org._id, memberId: member._id, status: "active" }, { projection: { number: 1, date: 1, principalPaise: 1, outstandingPaise: 1, monthlyRate: 1 } }).sort({ date: 1 }).toArray(),
    c.memberLedger.find({ organizationId: org._id, memberId: member._id }, { projection: { date: 1, kind: 1, description: 1, creditPaise: 1, debitPaise: 1 } }).sort({ date: -1, createdAt: -1 }).limit(12).toArray(),
    memberMandalShare(org._id, member._id),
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
  };
}
