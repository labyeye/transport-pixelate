import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../app.js";
import { Driver } from "../models/Driver.js";
import { DutySession } from "../models/DutySession.js";
import { Notification } from "../models/Notification.js";
import { User } from "../models/User.js";
import { closeForgottenDuty } from "../modules/tracking/duty.service.js";
import { ewayReminders } from "../modules/notifications/jobs.js";
import { estimateValidUpto, taxTotals, validGstin } from "../utils/eway.js";
import { analyse } from "../utils/trackMath.js";

const app = createApp(["http://localhost"]);
const API = "/api/v1";
const GST = "27AAPFU0939F1ZV"; // published sample with a correct check character
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
let mongod, n = 0;

const as = (t) => ({
  get: (u) => request(app).get(API + u).set("Authorization", `Bearer ${t}`),
  post: (u, b = {}) => request(app).post(API + u).set("Authorization", `Bearer ${t}`).send(b),
  put: (u, b) => request(app).put(API + u).set("Authorization", `Bearer ${t}`).send(b),
  del: (u) => request(app).delete(API + u).set("Authorization", `Bearer ${t}`),
  photo: (u, buf = PNG, f = {}) => {
    const q = request(app).post(API + u).set("Authorization", `Bearer ${t}`);
    for (const [k, v] of Object.entries(f)) q.field(k, v);
    return buf ? q.attach("photo", buf, "a.png") : q;
  },
});
const login = async (email) =>
  (await request(app).post(`${API}/auth/login`).send({ email, password: "password123" })).body.data.accessToken;

