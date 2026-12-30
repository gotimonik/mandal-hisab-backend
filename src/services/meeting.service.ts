import { ObjectId } from "mongodb";
import { z } from "zod";
import { cols } from "@/lib/collections";
import { audit } from "@/lib/audit";
import { badRequest, conflict, isDuplicateKeyError, notFound } from "@/lib/errors";
import { diffDays, todayIn } from "@/lib/dates";
import type { OrgContext } from "@/lib/auth";
import type { MeetingDoc, OrganizationDoc } from "@/types/models";
import { dateOnly, idempotencyKey, objectId, optText } from "@/validators/common";
import { notifyOrgMembers } from "./notification.service";
import { copy } from "./notification-copy";

/**
 * Mandal meet-ups. An admin sets the date, time and place (the Mandal's address unless they
 * change it) and anything else happening that day; every member is notified on their phone.
 */

/** The Mandal's address from its profile — where meetings are held unless the admin says otherwise. */
export function defaultPlace(org: Pick<OrganizationDoc, "address" | "city">) {
  const parts = [org.address, org.city].map((p) => p?.trim()).filter((p): p is string => !!p);
  // don't repeat the city when the address already ends with it
  if (parts.length === 2 && parts[0].toLowerCase().includes(parts[1].toLowerCase())) parts.pop();
  return parts.join(", ");
}

export const MeetingSchema = z.object({
  date: dateOnly,
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Enter the time"),
  /** Left empty → the Mandal's address. */
  place: optText(300),
  /** Anything else happening that day (puja, election, dinner…). */
  events: optText(1000),
  idempotencyKey,
});

/** What the notification says. `when` is "today" / "tomorrow" relative to the moment it's sent (else the weekday is used). */
function toCopy(m: Pick<MeetingDoc, "date" | "time" | "place" | "events">, today: Date) {
  const days = diffDays(m.date, today);
  return { date: m.date.toISOString(), time: m.time, place: m.place, events: m.events ?? "", when: days === 0 ? "today" : days === 1 ? "tomorrow" : "" };
}

/** A meeting as everyone in the Mandal sees it: how many came, and whether you did — not who was away. */
function forAll(ctx: OrgContext, m: MeetingDoc) {
  const { attendance, ...rest } = m;
  const me = ctx.membership.memberId;
  const mine = me ? attendance?.find((a) => a.memberId.equals(me)) : undefined;
  return { ...rest, came: attendance?.length ? { here: attendance.filter((a) => a.here).length, of: attendance.length, you: mine?.here ?? null } : null };
}

export async function listMeetings(ctx: OrgContext) {
  const c = await cols();
  const today = todayIn(ctx.org.settings.timezone);
  const [upcoming, past] = await Promise.all([
    c.meetings.find({ organizationId: ctx.orgId, date: { $gte: today } }).sort({ date: 1, time: 1 }).limit(50).toArray(),
    c.meetings.find({ organizationId: ctx.orgId, date: { $lt: today } }).sort({ date: -1, time: -1 }).limit(20).toArray(),
  ]);
  return { upcoming: upcoming.map((m) => forAll(ctx, m)), past: past.map((m) => forAll(ctx, m)), defaultPlace: defaultPlace(ctx.org), canManage: ctx.can("org.settings.manage") };
}

/** The next meeting that hasn't been cancelled (for the dashboard), or null. */
export async function nextMeeting(ctx: OrgContext) {
  const c = await cols();
  const m = await c.meetings.findOne({ organizationId: ctx.orgId, status: "scheduled", date: { $gte: todayIn(ctx.org.settings.timezone) } }, { sort: { date: 1, time: 1 } });
  return m && forAll(ctx, m);
}

export async function createMeeting(ctx: OrgContext, input: z.infer<typeof MeetingSchema>) {
  const c = await cols();
  const prior = await c.meetings.findOne({ organizationId: ctx.orgId, idempotencyKey: input.idempotencyKey });
  if (prior) return { meeting: prior, duplicate: true };
  const today = todayIn(ctx.org.settings.timezone);
  if (input.date < today) throw badRequest("The meeting date can't be in the past");
  const place = input.place || defaultPlace(ctx.org);
  if (!place) throw badRequest("Enter where the meeting is — or add the Mandal's address in Settings");
  const now = new Date();
  const doc: MeetingDoc = {
    _id: new ObjectId(),
    organizationId: ctx.orgId,
    date: input.date,
    time: input.time,
    place,
    events: input.events || undefined,
    status: "scheduled",
    createdBy: ctx.user._id,
    idempotencyKey: input.idempotencyKey,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await c.meetings.insertOne(doc);
  } catch (e) {
    if (isDuplicateKeyError(e)) {
      const again = await c.meetings.findOne({ organizationId: ctx.orgId, idempotencyKey: input.idempotencyKey });
      if (again) return { meeting: again, duplicate: true };
    }
    throw e;
  }
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "meeting.create", entityType: "meeting", entityId: doc._id, after: { date: doc.date, time: doc.time, place: doc.place, events: doc.events } });
  await notifyOrgMembers(
    ctx.orgId,
    {
      actorId: ctx.user._id,
      type: "meeting.scheduled",
      copy: copy("meeting.scheduled", toCopy(doc, today), ctx.org.settings.currency),
      link: `/org/${ctx.orgId}/meetings`,
      dedupeKey: `meeting:${doc._id}`,
    },
    { exceptUserIds: [ctx.user._id] },
  );
  return { meeting: doc, duplicate: false };
}

