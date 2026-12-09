import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin } from "../helpers/api";

describe("Personal Hisab occasion budgets", () => {
  let me: { token: string };
  let food: string, salary: string;
  const id = new ObjectId().toHexString();
  beforeAll(async () => {
    me = await registerAndLogin("Festival Planner");
    const s = await ok(api("GET", "/me/personal/sync", { token: me.token }));
    food = s.categories.find((k: any) => k.kind === "expense")._id;
    salary = s.categories.find((k: any) => k.kind === "income")._id;
  });

  it("plans an occasion (the phone's id), checks days and categories", async () => {
    const body = { id, name: "Diwali 2026", kind: "diwali", from: "2026-11-01", to: "2026-11-15", budget: "15000", categoryIds: [food], compareFrom: "2025-10-12", compareTo: "2025-10-26" };
    const a = await ok(api("POST", "/me/personal/occasions", { token: me.token, body }));
    expect(a.item).toMatchObject({ _id: id, budgetPaise: 1500000, categoryIds: [food], compareFrom: "2025-10-12" });
    expect((await ok(api("POST", "/me/personal/occasions", { token: me.token, body }))).duplicate).toBe(true);
    expect((await api("POST", "/me/personal/occasions", { token: me.token, body: { ...body, id: undefined, to: "2026-10-01" } })).status).toBe(400);
    expect((await api("POST", "/me/personal/occasions", { token: me.token, body: { ...body, id: undefined, categoryIds: [salary] } })).status).toBe(400);
    expect((await api("POST", "/me/personal/occasions", { token: me.token, body: { ...body, id: undefined, compareTo: null } })).status).toBe(400);
    expect((await ok(api("GET", "/me/personal/sync", { token: me.token }))).occasions).toHaveLength(1);
  });

  it("edits and deletes", async () => {
    const u = await ok(api("PATCH", `/me/personal/occasions/${id}`, { token: me.token, body: { budget: "20000", categoryIds: [], compareFrom: null, compareTo: null } }));
    expect(u.item).toMatchObject({ budgetPaise: 2000000, categoryIds: [], compareFrom: null, compareTo: null });
    await ok(api("DELETE", `/me/personal/occasions/${id}`, { token: me.token }));
    expect((await ok(api("GET", "/me/personal/occasions", { token: me.token }))).items).toEqual([]);
  });
});
