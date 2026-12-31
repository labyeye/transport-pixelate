import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../app.js";
import { features, records } from "../crm/reportConfig.js";
import { User } from "../models/User.js";
import { CreditTopup } from "../models/CreditTopup.js";
import { SubscriptionInvoice } from "../models/SubscriptionInvoice.js";

process.env.NESTTRANSPORT_SECRET = "crm-key";
const app = createApp(["http://localhost"]);
const crm = (method, path, body) => request(app)[method](`/api/crm${path}`).set("x-api-key", "crm-key").send(body);
const as = (token, method, path, body) => request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body);
const DAY = 86_400_000;
const put = (model, doc) => model.collection.insertOne({ createdAt: new Date(), ...doc });
let mongod, org, owner, login;

beforeAll(async () => {
  mongoose.set("autoIndex", false); // half-filled records are enough for counting
  if (!process.env.TEST_MONGO_URI) mongod = await MongoMemoryServer.create();
  await mongoose.connect(process.env.TEST_MONGO_URI || mongod.getUri(), { dbName: `crmtest_${process.pid}_${Date.now()}` });
}, 120_000);
afterAll(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await mongod?.stop();
  mongoose.set("autoIndex", true);
});

describe("agency dashboard API", () => {
  it("answers nothing without the shared key", async () => {
    for (const p of ["/metrics", "/adoption", "/insights", "/accounts", "/offers", "/credit-bills", "/invoices"])
      expect((await request(app).get(`/api/crm${p}`).set("x-api-key", "wrong")).status, p).toBe(401);
    expect((await request(app).post(`/api/support/webhook/${"a".repeat(24)}`).send({ status: "closed" })).status).toBe(401);
  });

  it("creates an account that can sign in, and edits plan and users", async () => {
    const res = await crm("post", "/accounts", { name: "Alpha Buses", adminName: "Asha", email: "a@x.com", phone: "9999999999", limits: { vehicleLimit: 5 }, plan: "basic", months: 3, amountPaid: 1180 });
    expect(res.status, res.body.message).toBe(201);
    org = String(res.body.id);
    const signIn = () => request(app).post("/api/v1/auth/login").send({ email: "a@x.com", password: res.body.password });
    login = (await signIn()).body.data;
    expect(login.accessToken).toBeTruthy();
    owner = await User.findOne({ email: "a@x.com" });
    expect((await as(login.accessToken, "get", "/subscription")).body.data.subscription).toMatchObject({ tier: "basic", vehicleLimit: 5, ok: true });

    const dup = await crm("post", "/accounts", { name: "Copy", adminName: "B", email: "a@x.com", phone: "1", limits: { vehicleLimit: 5 } });
    expect(dup.status).toBe(400);

    const till = new Date(Date.now() + 40 * DAY).toISOString();
    const sub = (await crm("put", `/accounts/${org}/subscription`, { plan: "pro", limits: { vehicleLimit: 9 }, validTill: till, amountPaid: 2000 })).body.subscription;
    expect(sub).toMatchObject({ plan: "pro", limits: { vehicleLimit: 9 }, amountPaid: 2000, usable: true });
    expect((await crm("put", `/accounts/${org}/subscription`, { plan: "gold" })).status).toBe(400);

    const nu = (await crm("post", `/accounts/${org}/users`, { name: "Dev", email: "d@x.com", role: "driver" })).body;
    expect(nu.password).toBeTruthy();
    // the only owner can be neither demoted, switched off nor deleted
    expect((await crm("patch", `/accounts/users/${owner.id}`, { role: "viewer" })).status).toBe(400);
    expect((await crm("patch", `/accounts/users/${owner.id}`, { status: "inactive" })).status).toBe(400);
    expect((await crm("delete", `/accounts/users/${owner.id}`)).status).toBe(400);
    expect((await crm("delete", `/accounts/users/${nu.user.id}`)).status).toBe(200);
    const got = (await crm("get", `/accounts/${org}`)).body;
    expect(got.users).toHaveLength(1);
    expect(JSON.stringify(got)).not.toContain("$2"); // no password hash
    expect((await crm("get", "/accounts?search=a@x")).body.accounts).toHaveLength(1);

    expect((await crm("patch", `/accounts/${org}`, { status: "suspended" })).status).toBe(200);
    expect((await as(login.accessToken, "get", "/subscription")).status).toBe(403);
    await crm("patch", `/accounts/${org}`, { status: "active" });
  });

  it("counts every feature and tells busy clients from silent ones", async () => {
    await crm("post", "/accounts", { name: "Beta", adminName: "B", email: "b@x.com", phone: "8", limits: { vehicleLimit: 5 } });
    const organization = new mongoose.Types.ObjectId(org);
    for (const f of features) {
      for (const k of [f.at || "createdAt", ...Object.keys(f.match || {})]) expect(f.model.schema.path(k), `${f.key}.${k}`).toBeTruthy();
      const flat = Object.fromEntries(Object.entries(f.match || {}).map(([k, v]) => [k, v?.$in ? v.$in[0] : v?.$type ? "s:1" : v]));
      await put(f.model, { ...flat, organization, [f.at || "createdAt"]: new Date() });
    }
    const Event = mongoose.model("UsageEvent");
    const ev = await request(app).post("/api/telemetry").send({ events: [{ type: "page", platform: "web", path: "/trips", userId: owner.id, role: "owner" }] });
    expect(ev.status).toBeLessThan(300);
    await put(Event, { ts: new Date(Date.now() - DAY), type: "page", platform: "web", path: "/", userId: owner.id, role: "owner", tenantId: org });

    const f = (await crm("get", "/adoption/features")).body;
    const alpha = f.clients.find((c) => c.name === "Alpha Buses");
    for (const x of features) expect(alpha.usage[x.key]?.at(-1), x.key).toBeGreaterThan(0);
    const o = (await crm("get", "/adoption/overview")).body;
    expect(o.lists.notStarted.map((c) => c.name)).toEqual(["Beta"]);
    expect(Object.keys(o.records)).toEqual(records.map((r) => r.key));
    expect((await crm("get", "/adoption")).body.customers[0]).toMatchObject({ name: "Alpha Buses", wau: 1 });
    const i = (await crm("get", "/insights?range=30d")).body;
    expect(i.funnel.map((s) => s.n)).toEqual([2, 1, 1, 0]);
    expect((await crm("get", "/metrics?window=60")).status).toBe(200);
  });

  it("lists plan invoices in rupees and prints credit bills", async () => {
    const organization = new mongoose.Types.ObjectId(org);
    await SubscriptionInvoice.create({ organization, invoiceNumber: "INV-TRN-0001", amount: 118000, gstAmount: 18000, tier: "pro", vehicles: 5 });
    expect((await crm("get", "/invoices")).body.invoices[0]).toMatchObject({ clientName: "Alpha Buses", clientEmail: "a@x.com", amount: 1180, gst: 180 });
    const t = await CreditTopup.create({ organization, packId: "p", credits: 1000, price: 1000, gst: 180, total: 1180, orderId: "o1", paymentId: "pay1", status: "paid", invoiceNumber: "WA-1", paidAt: new Date() });
    expect((await crm("get", "/credit-bills")).body.bills[0].company.name).toBe("Alpha Buses");
    expect((await crm("get", `/credit-bills/${t.id}/html`)).body.html).toContain("NestTransport");
  });

  it("manages offer codes the checkout accepts", async () => {
    expect((await crm("post", "/offers", { code: "x y", discountType: "percent_off", percentOff: 10 })).status).toBe(400);
    expect((await crm("post", "/offers", { code: "NOVALUE", discountType: "percent_off" })).status).toBe(400);
    const o = (await crm("post", "/offers", { code: "flat50", discountType: "flat_rate", flatRate: 50 })).body.data;
    expect(o).toMatchObject({ code: "FLAT50", flatRate: 50 });
    const token = (await request(app).post("/api/v1/auth/register").send({ organizationName: "Gamma", name: "Gita", email: "g@x.com", password: "password123" })).body.data.accessToken;
    const quote = () => as(token, "post", "/subscription/quote", { vehicles: 2, tier: "basic", offerCode: "FLAT50" });
    expect((await quote()).body.data.rate).toBe(5000); // paise
    expect((await crm("patch", `/offers/${o._id}`, { isActive: false })).status).toBe(200);
    expect((await quote()).status).toBe(400);
    expect((await crm("delete", `/offers/${o._id}`)).status).toBe(200);
  });

  it("carries a support ticket both ways and keeps organizations apart", async () => {
    login = (await request(app).post("/api/v1/auth/login").send({ email: "g@x.com", password: "password123" })).body.data;
    const t = (await as(login.accessToken, "post", "/support", { subject: "Map", description: "Not loading", issueType: "tracking" })).body.data;
    expect(t.ticketNumber).toMatch(/^NT-/);
    const reply = await request(app).post(`/api/support/webhook/${t._id}`).set("x-api-key", "crm-key").send({ message: "Fixed", status: "resolved", senderName: "Support" });
    expect(reply.body.data.status).toBe("resolved");
    const [mine] = (await as(login.accessToken, "get", "/support")).body.data;
    expect(mine.replies[0]).toMatchObject({ source: "platform", message: "Fixed" });
    expect((await as(login.accessToken, "post", `/support/${t._id}/reply`, { message: "Still broken" })).body.data.status).toBe("in_progress");
    expect((await as(login.accessToken, "get", "/notifications/unread-count")).body.data).toBeTruthy();

    const other = (await request(app).post("/api/v1/auth/register").send({ organizationName: "Delta", name: "Dev", email: "z@x.com", password: "password123" })).body.data.accessToken;
    expect((await as(other, "get", "/support")).body.data).toEqual([]);
    expect((await as(other, "post", `/support/${t._id}/reply`, { message: "hi" })).status).toBe(404);
  });
});