export async function cancelMeeting(ctx: OrgContext, id: ObjectId, reasonText?: string) {
  const c = await cols();
  const m = await c.meetings.findOne({ _id: id, organizationId: ctx.orgId });
  if (!m) throw notFound("Meeting");
  if (m.status === "cancelled") throw conflict("This meeting is already cancelled");
  const today = todayIn(ctx.org.settings.timezone);
  if (m.date < today) throw badRequest("This meeting has already happened");
  const r = await c.meetings.updateOne({ _id: id, status: "scheduled" }, { $set: { status: "cancelled", cancelReason: reasonText || undefined, cancelledAt: new Date(), updatedAt: new Date() } });
  if (r.modifiedCount !== 1) throw conflict("This meeting was just changed — refresh and try again");
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "meeting.cancel", entityType: "meeting", entityId: id, reason: reasonText });
  await notifyOrgMembers(
    ctx.orgId,
    {
      actorId: ctx.user._id,
      type: "meeting.cancelled",
      copy: copy("meeting.cancelled", { ...toCopy(m, today), reason: reasonText ?? "" }, ctx.org.settings.currency),
      link: `/org/${ctx.orgId}/meetings`,
      dedupeKey: `meeting-cancel:${id}`,
    },
    { exceptUserIds: [ctx.user._id] },
  );
  return { ok: true };
}

/* ------------------------------------------------------------------ meeting mode: attendance */

/** The meeting that is on today, or a new one for it: nobody is notified, since everyone is already there. */
export async function startMeeting(ctx: OrgContext) {
  const c = await cols();
  const tz = ctx.org.settings.timezone;
  const today = todayIn(tz);
  const all = await c.meetings.find({ organizationId: ctx.orgId, date: today }).sort({ time: 1 }).toArray();
  const on = all.find((m) => m.status === "scheduled");
  if (on) return { meetingId: on._id };
  const now = new Date();
  const doc: MeetingDoc = {
    _id: new ObjectId(),
    organizationId: ctx.orgId,
    date: today,
    time: new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz }).format(now).replace(/^24/, "00"),
    place: defaultPlace(ctx.org) || ctx.org.name,
    status: "scheduled",
    createdBy: ctx.user._id,
    // two people starting it at the same moment get the same meeting
    idempotencyKey: `start:${today.toISOString().slice(0, 10)}:${all.length}`,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await c.meetings.insertOne(doc);
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e;
    const other = await c.meetings.findOne({ organizationId: ctx.orgId, idempotencyKey: doc.idempotencyKey });
    if (!other) throw e;
    return { meetingId: other._id };
  }
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "meeting.create", entityType: "meeting", entityId: doc._id, after: { date: doc.date, time: doc.time, place: doc.place } });
  return { meetingId: doc._id };
}

/** meetings looked back at for "came to 4 of the last 6" */
const LOOK_BACK = 6;

/** One meeting for the person running it: who is marked, and how often each member came lately. */
export async function meetingRun(ctx: OrgContext, id: ObjectId) {
  const m = await meetingOf(ctx, id);
  const c = await cols();
  const before = await c.meetings
    .find({ organizationId: ctx.orgId, status: "scheduled", "attendance.0": { $exists: true }, _id: { $ne: id }, $or: [{ date: { $lt: m.date } }, { date: m.date, time: { $lt: m.time } }] }, { projection: { attendance: 1 } })
    .sort({ date: -1, time: -1 })
    .limit(LOOK_BACK)
    .toArray();
  const lately: Record<string, { came: number; of: number }> = {};
  for (const x of before)
    for (const a of x.attendance ?? []) {
      const r = (lately[a.memberId.toHexString()] ??= { came: 0, of: 0 });
      r.of++;
      if (a.here) r.came++;
    }
  const { attendance, ...rest } = m;
  const today = todayIn(ctx.org.settings.timezone);
  return { meeting: rest, isToday: m.date.getTime() === today.getTime(), started: m.date <= today, marks: Object.fromEntries((attendance ?? []).map((a) => [a.memberId.toHexString(), a.here])), lately, canManage: ctx.can("org.settings.manage") };
}

