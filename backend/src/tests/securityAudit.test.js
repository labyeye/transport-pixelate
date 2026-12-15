import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../app.js";
import { User } from "../models/User.js";
import { __setFetch, totpAt } from "../modules/auth/otp.service.js";

let mongod;
const app = createApp(["http://localhost"]);
const auth = (t) => ({ Authorization: `Bearer ${t}` });
let n = 0;

async function setupOrg(label) {
  const email = `${label}${++n}@org.test`;
  const reg = (
    await request(app)
      .post("/api/v1/auth/register")
      .send({
        organizationName: `Org ${label} ${n}`,
        name: `Owner ${label}`,
        email,
        password: "password123",
        phone: `+919876500${String(100 + n).slice(-3)}`,
      })
  ).body.data;
  const t = reg.accessToken;
  const post = (u, b) => request(app).post(u).set(auth(t)).send(b);
  const route = (
    await post("/api/v1/routes", {
      name: `Route ${label}`,
      code: `R-${n}`,
      operatingDays: [0, 1, 2, 3, 4, 5, 6],
      stops: [
        { name: "Start", lat: 1, lng: 1 },
        { name: "End", lat: 2, lng: 2 },
      ],
    })
  ).body.data;
  await request(app)
    .patch(`/api/v1/routes/${route._id}/active`)
    .set(auth(t))
    .send({ active: true });
  const vehicle = (
    await post("/api/v1/vehicles", {
      registrationNumber: `MH12XX${1000 + n}`,
      capacity: 25,
    })
  ).body.data;
  const driver = (
    await post("/api/v1/drivers", {
      name: `Driver ${label}`,
      phone: "9876543210",
      licence: { number: `LIC-${n}`, expiryDate: "2035-01-01" },
    })
  ).body.data;
  const passenger = (
    await post("/api/v1/passengers", {
      name: `Kid ${label}`,
      identifier: `KID-${n}`,
      guardian: { name: "Parent", phone: "9111111111" },
    })
  ).body.data;
  await post(`/api/v1/passengers/${passenger._id}/assignments`, {
    route: route._id,
    pickupStop: "Start",
    dropStop: "End",
  });
  const trip = (
    await post("/api/v1/trips", {
      route: route._id,
      scheduledDate: "2030-05-01",
      departureTime: "08:00",
      durationMin: 60,
      vehicle: vehicle._id,
      driver: driver._id,
    })
  ).body.data;
  await post(`/api/v1/trips/${trip._id}/transition`, { to: "ready" });
  await post(`/api/v1/trips/${trip._id}/transition`, { to: "in_progress" });
  return { reg, t, route, vehicle, driver, passenger, trip };
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
});
afterAll(async () => {
  __setFetch(null);
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(() => {
  __setFetch(null);
});

describe("Phase 1 security audit fixes", () => {
  it("SEC-04: rejects cross-tenant route/vehicle/driver/attendant on trip schedules", async () => {
    const a = await setupOrg("sec04a");
    const b = await setupOrg("sec04b");

    const badVehicle = await request(app)
      .post("/api/v1/trip-schedules")
      .set(auth(a.t))
      .send({
        name: "Cross vehicle",
        route: a.route._id,
        daysOfWeek: [1, 2, 3],
        startDate: "2030-05-01",
        departureTime: "07:00",
        durationMin: 45,
        vehicle: b.vehicle._id,
      });
    expect(badVehicle.status).toBe(404);

    const badDriver = await request(app)
      .post("/api/v1/trip-schedules")
      .set(auth(a.t))
      .send({
        name: "Cross driver",
        route: a.route._id,
        daysOfWeek: [1],
        startDate: "2030-05-01",
        departureTime: "07:00",
        durationMin: 45,
        driver: b.driver._id,
      });
    expect(badDriver.status).toBe(404);

    const badAttendant = await request(app)
      .post("/api/v1/trip-schedules")
      .set(auth(a.t))
      .send({
        name: "Cross attendant",
        route: a.route._id,
        daysOfWeek: [1],
        startDate: "2030-05-01",
        departureTime: "07:00",
        durationMin: 45,
        attendant: b.driver._id,
      });
    expect(badAttendant.status).toBe(404);
  });

  it("SEC-05: rejects foreign passenger ids on non-passenger trip events (e.g. note)", async () => {
    const a = await setupOrg("sec05a");
    const b = await setupOrg("sec05b");

    const res = await request(app)
      .post(`/api/v1/trips/${a.trip._id}/events`)
      .set(auth(a.t))
      .send({
        type: "note",
        passenger: b.passenger._id,
        notes: "Probing foreign child",
      });
    expect(res.status).toBe(404);
  });

  it("SEC-01 & SEC-02 & SEC-03: enforces 2FA and lockout on OTP login, clears phoneVerified on phone change, blocks admin editing owner", async () => {
    const a = await setupOrg("sec01");
    let sentOtp = null;
    process.env.WHATSAPP_PLATFORM_ACCESS_TOKEN = "test-wa";
    process.env.WHATSAPP_PLATFORM_PHONE_NUMBER_ID = "12345";
    __setFetch(async (_url, opts) => {
      const body = JSON.parse(opts.body);
      sentOtp = body.template.components[0].parameters[0].text;
      return { ok: true, json: async () => ({ messages: [{ id: "wamid.1" }] }) };
    });

    // Verify owner phone first
    await request(app).post("/api/v1/auth/phone/send-otp").set(auth(a.t));
    expect(sentOtp).toMatch(/^\d{6}$/);
    const vRes = await request(app)
      .post("/api/v1/auth/phone/verify-otp")
      .set(auth(a.t))
      .send({ otp: sentOtp });
    expect(vRes.body.data.phoneVerified).toBe(true);

    // Enable 2FA TOTP on owner
    const setup2fa = await request(app).post("/api/v1/auth/2fa/totp/setup").set(auth(a.t));
    const secret = setup2fa.body.data.secret;
    const verify2fa = await request(app)
      .post("/api/v1/auth/2fa/totp/verify")
      .set(auth(a.t))
      .send({ code: totpAt(secret) });
    expect(verify2fa.body.data.totpEnabled).toBe(true);

    // SEC-01: OTP login must return requires2FA and NO tokens until 2FA verifies
    const phone = a.reg.user.phone;
    await request(app).post("/api/v1/auth/login/otp/send").send({ phone });
    const otpVerify = await request(app)
      .post("/api/v1/auth/login/otp/verify")
      .send({ phone, otp: sentOtp });
    expect(otpVerify.status).toBe(200);
    expect(otpVerify.body.data.requires2FA).toBe(true);
    expect(otpVerify.body.data.accessToken).toBeUndefined();
    expect(otpVerify.body.data.tempToken).toBeTruthy();

    // SEC-01: Locked account must fail OTP login
    await User.updateOne({ _id: a.reg.user.id }, { lockedUntil: new Date(Date.now() + 600000) });
    await request(app).post("/api/v1/auth/login/otp/send").send({ phone });
    const lockedVerify = await request(app)
      .post("/api/v1/auth/login/otp/verify")
      .send({ phone, otp: sentOtp });
    expect(lockedVerify.status).toBe(401);
    await User.updateOne({ _id: a.reg.user.id }, { $unset: { lockedUntil: 1 } });

    // SEC-03: Changing phone via /notifications/preferences clears phoneVerified
    const prefRes = await request(app)
      .put("/api/v1/notifications/preferences")
      .set(auth(a.t))
      .send({ phone: "+919876599999" });
    expect(prefRes.status).toBe(200);
    expect(prefRes.body.data.phoneVerified).toBe(false);

    // SEC-02: Create an admin user and confirm admin cannot edit owner phone
    const adminCreate = await request(app)
      .post("/api/v1/users")
      .set(auth(a.t))
      .send({ name: "Sub Admin", email: `admin${++n}@org.test`, role: "admin" });
    expect(adminCreate.status).toBe(201);
    const adminResetTok = /token=([a-f\d]{64})/.exec(adminCreate.body.invite.link)[1];
    await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ token: adminResetTok, password: "password123" });
    const adminLogin = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: adminCreate.body.data.email, password: "password123" });
    const adminTok = adminLogin.body.data.accessToken;

    const editOwner = await request(app)
      .put(`/api/v1/users/${a.reg.user.id}`)
      .set(auth(adminTok))
      .send({ phone: "+919876588888" });
    expect(editOwner.status).toBe(403);
  });

  it("SEC-06: driver cannot list org passengers, only own assigned trip manifest", async () => {
    const a = await setupOrg("sec06");
    // Link a driver login
    const uRes = await request(app)
      .post("/api/v1/users")
      .set(auth(a.t))
      .send({
        name: "Driver User",
        email: `drv${++n}@org.test`,
        role: "driver",
        driver: a.driver._id,
      });
    const drvTokHash = /token=([a-f\d]{64})/.exec(uRes.body.invite.link)[1];
    await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ token: drvTokHash, password: "password123" });
    const drvTok = (
      await request(app)
        .post("/api/v1/auth/login")
        .send({ email: uRes.body.data.email, password: "password123" })
    ).body.data.accessToken;

    // Driver CANNOT list all org passengers
    const allPassengers = await request(app).get("/api/v1/passengers").set(auth(drvTok));
    expect(allPassengers.status).toBe(403);

    // Driver CAN access own assigned trip manifest
    const ownManifest = await request(app)
      .get(`/api/v1/trips/${a.trip._id}/manifest`)
      .set(auth(drvTok));
    expect(ownManifest.status).toBe(200);
    expect(ownManifest.body.data.passengers).toHaveLength(1);
  });
});
