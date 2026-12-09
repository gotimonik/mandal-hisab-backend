import { describe, expect, it } from "vitest";
import { api, ok, registerAndLogin, uniq } from "../helpers/api";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

/** Savings goals: a wallet with a target; money moved into it counts towards the goal. */
describe("Personal Hisab savings goals", () => {
  it("keeps a goal on a wallet, counts what's moved in, and can take it off", async () => {
    const me = await registerAndLogin("Goal Saver");
    const t = me.token;
    const { wallets } = await ok(api("GET", "/me/personal/wallets", { token: t }));
    const cash = wallets.find((w: any) => w.kind === "cash");
    const { wallet } = await ok(api("POST", "/me/personal/wallets", { token: t, body: { name: "Diwali savings", kind: "other", goal: { target: "20000", by: "2027-10-15" } } }));
    expect(wallet.goal).toEqual({ targetPaise: 2_000_000, by: "2027-10-15" });

    await ok(api("POST", "/me/personal/entries", { token: t, body: { type: "transfer", amount: "1500", walletId: cash._id, toWalletId: wallet._id, date: today(), idempotencyKey: uniq("pe") } }));
    const sync = await ok(api("GET", "/me/personal/sync", { token: t }));
    const w = sync.wallets.find((x: any) => x._id === wallet._id);
    expect(w).toMatchObject({ goal: { targetPaise: 2_000_000, by: "2027-10-15" }, balancePaise: 150_000 });

    // a new target, no date
    expect((await ok(api("PATCH", `/me/personal/wallets/${wallet._id}`, { token: t, body: { goal: { target: "25000", by: null } } }))).wallet.goal).toEqual({ targetPaise: 2_500_000, by: null });
    // reached / given up: the goal comes off, the wallet stays
    expect((await ok(api("PATCH", `/me/personal/wallets/${wallet._id}`, { token: t, body: { goal: null } }))).wallet.goal).toBeNull();
    expect((await api("POST", "/me/personal/wallets", { token: t, body: { name: "Bad", goal: { target: "0" } } })).status).toBe(422);
  });
});
