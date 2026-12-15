import { Router } from "express";
import { z } from "zod";
import { Vehicle } from "../../models/Vehicle.js";
import { Organization } from "../../models/Organization.js";
import { SubscriptionInvoice } from "../../models/SubscriptionInvoice.js";
import { SubscriptionOrder } from "../../models/SubscriptionOrder.js";
import { protect, requirePermission, orgScope } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { ah } from "../../utils/asyncHandler.js";
import { badRequest, HttpError } from "../../utils/errors.js";
import { audit } from "../../models/AuditLog.js";
import {
  razorpay,
  verifyCheckoutSignature,
} from "../billing/billing.service.js";
import { TIERS, GST_RATE, FEATURES } from "./pricing.js";
import {
  ensureSubscription,
  evaluate,
  featuresFor,
  findOffer,
  quotePlanForOrg,
  activateSubscriptionOrder,
} from "./subscription.service.js";

// The Nest platform subscription (what the organization pays us). Not to be confused with
// /billing, which is the passenger transport-fee module.
const r = Router();
r.use(protect);
const planBody = z.object({
  vehicles: z.number().int().min(1).max(100_000),
  tier: z.enum(["basic", "pro"]),
  billingCycle: z.enum(["monthly", "yearly"]).default("monthly"),
  offerCode: z.string().trim().max(40).optional(),
});

async function view(req) {
  const sub = await ensureSubscription(req.user.organization);
  const vehicles = await Vehicle.countDocuments({
    ...orgScope(req),
    archivedAt: null,
  });
  return {
    subscription: {
      tier: sub.tier,
      isTrial: sub.isTrial,
      status: sub.status,
      paymentStatus: sub.paymentStatus,
      billingCycle: sub.billingCycle,
      vehicleLimit: sub.vehicleLimit,
      trialEndDate: sub.trialEndDate,
      renewalDate: sub.renewalDate,
      amountPaid: sub.amountPaid,
      offerCode: sub.offerCode,
      ...evaluate(sub),
    },
    usage: { vehicles },
    features: featuresFor(sub),
    plans: Object.fromEntries(
      Object.entries(TIERS).map(([k, t]) => [
        k,
        { label: t.label, ratePerVehicle: t.rate(), features: FEATURES[k] },
      ]),
    ),
    gstRate: GST_RATE,
    paymentsConfigured: razorpay.configured(),
  };
}

r.get(
  "/",
  ah(async (req, res) =>
    res.json({ success: true, data: await view(req) }),
  ),
);

// Paid plan invoices (newest first) plus the buyer details the printed tax invoice needs.
r.get(
  "/invoices",
  requirePermission("settings:write"),
  ah(async (req, res) => {
    const [invoices, org] = await Promise.all([
      SubscriptionInvoice.find({ ...orgScope(req) }).sort({ paidAt: -1 }).limit(100).lean(),
      Organization.findOne({ _id: req.user.organization }).select("name phone address gstNumber").lean(),
    ]);
    res.json({ success: true, data: { invoices, organization: org } });
  }),
);

r.post(
  "/quote",
  requirePermission("settings:write"),
  validate(planBody),
  ah(async (req, res) => {
    const b = req.body;
    const offer = await findOffer(b.offerCode);
    const quote = await quotePlanForOrg(req.user.organization, {
      vehicles: b.vehicles,
      tier: b.tier,
      billingCycle: b.billingCycle,
      offer,
    });
    res.json({ success: true, data: quote });
  }),
);

r.post(
  "/order",
  requirePermission("settings:write"),
  validate(planBody),
  ah(async (req, res) => {
    if (!razorpay.configured())
      throw new HttpError(503, "Online payment is not configured");
    const b = req.body;
    const used = await Vehicle.countDocuments({
      ...orgScope(req),
      archivedAt: null,
    });
    if (b.vehicles < used)
      throw badRequest(
        `You already have ${used} active vehicles; choose at least ${used} or archive some first`,
      );
    const offer = await findOffer(b.offerCode);
    const p = await quotePlanForOrg(req.user.organization, {
      vehicles: b.vehicles,
      tier: b.tier,
      billingCycle: b.billingCycle,
      offer,
    });
    const sub = await ensureSubscription(req.user.organization);
    const order = await razorpay.createOrder({
      amount: p.total,
      currency: "INR",
      receipt: `sub_${String(sub._id).slice(-12)}_${Date.now() % 1e7}`,
    });
    await SubscriptionOrder.create({
      organization: req.user.organization,
      orderId: order.id,
      kind: p.kind ?? "renewal",
      tier: b.tier,
      vehicles: b.vehicles,
      billingCycle: b.billingCycle,
      offerCode: offer?.code,
      bonusMonths: p.bonusMonths,
      amount: p.total,
      subtotal: p.subtotal,
      gstAmount: p.gstAmount,
      rate: p.rate,
    });
    sub.pending = {
      orderId: order.id,
      tier: b.tier,
      vehicles: b.vehicles,
      billingCycle: b.billingCycle,
      offerCode: offer?.code,
      bonusMonths: p.bonusMonths,
      amount: p.total,
      subtotal: p.subtotal,
      gstAmount: p.gstAmount,
      rate: p.rate,
    };
    await sub.save();
    await audit(req, "subscription.order", "Subscription", sub.id, {
      amount: p.total,
    });
    res.status(201).json({
      success: true,
      data: {
        orderId: order.id,
        currency: "INR",
        keyId: razorpay.keyId(),
        ...p,
      },
    });
  }),
);

r.post(
  "/verify",
  requirePermission("settings:write"),
  validate(
    z.object({
      razorpay_order_id: z.string(),
      razorpay_payment_id: z.string(),
      razorpay_signature: z.string(),
    }),
  ),
  ah(async (req, res) => {
    const b = req.body;
    const sub = await ensureSubscription(req.user.organization);
    if (sub.razorpayPaymentId === b.razorpay_payment_id)
      return res.json({ success: true, data: await view(req) });
    const ord = await SubscriptionOrder.findOne({
      organization: req.user.organization,
      orderId: b.razorpay_order_id,
    });
    if (!ord) throw badRequest("No matching pending order");
    if (
      !verifyCheckoutSignature(
        b.razorpay_order_id,
        b.razorpay_payment_id,
        b.razorpay_signature,
      )
    )
      throw badRequest("Payment signature is invalid");
    // The signature proves the checkout happened; the amount is read back from Razorpay, never the browser.
    const pay = await razorpay.fetchPayment(b.razorpay_payment_id);
    if (
      pay.order_id !== ord.orderId ||
      pay.amount !== ord.amount ||
      !["captured", "authorized"].includes(pay.status)
    )
      throw badRequest("Payment does not match the order");
    const updatedSub = await activateSubscriptionOrder(
      req.user.organization,
      ord.orderId,
      b.razorpay_payment_id,
    );
    await audit(req, "subscription.activated", "Subscription", updatedSub.id, {
      tier: updatedSub.tier,
      vehicles: updatedSub.vehicleLimit,
    });
    res.json({ success: true, data: await view(req) });
  }),
);

export default r;
