import { ObjectId } from "mongodb";
import { z } from "zod";
import { audit } from "@/lib/audit";
import type { OrgContext } from "@/lib/auth";
import { cols } from "@/lib/collections";
import { diffDays, todayIn } from "@/lib/dates";
import { badRequest, conflict, forbidden, isDuplicateKeyError, notFound } from "@/lib/errors";
import type { OrganizationDoc, PollDoc } from "@/types/models";
import { dateOnly, idempotencyKey, objectId, optText } from "@/validators/common";
import { copy } from "./notification-copy";
import { notify, notifyOrgMembers } from "./notification.service";

/**
 * Member voting: an admin asks the Mandal a question ("Give ₹50,000 upad to Ramesh?"), each active
 * member has one vote, and the result is kept for everyone to see.
 *
 * - Open voting: who voted what is shown with the result, and a vote can be changed until it closes.
 *   For a member who doesn't use the app, the admin can enter the vote (said so next to it).
 * - Secret voting: only who has voted and the totals are stored — never who chose what, so nobody
 *   can look it up later, not even in a backup. A secret vote can't be changed for the same reason,
 *   and its result shows only once voting is over.
 *
 * Voting ends at the end of the last day (nothing has to run for that), or when an admin closes it.
 */

export const PollSchema = z.object({
  question: z.string().trim().min(3, "Write the question").max(200),
  details: optText(1000),
  /** left out: Yes / No */
  options: z
    .array(z.string().trim().min(1, "Fill in every choice").max(80))
    .min(2, "Give at least two choices")
    .max(6, "Up to 6 choices")
    .refine((o) => new Set(o.map((x) => x.toLowerCase())).size === o.length, "Two choices are the same")
    .optional(),
  secret: z.boolean().default(false),
  /** the last day to vote */
  endsOn: dateOnly,
  idempotencyKey,
});
export const VoteSchema = z.object({ option: z.number().int().min(0).max(5) });
export const VoteForSchema = VoteSchema.extend({ memberId: objectId });

const MAX_DAYS = 60;
const choices = (p: Pick<PollDoc, "options">) => p.options?.length ?? 2;
const isOver = (p: PollDoc, today: Date) => p.status !== "open" || p.endsOn < today;
const countsOf = (p: PollDoc) => (p.secret ? p.counts : (p.votes.reduce((n, v) => (n[v.option]++, n), new Array<number>(choices(p)).fill(0)) as number[]));
const votedIds = (p: PollDoc) => (p.secret ? p.voted : p.votes.map((v) => v.memberId));

/** The voter this login stands for: an active member linked to it, or null (e.g. an admin with no savings of their own). */
async function voterOf(ctx: OrgContext): Promise<ObjectId | null> {
  const id = ctx.membership.memberId;
  if (!id || ctx.platformView) return null;
  return (await (await cols()).members.findOne({ _id: id, organizationId: ctx.orgId, status: "active" }, { projection: { _id: 1 } })) ? id : null;
}

async function pollOf(ctx: OrgContext, id: ObjectId) {
  const p = await (await cols()).polls.findOne({ _id: id, organizationId: ctx.orgId });
  if (!p) throw notFound("Vote");
  return p;
}

export async function listPolls(ctx: OrgContext) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const manage = ctx.can("org.settings.manage");
  const [polls, members, logins, me] = await Promise.all([
    c.polls.find({ organizationId: ctx.orgId }).sort({ createdAt: -1 }).limit(50).toArray(),
    c.members.find({ organizationId: ctx.orgId }, { projection: { name: 1, status: 1, position: 1 } }).sort({ position: 1, name: 1 }).toArray(),
    manage ? c.organizationMemberships.find({ organizationId: ctx.orgId, status: "active", memberId: { $ne: null } }, { projection: { memberId: 1 } }).toArray() : [],
    voterOf(ctx),
  ]);
  const name = new Map(members.map((m) => [m._id.toHexString(), m.name]));
  const active = members.filter((m) => m.status === "active");
  const withLogin = new Set(logins.map((l) => String(l.memberId)));

  const items = polls.map((p) => {
    const over = isOver(p, today);
    const voted = new Set(votedIds(p).map((x) => x.toHexString()));
    const iVoted = !!me && voted.has(me.toHexString());
    // seeing how others voted first would sway people: the result comes after your own vote
    const show = p.status !== "cancelled" && (over || (!p.secret && (iVoted || !me)));
    const waiting = active.filter((m) => !voted.has(m._id.toHexString()));
    return {
      _id: p._id,
      question: p.question,
      details: p.details ?? null,
      options: p.options ?? null,
      secret: p.secret,
      endsOn: p.endsOn,
      state: p.status === "cancelled" ? ("cancelled" as const) : over ? ("closed" as const) : ("open" as const),
      cancelReason: p.cancelReason ?? null,
      voted: voted.size,
      /** members who could vote: as it was when it closed, else today's active members */
      of: Math.max(p.eligible ?? active.length, voted.size),
      canVote: !!me && !over && !(p.secret && iVoted),
      iVoted,
      mine: !p.secret && me ? (p.votes.find((v) => v.memberId.equals(me))?.option ?? null) : null,
      counts: show ? countsOf(p) : null,
      votes: show && !p.secret ? p.votes.map((v) => ({ name: name.get(v.memberId.toHexString()) ?? "—", option: v.option, entered: !!v.entered })) : null,
      /** for the admin: who hasn't voted, and for whom the vote can be entered (no login of their own) */
      waiting: manage && !over ? waiting.map((m) => ({ memberId: m._id, name: m.name, enter: !p.secret && !withLogin.has(m._id.toHexString()) })) : null,
    };
  });
  return { open: items.filter((p) => p.state === "open"), past: items.filter((p) => p.state !== "open"), canManage: manage && !ctx.platformView };
}

