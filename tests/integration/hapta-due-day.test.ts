import { describe, expect, it } from "vitest";
import { api, makePlatformAdmin, ok, registerAndLogin } from "../helpers/api";

/** Changing the day of the month the hapta is due. */

const todayIST = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const thisMonth = () => todayIST().slice(0, 7);
const addMonths = (m: string, n: number) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7);
};

describe("hapta due day", () => {
  it("moves this month and later to the new day, keeps earlier months, and new members get it too", async () => {
    const admin = await registerAndLogin("Due Day Admin");
    const t = admin.token;
    const twoAgo = addMonths(thisMonth(), -2);
    const org = await ok(api("POST", "/organizations", { token: t, body: { name: "Due Day Mandal", monthlyHaptaAmount: "300", haptaStartMonth: twoAgo, haptaDueDay: 10 } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    const orgId = org.id as string;
    const dueDays = async (m: string) => [...new Set((await ok(api("GET", `/orgs/${orgId}/monthly?month=${m}`, { token: t }))).rows.map((r: any) => String(r.dueDate).slice(0, 10)))];
    await ok(api("POST", `/orgs/${orgId}/members`, { token: t, body: { name: "Asha Patel", joiningDate: `${twoAgo}-01` } }));
    expect(await dueDays(thisMonth())).toEqual([`${thisMonth()}-10`]);

    const r = await ok(api("POST", `/orgs/${orgId}/monthly-hapta/due-day`, { token: t, body: { dueDay: 5 } }));
    expect(r).toMatchObject({ dueDay: 5, fromMonth: thisMonth() });
    expect(r.entriesMoved).toBeGreaterThan(0);
    expect(await dueDays(thisMonth())).toEqual([`${thisMonth()}-05`]);
    expect(await dueDays(addMonths(thisMonth(), 1))).toEqual([`${addMonths(thisMonth(), 1)}-05`]);
    expect(await dueDays(twoAgo)).toEqual([`${twoAgo}-10`]);

    // a member added now gets the new day
    await ok(api("POST", `/orgs/${orgId}/members`, { token: t, body: { name: "Bharat Shah" } }));
    expect(await dueDays(thisMonth())).toEqual([`${thisMonth()}-05`]);

    // from the first month: every month moves
    await ok(api("POST", `/orgs/${orgId}/monthly-hapta/due-day`, { token: t, body: { dueDay: 15, fromMonth: twoAgo } }));
    expect(await dueDays(twoAgo)).toEqual([`${twoAgo}-15`]);
    expect(await dueDays(thisMonth())).toEqual([`${thisMonth()}-15`]);

    const bad = await api("POST", `/orgs/${orgId}/monthly-hapta/due-day`, { token: t, body: { dueDay: 30 } });
    expect(bad.status).toBe(422);
  });
});
