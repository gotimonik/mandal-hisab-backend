import { describe, expect, it } from "vitest";
import { api, makePlatformAdmin, ok, registerAndLogin } from "../helpers/api";

/**
 * Creating a Mandal that is already running on paper: the closing date and upad rate are kept,
 * and the setup sheet can be filled in and checked while the Mandal waits for approval —
 * only bringing it in waits until it is approved.
 */

const todayIST = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const thisMonth = () => todayIST().slice(0, 7);
const lastDayOfPrevMonth = () => {
  const [y, m] = thisMonth().split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
};

describe("setting up a running Mandal", () => {
  it("keeps the closing date and upad rate, checks while pending, brings in once approved", async () => {
    const admin = await registerAndLogin("Running Admin");
    const closedOn = lastDayOfPrevMonth();
    const org = await ok(
      api("POST", "/organizations", { token: admin.token, body: { name: "Running Mandal", monthlyHaptaAmount: "500", haptaStartMonth: thisMonth(), haptaDueDay: 5, upadRate: "1.5", closedOn, creatorIsMember: false } }),
    );
    expect(org.status).toBe("pending");
    const orgId = org.id as string;

    const st = await ok(api("GET", `/orgs/${orgId}/opening-import`, { token: admin.token }));
    expect(st).toMatchObject({ canImport: true, waitingApproval: true, closedOn, upadRate: "1.5", monthlyHapta: { amountPaise: 50_000, dueDay: 5 } });
    expect(st.members).toEqual([]); // the creator is in the sheet, not added twice

    const body = (dryRun: boolean) => ({
      dryRun,
      cutoverDate: closedOn,
      cash: "5000",
      haptaAmount: "500",
      haptaDueDay: 5,
      members: [
        { name: "Running Admin", shares: 1, savings: "6000" },
        { name: "Kiran Shah", shares: 1, savings: "6000", upads: [{ amount: "7000", interestDue: "0" }] },
      ],
    });
    const check = await ok(api("POST", `/orgs/${orgId}/opening-import`, { token: admin.token, body: body(true) }));
    expect(check).toMatchObject({ imported: false, errors: [] });
    const early = await api("POST", `/orgs/${orgId}/opening-import`, { token: admin.token, body: body(false) });
    expect(early.status).toBe(409);
    expect(early.error?.message).toMatch(/waiting for approval/);

    const pa = await registerAndLogin("Platform Admin");
    await makePlatformAdmin(pa.userId);
    await ok(api("PATCH", `/platform/organizations/${orgId}`, { token: pa.token, body: { action: "approve" } }));
    const done = await ok(api("POST", `/orgs/${orgId}/opening-import`, { token: admin.token, body: body(false) }));
    expect(done.imported).toBe(true);
    expect((await ok(api("GET", `/orgs/${orgId}/opening-import`, { token: admin.token }))).waitingApproval).toBe(false);
  });

  it("refuses a closing date in the future", async () => {
    const admin = await registerAndLogin("Future Admin");
    const r = await api("POST", "/organizations", { token: admin.token, body: { name: "Future Mandal", closedOn: "2999-01-31" } });
    expect(r.status).toBe(400);
  });
});
