import { ObjectId } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { audit } from "@/lib/audit";
import { requireOrgAccess, type AuthContext, type OrgContext } from "@/lib/auth";
import { permissionsFor } from "@/lib/permissions";
import { withSettingsDefaults } from "@/lib/org-defaults";
import { badRequest, notFound } from "@/lib/errors";
import { clampedDate, formatDateOnly, todayIn } from "@/lib/dates";
import type { MemberDoc, OrganizationDoc } from "@/types/models";
import { rateInterest } from "./member-interest.service";
import { createMember } from "./member.service";

/*
 * One person, several Mandals: everything here works across the Mandals the signed-in person
 * belongs to — never beyond them. Each Mandal's own permission is checked, Mandal by Mandal.
 */

const digits = (p?: string | null) => (p ?? "").replace(/\D/g, "").slice(-10);
const nameKey = (n: string) => n.toLowerCase().replace(/\s+/g, " ").trim();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The person's active Mandals (not suspended), each with what they may do there. */
async function myOrgs(auth: AuthContext) {
  const c = await cols();
  const ms = await c.organizationMemberships.find({ userId: auth.user._id, status: "active" }).toArray();
  if (!ms.length) return [];
  const orgs = await c.organizations.find({ _id: { $in: ms.map((m) => m.organizationId) }, status: { $in: ["active", "archived", "pending"] } }).toArray();
  const byId = new Map(orgs.map((o) => [o._id.toHexString(), o]));
  return ms
    .map((m) => {
      const org = byId.get(m.organizationId.toHexString());
      if (!org) return null;
      withSettingsDefaults(org);
      return { org, membership: m, perms: permissionsFor(m.role, org.settings.managerPermissions) };
    })
    .filter((x): x is { org: OrganizationDoc; membership: (typeof ms)[number]; perms: ReturnType<typeof permissionsFor> } => !!x)
    .sort((a, b) => a.org.name.localeCompare(b.org.name));
}

/* ---------------------------------------------------------------- pin to the top of my list */

export const PinSchema = z.object({ pinned: z.boolean() });

/** Keep a Mandal at the top of the person's own list, on every device. Nobody else sees it. */
export async function pinMandal(auth: AuthContext, orgId: ObjectId, pinned: boolean) {
  const c = await cols();
  const r = await c.organizationMemberships.updateOne({ organizationId: orgId, userId: auth.user._id, status: "active" }, pinned ? { $set: { pinnedAt: new Date() } } : { $unset: { pinnedAt: "" } });
  if (!r.matchedCount) throw notFound("Mandal");
  return { pinned };
}

/* ---------------------------------------------------------------- what waits for me, per Mandal */

/**
 * For the list of my Mandals: how many things wait for my decision in each one, and my unread
 * notifications there. Only what this person may decide is counted (a member gets just their
 * own unread notifications).
 */
export async function waitingForMe(auth: AuthContext) {
  const c = await cols();
  const orgs = (await myOrgs(auth)).filter((x) => x.org.status !== "archived");
  const items = await Promise.all(
    orgs.map(async ({ org, perms }) => {
      const pending = { organizationId: org._id, status: "pending" as const };
      const none = Promise.resolve(0);
      const verify = perms.has("payments.verify");
      const [joins, payments, upadPayments, upadRequests, expenses, loans, unread] = await Promise.all([
        perms.has("memberships.manage") ? c.organizationMemberships.countDocuments(pending) : none,
        verify ? c.payments.countDocuments(pending) : none,
        verify ? c.upadPaymentClaims.countDocuments(pending) : none,
        perms.has("withdrawals.record") ? c.upadRequests.countDocuments(pending) : none,
        perms.has("expenses.approve") ? c.expenses.countDocuments(pending) : none,
        perms.has("loans.approve") ? c.loans.countDocuments({ organizationId: org._id, status: "applied" }) : none,
        c.notifications.countDocuments({ userId: auth.user._id, organizationId: org._id, readAt: null }),
      ]);
      return { _id: org._id, joins, payments, upadPayments, upadRequests, expenses, loans, unread };
    }),
  );
  return { items };
}

/* ---------------------------------------------------------------- copy members */

