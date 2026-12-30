import { runPersonalReminders } from "@/services/personal-reminders.service";
import { runEveningNudges } from "@/services/personal-nudge.service";
import { runWeeklySummaries } from "@/services/personal-weekly.service";
import { yearStatement, YearQuery } from "@/services/year-statement.service";
import { cleanupOrphanBills } from "@/services/personal-bills.service";
import { z } from "zod";
import { csvResponse, type Router } from "@/lib/http";
import { parseObjectId } from "@/lib/auth";
import { env } from "@/config/env";
import { safeEqual } from "@/lib/crypto";
import { badRequest, forbidden, unauthorized } from "@/lib/errors";
import { toCsv } from "@/lib/csv";
import { dateOnly, reason } from "@/validators/common";
import * as de from "@/services/donation-expense.service";
import * as loans from "@/services/loan.service";
import * as reports from "@/services/report.service";
import { runDailyJobs } from "@/services/jobs.service";
import { runServerBackup } from "@/services/server-backup.service";
import { nextMeeting } from "@/services/meeting.service";
import { formFile, uploadAttachment } from "@/services/upload.service";
import type { Permission } from "@/lib/permissions";

const W = { write: true } as const;

type ReportFn = (ctx: Awaited<ReturnType<import("@/lib/http").ApiRequest["org"]>>, q: reports.ReportParams) => Promise<unknown>;

const REPORTS: Record<string, { permission: Permission; fn: ReportFn }> = {
  "income-expense": { permission: "reports.sensitive", fn: reports.incomeExpense },
  "trial-balance": { permission: "reports.sensitive", fn: reports.trialBalance },
  "balance-sheet": { permission: "reports.sensitive", fn: reports.balanceSheet },
  "account-summary": { permission: "reports.sensitive", fn: reports.accountSummary },
  "cash-flow": { permission: "reports.sensitive", fn: reports.cashFlow },
  ledger: { permission: "reports.sensitive", fn: reports.ledgerAccount },
  interest: { permission: "reports.sensitive", fn: reports.interestReport },
  collections: { permission: "reports.view", fn: reports.collections },
  hapta: { permission: "reports.view", fn: reports.haptaReport },
  overdue: { permission: "reports.view", fn: reports.overdueReport },
  donations: { permission: "reports.view", fn: reports.donationReport },
  events: { permission: "reports.view", fn: reports.eventReport },
  loans: { permission: "loans.view", fn: (ctx) => reports.loanOutstandingReport(ctx) },
};

