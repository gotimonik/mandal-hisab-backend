import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin } from "../helpers/api";
import { cols } from "@/lib/collections";
import { formatDateOnly, todayIn, utcAddDays } from "@/lib/dates";
import { dueAt } from "@/services/personal-reminders.service";
import { runWeeklySummaries } from "@/services/personal-weekly.service";

/** The week's spending, on Sunday evening, for whoever turned it on. */
describe("Personal Hisab weekly summary", () => {
  const today = todayIn("Asia/Kolkata");
  // the last Sunday that has passed (entries can't be in the future)
  const sunday = utcAddDays(today, -(today.getUTCDay() || 7));
  const u: Record<string, { token: string; userId: string }> = {};
  const sent = async (n: string) => (await cols()).notifications.find({ userId: new ObjectId(u[n].userId), type: "personal.weekly" }).toArray();

  beforeAll(async () => {
    for (const n of ["on", "off", "quiet"]) u[n] = await registerAndLogin(`Weekly ${n}`);
    for (const n of ["on", "quiet"]) expect((await ok(api("PATCH", "/me/personal/settings", { token: u[n].token, body: { weekly: true } }))).weekly).toBe(true);
    for (const n of ["on", "off"]) {
      const s = await ok(api("GET", "/me/personal/sync", { token: u[n].token }));
      expect(s.settings.weekly).toBe(n === "on");
      const cat = s.categories.find((k: { kind: string }) => k.kind === "expense")._id;
      const spend = (amount: string, days: number) => ok(api("POST", "/me/personal/entries", { token: u[n].token, body: { type: "expense", amount, date: formatDateOnly(utcAddDays(sunday, days)), walletId: s.wallets[0]._id, categoryId: cat, idempotencyKey: `weekly-${n}-${days}` } }));
      await spend("300", 0); // Sunday itself
      await spend("200", -6); // Monday
      await spend("800", -7); // the Sunday before: last week
      await spend("999", -14); // older: in neither
    }
  });

  it("goes out once, on Sunday evening, to whoever wants it and spent something", async () => {
    await runWeeklySummaries(dueAt(utcAddDays(sunday, -1), "20:00"));
    await runWeeklySummaries(dueAt(sunday, "18:30"));
    expect(await sent("on")).toHaveLength(0);
    await Promise.all([runWeeklySummaries(dueAt(sunday, "19:05")), runWeeklySummaries(dueAt(sunday, "19:05"))]);
    await runWeeklySummaries(dueAt(sunday, "21:00"));
    const [n, ...more] = await sent("on");
    expect(more).toHaveLength(0);
    expect(n.title).toContain("₹500");
    expect(n.body).toContain("₹300");
    expect(n.body).toContain("less than last week");
    expect(n.link).toBe(`/personal/week?w=${formatDateOnly(utcAddDays(sunday, -6))}`);
    expect(await sent("off")).toHaveLength(0);
    expect(await sent("quiet")).toHaveLength(0);
  });

  it("turns off", async () => {
    expect((await ok(api("PATCH", "/me/personal/settings", { token: u.on.token, body: { weekly: false } }))).weekly).toBe(false);
  });
});
