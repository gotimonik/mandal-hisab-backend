import { describe, expect, it } from "vitest";
import { chargeIn, type Charge } from "@/services/month-dues.service";

const c = (month: string, paid: [string, number][], amountPaise = 1000): Charge => ({ memberId: "m", kind: "interest", month, amountPaise, paid: paid.map(([m, a]) => ({ month: m, amountPaise: a })) });

describe("a charge in a month's figures", () => {
  it("paid ahead: advance in the month it came, paid (not pending) in its own month", () => {
    const x = c("2026-12", [["2026-10", 1000]]);
    expect(chargeIn(x, "2026-10")).toMatchObject({ advancePaise: 1000, duePaise: 0, pendingAtEndPaise: 0 });
    expect(chargeIn(x, "2026-11")).toMatchObject({ advancePaise: 0, pendingAtEndPaise: 0 });
    expect(chargeIn(x, "2026-12")).toMatchObject({ interestDuePaise: 1000, paidForMonthPaise: 1000, paidAheadBeforePaise: 1000, pendingAtEndPaise: 0 });
  });
  it("paid late in parts: pending falls month by month", () => {
    const x = c("2026-10", [["2026-10", 200], ["2026-12", 300]]);
    expect(chargeIn(x, "2026-10")).toMatchObject({ pendingAtEndPaise: 800, pendingNowPaise: 500 });
    expect(chargeIn(x, "2026-11")).toMatchObject({ pendingBeforePaise: 800, oldCollectedPaise: 0, pendingAtEndPaise: 800 });
    expect(chargeIn(x, "2026-12")).toMatchObject({ pendingBeforePaise: 800, oldInterestCollectedPaise: 300, pendingAtEndPaise: 500 });
  });
});
