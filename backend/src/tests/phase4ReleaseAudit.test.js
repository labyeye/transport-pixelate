import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../app.js";

let mongod;
const app = createApp(["http://localhost"]);
const auth = (t) => ({ Authorization: `Bearer ${t}` });
let n = 0;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
});
afterAll(async () => {
  delete process.env.PLATFORM_ADMIN_KEY;
  await mongoose.disconnect();
  await mongod.stop();
});

describe("Phase 4 release & security audit fixes", () => {
  it("SEC-07: rotates refresh tokens on use and revokes the whole family on replay", async () => {
    const email = `sec07_${++n}@test.com`;
    const reg = await request(app).post("/api/v1/auth/register").send({
      organizationName: `Org Sec07 ${n}`,
      name: "Owner",
      email,
      password: "password123",
    });
    const rt1 = reg.body.data.refreshToken;

    // First refresh rotates rt1 -> rt2
    const r1 = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: rt1 });
    expect(r1.status).toBe(200);
    const rt2 = r1.body.data.refreshToken;
    expect(rt2).toBeTruthy();
    expect(rt2).not.toBe(rt1);

    // Replaying already-used rt1 fails 401 AND revokes rt2's session family!
    const replay = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: rt1 });
    expect(replay.status).toBe(401);

    const revokedNew = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: rt2 });
    expect(revokedNew.status).toBe(401);
  });

  it("API-01 & OPS-05: sets X-Request-Id, records Terms acceptance, and supports platform org suspend/export", async () => {
    process.env.PLATFORM_ADMIN_KEY = "super-secret-platform-key-1234";
    const reg = await request(app).post("/api/v1/auth/register").send({
      organizationName: `Org Ops05 ${++n}`,
      name: "Owner",
      email: `ops05_${n}@test.com`,
      password: "password123",
    });
    expect(reg.headers["x-request-id"]).toBeTruthy();
    const tok = reg.body.data.accessToken;
    const orgId = reg.body.data.user.organization;
    expect(reg.body.data.user.termsAcceptedAt).toBeNull();

    const acc = await request(app)
      .post("/api/v1/auth/accept-terms")
      .set(auth(tok))
      .send({});
    expect(acc.status).toBe(200);
    expect(acc.body.data.termsAcceptedAt).toBeTruthy();

    // Wrong platform key rejected
    const badPlat = await request(app)
      .get("/api/v1/platform/organizations")
      .set("X-Platform-Key", "wrong");
    expect(badPlat.status).toBe(401);

    // Export works
    const exp = await request(app)
      .get(`/api/v1/platform/organizations/${orgId}/export`)
      .set("X-Platform-Key", process.env.PLATFORM_ADMIN_KEY);
    expect(exp.status).toBe(200);
    expect(exp.body.data.organization._id).toBe(orgId);

    // Suspend revokes sessions and blocks access
    const susp = await request(app)
      .patch(`/api/v1/platform/organizations/${orgId}/status`)
      .set("X-Platform-Key", process.env.PLATFORM_ADMIN_KEY)
      .send({ status: "suspended" });
    expect(susp.status).toBe(200);
    expect(
      (await request(app).get("/api/v1/vehicles").set(auth(tok))).status,
    ).toBe(403);
  });
});
