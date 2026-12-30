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

  it("gives many members' links at once for the WhatsApp reminders, leaving out links turned off", async () => {
    const o = await setupOrg("Links Mandal");
    const t = o.admin.token;
    const add = async (name: string) => (await ok(api("POST", `/orgs/${o.orgId}/members`, { token: t, body: { name } })))._id as string;
    const [a, b, c] = [await add("Asha"), await add("Bhavin"), await add("Chirag")];
    const had = await ok(api("POST", `/orgs/${o.orgId}/members/${a}/link`, { token: t }));
    await ok(api("POST", `/orgs/${o.orgId}/members/${c}/link`, { token: t }));
    await ok(api("DELETE", `/orgs/${o.orgId}/members/${c}/link`, { token: t }));

    const { links } = await ok(api("POST", `/orgs/${o.orgId}/member-links`, { token: t, body: { memberIds: [a, b, c] } }));
    expect(links[a]).toBe(had.path); // the link already sent stays the same
    expect(links[b]).toMatch(/^\/h\//);
    expect(links[c]).toBeUndefined(); // turned off on purpose
    expect((await api("GET", `/public/member-hisab/${links[b].slice(3)}`)).status).toBe(200);
    // asking again: the same links
    expect((await ok(api("POST", `/orgs/${o.orgId}/member-links`, { token: t, body: { memberIds: [b] } }))).links[b]).toBe(links[b]);
  });

  it("lets a member ask for upad from the link, once at a time, for an admin to approve", async () => {
    const o = await setupOrg("Ask Mandal");
    const t = o.admin.token;
    const kiran = (await ok(api("POST", `/orgs/${o.orgId}/members`, { token: t, body: { name: "Kiran Shah" } })))._id as string;
    await ok(api("POST", `/orgs/${o.orgId}/cashbook/entries`, { token: t, body: { direction: "in", amount: "10000", date: new Date().toISOString().slice(0, 10), description: "Opening cash", idempotencyKey: uniq("ce") } }));
    const { token: link } = await ok(api("POST", `/orgs/${o.orgId}/members/${kiran}/link`, { token: t }));
    const ask = (amount: string) => api("POST", `/public/member-hisab/${link}/upad-request`, { body: { amount, purpose: "School fees", idempotencyKey: uniq("ur") } });

    // a Mandal that doesn't take requests online
    await ok(api("PATCH", `/orgs/${o.orgId}`, { token: t, body: { settings: { fundLoans: { defaultMonthlyRate: "1", dueDay: 10, allowMemberRequests: false } } } }));
    expect((await ok(api("GET", `/public/member-hisab/${link}`))).upadRequest.allowed).toBe(false);
    expect((await ask("2000")).status).toBe(403);

    await ok(api("PATCH", `/orgs/${o.orgId}`, { token: t, body: { settings: { fundLoans: { defaultMonthlyRate: "1", dueDay: 10, allowMemberRequests: true } } } }));
    expect((await ask("20000")).status).toBe(400); // more than the Mandal can have (no hapta set up)
    await ok(ask("2000"));
    expect((await ask("1000")).status).toBe(409); // one at a time

    const view = await ok(api("GET", `/public/member-hisab/${link}`));
    expect(view.upadRequest).toMatchObject({ allowed: true, latest: { status: "pending", amountPaise: 200_000, purpose: "School fees" } });

    // the admin sees it with the others
    const list = await ok(api("GET", `/orgs/${o.orgId}/upad-requests`, { token: t }));
    expect(list.items).toEqual([expect.objectContaining({ amountPaise: 200_000, via: "link", member: expect.objectContaining({ name: "Kiran Shah" }) })]);

    // taken back from the link
    await ok(api("POST", `/public/member-hisab/${link}/upad-request/cancel`));
    expect((await ok(api("GET", `/public/member-hisab/${link}`))).upadRequest.latest.status).toBe("cancelled");
    // a wrong link can't ask
    expect((await api("POST", `/public/member-hisab/${link.slice(0, -2)}xx/upad-request`, { body: { amount: "100", idempotencyKey: uniq("ur") } })).status).toBe(404);
  });
});
