import type { Router } from "@/lib/http";
import { csvResponse } from "@/lib/http";
import { parseObjectId } from "@/lib/auth";
import { toCsv } from "@/lib/csv";
import * as p from "@/services/personal.service";
import * as rem from "@/services/personal-reminders.service";
import * as hh from "@/services/personal-household.service";
import * as ud from "@/services/personal-udhar.service";
import * as oc from "@/services/personal-occasions.service";
import * as ms from "@/services/personal-mandal.service";
import * as bills from "@/services/personal-bills.service";
import * as books from "@/services/personal-books.service";
import * as ln from "@/services/personal-loans.service";
import * as family from "@/services/personal-family.service";
import { forbidden } from "@/lib/errors";
import * as sync from "@/services/personal-sync.service";
import type { ApiRequest } from "@/lib/http";
import { BILL_MAX_BYTES, BILL_TOO_BIG, formFile } from "@/services/upload.service";
import { z } from "zod";

/**
 * Personal Hisab: the signed-in person's own money book. User-level (req.auth()), never inside a
 * Mandal — the service filters every read and write by the caller's own user id.
 */
/** The signed-in person, scoped to the book this request is about (X-Personal-Book; main book by default). */
const pauth = async (req: ApiRequest) => {
  const asked = req.raw.headers.get("x-personal-book");
  const auth = await books.withBook(await req.auth(), asked);
  const path = req.raw.nextUrl.pathname;
  if (req.method !== "GET" && !/\/me\/personal\/books(\/|$)/.test(path)) {
    // a change made for a book this person isn't in any more must never land in their main book
    if (asked && /^[a-f0-9]{24}$/i.test(asked) && auth.personal!.bookId.toHexString() !== asked.toLowerCase()) throw forbidden("You are no longer in this book, so this change could not be saved");
    if (books.isJoined(auth) && !books.joinedMay(req.method, path)) throw forbidden("Only the person who made this family book can change this");
  }
  return auth;
};

