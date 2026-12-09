import { describe, expect, it } from "vitest";
import { addUser, api, ok, setupOrg, uniq } from "../helpers/api";

/** A member's private read-only hisab link: works without signing in, can be renewed or turned off. */
describe("member hisab link", () => {
  it("shows the member's own hisab without a login; renewing or turning it off stops the old link", async () => {
    const o = await setupOrg("Link Mandal");
    const t = o.admin.token;
    const kiran = (await ok(api("POST", `/orgs/${o.orgId}/members`, { token: t, body: { name: "Kiran Shah", phone: "9876543210" } })))._id as string;
    await ok(api("POST", `/orgs/${o.orgId}/cashbook/entries`, { token: t, body: { direction: "in", amount: "20000", date: new Date().toISOString().slice(0, 10), description: "Opening cash", idempotencyKey: uniq("ce") } }));
    await ok(api("POST", `/orgs/${o.orgId}/fund-loans`, { token: t, body: { memberId: kiran, amount: "5000", date: new Date().toISOString().slice(0, 10), monthlyRate: "2", idempotencyKey: uniq("fl") } }));

    const link = await ok(api("POST", `/orgs/${o.orgId}/members/${kiran}/link`, { token: t }));
    expect(link.path).toBe(`/h/${link.token}`);
    // asking again gives the same link (it can be sent again any time)
    expect((await ok(api("POST", `/orgs/${o.orgId}/members/${kiran}/link`, { token: t }))).token).toBe(link.token);

    const view = await ok(api("GET", `/public/member-hisab/${link.token}`));
    expect(view.member).toMatchObject({ name: "Kiran Shah" });
    expect(view.mandal.name).toBe("Link Mandal");
    expect(view.upads).toHaveLength(1);
    expect(view.upads[0]).toMatchObject({ outstandingPaise: 500_000 });
    expect(JSON.stringify(view)).not.toContain("9876543210"); // nothing more than their hisab

    // where they stand if the Mandal settled today: their part of the Mandal's ₹20,000 − the upad
    const holders = (await ok(api("GET", `/orgs/${o.orgId}/members`, { token: t }))).items.filter((m: { status: string }) => m.status === "active").length;
    expect(view.standing).toMatchObject({ shares: 1, savingsPaise: 0, upadOwedPaise: 500_000, interestDuePaise: 0, perSharePaise: Math.trunc(2_000_000 / holders) });
    expect(Math.abs(view.standing.mandalSharePaise - 2_000_000 / holders)).toBeLessThanOrEqual(1);
    expect(view.standing.netPaise).toBe(view.standing.mandalSharePaise - 500_000);

    // a tampered link
    expect((await api("GET", `/public/member-hisab/${link.token.slice(0, -2)}xx`)).status).toBe(404);

    const fresh = await ok(api("POST", `/orgs/${o.orgId}/members/${kiran}/link?fresh=1`, { token: t }));
    expect(fresh.token).not.toBe(link.token);
    expect((await api("GET", `/public/member-hisab/${link.token}`)).status).toBe(404);
    expect((await api("GET", `/public/member-hisab/${fresh.token}`)).status).toBe(200);

    await ok(api("DELETE", `/orgs/${o.orgId}/members/${kiran}/link`, { token: t }));
    expect((await api("GET", `/public/member-hisab/${fresh.token}`)).status).toBe(404);

    // only those who manage members can make links
    const member = await addUser(o.orgId, o.code, t, "member", kiran);
    expect((await api("POST", `/orgs/${o.orgId}/members/${kiran}/link`, { token: member.token })).status).toBe(403);
  });
});
