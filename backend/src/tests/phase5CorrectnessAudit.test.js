import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../app.js";
import { User } from "../models/User.js";
import { Driver } from "../models/Driver.js";
import { Vehicle } from "../models/Vehicle.js";
import { Trip } from "../models/Trip.js";
import { DeliveryAttempt } from "../models/DeliveryAttempt.js";
import { retryDue } from "../modules/notifications/notify.service.js";
import { totpAt } from "../modules/auth/otp.service.js";
import { missedTrips } from "../modules/notifications/jobs.js";

let mongod;
const app = createApp(["http://localhost"]);
const auth = (t) => ({ Authorization: `Bearer ${t}` });
let n = 0;

async function setupWorld(label) {
  const reg = (
    await request(app)
      .post("/api/v1/auth/register")
      .send({
        organizationName: `Org ${label} ${++n}`,
        name: "Owner",
        email: `${label}${n}@p5.test`,
        password: "password123",
      })
  ).body.data;
  const org = reg.user.organization;
  const t = reg.accessToken;
  const post = (u, b, tok = t) => request(app).post(u).set(auth(tok)).send(b);
  const put = (u, b, tok = t) => request(app).put(u).set(auth(tok)).send(b);
  const route = (
    await post("/api/v1/routes", {
      name: "Route 5",
      code: `R5-${n}`,
      operatingDays: [0, 1, 2, 3, 4, 5, 6],
      stops: [
        { name: "Gate", lat: 19.0, lng: 72.8 },
        { name: "School", lat: 19.1, lng: 72.9 },
      ],
    })
  ).body.data;
  await request(app)
    .patch(`/api/v1/routes/${route._id}/active`)
    .set(auth(t))
    .send({ active: true });
  return { reg, org, t, post, put, route };
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

describe("Phase 5 correctness and reliability fixes", () => {
  it("BL-03 & BL-10: enforces seating capacity and preserves passenger assignments when renaming a stop", async () => {
    const w = await setupWorld("bl03_10");
    const v = (
      await w.post("/api/v1/vehicles", {
        registrationNumber: `MH12CP${1000 + n}`,
        capacity: 1,
      })
    ).body.data;
    const d = (
      await w.post("/api/v1/drivers", {
        name: "Cap Driver",
        phone: "9876543210",
        licence: { number: `DLC-${n}`, expiryDate: "2035-01-01" },
      })
    ).body.data;
    await w.post(`/api/v1/routes/${w.route._id}/duplicate`, { code: `X-${n}` });
    await w.post("/api/v1/trips", {
      route: w.route._id,
      scheduledDate: "2030-07-10",
      departureTime: "08:00",
      durationMin: 60,
      vehicle: v._id,
      driver: d._id,
    });

    const k1 = (await w.post("/api/v1/passengers", { name: "Kid 1" })).body.data;
    const k2 = (await w.post("/api/v1/passengers", { name: "Kid 2" })).body.data;

    const a1 = await w.post(`/api/v1/passengers/${k1._id}/assignments`, {
      route: w.route._id,
      pickupStop: "Gate",
      dropStop: "School",
    });
    expect(a1.status).toBe(201);
    expect(a1.body.data.pickupStopId).toBe(w.route.stops[0]._id);

    // Second rider exceeds capacity 1
    const a2 = await w.post(`/api/v1/passengers/${k2._id}/assignments`, {
      route: w.route._id,
      pickupStop: "Gate",
      dropStop: "School",
    });
    expect(a2.status).toBe(409);

    // Rename "Gate" -> "Main Gate" preserving stop _id
    const updRoute = await w.put(`/api/v1/routes/${w.route._id}`, {
      name: w.route.name,
      code: w.route.code,
      operatingDays: [0, 1, 2, 3, 4, 5, 6],
      stops: [
        { _id: w.route.stops[0]._id, name: "Main Gate", lat: 19.0, lng: 72.8 },
        { _id: w.route.stops[1]._id, name: "School", lat: 19.1, lng: 72.9 },
      ],
    });
    expect(updRoute.status).toBe(200);
    const listP = await request(app).get("/api/v1/passengers").set(auth(w.t));
    const found = listP.body.data.find((p) => p._id === k1._id);
    expect(found.assignments[0].pickupStop).toBe("Main Gate");
  });

  it("BL-11 & BL-12: assign-driver is atomic, never overwrites maintenance/on_trip, and blocks archiving with future trips", async () => {
    const w = await setupWorld("bl11_12");
    const v = (
      await w.post("/api/v1/vehicles", {
        registrationNumber: `MH12LK${1000 + n}`,
        capacity: 15,
      })
    ).body.data;
    const d = (
      await w.post("/api/v1/drivers", {
        name: "Link Driver",
        phone: "9876543210",
        licence: { number: `DLL-${n}`, expiryDate: "2035-01-01" },
      })
    ).body.data;

    await w.post("/api/v1/trips", {
      route: w.route._id,
      scheduledDate: "2030-07-12",
      departureTime: "08:00",
      durationMin: 60,
      vehicle: v._id,
      driver: d._id,
    });

    // Archive blocked due to scheduled trip
    const archV = await request(app).delete(`/api/v1/vehicles/${v._id}`).set(auth(w.t));
    expect(archV.status).toBe(409);
    const archD = await request(app).delete(`/api/v1/drivers/${d._id}`).set(auth(w.t));
    expect(archD.status).toBe(409);

    // Failed assign-driver (vehicle in maintenance) leaves driver untouched
    await Vehicle.updateOne({ _id: v._id }, { status: "maintenance" });
    const badAssign = await w.post(`/api/v1/vehicles/${v._id}/assign-driver`, {
      driverId: d._id,
    });
    expect(badAssign.status).toBe(409);
    expect((await Driver.findById(d._id)).assignedVehicle).toBeNull();
  });

  it("BL-16 & MOB-05: freezes manifest at trip start and accepts offline buffered pings after trip completion", async () => {
    const w = await setupWorld("bl16_mob05");
    const v = (
      await w.post("/api/v1/vehicles", {
        registrationNumber: `MH12MS${1000 + n}`,
        capacity: 20,
      })
    ).body.data;
    const d = (
      await w.post("/api/v1/drivers", {
        name: "Snap Driver",
        phone: "9876543210",
        licence: { number: `DLS-${n}`, expiryDate: "2035-01-01" },
      })
    ).body.data;
    const drvUser = await User.create({
      organization: w.org,
      name: "Snap Driver",
      email: `snapdrv${n}@p5.test`,
      password: await bcrypt.hash("password123", 4),
      role: "driver",
    });
    await Driver.updateOne({ _id: d._id }, { user: drvUser._id });
    const drvTok = (
      await request(app)
        .post("/api/v1/auth/login")
        .send({ email: drvUser.email, password: "password123" })
    ).body.data.accessToken;

    const k = (await w.post("/api/v1/passengers", { name: "Snap Kid" })).body.data;
    const asg = (
      await w.post(`/api/v1/passengers/${k._id}/assignments`, {
        route: w.route._id,
        pickupStop: "Gate",
        dropStop: "School",
      })
    ).body.data;

    const trip = (
      await w.post("/api/v1/trips", {
        route: w.route._id,
        scheduledDate: "2030-07-15",
        departureTime: "08:00",
        durationMin: 60,
        vehicle: v._id,
        driver: d._id,
      })
    ).body.data;
    await w.post(`/api/v1/trips/${trip._id}/transition`, { to: "ready" });
    await w.post(`/api/v1/trips/${trip._id}/transition`, { to: "in_progress" });

    // Remove assignment AFTER trip started
    await request(app)
      .delete(`/api/v1/passengers/${k._id}/assignments/${asg._id}`)
      .set(auth(w.t));
    const manifest = await request(app)
      .get(`/api/v1/trips/${trip._id}/manifest`)
      .set(auth(w.t));
    expect(manifest.body.data.passengers).toHaveLength(1);
    expect(manifest.body.data.passengers[0].passenger.name).toBe("Snap Kid");

    // Record buffered ping timestamped inside the live trip, then complete the trip FIRST
    await Trip.updateOne({ _id: trip._id }, { actualStart: new Date(Date.now() - 60_000) });
    const pingTime = new Date(Date.now() - 10_000).toISOString();
    await w.post(`/api/v1/trips/${trip._id}/transition`, { to: "completed" });

    // Now upload buffered ping after completion: succeeds via timestamp window match!
    const flushRes = await w.post(
      "/api/v1/tracking/mobile/ping",
      { pings: [{ lat: 19.05, lng: 72.85, timestamp: pingTime }] },
      drvTok,
    );
    expect(flushRes.status).toBe(200);
    expect(flushRes.body.data.accepted).toBe(1);
  });

  it("SEC-09, SEC-10, SEC-08, BL-14 & API-02: encrypted TOTP, uniform login errors, cookie refresh, missed-trip job & atomic delivery claim", async () => {
    const w = await setupWorld("sec09");

    // SEC-09: TOTP secret is encrypted in DB but still verifies codes
    const setup = await request(app).post("/api/v1/auth/2fa/totp/setup").set(auth(w.t));
    const secret = setup.body.data.secret;
    const rawUser = await User.findById(w.reg.user.id).select("+totpSecret").lean();
    expect(rawUser.totpSecret).toMatch(/^enc:v1:/);
    expect(rawUser.totpSecret).not.toBe(secret);
    const v2fa = await request(app)
      .post("/api/v1/auth/2fa/totp/verify")
      .set(auth(w.t))
      .send({ code: totpAt(secret) });
    expect(v2fa.status).toBe(200);

    // SEC-08: Refresh works via HttpOnly cookie + X-Requested-With
    const cookieLogin = await request(app).post("/api/v1/auth/login").send({
      email: w.reg.user.email,
      password: "password123",
    });
    expect(cookieLogin.headers["set-cookie"]).toBeUndefined(); // requires2FA first
    const step2 = await request(app).post("/api/v1/auth/2fa/verify").send({
      tempToken: cookieLogin.body.data.tempToken,
      code: totpAt(secret),
    });
    const cookies = step2.headers["set-cookie"];
    expect(cookies?.some((c) => c.startsWith("nt_refresh=") && c.includes("HttpOnly"))).toBe(true);
    const cookieRefresh = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", cookies)
      .set("X-Requested-With", "fetch")
      .send({});
    expect(cookieRefresh.status).toBe(200);

    // SEC-10: Locked account message matches bad password message
    await User.updateOne({ _id: w.reg.user.id }, { lockedUntil: new Date(Date.now() + 60_000) });
    const lockedRes = await request(app).post("/api/v1/auth/login").send({
      email: w.reg.user.email,
      password: "password123",
    });
    const unknownRes = await request(app).post("/api/v1/auth/login").send({
      email: "nobody@p5.test",
      password: "password123",
    });
    expect(lockedRes.body.message).toBe(unknownRes.body.message);

    // BL-14: Missed trip job & API-02 atomic retry claim
    const d = (
      await w.post("/api/v1/drivers", {
        name: "Miss Driver",
        phone: "9876543210",
        licence: { number: `DLM-${n}`, expiryDate: "2035-01-01" },
      })
    ).body.data;
    const pastTrip = await Trip.create({
      organization: w.org,
      tripNumber: "TRP-99001",
      route: w.route._id,
      routeSnapshot: { name: "R5", code: "R5", stops: [] },
      scheduledDate: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }),
      scheduledDeparture: new Date(Date.now() - 30 * 60_000),
      expectedArrival: new Date(Date.now() + 30 * 60_000),
      driver: d._id,
      status: "assigned",
    });
    expect(await missedTrips(w.org, "Asia/Kolkata")).toBe(1);
    await DeliveryAttempt.create({
      organization: w.org,
      event: "trip_missed",
      channel: "email",
      to: "ops@test.com",
      status: "queued",
      nextRetryAt: new Date(Date.now() - 1000),
    });
    expect(await retryDue()).toBe(1);
    expect(await retryDue()).toBe(0);
    expect(pastTrip).toBeTruthy();
  });
});
