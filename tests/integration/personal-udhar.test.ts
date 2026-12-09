import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { api, ok, registerAndLogin } from "../helpers/api";

/** Udhar: a khata page per person — given, got, and what is left either way. */
describe("Personal Hisab udhar", () => {
  let me: { token: string };
  let other: { token: string };
  const id = new ObjectId().toHexString();
  const line = new ObjectId().toHexString();

  beforeAll(async () => {
    me = await registerAndLogin("Udhar Keeper");
    other = await registerAndLogin("Someone Else");
  });

  it("adds a person with the phone's id (twice saves once)", async () => {
    const a = await ok(api("POST", "/me/personal/udhar", { token: me.token, body: { id, name: "Ramesh bhai", phone: "98250 12345" } }));
    expect(a.item).toMatchObject({ _id: id, name: "Ramesh bhai", phone: "98250 12345", lines: [], remindOn: null });
    expect((await ok(api("POST", "/me/personal/udhar", { token: me.token, body: { id, name: "Ramesh bhai" } }))).duplicate).toBe(true);
  });

  it("gives and gets; settling clears the ask-on day", async () => {
    await ok(api("POST", `/me/personal/udhar/${id}/lines`, { token: me.token, body: { id: line, type: "gave", amount: "3000", date: "2026-12-01", note: "Hospital" } }));
    // sent twice: once
    const twice = await ok(api("POST", `/me/personal/udhar/${id}/lines`, { token: me.token, body: { id: line, type: "gave", amount: "3000", date: "2026-12-01" } }));
    expect(twice.item.lines).toHaveLength(1);
    await ok(api("PATCH", `/me/personal/udhar/${id}`, { token: me.token, body: { remindOn: "2026-12-20" } }));
    const part = await ok(api("POST", `/me/personal/udhar/${id}/lines`, { token: me.token, body: { type: "got", amount: "1000", date: "2026-12-05" } }));
    expect(part.item.remindOn).toBe("2026-12-20");
    const done = await ok(api("POST", `/me/personal/udhar/${id}/lines`, { token: me.token, body: { type: "got", amount: "2000", date: "2026-12-09" } }));
    expect(done.item.remindOn).toBeNull();
    expect(done.item.lines.map((l: any) => [l.type, l.amountPaise])).toEqual([["gave", 300000], ["got", 100000], ["got", 200000]]);
    const s = await ok(api("GET", "/me/personal/sync", { token: me.token }));
    expect(s.udhar[0]._id).toBe(id);
  });

  it("removes a line, and is the person's own", async () => {
    const r = await ok(api("DELETE", `/me/personal/udhar/${id}/lines/${line}`, { token: me.token }));
    expect(r.item.lines).toHaveLength(2);
    expect((await api("POST", `/me/personal/udhar/${id}/lines`, { token: other.token, body: { type: "gave", amount: "5", date: "2026-12-01" } })).status).toBe(404);
    expect((await ok(api("GET", "/me/personal/sync", { token: other.token }))).udhar).toEqual([]);
    await ok(api("DELETE", `/me/personal/udhar/${id}`, { token: me.token }));
    expect((await ok(api("GET", "/me/personal/udhar", { token: me.token }))).items).toEqual([]);
  });
});
