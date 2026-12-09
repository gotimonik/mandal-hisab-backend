import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin } from "../helpers/api";
import { cols } from "@/lib/collections";
import { formatDateOnly, todayIn } from "@/lib/dates";
import { dueAt } from "@/services/personal-reminders.service";
import { runEveningNudges } from "@/services/personal-nudge.service";

/** The evening "did you note today's spending?" push: once a day, after the time picked, only when needed. */
describe("Personal Hisab evening reminder", () => {
  let quiet: { token: string; userId: string };
  let busy: { token: string; userId: string };
  const today = todayIn("Asia/Kolkata");
  const at = (time: string) => dueAt(today, time);
  const nudges = async (userId: string) => (await cols()).notifications.countDocuments({ userId: new ObjectId(userId), type: "personal.nudge" });

  beforeAll(async () => {
    quiet = await registerAndLogin("Quiet Day");
    busy = await registerAndLogin("Busy Day");
    for (const u of [quiet, busy]) {
      const s = await ok(api("PATCH", "/me/personal/settings", { token: u.token, body: { nudgeTime: "20:30" } }));
      expect(s.nudgeTime).toBe("20:30");
    }
    const sync = await ok(api("GET", "/me/personal/sync", { token: busy.token }));
    expect(sync.settings.nudgeTime).toBe("20:30");
    const wallet = sync.wallets[0]._id;
    const cat = sync.categories.find((k: any) => k.kind === "expense")._id;
    await ok(api("POST", "/me/personal/entries", { token: busy.token, body: { type: "expense", amount: "50", date: formatDateOnly(today), walletId: wallet, categoryId: cat, idempotencyKey: "nudge-test-1" } }));
  });

  it("waits for the time, then pushes once — only to whoever noted nothing today", async () => {
    await runEveningNudges(at("20:00"));
    expect(await nudges(quiet.userId)).toBe(0);
    await runEveningNudges(at("20:45"));
    await runEveningNudges(at("21:30"));
    expect(await nudges(quiet.userId)).toBe(1);
    expect(await nudges(busy.userId)).toBe(0);
  });

  it("reminds about udhar due today even when spending was noted", async () => {
    const p = await ok(api("POST", "/me/personal/udhar", { token: busy.token, body: { name: "Mahesh" } }));
    await ok(api("POST", `/me/personal/udhar/${p.item._id}/lines`, { token: busy.token, body: { type: "gave", amount: "500", date: formatDateOnly(today) } }));
    await ok(api("PATCH", `/me/personal/udhar/${p.item._id}`, { token: busy.token, body: { remindOn: formatDateOnly(today) } }));
    await (await cols()).users.updateOne({ _id: new ObjectId(busy.userId) }, { $set: { personalNudgeSentOn: null } });
    await runEveningNudges(at("21:00"));
    const n = await (await cols()).notifications.findOne({ userId: new ObjectId(busy.userId), type: "personal.nudge" });
    expect(n).toBeTruthy();
  });

  it("turns off", async () => {
    const s = await ok(api("PATCH", "/me/personal/settings", { token: quiet.token, body: { nudgeTime: null } }));
    expect(s.nudgeTime).toBeNull();
    expect((await api("PATCH", "/me/personal/settings", { token: quiet.token, body: { nudgeTime: "25:00" } })).status).toBe(422);
  });
});
