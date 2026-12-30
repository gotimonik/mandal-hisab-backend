import { describe, expect, it } from "vitest";
import { addUser, api, ok, setupOrg, uniq } from "../helpers/api";

const IST = () => new Date(Date.now() + 5.5 * 3600_000);
const NOW = () => IST().toISOString().slice(0, 7);
const back = (m: string, n: number) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1 - n, 1)).toISOString().slice(0, 7);
};
type R = { month: string; next: string | null; steps: { key: string; state: string }[]; remind: { toRemind: number }; collect: { asked: number; paid: number; leftPaise: number }; reminded: Record<string, string>; cash: { bookPaise: number; fresh: boolean } };

describe("month routine", () => {
  it("ticks each step off as the hisab changes, and closes the month at the end", async () => {
    const LAST = back(NOW(), 1);
    const o = await setupOrg("Routine Mandal");
    const token = o.admin.token;
    const { orgId } = o;
    await ok(api("POST", `/orgs/${orgId}/monthly-hapta`, { token, body: { amount: "500", startMonth: LAST } }));
    const add = async (name: string) => (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name, joiningDate: `${LAST}-01` } })))._id as string;
    const kiran = await add("Kiran Shah");
    const meena = await add("Meena Shah");
    const url = `/orgs/${orgId}/month-routine`;
    const get = async () => (await ok(api("GET", `${url}?month=${LAST}`, { token }))) as R;
    const state = (r: R, k: string) => r.steps.find((s) => s.key === k)!.state;
    const collect = (id: string) => ok(api("POST", `/orgs/${orgId}/members/${id}/collect`, { token, body: { hapta: "500", date: `${LAST}-05`, method: "cash", idempotencyKey: uniq("c") } }));

    const first = await get();
    const others = first.collect.asked - 2; // the admin may be a member too
    expect(first.month).toBe(LAST);
    expect(state(first, "collect")).toBe("todo");
    expect(first.next).toBe("remind");

    await collect(kiran);
    const one = await get();
    expect(one.collect.paid).toBe(first.collect.paid + 1);
    expect(one.remind.toRemind).toBe(first.remind.toRemind - 1);

    // reminded: not asked for again, though the hapta is still due
    await ok(api("POST", url, { token, body: { reminded: [meena] } }));
    await ok(api("POST", url, { token, body: { reminded: [meena] } }));
    const two = await get();
    expect(two.reminded[meena]).toBeTruthy();
    expect(two.remind.toRemind).toBe(one.remind.toRemind - 1);
    expect(state(two, "collect")).toBe("todo");

    // the cash: a wrong count stays open, the right one ticks it
    await ok(api("POST", url, { token, body: { month: LAST, cashCountedPaise: 10_000 } }));
    expect(state(await get(), "cash")).toBe("todo");
    const book = (await get()).cash.bookPaise;
    expect(book).toBe(50_000);
    await ok(api("POST", url, { token, body: { month: LAST, cashCountedPaise: book } }));
    expect(state(await get(), "cash")).toBe("done");

    await ok(api("POST", url, { token, body: { month: LAST, summarySent: true } }));
    expect(state(await get(), "summary")).toBe("done");

    if (others === 0) {
      await collect(meena);
      const r = await get();
      expect(state(r, "collect")).toBe("done");
      expect(r.next).toBe("close");
    }
    await ok(api("POST", `/orgs/${orgId}/month-close`, { token, body: { month: LAST } }));
    const closed = await get();
    expect(closed.next).toBeNull();
    expect(state(closed, "close")).toBe("done");
  });

  it("this month: the summary and the close wait for the month to end", async () => {
    const o = await setupOrg("Routine Now");
    const r = (await ok(api("GET", `/orgs/${o.orgId}/month-routine?month=${NOW()}`, { token: o.admin.token }))) as R;
    expect(r.steps.find((s) => s.key === "summary")!.state).toBe("later");
    expect(r.steps.find((s) => s.key === "close")!.state).toBe("later");
    expect((await api("POST", `/orgs/${o.orgId}/month-routine`, { token: o.admin.token, body: { month: back(NOW(), -1), summarySent: true } })).status).toBe(400);
  });

  it("isn't for members, and nothing of it leaks into the Mandal's details", async () => {
    const o = await setupOrg("Routine Private");
    const m = await addUser(o.orgId, o.code, o.admin.token, "member");
    expect((await api("GET", `/orgs/${o.orgId}/month-routine`, { token: m.token })).status).toBe(403);
    expect((await api("POST", `/orgs/${o.orgId}/month-routine`, { token: m.token, body: { summarySent: true } })).status).toBe(403);
    await ok(api("POST", `/orgs/${o.orgId}/month-routine`, { token: o.admin.token, body: { month: NOW(), summarySent: true } }));
    expect(JSON.stringify(await ok(api("GET", `/orgs/${o.orgId}`, { token: m.token })))).not.toContain("summaryAt");
  });
});
