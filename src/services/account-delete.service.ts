import type { ObjectId } from "mongodb";
import { z } from "zod";
import { cols, COLLECTION_NAMES, type Collections } from "@/lib/collections";
import { audit } from "@/lib/audit";
import { badRequest, conflict } from "@/lib/errors";
import type { AuthContext } from "@/lib/auth";
import type { AttachmentRef } from "@/types/models";
import { appleRevoke } from "@/lib/apple";
import { leaveAllBooks } from "./personal-family.service";
import { storage } from "./upload.service";

/**
 * Delete my account (App Store guideline 5.1.1(v): an app that creates accounts must let people
 * delete them in the app).
 *
 * What goes: the login itself, sessions, phones registered for push, notifications, sign-in
 * tokens, the whole Personal Hisab (books, wallets, entries, reminders, bills and their files),
 * and the Apple sign-in (revoked at Apple, when it was used).
 *
 * Mandals:
 *   - one where they are the only login (nobody else can sign in): deleted with everything in it;
 *   - one where they are the only admin of an active Mandal that others use: deletion stops
 *     until they make someone else admin (otherwise nobody could run it);
 *   - any other: their login is removed; their member record stays — it is part of the Mandal's
 *     books (hapta paid, upad, savings) — just no longer linked to a login.
 */

export const DeleteAccountSchema = z.object({
  /** typed by the person to confirm */
  confirm: z.literal("DELETE", { message: "Type DELETE to confirm" }),
});

interface MandalRef {
  _id: ObjectId;
  name: string;
}

/** What deleting the account would do — shown before they confirm. */
export async function deletePreview(auth: AuthContext) {
  const c = await cols();
  const userId = auth.user._id;
  const mine = await c.organizationMemberships.find({ userId, status: { $in: ["active", "pending"] } }).toArray();
  const orgs = await c.organizations.find({ _id: { $in: mine.map((m) => m.organizationId) } }, { projection: { name: 1, status: 1, "settings.settlement": 1 } }).toArray();
  const blockers: MandalRef[] = [];
  const deleted: MandalRef[] = [];
  const kept: MandalRef[] = [];
  for (const o of orgs) {
    const others = await c.organizationMemberships.countDocuments({ organizationId: o._id, userId: { $ne: userId }, status: "active" });
    const me = mine.find((m) => m.organizationId.equals(o._id))!;
    if (others === 0) {
      // nobody else can sign in to it: it goes with the account
      if (me.status === "active") deleted.push({ _id: o._id, name: o.name });
      else kept.push({ _id: o._id, name: o.name }); // only a pending join request: it isn't theirs
      continue;
    }
    const closed = o.status !== "active" || !!o.settings?.settlement?.closedAt;
    if (me.status === "active" && me.role === "admin" && !closed) {
      const otherAdmins = await c.organizationMemberships.countDocuments({ organizationId: o._id, userId: { $ne: userId }, status: "active", role: "admin" });
      if (otherAdmins === 0) {
        blockers.push({ _id: o._id, name: o.name });
        continue;
      }
    }
    kept.push({ _id: o._id, name: o.name });
  }
  return {
    email: auth.user.email,
    platformAdmin: auth.user.isPlatformAdmin,
    /** make someone else admin of these first */
    blockers,
    /** deleted with the account (they are the only login) */
    mandalsDeleted: deleted,
    /** they leave these; their member record stays in the Mandal's books */
    mandalsLeft: kept,
  };
}

