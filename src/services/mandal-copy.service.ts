import { z } from "zod";
import { audit } from "@/lib/audit";
import { requireOrgAccess, type AuthContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { forbidden } from "@/lib/errors";
import type { MemberDoc, OrganizationSettings } from "@/types/models";
import { money } from "@/validators/common";
import { createMember } from "./member.service";
import { createOrganization, CreateOrgSchema } from "./organization.service";

export const MandalCopySchema = z.object({
  name: CreateOrgSchema.shape.name,
  /** first hapta month of the new Mandal (YYYY-MM) */
  haptaStartMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM"),
  /** hapta per member; left out = no monthly hapta yet */
  monthlyHaptaAmount: money().optional(),
  /** bring the active members too (default true) */
  members: z.boolean().default(true),
});

/**
 * Settings that make sense in a new Mandal. Left out on purpose: anything about this one's own
 * money or history (UPI account, closed months, closing, the paper import, the hapta scheme).
 */
const COPIED = [
  "timezone",
  "receiptPrefix",
  "requirePaymentVerification",
  "expenseApprovalThresholdPaise",
  "reminderDaysBefore",
  "overdueReminderEveryDays",
  "managerPermissions",
  "expenseCategories",
  "installmentHorizonMonths",
  "haptaTreatment",
  "interest",
  "withdrawals",
  "fundLoans",
  "membership",
] as const satisfies readonly (keyof OrganizationSettings)[];

/**
 * Start a new Mandal like one I run: the same rules, and (if asked) the same active members with
 * their numbers, order and hapta shares. No money, no hapta history, no upad, and nobody else's
 * login: other people are invited to the new Mandal as usual.
 */
export async function copyMandal(auth: AuthContext, fromId: string, input: z.infer<typeof MandalCopySchema>, ip: string) {
  const from = await requireOrgAccess(auth, fromId, "org.settings.manage");
  const c = await cols();
  // a platform admin may look at any Mandal, but copies only their own
  const me = await c.organizationMemberships.findOne({ organizationId: from.orgId, userId: auth.user._id, role: "admin", status: "active" });
  if (!me) throw forbidden("Only an admin of this Mandal can copy it");

  const src = from.org;
  const made = await createOrganization(
    auth,
    {
      name: input.name,
      description: src.description,
      address: src.address,
      city: src.city,
      state: src.state,
      pincode: src.pincode,
      contactPhone: src.contactPhone,
      contactEmail: src.contactEmail,
      registrationNumber: undefined,
      registrationDetails: undefined,
      financialYearStartMonth: src.settings.financialYearStartMonth,
      currency: src.settings.currency as z.infer<typeof CreateOrgSchema>["currency"],
      haptaDueDay: src.settings.monthlyHapta?.dueDay ?? 10,
      creatorIsMember: false,
    },
    ip,
  );
  const id = String(made.id);
  const settings = Object.fromEntries(COPIED.filter((k) => src.settings[k] !== undefined).map((k) => [`settings.${k}`, src.settings[k]]));
  const first = await requireOrgAccess(auth, id, "org.view");
  await c.organizations.updateOne({ _id: first.orgId }, { $set: { ...settings, updatedAt: new Date() } });
  const ctx = await requireOrgAccess(auth, id, "org.view");

  const { enrollInMonthlyHapta, firstOfMonth, setupMonthlyHapta } = await import("./monthly.service");
  const start = firstOfMonth(input.haptaStartMonth);
  const created: MemberDoc[] = [];
  if (input.members) {
    const { memberOrder } = await import("./member.service");
    const list = (await c.members.find({ organizationId: from.orgId, status: "active" }).toArray()).sort(memberOrder);
    for (const [i, m] of list.entries()) {
      const doc = await createMember(ctx, {
        name: m.name,
        membershipNumber: m.membershipNumber,
        phone: m.phone,
        email: m.email,
        address: m.address,
        haptaShares: m.haptaShares,
        joiningDate: start,
        enrollInMonthlyHapta: false,
        inviteToApp: false,
      });
      const mine = !!m.userId?.equals(auth.user._id);
      await c.members.updateOne({ _id: doc._id }, { $set: { position: i + 1, ...(mine ? { userId: auth.user._id } : {}) } });
      if (mine) await c.organizationMemberships.updateOne({ _id: ctx.membership._id }, { $set: { memberId: doc._id, updatedAt: new Date() } });
      created.push(doc);
    }
  }
  if (input.monthlyHaptaAmount) {
    await setupMonthlyHapta(ctx, { amount: input.monthlyHaptaAmount, startMonth: input.haptaStartMonth, dueDay: src.settings.monthlyHapta?.dueDay ?? 10, enrollAllActive: false });
    // everyone from the first month, each with their own number of haptas
    await enrollInMonthlyHapta(ctx, created.map((m) => m._id), input.haptaStartMonth);
  }
  await audit({ organizationId: ctx.orgId, actorId: auth.user._id, action: "organization.copy", entityType: "organization", entityId: ctx.orgId, after: { from: src.name, members: created.length } });
  return { id, name: made.name, status: made.status, members: created.length };
}
