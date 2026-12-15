import { onSubscriptionPaid } from "../credits/credits.service.js";
import { Subscription } from "../../models/Subscription.js";
import { SubscriptionOrder } from "../../models/SubscriptionOrder.js";
import { Vehicle } from "../../models/Vehicle.js";
import { OfferCode } from "../../models/OfferCode.js";
import { SubscriptionInvoice } from "../../models/SubscriptionInvoice.js";
import { nextSeq } from "../../models/Counter.js";
import { Types } from "mongoose";
import { badRequest, conflict, HttpError } from "../../utils/errors.js";
import { withResourceLocks, withTransaction } from "../../utils/withTransaction.js";
import {
  FEATURES,
  GST_RATE,
  GRACE_DAYS,
  TIERS,
  TRIAL_DAYS,
  TRIAL_VEHICLES,
  calculatePricing,
} from "./pricing.js";

const DAY = 86_400_000;
export const addMonths = (d, n) => {
  const x = new Date(d);
  x.setUTCMonth(x.getUTCMonth() + n);
  return x;
};

export async function createTrial(organization) {
  const now = new Date();
  return Subscription.create({
    organization,
    tier: "pro", // the trial shows everything
    vehicleLimit: TRIAL_VEHICLES(),
    isTrial: true,
    startDate: now,
    trialEndDate: new Date(now.getTime() + TRIAL_DAYS() * DAY),
  });
}

/** Organizations created before subscriptions existed start a trial the first time they are seen. */
export async function ensureSubscription(organization) {
  const s = await Subscription.findOne({ organization });
  if (s) return s;
  try {
    return await createTrial(organization);
  } catch (e) {
    if (e.code === 11000) return Subscription.findOne({ organization }); // lost a creation race
    throw e;
  }
}

/** { ok, reason, endsAt, daysLeft }, computed on read and never stored, so it cannot go stale. */
export function evaluate(sub, now = new Date()) {
  if (sub.isTrial) {
    const ok = now <= sub.trialEndDate;
    return {
      ok,
      reason: ok ? null : "trial_expired",
      endsAt: sub.trialEndDate,
      daysLeft: Math.ceil((sub.trialEndDate - now) / DAY),
    };
  }
  const hardEnd = new Date(sub.renewalDate.getTime() + GRACE_DAYS * DAY);
  const ok = sub.paymentStatus === "completed" && now <= hardEnd;
  return {
    ok,
    reason: ok ? null : "expired",
    endsAt: sub.renewalDate,
    daysLeft: Math.ceil((sub.renewalDate - now) / DAY),
  };
}

export const featuresFor = (sub) => FEATURES[sub.tier] ?? FEATURES.basic;

export async function assertActive(organization) {
  const sub = await ensureSubscription(organization);
  const e = evaluate(sub);
  if (!e.ok)
    // The code lets clients (mobile) show a "plan ended" screen instead of a generic error.
    throw new HttpError(
      403,
      e.reason === "trial_expired"
        ? "Your free trial has ended. Subscribe to continue."
        : "Your subscription has expired. Renew to continue.",
      { code: "SUBSCRIPTION_REQUIRED" },
    );
  return sub;
}

export async function assertVehicleQuota(organization) {
  const sub = await ensureSubscription(organization);
  const used = await Vehicle.countDocuments({ organization, archivedAt: null });
  if (used >= sub.vehicleLimit)
    throw conflict(
      `Vehicle limit reached (${sub.vehicleLimit}). Upgrade your plan to add more vehicles.`,
    );
}

export async function findOffer(code) {
  if (!code) return null;
  const o = await OfferCode.findOne({
    code: code.trim().toUpperCase(),
    isActive: true,
  });
  if (!o || o.usedCount >= o.maxUses || (o.expiresAt && o.expiresAt < new Date()))
    throw badRequest("Offer code is invalid or expired");
  return o;
}

/** Turns a verified, paid pending order into live access. Idempotent per payment id. */
const PLATFORM = new Types.ObjectId("000000000000000000000001"); // same platform-wide counter owner as credit top-up invoices

/** Tax invoice for a paid plan. A failure here must never undo an activated plan, so it only logs. */
async function createInvoice(sub, p, paymentId) {
  try {
    if (await SubscriptionInvoice.exists({ razorpayPaymentId: paymentId })) return;
    const seq = await nextSeq(PLATFORM, "subscription-invoice");
    await SubscriptionInvoice.create({
      organization: sub.organization,
      invoiceNumber: `INV-TRN-${String(seq).padStart(4, "0")}`,
      tier: p.tier,
      vehicles: p.vehicles,
      billingCycle: p.billingCycle,
      subtotal: p.subtotal,
      gstAmount: p.gstAmount,
      amount: p.amount,
      razorpayOrderId: p.orderId,
      razorpayPaymentId: paymentId,
    });
  } catch (e) {
    console.error("[subscription] invoice:", e.message);
  }
}

const TIER_RANK = { basic: 1, pro: 2 };

