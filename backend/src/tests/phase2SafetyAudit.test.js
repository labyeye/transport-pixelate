import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../app.js";
import { Driver } from "../models/Driver.js";
import { Subscription } from "../models/Subscription.js";
import { Trip } from "../models/Trip.js";
import { User } from "../models/User.js";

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
        email: `${label}${n}@test.com`,
        password: "password123",
      })
  ).body.data;
  const org = reg.user.organization;
  const t = reg.accessToken;
  const post = (u, b, tok = t) => request(app).post(u).set(auth(tok)).send(b);
  const route = (
    await post("/api/v1/routes", {
      name: "Route A",
      code: `RA-${n}`,
      operatingDays: [0, 1, 2, 3, 4, 5, 6],
      stops: [
        { name: "Stop 1", lat: 19.0, lng: 72.8 },
        { name: "Stop 2", lat: 19.1, lng: 72.9 },
      ],
    })
  ).body.data;
  await request(app)
    .patch(`/api/v1/routes/${route._id}/active`)
    .set(auth(t))
    .send({ active: true });
  const vehicle = (
    await post("/api/v1/vehicles", {
      registrationNumber: `MH12PZ${1000 + n}`,
      capacity: 20,
      fuelType: "cng",
      odometer: 5400,
      documents: {
        insurance: { number: "INS1", expiryDate: "2035-01-01" },
        permit: { number: "PRM1", expiryDate: "2035-01-01" },
      },
    })
  ).body.data;
  const driver = (
    await post("/api/v1/drivers", {
      name: `Driver ${n}`,
      phone: "9876543210",
      staffRole: "driver",
      licence: { number: `DL-${n}`, expiryDate: "2035-01-01" },
    })
  ).body.data;
  return { reg, org, t, post, route, vehicle, driver };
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

