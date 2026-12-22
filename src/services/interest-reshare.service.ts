import { ObjectId, type ClientSession, type Filter } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { withTransaction } from "@/lib/db";
import { audit } from "@/lib/audit";
import { badRequest, conflict } from "@/lib/errors";
import type { OrgContext } from "@/lib/auth";
import type { FundLoanPaymentDoc, LedgerEntryDoc, MemberDoc } from "@/types/models";
import { MEMBER_FUNDS } from "./ledger.service";
import { saversOf, splitByWeight } from "./fund-loan.service";

/**
 * Upad interest used to be shared by each member's savings at the minute it was recorded, so on
 * a collection day the order of the entries decided who earned more. It is shared by hapta shares
 * now; this puts right what was shared before: every running payment is split again by shares, and
 * its entries (member passbooks, books, the payment's own list) are corrected where they stand, so
 * the passbook reads as if it had been shared by shares from the start, and undoing a payment later
 * takes back exactly what it gave. No cash moves and the total shared stays the same.
 *
 * Left as they are: money in a closed month, and what members who have left were given.
 */

type Share = FundLoanPaymentDoc["shares"][number];
interface Change {
  payment: FundLoanPaymentDoc;
  next: Map<string, number>;
}

/** Someone who paid to join later already paid for the interest shared before that day. */
const belonged = (m: Pick<MemberDoc, "joining">, p: FundLoanPaymentDoc) =>
  !m.joining || m.joining.status === "waived" || (m.joining.status === "paid" && !!m.joining.at && m.joining.at <= p.createdAt);

async function plan(ctx: OrgContext, session?: ClientSession) {
  const c = await cols();
  const closed = ctx.org.settings.closedThrough;
  const members = await c.members
    .find({ organizationId: ctx.orgId, status: "active" }, { session, projection: { name: 1, membershipNumber: 1, haptaShares: 1, balancePaise: 1, joining: 1 } })
    .sort({ membershipNumber: 1 })
    .toArray();
  const payments = await c.fundLoanPayments.find({ organizationId: ctx.orgId, status: "valid", "shares.0": { $exists: true } }, { session }).sort({ createdAt: 1, _id: 1 }).toArray();
  const active = new Set(members.map((m) => m._id.toHexString()));
  const saves = await saversOf(ctx.orgId, session);
  const now = new Map<string, number>();
  const correct = new Map<string, number>();
  const add = (map: Map<string, number>, id: string, n: number) => map.set(id, (map.get(id) ?? 0) + n);
  const changes: Change[] = [];
  let closedPayments = 0;
  for (const p of payments) {
    const mine = p.shares.filter((s) => active.has(s.memberId.toHexString()));
    const had = new Map(mine.map((s) => [s.memberId.toHexString(), s.amountPaise]));
    const pool = mine.reduce((t, s) => t + s.amountPaise, 0);
    const weights = members.filter((m) => saves(m) && belonged(m, p)).map((m) => ({ id: m._id.toHexString(), w: m.haptaShares ?? 1 }));
    const locked = !!closed && p.date <= closed;
    const next = locked || pool <= 0 || weights.length === 0 ? had : splitByWeight(pool, weights);
    for (const [id, n] of had) add(now, id, n);
    for (const [id, n] of next) add(correct, id, n);
    const differs = next.size !== had.size || [...next].some(([id, n]) => had.get(id) !== n);
    if (differs) changes.push({ payment: p, next });
    else if (locked) closedPayments++;
  }
  const rows = members.map((m) => {
    const id = m._id.toHexString();
    const was = now.get(id) ?? 0;
    const is = correct.get(id) ?? 0;
    return {
      memberId: m._id,
      name: m.name,
      membershipNumber: m.membershipNumber,
      shares: m.haptaShares ?? 1,
      nowPaise: was,
      correctPaise: is,
      differencePaise: is - was,
      balancePaise: m.balancePaise ?? 0,
      balanceAfterPaise: (m.balancePaise ?? 0) + is - was,
    };
  });
  return { rows, changes, closedPayments, movedPaise: rows.reduce((t, r) => t + Math.max(0, r.differencePaise), 0) };
}

/** What each member was given, what they get by shares, and the difference. Changes nothing. */
export async function reshareInterestPreview(ctx: OrgContext) {
  const { rows, changes, closedPayments, movedPaise } = await plan(ctx);
  return { rows, payments: changes.length, closedPayments, movedPaise };
}

/** `expectedMovedPaise`: the total the screen showed; refused if the hisab has changed since. */
export const ReshareSchema = z.object({ expectedMovedPaise: z.number().int().nonnegative() });

