import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { formatDateOnly, todayIn } from "@/lib/dates";
import { collectionSheet } from "./collection-sheet.service";

/**
 * Member insights for the admin: who is behind on hapta (and for how many months), whose upad
 * interest or installment falls due this month, who has not paid anything for a long time, the
 * top savers, and who has never taken an upad. Everything is worked out from the same figures as
 * the collection sheet, so the two always agree.
 */

const QUIET_DAYS = 60;

export async function memberInsights(ctx: OrgContext) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const [sheet, members, loanMembers, lastPaid] = await Promise.all([
    collectionSheet(ctx, { month: "current" }),
    c.members.find({ organizationId: ctx.orgId, status: "active" }, { projection: { name: 1, membershipNumber: 1, phone: 1, balancePaise: 1, joiningDate: 1, createdAt: 1 } }).toArray(),
    c.fundLoans.distinct("memberId", { organizationId: ctx.orgId, status: { $ne: "cancelled" } }),
    c.receipts
      .aggregate<{ _id: unknown; last: Date }>([
        { $match: { organizationId: ctx.orgId, status: { $ne: "cancelled" }, memberId: { $ne: null }, sourceType: { $ne: "withdrawal" } } },
        { $group: { _id: "$memberId", last: { $max: "$date" } } },
      ])
      .toArray(),
  ]);
  const took = new Set(loanMembers.map((id) => String(id)));
  const last = new Map(lastPaid.map((r) => [String(r._id), r.last]));
  const base = (m: (typeof members)[number]) => ({ memberId: m._id.toHexString(), name: m.name, membershipNumber: m.membershipNumber, phone: m.phone ?? null });
  const byId = new Map(members.map((m) => [m._id.toHexString(), m]));

  const behind = sheet.rows
    .filter((r) => r.haptaEarlierPaise + r.interestEarlierPaise + r.installmentEarlierPaise > 0)
    .map((r) => ({
      memberId: r.memberId,
      name: r.name,
      phone: r.phone,
      haptaPaise: r.haptaEarlierPaise,
      upadPaise: r.interestEarlierPaise + r.installmentEarlierPaise,
      months: new Set([...(r.haptaMonths ?? []), ...(r.interestMonths ?? [])].map((x) => x.month)).size,
      totalPaise: r.earlierPaise,
    }))
    .sort((a, b) => b.months - a.months || b.totalPaise - a.totalPaise);

  const upadDue = sheet.rows
    .filter((r) => r.interestPaise + r.installmentPaise > 0)
    .map((r) => ({ memberId: r.memberId, name: r.name, phone: r.phone, interestPaise: r.interestPaise, installmentPaise: r.installmentPaise, totalPaise: r.interestPaise + r.installmentPaise }))
    .sort((a, b) => b.totalPaise - a.totalPaise);

  const quietSince = new Date(today.getTime() - QUIET_DAYS * 86_400_000);
  const quiet = members
    .filter((m) => {
      const l = last.get(m._id.toHexString());
      const joined = m.joiningDate ?? m.createdAt;
      return l ? l < quietSince : joined && joined < quietSince;
    })
    .map((m) => {
      const l = last.get(m._id.toHexString());
      return { ...base(m), lastPaidOn: l ? formatDateOnly(l) : null, days: l ? Math.round((today.getTime() - l.getTime()) / 86_400_000) : null };
    })
    .sort((a, b) => (b.days ?? Infinity) - (a.days ?? Infinity));

  const savers = members
    .filter((m) => (m.balancePaise ?? 0) > 0)
    .sort((a, b) => (b.balancePaise ?? 0) - (a.balancePaise ?? 0))
    .slice(0, 10)
    .map((m) => ({ ...base(m), savingsPaise: m.balancePaise ?? 0 }));

  const neverUpad = members.filter((m) => !took.has(m._id.toHexString())).map((m) => ({ ...base(m), savingsPaise: m.balancePaise ?? 0 }));

  const onTime = sheet.rows.filter((r) => r.earlierPaise === 0 && byId.has(String(r.memberId))).length;

  return {
    mandal: ctx.org.name,
    asOf: formatDateOnly(today),
    month: sheet.month,
    upadDueDay: sheet.upadDueDay,
    members: members.length,
    summary: {
      onTime,
      behind: behind.length,
      behindPaise: behind.reduce((s, r) => s + r.totalPaise, 0),
      upadDuePaise: upadDue.reduce((s, r) => s + r.totalPaise, 0),
      savingsPaise: members.reduce((s, m) => s + (m.balancePaise ?? 0), 0),
      tookUpad: members.length - neverUpad.length,
    },
    behind,
    upadDue,
    quiet,
    quietDays: QUIET_DAYS,
    savers,
    neverUpad,
  };
}