/** Questions waiting for this person's vote (their home page). */
export async function pollsWaiting(ctx: OrgContext) {
  const me = await voterOf(ctx);
  if (!me) return { count: 0, first: null };
  const c = await cols();
  const q = { organizationId: ctx.orgId, status: "open" as const, endsOn: { $gte: todayIn(ctx.org.settings.timezone) }, "votes.memberId": { $ne: me }, voted: { $ne: me } };
  const list = await c.polls.find(q, { projection: { question: 1, endsOn: 1 } }).sort({ endsOn: 1 }).limit(20).toArray();
  return { count: list.length, first: list[0] ?? null };
}

export async function createPoll(ctx: OrgContext, input: z.infer<typeof PollSchema>) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const days = diffDays(input.endsOn, today);
  if (days < 0) throw badRequest("The last day to vote can't be in the past");
  if (days > MAX_DAYS) throw badRequest(`Voting can stay open for up to ${MAX_DAYS} days`);
  const now = new Date();
  const doc: PollDoc = {
    _id: new ObjectId(),
    organizationId: ctx.orgId,
    question: input.question,
    details: input.details,
    options: input.options ?? null,
    secret: input.secret,
    endsOn: input.endsOn,
    status: "open",
    votes: [],
    voted: [],
    counts: new Array<number>(input.options?.length ?? 2).fill(0),
    createdBy: ctx.user._id,
    idempotencyKey: input.idempotencyKey,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await c.polls.insertOne(doc);
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e;
    const prior = await c.polls.findOne({ organizationId: ctx.orgId, idempotencyKey: input.idempotencyKey });
    if (!prior) throw e;
    return { pollId: prior._id };
  }
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "poll.create", entityType: "poll", entityId: doc._id, after: { question: doc.question, options: doc.options, secret: doc.secret, endsOn: doc.endsOn } });
  await notifyOrgMembers(ctx.orgId, { actorId: ctx.user._id, type: "poll.new", copy: copy("poll.new", { question: doc.question, endsOn: doc.endsOn.toISOString() }, ctx.org.settings.currency), link: `/org/${ctx.orgId}/votes`, dedupeKey: `poll:${doc._id}` }, { exceptUserIds: [ctx.user._id] });
  return { pollId: doc._id };
}

/** Record one member's vote. The conditions are in the update itself: nobody votes twice or after the end. */
async function record(ctx: OrgContext, p: PollDoc, memberId: ObjectId, option: number, entered: boolean) {
  if (option >= choices(p)) throw badRequest("Pick one of the choices");
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  if (isOver(p, today)) throw conflict("Voting is over");
  const now = new Date();
  const open = { _id: p._id, status: "open" as const, endsOn: { $gte: today } };
  if (p.secret) {
    const r = await c.polls.updateOne({ ...open, voted: { $ne: memberId } }, { $push: { voted: memberId }, $inc: { [`counts.${option}`]: 1 }, $set: { updatedAt: now } });
    if (!r.modifiedCount) throw conflict((await pollOf(ctx, p._id)).voted.some((x) => x.equals(memberId)) ? "You have already voted. A secret vote can't be changed." : "Voting is over");
    return { ok: true };
  }
  const vote = { memberId, option, at: now, by: ctx.user._id, ...(entered ? { entered: true } : {}) };
  const r = await c.polls.updateOne(open, [{ $set: { votes: { $concatArrays: [{ $filter: { input: "$votes", as: "v", cond: { $ne: ["$$v.memberId", memberId] } } }, { $literal: [vote] }] }, updatedAt: now } }]);
  if (!r.modifiedCount) throw conflict("Voting is over");
  return { ok: true };
}

export async function castVote(ctx: OrgContext, id: ObjectId, input: z.infer<typeof VoteSchema>) {
  const [p, me] = await Promise.all([pollOf(ctx, id), voterOf(ctx)]);
  if (!me) throw forbidden("Only active members of the Mandal can vote");
  return record(ctx, p, me, input.option, false);
}

