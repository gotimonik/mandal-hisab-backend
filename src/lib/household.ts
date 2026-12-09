/**
 * Household hisab (milk, newspaper, maid, water …): how much was taken on a day and what a
 * month's bill comes to. Kept the same in the API (src/lib/household.ts) and the app
 * (features/personal/offline/household.ts) — the phone works bills out offline.
 *
 * Dates are "YYYY-MM-DD", months "YYYY-MM". Quantities have at most 2 decimals (½ litre = 0.5)
 * and are added in hundredths, so the sums never drift.
 */

export const HOUSEHOLD_KINDS = ["milk", "newspaper", "maid", "water", "other"] as const;
export type HouseholdKind = (typeof HOUSEHOLD_KINDS)[number];
export const HOUSEHOLD_UNITS = ["litre", "packet", "paper", "can", "visit", "piece"] as const;
export type HouseholdUnit = (typeof HOUSEHOLD_UNITS)[number];

export interface HouseholdCalc {
  /** "unit": price × what was taken (milk, water). "month": a fixed monthly amount, less a cut per leave (maid). */
  pricing: "unit" | "month";
  /** usual quantity a day (0 = only on the days marked) */
  qty: number;
  /** per unit, or per month */
  ratePaise: number;
  /** "month": taken off for each day off beyond the weekly off days (0 = none) */
  cutPerLeavePaise: number;
  /** weekdays with nothing usually (0 = Sunday) */
  offDays: number[];
  /** counting starts on this day */
  startDate: string;
  /** days that were different from usual: date → quantity (0 = none / on leave) */
  days: Record<string, number>;
}

const hundredths = (n: number) => Math.round(n * 100);
const pad = (n: number) => String(n).padStart(2, "0");

export function daysInMonth(month: string): number {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** What is usually taken on this day (weekly off days have none). */
export const usualOn = (s: HouseholdCalc, date: string) => (s.offDays.includes(weekdayOf(date)) ? 0 : s.qty);

/** What was taken on this day. */
export function qtyOn(s: HouseholdCalc, date: string): number {
  if (date < s.startDate) return 0;
  return s.days[date] ?? usualOn(s, date);
}

/** A month's bill (only up to `upTo` for "so far"). */
export function monthBill(s: HouseholdCalc, month: string, upTo?: string) {
  const dim = daysInMonth(month);
  let units = 0;
  let counted = 0;
  let leaves = 0;
  let changed = 0;
  for (let d = 1; d <= dim; d++) {
    const date = `${month}-${pad(d)}`;
    if (upTo && date > upTo) break;
    if (date < s.startDate) continue;
    counted++;
    const usual = usualOn(s, date);
    const set = s.days[date];
    const q = set ?? usual;
    units += hundredths(q);
    if (set !== undefined && set !== usual) changed++;
    if (usual > 0 && q === 0) leaves++;
  }
  const amountPaise = s.pricing === "unit" ? Math.round((units * s.ratePaise) / 100) : Math.max(0, Math.round((s.ratePaise * counted) / dim) - leaves * s.cutPerLeavePaise);
  return { units: units / 100, counted, leaves, changed, amountPaise };
}
