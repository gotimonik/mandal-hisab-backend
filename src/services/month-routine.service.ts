import { ObjectId } from "mongodb";
import { z } from "zod";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { todayIn } from "@/lib/dates";
import { badRequest, forbidden } from "@/lib/errors";
import { objectId } from "@/validators/common";
import { balanceOf } from "./account.service";
import { monthCloseStatus } from "./month-close.service";
import { monthDues } from "./month-dues.service";
import { month, monthOf } from "./monthly.service";

/**
 * The month, step by step, for whoever runs the Mandal: collect → remind → check payments → match
 * the cash → send the summary → close. Every step is worked out from the hisab itself; only what
 * the hisab can't know (who was reminded, the cash counted, the summary sent) is noted, on the
 * organization, so everyone running the Mandal sees the same list.
 */
export type RoutineKey = "collect" | "remind" | "verify" | "cash" | "summary" | "close";
/** later = nothing to do yet (before the due date, before the month ends) */
export type RoutineState = "done" | "todo" | "later";

/** someone reminded within these days isn't asked for again */
const REMIND_AGAIN_DAYS = 7;
/** reminding makes sense from this many days before the due date */
const REMIND_BEFORE_DAYS = 3;
/** up to this day of the month, last month is still being finished */
const LAST_MONTH_UNTIL = 10;
/** what is done first when several steps are open */
const FIRST: RoutineKey[] = ["verify", "remind", "collect", "cash", "summary", "close"];

export const RoutineQuery = z.object({ month: month.optional() });
export const RoutineMarkSchema = z
  .object({
    month: month.optional(),
    reminded: z.array(objectId).min(1).max(1000).optional(),
    /** the notes and coins counted, in paise */
    cashCountedPaise: z.number().int().min(0).max(1e13).optional(),
    summarySent: z.literal(true).optional(),
  })
  .refine((v) => v.reminded || v.cashCountedPaise !== undefined || v.summarySent, "Nothing to note");

const prevMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
};
/** the calendar day something happened on, where the Mandal is */
const dayOf = (ctx: OrgContext, at: Date) => at.toLocaleDateString("en-CA", { timeZone: ctx.org.settings.timezone });

/** Notes and coins only: the active cash accounts (null when the Mandal has none). */
async function cashInHand(ctx: OrgContext) {
  const c = await cols();
  const list = await c.financialAccounts.find({ organizationId: ctx.orgId, type: "cash", isActive: true }, { projection: { _id: 1 } }).toArray();
  if (!list.length) return null;
  return (await Promise.all(list.map((a) => balanceOf(ctx.orgId, a._id)))).reduce((a, b) => a + b, 0);
}

