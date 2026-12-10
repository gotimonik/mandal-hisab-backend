import { afterEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { addUser, api, makePlatformAdmin, ok, registerAndLogin, setupOrg, uniq } from "../helpers/api";
import { cols } from "@/lib/collections";
import { fcmMessage, sendNotificationPush, sentPushes, setPushTransport } from "@/services/push.service";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const token = () => `fcm-${uniq()}-${"x".repeat(30)}`;

describe("phone push notifications", () => {
  afterEach(() => setPushTransport(null));

  it("pushes a new in-app notification to the person's phones, once", async () => {
    const o = await setupOrg();
    const member = await ok(api("POST", `/orgs/${o.orgId}/members`, { token: o.admin.token, body: { name: `Member ${uniq()}` } }));
    const u = await addUser(o.orgId, o.code, o.admin.token, "member", member._id);
    const adminPhone = token();
    await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: adminPhone, platform: "ios" } }));
    // registering again is harmless
    await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: adminPhone, platform: "ios" } }));

    // a member's "I have paid" report notifies the admins
    await ok(
      api("POST", `/orgs/${o.orgId}/me/payment-requests`, {
        token: u.token,
        body: { purpose: "other", amount: "250", date: new Date().toISOString().slice(0, 10), method: "cash", notes: "Ganpati donation", idempotencyKey: uniq("req") },
      }),
    );
    await wait(300);
    // (the earlier join request may also reach this phone; look at the payment one)
    const pushes = sentPushes.filter((p) => p.token === adminPhone && p.title.includes("says they paid"));
    expect(pushes).toHaveLength(1);
    // the Mandal's name is in the title, so it's clear which Mandal it's about
    expect(pushes[0].title).toBe(`${member.name} says they paid · Shree Ganesh Mandal`);
    expect(pushes[0].body).toBe("₹250.00 in cash for “Ganpati donation”. Verify it to issue a receipt.");
    expect(pushes[0].data.link).toContain(`/org/${o.orgId}/collections`);
    expect(pushes[0].badge).toBeGreaterThanOrEqual(1);

    // never pushed twice
    const c = await cols();
    const n = await c.notifications.findOne({ userId: new ObjectId(o.admin.userId), type: "payment.request" });
    expect(await sendNotificationPush(n!._id)).toBe(0);
  });

  it("forgets tokens FCM rejects, and stops on sign-out", async () => {
    const o = await setupOrg();
    const dead = token();
    await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: dead, platform: "android" } }));
    setPushTransport(async () => "invalid-token");
    const c = await cols();
    const id = new ObjectId();
    await c.notifications.insertOne({ _id: id, organizationId: new ObjectId(o.orgId), userId: new ObjectId(o.admin.userId), type: "test", title: "T", body: "B", dedupeKey: uniq(), readAt: null, createdAt: new Date() });
    await sendNotificationPush(id);
    expect(await c.pushDevices.countDocuments({ token: dead })).toBe(0);

    const phone = token();
    await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: phone, platform: "android" } }));
    await ok(api("DELETE", "/me/push-devices", { token: o.admin.token, body: { token: phone } }));
    expect(await c.pushDevices.countDocuments({ token: phone })).toBe(0);
    // validation
    expect((await api("POST", "/me/push-devices", { token: o.admin.token, body: { token: "short", platform: "web" } })).status).toBe(422);
    // signing out on the phone stops its pushes
    const phone2 = token();
    await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: phone2, platform: "ios" } }));
    await ok(api("POST", "/auth/logout", { token: o.admin.token }));
    expect(await c.pushDevices.countDocuments({ token: phone2 })).toBe(0);

  });

  it("a phone that rings Personal Hisab reminders itself isn't pushed them, other phones and alerts still are", async () => {
    const o = await setupOrg();
    const ringsItself = token();
    const older = token();
    await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: ringsItself, platform: "android", localReminders: true } }));
    await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: older, platform: "ios" } }));
    const sent: string[] = [];
    setPushTransport(async (m) => (sent.push(`${m.token}:${m.title}`), "ok"));
    const c = await cols();
    const push = async (type: string) => {
      const id = new ObjectId();
      await c.notifications.insertOne({ _id: id, organizationId: null, userId: new ObjectId(o.admin.userId), type, title: type, body: "B", dedupeKey: uniq(), readAt: null, createdAt: new Date() });
      return sendNotificationPush(id);
    };
    expect(await push("personal.reminder")).toBe(1);
    expect(await push("personal.nudge")).toBe(1);
    expect(await push("payment.request")).toBe(2);
    expect(sent.filter((s) => s.startsWith(ringsItself))).toHaveLength(1);
    expect(sent.filter((s) => s.startsWith(older))).toHaveLength(3);
  });

  it("never pushes to any phone when the account turned push notifications off", async () => {
    const o = await setupOrg();
    const c = await cols();
    const phone = token();
    const tablet = token();
    expect((await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: phone, platform: "android" } }))).enabled).toBe(true);
    await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: tablet, platform: "ios" } }));
    const push = async () => {
      const id = new ObjectId();
      await c.notifications.insertOne({ _id: id, organizationId: new ObjectId(o.orgId), userId: new ObjectId(o.admin.userId), type: "test", title: "T", body: "B", dedupeKey: uniq(), readAt: null, createdAt: new Date() });
      const before = sentPushes.length;
      await sendNotificationPush(id);
      return { id, tokens: sentPushes.slice(before).map((p) => p.token) };
    };

    // off (from the website or the app): nothing goes to any phone, but the notification is still in the app
    const off = await ok(api("PATCH", "/auth/me", { token: o.admin.token, body: { pushEnabled: false } }));
    expect(off.pushEnabled).toBe(false);
    const quiet = await push();
    expect(quiet.tokens).toEqual([]);
    expect(await c.notifications.countDocuments({ _id: quiet.id })).toBe(1);
    // the app re-registering keeps it off, and tells the app so
    expect((await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: phone, platform: "android" } }))).enabled).toBe(false);
    expect((await ok(api("GET", "/auth/me", { token: o.admin.token }))).user.pushEnabled).toBe(false);
    // turning it back on pushes new ones to every phone — never the ones from while it was off
    await ok(api("PATCH", "/auth/me", { token: o.admin.token, body: { pushEnabled: true } }));
    expect((await push()).tokens.sort()).toEqual([phone, tablet].sort());
    expect(await sendNotificationPush(quiet.id)).toBe(0);
  });

  it("writes notifications and pushes in each person's own language", async () => {
    const o = await setupOrg("Jay Ambe Mandal");
    const member = await ok(api("POST", `/orgs/${o.orgId}/members`, { token: o.admin.token, body: { name: "Kiran Shah" } }));
    const u = await addUser(o.orgId, o.code, o.admin.token, "member", member._id);
    const second = await addUser(o.orgId, o.code, o.admin.token, "admin");
    // one admin uses Gujarati, the other stays on English
    const me = await ok(api("PATCH", "/auth/me", { token: o.admin.token, body: { language: "gu" } }));
    expect(me.language).toBe("gu");
    const guPhone = token();
    const enPhone = token();
    await ok(api("POST", "/me/push-devices", { token: o.admin.token, body: { token: guPhone, platform: "android" } }));
    await ok(api("POST", "/me/push-devices", { token: second.token, body: { token: enPhone, platform: "ios" } }));

    // a member reports a donation: both admins hear about it
    await ok(api("POST", `/orgs/${o.orgId}/me/payment-requests`, { token: u.token, body: { purpose: "other", amount: "500", date: new Date().toISOString().slice(0, 10), method: "cash", notes: "Navratri", idempotencyKey: uniq("req") } }));
    await wait(300);

    const gu = sentPushes.find((p) => p.token === guPhone && p.body.includes("Navratri"))!;
    expect(gu.title).toBe("Kiran Shah એ ચુકવણી કરી · Jay Ambe Mandal");
    expect(gu.body).toBe("“Navratri” માટે રોકડ માં ₹500.00. ખાતરી કરીને રસીદ આપો.");
    const en = sentPushes.find((p) => p.token === enPhone && p.body.includes("Navratri"))!;
    expect(en.title).toBe("Kiran Shah says they paid · Jay Ambe Mandal");

    // the in-app list follows the language too — and changes when they switch
    const listGu = await ok(api("GET", `/notifications?orgId=${o.orgId}`, { token: o.admin.token }));
    expect(listGu.items.find((n: any) => n.type === "payment.request").title).toBe("Kiran Shah એ ચુકવણી કરી");
    await ok(api("PATCH", "/auth/me", { token: o.admin.token, body: { language: "hi" } }));
    const listHi = await ok(api("GET", `/notifications?orgId=${o.orgId}`, { token: o.admin.token }));
    expect(listHi.items.find((n: any) => n.type === "payment.request").title).toBe("Kiran Shah ने भुगतान किया");
    expect(listHi.items.find((n: any) => n.type === "membership.request").title).toBe("जुड़ने की नई माँग");
    expect((await api("PATCH", "/auth/me", { token: o.admin.token, body: { language: "fr" } })).status).toBe(422);
  });

  it("tells platform admins on their phones when a new Mandal waits for approval", async () => {
    const pa = await registerAndLogin("Platform Admin");
    await makePlatformAdmin(pa.userId);
    const paPhone = token();
    await ok(api("POST", "/me/push-devices", { token: pa.token, body: { token: paPhone, platform: "android" } }));

    const creator = await registerAndLogin("Ramesh Patel");
    const name = `Jay Ambe Mandal ${uniq()}`;
    const org = await ok(api("POST", "/organizations", { token: creator.token, body: { name, city: "Surat" } }));
    expect(org.status).toBe("pending");
    await wait(300);

    const pushes = sentPushes.filter((p) => p.token === paPhone);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].title).toBe(`New Mandal to approve · ${name}`);
    expect(pushes[0].body).toBe(`${name}, Surat — registered by Ramesh Patel. Tap to review and approve.`);
    expect(pushes[0].data.link).toBe("/platform?status=pending");

    // approving it clears the alert for every platform admin
    const c = await cols();
    const q = { organizationId: new ObjectId(org.id as string), type: "platform.orgPending" };
    expect(await c.notifications.countDocuments({ ...q, readAt: null })).toBeGreaterThanOrEqual(1);
    await ok(api("PATCH", `/platform/organizations/${org.id}`, { token: pa.token, body: { action: "approve" } }));
    expect(await c.notifications.countDocuments({ ...q, readAt: null })).toBe(0);

    // a Mandal created by a platform admin is active at once: nobody is asked to approve it
    const own = await ok(api("POST", "/organizations", { token: pa.token, body: { name: `Own ${uniq()}` } }));
    expect(own.status).toBe("active");
    expect(await c.notifications.countDocuments({ organizationId: new ObjectId(own.id as string), type: "platform.orgPending" })).toBe(0);
  });

  it("every push is Time Sensitive on iOS", async () => {
    const o = await setupOrg();
    const u = await addUser(o.orgId, o.code, o.admin.token, "member");
    const phone = token();
    await ok(api("POST", "/me/push-devices", { token: u.token, body: { token: phone, platform: "ios" } }));
    await ok(api("PATCH", `/orgs/${o.orgId}`, { token: o.admin.token, body: { address: "Pramukh Chhaya" } }));
    const date = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    await ok(api("POST", `/orgs/${o.orgId}/meetings`, { token: o.admin.token, body: { date, time: "18:30", idempotencyKey: uniq("mt") } }));
    await wait(300);
    const push = sentPushes.find((p) => p.token === phone && p.body.includes("Pramukh Chhaya"))!;
    for (const m of [push, { token: phone, title: "Payment verified", body: "₹500", data: {} }]) {
      const apns = fcmMessage(m).message.apns;
      expect(apns.payload.aps).toMatchObject({ "interruption-level": "time-sensitive", sound: "default" });
      expect(apns.headers).toEqual({ "apns-priority": "10" });
    }
  });

});
