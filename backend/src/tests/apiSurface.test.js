import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { buildOpenApi, collectRoutes } from "../scripts/openapi.js";

// A guard against accidentally shipping an unauthenticated or permission-less endpoint.
const app = createApp(["http://localhost"]);
const routes = collectRoutes(app).filter((r) => r.path.startsWith("/api/v1"));
const id = (r) => `${r.method} ${r.path}`;

const PUBLIC = new Set([
  "GET /api/v1/health",
  "POST /api/v1/auth/register",
  "POST /api/v1/auth/login",
  "POST /api/v1/auth/refresh",
  "POST /api/v1/auth/forgot-password",
  "POST /api/v1/auth/reset-password",
  "POST /api/v1/auth/2fa/verify", // short-lived temp token from /login
  "POST /api/v1/auth/login/otp/send",
  "POST /api/v1/auth/login/otp/verify",
  "POST /api/v1/tracking/ingest", // device key
  "POST /api/v1/tracking/native/ping", // location-only token
  "POST /api/v1/billing/razorpay/webhook", // HMAC signature
  "GET /api/v1/platform/organizations", // platform admin key
  "PATCH /api/v1/platform/organizations/{id}/status", // platform admin key
  "GET /api/v1/platform/organizations/{id}/export", // platform admin key
]);

// Signed-in routes that carry no permission in the route table. Each was reviewed:
// own-account actions, or the permission depends on the record type and is checked inside the handler.
const SELF_SCOPED = new Set([
  "POST /api/v1/auth/logout",
  "GET /api/v1/auth/me",
  "POST /api/v1/auth/change-password",
  "POST /api/v1/auth/logout-all",
  "POST /api/v1/auth/accept-terms",
  "PUT /api/v1/auth/profile",
  "POST /api/v1/auth/phone/send-otp",
  "POST /api/v1/auth/phone/verify-otp",
  "POST /api/v1/auth/2fa/totp/setup",
  "POST /api/v1/auth/2fa/totp/verify",
  "POST /api/v1/auth/2fa/totp/disable",
  "GET /api/v1/subscription", // any signed-in user may see plan status; changes need settings:write
  "GET /api/v1/support", // own tickets, or all of the organization's for settings:write
  "POST /api/v1/support",
  "POST /api/v1/support/{id}/reply",
  "POST /api/v1/support/{id}/close",
  "GET /api/v1/documents",
  "POST /api/v1/documents",
  "GET /api/v1/documents/{id}",
  "PUT /api/v1/documents/{id}",
  "DELETE /api/v1/documents/{id}",
  "GET /api/v1/documents/{id}/file",
  "GET /api/v1/notifications",
  "GET /api/v1/notifications/unread-count",
  "POST /api/v1/notifications/read-all",
  "POST /api/v1/notifications/{id}/read",
  "GET /api/v1/notifications/preferences",
  "PUT /api/v1/notifications/preferences",
  "GET /api/v1/reports",
  "GET /api/v1/reports/{key}",
  "GET /api/v1/reports/{key}/export.csv",
]);

describe("API surface", () => {
  it("finds the whole route table", () => {
    expect(routes.length).toBeGreaterThan(140);
  });

  it("requires a signed-in user on every route except the explicit public list", () => {
    const open = routes.filter((r) => !r.secured && !PUBLIC.has(id(r))).map(id);
    expect(open).toEqual([]);
  });

  it("the public list contains only routes that exist", () => {
    const have = new Set(routes.map(id));
    for (const p of PUBLIC) expect(have.has(p), p).toBe(true);
  });

  it("every other signed-in route declares a permission", () => {
    const missing = routes
      .filter(
        (r) =>
          r.secured && r.permissions.length === 0 && !SELF_SCOPED.has(id(r)),
      )
      .map(id);
    expect(missing).toEqual([]);
  });

  it("produces a valid-looking OpenAPI document with schemas for bodies", () => {
    const doc = buildOpenApi(app);
    expect(doc.openapi).toBe("3.0.3");
    const create = doc.paths["/api/v1/vehicles"].post;
    expect(create["x-permissions"]).toEqual(["vehicles:write"]);
    expect(
      create.requestBody.content["application/json"].schema.properties
        .registrationNumber,
    ).toBeTruthy();
    expect(
      doc.paths["/api/v1/driver/trips/{id}/start"].post["x-permissions"],
    ).toEqual(["trips:operate"]);
  });
});
