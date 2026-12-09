import type { ClientSession, ObjectId } from "mongodb";
import { cols } from "@/lib/collections";
import { clampedDate, diffDays } from "@/lib/dates";
import { roundHalfUp } from "@/lib/money";
import { percentToRational } from "./interest";
import type { FundLoanDoc, OrganizationDoc } from "@/types/models";

/**
 * Upad interest "by days" on the Mandal's own monthly cycle (Mandal setting).
 *
 * The Mandal's month runs from one hapta due date to the next (meeting on the 20th → 20th to
 * 19th). The cycle follows each month's actual hapta due date, so when the hapta due day is
 * changed "from this month on", the cycles move with it and earlier months keep theirs.
 * A Mandal without monthly hapta uses its upad interest due day.
 *
 *  - Period YYYY-MM is the cycle that ENDS at that month's hapta due date: from the previous
 *    month's hapta due date up to the day before this month's. Its interest is due on that date.
 *  - Each day is charged on what was outstanding that day: the day the upad is given counts, a
 *    repayment counts from its own date. A full cycle at one balance is exactly balance × monthly
 *    rate (whatever its length); a part cycle is balance × rate × days / days in that cycle.
 *  - ₹25,000 at 1.25% given on 9 Dec (hapta due on the 20th): 9–19 Dec is 11 of the 30 days of
 *    the 20 Nov – 19 Dec cycle → ₹114.58 on 20 Dec, then ₹312.50 every month.
 *  - Rounded half-up to whole paise once per period.
 *
 * The method is fixed on the upad when it is given (`interestBy: "days"`); changing the setting
 * later doesn't touch running upads. Upads without it use whole calendar months.
 */

export type UpadInterestBy = "month" | "days";

type Period = string; // YYYY-MM