export const AttendanceSchema = z.object({
  /** here: true / false; null takes the mark away */
  marks: z.array(z.object({ memberId: objectId, here: z.boolean().nullable() })).min(1).max(1000),
});

/** Mark who came. Only the members sent change, so two people can mark at the same time. */
export async function markAttendance(ctx: OrgContext, id: ObjectId, input: z.infer<typeof AttendanceSchema>) {
  const m = await meetingOf(ctx, id);
  if (m.status === "cancelled") throw badRequest("This meeting was cancelled");
  if (m.date > todayIn(ctx.org.settings.timezone)) throw badRequest("Attendance can be taken on the day of the meeting");
  const c = await cols();
  // the last mark sent for a member counts
  const last = new Map(input.marks.map((x) => [x.memberId.toHexString(), x]));
  const ids = [...last.values()].map((x) => x.memberId);
  const known = new Set((await c.members.find({ organizationId: ctx.orgId, _id: { $in: ids } }, { projection: { _id: 1 } }).toArray()).map((x) => x._id.toHexString()));
  const now = new Date();
  const add = [...last.values()].filter((x) => x.here !== null && known.has(x.memberId.toHexString())).map((x) => ({ memberId: x.memberId, here: x.here as boolean, by: ctx.user._id, at: now }));
  await c.meetings.updateOne({ _id: id, organizationId: ctx.orgId }, [
    { $set: { attendance: { $concatArrays: [{ $filter: { input: { $ifNull: ["$attendance", []] }, as: "a", cond: { $not: [{ $in: ["$$a.memberId", ids] }] } } }, { $literal: add }] }, updatedAt: now } },
  ]);
  return { ok: true };
}

/* ------------------------------------------------------------------ minutes, decisions and photos */

export const MinutesSchema = z.object({
  minutes: optText(4000),
  decisions: z.array(z.string().trim().min(1).max(300)).max(30).default([]),
});

const MAX_PHOTOS = 10;

async function meetingOf(ctx: OrgContext, id: ObjectId) {
  const c = await cols();
  const m = await c.meetings.findOne({ _id: id, organizationId: ctx.orgId });
  if (!m) throw notFound("Meeting");
  return m;
}

/** Write (or rewrite) what happened at the meeting and what was decided. */
export async function saveMinutes(ctx: OrgContext, id: ObjectId, input: z.infer<typeof MinutesSchema>) {
  const m = await meetingOf(ctx, id);
  if (m.status === "cancelled") throw badRequest("This meeting was cancelled");
  const c = await cols();
  const now = new Date();
  await c.meetings.updateOne({ _id: id }, { $set: { minutes: input.minutes || undefined, decisions: input.decisions, minutesBy: ctx.user._id, minutesAt: now, updatedAt: now } });
  await audit({ organizationId: ctx.orgId, actorId: ctx.user._id, action: "meeting.minutes", entityType: "meeting", entityId: id, before: { minutes: m.minutes ?? null, decisions: m.decisions ?? [] }, after: { minutes: input.minutes ?? null, decisions: input.decisions } });
  return c.meetings.findOne({ _id: id });
}

export async function addMeetingPhoto(ctx: OrgContext, id: ObjectId, file: File) {
  const m = await meetingOf(ctx, id);
  if ((m.photos?.length ?? 0) >= MAX_PHOTOS) throw badRequest(`Up to ${MAX_PHOTOS} photos per meeting`);
  const { storeMeetingPhoto } = await import("./upload.service");
  const url = await storeMeetingPhoto(ctx, id, file);
  const c = await cols();
  await c.meetings.updateOne({ _id: id }, { $push: { photos: { url, uploadedAt: new Date() } }, $set: { updatedAt: new Date() } });
  return c.meetings.findOne({ _id: id });
}

export async function removeMeetingPhoto(ctx: OrgContext, id: ObjectId, url: string) {
  const m = await meetingOf(ctx, id);
  if (!m.photos?.some((p) => p.url === url)) throw notFound("Photo");
  const c = await cols();
  await c.meetings.updateOne({ _id: id }, { $pull: { photos: { url } }, $set: { updatedAt: new Date() } });
  const { deleteMeetingPhoto } = await import("./upload.service");
  await deleteMeetingPhoto(ctx, url);
  return c.meetings.findOne({ _id: id });
}
