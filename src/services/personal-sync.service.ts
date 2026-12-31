import { createHash } from "node:crypto";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { formatDateOnly } from "@/lib/dates";
import type { AuthContext } from "@/lib/auth";
import type { PersonalEntryDoc, PersonalReminderDoc } from "@/types/models";
import { billRefOut } from "./personal-bills.service";
import { listBooks, realUserId } from "./personal-books.service";
import { familyOf } from "./personal-family.service";
import { getMandalSync, syncMandal } from "./personal-mandal.service";
import { listReminders } from "./personal-reminders.service";
import { householdRaw } from "./personal-household.service";
import { udharRaw } from "./personal-udhar.service";
import { loanRaw } from "./personal-loans.service";
import { occasionRaw } from "./personal-occasions.service";
import { ensureSetup, listCategories, listWallets } from "./personal.service";
import { myMandals } from "./cross-mandal.service";

/**
 * Personal Hisab on the phone: the app keeps a copy of a book and works on it offline.
 *
 * GET /me/personal/sync gives the book's wallets, categories, settings and reminders in full
 * (they are small) and the entries changed since the last sync. Deletions aren't kept as
 * records: instead every answer carries the count and a hash of all the book's entry ids; when
 * the phone's copy doesn't match, it asks again with ids=1 and drops what is gone.
 *
 * Changes made offline come back through the usual entry endpoints (with the id the phone made
 * and an idempotency key), so nothing about saving is different here.
 */

export const SyncQuery = z.object({
  since: z.iso.datetime().optional(),
  ids: z.enum(["1"]).optional(),
  /** also my hisab in each of my Mandals (savings, upad, what's due) — the phone asks every few minutes, not every sync */
  mandals: z.enum(["1"]).optional(),
});

/** a little overlap, so a write landing during the previous sync is never missed */
const OVERLAP_MS = 2 * 60_000;

const entryRaw = (e: PersonalEntryDoc) => ({
  _id: e._id.toHexString(),
  type: e.type,
  amountPaise: e.amountPaise,
  date: formatDateOnly(e.date),
  walletId: e.walletId.toHexString(),
  toWalletId: e.toWalletId ? e.toWalletId.toHexString() : null,
  categoryId: e.categoryId ? e.categoryId.toHexString() : null,
  note: e.note ?? null,
  bill: billRefOut(e.bill),
  source: e.source ? { organizationId: e.source.organizationId.toHexString(), kind: e.source.kind, part: e.source.part } : null,
  udhar: e.udhar ? { personId: e.udhar.personId.toHexString(), lineId: e.udhar.lineId.toHexString() } : null,
  /** who added it (family books); null = the book's owner */
  by: e.addedBy ? e.addedBy.toHexString() : null,
  createdAt: e.createdAt.toISOString(),
});

/** A reminder as stored, so the phone can work out "due today", "paid → next month" … offline. */
const reminderRaw = (r: PersonalReminderDoc) => ({
  _id: r._id.toHexString(),
  kind: r.kind ?? "pay",
  title: r.title,
  note: r.note ?? null,
  person: r.person ?? null,
  phone: r.phone ?? null,
  amountPaise: r.amountPaise ?? null,
  categoryId: r.categoryId ? r.categoryId.toHexString() : null,
  walletId: r.walletId ? r.walletId.toHexString() : null,
  repeat: r.repeat,
  dueDate: formatDateOnly(r.dueDate),
  time: r.time,
  anchorDay: r.anchorDay,
  remindBeforeMinutes: r.remindBeforeMinutes,
  notifiedFor: r.notifiedFor ? formatDateOnly(r.notifiedFor) : null,
  isActive: r.isActive,
  lastPaidDate: r.lastPaidDate ? formatDateOnly(r.lastPaidDate) : null,
});

/** sha1 of the sorted ids joined with "," — the phone works out the same for its copy */
export const idsHash = (ids: string[]) => createHash("sha1").update([...ids].sort().join(",")).digest("hex");

