import { describe, expect, it } from "vitest";
import { addUser, api, ok, registerAndLogin, setupOrg, uniq } from "../helpers/api";

/** "You can spend today" is worked out on the phone; the server keeps the salary's day and gives what the Mandals will ask for. */
describe("you can spend today", () => {
  it("keeps the salary's day, each book its own", async () => {
    const u = await registerAndLogin("Salary Person");
    const sync = (h = {}) => ok(api("GET", "/me/personal/sync", { token: u.token, headers: h }));
    const set = (salaryDay: unknown, h = {}) => api("PATCH", "/me/personal/settings", { token: u.token, body: { salaryDay }, headers: h });
    expect((await sync()).settings.salaryDay).toBeNull();
    expect((await ok(set(7))).salaryDay).toBe(7);
    expect((await sync()).settings.salaryDay).toBe(7);
    for (const bad of [32, -1, 1.5, "7"]) expect((await set(bad)).status).toBe(422);
    const h = { "x-personal-book": (await ok(api("POST", "/me/personal/books", { token: u.token, body: { name: "Shop" } }))).book._id };
    expect((await sync(h)).settings.salaryDay).toBeNull();
    await ok(set(0, h));
    expect((await sync(h)).settings.salaryDay).toBe(0);
    expect((await sync()).settings.salaryDay).toBe(7);
    await ok(set(null));
    expect((await sync()).settings.salaryDay).toBeNull();
  });

  it("corrects a wallet, below zero at the start if need be, adding no entry", async () => {
    const u = await registerAndLogin("Count Cash");
    const s = await ok(api("GET", "/me/personal/sync", { token: u.token }));
    const w = s.wallets[0]._id;
    await ok(api("PATCH", `/me/personal/wallets/${w}`, { token: u.token, body: { openingPaise: -30_000 } }));
    const after = await ok(api("GET", "/me/personal/sync", { token: u.token }));
    expect(after.wallets[0]).toMatchObject({ openingBalancePaise: -30_000, balancePaise: -30_000 });
    expect(after.entryCount).toBe(0);
  });

  it("gives next month's upad payment: the interest and the installment", async () => {
    const o = await setupOrg("Next Upad Mandal");
    const token = o.admin.token;
    const m = await ok(api("POST", `/orgs/${o.orgId}/members`, { token, body: { name: "Kiran Joshi" } }));
    const u = await addUser(o.orgId, o.code, token, "member", m._id);
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const mine = async () => (await ok(api("GET", "/me/personal/sync?mandals=1", { token: u.token }))).mandals.items[0];
    expect((await mine()).nextUpad).toBeNull();
    await ok(api("POST", `/orgs/${o.orgId}/cashbook/entries`, { token, body: { direction: "in", amount: "20000", date: today, description: "Opening cash", idempotencyKey: uniq("ce") } }));
    await ok(api("POST", `/orgs/${o.orgId}/fund-loans`, { token, body: { memberId: m._id, amount: "10000", monthlyRate: "2", date: today, idempotencyKey: uniq("fl") } }));
    const next = (await mine()).nextUpad;
    expect(next.amountPaise).toBe(20_000);
    const [y, mo] = today.split("-").map(Number);
    expect(next.dueDate.slice(0, 7)).toBe(new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7));
  });
});