export async function reshareInterest(ctx: OrgContext, input: z.infer<typeof ReshareSchema>) {
  if (ctx.org.settings.settlement) throw badRequest("This Mandal is being closed, so interest can't be shared again");
  const c = await cols();
  return withTransaction(async (session) => {
    const { rows, changes, movedPaise } = await plan(ctx, session);
    if (changes.length === 0) return { payments: 0, movedPaise: 0 };
    if (movedPaise !== input.expectedMovedPaise) throw conflict("The hisab changed since you opened this. Check the new amounts and try again.");
    const short = rows.find((r) => r.differencePaise < 0 && r.balanceAfterPaise < 0);
    if (short) throw badRequest(`${short.name} has already taken this money out, so their savings would go below zero`);

    const at = new Date();
    const active = new Set(rows.map((r) => r.memberId.toHexString()));
    const lines = new Map<string, { txn: ObjectId; payment: FundLoanPaymentDoc; diff: Map<string, number> }>();
    for (const { payment: p, next } of changes) {
      const had = new Map(p.shares.map((s) => [s.memberId.toHexString(), s]));
      const sample = await c.memberLedger.findOne({ _id: p.shares[0].ledgerEntryId, organizationId: ctx.orgId }, { session });
      if (!sample) throw conflict("A passbook entry for this interest is missing, so nothing was changed");
      const shares: Share[] = p.shares.filter((s) => !active.has(s.memberId.toHexString()));
      const t = lines.get(p.transactionId.toHexString()) ?? { txn: p.transactionId, payment: p, diff: new Map<string, number>() };
      lines.set(p.transactionId.toHexString(), t);
      for (const id of new Set([...had.keys(), ...next.keys()])) {
        if (!active.has(id)) continue;
        const old = had.get(id);
        const amount = next.get(id) ?? 0;
        const memberId = new ObjectId(id);
        t.diff.set(id, (t.diff.get(id) ?? 0) + amount - (old?.amountPaise ?? 0));
        if (old && amount > 0) {
          if (old.amountPaise !== amount) await c.memberLedger.updateOne({ _id: old.ledgerEntryId, organizationId: ctx.orgId }, { $set: { creditPaise: amount } }, { session });
          shares.push({ ...old, amountPaise: amount });
        } else if (old) {
          await c.memberLedger.deleteOne({ _id: old.ledgerEntryId, organizationId: ctx.orgId }, { session });
        } else if (amount > 0) {
          const _id = new ObjectId();
          await c.memberLedger.insertOne({ ...sample, _id, memberId, creditPaise: amount, debitPaise: 0, dedupeKey: `flp:${p._id.toHexString()}:${id}` }, { session });
          shares.push({ memberId, amountPaise: amount, ledgerEntryId: _id });
        }
      }
      await c.fundLoanPayments.updateOne({ _id: p._id, status: "valid" }, { $set: { shares } }, { session });
    }

    // the books: one member-funds line per member in each transaction, same total as before
    for (const { txn, diff } of lines.values()) {
      const match: Filter<LedgerEntryDoc> = { organizationId: ctx.orgId, transactionId: txn, accountKey: MEMBER_FUNDS };
      const old = await c.ledgerEntries.find(match, { session }).toArray();
      const by = new Map<string, number>();
      for (const l of old) if (l.memberId) by.set(l.memberId.toHexString(), (by.get(l.memberId.toHexString()) ?? 0) + l.creditPaise - l.debitPaise);
      for (const [id, n] of diff) by.set(id, (by.get(id) ?? 0) + n);
      const total = old.reduce((s, l) => s + l.creditPaise - l.debitPaise, 0);
      const fresh = [...by].filter(([, n]) => n !== 0);
      if (!old.length || fresh.some(([, n]) => n < 0) || fresh.reduce((s, [, n]) => s + n, 0) !== total) throw conflict("The books for this interest don't match, so nothing was changed");
      await c.ledgerEntries.deleteMany(match, { session });
      await c.ledgerEntries.insertMany(fresh.map(([id, n]) => ({ ...old[0], _id: new ObjectId(), memberId: new ObjectId(id), creditPaise: n, debitPaise: 0 })), { session });
    }

    const moved = rows.filter((r) => r.differencePaise !== 0);
    for (const r of moved) await c.members.updateOne({ _id: r.memberId, organizationId: ctx.orgId }, { $inc: { balancePaise: r.differencePaise }, $set: { updatedAt: at } }, { session });
    await audit(
      {
        organizationId: ctx.orgId,
        actorId: ctx.user._id,
        action: "upadInterest.reshare",
        entityType: "organization",
        entityId: ctx.orgId,
        before: { payments: changes.map(({ payment: p }) => ({ _id: p._id, shares: p.shares.map((s) => ({ memberId: s.memberId, amountPaise: s.amountPaise })) })) },
        after: { amountPaise: movedPaise, payments: changes.length, members: moved.map((r) => ({ memberId: r.memberId, fromPaise: r.nowPaise, toPaise: r.correctPaise })) },
      },
      session,
    );
    return { payments: changes.length, movedPaise };
  });
}
