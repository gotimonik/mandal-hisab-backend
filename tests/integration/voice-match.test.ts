import { describe, expect, it } from "vitest";
import { api, ok, setupOrg } from "../helpers/api";

/** Voice entry: spoken words (Gujarati letters or English) find the member, whichever script the name is saved in. */
describe("voice match", () => {
  it("finds the member from what was said", async () => {
    const o = await setupOrg("Voice Mandal");
    const t = o.admin.token;
    const add = async (name: string) => (await ok(api("POST", `/orgs/${o.orgId}/members`, { token: t, body: { name } })))._id as string;
    const ramesh = await add("Ramesh Patel");
    const kiran = await add("કિરણ શાહ");
    await add("Suresh Mehta");
    const match = async (q: string) => (await ok(api("GET", `/orgs/${o.orgId}/members-voice-match?q=${encodeURIComponent(q)}`, { token: t }))).matches;

    expect((await match("રમેશ ના 500"))[0]?.memberId).toBe(ramesh);
    expect((await match("Ramesh bhai 500"))[0]?.memberId).toBe(ramesh);
    expect((await match("kiran shah 300"))[0]?.memberId).toBe(kiran);
    expect((await match("કિરણ"))[0]?.memberId).toBe(kiran);
    expect(await match("500")).toEqual([]);
  });
});
