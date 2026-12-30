import { cols } from "@/lib/collections";
import { formatDateOnly, todayIn, utcAddDays } from "@/lib/dates";
import { copy } from "./notification-copy";
import { notify } from "./notification.service";
import { dueAt } from "./personal-reminders.service";

const TZ = "Asia/Kolkata";
/** Sunday evening: the week is nearly over and the next one can still be planned */
const TIME = "19:00";

/**
 * "Your week: ₹4,200 spent, ₹800 less than last week" — for people who turned it on in Personal
 * Hisab: once, on Sunday evening, for the week from Monday (main book). Nothing is sent when
 * nothing was spent. Run every few minutes with the reminders.
 */
export async function runWeeklySummaries(now = new Date()) {
  const today = todayIn(TZ, now);
  if (today.getUTCDay() !== 0 || dueAt(today, TIME).getTime() > now.getTime()) return { weeklySent: 0 };
  const c = await cols();
  const monday = utcAddDays(today, -6);
  const before = utcAddDays(monday, -7);
  const due = { personalWeekly: true, $or: [{ personalWeeklySentOn: { $exists: false } }, { personalWeeklySentOn: null }, { personalWeeklySentOn: { $lt: today } }] };
  let sent = 0;
  for await (const u of c.users.find(due, { projection: { _id: 1 } })) {
    try {
      // claim the week first, so two runs at once send one
      if (!(await c.users.updateOne({ ...due, _id: u._id }, { $set: { personalWeeklySentOn: today } })).modifiedCount) continue;
      const rows = await c.personalEntries
        .aggregate<{ _id: boolean; total: number }>([
          { $match: { userId: u._id, type: "expense", date: { $gte: before, $lte: today } } },
          { $group: { _id: { $gte: ["$date", monday] }, total: { $sum: "$amountPaise" } } },
        ])
        .toArray();
      const spent = rows.find((r) => r._id)?.total ?? 0;
      const last = rows.find((r) => !r._id)?.total ?? 0;
      if (!spent) continue;
      const created = await notify({
        organizationId: null,
        userId: u._id,
        type: "personal.weekly",
        copy: copy("personal.weekly", { spentPaise: spent, compared: last ? 1 : 0, lessPaise: last ? Math.max(0, last - spent) : 0, morePaise: last ? Math.max(0, spent - last) : 0 }, "INR"),
        link: `/personal/week?w=${formatDateOnly(monday)}`,
        dedupeKey: `ph-week:${formatDateOnly(monday)}`,
      });
      if (created) sent++;
    } catch (e) {
      console.error("[personal-weekly]", u._id.toHexString(), e);
    }
  }
  return { weeklySent: sent };
}
