import { expect, it } from "vitest";
import { addUser, api, ok, registerAndLogin, setupOrg } from "../helpers/api";

it("pins a Mandal for this person only, and unpins it", async () => {
  const o = await setupOrg("Pin Mandal");
  const other = await addUser(o.orgId, o.code, o.admin.token, "manager");
  const mine = async (token: string) => (await ok(api("GET", "/auth/me", { token }))).organizations.find((x: { id: string }) => x.id === o.orgId);
  const pin = (token: string, pinned: boolean) => api("POST", `/me/mandals/${o.orgId}/pin`, { token, body: { pinned } });
  expect((await mine(o.admin.token)).pinnedAt).toBeNull();
  await ok(pin(o.admin.token, true));
  expect((await mine(o.admin.token)).pinnedAt).toBeTruthy();
  expect((await mine(other.token)).pinnedAt).toBeNull();
  await ok(pin(o.admin.token, false));
  expect((await mine(o.admin.token)).pinnedAt).toBeNull();
  // not a Mandal of theirs
  expect((await pin((await registerAndLogin()).token, true)).status).toBe(404);
});
