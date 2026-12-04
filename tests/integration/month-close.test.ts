import { describe, expect, it } from "vitest";
import { api, makePlatformAdmin, ok, registerAndLogin, uniq } from "../helpers/api";

/** Month-end close: a closed month (and every month before it) can't take new entries or reversals until it's reopened. */
const IST = () => new Date(Date.now() + 5.5 * 3600_000);
const thisMonth = () => IST().toISOString().slice(0, 7);
const addMonths = (m: string, n: number) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7);
};

describe("month close", () => {
  it("closes last month, blocks entries dated in it, and reopens", async () => {
    const admin = await registerAndLogin("Close Admin");
    const token = admin.token;
    const LAST = addMonths(thisMonth(), -1);
    const org = await ok(api("POST", "/organizations", { token, body: { name: "Close Mandal", monthlyHaptaAmount: "500", haptaStartMonth: LAST, creatorIsMember: false } }));
    if (org.status === "pending") {
      const pa = await registerAndLogin("Platform Admin");
      await makePlatformAdmin(pa.userId);
      await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    }
    const orgId = org.id;
    const kiran = (await ok(api("POST", `/orgs/${orgId}/members`, { token, body: { name: "Kiran Shah", joiningDate: `${LAST}-01` } })))._id;
    const paid = await ok(api("POST", `/orgs/${orgId}/members/${kiran}/collect`, { token, body: { hapta: "500", date: `${LAST}-05`, method: "cash", idempotencyKey: uniq("c") } }));

    const st = await ok(api("GET", `/orgs/${orgId}/month-close`, { token }));
    expect(st).toMatchObject({ month: LAST, isClosed: false, ended: true, canClose: true, collected: { paise: 50_000, receipts: 1 } });
    // this month hasn't ended
    expect((await api("POST", `/orgs/${orgId}/month-close`, { token, body: { month: thisMonth() } })).status).toBe(400);

    await ok(api("POST", `/orgs/${orgId}/month-close`, { token, body: { month: LAST } }));
    expect((await ok(api("GET", `/orgs/${orgId}/month-close?month=${LAST}`, { token }))).isClosed).toBe(true);

    // nothing dated last month any more; this month still works
    const late = await api("POST", `/orgs/${orgId}/members/${kiran}/collect`, { token, body: { hapta: "100", date: `${LAST}-20`, method: "cash", idempotencyKey: uniq("c") } });
    expect(late.status).toBe(400);
    expect(late.error?.message).toMatch(/closed/);
    await ok(api("POST", `/orgs/${orgId}/cashbook/entries`, { token, body: { direction: "in", amount: "100", date: `${thisMonth()}-01`, description: "Donation", idempotencyKey: uniq("ce") } }));
    // reversing last month's payment is blocked too
    const pid = (paid.hapta as { payment: { _id: string } }).payment._id;
    expect((await api("POST", `/orgs/${orgId}/payments/${pid}/reverse`, { token, body: { reason: "Entered twice by mistake" } })).status).toBe(400);

    await ok(api("POST", `/orgs/${orgId}/month-close/reopen`, { token, body: { month: LAST, reason: "Correcting a payment" } }));
    expect((await ok(api("GET", `/orgs/${orgId}/month-close?month=${LAST}`, { token }))).isClosed).toBe(false);
    await ok(api("POST", `/orgs/${orgId}/members/${kiran}/collect`, { token, body: { hapta: "100", date: `${LAST}-20`, method: "cash", idempotencyKey: uniq("c") } }));
  });
});
