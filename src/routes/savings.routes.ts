import * as settlement from "@/services/settlement.service";
import * as openingImport from "@/services/opening-import.service";
import * as moneyReset from "@/services/money-reset.service";
import { membersSheet, myShare } from "@/services/members-sheet.service";
import { collectDay, collectionSheet, CollectionSheetQuery } from "@/services/collection-sheet.service";
import { memberLink, memberLinks, revokeMemberLink } from "@/services/member-link.service";
import { memberInsights } from "@/services/member-insights.service";
import { meetingSheet, MeetingSheetQuery } from "@/services/meeting-sheet.service";
import { voiceMatch, VoiceMatchQuery } from "@/services/voice-match.service";
import * as monthClose from "@/services/month-close.service";
import { MoveUpadSchema, moveUpadRequest } from "@/services/upad-queue.service";
import * as routine from "@/services/month-routine.service";
import { listChanges } from "@/services/changes.service";
import { z } from "zod";
import { csvResponse, type Router } from "@/lib/http";
import { parseObjectId, type OrgContext } from "@/lib/auth";
import { forbidden } from "@/lib/errors";
import { assertMethodEnabled } from "@/lib/org-defaults";
import { toCsv } from "@/lib/csv";
import { reason } from "@/validators/common";
import * as monthly from "@/services/monthly.service";
import * as ledger from "@/services/member-ledger.service";
import * as interest from "@/services/member-interest.service";
import * as wd from "@/services/withdrawal.service";
import * as cash from "@/services/cashbook.service";
import * as fl from "@/services/fund-loan.service";
import * as reshare from "@/services/interest-reshare.service";
import * as guar from "@/services/upad-guarantor.service";
import * as ur from "@/services/upad-request.service";
import * as ui from "@/services/upad-interest.service";
import * as mp from "@/services/member-payments.service";
import { guardFor } from "@/services/collect-guard.service";
import * as collect from "@/services/member-collect.service";
import * as orgService from "@/services/organization.service";
import * as meetings from "@/services/meeting.service";
import * as polls from "@/services/poll.service";
import { formFile, MEETING_PHOTO_MAX_BYTES, MEETING_PHOTO_TOO_BIG } from "@/services/upload.service";
import { optText } from "@/validators/common";
import { monthHistory, MonthHistoryQuery } from "@/services/month-dues.service";
import { monthlyReport, toTable } from "@/services/report.service";

const W = { write: true } as const;
const wantsCsv = (q: URLSearchParams) => q.get("format") === "csv";