const ym = (p: Period) => p.split("-").map(Number) as [number, number];
const addPeriod = (p: Period, n: number) => {
  const [y, m] = ym(p);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
const periodOfMonth = (d: Date) => d.toISOString().slice(0, 7);

/** The Mandal's cycle dates: the day of the month each month's cycle ends (its hapta due day). */
export class CycleCalendar {
  /** `days`: hapta due day of the months that have hapta; `defaultDay` for the months that don't */
  constructor(
    private readonly days: ReadonlyMap<Period, number>,
    readonly defaultDay: number,
  ) {}

  /** A calendar with the same day every month. */
  static fixed(day: number) {
    return new CycleCalendar(new Map(), day);
  }

  dayOf(period: Period): number {
    return Math.min(28, Math.max(1, this.days.get(period) ?? this.defaultDay));
  }

  /** End of the cycle collected in `period` (exclusive) — also the date its interest is due. */
  end(period: Period): Date {
    const [y, m] = ym(period);
    return clampedDate(y, m - 1, this.dayOf(period));
  }

  /** First day of the cycle collected in `period`: the end of the one before. */
  start(period: Period): Date {
    return this.end(addPeriod(period, -1));
  }

  /** The period (cycle) a date falls in. */
  periodOf(date: Date): Period {
    const p = periodOfMonth(date);
    return date >= this.end(p) ? addPeriod(p, 1) : p;
  }

  /** Hapta due days by month, for the app's preview of a new upad. */
  toJSON() {
    return { days: Object.fromEntries(this.days), defaultDay: this.defaultDay };
  }
}

/**
 * The Mandal's calendar from its hapta: each month's hapta due date (the day most of that month's
 * hapta is due on — a few entries can be on another day, e.g. brought in from paper), and the
 * current hapta due day for months without hapta. No monthly hapta → the upad interest due day.
 */
export async function mandalCalendar(org: Pick<OrganizationDoc, "_id" | "settings">, session?: ClientSession): Promise<CycleCalendar> {
  const hapta = org.settings.monthlyHapta;
  if (!hapta?.schemeId) return CycleCalendar.fixed(org.settings.fundLoans.dueDay ?? 10);
  const c = await cols();
  const rows = await c.installments
    .aggregate<{ _id: { month: string; day: number }; n: number }>(
      [
        { $match: { organizationId: org._id, schemeId: hapta.schemeId as ObjectId, state: { $ne: "cancelled" }, amountSource: { $ne: "opening" } } },
        { $group: { _id: { month: { $dateToString: { format: "%Y-%m", date: "$dueDate" } }, day: { $dayOfMonth: "$dueDate" } }, n: { $sum: 1 } } },
      ],
      { session },
    )
    .toArray();
  const best = new Map<Period, { day: number; n: number }>();
  for (const r of rows) {
    const b = best.get(r._id.month);
    if (!b || r.n > b.n || (r.n === b.n && r._id.day < b.day)) best.set(r._id.month, { day: r._id.day, n: r.n });
  }
  return new CycleCalendar(new Map([...best].map(([m, b]) => [m, b.day])), hapta.dueDay ?? org.settings.fundLoans.dueDay ?? 10);
}

export interface DaysInterest {
  interestPaise: number;
  /** outstanding on the first day charged in the period */
  basisPaise: number;
  /** days charged (less than `cycleDays` in the cycle the upad was given or returned in) */
  days: number;
  cycleDays: number;
}

/**
 * Interest of one period for a "by days" upad.
 * `repayments` are the upad's valid principal repayments (any order, any dates).
 */
export function daysInterestFor(
  loan: Pick<FundLoanDoc, "principalPaise" | "date" | "monthlyRate">,
  cal: CycleCalendar,
  period: Period,
  repayments: { date: Date; principalPaise: number }[],
): DaysInterest {
  const start = cal.start(period);
  const end = cal.end(period);
  const cycleDays = diffDays(end, start);
  const from = loan.date > start ? loan.date : start;
  if (from >= end || cycleDays <= 0) return { interestPaise: 0, basisPaise: 0, days: 0, cycleDays: Math.max(0, cycleDays) };
  const outstanding = (d: Date) => loan.principalPaise - repayments.filter((p) => p.date <= d).reduce((t, p) => t + p.principalPaise, 0);
  // the balance changes only on repayment dates inside the period
  const cuts = [...new Set(repayments.filter((p) => p.date > from && p.date < end).map((p) => p.date.getTime()))].sort((a, b) => a - b).map((t) => new Date(t));
  const points = [from, ...cuts, end];
  let paiseDays = 0n;
  let days = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const bal = Math.max(0, outstanding(points[i]));
    const n = diffDays(points[i + 1], points[i]);
    if (bal > 0) days += n;
    paiseDays += BigInt(bal) * BigInt(n);
  }
  const r = percentToRational(loan.monthlyRate);
  const interestPaise = Number(roundHalfUp(paiseDays * r.num, r.den * BigInt(cycleDays)));
  return { interestPaise, basisPaise: Math.max(0, outstanding(from)), days, cycleDays };
}

/** The upad uses the cycle "by days" method (fixed on it when given). */
export function isByDays(loan: Pick<FundLoanDoc, "interestBy">): boolean {
  return loan.interestBy === "days";
}

/**
 * The last period a by-days upad has a due for today. A cycle's interest is final — and falls
 * due — on the date that ends it, so dues exist for the cycles that have ended. Once the upad is
 * fully returned nothing can change any more, so the cycle of the last repayment is final too.
 */
export function lastDuePeriod(
  loan: Pick<FundLoanDoc, "principalPaise">,
  cal: CycleCalendar,
  today: Date,
  repayments: { date: Date; principalPaise: number }[],
): Period {
  const ended = addPeriod(cal.periodOf(today), -1);
  const returned = repayments.reduce((t, p) => t + p.principalPaise, 0);
  if (returned < loan.principalPaise || repayments.length === 0) return ended;
  const last = repayments.reduce((a, p) => (p.date > a ? p.date : a), repayments[0].date);
  const p = cal.periodOf(last);
  return p > ended ? p : ended;
}