/** Other Mandals of mine whose member list I may see, to copy members from. */
export async function copySources(ctx: OrgContext) {
  const c = await cols();
  const list = (await myOrgs(ctx)).filter((x) => !x.org._id.equals(ctx.orgId) && x.perms.has("members.view"));
  const counts = await c.members
    .aggregate<{ _id: ObjectId; n: number }>([
      { $match: { organizationId: { $in: list.map((x) => x.org._id) }, status: { $ne: "left" } } },
      { $group: { _id: "$organizationId", n: { $sum: 1 } } },
    ])
    .toArray();
  const cm = new Map(counts.map((x) => [x._id.toHexString(), x.n]));
  return list.map((x) => ({ _id: x.org._id, name: x.org.name, members: cm.get(x.org._id.toHexString()) ?? 0 }));
}

/** Keys that say "this person is already here": the phone's last 10 digits, else the name. */
async function presentKeys(orgId: ObjectId) {
  const c = await cols();
  const here = await c.members.find({ organizationId: orgId, status: { $ne: "left" } }, { projection: { name: 1, phone: 1 } }).toArray();
  return { phones: new Set(here.map((m) => digits(m.phone)).filter((d) => d.length >= 7)), names: new Set(here.map((m) => nameKey(m.name))) };
}
const isPresent = (k: Awaited<ReturnType<typeof presentKeys>>, m: Pick<MemberDoc, "name" | "phone">) => {
  const d = digits(m.phone);
  return d.length >= 7 ? k.phones.has(d) : k.names.has(nameKey(m.name));
};

/** Members of another Mandal, each marked when they are already in this one. */
export async function copyCandidates(ctx: OrgContext, fromOrgIdRaw: string) {
  const from = await requireOrgAccess(ctx, fromOrgIdRaw, "members.view");
  if (from.orgId.equals(ctx.orgId)) throw badRequest("Choose another Mandal");
  const c = await cols();
  const [items, keys] = await Promise.all([
    c.members
      .find({ organizationId: from.orgId, status: { $ne: "left" } }, { projection: { name: 1, nameEnglish: 1, phone: 1, email: 1, membershipNumber: 1 } })
      .sort({ position: 1, name: 1, _id: 1 })
      .limit(2000)
      .toArray(),
    presentKeys(ctx.orgId),
  ]);
  return { mandal: { _id: from.orgId, name: from.org.name }, items: items.map((m) => ({ ...m, already: isPresent(keys, m) })) };
}

export const CopySchema = z.object({
  fromOrgId: z.string().min(1),
  memberIds: z.array(z.string()).min(1, "Choose at least one member").max(2000),
  /** start their monthly hapta here too (default true) */
  enrollInMonthlyHapta: z.boolean().optional(),
});

/**
 * Copy members (name, phone, email) from another Mandal of mine. Only the person's details
 * travel: no money, no hapta history. Someone already here (same phone, or same name when
 * there is no phone) is skipped, so running it twice is harmless.
 */
export async function copyMembers(ctx: OrgContext, input: z.infer<typeof CopySchema>) {
  const from = await requireOrgAccess(ctx, input.fromOrgId, "members.view");
  if (from.orgId.equals(ctx.orgId)) throw badRequest("Choose another Mandal");
  const ids = input.memberIds.filter((i) => ObjectId.isValid(i)).map((i) => new ObjectId(i));
  const c = await cols();
  const [src, keys] = await Promise.all([
    c.members.find({ organizationId: from.orgId, _id: { $in: ids }, status: { $ne: "left" } }).sort({ position: 1, name: 1, _id: 1 }).toArray(),
    presentKeys(ctx.orgId),
  ]);
  let created = 0;
  const skipped: { memberId: ObjectId; name: string }[] = [];
  for (const m of src) {
    if (isPresent(keys, m)) {
      skipped.push({ memberId: m._id, name: m.name });
      continue;
    }
    await createMember(ctx, {
      name: m.name,
      phone: m.phone || undefined,
      email: m.email || undefined,
      enrollInMonthlyHapta: input.enrollInMonthlyHapta !== false,
      inviteToApp: false,
    });
    const d = digits(m.phone);
    if (d.length >= 7) keys.phones.add(d);
    keys.names.add(nameKey(m.name));
    created++;
  }
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "member.copy", entityType: "organization", entityId: ctx.orgId, after: { from: from.org.name, created, skipped: skipped.length } });
  return { created, skipped };
}

/* ---------------------------------------------------------------- all members (admin) */

export const AllMembersQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(["active", "inactive", "left", ""]).optional(),
});

