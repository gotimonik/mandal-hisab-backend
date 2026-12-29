import { beforeAll, describe, expect, it } from "vitest";
import { api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

/** Monthly summary: due, paid and pending as they stood at the end of each month. */

const thisMonth = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 7);
const addMonths = (m: string, n: number) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7);
};
const [m3, m2, m1] = [-3, -2, -1].map((n) => addMonths(thisMonth(), n));

describe("dues month by month", () => {
  let orgId: string;
  let token: string;
  let asha: string;
  const get = (p: string) => ok(api("GET", `/orgs/${orgId}${p}`, { token }));
  const pay = (hapta: string, date: string) => ok(api("POST", `/orgs/${orgId}/members/${asha}/collect`, { token, body: { hapta, date, idempotencyKey: uniq("pay") } }));
  const row = async (m: string) => {
    const r = await get(`/monthly-report?month=${m}`);
    return { r, x: r.dues.rows.find((d: { memberId: string }) => d.memberId === asha) };
  };

  beforeAll(async () => {
    const admin = await registerAndLogin("Dues Admin");
    token = admin.token;
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Dues Mandal", monthlyHaptaAmount: "1000", haptaStartMonth: m3, creatorIsMember: false } }));
    orgId = org.id;
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${orgId}`, { token: pa.token, body: { action: "approve" } }));
    }
    asha = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Asha Patel", joiningDate: `${m3}-01` } })))._id;
    // hapta from the first month (a new member otherwise starts this month)
    await ok(api("POST", `/orgs/${orgId}/monthly-hapta/start`, { token, body: { startMonth: m3, founders: true } })).catch(() => null);
  });

  it("keeps the month's own pending, and shows old pending collected in the month it came in", async () => {
    expect((await row(m3)).x).toMatchObject({ duePaise: 100_000, paidForMonthPaise: 0, pendingAtEndPaise: 100_000 });
    await pay("400", `${m3}-20`);
    // two months later: clears the ₹600 left from the first month, and pays ₹500 of the second
    await pay("1100", `${m1}-15`);

    const a = (await row(m3)).x;
    expect(a).toMatchObject({ pendingBeforePaise: 0, duePaise: 100_000, paidForMonthPaise: 40_000, pendingAtEndPaise: 60_000, pendingNowPaise: 0 });
    const b = (await row(m2)).x;
    expect(b).toMatchObject({ pendingBeforePaise: 60_000, paidForMonthPaise: 0, oldCollectedPaise: 0, pendingOfMonthPaise: 100_000, pendingOldPaise: 60_000, pendingAtEndPaise: 160_000, pendingNowPaise: 50_000 });
    const { r, x } = await row(m1);
    expect(x).toMatchObject({ pendingBeforePaise: 160_000, duePaise: 100_000, paidForMonthPaise: 0, oldCollectedPaise: 110_000, oldHaptaCollectedPaise: 110_000, pendingAtEndPaise: 150_000, pendingNowPaise: 150_000 });
    // it is the same money as the cash box: nothing counted twice or left out
    const t = r.dues.totals;
    expect(t.paidForMonthPaise - t.paidAheadBeforePaise + t.oldHaptaCollectedPaise + t.advancePaise).toBe(r.cash.haptaCollectedPaise);
  });

  it("each month ends where the next begins", async () => {
    for (const [p, q] of [[m3, m2], [m2, m1], [m1, thisMonth()]]) expect((await row(q)).r.dues.totals.pendingBeforePaise).toBe((await row(p)).r.dues.totals.pendingAtEndPaise);
  });

  it("history: the last months newest first, and who paid which month", async () => {
    const h = await get(`/monthly-history?month=${m1}&months=2`);
    expect(h.months.map((x: { month: string }) => x.month)).toEqual([m1, m2]);
    expect(h.hasOlder).toBe(true);
    expect(h.months[0]).toMatchObject({ oldCollectedPaise: 110_000, pendingAtEndPaise: 150_000 });
    const all = await get(`/monthly-history?months=12`);
    expect(all.months).toHaveLength(4);
    expect(all.hasOlder).toBe(false);
    const cells = Object.fromEntries(all.members[0].months.map((x: { month: string; pendingPaise: number }) => [x.month, x.pendingPaise]));
    expect(cells).toEqual({ [m3]: 0, [m2]: 50_000, [m1]: 100_000, [thisMonth()]: 100_000 });
  });

  it("is in the CSV, and members cannot open it", async () => {
    const csv = (await api("GET", `/orgs/${orgId}/monthly-report?month=${m1}&format=csv`, { token })).data as string;
    expect(csv).toContain("Old pending collected");
    expect(csv).toMatch(/Asha Patel.*1100/);
    const other = await registerAndLogin("Outsider");
    expect((await api("GET", `/orgs/${orgId}/monthly-history`, { token: other.token })).status).toBeGreaterThanOrEqual(403);
  });
});
