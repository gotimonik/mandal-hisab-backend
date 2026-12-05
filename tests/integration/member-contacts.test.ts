import { describe, expect, it } from "vitest";
import { api, ok, setupOrg } from "../helpers/api";

/** Members' phone numbers and emails, saved together from one page. */
describe("member contacts", () => {
  it("saves many at once, clears empty ones, and saves nothing when a number is wrong", async () => {
    const o = await setupOrg("Contacts Mandal");
    const t = o.admin.token;
    const add = async (name: string, phone?: string) => (await ok(api("POST", `/orgs/${o.orgId}/members`, { token: t, body: { name, phone } })))._id as string;
    const a = await add("Asha Patel");
    const b = await add("Bharat Shah", "9999999999");
    const missing = async () => (await ok(api("GET", `/orgs/${o.orgId}/members`, { token: t }))).missingPhone;
    const before = await missing(); // Asha (and the admin's own member record, which has no phone)
    const save = (items: unknown[]) => ok(api("POST", `/orgs/${o.orgId}/members/contacts`, { token: t, body: { items } }));

    expect(await save([{ memberId: a, phone: "98765 43210", email: "asha@example.com" }, { memberId: b, phone: "" }])).toEqual({ saved: 2, errors: [] });
    const list = (await ok(api("GET", `/orgs/${o.orgId}/members?pageSize=50`, { token: t }))).items;
    expect(list.find((m: any) => m._id === a)).toMatchObject({ phone: "98765 43210", email: "asha@example.com" });
    expect(list.find((m: any) => m._id === b).phone).toBeUndefined();
    expect(await missing()).toBe(before); // Asha has one now, Bharat's was cleared
    // found by the new number
    expect((await ok(api("GET", `/orgs/${o.orgId}/members?q=98765`, { token: t }))).items.map((m: any) => m._id)).toEqual([a]);

    const bad = await save([{ memberId: a, phone: "12" }, { memberId: b, phone: "9123456789" }]);
    expect(bad.saved).toBe(0);
    expect(bad.errors).toEqual([{ memberId: a, field: "phone", message: "Enter a valid phone number" }]);
    expect((await ok(api("GET", `/orgs/${o.orgId}/members?pageSize=50`, { token: t }))).items.find((m: any) => m._id === b).phone).toBeUndefined();
  });
});