export async function quotePlanForOrg(
  org,
  { vehicles, tier, billingCycle = "monthly", offer = null },
  now = new Date(),
) {
  const base = calculatePricing(vehicles, tier, billingCycle, offer);
  const sub = await ensureSubscription(org);
  const isPaidActive =
    !sub.isTrial &&
    sub.paymentStatus === "completed" &&
    sub.renewalDate &&
    sub.renewalDate > now;
  const isUpgrade =
    isPaidActive &&
    (TIER_RANK[tier] > TIER_RANK[sub.tier] || vehicles > sub.vehicleLimit);
  if (!isUpgrade) {
    return { ...base, kind: "renewal" };
  }
  const remainingDays = Math.max(0, (sub.renewalDate - now) / DAY);
  const remainingMonths = remainingDays / 30;
  const oldRate = sub.ratePerVehicle ?? TIERS[sub.tier].rate();
  const oldCredit = Math.round(oldRate * sub.vehicleLimit * remainingMonths);
  const newRemaining = Math.round(base.rate * vehicles * remainingMonths);
  const subtotal = Math.max(100, newRemaining - oldCredit);
  const gstAmount = Math.round((subtotal * GST_RATE) / 100);
  return {
    ...base,
    kind: "upgrade",
    subtotal,
    gstAmount,
    total: subtotal + gstAmount,
    proration: {
      remainingDays: Math.ceil(remainingDays),
      credit: oldCredit,
      newCost: newRemaining,
    },
  };
}

export async function activateSubscriptionOrder(org, orderId, paymentId) {
  return withResourceLocks([`${org}:subscription`], async () => {
    const result = await withTransaction(async (session) => {
      const ord = await SubscriptionOrder.findOneAndUpdate(
        { organization: org, orderId, status: { $ne: "paid" } },
        { status: "paid", razorpayPaymentId: paymentId, paidAt: new Date() },
        { new: true, ...(session ? { session } : {}) },
      );
      const subQ = Subscription.findOne({ organization: org });
      if (session) subQ.session(session);
      const sub = await subQ;
      if (!ord) {
        const existingPaid = await SubscriptionOrder.findOne({
          organization: org,
          orderId,
          razorpayPaymentId: paymentId,
          status: "paid",
        });
        if (existingPaid || sub?.razorpayPaymentId === paymentId) {
          return { sub, ord: existingPaid, alreadyActive: true };
        }
        throw badRequest("No matching pending order");
      }
      if (!sub || sub.razorpayPaymentId === paymentId) {
        return { sub, ord, alreadyActive: true };
      }

      const now = new Date();
      const isMidPeriodUpgrade =
        ord.kind === "upgrade" &&
        !sub.isTrial &&
        sub.paymentStatus === "completed" &&
        sub.renewalDate &&
        sub.renewalDate > now;

      const base =
        !sub.isTrial && sub.renewalDate && sub.renewalDate > now
          ? sub.renewalDate
          : now;
      sub.tier = ord.tier;
      sub.vehicleLimit = ord.vehicles;
      if (!isMidPeriodUpgrade) {
        sub.billingCycle = ord.billingCycle;
        sub.startDate = now;
        sub.renewalDate = addMonths(
          base,
          (ord.billingCycle === "yearly" ? 12 : 1) + (ord.bonusMonths || 0),
        );
      }
      sub.isTrial = false;
      sub.status = "active";
      sub.paymentStatus = "completed";
      sub.ratePerVehicle = ord.rate;
      sub.subtotal = ord.subtotal;
      sub.gstAmount = ord.gstAmount;
      sub.amountPaid = ord.amount;
      sub.offerCode = ord.offerCode;
      sub.bonusMonths = ord.bonusMonths || 0;
      sub.razorpayOrderId = ord.orderId;
      sub.razorpayPaymentId = paymentId;
      if (sub.pending?.orderId === ord.orderId) sub.pending = undefined;
      await sub.save(session ? { session } : {});
      return { sub, ord, alreadyActive: false };
    });

    if (!result.alreadyActive && result.ord) {
      await createInvoice(result.sub, result.ord.toObject(), paymentId);
      if (result.ord.offerCode)
        await OfferCode.updateOne(
          { code: result.ord.offerCode },
          { $inc: { usedCount: 1 } },
        );
      onSubscriptionPaid(result.sub.organization, {
        amountPaid: result.ord.amount,
        refId: paymentId,
      }).catch((e) => console.error("[credits] bonus:", e.message));
    }
    return result.sub;
  });
}

export async function activateFromPending(sub, paymentId) {
  if (sub.razorpayPaymentId === paymentId || !sub.pending?.orderId) return sub;
  const p = sub.pending.toObject(); // a copy: clearing sub.pending below would blank a live subdocument
  const now = new Date();
  // Renewing early keeps the time already paid for.
  const base = !sub.isTrial && sub.renewalDate > now ? sub.renewalDate : now;
  sub.tier = p.tier;
  sub.vehicleLimit = p.vehicles;
  sub.billingCycle = p.billingCycle;
  sub.isTrial = false;
  sub.status = "active";
  sub.paymentStatus = "completed";
  sub.startDate = now;
  sub.renewalDate = addMonths(
    base,
    (p.billingCycle === "yearly" ? 12 : 1) + (p.bonusMonths || 0),
  );
  sub.ratePerVehicle = p.rate;
  sub.subtotal = p.subtotal;
  sub.gstAmount = p.gstAmount;
  sub.amountPaid = p.amount;
  sub.offerCode = p.offerCode;
  sub.bonusMonths = p.bonusMonths || 0;
  sub.razorpayOrderId = p.orderId;
  sub.razorpayPaymentId = paymentId;
  sub.pending = undefined;
  await sub.save();
  await createInvoice(sub, p, paymentId);
  if (p.offerCode)
    await OfferCode.updateOne({ code: p.offerCode }, { $inc: { usedCount: 1 } });
  onSubscriptionPaid(sub.organization, {
    amountPaid: p.amount,
    refId: paymentId,
  }).catch((e) => console.error("[credits] bonus:", e.message));
  return sub;
}

export { Subscription };
