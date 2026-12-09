import { describe, expect, it } from "vitest";
import { monthBill, qtyOn, type HouseholdCalc } from "@/lib/household";

const milk: HouseholdCalc = { pricing: "unit", qty: 1, ratePaise: 6400, cutPerLeavePaise: 0, offDays: [], startDate: "2026-12-01", days: {} };

describe("household hisab bills", () => {
  it("milk: price × litres, with the days that were different", () => {
    const s = { ...milk, days: { "2026-12-03": 0, "2026-12-04": 1.5, "2026-12-05": 0.5 } };
    // 31 days usual 1 L → 31 − 1 + 0.5 − 0.5 = 30 L
    expect(monthBill(s, "2026-12")).toMatchObject({ units: 30, amountPaise: 192000, leaves: 1, changed: 3, counted: 31 });
    expect(monthBill(s, "2026-12", "2026-12-05")).toMatchObject({ units: 4, amountPaise: 25600 });
    expect(qtyOn(s, "2026-11-30")).toBe(0);
  });
  it("starts counting on the start day, and has nothing on weekly off days", () => {
    const paper = { ...milk, ratePaise: 500, startDate: "2026-12-15", offDays: [0] };
    // 15–31 Dec = 17 days, Sundays 20 and 27 off
    expect(monthBill(paper, "2026-12")).toMatchObject({ units: 15, amountPaise: 7500, counted: 17 });
    expect(qtyOn(paper, "2026-12-20")).toBe(0);
    expect(qtyOn({ ...paper, days: { "2026-12-20": 1 } }, "2026-12-20")).toBe(1);
  });
  it("maid: the monthly amount, part month from the start day, less a cut per leave", () => {
    const maid: HouseholdCalc = { pricing: "month", qty: 1, ratePaise: 300000, cutPerLeavePaise: 10000, offDays: [0], startDate: "2026-12-01", days: { "2026-12-08": 0, "2026-12-13": 0 } };
    // 13 Dec is a Sunday (already off): only one leave
    expect(monthBill(maid, "2026-12")).toMatchObject({ leaves: 1, amountPaise: 290000 });
    expect(monthBill({ ...maid, startDate: "2026-12-17", days: {} }, "2026-12")).toMatchObject({ amountPaise: Math.round((300000 * 15) / 31) });
  });
  it("water cans only on the days marked", () => {
    const water: HouseholdCalc = { ...milk, qty: 0, ratePaise: 3000, days: { "2026-12-02": 1, "2026-12-09": 2 } };
    expect(monthBill(water, "2026-12")).toMatchObject({ units: 3, amountPaise: 9000, leaves: 0 });
  });
});
