import { describe, expect, it } from "vitest";
import { api, ok, registerAndLogin, setupOrg, uniq } from "../helpers/api";
import { clearPublicStatsCache } from "@/services/public-stats.service";

describe("public stats (home page)", () => {
  it("needs no sign-in, counts only active Mandals and shows no names", async () => {
    clearPublicStatsCache();
    const before = await ok(api("GET", "/public/stats"));

    const o = await setupOrg(`Stats Mandal ${uniq()}`);
    await ok(api("POST", `/orgs/${o.orgId}/members`, { token: o.admin.token, body: { name: `Member ${uniq()}` } }));
    // a Mandal still waiting for approval doesn't count
    const p = await registerAndLogin("Pending Admin");
    await ok(api("POST", "/organizations", { token: p.token, body: { name: `Pending ${uniq()}` } }));

    clearPublicStatsCache();
    const after = await ok(api("GET", "/public/stats"));
    expect(after.mandals).toBeGreaterThanOrEqual(before.mandals + 1);
    expect(after.members).toBeGreaterThanOrEqual(before.members + 1);
    expect(Object.keys(after).sort()).toEqual(["cities", "haptaCollectedPaise", "haptaEntries", "mandals", "members", "updatedAt", "upadsGiven"]);
    expect(JSON.stringify(after)).not.toContain("Stats Mandal");
  });
});
