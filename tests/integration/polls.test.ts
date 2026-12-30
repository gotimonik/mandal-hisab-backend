import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { cols } from "@/lib/collections";
import { runDailyJobs } from "@/services/jobs.service";
import { addUser, api, ok, setupOrg, uniq } from "../helpers/api";

const day = (n: number) => new Date(Date.now() + 5.5 * 3600_000 + n * 86_400_000).toISOString().slice(0, 10);

describe("member voting", () => {
  let o: Awaited<ReturnType<typeof setupOrg>>;
  let asha: string, bhavin: string, kiran: string;
  let ua: { token: string }, ub: { token: string };
  const url = (p = "") => `/orgs/${o.orgId}/polls${p}`;
  const ask = async (body: Record<string, unknown> = {}) => (await ok(api("POST", url(), { token: o.admin.token, body: { question: "Give ₹50,000 upad to Ramesh?", endsOn: day(3), idempotencyKey: uniq("p"), ...body } }))).pollId as string;
  const vote = (id: string, token: string, option: number) => api("POST", url(`/${id}/vote`), { token, body: { option } });
  const see = async (id: string, token: string) => {
    const l = await ok(api("GET", url(), { token }));
    return [...l.open, ...l.past].find((p: any) => p._id === id);
  };
  const bells = async (token: string, type: string) => ((await ok(api("GET", `/notifications?orgId=${o.orgId}&pageSize=100`, { token }))).items as any[]).filter((n) => n.type === type);

  beforeAll(async () => {
    o = await setupOrg("Voting Mandal");
    const add = async (name: string) => (await ok(api("POST", `/orgs/${o.orgId}/members`, { token: o.admin.token, body: { name } })))._id as string;
    asha = await add("Asha");
    bhavin = await add("Bhavin");
    kiran = await add("Kiran");
    ua = await addUser(o.orgId, o.code, o.admin.token, "member", asha);
    ub = await addUser(o.orgId, o.code, o.admin.token, "member", bhavin);
  });

  it("open voting: one vote each, changeable, the result after your own vote", async () => {
    expect((await api("POST", url(), { token: ua.token, body: { question: "May I ask?", endsOn: day(1), idempotencyKey: uniq("p") } })).status).toBe(403);
    const id = await ask();
    expect(await bells(ua.token, "poll.new")).toHaveLength(1);
    expect(await ok(api("GET", url("/waiting"), { token: ua.token }))).toMatchObject({ count: 1, first: { question: "Give ₹50,000 upad to Ramesh?" } });
    expect(await see(id, ua.token)).toMatchObject({ state: "open", canVote: true, counts: null, votes: null, waiting: null, voted: 0 });

    await ok(vote(id, ua.token, 0));
    await ok(vote(id, ua.token, 1));
    await ok(vote(id, ub.token, 0));
    const p = await see(id, ua.token);
    expect(p).toMatchObject({ mine: 1, counts: [1, 1], voted: 2 });
    expect(p.votes).toEqual(expect.arrayContaining([{ name: "Asha", option: 1, entered: false }]));
    expect((await ok(api("GET", url("/waiting"), { token: ua.token }))).count).toBe(0);
    expect((await vote(id, ua.token, 2)).status).toBe(400);

    // Kiran has no login: the admin enters it; Asha votes herself
    const enter = (memberId: string) => api("POST", url(`/${id}/enter`), { token: o.admin.token, body: { memberId, option: 0 } });
    expect((await enter(asha)).status).toBe(400);
    expect((await see(id, o.admin.token)).waiting.find((w: any) => w.memberId === kiran)).toMatchObject({ enter: true });
    await ok(enter(kiran));
    expect((await see(id, ua.token)).votes).toContainEqual({ name: "Kiran", option: 0, entered: true });

    await ok(api("POST", url(`/${id}/close`), { token: o.admin.token, body: {} }));
    expect((await vote(id, ua.token, 0)).status).toBe(409);
    expect((await see(id, ua.token))).toMatchObject({ state: "closed", counts: [2, 1], canVote: false });
    expect((await bells(ub.token, "poll.result"))[0].body).toContain("Yes 2, No 1");
  });

  it("secret voting: nobody can look up who chose what, and nobody votes twice", async () => {
    const id = await ask({ question: "Who should be treasurer?", options: ["Asha", "Bhavin"], secret: true });
    const tries = await Promise.all([vote(id, ua.token, 1), vote(id, ua.token, 1), vote(id, ua.token, 0)]);
    expect(tries.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await api("POST", url(`/${id}/enter`), { token: o.admin.token, body: { memberId: kiran, option: 0 } })).status).toBe(400);
    // while it is open: how many voted, not the totals, even for the admin
    for (const t of [ua.token, o.admin.token]) expect(await see(id, t)).toMatchObject({ voted: 1, counts: null, votes: null, mine: null });
    const raw = await (await cols()).polls.findOne({ _id: new ObjectId(id) });
    expect(raw!.votes).toEqual([]);
    expect(raw!.counts.reduce((a, b) => a + b, 0)).toBe(1);
    await ok(api("POST", url(`/${id}/close`), { token: o.admin.token, body: {} }));
    const p = await see(id, ub.token);
    expect(p.counts.reduce((a: number, b: number) => a + b, 0)).toBe(1);
    expect(p.votes).toBeNull();
  });

  it("ends by itself after the last day, and the daily job tells everyone once", async () => {
    const id = await ask({ question: "Trip in May?" });
    await ok(vote(id, ub.token, 1));
    await (await cols()).polls.updateOne({ _id: new ObjectId(id) }, { $set: { endsOn: new Date(day(-1)) } });
    expect((await vote(id, ua.token, 0)).status).toBe(409);
    expect(await see(id, ua.token)).toMatchObject({ state: "closed", counts: [0, 1] });
    await runDailyJobs();
    await runDailyJobs();
    expect((await bells(ua.token, "poll.result")).filter((n) => n.body.includes("Trip in May?"))).toHaveLength(1);
  });

  it("reminds only those who haven't voted, and can be withdrawn", async () => {
    const id = await ask({ question: "Paint the hall?" });
    await ok(vote(id, ua.token, 0));
    await ok(api("POST", url(`/${id}/remind`), { token: o.admin.token, body: {} }));
    await ok(api("POST", url(`/${id}/remind`), { token: o.admin.token, body: {} }));
    expect(await bells(ua.token, "poll.remind")).toHaveLength(0);
    expect(await bells(ub.token, "poll.remind")).toHaveLength(1);
    await ok(api("POST", url(`/${id}/cancel`), { token: o.admin.token, body: { reason: "Asked twice" } }));
    expect(await see(id, ua.token)).toMatchObject({ state: "cancelled", counts: null, votes: null, cancelReason: "Asked twice" });
    expect((await vote(id, ub.token, 0)).status).toBe(409);
  });

  it("checks the question", async () => {
    const bad = (body: Record<string, unknown>) => api("POST", url(), { token: o.admin.token, body: { question: "Fine question", endsOn: day(2), idempotencyKey: uniq("p"), ...body } });
    expect((await bad({ options: ["One"] })).status).toBe(422);
    expect((await bad({ options: ["Same", "same"] })).status).toBe(422);
    expect((await bad({ endsOn: day(-1) })).status).toBe(400);
    expect((await bad({ endsOn: day(90) })).status).toBe(400);
  });
});