export async function pull(auth: AuthContext, q: z.infer<typeof SyncQuery>) {
  await ensureSetup(auth);
  await syncMandal(auth).catch((e) => console.error("[mandal-sync]", e));
  const c = await cols();
  const userId = auth.user._id;
  const serverTime = new Date();
  const since = q.since ? new Date(new Date(q.since).getTime() - OVERLAP_MS) : null;

  const [wallets, categories, entries, idDocs, orgIds, reminders, reminderDocs, mandalSync, books, household, udhar, occasions, loans] = await Promise.all([
    listWallets(auth),
    listCategories(auth),
    c.personalEntries.find({ userId, ...(since ? { updatedAt: { $gte: since } } : {}) }).toArray(),
    c.personalEntries.find({ userId }, { projection: { _id: 1 } }).toArray(),
    c.personalEntries.distinct("source.organizationId", { userId, "source.organizationId": { $exists: true } }),
    listReminders(auth),
    c.personalReminders.find({ userId }).toArray(),
    getMandalSync(auth).catch(() => null),
    listBooks(auth),
    c.personalHousehold.find({ userId }).sort({ createdAt: 1, _id: 1 }).toArray(),
    c.personalUdhar.find({ userId }).sort({ updatedAt: -1, _id: 1 }).toArray(),
    c.personalOccasions.find({ userId }).sort({ from: -1, _id: 1 }).toArray(),
    c.personalLoans.find({ userId }).sort({ createdAt: 1, _id: 1 }).toArray(),
  ]);
  // Mandal money belongs to the person's main book only (like copying Mandal money in)
  const isMain = auth.personal?.isMain ?? true;
  const mandals = q.mandals && isMain ? await myMandals(auth).catch((e) => (console.error("[personal-sync] mandals", e), null)) : null;
  const orgs = orgIds.length ? await c.organizations.find({ _id: { $in: orgIds } }, { projection: { name: 1 } }).toArray() : [];
  const ids = idDocs.map((d) => d._id.toHexString());

  return {
    serverTime: serverTime.toISOString(),
    full: !since,
    /** whose copy this is, and which book (the main book's id is the person's own id) */
    user: realUserId(auth).toHexString(),
    book: { id: userId.toHexString(), name: auth.personal?.bookName ?? "Personal", isMain: auth.personal?.isMain ?? true, /** shared with the family: who is in it; null for any other book */ family: await familyOf(auth) },
    person: auth.user.name,
    wallets: wallets.wallets,
    categories: categories.categories,
    settings: { monthlyBudgetPaise: categories.monthlyBudgetPaise, budgetAlerts: categories.budgetAlerts, nudgeTime: isMain ? (auth.user.personalNudgeTime ?? null) : null, weekly: isMain && !!auth.user.personalWeekly, salaryDay: auth.user.personalSalaryDay ?? null },
    reminders,
    /** the same reminders as stored (the phone works out their status itself) */
    reminderDocs: reminderDocs.map(reminderRaw),
    mandalSync,
    /** all the person's books (for switching, adding and renaming offline) */
    books: { activeId: books.activeId.toHexString(), max: books.max, books: books.books.map((b) => ({ _id: b._id.toHexString(), name: b.name, isMain: b.isMain, shared: b.shared, mine: b.mine })) },
    mandalNames: Object.fromEntries(orgs.map((o) => [o._id.toHexString(), o.name])),
    /** asked with mandals=1, main book only: my hisab in each Mandal I'm a member of (undefined = not asked) */
    mandals: mandals
      ? {
          at: serverTime.toISOString(),
          items: mandals.items.flatMap((m) =>
            m.linked
              ? [{ organizationId: m._id.toHexString(), name: m.name, currency: m.currency, savingsPaise: m.savingsPaise, upadPaise: m.upadPaise, haptaDuePaise: m.haptaDuePaise, haptaDueMonths: m.haptaDueMonths, upadInterestDuePaise: m.upadInterestDuePaise, upadInstallmentDuePaise: m.upadInstallmentDuePaise, payNowPaise: m.payNowPaise, nextHapta: m.nextHapta, nextUpad: m.nextUpad }]
              : [],
          ),
        }
      : undefined,
    /** household hisab (milk, maid …), in full: small */
    household: household.map(householdRaw),
    /** udhar (lent / borrowed), in full */
    udhar: udhar.map(udharRaw),
    /** occasion budgets (the phone adds up the spending) */
    occasions: occasions.map(occasionRaw),
    /** loans, as stored (the phone works out what is left) */
    loans: loans.map(loanRaw),
    entries: entries.map(entryRaw),
    entryCount: ids.length,
    entryHash: idsHash(ids),
    ids: q.ids ? ids : undefined,
  };
}
