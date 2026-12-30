import { z } from "zod";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { audit } from "@/lib/audit";
import { badRequest } from "@/lib/errors";
import { todayIn } from "@/lib/dates";
import { optText, reason } from "@/validators/common";
import { availableCashPaise } from "./account.service";
import { firstOfMonth, lastOfMonth, month, monthOf } from "./monthly.service";

/**
 * Month-end close. The admin goes through a short checklist for a month that has ended
 * (payments still to verify, hapta still unpaid, the cash counted), then closes it: from then on
 * nothing dated in it, or in any month before it, can be recorded, changed or reversed
 * (lib/month-lock). An admin can reopen it, with a reason, to correct something.
 */

const prev = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
};
const next = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7);
};

export const MonthQuery = z.object({ month: month.optional() });
export const CloseSchema = z.object({ month, note: optText(300) });
export const ReopenSchema = z.object({ month, reason });

export async function monthCloseStatus(ctx: OrgContext, q: z.infer<typeof MonthQuery>) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const current = monthOf(today);
  const closedThrough = ctx.org.settings.closedThrough ?? null;
  const closedMonth = closedThrough ? monthOf(closedThrough) : null;
  // by default: the first month not yet closed (that has ended), else last month
  const suggested = closedMonth && next(closedMonth) < current ? next(closedMonth) : prev(current);
  const m = q.month ?? suggested;
  const from = firstOfMonth(m);
  const to = lastOfMonth(m);
  const [pendingPayments, pendingClaims, unpaid, receipts, cashPaise] = await Promise.all([
    c.payments.countDocuments({ organizationId: ctx.orgId, status: "pending", date: { $lte: to } }),
    c.upadPaymentClaims.countDocuments({ organizationId: ctx.orgId, status: "pending", date: { $lte: to } }),
    c.installments
      .aggregate<{ members: string[]; paise: number }>([
        { $match: { organizationId: ctx.orgId, state: "active", dueDate: { $gte: from, $lte: to }, $expr: { $lt: [{ $add: ["$paidPaise", "$penaltyPaidPaise"] }, { $add: ["$amountPaise", "$penaltyPaise"] }] } } },
        { $group: { _id: null, members: { $addToSet: "$memberId" }, paise: { $sum: { $subtract: [{ $add: ["$amountPaise", "$penaltyPaise"] }, { $add: ["$paidPaise", "$penaltyPaidPaise"] }] } } } },
      ])
      .toArray(),
    c.receipts
      .aggregate<{ paise: number; n: number }>([
        { $match: { organizationId: ctx.orgId, date: { $gte: from, $lte: to }, status: { $ne: "cancelled" }, sourceType: { $ne: "withdrawal" } } },
        { $group: { _id: null, paise: { $sum: "$amountPaise" }, n: { $sum: 1 } } },
      ])
      .toArray(),
    availableCashPaise(ctx.orgId),
  ]);
  const ended = m < current;
  const isClosed = !!closedMonth && m <= closedMonth;
  const toVerify = pendingPayments + pendingClaims;
  return {
    month: m,
    current,
    closedThrough: closedMonth,
    isClosed,
    ended,
    /** what stops the close (nothing else does: unpaid hapta stays due and is collected later) */
    blockers: [...(!ended ? ["notEnded"] : []), ...(toVerify > 0 ? ["toVerify"] : [])],
    toVerify,
    /** of those, payments towards upad (answered on the Upad page) */
    toVerifyUpad: pendingClaims,
    haptaUnpaid: { paise: unpaid[0]?.paise ?? 0, members: unpaid[0]?.members.length ?? 0 },
    collected: { paise: receipts[0]?.paise ?? 0, receipts: receipts[0]?.n ?? 0 },
    cashPaise,
    canReopen: isClosed && ctx.can("org.settings.manage"),
    canClose: !isClosed && ended && toVerify === 0 && ctx.can("org.settings.manage"),
  };
}

export async function closeMonth(ctx: OrgContext, input: z.infer<typeof CloseSchema>) {
  const s = await monthCloseStatus(ctx, { month: input.month });
  if (s.isClosed) return { closedThrough: s.closedThrough, duplicate: true };
  if (!s.ended) throw badRequest("A month can be closed only after it has ended");
  if (s.toVerify > 0) throw badRequest("Verify or reject the payments waiting for verification first");
  const c = await cols();
  const through = lastOfMonth(input.month);
  await c.organizations.updateOne({ _id: ctx.orgId }, { $set: { "settings.closedThrough": through, updatedAt: new Date() } });
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "month.close", entityType: "organization", entityId: ctx.orgId, before: { closedThrough: ctx.org.settings.closedThrough ?? null }, after: { closedThrough: through, note: input.note } });
  return { closedThrough: input.month };
}

export async function reopenMonth(ctx: OrgContext, input: z.infer<typeof ReopenSchema>) {
  const closed = ctx.org.settings.closedThrough;
  if (!closed || input.month > monthOf(closed)) throw badRequest("That month isn't closed");
  const c = await cols();
  // reopening a month reopens every month after it too
  const before = prev(input.month);
  const through = lastOfMonth(before);
  await c.organizations.updateOne({ _id: ctx.orgId }, { $set: { "settings.closedThrough": through, updatedAt: new Date() } });
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "month.reopen", entityType: "organization", entityId: ctx.orgId, before: { closedThrough: closed }, after: { closedThrough: through }, reason: input.reason });
  return { closedThrough: before };
}
