import { badRequest } from "@/lib/errors";
import { monthLabel } from "@/lib/dates";

/**
 * Month-end close: once an admin closes a month, money dated in it (or any earlier month) can't
 * be recorded, changed or reversed — so a closed month's hisab can't change by mistake. Checked
 * where every posting is made (ledger + member savings), so no screen can get round it.
 */
export function assertMonthOpen(org: { settings?: { closedThrough?: Date | null } }, date: Date) {
  const closed = org.settings?.closedThrough;
  if (closed && date <= closed) {
    throw badRequest(`${monthLabel(closed)} is closed. Ask an admin to reopen it in Month close to record or change anything dated ${monthLabel(date)}.`);
  }
}