describe("Phase 2 safety and data integrity fixes", () => {
  it("BL-01: serializes concurrent trip creations for the same vehicle and driver", async () => {
    const w = await setupWorld("bl01");
    const calls = Array.from({ length: 8 }, () =>
      w.post("/api/v1/trips", {
        route: w.route._id,
        scheduledDate: "2030-06-10",
        departureTime: "08:00",
        durationMin: 60,
        vehicle: w.vehicle._id,
        driver: w.driver._id,
      }),
    );
    const results = await Promise.all(calls);
    const created = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);
    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(7);
  });

  it("BL-02: blocks expired vehicle documents, non-driver staffRole, missing licence, and inactive routes unless owner-overridden", async () => {
    const w = await setupWorld("bl02");
    const badVehicle = (
      await w.post("/api/v1/vehicles", {
        registrationNumber: `MH12EX${1000 + ++n}`,
        capacity: 20,
        documents: {
          insurance: { number: "EXPIRED", expiryDate: "2020-01-01" },
        },
      })
    ).body.data;
    const att = (
      await w.post("/api/v1/drivers", {
        name: "Helper Only",
        phone: "9876543211",
        staffRole: "attendant",
      })
    ).body.data;

    // Expired insurance blocked
    const rExpiredDoc = await w.post("/api/v1/trips", {
      route: w.route._id,
      scheduledDate: "2030-06-11",
      departureTime: "08:00",
      durationMin: 60,
      vehicle: badVehicle._id,
      driver: w.driver._id,
    });
    expect(rExpiredDoc.status).toBe(409);

    // Non-driver attendant assigned as driver blocked
    const rNonDriver = await w.post("/api/v1/trips", {
      route: w.route._id,
      scheduledDate: "2030-06-11",
      departureTime: "08:00",
      durationMin: 60,
      vehicle: w.vehicle._id,
      driver: att._id,
    });
    expect(rNonDriver.status).toBe(409);

    // Inactive route blocked
    const inactiveRoute = (
      await w.post("/api/v1/routes", {
        name: "Inactive R",
        code: `INACT-${++n}`,
        stops: [
          { name: "X", lat: 1, lng: 1 },
          { name: "Y", lat: 2, lng: 2 },
        ],
      })
    ).body.data;
    const rInactive = await w.post("/api/v1/trips", {
      route: inactiveRoute._id,
      scheduledDate: "2030-06-11",
      departureTime: "08:00",
      durationMin: 60,
      vehicle: w.vehicle._id,
      driver: w.driver._id,
    });
    expect(rInactive.status).toBe(409);

    // Owner override succeeds with reason
    const overridden = await w.post("/api/v1/trips", {
      route: w.route._id,
      scheduledDate: "2030-06-11",
      departureTime: "08:00",
      durationMin: 60,
      vehicle: badVehicle._id,
      driver: w.driver._id,
      overrideEligibility: true,
      overrideReason: "Temporary cover note held",
    });
    expect(overridden.status).toBe(201);
  });

  it("BL-04: blocks completing trip while child is still recorded on board, allows after drop or resolution", async () => {
    const w = await setupWorld("bl04");
    const kid = (
      await w.post("/api/v1/passengers", { name: "Rohan", identifier: `R-${n}` })
    ).body.data;
    await w.post(`/api/v1/passengers/${kid._id}/assignments`, {
      route: w.route._id,
      pickupStop: "Stop 1",
      dropStop: "Stop 2",
    });
    const trip = (
      await w.post("/api/v1/trips", {
        route: w.route._id,
        scheduledDate: "2030-06-12",
        departureTime: "08:00",
        durationMin: 60,
        vehicle: w.vehicle._id,
        driver: w.driver._id,
      })
    ).body.data;
    await w.post(`/api/v1/trips/${trip._id}/transition`, { to: "ready" });
    await w.post(`/api/v1/trips/${trip._id}/transition`, { to: "in_progress" });
    await w.post(`/api/v1/trips/${trip._id}/events`, {
      type: "passenger_boarded",
      passenger: kid._id,
      stopSequence: 1,
    });

    const blocked = await w.post(`/api/v1/trips/${trip._id}/transition`, {
      to: "completed",
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.errors?.code).toBe("PASSENGERS_ON_BOARD");
    expect(blocked.body.errors?.passengers?.[0]?.name).toBe("Rohan");

    const ok = await w.post(`/api/v1/trips/${trip._id}/transition`, {
      to: "completed",
      resolutions: [{ passenger: kid._id, status: "dropped" }],
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe("completed");
  });

  it("BL-05: partial PUT on vehicles and maintenance preserves existing defaults and sibling documents", async () => {
    const w = await setupWorld("bl05");
    const putV = await request(app)
      .put(`/api/v1/vehicles/${w.vehicle._id}`)
      .set(auth(w.t))
      .send({
        notes: "Updated note only",
        documents: { fitness: { number: "FIT-1", expiryDate: "2035-05-01" } },
      });
    expect(putV.status).toBe(200);
    expect(putV.body.data.fuelType).toBe("cng");
    expect(putV.body.data.odometer).toBe(5400);
    expect(putV.body.data.documents.insurance.number).toBe("INS1");
    expect(putV.body.data.documents.fitness.number).toBe("FIT-1");

    const mnt = (
      await w.post("/api/v1/maintenance", {
        vehicle: w.vehicle._id,
        type: "scheduled_service",
        issue: "Brake check",
        priority: "high",
        parts: [{ name: "Brake pad", quantity: 2, cost: 1200 }],
      })
    ).body.data;
    const putM = await request(app)
      .put(`/api/v1/maintenance/${mnt._id}`)
      .set(auth(w.t))
      .send({ notes: "Checked by mechanic" });
    expect(putM.status).toBe(200);
    expect(putM.body.data.priority).toBe("high");
    expect(putM.body.data.parts).toHaveLength(1);
    expect(putM.body.data.notes).toBe("Checked by mechanic");
  });

  it("BL-06: allows driver emergency, events, pings and completing a live trip even after subscription expires", async () => {
    const w = await setupWorld("bl06");
    const u = await User.create({
      organization: w.org,
      name: "Live Driver",
      email: `bl06drv${++n}@test.com`,
      password: await bcrypt.hash("password123", 4),
      role: "driver",
    });
    await Driver.updateOne({ _id: w.driver._id }, { user: u._id });
    const drvTok = (
      await request(app)
        .post("/api/v1/auth/login")
        .send({ email: u.email, password: "password123" })
    ).body.data.accessToken;

    const trip = (
      await w.post("/api/v1/trips", {
        route: w.route._id,
        scheduledDate: "2030-06-14",
        departureTime: "08:00",
        durationMin: 60,
        vehicle: w.vehicle._id,
        driver: w.driver._id,
      })
    ).body.data;
    await Trip.updateOne(
      { _id: trip._id },
      {
        scheduledDeparture: new Date(Date.now() + 10 * 60000),
        expectedArrival: new Date(Date.now() + 70 * 60000),
      },
    );
    await w.post(`/api/v1/driver/trips/${trip._id}/ready`, {}, drvTok);
    await w.post(`/api/v1/driver/trips/${trip._id}/start`, {}, drvTok);

    // Expire organization subscription mid-trip
    await Subscription.updateOne(
      { organization: w.org },
      { isTrial: false, status: "expired", renewalDate: new Date("2020-01-01") },
    );

    // New trip creation & admin routes blocked (403)
    const newTrip = await w.post("/api/v1/trips", {
      route: w.route._id,
      scheduledDate: "2030-06-15",
      departureTime: "08:00",
      durationMin: 60,
    });
    expect(newTrip.status).toBe(403);

    // Driver emergency, pings, events and completion still succeed!
    const emg = await w.post(
      `/api/v1/driver/trips/${trip._id}/emergency`,
      { notes: "Flat tyre", location: { lat: 19.05, lng: 72.85 } },
      drvTok,
    );
    expect(emg.status).toBe(201);

    const ping = await w.post(
      "/api/v1/tracking/mobile/ping",
      { pings: [{ lat: 19.05, lng: 72.85, timestamp: new Date().toISOString() }] },
      drvTok,
    );
    expect(ping.status).toBe(200);

    const comp = await w.post(
      `/api/v1/driver/trips/${trip._id}/complete`,
      { actualDistanceKm: 10 },
      drvTok,
    );
    expect(comp.status).toBe(200);
  });
});