/** Delete the signed-in person's account. */
export async function deleteAccount(auth: AuthContext, _input: z.infer<typeof DeleteAccountSchema>, ip: string) {
  if (auth.user.isPlatformAdmin) throw badRequest("A platform admin can't delete their account here. Ask another platform admin to remove your platform admin rights first.");
  const p = await deletePreview(auth);
  if (p.blockers.length) {
    throw conflict(`Make someone else an admin of ${p.blockers.map((b) => b.name).join(", ")} first`, { blockers: p.blockers });
  }
  const c = await cols();
  const userId = auth.user._id;
  const user = await c.users.findOne({ _id: userId });
  if (!user) return { ok: true };

  // Apple: revoke the sign-in (best effort — the account goes either way)
  if (user.appleAuth?.refreshToken) await appleRevoke(user.appleAuth.refreshToken, user.appleAuth.clientId);

  // Mandals only they could sign in to
  for (const o of p.mandalsDeleted) await deleteMandal(c, o._id);

  // the other Mandals: the login goes, the member record stays (unlinked)
  await c.organizationMemberships.deleteMany({ userId });
  await c.members.updateMany({ userId }, { $set: { userId: null, updatedAt: new Date() } });

  // the family books they joined, and their own other books: a family book goes to whoever has been
  // in it longest; any other is deleted with everything in it
  await leaveAllBooks(userId);

  // Personal Hisab, with the bill photos
  const bills = await c.personalBills.find({ userId, url: { $type: "string" } }, { projection: { url: 1 } }).toArray();
  await removeFiles(bills.map((b) => b.url));
  await Promise.all([
    c.personalEntries.deleteMany({ userId }),
    c.personalWallets.deleteMany({ userId }),
    c.personalCategories.deleteMany({ userId }),
    c.personalReminders.deleteMany({ userId }),
    c.personalHousehold.deleteMany({ userId }),
    c.personalUdhar.deleteMany({ userId }),
    c.personalOccasions.deleteMany({ userId }),
    c.personalLoans.deleteMany({ userId }),
    c.personalBills.deleteMany({ userId }),
    c.personalBooks.deleteMany({ userId }),
  ]);

  // signing in, phones, notifications — then the account itself
  await Promise.all([c.sessions.deleteMany({ userId }), c.authTokens.deleteMany({ userId }), c.pushDevices.deleteMany({ userId }), c.notifications.deleteMany({ userId })]);
  await c.users.deleteOne({ _id: userId });
  // no name or email: the person is gone; Mandal records only keep "a deleted user"
  await audit({ actorId: userId, action: "user.delete", entityType: "user", entityId: userId, after: { mandalsDeleted: p.mandalsDeleted.length, mandalsLeft: p.mandalsLeft.length }, ip });
  return { ok: true, mandalsDeleted: p.mandalsDeleted.length };
}

/** Everything belonging to one Mandal: every record, numbering counters and stored files. */
async function deleteMandal(c: Collections, orgId: ObjectId) {
  const skip = new Set<keyof Collections>(["users", "sessions", "authTokens", "rateLimits", "organizations", "counters"]);
  const files: string[] = [];
  for (const name of COLLECTION_NAMES) {
    if (skip.has(name)) continue;
    const col = c[name] as unknown as Collections["payments"];
    const withFiles = await col.find({ organizationId: orgId, "attachments.0": { $exists: true } } as never, { projection: { attachments: 1 } }).toArray();
    for (const d of withFiles) files.push(...((d.attachments ?? []) as AttachmentRef[]).map((a) => a.url));
    await col.deleteMany({ organizationId: orgId } as never);
  }
  // copies of this Mandal's money in people's Personal Hisab
  await c.personalEntries.deleteMany({ "source.organizationId": orgId });
  const org = await c.organizations.findOne({ _id: orgId }, { projection: { logoUrl: 1 } });
  if (org?.logoUrl) files.push(org.logoUrl);
  await c.counters.deleteMany({ _id: { $regex: `^${orgId.toHexString()}:` } });
  await c.organizations.deleteOne({ _id: orgId });
  await removeFiles(files);
}

async function removeFiles(urls: (string | null | undefined)[]) {
  const s = storage();
  if (!s) return;
  for (const u of urls) if (u) await s.del(u).catch((e) => console.warn("[account-delete] could not delete a file", e));
}
