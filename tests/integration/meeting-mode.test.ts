import { describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { cols } from "@/lib/collections";
import { addUser, api, ok, setupOrg, uniq } from "../helpers/api";

const day = (n: number) => new Date(Date.now() + 5.5 * 3600_000 + n * 86_400_000).toISOString().slice(0, 10);

describe("meeting mode", () => {
  it("starts today's meeting once, marks who came, and shows members only the count", async () => {
    const o = await setupOrg("Meeting Mode");
    const t = o.admin.token;
    const url = (p = "") => `/orgs/${o.orgId}/meetings${p}`;
    const add = async (name: string) => (await ok(api("POST", `/orgs/${o.orgId}/members`, { token: t, body: { name } })))._id as string;
    const [a, b] = [await add("Asha"), await add("Bhavin")];
    const user = await addUser(o.orgId, o.code, t, "member", a);

    // both people starting it are in the same meeting
    const [x, y] = await Promise.all([ok(api("POST", url("/start"), { token: t, body: {} })), ok(api("POST", url("/start"), { token: t, body: {} }))]);
    expect(x.meetingId).toBe(y.meetingId);
    const id = x.meetingId as string;
    expect((await api("POST", url("/start"), { token: user.token, body: {} })).status).toBe(403);

    const mark = (marks: { memberId: string; here: boolean | null }[], token = t) => api("POST", url(`/${id}/attendance`), { token, body: { marks } });
    await Promise.all([ok(mark([{ memberId: a, here: true }])), ok(mark([{ memberId: b, here: true }]))]);
    // changed; and someone who isn't in this Mandal is ignored
    await ok(mark([{ memberId: b, here: false }, { memberId: new ObjectId().toHexString(), here: true }]));
    const run = await ok(api("GET", url(`/${id}/run`), { token: t }));
    expect(run).toMatchObject({ isToday: true, started: true, marks: { [a]: true, [b]: false }, lately: {} });
    expect(Object.keys(run.marks)).toHaveLength(2);

    const list = await ok(api("GET", url(), { token: user.token }));
    expect(list.upcoming[0].came).toEqual({ here: 1, of: 2, you: true });
    expect(list.upcoming[0].attendance).toBeUndefined();
    expect((await api("GET", url(`/${id}/run`), { token: user.token })).status).toBe(403);
    expect((await mark([{ memberId: a, here: false }], user.token)).status).toBe(403);

    await ok(mark([{ memberId: b, here: null }]));
    expect((await ok(api("GET", url(`/${id}/run`), { token: t }))).marks).toEqual({ [a]: true });
  });

  it("counts how often a member came lately, and not before the day", async () => {
    const o = await setupOrg("Meeting Lately");
    const t = o.admin.token;
    const m = (await ok(api("POST", `/orgs/${o.orgId}/members`, { token: t, body: { name: "Kiran" } })))._id as string;
    const { meeting } = await ok(api("POST", `/orgs/${o.orgId}/meetings`, { token: t, body: { date: day(1), time: "19:00", place: "Hall", idempotencyKey: uniq("m") } }));
    const early = await api("POST", `/orgs/${o.orgId}/meetings/${meeting._id}/attendance`, { token: t, body: { marks: [{ memberId: m, here: true }] } });
    expect(early.status).toBeGreaterThanOrEqual(400);
    const c = await cols();
    const base = await c.meetings.findOne({ _id: new ObjectId(meeting._id as string) });
    await c.meetings.insertMany([-60, -30].map((n, i) => ({ ...base!, _id: new ObjectId(), date: new Date(day(n)), idempotencyKey: uniq("old"), attendance: [{ memberId: new ObjectId(m), here: i === 0, by: base!.createdBy, at: new Date() }] })));
    const { meetingId } = await ok(api("POST", `/orgs/${o.orgId}/meetings/start`, { token: t, body: {} }));
    expect((await ok(api("GET", `/orgs/${o.orgId}/meetings/${meetingId}/run`, { token: t }))).lately).toEqual({ [m]: { came: 1, of: 2 } });
  });
});
