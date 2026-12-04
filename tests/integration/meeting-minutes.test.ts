import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addUser, api, ok, setupOrg, uniq } from "../helpers/api";
import { setStorageForTests, type StorageProvider } from "@/services/upload.service";

/** Meeting minutes: what happened, what was decided, and photos — everyone in the Mandal sees them. */
const stored = new Map<string, string>();
const fake: StorageProvider = {
  async put(path, _d, type) {
    const url = `https://blob.test/${path}`;
    stored.set(url, type);
    return url;
  },
  async del(url) {
    stored.delete(url);
  },
};
const jpeg = () => {
  const b = new Uint8Array(2000);
  b.set([0xff, 0xd8, 0xff, 0xe0]);
  const fd = new FormData();
  fd.set("file", new File([b], "register.jpg", { type: "image/jpeg" }));
  return fd;
};
const tomorrow = () => new Date(Date.now() + 5.5 * 3600_000 + 86_400_000).toISOString().slice(0, 10);

describe("meeting minutes", () => {
  beforeAll(() => setStorageForTests(fake));
  afterAll(() => setStorageForTests(undefined));

  it("saves minutes, decisions and photos; members can read them but not change them", async () => {
    const o = await setupOrg("Minutes Mandal");
    const t = o.admin.token;
    const { meeting } = await ok(api("POST", `/orgs/${o.orgId}/meetings`, { token: t, body: { date: tomorrow(), time: "19:00", place: "Temple hall", idempotencyKey: uniq("m") } }));
    const id = meeting._id;
    const saved = await ok(api("PATCH", `/orgs/${o.orgId}/meetings/${id}/minutes`, { token: t, body: { minutes: "12 members came.", decisions: ["Kiran gets ₹50,000 upad", "Hapta stays ₹500"] } }));
    expect(saved).toMatchObject({ minutes: "12 members came.", decisions: ["Kiran gets ₹50,000 upad", "Hapta stays ₹500"] });

    const withPhoto = await ok(api("POST", `/orgs/${o.orgId}/meetings/${id}/photos`, { token: t, form: jpeg() }));
    expect(withPhoto.photos).toHaveLength(1);
    const url = withPhoto.photos[0].url as string;
    expect(stored.has(url)).toBe(true);

    const member = await addUser(o.orgId, o.code, t, "member");
    const list = await ok(api("GET", `/orgs/${o.orgId}/meetings`, { token: member.token }));
    expect(list.upcoming[0]).toMatchObject({ minutes: "12 members came.", photos: [{ url }] });
    expect((await api("PATCH", `/orgs/${o.orgId}/meetings/${id}/minutes`, { token: member.token, body: { minutes: "x" } })).status).toBe(403);

    const removed = await ok(api("DELETE", `/orgs/${o.orgId}/meetings/${id}/photos?url=${encodeURIComponent(url)}`, { token: t }));
    expect(removed.photos).toHaveLength(0);
    expect(stored.has(url)).toBe(false);
  });
});
