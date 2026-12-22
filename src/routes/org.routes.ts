import * as backup from "@/services/backup.service";
import * as eraseService from "@/services/erase.service";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { guardFor } from "@/services/collect-guard.service";
import type { Router } from "@/lib/http";
import { parseObjectId } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { notFound } from "@/lib/errors";
import * as orgService from "@/services/organization.service";
import * as memberService from "@/services/member.service";
import * as crossMandal from "@/services/cross-mandal.service";
import * as schemeService from "@/services/scheme.service";
import * as paymentService from "@/services/payment.service";
import * as receiptService from "@/services/receipt.service";
import * as accountService from "@/services/account.service";
import { dateOnly, optText, reason, pagination } from "@/validators/common";
import * as membership from "@/services/membership.service";
import * as manageOnly from "@/services/manage-only.service";
import * as memberRemove from "@/services/member-remove.service";
import { formFile, LOGO_MAX_BYTES, LOGO_TOO_BIG, removeOrgLogo, uploadOrgLogo } from "@/services/upload.service";

const W = { write: true } as const;

export function registerOrgRoutes(r: Router) {
  /* ---------------- organization & settings */
  r.get("/orgs/:orgId", async (req) => orgService.getOrganization(await req.org("org.view")));
  r.patch("/orgs/:orgId", async (req) =>
    orgService.updateOrganization(await req.org("org.settings.manage", { write: true, allowPending: true }), await req.body(orgService.UpdateOrgSchema)),
  );
  r.post("/orgs/:orgId/logo", async (req) => {
    const ctx = await req.org("org.settings.manage", { write: true, allowPending: true });
    return uploadOrgLogo(ctx, await formFile(req, LOGO_MAX_BYTES, LOGO_TOO_BIG));
  });
  r.delete("/orgs/:orgId/logo", async (req) => removeOrgLogo(await req.org("org.settings.manage", { write: true, allowPending: true })));

  /* ---------------- backup: the admin keeps a copy of everything (restored with scripts/restore-backup.ts) */
  r.get("/orgs/:orgId/backup", async (req) => {
    const b = await backup.createBackup(await req.org("org.settings.manage"));
    return new Response(b.json, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="${b.filename}"`, "Cache-Control": "no-store" },
    });
  });
  r.get("/orgs/:orgId/backup/status", async (req) => backup.backupStatus(await req.org("org.settings.manage")));

  /* ---------------- app users & roles */
  r.get("/orgs/:orgId/memberships", async (req) => {
    const ctx = await req.org("memberships.manage");
    const q = req.queryAs(z.object({ status: z.enum(["pending", "active", "rejected", "deactivated"]).optional() }));
    return orgService.listMemberships(ctx, q.status);
  });
  // an admin / manager who only looks after the Mandal: no member record of their own
  r.get("/orgs/:orgId/me/manage-only", async (req) => manageOnly.manageOnlyStatus(await req.org("org.view")));
  r.post("/orgs/:orgId/me/manage-only", async (req) => manageOnly.becomeManageOnly(await req.org("org.view", W), await req.body(manageOnly.ManageOnlySchema)));
  r.post("/orgs/:orgId/me/member", async (req) => manageOnly.addMeAsMember(await req.org("memberships.manage", W), await req.body(manageOnly.AddMeBackSchema)));
  r.patch("/orgs/:orgId/memberships/:id", async (req) =>
    orgService.updateMembership(
      await req.org("memberships.manage", { write: true, allowPending: true }),
      parseObjectId(req.params.id),
      await req.body(orgService.MembershipActionSchema),
    ),
  );
  r.post("/orgs/:orgId/invitations", async (req) =>
    orgService.createInvitation(await req.org("memberships.manage", { write: true, allowPending: true }), await req.body(orgService.InviteSchema)),
  );

  /* ---------------- members register */
  r.get("/orgs/:orgId/members", async (req) => {
    const ctx = await req.org("members.view");
    return memberService.listMembers(ctx, req.queryAs(memberService.MemberListQuery));
  });
  r.post("/orgs/:orgId/members", async (req) => {
    const ctx = await req.org("members.manage", W);
    const input = await req.body(memberService.MemberInputSchema);
    const member = await memberService.createMember(ctx, input);
    // a member with an email gets an invitation to sign in (linked to this member record)
    let invitation: Awaited<ReturnType<typeof orgService.createInvitation>> | { ok: false; error: string } | null = null;
    if (member.email && input.inviteToApp !== false && ctx.permissions.has("memberships.manage")) {
      try {
        invitation = await orgService.createInvitation(ctx, { email: member.email, role: "member", memberId: member._id.toHexString() });
      } catch (e) {
        invitation = { ok: false, error: e instanceof Error ? e.message : "Could not send the invitation" };
      }
    }
    return { ...member, invitation };
  });
  r.post("/orgs/:orgId/members/order", async (req) => memberService.reorderMembers(await req.org("members.manage", W), await req.body(memberService.OrderSchema)));
  /* copy members from another Mandal of mine */
  r.get("/orgs/:orgId/members-copy/sources", async (req) => crossMandal.copySources(await req.org("members.manage")));
  r.get("/orgs/:orgId/members-copy/from/:fromOrgId", async (req) => crossMandal.copyCandidates(await req.org("members.manage"), req.params.fromOrgId));
  r.post("/orgs/:orgId/members-copy", async (req) => crossMandal.copyMembers(await req.org("members.manage", W), await req.body(crossMandal.CopySchema)));
  r.post("/orgs/:orgId/members/contacts", async (req) => memberService.updateContacts(await req.org("members.manage", W), await req.body(memberService.ContactsSchema)));
  r.post("/orgs/:orgId/members/rename", async (req) => memberService.renameMembers(await req.org("members.manage", W), await req.body(memberService.RenameSchema)));
  r.post("/orgs/:orgId/members/import", async (req) => {
    const ctx = await req.org("members.manage", W);
    const b = await req.body(z.object({ csv: z.string().min(1).max(2_000_000), dryRun: z.boolean().default(true) }));
    return memberService.importMembers(ctx, b.csv, b.dryRun);
  });
  r.get("/orgs/:orgId/members/:id", async (req) => memberService.getMember(await req.org("members.view"), parseObjectId(req.params.id, "Member")));
  r.patch("/orgs/:orgId/members/:id", async (req) =>
    memberService.updateMember(await req.org("members.manage", W), parseObjectId(req.params.id, "Member"), await req.body(memberService.MemberInputSchema.partial())),
  );

  // remove a member added by mistake (no money on the record); also moves or turns off their login, so admins only
  r.get("/orgs/:orgId/members/:id/removal", async (req) => memberRemove.removalStatus(await req.org("memberships.manage"), parseObjectId(req.params.id, "Member")));
  r.post("/orgs/:orgId/members/:id/remove", async (req) =>
    memberRemove.removeMember(await req.org("memberships.manage", W), parseObjectId(req.params.id, "Member"), await req.body(memberRemove.RemoveMemberSchema)),
  );

  /* ---------------- joining / leaving partway through, at the price of a hapta share */
  r.get("/orgs/:orgId/members/:id/joining", async (req) => membership.joiningQuote(await req.org("members.view"), parseObjectId(req.params.id, "Member")));
  r.post("/orgs/:orgId/members/:id/joining/pay", async (req) =>
    membership.recordJoiningPayment(await req.org("members.balanceAdjust", W), parseObjectId(req.params.id, "Member"), await req.body(membership.JoiningPaymentSchema)),
  );
  r.post("/orgs/:orgId/members/:id/joining/waive", async (req) =>
    membership.waiveJoining(await req.org("members.balanceAdjust", W), parseObjectId(req.params.id, "Member"), await req.body(membership.JoiningWaiveSchema)),
  );
  r.get("/orgs/:orgId/members/:id/leaving", async (req) => membership.leavingQuote(await req.org("members.view"), parseObjectId(req.params.id, "Member")));
  r.post("/orgs/:orgId/members/:id/leaving/waive-hapta", async (req) =>
    membership.waiveMemberUnpaidHapta(await req.org("members.balanceAdjust", W), parseObjectId(req.params.id, "Member"), await req.body(membership.WaiveMemberHaptaSchema)),
  );
  r.post("/orgs/:orgId/members/:id/leave", async (req) =>
    membership.leaveMandal(await req.org("withdrawals.record", W), parseObjectId(req.params.id, "Member"), await req.body(membership.LeaveSchema)),
  );

  /* ---------------- hapta schemes */
  r.get("/orgs/:orgId/schemes", async (req) => schemeService.listSchemes(await req.org("schemes.view")));
  r.post("/orgs/:orgId/schemes", async (req) =>
    schemeService.createScheme(await req.org("schemes.manage", W), await req.body(schemeService.SchemeInputSchema)),
  );
  r.get("/orgs/:orgId/schemes/:id", async (req) => schemeService.getScheme(await req.org("schemes.view"), parseObjectId(req.params.id, "Scheme")));
  r.patch("/orgs/:orgId/schemes/:id", async (req) =>
    schemeService.updateSchemeMeta(
      await req.org("schemes.manage", W),
      parseObjectId(req.params.id, "Scheme"),
      await req.body(
        z.object({
          name: z.string().trim().min(2).max(120).optional(),
          description: optText(1000),
          notes: optText(2000),
          graceDays: z.number().int().min(0).max(90).optional(),
          endDate: dateOnly.optional().nullable(),
        }),
      ),
    ),
  );
  r.post("/orgs/:orgId/schemes/:id/enroll", async (req) =>
    schemeService.enrollMembers(await req.org("schemes.manage", W), parseObjectId(req.params.id, "Scheme"), await req.body(schemeService.EnrollSchema)),
  );
  r.post("/orgs/:orgId/schemes/:id/exit", async (req) => {
    const b = await req.body(z.object({ memberId: z.string(), reason }));
    return schemeService.exitEnrollment(await req.org("schemes.manage", W), parseObjectId(req.params.id, "Scheme"), parseObjectId(b.memberId, "Member"), b.reason);
  });
  r.post("/orgs/:orgId/schemes/:id/status", async (req) =>
    schemeService.changeSchemeStatus(await req.org("schemes.manage", W), parseObjectId(req.params.id, "Scheme"), await req.body(schemeService.SchemeStatusSchema)),
  );
  r.post("/orgs/:orgId/schemes/:id/revisions", async (req) =>
    schemeService.reviseAmount(await req.org("schemes.manage", W), parseObjectId(req.params.id, "Scheme"), await req.body(schemeService.RevisionSchema)),
  );
  r.post("/orgs/:orgId/schemes/:id/overrides", async (req) =>
    schemeService.setOverride(await req.org("schemes.manage", W), parseObjectId(req.params.id, "Scheme"), await req.body(schemeService.OverrideSchema)),
  );
  r.post("/orgs/:orgId/schemes/:id/generate", async (req) => {
    const ctx = await req.org("schemes.manage", W);
    const b = await req.body(z.object({ upTo: dateOnly.optional() }));
    return schemeService.generateScheme(ctx, parseObjectId(req.params.id, "Scheme"), b.upTo);
  });

  /* ---------------- installments */
  r.get("/orgs/:orgId/installments", async (req) =>
    schemeService.listInstallments(await req.org("installments.view"), req.queryAs(schemeService.InstallmentListQuery)),
  );
  r.get("/orgs/:orgId/installments/groups", async (req) =>
    schemeService.groupInstallments(await req.org("installments.view"), req.queryAs(schemeService.InstallmentGroupQuery)),
  );
  r.get("/orgs/:orgId/installments/:id", async (req) =>
    schemeService.getInstallment(await req.org("installments.view"), parseObjectId(req.params.id, "Installment")),
  );
  r.patch("/orgs/:orgId/installments/:id", async (req) =>
    schemeService.installmentAction(await req.org("installments.manage", W), parseObjectId(req.params.id, "Installment"), await req.body(schemeService.InstallmentActionSchema)),
  );

  /* ---------------- payments / collections */
  r.get("/orgs/:orgId/payments", async (req) =>
    paymentService.listPayments(await req.org("payments.view"), req.queryAs(paymentService.PaymentListQuery)),
  );
  r.post("/orgs/:orgId/payments", async (req) => {
    const ctx = await req.org("payments.record", W);
    const b = await req.body(paymentService.RecordPaymentSchema);
    // already collected from another screen? (collect-guard)
    const guard =
      b.memberId && ObjectId.isValid(b.memberId)
        ? guardFor(ctx, { memberId: new ObjectId(b.memberId), date: b.date, key: b.idempotencyKey, payment: { kind: b.kind, amountPaise: b.amount, schemeId: b.schemeId && ObjectId.isValid(b.schemeId) ? new ObjectId(b.schemeId) : null, eventName: b.eventName } }, b.confirmDuplicate)
        : undefined;
    return paymentService.recordPayment(ctx, b, guard);
  });
  r.get("/orgs/:orgId/payments/:id", async (req) => paymentService.getPayment(await req.org("payments.view"), parseObjectId(req.params.id, "Payment")));
  r.post("/orgs/:orgId/payments/:id/verify", async (req) =>
    paymentService.verifyPayment(await req.org("payments.verify", W), parseObjectId(req.params.id, "Payment"), await req.body(paymentService.VerifySchema)),
  );
  r.post("/orgs/:orgId/payments/:id/reject", async (req) => {
    const b = await req.body(z.object({ reason }));
    return paymentService.rejectPayment(await req.org("payments.verify", W), parseObjectId(req.params.id, "Payment"), b.reason);
  });
  r.post("/orgs/:orgId/payments/:id/reverse", async (req) =>
    paymentService.reversePayment(await req.org("payments.reverse", W), parseObjectId(req.params.id, "Payment"), await req.body(paymentService.ReverseSchema)),
  );
  r.get("/orgs/:orgId/members/:id/allocation-preview", async (req) => {
    const ctx = await req.org("payments.record");
    const q = req.queryAs(z.object({ amount: z.string(), schemeId: z.string().optional() }));
    const { rupeesToPaise } = await import("@/lib/money");
    const amt = rupeesToPaise(q.amount);
    const allocs = await paymentService.autoAllocate(ctx.orgId, parseObjectId(req.params.id, "Member"), amt, q.schemeId ? parseObjectId(q.schemeId) : null);
    const c = await cols();
    const insts = await c.installments.find({ _id: { $in: allocs.map((a) => a.installmentId) }, organizationId: ctx.orgId }, { projection: { periodLabel: 1, dueDate: 1, schemeId: 1 } }).toArray();
    const schemes = await c.haptaSchemes.find({ organizationId: ctx.orgId }, { projection: { name: 1 } }).toArray();
    const im = new Map(insts.map((i) => [i._id.toHexString(), i]));
    const sm = new Map(schemes.map((x) => [x._id.toHexString(), x.name]));
    return allocs.map((a) => {
      const i = im.get(a.installmentId.toHexString());
      return { ...a, periodLabel: i?.periodLabel, dueDate: i?.dueDate, schemeName: i ? sm.get(i.schemeId.toHexString()) : undefined };
    });
  });

  /* ---------------- receipts */
  r.get("/orgs/:orgId/receipts", async (req) => {
    const ctx = await req.org("payments.view");
    const q = req.queryAs(pagination.extend({ memberId: z.string().optional() }));
    return receiptService.listReceipts(ctx, q.memberId ? parseObjectId(q.memberId) : undefined, q.page, q.pageSize);
  });
  r.get("/orgs/:orgId/receipts/:id", async (req) => {
    const ctx = await req.org("self.view");
    // Staff can see any receipt; members only their own.
    const restrict = ctx.can("payments.view") ? undefined : (ctx.membership.memberId ?? null);
    return receiptService.getReceipt(ctx, parseObjectId(req.params.id, "Receipt"), restrict);
  });

  /* ---------------- financial accounts, transfers, adjustments, journal */
  r.get("/orgs/:orgId/accounts", async (req) => {
    const ctx = await req.org("accounts.view");
    const q = req.queryAs(z.object({ asOf: dateOnly.optional() }));
    return accountService.listAccounts(ctx, q.asOf);
  });
  r.post("/orgs/:orgId/accounts", async (req) =>
    accountService.createAccount(await req.org("accounts.manage", W), await req.body(accountService.AccountInputSchema)),
  );
  r.patch("/orgs/:orgId/accounts/:id", async (req) =>
    accountService.updateAccount(
      await req.org("accounts.manage", W),
      parseObjectId(req.params.id, "Account"),
      await req.body(accountService.AccountUpdateSchema),
    ),
  );
  r.post("/orgs/:orgId/transfers", async (req) =>
    accountService.transfer(await req.org("accounts.manage", W), await req.body(accountService.TransferSchema)),
  );
  r.post("/orgs/:orgId/adjustments", async (req) =>
    accountService.adjust(await req.org("transactions.adjust", W), await req.body(accountService.AdjustmentSchema)),
  );
  r.get("/orgs/:orgId/transactions", async (req) =>
    accountService.listTransactions(await req.org("transactions.view"), req.queryAs(accountService.TxnListQuery)),
  );
  // delete entries made by mistake (one or many): undone, then erased with everything behind them
  r.post("/orgs/:orgId/transactions/erase", async (req) => eraseService.eraseTransactions(await req.org("transactions.adjust", W), await req.body(eraseService.EraseSchema)));
  r.post("/orgs/:orgId/transactions/:id/reverse", async (req) => {
    const b = await req.body(z.object({ reason }));
    return accountService.reverseGeneric(await req.org("transactions.adjust", W), parseObjectId(req.params.id, "Transaction"), b.reason);
  });

  /* ---------------- audit log */
  r.get("/orgs/:orgId/audit-logs", async (req) => {
    const ctx = await req.org("audit.view");
    const q = req.queryAs(z.object({ entityType: z.string().optional(), page: z.coerce.number().int().min(1).default(1) }));
    const c = await cols();
    const filter: Record<string, unknown> = { organizationId: ctx.orgId };
    if (q.entityType) filter.entityType = q.entityType;
    const items = await c.auditLogs.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * 50).limit(50).toArray();
    const users = await c.users.find({ _id: { $in: items.map((i) => i.actorId).filter(Boolean) as never[] } }, { projection: { name: 1 } }).toArray();
    const um = new Map(users.map((u) => [u._id.toHexString(), u.name]));
    return items.map((i) => ({ ...i, actorName: i.actorId ? um.get(i.actorId.toHexString()) ?? null : null }));
  });

  /* ---------------- member self-service */
  r.get("/orgs/:orgId/me", async (req) => {
    const ctx = await req.org("self.view");
    const memberId = ctx.membership.memberId;
    if (!memberId) return { member: null, linked: false };
    const c = await cols();
    const member = await c.members.findOne({ _id: memberId, organizationId: ctx.orgId }, { projection: { searchText: 0 } });
    if (!member) throw notFound("Member");
    return { member, linked: true };
  });
  r.get("/orgs/:orgId/me/installments", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) return { items: [], total: 0, page: 1, pageSize: 50 };
    return schemeService.listInstallments(ctx, req.queryAs(schemeService.InstallmentListQuery), ctx.membership.memberId);
  });
  /** The member's own schemes, each with its full schedule (past and future months). */
  r.get("/orgs/:orgId/me/schemes", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) return [];
    return schemeService.memberSchemes(ctx, ctx.membership.memberId);
  });
  r.get("/orgs/:orgId/me/payments", async (req) => {
    const ctx = await req.org("self.view");
    if (!ctx.membership.memberId) return { items: [], total: 0, totalAmountPaise: 0, page: 1, pageSize: 25 };
    return paymentService.listPayments(ctx, req.queryAs(paymentService.PaymentListQuery), ctx.membership.memberId);
  });
  r.get("/orgs/:orgId/me/receipts", async (req) => {
    const ctx = await req.org("self.view");
    const q = req.queryAs(pagination);
    if (!ctx.membership.memberId) return { items: [], total: 0, page: q.page, pageSize: q.pageSize };
    return receiptService.listReceipts(ctx, ctx.membership.memberId, q.page, q.pageSize);
  });
  r.post("/orgs/:orgId/me/payment-requests", async (req) =>
    paymentService.submitMemberPaymentRequest(await req.org("self.submitPayment", W), await req.body(paymentService.MemberPaymentRequestSchema)),
  );
}