/**
 * Every member of every Mandal where I may see members, in one searchable list. People found
 * in more than one of those Mandals (same phone) are marked, so an admin spots them at once.
 */
export async function allMembers(auth: AuthContext, q: z.infer<typeof AllMembersQuery>) {
  const c = await cols();
  const orgs = (await myOrgs(auth)).filter((x) => x.perms.has("members.view"));
  if (!orgs.length) return { mandals: [], items: [], total: 0, limited: false };
  const filter: Record<string, unknown> = { organizationId: { $in: orgs.map((x) => x.org._id) } };
  filter.status = q.status ? q.status : { $ne: "left" };
  if (q.q) filter.searchText = { $regex: esc(q.q.toLowerCase()) };
  const LIMIT = 500;
  const [items, total, counts] = await Promise.all([
    c.members
      .find(filter, { projection: { name: 1, nameEnglish: 1, phone: 1, email: 1, membershipNumber: 1, status: 1, organizationId: 1 } })
      .sort({ name: 1, _id: 1 })
      .limit(LIMIT)
      .toArray(),
    c.members.countDocuments(filter),
    c.members
      .aggregate<{ _id: ObjectId; n: number; missingPhone: number }>([
        { $match: { organizationId: { $in: orgs.map((x) => x.org._id) }, status: { $ne: "left" } } },
        { $group: { _id: "$organizationId", n: { $sum: 1 }, missingPhone: { $sum: { $cond: [{ $regexMatch: { input: { $ifNull: ["$phone", ""] }, regex: /\d/ } }, 0, 1] } } } },
      ])
      .toArray(),
  ]);
  // which phones show up in more than one Mandal (over all of my Mandals, not just this page)
  const phoneOrgs = new Map<string, Set<string>>();
  const allPhones = await c.members
    .find({ organizationId: { $in: orgs.map((x) => x.org._id) }, status: { $ne: "left" }, phone: { $regex: /\d/ } }, { projection: { phone: 1, organizationId: 1 } })
    .toArray();
  for (const m of allPhones) {
    const d = digits(m.phone);
    if (d.length < 7) continue;
    if (!phoneOrgs.has(d)) phoneOrgs.set(d, new Set());
    phoneOrgs.get(d)!.add(m.organizationId.toHexString());
  }
  const cm = new Map(counts.map((x) => [x._id.toHexString(), x]));
  const names = new Map(orgs.map((x) => [x.org._id.toHexString(), x.org.name]));
  return {
    mandals: orgs.map((x) => ({
      _id: x.org._id,
      name: x.org.name,
      members: cm.get(x.org._id.toHexString())?.n ?? 0,
      missingPhone: cm.get(x.org._id.toHexString())?.missingPhone ?? 0,
      canManage: x.perms.has("members.manage"),
    })),
    items: items.map((m) => {
      const d = digits(m.phone);
      return {
        ...m,
        mandalName: names.get(m.organizationId.toHexString()) ?? "",
        /** how many of my Mandals this phone number is in (1 = just this one) */
        inMandals: d.length >= 7 ? phoneOrgs.get(d)?.size ?? 1 : 1,
      };
    }),
    total,
    limited: total > items.length,
  };
}

/* ---------------------------------------------------------------- my hisab everywhere */

/**
 * The signed-in person's own hisab in each Mandal where they are a linked member: savings,
 * hapta due now, upad still owed and its unpaid interest. Mandals where they have no member
 * record (an admin who only manages) are listed with linked: false.
 */