/** The admin enters the vote of a member who doesn't use the app (open voting only). */
export async function enterVote(ctx: OrgContext, id: ObjectId, input: z.infer<typeof VoteForSchema>) {
  const p = await pollOf(ctx, id);
  if (p.secret) throw badRequest("In a secret vote each member votes on their own phone");
  const c = await cols();
  const [member, login] = await Promise.all([
    c.members.findOne({ _id: input.memberId, organizationId: ctx.orgId, status: "active" }, { projection: { name: 1 } }),
    c.organizationMemberships.findOne({ organizationId: ctx.orgId, memberId: input.memberId, status: "active" }, { projection: { _id: 1 } }),
  ]);
  if (!member) throw notFound("Member");
  if (login) throw badRequest(`${member.name} uses the app and votes there`);
  await record(ctx, p, input.memberId, input.option, true);
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "poll.enterVote", entityType: "poll", entityId: id, after: { question: p.question, member: member.name, option: input.option } });
  return { ok: true };
}

/** Voting is over: keep how many could vote, and tell everyone the result (once). */
async function finish(org: Pick<OrganizationDoc, "_id" | "settings">, p: PollDoc, actorId?: ObjectId) {
  const c = await cols();
  const eligible = await c.members.countDocuments({ organizationId: org._id, status: "active" });
  const now = new Date();
  const done = await c.polls.findOneAndUpdate({ _id: p._id, status: "open" }, { $set: { status: "closed", closedAt: now, eligible, updatedAt: now, ...(actorId ? { closedBy: actorId } : {}) } }, { returnDocument: "after" });
  if (!done) return false;
  const counts = countsOf(done);
  const top = Math.max(...counts);
  const winners = counts.flatMap((n, i) => (n === top ? [i] : []));
  await notifyOrgMembers(org._id, {
    actorId,
    type: "poll.result",
    copy: copy(
      "poll.result",
      { question: done.question, yesNo: done.options ? 0 : 1, yes: counts[0], no: counts[1], total: counts.reduce((a, b) => a + b, 0), winner: top > 0 && winners.length === 1 && done.options ? done.options[winners[0]] : "", votes: top },
      org.settings.currency,
    ),
    link: `/org/${org._id}/votes`,
    dedupeKey: `poll-result:${p._id}`,
  });
  return true;
}

export async function closePoll(ctx: OrgContext, id: ObjectId) {
  const p = await pollOf(ctx, id);
  if (!(await finish(ctx.org, p, ctx.user._id))) throw conflict("Voting is already over");
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "poll.close", entityType: "poll", entityId: id, after: { question: p.question } });
  return { ok: true };
}

/** Asked by mistake: the question stays in the list, marked withdrawn, without a result. */
export async function cancelPoll(ctx: OrgContext, id: ObjectId, reason?: string) {
  const p = await pollOf(ctx, id);
  const c = await cols();
  const now = new Date();
  const r = await c.polls.updateOne({ _id: id, status: "open", endsOn: { $gte: todayIn(ctx.org.settings.timezone) } }, { $set: { status: "cancelled", cancelReason: reason || undefined, closedAt: now, closedBy: ctx.user._id, updatedAt: now } });
  if (!r.modifiedCount) throw conflict("Voting is already over");
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "poll.cancel", entityType: "poll", entityId: id, reason, before: { question: p.question } });
  return { ok: true };
}

/** Remind those who haven't voted, at most once a day each. */
export async function remindPoll(ctx: OrgContext, id: ObjectId) {
  const p = await pollOf(ctx, id);
  const today = todayIn(ctx.org.settings.timezone);
  if (isOver(p, today)) throw conflict("Voting is over");
  const c = await cols();
  const voted = votedIds(p);
  const active = await c.members.find({ organizationId: ctx.orgId, status: "active", _id: { $nin: voted } }, { projection: { _id: 1 } }).toArray();
  const logins = await c.organizationMemberships.find({ organizationId: ctx.orgId, status: "active", memberId: { $in: active.map((m) => m._id) }, userId: { $ne: ctx.user._id } }, { projection: { userId: 1 } }).toArray();
  for (const l of logins)
    await notify({ organizationId: ctx.orgId, userId: l.userId, actorId: ctx.user._id, type: "poll.remind", copy: copy("poll.remind", { question: p.question, endsOn: p.endsOn.toISOString() }, ctx.org.settings.currency), link: `/org/${ctx.orgId}/votes`, dedupeKey: `poll-remind:${id}:${today.toISOString().slice(0, 10)}:${l.userId}` });
  return { reminded: logins.length };
}

/** Daily job: votes whose last day has passed are closed and their result announced. */
export async function finishEndedPolls(org: OrganizationDoc, today: Date) {
  const c = await cols();
  for (const p of await c.polls.find({ organizationId: org._id, status: "open", endsOn: { $lt: today } }).toArray()) await finish(org, p);
}
