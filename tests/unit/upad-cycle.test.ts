import { describe, expect, it } from "vitest";
import { parseDateOnly as d } from "@/lib/dates";
import { CycleCalendar, daysInterestFor, lastDuePeriod } from "@/services/upad-cycle";

const loan = { principalPaise: 2_500_000, date: d("2026-12-09"), monthlyRate: "1.25" }; // ₹25,000 at 1.25% a month
const cal20 = CycleCalendar.fixed(20); // hapta due on the 20th

describe("the Mandal's cycle (hapta due date to hapta due date)", () => {
  it("names a cycle by the month of the hapta due date that ends it", () => {
    expect(cal20.periodOf(d("2026-12-09"))).toBe("2026-12");
    expect(cal20.periodOf(d("2026-12-19"))).toBe("2026-12");
    expect(cal20.periodOf(d("2026-12-20"))).toBe("2027-01");
    expect(cal20.periodOf(d("2026-12-31"))).toBe("2027-01");
    expect(cal20.start("2026-12")).toEqual(d("2026-11-20"));
    expect(cal20.end("2026-12")).toEqual(d("2026-12-20"));
    expect(CycleCalendar.fixed(1).start("2027-01")).toEqual(d("2026-12-01")); // due on the 1st = calendar months
  });

  it("follows each month's own hapta due date: moved from the 20th to the 22nd from January", () => {
    const cal = new CycleCalendar(new Map([["2026-11", 20], ["2026-12", 20], ["2027-01", 22], ["2027-02", 22]]), 22);
    expect(cal.start("2027-01")).toEqual(d("2026-12-20"));
    expect(cal.end("2027-01")).toEqual(d("2027-01-22")); // a 33-day cycle
    expect(cal.periodOf(d("2027-01-21"))).toBe("2027-01");
    expect(cal.periodOf(d("2027-01-22"))).toBe("2027-02");
    expect(cal.end("2027-06")).toEqual(d("2027-06-22")); // months without hapta yet: today's due day
    // a full cycle is still exactly the monthly rate, however long
    expect(daysInterestFor(loan, cal, "2027-01", [])).toMatchObject({ interestPaise: 31_250, days: 33, cycleDays: 33 });
  });
});

describe("interest by the day", () => {
  it("charges the part cycle it is given in for its days: 9–19 Dec = 11 of 30 days → ₹114.58", () => {
    expect(daysInterestFor(loan, cal20, "2026-12", [])).toEqual({ interestPaise: 11_458, basisPaise: 2_500_000, days: 11, cycleDays: 30 });
  });

  it("hapta due on the 21st or 22nd: 12 or 13 days → ₹125.00 / ₹135.42", () => {
    expect(daysInterestFor(loan, CycleCalendar.fixed(21), "2026-12", [])).toMatchObject({ interestPaise: 12_500, days: 12, cycleDays: 30 });
    expect(daysInterestFor(loan, CycleCalendar.fixed(22), "2026-12", [])).toMatchObject({ interestPaise: 13_542, days: 13, cycleDays: 30 });
  });

  it("charges a full cycle at the plain monthly rate → ₹312.50", () => {
    expect(daysInterestFor(loan, cal20, "2027-01", [])).toMatchObject({ interestPaise: 31_250, days: 31, cycleDays: 31 });
    expect(daysInterestFor(loan, cal20, "2027-03", [])).toMatchObject({ interestPaise: 31_250, cycleDays: 28 }); // 20 Feb – 19 Mar
    expect(daysInterestFor(loan, cal20, "2026-11", [])).toMatchObject({ interestPaise: 0, days: 0 }); // before it was given
  });

  it("a repayment counts from its own date: ₹10,000 back on 5 Jan → 16 days on ₹25,000 + 15 on ₹15,000 = ₹252.02", () => {
    const back = [{ date: d("2027-01-05"), principalPaise: 1_000_000 }];
    expect(daysInterestFor(loan, cal20, "2027-01", back)).toMatchObject({ interestPaise: 25_202, basisPaise: 2_500_000 });
    expect(daysInterestFor(loan, cal20, "2027-02", back)).toMatchObject({ interestPaise: 18_750, basisPaise: 1_500_000 }); // 1.25% of ₹15,000
  });

  it("a full repayment ends it: only the days before count", () => {
    const back = [{ date: d("2027-01-05"), principalPaise: 2_500_000 }];
    expect(daysInterestFor(loan, cal20, "2027-01", back)).toMatchObject({ interestPaise: 16_129, days: 16 }); // 312.50 × 16/31
    expect(daysInterestFor(loan, cal20, "2027-02", back)).toMatchObject({ interestPaise: 0, days: 0 });
  });

  it("given on the hapta due date itself: no part cycle, a full month on the next one", () => {
    const onDay = { ...loan, date: d("2026-12-20") };
    expect(cal20.periodOf(onDay.date)).toBe("2027-01");
    expect(daysInterestFor(onDay, cal20, "2027-01", [])).toMatchObject({ interestPaise: 31_250, days: 31 });
  });
});

describe("which cycles have a due", () => {
  it("the cycles that have ended; once fully returned, also the cycle of the last repayment", () => {
    expect(lastDuePeriod(loan, cal20, d("2026-12-19"), [])).toBe("2026-11"); // Dec's cycle still running
    expect(lastDuePeriod(loan, cal20, d("2026-12-20"), [])).toBe("2026-12"); // due today
    expect(lastDuePeriod(loan, cal20, d("2027-01-08"), [{ date: d("2027-01-05"), principalPaise: 1_000_000 }])).toBe("2026-12");
    expect(lastDuePeriod(loan, cal20, d("2027-01-08"), [{ date: d("2027-01-05"), principalPaise: 2_500_000 }])).toBe("2027-01");
  });
});