export async function myMandals(auth: AuthContext) {
  const c = await cols();
  const orgs = (await myOrgs(auth)).filter((x) => x.perms.has("self.view"));
  const { refreshFundLoanDues, installmentDueByMember } = await import("./fund-loan.service");
  const items = await Promise.all(
    orgs.map(async ({ org, membership, perms }) => {
      const base = { _id: org._id, name: org.name, logoUrl: org.logoUrl ?? null, status: org.status, role: membership.role, currency: org.settings.currency ?? "INR", /** may record what members pay (e.g. from a payment screenshot) */ canCollect: org.status === "active" && perms.has("payments.record") };
      const memberId = membership.memberId;
      if (!memberId) return { ...base, linked: false as const };
      const today = todayIn(org.settings.timezone);
      await refreshFundLoanDues(org);
      const [member, ledger, dues, loans, interest, instMap, running, next] = await Promise.all([
        c.members.findOne({ _id: memberId, organizationId: org._id }, { projection: { name: 1, membershipNumber: 1, status: 1 } }),
        c.memberLedger.aggregate<{ s: number }>([{ $match: { organizationId: org._id, memberId } }, { $group: { _id: null, s: { $sum: { $subtract: ["$creditPaise", "$debitPaise"] } } } }]).toArray(),
        c.installments
          .aggregate<{ s: number; n: number }>([
            { $match: { organizationId: org._id, memberId, state: "active", dueDate: { $lte: today } } },
            { $project: { left: { $subtract: [{ $add: ["$amountPaise", "$penaltyPaise"] }, { $add: ["$paidPaise", "$penaltyPaidPaise"] }] } } },
            { $match: { left: { $gt: 0 } } },
            { $group: { _id: null, s: { $sum: "$left" }, n: { $sum: 1 } } },
          ])
          .toArray(),
        c.fundLoans.aggregate<{ s: number }>([{ $match: { organizationId: org._id, memberId, status: "active" } }, { $group: { _id: null, s: { $sum: "$outstandingPaise" } } }]).toArray(),
        c.fundLoanDues
          .aggregate<{ s: number }>([
            { $match: { organizationId: org._id, memberId, $expr: { $lt: ["$paidPaise", "$interestPaise"] } } },
            { $group: { _id: null, s: { $sum: { $subtract: ["$interestPaise", "$paidPaise"] } } } },
          ])
          .toArray(),
        installmentDueByMember(org, [memberId]),
        c.fundLoans.find({ organizationId: org._id, memberId, status: "active" }, { projection: { outstandingPaise: 1, monthlyRate: 1, installmentPlan: 1 } }).toArray(),
        // the next hapta not yet due (for "next: ₹500 on 10 Jan")
        c.installments.findOne({ organizationId: org._id, memberId, state: "active", dueDate: { $gt: today } }, { sort: { dueDate: 1 }, projection: { dueDate: 1, amountPaise: 1, penaltyPaise: 1, paidPaise: 1, penaltyPaidPaise: 1 } }),
      ]);
      if (!member) return { ...base, linked: false as const };
      const haptaDuePaise = dues[0]?.s ?? 0;
      const upadInterestDuePaise = interest[0]?.s ?? 0;
      const upadInstallmentDuePaise = instMap.get(memberId.toHexString()) ?? 0;
      // next month's upad payment: the interest, and the installment where there is a plan (this month's is in what is due now)
      const upadDay = clampedDate(today.getUTCFullYear(), today.getUTCMonth() + 1, org.settings.fundLoans.dueDay);
      let nextUpadPaise = 0;
      let owedNow = upadInstallmentDuePaise;
      for (const l of running) {
        // what is due now is taken as returned by then
        const now = l.installmentPlan ? Math.min(owedNow, l.outstandingPaise) : 0;
        owedNow -= now;
        const left = l.outstandingPaise - now;
        nextUpadPaise += rateInterest(left, l.monthlyRate);
        if (l.installmentPlan && formatDateOnly(upadDay).slice(0, 7) >= l.installmentPlan.firstMonth) nextUpadPaise += Math.min(left, l.installmentPlan.amountPaise);
      }
      return {
        ...base,
        linked: true as const,
        member: { _id: member._id, name: member.name, membershipNumber: member.membershipNumber, status: member.status },
        savingsPaise: ledger[0]?.s ?? 0,
        haptaDuePaise,
        haptaDueMonths: dues[0]?.n ?? 0,
        upadPaise: loans[0]?.s ?? 0,
        upadInterestDuePaise,
        upadInstallmentDuePaise,
        /** everything to pay now in this Mandal */
        payNowPaise: haptaDuePaise + upadInterestDuePaise + upadInstallmentDuePaise,
        /** the next hapta coming up (not yet due) */
        nextHapta: next ? { dueDate: formatDateOnly(next.dueDate), amountPaise: Math.max(0, next.amountPaise + next.penaltyPaise - next.paidPaise - next.penaltyPaidPaise) } : null,
        /** next month's upad interest and installment, as things stand */
        nextUpad: nextUpadPaise > 0 ? { dueDate: formatDateOnly(upadDay), amountPaise: nextUpadPaise } : null,
      };
    }),
  );
  return { items };
}
