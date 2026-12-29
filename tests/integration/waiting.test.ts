import { expect, it } from "vitest";
import { addUser, api, ok, registerAndLogin, setupOrg } from "../helpers/api";

type Waiting = { _id: string; joins: number; unread: number };

it("counts join requests for those who can answer them, and each person's own unread notifications", async () => {
  const o = await setupOrg("Waiting Mandal");
  const member = await addUser(o.orgId, o.code, o.admin.token, "member");
  const of = async (token: string) => (await ok(api("GET", "/me/waiting", { token }))).items.find((x: Waiting) => x._id === o.orgId) as Waiting | undefined;
  expect((await of(o.admin.token))!.joins).toBe(0);

  const asking = await registerAndLogin("Asking");
  await ok(api("POST", "/organizations/join", { token: asking.token, body: { code: o.code } }));
  const a = (await of(o.admin.token))!;
  expect(a.joins).toBe(1);
  expect(a.unread).toBe((await ok(api("GET", `/notifications?orgId=${o.orgId}`, { token: o.admin.token }))).unread);
  expect(a.unread).toBeGreaterThan(0);
  // a member can't answer requests: not told about them
  expect((await of(member.token))!.joins).toBe(0);
  // not in the Mandal yet: nothing about it at all
  expect(await of(asking.token)).toBeUndefined();

  const [m] = await ok(api("GET", `/orgs/${o.orgId}/memberships?status=pending`, { token: o.admin.token }));
  await ok(api("PATCH", `/orgs/${o.orgId}/memberships/${m._id}`, { token: o.admin.token, body: { action: "approve", role: "member" } }));
  expect((await of(o.admin.token))!.joins).toBe(0);
});