export function registerSavingsRoutes(r: Router) {
  /* ---------------- discovery & in-app invitations (user level) */
  r.get("/organizations/search", async (req) => {
    const auth = await req.auth();
    const { q } = req.queryAs(z.object({ q: z.string().trim().min(2, "Type at least 2 letters").max(100) }));
    return orgService.searchOrganizations(auth, q);
  });
  r.get("/invitations/mine", async (req) => orgService.myInvitations(await req.auth()));
  r.get("/invitations/preview", async (req) => orgService.previewInvitation(await req.auth(), req.query.get("token") ?? ""));
  r.post("/invitations/:id/accept", async (req) => orgService.acceptInvitationById(await req.auth(), parseObjectId(req.params.id, "Invitation")));
  r.post("/invitations/:id/decline", async (req) => orgService.declineInvitation(await req.auth(), parseObjectId(req.params.id, "Invitation")));
  r.get("/orgs/:orgId/invitations", async (req) => orgService.listInvitations(await req.org("memberships.manage")));
  r.post("/orgs/:orgId/invitations/:id/revoke", async (req) => orgService.revokeInvitation(await req.org("memberships.manage", { write: true, allowPending: true }), parseObjectId(req.params.id, "Invitation")));

  /* ---------------- monthly hapta */
  r.post("/orgs/:orgId/monthly-hapta", async (req) => monthly.setupMonthlyHapta(await req.org("org.settings.manage", { write: true, allowPending: true }), await req.body(monthly.SetupSchema)));
  r.post("/orgs/:orgId/monthly-hapta/start", async (req) => monthly.changeHaptaStart(await req.org("org.settings.manage", W), await req.body(monthly.ChangeStartSchema)));
  r.post("/orgs/:orgId/monthly-hapta/due-day", async (req) => monthly.changeHaptaDueDay(await req.org("org.settings.manage", { write: true, allowPending: true }), await req.body(monthly.ChangeDueDaySchema)));
  r.patch("/orgs/:orgId/monthly-hapta", async (req) => monthly.changeMonthlyHapta(await req.org("org.settings.manage", { write: true, allowPending: true }), await req.body(monthly.ChangeAmountSchema)));
  r.get("/orgs/:orgId/monthly", async (req) => monthly.monthView(await req.org("installments.view"), req.queryAs(monthly.MonthQuery)));
  r.post("/orgs/:orgId/monthly/collect", async (req) => monthly.quickCollect(await req.org("payments.record", W), await req.body(monthly.QuickCollectSchema)));
  r.post("/orgs/:orgId/monthly/enroll", async (req) => {
    const ctx = await req.org("members.manage", W);
    const b = await req.body(z.object({ memberIds: z.array(z.string()).min(1).max(2000), startMonth: monthly.month.optional() }));
    return monthly.enrollInMonthlyHapta(ctx, b.memberIds.map((id) => parseObjectId(id, "Member")), b.startMonth);
  });

  /* ---------------- bring an existing (paper) Mandal in */
  r.get("/orgs/:orgId/opening-import", async (req) => openingImport.importStatus(await req.org("org.settings.manage")));
  r.post("/orgs/:orgId/opening-import/interest-in-savings", async (req) => openingImport.setInterestInSavings(await req.org("org.settings.manage", W), await req.body(openingImport.InterestInSavingsSchema)));
  r.post("/orgs/:orgId/opening-import/hapta-in-savings", async (req) => openingImport.setHaptaInSavings(await req.org("org.settings.manage", W), await req.body(openingImport.InterestInSavingsSchema)));
  r.post("/orgs/:orgId/opening-import", async (req) => openingImport.importOpening(await req.org("org.settings.manage", { write: true, allowPending: true }), await req.body(openingImport.OpeningImportSchema)));

  /* ---------------- hisab sheet: every member's savings, upad and dues, to share */
  r.get("/orgs/:orgId/members-sheet", async (req) => membersSheet(await req.org("members.view")));
  /** a member's private read-only hisab link, to send on WhatsApp (?fresh=1: a new link, the old one stops working) */
  r.post("/orgs/:orgId/member-links", async (req) => {
    const ctx = await req.org("members.manage", W);
    const body = await req.body(z.object({ memberIds: z.array(z.string()).max(1000) }));
    return memberLinks(ctx, body.memberIds.map((id) => parseObjectId(id, "Member")));
  });
  r.post("/orgs/:orgId/members/:id/link", async (req) => memberLink(await req.org("members.manage", W), parseObjectId(req.params.id, "Member"), req.query.get("fresh") === "1"));
  r.delete("/orgs/:orgId/members/:id/link", async (req) => revokeMemberLink(await req.org("members.manage", W), parseObjectId(req.params.id, "Member")));
  /** corrections everyone in the Mandal can see (reversals, adjustments, waivers, reopened months) */
  r.get("/orgs/:orgId/changes", async (req) => listChanges(await req.org("org.view")));
  /** month-end close: checklist, close (locks the month and every month before), reopen */
  r.get("/orgs/:orgId/month-close", async (req) => monthClose.monthCloseStatus(await req.org("payments.view"), req.queryAs(monthClose.MonthQuery)));
  r.post("/orgs/:orgId/month-close", async (req) => monthClose.closeMonth(await req.org("org.settings.manage", W), await req.body(monthClose.CloseSchema)));
  r.post("/orgs/:orgId/month-close/reopen", async (req) => monthClose.reopenMonth(await req.org("org.settings.manage", W), await req.body(monthClose.ReopenSchema)));
  /** the month step by step (collect, remind, check, cash, summary, close), and noting the steps the hisab can't see */
  r.get("/orgs/:orgId/month-routine", async (req) => routine.monthRoutine(await req.org("payments.view"), req.queryAs(routine.RoutineQuery)));
  r.post("/orgs/:orgId/month-routine", async (req) => routine.markRoutine(await req.org("payments.record", W), await req.body(routine.RoutineMarkSchema)));
  /** voice entry: which members the spoken words name */
  r.get("/orgs/:orgId/members-voice-match", async (req) => voiceMatch(await req.org("payments.record"), req.queryAs(VoiceMatchQuery).q));
  /** collection day: what has come in today, by cash / UPI */
  r.get("/orgs/:orgId/collect-day", async (req) => collectDay(await req.org("payments.record")));
  /** member insights: behind on hapta, upad due, quiet members, top savers, never took upad */
  r.get("/orgs/:orgId/member-insights", async (req) => memberInsights(await req.org("members.view")));
  /** meeting day sheet: who paid, upads given, money out, cash in hand, who still owes */
  r.get("/orgs/:orgId/meeting-sheet", async (req) => meetingSheet(await req.org("payments.view"), req.queryAs(MeetingSheetQuery)));
  /** collection sheet: what each member has to pay in an upcoming month (default next month) */
  r.get("/orgs/:orgId/collection-sheet", async (req) => collectionSheet(await req.org("members.view"), req.queryAs(CollectionSheetQuery)));
  /** the member's own line of the hisab sheet: their share of the Mandal today */
  r.get("/orgs/:orgId/me/share", async (req) => {
    const ctx = await req.org("self.view");
    return ctx.membership.memberId ? myShare(ctx, ctx.membership.memberId) : null;
  });

  /* ---------------- start the hisab afresh (keeps members) */
  r.get("/orgs/:orgId/money-reset", async (req) => moneyReset.resetStatus(await req.org("org.settings.manage")));
  r.post("/orgs/:orgId/money-reset", async (req) => moneyReset.resetMoney(await req.org("org.settings.manage", W), await req.body(moneyReset.MoneyResetSchema)));

  /* ---------------- member savings ledger */
  r.get("/orgs/:orgId/members/:id/ledger", async (req) => {
    const ctx = await req.org("members.view");
    const data = await ledger.memberLedgerStatement(ctx, parseObjectId(req.params.id, "Member"), req.queryAs(ledger.MemberLedgerQuery.extend({ format: z.string().optional() })));
    if (wantsCsv(req.query)) {
      const t = toTable("member-ledger", data as unknown as Record<string, unknown>, ctx.org.settings.currency);
      return csvResponse(`savings-${data.member.membershipNumber}.csv`, toCsv(t.headers, t.rows));
    }
    return data;
  });
  r.get("/orgs/:orgId/me/ledger", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) throw forbidden("Your login is not linked to a member record yet");
    const data = await ledger.memberLedgerStatement(ctx, ctx.membership.memberId, req.queryAs(ledger.MemberLedgerQuery.extend({ format: z.string().optional() })));
    if (wantsCsv(req.query)) {
      const t = toTable("member-ledger", data as unknown as Record<string, unknown>, ctx.org.settings.currency);
      return csvResponse(`my-savings-${data.member.membershipNumber}.csv`, toCsv(t.headers, t.rows));
    }
    return data;
  });
  r.post("/orgs/:orgId/members/:id/opening", async (req) => ledger.setOpeningBalance(await req.org("members.balanceAdjust", W), parseObjectId(req.params.id, "Member"), await req.body(ledger.OpeningSchema)));
  r.post("/orgs/:orgId/members/:id/adjustments", async (req) => ledger.adjustMemberBalance(await req.org("members.balanceAdjust", W), parseObjectId(req.params.id, "Member"), await req.body(ledger.AdjustmentSchema)));
  r.get("/orgs/:orgId/member-funds/reconcile", async (req) => {
    const ctx = await req.org("reports.view");
    return ledger.reconcileMemberFunds(ctx.orgId);
  });

  /* ---------------- interest */
  r.post("/orgs/:orgId/interest/preview", async (req) => interest.previewInterest(await req.org("interest.distribute"), await req.body(interest.PreviewSchema)));
  r.post("/orgs/:orgId/interest/runs", async (req) => interest.finalizeInterest(await req.org("interest.distribute", W), await req.body(interest.FinalizeSchema)));
  r.get("/orgs/:orgId/interest/runs", async (req) => interest.listInterestRuns(await req.org("reports.view")));
  r.get("/orgs/:orgId/interest/runs/:id", async (req) => interest.getInterestRun(await req.org("reports.view"), parseObjectId(req.params.id, "Interest distribution")));

  /* ---------------- withdrawals */
  r.get("/orgs/:orgId/withdrawals", async (req) => wd.listWithdrawals(await req.org("members.view"), req.queryAs(wd.WithdrawalListQuery)));
  r.post("/orgs/:orgId/withdrawals", async (req) => wd.recordWithdrawal(await req.org("withdrawals.record", W), await req.body(wd.WithdrawalSchema)));
  r.get("/orgs/:orgId/withdrawals/:id", async (req) => {
    const ctx = await req.org("self.view");
    const restrict = ctx.can("members.view") ? undefined : (ctx.membership.memberId ?? null);
    return wd.getWithdrawal(ctx, parseObjectId(req.params.id, "Withdrawal"), restrict);
  });
  r.post("/orgs/:orgId/withdrawals/:id/reverse", async (req) => {
    const b = await req.body(z.object({ reason }));
    return wd.reverseWithdrawal(await req.org("transactions.adjust", W), parseObjectId(req.params.id, "Withdrawal"), b.reason);
  });
  r.get("/orgs/:orgId/me/withdrawals", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) return { items: [], total: 0, totalPaidPaise: 0, page: 1, pageSize: 25 };
    return wd.listWithdrawals(ctx, req.queryAs(wd.WithdrawalListQuery), ctx.membership.memberId);
  });

  /* ---------------- loans from the Mandal fund */
  r.get("/orgs/:orgId/fund-loans", async (req) => fl.listFundLoans(await req.org("members.view"), req.queryAs(fl.FundLoanListQuery)));
  r.post("/orgs/:orgId/fund-loans", async (req) => guar.giveWithGuarantor(await req.org("withdrawals.record", W), await req.body(guar.GiveWithGuarantorSchema)));
  r.get("/orgs/:orgId/fund-loans/month", async (req) => {
    const ctx = await req.org("installments.view");
    return fl.fundLoanMonth(ctx, req.query.get("month") ?? undefined);
  });
  /* interest shared before it went by hapta shares: see and put right (admin) */
  r.get("/orgs/:orgId/fund-loans/reshare", async (req) => reshare.reshareInterestPreview(await req.org("org.settings.manage")));
  r.post("/orgs/:orgId/fund-loans/reshare", async (req) => reshare.reshareInterest(await req.org("org.settings.manage", W), await req.body(reshare.ReshareSchema)));
  r.get("/orgs/:orgId/fund-loans/:id", async (req) => {
    const ctx = await req.org("self.view");
    const restrict = ctx.can("members.view") ? undefined : (ctx.membership.memberId ?? null);
    return fl.getFundLoan(ctx, parseObjectId(req.params.id, "Upad"), restrict);
  });
  r.post("/orgs/:orgId/fund-loans/:id/payments", async (req) => {
    const ctx = await req.org("payments.record", W);
    const loanId = parseObjectId(req.params.id, "Upad");
    const b = enabledMethod(ctx, await req.body(fl.LoanPaymentSchema));
    const memberId = await fl.borrowerOf(ctx, loanId);
    const res = await fl.receiveFundLoanPayment(ctx, loanId, b, guardFor(ctx, { memberId, date: b.date, key: b.idempotencyKey, interest: { amountPaise: b.interestAmount, loanId }, principal: { amountPaise: b.principalAmount, loanId } }, b.confirmDuplicate));
    // the member may have reported this same payment: close their claim so it isn't verified twice
    const settledClaimId = res.duplicate ? null : await mp.settleMatchingClaim(ctx, res.payment);
    return { ...res, settledClaimId };
  });
  /* collect a member's hapta and upad interest from one screen */
  r.get("/orgs/:orgId/members/:memberId/dues", async (req) => collect.memberDues(await req.org("payments.record"), parseObjectId(req.params.memberId, "Member")));
  r.post("/orgs/:orgId/members/:memberId/collect", async (req) =>
    collect.collectFromMember(await req.org("payments.record", W), parseObjectId(req.params.memberId, "Member"), await req.body(collect.MemberCollectSchema)),
  );
  /* interest for all of a member's upads at once; the extra is kept as their upad advance */
  r.get("/orgs/:orgId/members/:memberId/upad-interest", async (req) => ui.memberUpadInterest(await req.org("members.view"), parseObjectId(req.params.memberId, "Member")));
  r.post("/orgs/:orgId/members/:memberId/upad-interest", async (req) => {
    const ctx = await req.org("payments.record", W);
    const memberId = parseObjectId(req.params.memberId, "Member");
    const b = enabledMethod(ctx, await req.body(ui.MemberInterestPaymentSchema));
    return ui.receiveMemberInterest(ctx, memberId, b, ctx.user._id, guardFor(ctx, { memberId, date: b.date, key: b.idempotencyKey, interest: { amountPaise: b.amount } }, b.confirmDuplicate));
  });
  r.post("/orgs/:orgId/upad-interest-payments/:id/reverse", async (req) => {
    const b = await req.body(z.object({ reason }));
    return ui.reverseInterestPayment(await req.org("transactions.adjust", W), parseObjectId(req.params.id, "Payment"), b.reason);
  });
  r.post("/orgs/:orgId/members/:memberId/upad-advance/return", async (req) => ui.returnUpadAdvance(await req.org("withdrawals.record", W), parseObjectId(req.params.memberId, "Member"), await req.body(ui.ReturnAdvanceSchema)));
  r.get("/orgs/:orgId/upad-advances", async (req) => ui.advancesHeld((await req.org("members.view")).orgId));
  /* fixed installments on running upads */
  r.post("/orgs/:orgId/fund-loans/installments/stop-all", async (req) => fl.stopInstallmentsForAll(await req.org("withdrawals.record", W)));
  r.post("/orgs/:orgId/fund-loans/installments/start-all", async (req) => fl.startInstallmentsForAll(await req.org("withdrawals.record", W), await req.body(fl.StartInstallmentsSchema.partial())));
  r.post("/orgs/:orgId/fund-loans/:id/installments", async (req) => fl.startInstallments(await req.org("withdrawals.record", W), parseObjectId(req.params.id, "Upad"), await req.body(fl.StartInstallmentsSchema)));
  r.post("/orgs/:orgId/fund-loans/:id/installments/stop", async (req) => fl.stopInstallments(await req.org("withdrawals.record", W), parseObjectId(req.params.id, "Upad")));
  r.post("/orgs/:orgId/fund-loans/:id/edit", async (req) => fl.editFundLoan(await req.org("transactions.adjust", W), parseObjectId(req.params.id, "Upad"), await req.body(fl.EditLoanSchema)));
  r.post("/orgs/:orgId/fund-loans/:id/cancel", async (req) => {
    const b = await req.body(z.object({ reason }));
    return fl.cancelFundLoan(await req.org("transactions.adjust", W), parseObjectId(req.params.id, "Upad"), b.reason);
  });
  r.post("/orgs/:orgId/fund-loan-payments/:id/reverse", async (req) => {
    const b = await req.body(z.object({ reason }));
    return fl.reverseFundLoanPayment(await req.org("transactions.adjust", W), parseObjectId(req.params.id, "Payment"), b.reason);
  });
  /* upad requests: members ask, admins approve / reject */
  r.get("/orgs/:orgId/me/upad-requests", async (req) => ur.myUpadRequests(await req.org("self.view")));
  r.post("/orgs/:orgId/me/upad-requests", async (req) => ur.requestUpad(await req.org("self.view", W), await req.body(ur.UpadRequestSchema)));
  r.post("/orgs/:orgId/me/upad-requests/:id/cancel", async (req) => ur.cancelMyUpadRequest(await req.org("self.view", W), parseObjectId(req.params.id, "Request")));
  /* guarantors: the member names one, the guarantor answers, the admin can note it for someone without a login */
  r.get("/orgs/:orgId/me/guarantor-choices", async (req) => guar.guarantorChoices(await req.org("self.view")));
  r.get("/orgs/:orgId/me/guarantees", async (req) => guar.myGuarantees(await req.org("self.view")));
  r.post("/orgs/:orgId/me/guarantees/:id", async (req) => guar.answerGuarantee(await req.org("self.view", W), parseObjectId(req.params.id, "Request"), await req.body(guar.AnswerSchema)));
  r.post("/orgs/:orgId/me/upad-requests/:id/guarantor", async (req) => guar.changeMyGuarantor(await req.org("self.view", W), parseObjectId(req.params.id, "Request"), await req.body(guar.NameSchema)));
  r.post("/orgs/:orgId/upad-requests/:id/guarantor", async (req) => guar.setRequestGuarantor(await req.org("withdrawals.record", W), parseObjectId(req.params.id, "Request"), await req.body(guar.NameSchema)));
  r.post("/orgs/:orgId/fund-loans/:id/guarantor", async (req) => guar.setLoanGuarantor(await req.org("withdrawals.record", W), parseObjectId(req.params.id, "Upad"), await req.body(guar.LoanGuarantorSchema)));
  r.get("/orgs/:orgId/upad-requests", async (req) => ur.listUpadRequests(await req.org("withdrawals.record"), req.queryAs(ur.UpadRequestListQuery)));
  r.post("/orgs/:orgId/upad-requests/:id/approve", async (req) => ur.approveUpadRequest(await req.org("withdrawals.record", W), parseObjectId(req.params.id, "Request"), await req.body(ur.ApproveUpadSchema)));
  /** put a waiting request earlier in the queue (with a reason everyone can read) */
  r.post("/orgs/:orgId/upad-requests/:id/move", async (req) => moveUpadRequest(await req.org("withdrawals.record", W), parseObjectId(req.params.id, "Request"), await req.body(MoveUpadSchema)));
  r.post("/orgs/:orgId/upad-requests/:id/reject", async (req) => {
    const b = await req.body(z.object({ reason }));
    return ur.rejectUpadRequest(await req.org("withdrawals.record", W), parseObjectId(req.params.id, "Request"), b.reason);
  });
  /* ---------------- meet-ups: every member sees them; the admin calls or cancels one (members are notified) */
  r.get("/orgs/:orgId/meetings", async (req) => meetings.listMeetings(await req.org("org.view")));
  r.post("/orgs/:orgId/meetings", async (req) => meetings.createMeeting(await req.org("org.settings.manage", W), await req.body(meetings.MeetingSchema)));
  /* member voting */
  r.get("/orgs/:orgId/polls", async (req) => polls.listPolls(await req.org("org.view")));
  r.get("/orgs/:orgId/polls/waiting", async (req) => polls.pollsWaiting(await req.org("org.view")));
  r.post("/orgs/:orgId/polls", async (req) => polls.createPoll(await req.org("org.settings.manage", W), await req.body(polls.PollSchema)));
  r.post("/orgs/:orgId/polls/:id/vote", async (req) => polls.castVote(await req.org("org.view", W), parseObjectId(req.params.id, "Vote"), await req.body(polls.VoteSchema)));
  r.post("/orgs/:orgId/polls/:id/enter", async (req) => polls.enterVote(await req.org("org.settings.manage", W), parseObjectId(req.params.id, "Vote"), await req.body(polls.VoteForSchema)));
  r.post("/orgs/:orgId/polls/:id/remind", async (req) => polls.remindPoll(await req.org("org.settings.manage", W), parseObjectId(req.params.id, "Vote")));
  r.post("/orgs/:orgId/polls/:id/close", async (req) => polls.closePoll(await req.org("org.settings.manage", W), parseObjectId(req.params.id, "Vote")));
  r.post("/orgs/:orgId/polls/:id/cancel", async (req) => {
    const b = await req.body(z.object({ reason: z.string().trim().max(300).optional() }));
    return polls.cancelPoll(await req.org("org.settings.manage", W), parseObjectId(req.params.id, "Vote"), b.reason);
  });
  /* meeting mode: whoever may record payments runs it */
  r.post("/orgs/:orgId/meetings/start", async (req) => meetings.startMeeting(await req.org("payments.record", W)));
  r.get("/orgs/:orgId/meetings/:id/run", async (req) => meetings.meetingRun(await req.org("payments.record"), parseObjectId(req.params.id, "Meeting")));
  r.post("/orgs/:orgId/meetings/:id/attendance", async (req) => meetings.markAttendance(await req.org("payments.record", W), parseObjectId(req.params.id, "Meeting"), await req.body(meetings.AttendanceSchema)));
  /* meeting minutes, decisions and photos */
  r.patch("/orgs/:orgId/meetings/:id/minutes", async (req) => meetings.saveMinutes(await req.org("org.settings.manage", W), parseObjectId(req.params.id, "Meeting"), await req.body(meetings.MinutesSchema)));
  r.post("/orgs/:orgId/meetings/:id/photos", async (req) => {
    const ctx = await req.org("org.settings.manage", W);
    return meetings.addMeetingPhoto(ctx, parseObjectId(req.params.id, "Meeting"), await formFile(req, MEETING_PHOTO_MAX_BYTES, MEETING_PHOTO_TOO_BIG));
  });
  r.delete("/orgs/:orgId/meetings/:id/photos", async (req) => meetings.removeMeetingPhoto(await req.org("org.settings.manage", W), parseObjectId(req.params.id, "Meeting"), req.query.get("url") ?? ""));
  r.post("/orgs/:orgId/meetings/:id/cancel", async (req) => {
    const b = await req.body(z.object({ reason: optText(500) }));
    return meetings.cancelMeeting(await req.org("org.settings.manage", W), parseObjectId(req.params.id, "Meeting"), b.reason);
  });
  /* "I have paid": options, and upad payments reported by members */
  r.get("/orgs/:orgId/me/payment-options", async (req) => mp.myPaymentOptions(await req.org("self.submitPayment")));
  r.get("/orgs/:orgId/me/upad-payments", async (req) => mp.myUpadClaims(await req.org("self.view")));
  r.post("/orgs/:orgId/me/upad-payments", async (req) => mp.submitUpadClaim(await req.org("self.submitPayment", W), await req.body(mp.UpadClaimSchema)));
  r.get("/orgs/:orgId/upad-payments", async (req) => mp.listUpadClaims(await req.org("payments.view"), req.query.get("status") === "all" ? "all" : "pending"));
  /* ---------------- how long the Mandal runs, closing & settlement (admin) */
  r.patch("/orgs/:orgId/end-month", async (req) => settlement.setEndMonth(await req.org("org.settings.manage", W), await req.body(settlement.EndMonthSchema)));
  r.get("/orgs/:orgId/settlement", async (req) => settlement.settlementPreview(await req.org("org.settings.manage")));
  r.post("/orgs/:orgId/settlement/waive-hapta", async (req) => settlement.waiveUnpaidHapta(await req.org("org.settings.manage", W), await req.body(settlement.WaiveSchema)));
  r.post("/orgs/:orgId/settlement/start", async (req) => settlement.startSettlement(await req.org("org.settings.manage", W), await req.body(settlement.StartSchema)));
  r.post("/orgs/:orgId/settlement/payouts/:memberId", async (req) => {
    const ctx = await req.org("org.settings.manage", W);
    return settlement.payoutMember(ctx, parseObjectId(req.params.memberId, "Member"), enabledMethod(ctx, await req.body(settlement.PayoutSchema)));
  });
  r.post("/orgs/:orgId/settlement/close", async (req) => settlement.closeMandal(await req.org("org.settings.manage", W), await req.body(settlement.CloseSchema)));
  r.post("/orgs/:orgId/upad-payments/:id/settle", async (req) => mp.settleUpadClaim(await req.org("payments.verify", W), parseObjectId(req.params.id, "Payment")));
  r.post("/orgs/:orgId/upad-payments/:id/verify", async (req) => mp.verifyUpadClaim(await req.org("payments.verify", W), parseObjectId(req.params.id, "Payment"), await req.body(mp.VerifyClaimSchema)));
  r.post("/orgs/:orgId/upad-payments/:id/reject", async (req) => {
    const b = await req.body(z.object({ reason }));
    return mp.rejectUpadClaim(await req.org("payments.verify", W), parseObjectId(req.params.id, "Payment"), b.reason);
  });
  r.get("/orgs/:orgId/me/fund-loans", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) return { items: [], totals: { outstandingPaise: 0, interestDuePaise: 0, interestPaidPaise: 0, activeLoans: 0 }, defaultMonthlyRate: ctx.org.settings.fundLoans.defaultMonthlyRate };
    return fl.listFundLoans(ctx, { status: "all" }, ctx.membership.memberId);
  });

  /* ---------------- cash book */
  r.get("/orgs/:orgId/cashbook", async (req) => {
    const ctx = await req.org("accounts.view");
    const data = await cash.cashBook(ctx, req.queryAs(cash.CashBookQuery.extend({ format: z.string().optional() })));
    if (wantsCsv(req.query)) {
      const t = toTable("cashbook", data as unknown as Record<string, unknown>, ctx.org.settings.currency);
      return csvResponse(`cashbook-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(t.headers, t.rows));
    }
    return data;
  });
  r.post("/orgs/:orgId/cashbook/entries", async (req) => cash.recordCashEntry(await req.org("accounts.manage", W), await req.body(cash.CashEntrySchema)));

  /* ---------------- monthly report */
  /** the months before: due, paid and pending in each, for the Mandal and for every member */
  r.get("/orgs/:orgId/monthly-history", async (req) => monthHistory(await req.org("reports.view"), req.queryAs(MonthHistoryQuery)));
  r.get("/orgs/:orgId/monthly-report", async (req) => {
    const ctx = await req.org("reports.view");
    const data = await monthlyReport(ctx, req.query.get("month") ?? undefined);
    if (wantsCsv(req.query)) {
      const t = toTable("monthly", data as unknown as Record<string, unknown>, ctx.org.settings.currency);
      return csvResponse(`monthly-${data.month}.csv`, toCsv(t.headers, t.rows));
    }
    return data;
  });
}

/**
 * New money entries may only use a method the Mandal has on now (UPI only when turned on).
 * Checked here, not in the services, so verifying a member's earlier UPI claim still works after
 * UPI is turned off.
 */
function enabledMethod<T extends { method: string }>(ctx: OrgContext, body: T): T {
  assertMethodEnabled(ctx.org, body.method);
  return body;
}
