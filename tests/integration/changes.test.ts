import { describe, expect, it } from "vitest";
import { addUser, api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

/** Corrections every member can see: who reversed or adjusted what, for whom, and why. */
const IST = () => new Date(Date.now() + 5.5 * 3600_000);
const today = () => IST().toISOString().slice(0, 10);

describe("changes everyone can see", () => {
  it("lists a reversed payment and a savings adjustment with the reason", async () => {
    const admin = await registerAndLogin("Change Admin");
    const token = admin.token;
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Change Mandal", monthlyHaptaAmount: "500", haptaStartMonth: today().slice(0, 7), creatorIsMember: false } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    const orgId = org.id;
    const kiran = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Kiran Shah", joiningDate: `${today().slice(0, 7)}-01` } })))._id;
    const paid = await ok(api("POST", `/orgs/${orgId}/members/${kiran}/collect`, { token, body: { hapta: "500", date: today(), method: "cash", idempotencyKey: uniq("c") } }));
    await ok(api("POST", `/orgs/${orgId}/payments/${paid.hapta.payment._id}/reverse`, { token, body: { reason: "Entered twice by mistake" } }));
    await ok(api("POST", `/orgs/${orgId}/members/${kiran}/adjustments`, { token, body: { direction: "credit", amount: "50", date: today(), reason: "Old register correction", idempotencyKey: uniq("a") } }));

    const code = (await ok(api("GET", `/orgs/${orgId}`, { token }))).code;
    const member = await addUser(orgId, code, token, "member");
    const { items } = await ok(api("GET", `/orgs/${orgId}/changes`, { token: member.token }));
    expect(items.map((i: any) => i.action)).toEqual(["member.balance_adjustment", "payment.reversal"]);
    expect(items[1]).toMatchObject({ member: "Kiran Shah", amountPaise: 50_000, reason: "Entered twice by mistake", by: "Change Admin" });
    expect(items[0]).toMatchObject({ member: "Kiran Shah", amountPaise: 5_000, reason: "Old register correction" });
    expect(JSON.stringify(items)).not.toContain("ip");
  });
});