export function registerPersonalRoutes(r: Router) {
  const base = "/me/personal";

  // books: separate hisabs under one login ("Personal", "Office" …)
  r.get(`${base}/books`, async (req) => books.listBooks(await pauth(req)));
  r.post(`${base}/books`, async (req) => books.createBook(await pauth(req), await req.body(books.BookCreateSchema)));
  r.patch(`${base}/books/:id`, async (req) => books.renameBook(await pauth(req), parseObjectId(req.params.id, "Book"), await req.body(books.BookSchema)));
  r.delete(`${base}/books/:id`, async (req) => books.deleteBook(await pauth(req), parseObjectId(req.params.id, "Book"), await req.body(books.BookDeleteSchema)));
  // start a book afresh: its entries, udhar, household, occasions and reminders go; wallets, categories and budgets stay
  r.post(`${base}/books/:id/reset`, async (req) => books.resetBook(await pauth(req), parseObjectId(req.params.id, "Book"), await req.body(books.BookResetSchema)));

  // family book: one book, several people (see personal-family.service)
  r.post(`${base}/books/:id/invite`, async (req) => family.makeInvite(await req.auth(), parseObjectId(req.params.id, "Book"), await req.body(family.InviteSchema)));
  r.delete(`${base}/books/:id/invite`, async (req) => family.stopInvite(await req.auth(), parseObjectId(req.params.id, "Book")));
  r.delete(`${base}/books/:id/members/:userId`, async (req) => family.removePerson(await req.auth(), parseObjectId(req.params.id, "Book"), parseObjectId(req.params.userId, "Person")));
  r.get(`${base}/family/:code`, async (req) => family.previewInvite(await req.auth(), req.params.code));
  r.post(`${base}/family/:code`, async (req) => family.joinFamily(await req.auth(), req.params.code));

  // the phone's offline copy of the book (see personal-sync.service)
  r.get(`${base}/sync`, async (req) => sync.pull(await pauth(req), req.queryAs(sync.SyncQuery)));

  r.get(`${base}/overview`, async (req) => p.overview(await pauth(req), req.queryAs(p.OverviewQuery)));
  r.get(`${base}/summary`, async (req) => p.summary(await pauth(req), req.queryAs(p.SummaryQuery)));
  r.get(`${base}/passbook`, async (req) => p.passbook(await pauth(req), req.queryAs(p.PassbookQuery)));

  r.get(`${base}/entries`, async (req) => {
    const auth = await pauth(req);
    const q = req.queryAs(p.EntryListQuery);
    if (q.format === "csv") {
      const t = await p.entriesCsv(auth, q);
      return csvResponse(`personal-hisab-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(t.headers, t.rows));
    }
    return p.listEntries(auth, q);
  });
  r.post(`${base}/entries`, async (req) => p.createEntry(await pauth(req), await req.body(p.EntrySchema)));
  r.patch(`${base}/entries/:id`, async (req) => p.updateEntry(await pauth(req), parseObjectId(req.params.id, "Entry"), await req.body(z.unknown())));
  r.delete(`${base}/entries/:id`, async (req) => p.deleteEntry(await pauth(req), parseObjectId(req.params.id, "Entry")));

  // bills: scan (upload + read), the monthly count, the file itself, and removing an unsaved one
  r.post(`${base}/bills`, async (req) => bills.scanBill(await pauth(req), await formFile(req, BILL_MAX_BYTES, BILL_TOO_BIG)));
  r.get(`${base}/bills/usage`, async (req) => bills.billUsage(await pauth(req)));
  r.get(`${base}/bills/:id/file`, async (req) => bills.billFile(await pauth(req), parseObjectId(req.params.id, "Bill")));
  r.delete(`${base}/bills/:id`, async (req) => bills.deleteBill(await pauth(req), parseObjectId(req.params.id, "Bill")));

  r.get(`${base}/wallets`, async (req) => p.listWallets(await pauth(req)));
  r.post(`${base}/wallets`, async (req) => p.createWallet(await pauth(req), await req.body(p.WalletSchema)));
  r.patch(`${base}/wallets/:id`, async (req) => p.updateWallet(await pauth(req), parseObjectId(req.params.id, "Wallet"), await req.body(p.WalletUpdateSchema)));
  r.delete(`${base}/wallets/:id`, async (req) => p.deleteWallet(await pauth(req), parseObjectId(req.params.id, "Wallet")));

  r.get(`${base}/categories`, async (req) => p.listCategories(await pauth(req)));
  r.post(`${base}/categories`, async (req) => p.createCategory(await pauth(req), await req.body(p.CategorySchema)));
  r.patch(`${base}/categories/:id`, async (req) => p.updateCategory(await pauth(req), parseObjectId(req.params.id, "Category"), await req.body(p.CategoryUpdateSchema)));
  r.delete(`${base}/categories/:id`, async (req) => p.deleteCategory(await pauth(req), parseObjectId(req.params.id, "Category")));

  r.get(`${base}/reminders`, async (req) => rem.listReminders(await pauth(req), { markRead: req.query.get("markRead") === "1" }));
  r.post(`${base}/reminders`, async (req) => rem.createReminder(await pauth(req), await req.body(rem.ReminderSchema)));
  r.patch(`${base}/reminders/:id`, async (req) => rem.updateReminder(await pauth(req), parseObjectId(req.params.id, "Reminder"), await req.body(rem.ReminderUpdateSchema)));
  r.delete(`${base}/reminders/:id`, async (req) => rem.deleteReminder(await pauth(req), parseObjectId(req.params.id, "Reminder")));
  r.post(`${base}/reminders/:id/paid`, async (req) => rem.markPaid(await pauth(req), parseObjectId(req.params.id, "Reminder"), await req.body(rem.PaidSchema)));
  r.post(`${base}/reminders/:id/later`, async (req) => rem.remindLater(await pauth(req), parseObjectId(req.params.id, "Reminder"), await req.body(rem.LaterSchema)));
  r.post(`${base}/reminders/:id/skip`, async (req) => rem.skipReminder(await pauth(req), parseObjectId(req.params.id, "Reminder")));

  // household hisab: milk, newspaper, maid … day by day, paid monthly
  r.get(`${base}/household`, async (req) => hh.listHousehold(await pauth(req)));
  r.post(`${base}/household`, async (req) => hh.createHousehold(await pauth(req), await req.body(hh.HouseholdSchema)));
  r.patch(`${base}/household/:id`, async (req) => hh.updateHousehold(await pauth(req), parseObjectId(req.params.id, "Household item"), await req.body(hh.HouseholdUpdateSchema)));
  r.delete(`${base}/household/:id`, async (req) => hh.deleteHousehold(await pauth(req), parseObjectId(req.params.id, "Household item")));
  r.post(`${base}/household/:id/days`, async (req) => hh.setDays(await pauth(req), parseObjectId(req.params.id, "Household item"), await req.body(hh.DaysSchema)));
  r.post(`${base}/household/:id/pay`, async (req) => hh.payMonth(await pauth(req), parseObjectId(req.params.id, "Household item"), await req.body(hh.PaySchema)));

  // udhar: money lent / borrowed, one khata page per person
  r.get(`${base}/udhar`, async (req) => ud.listUdhar(await pauth(req)));
  r.post(`${base}/udhar`, async (req) => ud.createUdhar(await pauth(req), await req.body(ud.UdharSchema)));
  r.patch(`${base}/udhar/:id`, async (req) => ud.updateUdhar(await pauth(req), parseObjectId(req.params.id, "Person"), await req.body(ud.UdharUpdateSchema)));
  r.delete(`${base}/udhar/:id`, async (req) => ud.deleteUdhar(await pauth(req), parseObjectId(req.params.id, "Person")));
  r.post(`${base}/udhar/:id/lines`, async (req) => ud.addLine(await pauth(req), parseObjectId(req.params.id, "Person"), await req.body(ud.LineSchema)));
  r.delete(`${base}/udhar/:id/lines/:lineId`, async (req) => ud.deleteLine(await pauth(req), parseObjectId(req.params.id, "Person"), parseObjectId(req.params.lineId, "Entry")));

  // occasion budgets: Diwali, a wedding, a trip …
  r.get(`${base}/occasions`, async (req) => oc.listOccasions(await pauth(req)));
  r.post(`${base}/occasions`, async (req) => oc.createOccasion(await pauth(req), await req.body(oc.OccasionSchema)));
  r.patch(`${base}/occasions/:id`, async (req) => oc.updateOccasion(await pauth(req), parseObjectId(req.params.id, "Occasion"), await req.body(oc.OccasionUpdateSchema)));
  r.delete(`${base}/occasions/:id`, async (req) => oc.deleteOccasion(await pauth(req), parseObjectId(req.params.id, "Occasion")));

  // loans: EMIs, what is left, extra payments
  r.get(`${base}/loans`, async (req) => ln.listLoans(await pauth(req)));
  r.post(`${base}/loans`, async (req) => ln.createLoan(await pauth(req), await req.body(ln.LoanSchema)));
  r.patch(`${base}/loans/:id`, async (req) => ln.updateLoan(await pauth(req), parseObjectId(req.params.id, "Loan"), await req.body(ln.LoanUpdateSchema)));
  r.delete(`${base}/loans/:id`, async (req) => ln.deleteLoan(await pauth(req), parseObjectId(req.params.id, "Loan")));
  r.post(`${base}/loans/:id/pay`, async (req) => ln.payEmi(await pauth(req), parseObjectId(req.params.id, "Loan"), await req.body(ln.LoanPaySchema)));
  r.post(`${base}/loans/:id/extra`, async (req) => ln.payExtra(await pauth(req), parseObjectId(req.params.id, "Loan"), await req.body(ln.LoanExtraSchema)));

  r.get(`${base}/mandal-sync`, async (req) => ms.getMandalSync(await pauth(req)));
  r.patch(`${base}/mandal-sync`, async (req) => ms.updateMandalSync(await pauth(req), await req.body(ms.MandalSyncSchema)));

  r.patch(`${base}/settings`, async (req) => p.updateSettings(await pauth(req), await req.body(p.SettingsSchema)));
}