export async function monthRoutine(ctx: OrgContext, q: z.infer<typeof RoutineQuery>) {
  const today = todayIn(ctx.org.settings.timezone);
  const current = monthOf(today);
  const closedMonth = ctx.org.settings.closedThrough ? monthOf(ctx.org.settings.closedThrough) : null;
  const last = prevMonth(current);

  // in the first days of a month, the one just ended is still being finished
  let m = q.month ?? current;
  let dues: Awaited<ReturnType<typeof monthDues>> | null = null;
  if (!q.month && today.getUTCDate() <= LAST_MONTH_UNTIL && (!closedMonth || closedMonth < last)) {
    const d = await monthDues(ctx, last);
    if (d.totals.duePaise > 0) {
      m = last;
      dues = d;
    }
  }
  dues ??= await monthDues(ctx, m);
  const canCash = ctx.can("accounts.view");
  const [close, cashNow, c] = await Promise.all([monthCloseStatus(ctx, { month: m }), canCash ? cashInHand(ctx) : null, cols()]);
  // the organization as it is now: ctx may have been read before something was noted
  const routine = (await c.organizations.findOne({ _id: ctx.orgId }, { projection: { routine: 1 } }))?.routine;
  const noted = routine?.months?.[m];
  const ended = close.ended;

  const left = dues.rows.filter((r) => r.pendingNowPaise > 0);
  const leftPaise = left.reduce((s, r) => s + r.pendingNowPaise, 0);
  const asked = dues.rows.filter((r) => r.duePaise > 0 || r.pendingBeforePaise > 0).length;
  const since = Date.now() - REMIND_AGAIN_DAYS * 86_400_000;
  const reminded = new Map((routine?.reminded ?? []).map((r) => [r.memberId.toHexString(), r.at]));
  const toRemind = left.filter((r) => (reminded.get(r.memberId.toHexString())?.getTime() ?? 0) < since);

  const dueDay = ctx.org.settings.monthlyHapta?.dueDay ?? null;
  const early = m > current || (m === current && dueDay !== null && today.getUTCDate() < dueDay - REMIND_BEFORE_DAYS && dues.totals.pendingBeforePaise - dues.totals.oldCollectedPaise <= 0);

  // a count made before the month ended says nothing about how it ended; during the month it holds until money moves
  const count = noted?.cash ?? null;
  const countFresh = !!count && (ended ? dayOf(ctx, count.at).slice(0, 7) > m : count.bookPaise === cashNow);
  const cashOk = countFresh && count!.countedPaise === count!.bookPaise;

  const state = (done: boolean, later = false): RoutineState => (done ? "done" : later ? "later" : "todo");
  const everyonePaid = left.length === 0;
  const summaryDone = !!noted?.summaryAt && (!ended || dayOf(ctx, noted.summaryAt).slice(0, 7) > m);
  const steps: { key: RoutineKey; state: RoutineState }[] = [
    { key: "collect", state: state(everyonePaid, m > current) },
    { key: "remind", state: state(toRemind.length === 0, early) },
    { key: "verify", state: state(close.toVerify === 0) },
    ...(cashNow !== null ? [{ key: "cash" as const, state: state(cashOk, !ended && !everyonePaid) }] : []),
    { key: "summary", state: state(summaryDone, !ended) },
    { key: "close", state: state(close.isClosed, !ended) },
  ];
  // a closed month is finished, whatever is still owed for it is collected in the months after
  if (close.isClosed) for (const s of steps) if (s.key !== "collect") s.state = "done";
  const next = FIRST.find((k) => steps.some((s) => s.key === k && s.state === "todo")) ?? null;

  return {
    month: m,
    current,
    ended,
    /** nothing was asked for this month (before the hapta started): no routine to show */
    empty: asked === 0 && close.collected.receipts === 0,
    steps,
    next: close.isClosed ? null : next,
    collect: { asked, paid: asked - left.length, leftMembers: left.length, leftPaise, duePaise: dues.totals.duePaise, paidPaise: dues.totals.paidForMonthPaise },
    remind: { toRemind: toRemind.length, names: toRemind.slice(0, 3).map((r) => r.name), lastAt: left.reduce<Date | null>((a, r) => { const at = reminded.get(r.memberId.toHexString()); return at && (!a || at > a) ? at : a; }, null) },
    /** member id → when they were last reminded */
    reminded: Object.fromEntries([...reminded].map(([id, at]) => [id, at])),
    cash: cashNow === null ? null : { bookPaise: cashNow, counted: count ? { countedPaise: count.countedPaise, bookPaise: count.bookPaise, at: count.at, byName: count.byName } : null, fresh: countFresh },
    summaryAt: noted?.summaryAt ?? null,
    close,
  };
}

/** Note what the hisab can't know by itself. */
export async function markRoutine(ctx: OrgContext, input: z.infer<typeof RoutineMarkSchema>) {
  const c = await cols();
  const now = new Date();
  const m = input.month ?? (await monthRoutine(ctx, {})).month;
  if (m > monthOf(todayIn(ctx.org.settings.timezone))) throw badRequest("That month hasn't started yet");
  const where = { _id: ctx.orgId };
  if (input.reminded) {
    const ids = (await c.members.find({ organizationId: ctx.orgId, _id: { $in: input.reminded } }, { projection: { _id: 1 } }).toArray()).map((x) => x._id);
    // one line a member (the latest); lines past two months are dropped
    await c.organizations.updateOne(where, { $pull: { "routine.reminded": { $or: [{ memberId: { $in: ids } }, { at: { $lt: new Date(now.getTime() - 60 * 86_400_000) } }] } } } as never);
    if (ids.length) await c.organizations.updateOne(where, { $push: { "routine.reminded": { $each: ids.map((memberId: ObjectId) => ({ memberId, at: now })) } } } as never);
  }
  const set: Record<string, unknown> = {};
  if (input.cashCountedPaise !== undefined) {
    if (!ctx.can("accounts.view")) throw forbidden();
    const bookPaise = await cashInHand(ctx);
    if (bookPaise === null) throw badRequest("The Mandal has no cash account");
    set[`routine.months.${m}.cash`] = { countedPaise: input.cashCountedPaise, bookPaise, at: now, byName: ctx.user.name };
  }
  if (input.summarySent) set[`routine.months.${m}.summaryAt`] = now;
  if (Object.keys(set).length) await c.organizations.updateOne(where, { $set: set });
  return { ok: true, month: m };
}
