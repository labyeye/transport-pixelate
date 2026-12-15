import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../app.js";
import { __setBillingFetch } from "../modules/billing/billing.service.js";
import { Organization } from "../models/Organization.js";
import { Subscription } from "../models/Subscription.js";
import { Refund } from "../models/Refund.js";

let mongod;
const app = createApp(["http://localhost"]);
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const KEY_SECRET = "secret_p3";
let n = 0;

const sign = (o, p) =>
  crypto.createHmac("sha256", KEY_SECRET).update(`${o}|${p}`).digest("hex");

async function setupBillingWorld(label) {
  const reg = (
    await request(app)
      .post("/api/v1/auth/register")
      .send({
        organizationName: `Org ${label} ${++n}`,
        name: "Owner",
        email: `${label}${n}@p3.test`,
        password: "password123",
      })
  ).body.data;
  const org = reg.user.organization;
  const t = reg.accessToken;
  await Organization.updateOne({ _id: org }, { "modules.billing": true });
  const post = (u, b) => request(app).post(u).set(auth(t)).send(b);
  return { org, t, post };
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
});
afterAll(async () => {
  __setBillingFetch(null);
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(() => {
  __setBillingFetch(null);
  process.env.RAZORPAY_KEY_ID = "rzp_test_p3";
  process.env.RAZORPAY_KEY_SECRET = KEY_SECRET;
});

describe("Phase 3 billing, subscription and index audit fixes", () => {
  it("BL-07: prevents double-billing term fee plans across different months and free-text period spellings", async () => {
    const w = await setupBillingWorld("bl07");
    const route = (
      await w.post("/api/v1/routes", {
        name: "Fee Route",
        code: `FR-${n}`,
        stops: [
          { name: "S1", lat: 1, lng: 1 },
          { name: "S2", lat: 2, lng: 2 },
        ],
      })
    ).body.data;
    const kid = (await w.post("/api/v1/passengers", { name: "Neha" })).body.data;
    await w.post(`/api/v1/passengers/${kid._id}/assignments`, {
      route: route._id,
      pickupStop: "S1",
      dropStop: "S2",
    });
    await w.post("/api/v1/billing/fee-plans", {
      name: "Quarterly Term Fee",
      kind: "route",
      route: route._id,
      amount: 300000,
      frequency: "term",
    });

    const g1 = await w.post("/api/v1/billing/invoices/generate", {
      period: "2030-04",
      dueDate: "2030-04-15",
    });
    expect(g1.body.data.created).toHaveLength(1);

    // Same calendar period phrased differently
    const g2 = await w.post("/api/v1/billing/invoices/generate", {
      period: "April 2030",
      dueDate: "2030-04-15",
    });
    expect(g2.body.data.created).toHaveLength(0);

    // Next month in the SAME quarter/term must NOT re-bill the term fee!
    const g3 = await w.post("/api/v1/billing/invoices/generate", {
      period: "2030-05",
      dueDate: "2030-05-15",
    });
    expect(g3.body.data.created).toHaveLength(0);
  });

  it("BL-08: keeps multiple subscription orders active and prorates mid-period upgrades", async () => {
    const w = await setupBillingWorld("bl08");
    const orders = [];
    const gwPays = {};
    __setBillingFetch(async (url, init) => {
      if (url.endsWith("/orders")) {
        const b = JSON.parse(init.body);
        const id = `order_p3_${orders.length + 1}`;
        orders.push({ id, amount: b.amount });
        return { ok: true, json: async () => ({ id, amount: b.amount }) };
      }
      const pid = decodeURIComponent(url.split("/payments/")[1]);
      return { ok: true, json: async () => gwPays[pid] };
    });

    // Create two orders; pay the FIRST order (must still work!)
    const o1 = await w.post("/api/v1/subscription/order", {
      vehicles: 5,
      tier: "basic",
      billingCycle: "monthly",
    });
    const o2 = await w.post("/api/v1/subscription/order", {
      vehicles: 5,
      tier: "basic",
      billingCycle: "monthly",
    });
    expect(o1.status).toBe(201);
    expect(o2.status).toBe(201);

    const oid1 = o1.body.data.orderId;
    gwPays.pay_first_1 = {
      order_id: oid1,
      amount: o1.body.data.total,
      status: "captured",
    };
    const act1 = await w.post("/api/v1/subscription/verify", {
      razorpay_order_id: oid1,
      razorpay_payment_id: "pay_first_1",
      razorpay_signature: sign(oid1, "pay_first_1"),
    });
    expect(act1.status).toBe(200);
    expect(act1.body.data.subscription).toMatchObject({
      tier: "basic",
      vehicleLimit: 5,
      isTrial: false,
    });

    // Simulate halfway through the paid month and quote an upgrade to pro 5 vehicles
    const sub = await Subscription.findOne({ organization: w.org });
    const halfLeft = new Date(Date.now() + 15 * 86_400_000);
    await Subscription.updateOne({ _id: sub._id }, { renewalDate: halfLeft });

    const upQuote = await w.post("/api/v1/subscription/quote", {
      vehicles: 5,
      tier: "pro",
      billingCycle: "monthly",
    });
    const fullProQuote = await w.post("/api/v1/subscription/order", {
      vehicles: 5,
      tier: "pro",
      billingCycle: "monthly",
    });
    expect(upQuote.body.data.kind).toBe("upgrade");
    // Charged only the prorated difference (< full month pro price 147,500)
    expect(upQuote.body.data.total).toBeLessThan(100000);
    expect(upQuote.body.data.proration?.credit).toBeGreaterThan(0);
    expect(fullProQuote.body.data.kind).toBe("upgrade");
    expect(upQuote.body.data.total).toBe(fullProQuote.body.data.total);
  });

  it("BL-09: calls Razorpay gateway refund for online payments and records gateway status", async () => {
    const w = await setupBillingWorld("bl09");
    let refundCalled = false;
    __setBillingFetch(async (url, init) => {
      if (url.endsWith("/orders")) {
        const b = JSON.parse(init.body);
        return { ok: true, json: async () => ({ id: "order_gw_1", amount: b.amount }) };
      }
      if (url.endsWith("/refund")) {
        refundCalled = true;
        return { ok: true, json: async () => ({ id: "rfnd_12345", status: "processed" }) };
      }
      return {
        ok: true,
        json: async () => ({
          id: "pay_gw_1",
          status: "captured",
          order_id: "order_gw_1",
          amount: 100000,
        }),
      };
    });

    const kid = (await w.post("/api/v1/passengers", { name: "Sam" })).body.data;
    const inv = (
      await w.post("/api/v1/billing/invoices", {
        passenger: kid._id,
        period: "2030-07",
        dueDate: "2030-07-15",
        lines: [{ description: "Fee", kind: "fee", amount: 100000 }],
      })
    ).body.data;
    await w.post(`/api/v1/billing/invoices/${inv._id}/razorpay-order`, {});
    const vRes = await w.post("/api/v1/billing/razorpay/verify", {
      orderId: "order_gw_1",
      paymentId: "pay_gw_1",
      signature: sign("order_gw_1", "pay_gw_1"),
    });
    expect(vRes.status).toBe(200);
    const payId = vRes.body.data._id;

    const rRes = await w.post(`/api/v1/billing/payments/${payId}/refund`, {
      amount: 40000,
      reason: "Dropped mid-month",
    });
    expect(rRes.status).toBe(201);
    expect(refundCalled).toBe(true);
    const savedRefund = await Refund.findById(rRes.body.data._id).lean();
    expect(savedRefund.gatewayStatus).toBe("processed");
    expect(savedRefund.gatewayRefundId).toBe("rfnd_12345");
  });
});
