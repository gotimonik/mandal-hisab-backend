import { beforeAll, describe, expect, it } from "vitest";
import { addUser, api, ok, setupOrg, uniq } from "../helpers/api";

const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

describe("upad guarantor", () => {
  let o: Awaited<ReturnType<typeof setupOrg>>;
  const m: Record<string, string> = {};
  const u: Record<string, { token: string }> = {};
  const org = (p: string) => `/orgs/${o.orgId}${p}`;
  const admin = () => o.admin.token;
  const mode = async (guarantor: string) => {
    const cur = await ok(api("GET", org(""), { token: admin() }));
    const f = cur.settings.fundLoans;
    return ok(api("PATCH", org(""), { token: admin(), body: { settings: { ...cur.settings, fundLoans: { ...f, guarantor } } } }));
  };
  const ask = (who: string, amount: string, guarantorId?: string) => api("POST", org("/me/upad-requests"), { token: u[who].token, body: { amount, guarantorId, idempotencyKey: uniq("ur") } });
  const answer = (who: string, id: string, agree: boolean) => api("POST", org(`/me/guarantees/${id}`), { token: u[who].token, body: { agree } });
  const approve = (id: string) => api("POST", org(`/upad-requests/${id}/approve`), { token: admin(), body: { outOfTurnReason: "Agreed in the meeting" } });
  const request = async (id: string) => ((await ok(api("GET", org("/upad-requests?status=all"), { token: admin() }))).items as { _id: string; guarantor: unknown }[]).find((r) => r._id === id)!;
  const bells = async (token: string, type: string) => ((await ok(api("GET", `/notifications?orgId=${o.orgId}&pageSize=100`, { token }))).items as { type: string }[]).filter((n) => n.type === type).length;

  beforeAll(async () => {
    o = await setupOrg("Guarantor Mandal");
    for (const n of ["Asha", "Bina", "Chetan", "Kiran"]) m[n] = (await ok(api("POST", org("/members"), { token: admin(), body: { name: n } })))._id;
    for (const n of ["Asha", "Bina", "Chetan"]) u[n] = await addUser(o.orgId, o.code, admin(), "member", m[n]);
    await ok(api("POST", org("/cashbook/entries"), { token: admin(), body: { direction: "in", amount: "50000", date: today(), description: "Opening cash", idempotencyKey: uniq("ce") } }));
  });

  it("is off until the Mandal turns it on", async () => {
    expect(await ok(api("GET", org("/me/guarantor-choices"), { token: u.Asha.token }))).toEqual({ mode: "off", members: [] });
    const r = await ok(ask("Asha", "1000", m.Bina));
    expect(r.request.guarantor).toBeNull();
    await ok(api("POST", org(`/me/upad-requests/${r.request._id}/cancel`), { token: u.Asha.token, body: {} }));
  });

  it("required: someone else has to agree before the upad is given", async () => {
    await mode("required");
    const c = await ok(api("GET", org("/me/guarantor-choices"), { token: u.Asha.token }));
    expect(c.members.map((x: { name: string }) => x.name)).toEqual(expect.arrayContaining(["Bina", "Chetan", "Kiran"]));
    expect(c.members.find((x: { name: string }) => x.name === "Asha")).toBeUndefined();
    expect((await ask("Asha", "2000")).status).toBe(400);
    expect((await ask("Asha", "2000", m.Asha)).status).toBe(400);
    const id = (await ok(ask("Asha", "2000", m.Bina))).request._id as string;
    expect(await bells(u.Bina.token, "upadGuarantor.asked")).toBe(1);
    expect((await approve(id)).status).toBe(400);

    // only the one asked can answer
    expect((await answer("Chetan", id, true)).status).toBe(404);
    expect((await answer("Asha", id, true)).status).toBe(404);
    await ok(answer("Bina", id, false));
    expect(await bells(u.Asha.token, "upadGuarantor.declined")).toBe(1);
    expect((await approve(id)).status).toBe(400);

    // Asha asks Chetan instead; Bina has nothing to do with it any more
    expect((await api("POST", org(`/me/upad-requests/${id}/guarantor`), { token: u.Bina.token, body: { memberId: m.Chetan } })).status).toBe(404);
    await ok(api("POST", org(`/me/upad-requests/${id}/guarantor`), { token: u.Asha.token, body: { memberId: m.Chetan } }));
    expect((await answer("Bina", id, true)).status).toBe(404);
    expect((await ok(api("GET", org("/me/guarantees"), { token: u.Chetan.token }))).asks).toMatchObject([{ _id: id, name: "Asha", amountPaise: 200_000, status: "asked" }]);
    await ok(answer("Chetan", id, true));
    await ok(answer("Chetan", id, true));
    expect(await bells(u.Asha.token, "upadGuarantor.agreed")).toBe(1);
    expect(await bells(admin(), "upadGuarantor.agreed")).toBe(1);

    const { loanId } = await ok(approve(id));
    const loan = (await ok(api("GET", org(`/fund-loans/${loanId}`), { token: u.Asha.token }))).loan;
    expect(loan.guarantor).toEqual({ memberId: m.Chetan, name: "Chetan", agreedInApp: true });
    const g = await ok(api("GET", org("/me/guarantees"), { token: u.Chetan.token }));
    expect(g).toMatchObject({ asks: [], active: [{ name: "Asha", outstandingPaise: 200_000 }] });
    // the guarantor doesn't get the borrower's whole account
    expect((await api("GET", org(`/fund-loans/${loanId}`), { token: u.Chetan.token })).status).toBe(404);
    expect((await answer("Chetan", id, false)).status).toBe(404);
  });

  it("the admin notes the answer of a member without a login", async () => {
    const id = (await ok(ask("Bina", "1000", m.Kiran))).request._id as string;
    expect((await request(id)).guarantor).toMatchObject({ name: "Kiran", status: "asked", usesApp: false });
    await ok(api("POST", org(`/upad-requests/${id}/guarantor`), { token: admin(), body: { memberId: m.Kiran } }));
    expect((await request(id)).guarantor).toMatchObject({ status: "agreed", noted: true });
    // for someone who uses the app, the admin can only ask
    await ok(api("POST", org(`/upad-requests/${id}/guarantor`), { token: admin(), body: { memberId: m.Asha } }));
    expect((await request(id)).guarantor).toMatchObject({ name: "Asha", status: "asked" });
    await ok(api("POST", org(`/me/upad-requests/${id}/cancel`), { token: u.Bina.token, body: {} }));
  });

  it("goes with upad the admin gives directly, and can be changed later", async () => {
    const give = (guarantorId?: string) => api("POST", org("/fund-loans"), { token: admin(), body: { memberId: m.Kiran, amount: "3000", date: today(), guarantorId, idempotencyKey: uniq("fl") } });
    expect((await give()).status).toBe(400);
    expect((await give(m.Kiran)).status).toBe(400);
    const { loan } = await ok(give(m.Bina));
    expect(await bells(u.Bina.token, "upadGuarantor.set")).toBe(1);
    const set = (memberId: string | null, token = admin()) => api("POST", org(`/fund-loans/${loan._id}/guarantor`), { token, body: { memberId } });
    expect((await set(m.Asha, u.Bina.token)).status).toBe(403);
    expect((await set(null)).status).toBe(400);
    await ok(set(m.Asha));
    expect((await ok(api("GET", org("/me/guarantees"), { token: u.Bina.token }))).active).toEqual([]);
    await mode("optional");
    await ok(set(null));
    expect((await ok(api("GET", org(`/fund-loans/${loan._id}`), { token: admin() }))).loan.guarantor).toBeNull();
    // optional: a guarantor who hasn't answered doesn't hold the upad up, and isn't written on it
    const id = (await ok(ask("Bina", "1000", m.Asha))).request._id as string;
    const { loanId } = await ok(approve(id));
    expect((await ok(api("GET", org(`/fund-loans/${loanId}`), { token: admin() }))).loan.guarantor).toBeNull();
  });
});
