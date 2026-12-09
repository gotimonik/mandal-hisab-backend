import { cols } from "@/lib/collections";
import { formatDateOnly, todayIn } from "@/lib/dates";
import { copy } from "./notification-copy";
import { notify } from "./notification.service";
import { dueAt } from "./personal-reminders.service";
import { udharBalance } from "./personal-udhar.service";

const TZ = "Asia/Kolkata";

/**
 * The evening reminder people turn on in Personal Hisab ("did you note today's spending?"):
 * once a day after the time they picked, only if nothing was noted today — or when someone's
 * udhar is to be asked for (or paid back) today. Run every few minutes with the reminders.
 */
export async function runEveningNudges(now = new Date()) {
  const c = await cols();
  const today = todayIn(TZ, now);
  // start of today in India, as an instant
  const dayStart = dueAt(today, "00:00");
  let sent = 0;
  const people = c.users.find(
    { personalNudgeTime: { $type: "string" }, $or: [{ personalNudgeSentOn: { $exists: false } }, { personalNudgeSentOn: null }, { personalNudgeSentOn: { $lt: today } }] },
    { projection: { _id: 1, personalNudgeTime: 1 } },
  );
  for await (const u of people) {
    try {
      if (dueAt(today, u.personalNudgeTime!).getTime() > now.getTime()) continue;
      // claim the day first, so two runs at once send one
      const claimed = await c.users.updateOne({ _id: u._id, $or: [{ personalNudgeSentOn: { $exists: false } }, { personalNudgeSentOn: null }, { personalNudgeSentOn: { $lt: today } }] }, { $set: { personalNudgeSentOn: today } });
      if (!claimed.modifiedCount) continue;
      const [noted, udhar] = await Promise.all([
        c.personalEntries.countDocuments({ userId: u._id, createdAt: { $gte: dayStart } }, { limit: 1 }),
        c.personalUdhar.find({ userId: u._id, isArchived: false, remindOn: { $lte: today } }, { projection: { lines: 1 } }).toArray(),
      ]);
      const udharDue = udhar.filter((x) => udharBalance(x) !== 0).length;
      if (noted && !udharDue) continue;
      const created = await notify({
        organizationId: null,
        userId: u._id,
        type: "personal.nudge",
        copy: copy("personal.nudge", { noted: noted ? 1 : 0, udharDue }, "INR"),
        link: udharDue && noted ? "/personal/udhar" : "/personal",
        dedupeKey: `ph-nudge:${formatDateOnly(today)}`,
      });
      if (created) sent++;
    } catch (e) {
      console.error("[personal-nudge]", u._id.toHexString(), e);
    }
  }
  return { nudgesSent: sent };
}