export function registerFinanceRoutes(r: Router) {
  /* ---------------- dashboard (role specific) */
  r.get("/orgs/:orgId/dashboard", async (req) => {
    const ctx = await req.org("org.view");
    const [dash, next] = await Promise.all([
      ctx.role === "admin" ? reports.adminDashboard(ctx) : ctx.role === "manager" ? reports.managerDashboard(ctx) : reports.memberDashboard(ctx),
      nextMeeting(ctx),
    ]);
    return { role: ctx.role, ...dash, nextMeeting: next };
  });

  /* ---------------- reports + CSV export (same authorization as JSON) */
  r.get("/orgs/:orgId/reports/:kind", async (req) => {
    const def = REPORTS[req.params.kind];
    if (!def) throw badRequest("Unknown report");
    const ctx = await req.org(def.permission);
    const q = req.queryAs(reports.ReportQuery);
    const data = (await def.fn(ctx, q)) as Record<string, unknown>;
    if (q.format === "csv") {
      const t = reports.toTable(req.params.kind, data, ctx.org.settings.currency);
      return csvResponse(`${req.params.kind}-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(t.headers, t.rows));
    }
    return data;
  });
  r.get("/orgs/:orgId/members/:id/statement", async (req) => {
    const ctx = await req.org("members.view");
    const q = req.queryAs(reports.ReportQuery);
    const data = await reports.memberStatement(ctx, req.params.id, q);
    if (q.format === "csv") {
      const t = reports.toTable("member-statement", data as unknown as Record<string, unknown>, ctx.org.settings.currency);
      return csvResponse(`statement-${data.member.membershipNumber}.csv`, toCsv(t.headers, t.rows));
    }
    return data;
  });
  /** a member's yearly statement (financial year ?fy=2026 → Apr 2026 – Mar 2027 for an April FY) */
  r.get("/orgs/:orgId/members/:id/year-statement", async (req) => yearStatement(await req.org("members.view"), parseObjectId(req.params.id, "Member"), req.queryAs(YearQuery).fy));
  r.get("/orgs/:orgId/me/year-statement", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) throw forbidden("Your login is not linked to a member record");
    return yearStatement(ctx, ctx.membership.memberId, req.queryAs(YearQuery).fy);
  });
  r.get("/orgs/:orgId/me/statement", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) throw forbidden("Your login is not linked to a member record");
    const q = req.queryAs(reports.ReportQuery);
    const data = await reports.memberStatement(ctx, ctx.membership.memberId.toHexString(), q);
    if (q.format === "csv") {
      const t = reports.toTable("member-statement", data as unknown as Record<string, unknown>, ctx.org.settings.currency);
      return csvResponse(`statement-${data.member.membershipNumber}.csv`, toCsv(t.headers, t.rows));
    }
    return data;
  });

  /* ---------------- donations */
  r.get("/orgs/:orgId/donations", async (req) => de.listDonations(await req.org("payments.view"), req.queryAs(de.ListQuery)));
  r.post("/orgs/:orgId/donations", async (req) => de.recordDonation(await req.org("donations.record", W), await req.body(de.DonationSchema)));
  r.post("/orgs/:orgId/donations/:id/verify", async (req) => de.verifyDonation(await req.org("payments.verify", W), parseObjectId(req.params.id, "Donation")));
  r.post("/orgs/:orgId/donations/:id/reverse", async (req) => {
    const b = await req.body(z.object({ reason }));
    return de.reverseDonation(await req.org("payments.reverse", W), parseObjectId(req.params.id, "Donation"), b.reason);
  });

  /* ---------------- expenses */
  r.get("/orgs/:orgId/expenses", async (req) => de.listExpenses(await req.org("expenses.view"), req.queryAs(de.ListQuery)));
  r.post("/orgs/:orgId/expenses", async (req) => de.submitExpense(await req.org("expenses.submit", W), await req.body(de.ExpenseSchema)));
  r.post("/orgs/:orgId/expenses/:id/approve", async (req) => de.approveExpense(await req.org("expenses.approve", W), parseObjectId(req.params.id, "Expense")));
  r.post("/orgs/:orgId/expenses/:id/reject", async (req) => {
    const b = await req.body(z.object({ reason }));
    return de.rejectExpense(await req.org("expenses.approve", W), parseObjectId(req.params.id, "Expense"), b.reason);
  });
  r.post("/orgs/:orgId/expenses/:id/reimburse", async (req) =>
    de.reimburseExpense(await req.org("expenses.approve", W), parseObjectId(req.params.id, "Expense"), await req.body(de.ReimburseSchema)),
  );
  r.post("/orgs/:orgId/expenses/:id/reverse", async (req) => {
    const b = await req.body(z.object({ reason }));
    return de.reverseExpense(await req.org("transactions.adjust", W), parseObjectId(req.params.id, "Expense"), b.reason);
  });

  /* ---------------- loans */
  r.post("/orgs/:orgId/loans/preview", async (req) => {
    await req.org("loans.view");
    return loans.previewSchedule(await req.body(loans.LoanPreviewSchema));
  });
  r.get("/orgs/:orgId/loans", async (req) => loans.listLoans(await req.org("loans.view"), req.queryAs(loans.LoanListQuery)));
  r.post("/orgs/:orgId/loans", async (req) => loans.applyLoan(await req.org("loans.manage", W), await req.body(loans.LoanApplySchema)));
  r.get("/orgs/:orgId/loans/:id", async (req) => loans.getLoan(await req.org("loans.view"), parseObjectId(req.params.id, "Loan")));
  r.post("/orgs/:orgId/loans/:id/approve", async (req) =>
    loans.approveLoan(await req.org("loans.approve", W), parseObjectId(req.params.id, "Loan"), await req.body(loans.LoanApproveSchema)),
  );
  r.post("/orgs/:orgId/loans/:id/reject", async (req) => {
    const b = await req.body(z.object({ reason }));
    return loans.rejectLoan(await req.org("loans.approve", W), parseObjectId(req.params.id, "Loan"), b.reason);
  });
  r.post("/orgs/:orgId/loans/:id/disburse", async (req) =>
    loans.disburseLoan(await req.org("loans.approve", W), parseObjectId(req.params.id, "Loan"), await req.body(loans.LoanDisburseSchema)),
  );
  r.post("/orgs/:orgId/loans/:id/repayments", async (req) =>
    loans.repayLoan(await req.org("payments.record", W), parseObjectId(req.params.id, "Loan"), await req.body(loans.RepaySchema)),
  );
  r.post("/orgs/:orgId/loans/:id/repayments/:repId/reverse", async (req) => {
    const b = await req.body(z.object({ reason }));
    return loans.reverseRepayment(await req.org("payments.reverse", W), parseObjectId(req.params.id, "Loan"), parseObjectId(req.params.repId, "Repayment"), b.reason);
  });
  r.get("/orgs/:orgId/loans/:id/closure-quote", async (req) => {
    const ctx = await req.org("loans.view");
    const q = req.queryAs(z.object({ date: dateOnly.optional() }));
    return loans.getClosureQuote(ctx, parseObjectId(req.params.id, "Loan"), q.date);
  });
  r.post("/orgs/:orgId/loans/:id/rate", async (req) =>
    loans.changeRate(await req.org("interest.manage", W), parseObjectId(req.params.id, "Loan"), await req.body(loans.RateChangeSchema)),
  );
  r.get("/orgs/:orgId/me/loans", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) return [];
    return loans.listLoans(ctx, {}, ctx.membership.memberId);
  });
  r.get("/orgs/:orgId/me/loans/:id", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) throw forbidden();
    return loans.getLoan(ctx, parseObjectId(req.params.id, "Loan"), ctx.membership.memberId);
  });

  /* ---------------- attachments */
  r.post("/orgs/:orgId/uploads", async (req) => {
    const ctx = await req.org("expenses.submit", W);
    return uploadAttachment(ctx, await formFile(req, env().MAX_UPLOAD_BYTES, "File too large"));
  });

  /* ---------------- scheduled jobs (Vercel Cron) */
  r.get("/cron/daily", async (req) => {
    const secret = env().CRON_SECRET;
    const h = req.raw.headers.get("authorization") ?? "";
    if (!secret || !safeEqual(h, `Bearer ${secret}`)) throw unauthorized("Invalid cron secret");
    const jobs = await runDailyJobs();
    // Personal Hisab reminders (normally sent by /cron/reminders every few minutes; this catches anything missed)
    const personalReminders = await runPersonalReminders().catch((e) => {
      console.error("[personal-reminders]", e);
      return { remindersSent: 0, failed: (e as Error).message };
    });
    // Personal Hisab bills scanned but never saved with an entry
    const personalBills = await cleanupOrphanBills().catch((e) => {
      console.error("[personal-bills]", e);
      return { billsRemoved: 0, failed: (e as Error).message };
    });
    // then the nightly encrypted copy of the whole database (a failure here never hides the jobs' report)
    const serverBackup = await runServerBackup().catch((e) => {
      console.error("[server-backup]", e);
      return { skipped: true as const, reason: `Failed: ${(e as Error).message}` };
    });
    return { ...jobs, personalReminders, personalBills, serverBackup };
  });
  /**
   * Personal Hisab reminders: pushes go out at the time people picked, so call this every few
   * minutes (Vercel Cron on a paid plan, or any outside scheduler with the same CRON_SECRET).
   */
  r.get("/cron/reminders", async (req) => {
    const secret = env().CRON_SECRET;
    const h = req.raw.headers.get("authorization") ?? "";
    if (!secret || !safeEqual(h, `Bearer ${secret}`)) throw unauthorized("Invalid cron secret");
    const [reminders, nudges, weekly] = await Promise.all([
      runPersonalReminders(),
      runEveningNudges().catch((e) => {
        console.error("[personal-nudge]", e);
        return { nudgesSent: 0 };
      }),
      runWeeklySummaries().catch((e) => {
        console.error("[personal-weekly]", e);
        return { weeklySent: 0 };
      }),
    ]);
    return { ...reminders, ...nudges, ...weekly };
  });
}
