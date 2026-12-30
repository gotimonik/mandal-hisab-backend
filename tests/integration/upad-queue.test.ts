import { beforeAll, describe, expect, it } from "vitest";
import { addUser, api, ok, setupOrg, uniq } from "../helpers/api";
import { readyFor } from "@/services/upad-queue.service";

const IST = () => new Date(Date.now() + 5.5 * 3600_000).toISOString();

describe("when an upad can be given", () => {
  const coming = [{ date: new Date("2027-01-10"), totalPaise: 500 }, { date: new Date("2027-02-10"), totalPaise: 1000 }];
  it("now, on the first day there is enough, or not in sight", () => {
    expect(readyFor(300, { cashPaise: 300, coming })).toEqual({ now: true, on: null });
    expect(readyFor(301, { cashPaise: 300, coming })).toEqual({ now: false, on: new Date("2027-01-10") });
    expect(readyFor(1300, { cashPaise: 300, coming })).toEqual({ now: false, on: new Date("2027-02-10") });
    expect(readyFor(1301, { cashPaise: 300, coming })).toEqual({ now: false, on: null });
  });
});

describe("upad queue", () => {
  let o: Awaited<ReturnType<typeof setupOrg>>;
  const u: Record<string, { token: string }> = {};
  const id: Record<string, string> = {};
  const ask = async (who: string, amount: string) => (id[who] = (await ok(api("POST", `/orgs/${o.orgId}/me/upad-requests`, { token: u[who].token, body: { amount, idempotencyKey: uniq("ur") } }))).request._id);
  const list = async () => (await ok(api("GET", `/orgs/${o.orgId}/upad-requests`, { token: o.admin.token }))).items as { _id: string; queue: { place: number; readyNow: boolean; readyOn: string | null; aheadPaise: number }; moved?: { reason: string } }[];
  const mine = async (who: string) => (await ok(api("GET", `/orgs/${o.orgId}/me/upad-requests`, { token: u[who].token }))) as { items: { queue: { place: number; of: number }; passedBy?: { reason: string }[] }[]; waiting: { count: number; askedPaise: number } };
  const order = async () => (await list()).map((r) => Object.keys(id).find((k) => id[k] === r._id));

  beforeAll(async () => {
    o = await setupOrg("Queue Mandal");
    const token = o.admin.token;
    for (const n of ["Asha", "Bina", "Chetan"]) u[n] = await addUser(o.orgId, o.code, token, "member");
    // ₹1,000 a month from everyone, and ₹3,000 in hand
    await ok(api("POST", `/orgs/${o.orgId}/monthly-hapta`, { token, body: { amount: "1000", startMonth: IST().slice(0, 7) } }));
    await ok(api("POST", `/orgs/${o.orgId}/cashbook/entries`, { token, body: { direction: "in", amount: "3000", date: IST().slice(0, 10), description: "Opening cash", idempotencyKey: uniq("ce") } }));
    await ask("Asha", "2000");
    await ask("Bina", "4000"); // more than there is now: it waits
    await ask("Chetan", "500");
  });

  it("is in the order of asking, with when each turn can come", async () => {
    expect(await order()).toEqual(["Asha", "Bina", "Chetan"]);
    const [a, b, c] = await list();
    expect(a.queue).toMatchObject({ place: 1, readyNow: true, aheadPaise: 0 });
    expect(b.queue).toMatchObject({ place: 2, readyNow: false, aheadPaise: 200_000 });
    expect(b.queue.readyOn).toBeTruthy();
    // enough for ₹500 alone, but not after those before it
    expect(c.queue.readyNow).toBe(false);
    expect(c.queue.readyOn! >= b.queue.readyOn!).toBe(true);
  });

  it("tells a member their own place, and nothing about the others' requests", async () => {
    const m = await mine("Bina");
    expect(m.items).toHaveLength(1);
    expect(m.items[0].queue).toMatchObject({ place: 2, of: 3 });
    expect(m.waiting).toMatchObject({ count: 3, askedPaise: 650_000 });
    expect(JSON.stringify(m)).not.toContain(id.Asha);
  });

  it("an admin can put someone earlier, only with a reason, which everyone can read", async () => {
    const url = `/orgs/${o.orgId}/upad-requests/${id.Chetan}/move`;
    expect((await api("POST", url, { token: o.admin.token, body: { place: 1 } })).status).toBe(422);
    expect((await api("POST", url, { token: u.Chetan.token, body: { place: 1, reason: "Please" } })).status).toBe(403);
    expect((await api("POST", url, { token: o.admin.token, body: { place: 3, reason: "Not earlier" } })).status).toBe(400);
    await ok(api("POST", url, { token: o.admin.token, body: { place: 1, reason: "Hospital bill" } }));
    expect(await order()).toEqual(["Chetan", "Asha", "Bina"]);
    expect((await list())[0].moved!.reason).toBe("Hospital bill");
    expect((await mine("Asha")).items[0].passedBy!.map((p) => p.reason)).toEqual(["Hospital bill"]);
    const changes = await ok(api("GET", `/orgs/${o.orgId}/changes`, { token: u.Bina.token }));
    expect(changes.items[0]).toMatchObject({ action: "upadRequest.move", reason: "Hospital bill" });
    expect(changes.items[0].member).toBeTruthy();
    const told = await ok(api("GET", `/notifications?orgId=${o.orgId}`, { token: u.Asha.token }));
    expect(told.items.map((n: { type: string }) => n.type)).toContain("upadRequest.passed");
  });

  it("someone who asks later still comes last", async () => {
    await ok(api("POST", `/orgs/${o.orgId}/me/upad-requests/${id.Asha}/cancel`, { token: u.Asha.token }));
    await ask("Asha", "100");
    expect(await order()).toEqual(["Chetan", "Bina", "Asha"]);
  });

  it("giving upad out of turn needs a reason too; in turn it doesn't", async () => {
    const approve = (who: string, body: object = {}) => api("POST", `/orgs/${o.orgId}/upad-requests/${id[who]}/approve`, { token: o.admin.token, body });
    const no = await approve("Asha");
    expect(no.status).toBe(400);
    expect(no.error?.message).toMatch(/2 members asked before/);
    await ok(approve("Asha", { outOfTurnReason: "Small amount, needed today" }));
    expect((await mine("Bina")).items[0].passedBy!.at(-1)!.reason).toBe("Small amount, needed today");
    await ok(approve("Chetan"));
    expect(await order()).toEqual(["Bina"]);
  });
});