async function setup() {
  const k = ++n;
  const reg = (
    await request(app).post(`${API}/auth/register`).send({
      organizationName: `Goods ${k}`, name: "Owner", email: `gd${k}@x.com`, password: "password123", gstNumber: GST,
    })
  ).body.data;
  const owner = as(reg.accessToken);
  const org = reg.user.organization;
  const vehicle = (await owner.post("/vehicles", { registrationNumber: `MH14GD${1000 + k}`, capacity: 2 })).body.data;
  const driver = (
    await owner.post("/drivers", {
      name: "Ramesh Kumar", phone: "+919800000001", licence: { number: `DL-${k}`, expiryDate: "2031-01-01" },
    })
  ).body.data;
  const u = await User.create({
    organization: org, name: "Ramesh Kumar", email: `drv${k}@x.com`, role: "driver", onboarded: true,
    password: (await User.findOne({ email: `gd${k}@x.com` }).select("+password")).password,
  });
  await Driver.updateOne({ _id: driver._id }, { user: u._id });
  await owner.post(`/vehicles/${vehicle._id}/assign-driver`, { driverId: driver._id });
  return { owner, org, vehicle, driver, crew: as(await login(`drv${k}@x.com`)) };
}
const lr = (w, over = {}) => ({
  date: new Date().toISOString(),
  consignor: { name: "Acme Steel", gstin: GST, address: "Plot 4 <b>", place: "Pune", pincode: "411001", stateCode: 27 },
  consignee: { name: "Ravi Traders", place: "Surat", pincode: "395003", stateCode: 24 },
  items: [{ name: "Steel rods", hsn: "7214", quantity: 10, unit: "MTS", taxableAmount: 100000, gstRate: 18 }],
  distanceKm: 410,
  invoice: { number: "INV-9", date: new Date().toISOString() },
  vehicle: w.vehicle._id,
  driver: w.driver._id,
  freight: { amount: 20000, advance: 5000 },
  ...over,
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

describe("e-way bill rules", () => {
  it("checks the GSTIN check character", () => {
    expect(validGstin(GST)).toBe(true);
    expect(validGstin("27AAPFU0939F1ZW")).toBe(false);
  });
  it("counts one day per 200 km (20 km over-dimensional), first day to the next midnight IST", () => {
    const at = "2026-03-14T06:00:00+05:30";
    expect(estimateValidUpto(at, 200).toISOString()).toBe(new Date("2026-03-15T23:59:00+05:30").toISOString());
    expect(estimateValidUpto(at, 201).toISOString()).toBe(new Date("2026-03-16T23:59:00+05:30").toISOString());
    expect(estimateValidUpto(at, 41, true).toISOString()).toBe(new Date("2026-03-17T23:59:00+05:30").toISOString());
  });
  it("uses CGST+SGST inside a state and IGST across states", () => {
    const items = [{ taxableAmount: 1000, gstRate: 18 }];
    expect(taxTotals({ items, consignor: { stateCode: 27 }, consignee: { stateCode: 27 } })).toMatchObject({ cgst: 90, sgst: 90, igst: 0, total: 1180 });
    expect(taxTotals({ items, consignor: { stateCode: 27 }, consignee: { stateCode: 24 } })).toMatchObject({ cgst: 0, igst: 180, total: 1180 });
  });
});

describe("consignments", () => {
  it("runs booking → e-way bill → dispatch → delivery by the driver", async () => {
    const w = await setup();
    const made = await w.owner.post("/consignments", lr(w));
    expect(made.status).toBe(201);
    const c = made.body.data;
    expect(c).toMatchObject({ lrNumber: "LR-00001", ewayState: "missing" });
    expect(c.totals.total).toBe(118000);

    // Above ₹50,000 it can't leave silently without an e-way bill.
    const early = await w.owner.post(`/consignments/${c._id}/dispatch`);
    expect(early.status).toBe(409);
    expect(early.body.errors.code).toBe("EWAY_MISSING");
    expect((await w.owner.get("/consignments?eway=missing")).body.data).toHaveLength(1);

    const file = await w.owner.post("/consignments/eway-file", { ids: [c._id] });
    expect(file.status).toBe(200);
    expect(file.body.billLists[0]).toMatchObject({
      userGstin: GST, transporterId: GST, docType: "INV", docNo: "INV-9", fromPincode: 411001, toGstin: "URP",
      actualToStateCode: 24, igstValue: 18000, cgstValue: 0, totInvValue: 118000, transMode: 1, transDistance: 410,
      vehicleNo: w.vehicle.registrationNumber, vehicleType: "R", fromAddr1: "Plot 4 b",
    });
    expect(file.body.billLists[0].itemList[0]).toMatchObject({ hsnCode: "7214", igstRate: 18, qtyUnit: "MTS" });

    const now = new Date();
    expect((await w.owner.post(`/consignments/${c._id}/eway`, { number: "123", generatedAt: now })).status).toBe(400);
    const e = await w.owner.post(`/consignments/${c._id}/eway`, { number: "1234 5678 9012", generatedAt: now });
    expect(e.body.data).toMatchObject({ ewayState: "valid", ewayVehicleMismatch: false });
    expect(e.body.data.eway).toMatchObject({ number: "123456789012", estimated: true });

    // The bill's value is fixed while the bill is active.
    expect((await w.owner.put(`/consignments/${c._id}`, lr(w, { otherCharges: 5 }))).status).toBe(409);
    expect((await w.owner.post(`/consignments/${c._id}/cancel`, { reason: "mistake" })).status).toBe(409);

    expect((await w.crew.post(`/driver/consignments/${c._id}/deliver`, { receivedBy: "Ravi" })).status).toBe(409);
    expect((await w.owner.post(`/consignments/${c._id}/dispatch`)).body.data.status).toBe("in_transit");

    // Changing the truck flags that Part B on the portal is out of date.
    const v2 = (await w.owner.post("/vehicles", { registrationNumber: `22BH${1000 + n}AA`, capacity: 2 })).body.data;
    const moved = await w.owner.put(`/consignments/${c._id}`, lr(w, { vehicle: v2._id }));
    expect(moved.body.data.ewayVehicleMismatch).toBe(true);
    const partB = await w.owner.post(`/consignments/${c._id}/eway/vehicle-file`, { place: "Vapi", stateCode: 24, reason: 1 });
    expect(partB.body.vehicleUpdts[0]).toMatchObject({ ewbno: 123456789012, vehicleNo: v2.registrationNumber, reason: 1 });
    expect((await w.owner.post(`/consignments/${c._id}/eway/vehicle`)).body.data.ewayVehicleMismatch).toBe(false);

    const mine = (await w.crew.get("/driver/consignments")).body.data;
    expect(mine).toHaveLength(1);
    expect(mine[0].freight).toBeUndefined(); // office information
    expect((await w.crew.get("/consignments")).status).toBe(403);
    const done = await w.crew.photo(`/driver/consignments/${c._id}/deliver`, PNG, { receivedBy: "Ravi" });
    expect(done.body.data).toMatchObject({ status: "delivered", ewayState: "closed" });
    expect(JSON.stringify(done.body)).not.toContain("storageKey");
    expect((await w.owner.get(`/consignments/${c._id}/delivery-photo`)).headers["content-type"]).toBe("image/png");
  });

  it("is invisible to other organizations and refuses their vehicles", async () => {
    const [a, b] = [await setup(), await setup()];
    const c = (await a.owner.post("/consignments", lr(a))).body.data;
    expect((await b.owner.get(`/consignments/${c._id}`)).status).toBe(404);
    expect((await b.owner.post("/consignments/eway-file", { ids: [c._id] })).status).toBe(404);
    expect((await b.owner.post("/consignments", lr(a))).status).toBe(404);
  });

  it("names what is missing before the portal file is made", async () => {
    const w = await setup();
    const c = (await w.owner.post("/consignments", lr(w, { distanceKm: null, invoice: {} }))).body.data;
    const f = await w.owner.post("/consignments/eway-file", { ids: [c._id] });
    expect(f.status).toBe(400);
    expect(f.body.errors.problems[0].issues.join()).toMatch(/Invoice.*Distance/);
  });

  it("warns once per stage while goods on the road run out of validity, and again after an extension", async () => {
    const w = await setup();
    const c = (await w.owner.post("/consignments", lr(w))).body.data;
    const until = new Date(Date.now() + 5 * 3600_000);
    await w.owner.post(`/consignments/${c._id}/eway`, { number: "999988887777", generatedAt: new Date(Date.now() - 3600_000), validUpto: until });
    await w.owner.post(`/consignments/${c._id}/dispatch`);
    const sent = () => Notification.countDocuments({ organization: w.org, event: "eway_expiring" });
    await ewayReminders(w.org, "Asia/Kolkata");
    await ewayReminders(w.org, "Asia/Kolkata");
    expect(await sent()).toBe(1);
    expect((await w.owner.post(`/consignments/${c._id}/eway/extend`, { validUpto: new Date(+until - 1), reason: "traffic" })).status).toBe(400);
    await w.owner.post(`/consignments/${c._id}/eway/extend`, { validUpto: new Date(+until + 3600_000), reason: "traffic" });
    await ewayReminders(w.org, "Asia/Kolkata");
    expect(await sent()).toBe(2);
  });
});

describe("driver profile and photos", () => {
  it("keeps identity and bank details encrypted and away from dispatchers", async () => {
    const w = await setup();
    const path = `/drivers/${w.driver._id}`;
    const body = { aadhaar: "2345 6789 0123", pan: "abcde1234f", bankAccount: "001234567890", ifsc: "HDFC0001234", salaryType: "monthly", salaryAmount: 22000 };
    expect((await w.owner.put(`${path}/private`, { ...body, pan: "nope" })).status).toBe(400);
    expect((await w.owner.put(`${path}/private`, body)).status).toBe(200);
    expect((await w.owner.get(`${path}/private`)).body.data).toMatchObject({ aadhaar: "234567890123", pan: "ABCDE1234F", salaryAmount: 22000 });
    const raw = await Driver.findById(w.driver._id).select("+private").lean();
    expect(raw.private.aadhaar).toMatch(/^enc:v1:/);
    expect((await w.owner.get(path)).body.data.private).toBeUndefined();
    expect((await w.owner.get("/drivers")).body.data[0].private).toBeUndefined();
    await User.updateOne({ organization: w.org, role: "driver" }, { role: "dispatcher" });
    expect((await w.crew.get(path)).status).toBe(200);
    expect((await w.crew.get(`${path}/private`)).status).toBe(403);
  });

  it("clears an optional date instead of saving 1970", async () => {
    const w = await setup();
    const base = { name: "Ramesh Kumar", phone: "+919800000001", licence: { number: "DL-Z", expiryDate: "2031-01-01" } };
    await w.owner.put(`/drivers/${w.driver._id}`, { ...base, medicalExpiry: "2027-01-01", bloodGroup: "O+" });
    const d = (await w.owner.put(`/drivers/${w.driver._id}`, { ...base, medicalExpiry: null, bloodGroup: null })).body.data;
    expect([d.medicalExpiry, d.bloodGroup]).toEqual([null, null]);
    await w.owner.put(`/vehicles/${w.vehicle._id}`, { documents: { permit: { expiryDate: "2027-01-01" } } });
    const v = (await w.owner.put(`/vehicles/${w.vehicle._id}`, { documents: { permit: { expiryDate: null } } })).body.data;
    expect(v.documents.permit?.expiryDate).toBeUndefined();
  });

  it("stores photos privately, picks a cover and accepts pictures only", async () => {
    const w = await setup();
    const p = `/vehicles/${w.vehicle._id}/photos`;
    expect((await w.owner.photo(p, Buffer.from("%PDF-1.7 not a picture"))).status).toBe(400);
    await w.owner.photo(p, PNG, { label: "front" });
    const list = (await w.owner.photo(p, PNG, { label: "back" })).body.data;
    expect(list.map((x) => x.label)).toEqual(["front", "back"]);
    expect(JSON.stringify(list)).not.toContain("storageKey");
    const cover = (await w.owner.post(`${p}/${list[1]._id}/cover`)).body.data;
    expect(cover[0].label).toBe("back");
    expect((await w.owner.get(`${p}/${list[0]._id}`)).status).toBe(200); // still readable after reordering
    expect((await request(app).get(`${API}${p}/${list[0]._id}`)).status).toBe(401);
    const other = await setup();
    expect((await other.owner.get(`${p}/${list[0]._id}`)).status).toBe(404);
    expect((await w.owner.del(`${p}/${list[0]._id}`)).body.data).toHaveLength(1);
    await w.owner.photo(`/drivers/${w.driver._id}/photo`);
    expect((await w.owner.get(`/drivers/${w.driver._id}/photo`)).headers["content-type"]).toBe("image/png");
  });
});

describe("duty and driver tracking", () => {
  const fix = (minAgo, lat, lng = 73.85) => ({ lat, lng, timestamp: new Date(Date.now() - minAgo * 60_000).toISOString(), accuracyM: 8 });

  it("accepts location only while on duty, and measures the day", async () => {
    const w = await setup();
    expect((await w.crew.post("/tracking/mobile/ping", { pings: [fix(0, 18.5)] })).status).toBe(403);
    const start = await w.crew.post("/driver/duty/start");
    expect(start.body.data.tracking).toBe(true);
    await w.crew.post("/driver/duty/start"); // second tap
    expect(await DutySession.countDocuments({ driver: w.driver._id })).toBe(1);
    await DutySession.updateOne({ driver: w.driver._id }, { startedAt: new Date(Date.now() - 30 * 60_000) });

    const token = (await w.crew.post("/tracking/mobile/token")).body.data.token;
    const native = (t, pings) => request(app).post(`${API}/tracking/native/ping`).set("Authorization", `Bearer ${t}`).send({ pings });
    // ~1.1 km a minute for 5 minutes, then standing for 6
    const drive = [0, 1, 2, 3, 4, 5].map((i) => fix(20 - i, 18.5 + i * 0.01));
    const stand = [1, 2, 3, 4, 5, 6].map((i) => fix(15 - i, 18.55));
    const sent = await native(token, [fix(120, 18.4), ...drive, ...stand]);
    expect(sent.body.data).toMatchObject({ accepted: 12, active: true });
    expect(sent.body.data.rejected).toHaveLength(1); // from before duty began

    // The location token opens nothing else, and a normal token can't be used in its place.
    expect((await as(token).get("/auth/me")).status).toBe(401);
    expect((await native("x", drive)).status).toBe(401);

    const day = (await w.owner.get(`/tracking/drivers/${w.driver._id}/day`)).body.data;
    expect(day.events.map((e) => e.type)).toEqual(["move", "stop"]);
    expect(day.km).toBeGreaterThan(5);
    const board = (await w.owner.get("/tracking/drivers")).body.data;
    expect(board[0]).toMatchObject({ position: { vehicle: w.vehicle.registrationNumber } });
    expect(board[0].onDutySince).toBeTruthy();
    expect((await w.crew.get("/tracking/drivers")).status).toBe(403);

    const end = (await w.crew.post("/driver/duty/end")).body.data;
    expect(end.km).toBeGreaterThan(5);
    const late = await native(token, [fix(0, 18.7)].map((p) => ({ ...p, timestamp: new Date(Date.now() + 30_000).toISOString() })));
    expect(late.body.data).toMatchObject({ accepted: 0, active: false });
    const month = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7);
    expect((await w.owner.get(`/drivers/${w.driver._id}/duty?month=${month}`)).body.totals.days).toBe(1);

    await User.updateOne({ organization: w.org, role: "driver" }, { $inc: { tokenVersion: 1 } });
    expect((await native(token, drive)).status).toBe(401); // signed out everywhere
  });

  it("closes a forgotten duty at the last known fix", async () => {
    const w = await setup();
    await w.crew.post("/driver/duty/start");
    await DutySession.updateOne({ driver: w.driver._id }, { startedAt: new Date(Date.now() - 20 * 3600_000) });
    await w.crew.post("/tracking/mobile/ping", { pings: [fix(19 * 60, 18.5)] });
    await closeForgottenDuty();
    const s = await DutySession.findOne({ driver: w.driver._id });
    expect(s.endedBy).toBe("auto");
    expect(Math.round((s.endedAt - s.startedAt) / 3600_000)).toBe(1);
  });

  it("does not count GPS wobble as distance", () => {
    const t = Date.now();
    const pts = Array.from({ length: 60 }, (_, i) => ({ lat: 18.5 + (i % 2) * 0.00005, lng: 73.8, recordedAt: new Date(t + i * 60_000) }));
    expect(analyse(pts)).toMatchObject({ km: 0, idleMinutes: 59 });
  });
});
