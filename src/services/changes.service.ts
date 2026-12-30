import { ObjectId } from "mongodb";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";

/**
 * Corrections everyone in the Mandal can see: money that was reversed, cancelled, rejected or
 * adjusted, hapta waived, a month reopened — who did it, when, for whom, how much and why. Built
 * from the audit log, in plain terms (no IPs, no internal details). Builds trust in the group.
 */

const ACTIONS = [
  "payment.reversal",
  "payment.refund",
  "payment.reject",
  "transaction.reverse",
  "donation.reverse",
  "expense.reverse",
  "withdrawal.reverse",
  "fundLoan.cancel",
  "fundLoan.edit",
  "fundLoan.payment.reverse",
  "upadInterest.reverse",
  "upadInterest.waive",
  "upadInterest.reshare",
  "loan.repayment_reverse",
  "loan.rate_change",
  "member.balance_adjustment",
  "member.waive_hapta",
  "member.joining_waived",
  "settlement.waive_hapta",
  "scheme.amount_revision",
  "monthly_hapta.start_changed",
  "account.adjustment",
  "org.money_reset",
  "upadRequest.move",
  "upadRequest.outOfTurn",
  "month.close",
  "month.reopen",
] as const;

const oid = (v: unknown) => (v instanceof ObjectId ? v : typeof v === "string" && ObjectId.isValid(v) ? new ObjectId(v) : null);
const amountIn = (v: unknown): number | null => {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return typeof o.amountPaise === "number" ? o.amountPaise : null;
};

export async function listChanges(ctx: OrgContext) {
  const c = await cols();
  const logs = await c.auditLogs.find({ organizationId: ctx.orgId, action: { $in: [...ACTIONS] } }).sort({ createdAt: -1 }).limit(100).toArray();
  const ids = (type: string) => logs.filter((l) => l.entityType === type).map((l) => oid(l.entityId)).filter((x): x is ObjectId => !!x);
  const [actors, payments, loans, withdrawals] = await Promise.all([
    c.users.find({ _id: { $in: logs.map((l) => l.actorId).filter((x): x is ObjectId => !!x) } }, { projection: { name: 1 } }).toArray(),
    c.payments.find({ _id: { $in: ids("payment") } }, { projection: { memberId: 1, payerName: 1, amountPaise: 1, date: 1 } }).toArray(),
    c.fundLoans.find({ _id: { $in: ids("fundLoan") } }, { projection: { memberId: 1, principalPaise: 1, number: 1 } }).toArray(),
    c.withdrawals.find({ _id: { $in: ids("withdrawal") } }, { projection: { memberId: 1, amountPaise: 1 } }).toArray(),
  ]);
  const inRequest = (l: { after?: unknown }) => oid((l.after as { memberId?: unknown } | null | undefined)?.memberId);
  const memberIds = [
    ...logs.filter((l) => l.entityType === "upadRequest").map(inRequest).filter((x): x is ObjectId => !!x),
    ...ids("member"),
    ...payments.map((p) => p.memberId).filter((x): x is ObjectId => !!x),
    ...loans.map((l) => l.memberId),
    ...withdrawals.map((w) => w.memberId),
  ];
  const members = await c.members.find({ _id: { $in: memberIds }, organizationId: ctx.orgId }, { projection: { name: 1 } }).toArray();
  const name = (id?: ObjectId | null) => (id ? (members.find((m) => m._id.equals(id))?.name ?? null) : null);
  const find = <T extends { _id: ObjectId }>(list: T[], id: unknown) => {
    const o = oid(id);
    return o ? list.find((x) => x._id.equals(o)) : undefined;
  };

  return {
    items: logs.map((l) => {
      let member: string | null = null;
      let amountPaise = amountIn(l.after) ?? amountIn(l.before);
      let ref: string | null = null;
      if (l.entityType === "member") member = name(oid(l.entityId));
      else if (l.entityType === "upadRequest") member = name(inRequest(l));
      else if (l.entityType === "payment") {
        const p = find(payments, l.entityId);
        member = p ? (name(p.memberId) ?? p.payerName ?? null) : null;
        amountPaise = p?.amountPaise ?? amountPaise;
      } else if (l.entityType === "fundLoan") {
        const f = find(loans, l.entityId);
        member = f ? name(f.memberId) : null;
        ref = f?.number ?? null;
        if (l.action === "fundLoan.cancel") amountPaise = f?.principalPaise ?? amountPaise;
      } else if (l.entityType === "withdrawal") {
        const w = find(withdrawals, l.entityId);
        member = w ? name(w.memberId) : null;
        amountPaise = w?.amountPaise ?? amountPaise;
      }
      const closed = l.action === "month.close" || l.action === "month.reopen" ? (l.after as { closedThrough?: Date | null } | undefined)?.closedThrough ?? null : null;
      return {
        _id: l._id,
        at: l.createdAt,
        action: l.action,
        by: actors.find((a) => a._id.equals(l.actorId ?? undefined))?.name ?? null,
        member,
        amountPaise,
        ref,
        reason: l.reason ?? null,
        closedThrough: closed,
      };
    }),
  };
}
